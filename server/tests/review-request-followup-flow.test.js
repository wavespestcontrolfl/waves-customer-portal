jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: jest.fn(),
}));
jest.mock('../services/sms-template-renderer', () => ({
  renderSmsTemplate: jest.fn(),
}));
jest.mock('../services/customer-contact', () => ({
  getServiceContact: jest.fn(),
  getServiceContactSmsRecipient: jest.fn(),
  firstNameFrom: jest.requireActual('../services/customer-contact').firstNameFrom,
  isServiceContactRole: jest.requireActual('../services/customer-contact').isServiceContactRole,
  // The handoff re-checks re-read the customer row's slots (codex r27 P2).
  getServiceContactSlots: jest.requireActual('../services/customer-contact').getServiceContactSlots,
  SERVICE_CONTACT_SLOTS: jest.requireActual('../services/customer-contact').SERVICE_CONTACT_SLOTS,
}));
jest.mock('../services/email-template-library', () => ({
  sendTemplate: jest.fn(),
}));
jest.mock('../services/short-url', () => ({
  shortenOrPassthrough: jest.fn((url) => Promise.resolve(url)),
  existingShortUrlFor: jest.fn().mockResolvedValue(null),
  allShortUrlsFor: jest.fn().mockResolvedValue([]),
}));
// Provider-side reconcile for stale inline claims (claimInlineForSend).
jest.mock('../services/twilio', () => ({
  findOutboundMessageSince: jest.fn(async () => ({ unavailable: true })),
}));
// Manual create() runs under the per-customer advisory lock; with the db mock
// there is no pool so the real runExclusive would fail closed (skipped:
// no_connection). The lock's own behavior is covered by its suite — here it
// just runs the body.
jest.mock('../utils/cron-lock', () => ({
  runExclusive: async (_key, fn) => fn(),
  wasLockSkipped: result => result?.skipped === true,
}));

const db = require('../models/db');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { renderSmsTemplate } = require('../services/sms-template-renderer');
const { getServiceContact, getServiceContactSmsRecipient } = require('../services/customer-contact');
const { shortenOrPassthrough } = require('../services/short-url');
const ReviewService = require('../services/review-request');

function chain(overrides = {}) {
  return {
    where: jest.fn(function () { return this; }),
    whereNot: jest.fn(function () { return this; }),
    whereIn: jest.fn(function () { return this; }),
    whereNotIn: jest.fn(function () { return this; }),
    whereNull: jest.fn(function () { return this; }),
    whereNotNull: jest.fn(function () { return this; }),
    whereRaw: jest.fn(function () { return this; }),
    orderByRaw: jest.fn(function () { return this; }),
    whereNotExists: jest.fn(function () { return this; }),
    whereExists: jest.fn(function () { return this; }),
    leftJoin: jest.fn(function () { return this; }),
    joinRaw: jest.fn(function () { return this; }),
    select: jest.fn(function () { return this; }),
    orderBy: jest.fn(function () { return this; }),
    limit: jest.fn(function () { return this; }),
    first: jest.fn(),
    update: jest.fn().mockResolvedValue(1),
    ...overrides,
  };
}

function collection(rows) {
  return chain({
    limit: jest.fn().mockResolvedValue(rows),
  });
}

// A query that is awaited directly rather than through .limit() — the review-ask
// spacing lookups (deliveredAskRows, lastManualAskAt) await the builder itself.
function resolvesTo(rows) {
  return chain({ then: (resolve) => resolve(rows) });
}

function insertReturning(inserted) {
  const holder = {
    payload: null,
    returning: jest.fn().mockResolvedValue([inserted]),
  };
  return {
    holder,
    query: {
      insert: jest.fn((payload) => {
        holder.payload = payload;
        if (!inserted.token && payload.token) inserted.token = payload.token;
        return holder;
      }),
    },
  };
}

describe('review request follow-up flow', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers().setSystemTime(new Date('2026-06-03T14:00:00.000Z'));
    shortenOrPassthrough.mockImplementation((url) => Promise.resolve(url));
    // The 180-day tap pause has its own suites; here no customer has tapped, and the pause's
    // click read would otherwise take the next query off these ordered fakes.
    jest.spyOn(require('../services/review-click-guard'), 'tapPauseActive').mockResolvedValue(false);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test('renders customer follow-up template with the current request id', async () => {
    const history = require('../services/review-ask-history');
    jest.spyOn(history, 'lastDeliveredAskAt').mockResolvedValue(null);
    jest.spyOn(history, 'lastManualAskAt').mockResolvedValue(null);
    const updateQuery = chain();
    const reviewRequestQueries = [
      chain(), // deleted-customer follow-up close-out pre-pass
      collection([]),
      collection([
        {
          id: 'rr-1',
          customer_id: 'cust-1',
          sms_sent_at: '2026-05-30T15:00:00.000Z',
          status: 'sent',
          score: null,
        },
      ]),
      chain({ first: jest.fn().mockResolvedValue({ id: 'rr-1', customer_id: 'cust-1', status: 'sent', score: null }) }),
      chain({ first: jest.fn().mockResolvedValue(null) }),
      chain(), // durable pre-provider reservation
      updateQuery,
    ];
    const customerQuery = chain({
      first: jest.fn().mockResolvedValue({
        id: 'cust-1',
        first_name: 'Jamie',
        last_name: 'Rios',
        phone: '+19415550123',
        city: 'Sarasota',
        has_left_google_review: false,
      }),
    });

    db.mockImplementation((table) => {
      if (table === 'review_requests') return reviewRequestQueries.shift();
      if (table === 'customers') return customerQuery;
      if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed visit
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed scheduled visit
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
    });
    // Service contact stored as a full name — the {first_name} slot must be the
    // first token only ("Jamie"), not "Jamie Rios".
    getServiceContact.mockReturnValue({ phone: '+19415550123', name: 'Jamie Rios' });
    getServiceContactSmsRecipient.mockReturnValue({ phone: '+19415550123', name: 'Jamie Rios' });
    renderSmsTemplate.mockResolvedValue('Please review us');
    sendCustomerMessage.mockResolvedValue({ sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM-followup', auditLogId: 'audit-1' });

    const result = await ReviewService.processFollowups();

    expect(result).toEqual({ sent: 1, suppressed: 0, internalFollowups: 0 });
    expect(renderSmsTemplate).toHaveBeenCalledWith(
      'review_request_followup',
      expect.objectContaining({ first_name: 'Jamie' }),
      expect.objectContaining({
        workflow: 'review_request_followup',
        entity_type: 'review_request',
        entity_id: 'rr-1',
      }),
    );
    expect(sendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({
      purpose: 'review_request',
      customerId: 'cust-1',
      // The holder's own leg (no contact role resolved).
      identityTrustLevel: 'phone_matches_customer',
      metadata: expect.objectContaining({ review_request_id: 'rr-1' }),
    }));
    expect(updateQuery.update).toHaveBeenCalledWith(expect.objectContaining({
      followup_sent: true,
    }));
  });

  // The resolved slot-1 contact's leg is classified as a service-contact send
  // (codex #6363 r33 P2), so sendCustomerMessage's contact-choices boundary
  // re-check applies to it; the holder's leg (above) stays phone-matched.
  test('a follow-up resolved to the slot-1 contact carries the service-contact trust level', async () => {
    const history = require('../services/review-ask-history');
    jest.spyOn(history, 'lastDeliveredAskAt').mockResolvedValue(null);
    jest.spyOn(history, 'lastManualAskAt').mockResolvedValue(null);
    const reviewRequestQueries = [
      chain(),
      collection([]),
      collection([{ id: 'rr-1', customer_id: 'cust-1', sms_sent_at: '2026-05-30T15:00:00.000Z', status: 'sent', score: null }]),
      chain({ first: jest.fn().mockResolvedValue({ id: 'rr-1', customer_id: 'cust-1', status: 'sent', score: null }) }),
      chain({ first: jest.fn().mockResolvedValue(null) }),
      chain(),
      chain(),
    ];
    db.mockImplementation((table) => {
      if (table === 'review_requests') return reviewRequestQueries.shift();
      if (table === 'customers') return chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Jamie', phone: '+19415550123', has_left_google_review: false }) });
      if (table === 'service_records' || table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() });
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
    });
    getServiceContact.mockReturnValue({ phone: '+19415550202', name: 'Sam Spouse', role: 'service_contact' });
    getServiceContactSmsRecipient.mockReturnValue({ phone: '+19415550202', name: 'Sam Spouse', role: 'service_contact' });
    renderSmsTemplate.mockResolvedValue('Please review us');
    sendCustomerMessage.mockResolvedValue({ sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM-c', auditLogId: 'audit-2' });

    await ReviewService.processFollowups();

    expect(sendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({
      to: '+19415550202',
      identityTrustLevel: 'service_contact_authorized',
    }));
  });

  test('marks terminal follow-up policy blocks as handled', async () => {
    const history = require('../services/review-ask-history');
    jest.spyOn(history, 'lastDeliveredAskAt').mockResolvedValue(null);
    jest.spyOn(history, 'lastManualAskAt').mockResolvedValue(null);
    const updateQuery = chain();
    const reviewRequestQueries = [
      chain(), // deleted-customer follow-up close-out pre-pass
      collection([]),
      collection([
        {
          id: 'rr-optout',
          customer_id: 'cust-1',
          sms_sent_at: '2026-05-30T15:00:00.000Z',
          status: 'sent',
          score: null,
        },
      ]),
      chain({ first: jest.fn().mockResolvedValue({ id: 'rr-optout', customer_id: 'cust-1', status: 'sent', score: null }) }),
      chain({ first: jest.fn().mockResolvedValue(null) }),
      chain(), // durable pre-provider reservation
      updateQuery,
    ];
    const customerQuery = chain({
      first: jest.fn().mockResolvedValue({
        id: 'cust-1',
        first_name: 'Jamie',
        last_name: 'Rios',
        phone: '+19415550123',
        city: 'Sarasota',
        has_left_google_review: false,
      }),
    });

    db.mockImplementation((table) => {
      if (table === 'review_requests') return reviewRequestQueries.shift();
      if (table === 'customers') return customerQuery;
      if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed visit
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed scheduled visit
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
    });
    getServiceContact.mockReturnValue({ phone: '+19415550123', name: 'Jamie' });
    getServiceContactSmsRecipient.mockReturnValue({ phone: '+19415550123', name: 'Jamie' });
    renderSmsTemplate.mockResolvedValue('Please review us');
    sendCustomerMessage.mockResolvedValue({
      sent: false,
      deliveryOutcome: 'not_sent',
      blocked: true,
      code: 'PURPOSE_OPTED_OUT',
      retryable: false,
      deferred: false,
      auditLogId: 'audit-1',
    });

    const result = await ReviewService.processFollowups();

    expect(result).toEqual({ sent: 0, suppressed: 1, internalFollowups: 0 });
    expect(updateQuery.update).toHaveBeenCalledWith(expect.objectContaining({
      followup_sent: true,
    }));
  });

  test('leaves transient follow-up consent lookup failures retryable', async () => {
    const history = require('../services/review-ask-history');
    jest.spyOn(history, 'lastDeliveredAskAt').mockResolvedValue(null);
    jest.spyOn(history, 'lastManualAskAt').mockResolvedValue(null);
    const updateQuery = chain();
    const reviewRequestQueries = [
      chain(), // deleted-customer follow-up close-out pre-pass
      collection([]),
      collection([
        {
          id: 'rr-consent-retry',
          customer_id: 'cust-1',
          sms_sent_at: '2026-05-30T15:00:00.000Z',
          status: 'sent',
          score: null,
        },
      ]),
      chain({ first: jest.fn().mockResolvedValue({ id: 'rr-consent-retry', customer_id: 'cust-1', status: 'sent', score: null }) }),
      chain({ first: jest.fn().mockResolvedValue(null) }),
      chain(), // durable pre-provider reservation
      updateQuery,
      updateQuery, // the reopen after the definite not-sent
    ];
    const customerQuery = chain({
      first: jest.fn().mockResolvedValue({
        id: 'cust-1',
        first_name: 'Jamie',
        last_name: 'Rios',
        phone: '+19415550123',
        city: 'Sarasota',
        has_left_google_review: false,
      }),
    });

    db.mockImplementation((table) => {
      if (table === 'review_requests') return reviewRequestQueries.shift();
      if (table === 'customers') return customerQuery;
      if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed visit
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed scheduled visit
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
    });
    getServiceContact.mockReturnValue({ phone: '+19415550123', name: 'Jamie' });
    getServiceContactSmsRecipient.mockReturnValue({ phone: '+19415550123', name: 'Jamie' });
    renderSmsTemplate.mockResolvedValue('Please review us');
    sendCustomerMessage.mockResolvedValue({
      sent: false,
      deliveryOutcome: 'not_sent',
      blocked: true,
      code: 'CONSENT_LOOKUP_FAILED',
      retryable: false,
      deferred: false,
      auditLogId: 'audit-1',
    });

    const result = await ReviewService.processFollowups();

    expect(result).toEqual({ sent: 0, suppressed: 0, internalFollowups: 0 });
    expect(updateQuery.update).toHaveBeenCalledWith({ followup_sent: false, followup_sent_at: null, followup_reserved_at: null });
  });

  test('an uncertain follow-up handoff is held, not left retryable (codex #4338 P1)', async () => {
    const updateQuery = chain();
    const reviewRequestQueries = [
      chain(), // deleted-customer follow-up close-out pre-pass
      collection([]),
      collection([
        {
          id: 'rr-uncertain',
          customer_id: 'cust-1',
          sms_sent_at: '2026-05-30T15:00:00.000Z',
          status: 'sent',
          score: null,
        },
      ]),
      resolvesTo([]), // dispatchReviewAsk: deliveredAskRows spacing lookup
      // The callback re-reads the row it is about to send, then checks the
      // sibling-followup dedup, then writes the pre-handoff reservation.
      chain({ first: jest.fn().mockResolvedValue({
        id: 'rr-uncertain',
        customer_id: 'cust-1',
        sms_sent_at: '2026-05-30T15:00:00.000Z',
        status: 'sent',
        score: null,
      }) }),
      chain({ first: jest.fn().mockResolvedValue(null) }),
      chain({ first: jest.fn().mockResolvedValue(null) }), // send-time click guard: no tracked click since the newest completed visit
      updateQuery,
    ];
    const customerQuery = chain({
      first: jest.fn().mockResolvedValue({
        id: 'cust-1',
        first_name: 'Jamie',
        last_name: 'Rios',
        phone: '+19415550123',
        city: 'Sarasota',
        has_left_google_review: false,
      }),
    });

    db.mockImplementation((table) => {
      if (table === 'review_requests') return reviewRequestQueries.shift();
      if (table === 'customers') return customerQuery;
      // dispatchReviewAsk's manual-ask lookup. An empty history lets the
      // spacing gate through; a throw here would (correctly) hold instead.
      if (table === 'sms_log') return resolvesTo([]);
      if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue({ service_date: '2026-05-29' }) });
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null) });
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
    });
    getServiceContact.mockReturnValue({ phone: '+19415550123', name: 'Jamie' });
    getServiceContactSmsRecipient.mockReturnValue({ phone: '+19415550123', name: 'Jamie' });
    renderSmsTemplate.mockResolvedValue('Please review us');
    // No SID, no thrown error — the provider handoff never confirmed
    // accept/reject. retryable is unset, exactly the shape Codex flagged.
    sendCustomerMessage.mockResolvedValue({
      sent: false,
      blocked: false,
      deliveryOutcome: 'uncertain',
      code: 'PROVIDER_FAILURE',
      auditLogId: 'audit-1',
    });

    const result = await ReviewService.processFollowups();

    // Held, not left retryable for the next run to duplicate-send. This slice
    // reserves followup_sent BEFORE the handoff and reopens it only on a
    // definite unsent outcome, so an uncertain handoff keeps the reservation
    // and is counted as neither sent nor suppressed — it is the third state.
    expect(result).toEqual({ sent: 0, suppressed: 0, internalFollowups: 0 });
    expect(updateQuery.update).toHaveBeenCalledWith(expect.objectContaining({
      followup_sent: true,
    }));
    // The reservation must never be reopened here — that is what would let the
    // next run send a second copy of a follow-up the customer may already hold.
    expect(updateQuery.update).not.toHaveBeenCalledWith(expect.objectContaining({
      followup_sent: false,
    }));
  });

  test('a summary-block release that fails once is retried and the row stays scannable (codex P2, review-ask-legacy-serialization #4333)', async () => {
    // The authoritative summary handoff refuses BEFORE the provider is ever
    // contacted (VISIT_SUMMARY_UNCERTAIN) — a definite non-delivery. The
    // review_requests release update throws once (a transient DB blip);
    // stampWithRetry must retry it, same as the sibling "definite
    // non-delivery" branch, rather than letting a lone throw fall into the
    // outer log-only catch with the row permanently stamped followup_sent=true
    // for a follow-up that never went out.
    const summary = require('../services/visit-completion-summary');
    jest.spyOn(summary, 'visitSummaryUncertainForRecord').mockResolvedValue(false);
    jest.spyOn(summary, 'reviewSendThroughSummaryHandoff')
      .mockResolvedValue({ ok: false, code: 'VISIT_SUMMARY_UNCERTAIN', reason: 'awaiting recovery' });
    const failingUpdate = jest.fn().mockRejectedValueOnce(new Error('connection reset'));
    const retriedUpdate = jest.fn().mockResolvedValue(1);
    const reviewRequestQueries = [
      chain(), // deleted-customer follow-up close-out pre-pass
      collection([]),
      collection([
        {
          id: 'rr-summary-uncertain',
          customer_id: 'cust-1',
          sms_sent_at: '2026-05-30T15:00:00.000Z',
          status: 'sent',
          score: null,
        },
      ]),
      resolvesTo([]), // dispatchReviewAsk: deliveredAskRows spacing lookup
      // The callback re-reads the row it is about to send, then checks the
      // sibling-followup dedup, then writes the pre-handoff reservation.
      chain({ first: jest.fn().mockResolvedValue({
        id: 'rr-summary-uncertain',
        customer_id: 'cust-1',
        sms_sent_at: '2026-05-30T15:00:00.000Z',
        status: 'sent',
        score: null,
        service_record_id: 'sr-1',
      }) }),
      chain({ first: jest.fn().mockResolvedValue(null) }),
      chain({ first: jest.fn().mockResolvedValue(null) }), // send-time click guard: no tracked click since the visit
      chain(), // durable pre-provider reservation
      chain({ update: failingUpdate }), // stampWithRetry's first attempt — throws
      chain({ update: retriedUpdate }), // stampWithRetry's retry — succeeds
    ];
    const customerQuery = chain({
      first: jest.fn().mockResolvedValue({
        id: 'cust-1',
        first_name: 'Jamie',
        last_name: 'Rios',
        phone: '+19415550123',
        city: 'Sarasota',
        has_left_google_review: false,
      }),
    });

    db.mockImplementation((table) => {
      if (table === 'review_requests') return reviewRequestQueries.shift();
      if (table === 'customers') return customerQuery;
      if (table === 'sms_log') return resolvesTo([]);
      if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue({ service_date: '2026-05-29' }) });
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null) });
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
    });
    getServiceContact.mockReturnValue({ phone: '+19415550123', name: 'Jamie' });
    getServiceContactSmsRecipient.mockReturnValue({ phone: '+19415550123', name: 'Jamie' });
    renderSmsTemplate.mockResolvedValue('Please review us');

    const result = await ReviewService.processFollowups();

    // Retried successfully — not counted as an unrecorded loss, and the row
    // is released back to followup_sent=false so it is scannable again.
    expect(result).toEqual({ sent: 0, suppressed: 0, internalFollowups: 0 });
    expect(failingUpdate).toHaveBeenCalledTimes(1);
    expect(retriedUpdate).toHaveBeenCalledTimes(1);
    expect(retriedUpdate).toHaveBeenCalledWith({
      followup_sent: false, followup_sent_at: null, followup_reserved_at: null,
    });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('a summary-block release that fails twice is counted, not silently dropped', async () => {
    const summary = require('../services/visit-completion-summary');
    jest.spyOn(summary, 'visitSummaryUncertainForRecord').mockResolvedValue(false);
    jest.spyOn(summary, 'reviewSendThroughSummaryHandoff')
      .mockResolvedValue({ ok: false, code: 'VISIT_SUMMARY_STATE_UNAVAILABLE', reason: 'awaiting recovery' });
    const firstAttempt = jest.fn().mockRejectedValue(new Error('connection reset'));
    const secondAttempt = jest.fn().mockRejectedValue(new Error('connection reset again'));
    const reviewRequestQueries = [
      chain(),
      collection([]),
      collection([
        {
          id: 'rr-summary-unavailable',
          customer_id: 'cust-2',
          sms_sent_at: '2026-05-30T15:00:00.000Z',
          status: 'sent',
          score: null,
        },
      ]),
      resolvesTo([]),
      chain({ first: jest.fn().mockResolvedValue({
        id: 'rr-summary-unavailable',
        customer_id: 'cust-2',
        sms_sent_at: '2026-05-30T15:00:00.000Z',
        status: 'sent',
        score: null,
        service_record_id: 'sr-2',
      }) }),
      chain({ first: jest.fn().mockResolvedValue(null) }),
      chain({ first: jest.fn().mockResolvedValue(null) }), // send-time click guard: no tracked click since the visit
      chain(),
      chain({ update: firstAttempt }),
      chain({ update: secondAttempt }),
    ];
    const customerQuery = chain({
      first: jest.fn().mockResolvedValue({
        id: 'cust-2',
        first_name: 'Robin',
        last_name: 'Doe',
        phone: '+19415550199',
        city: 'Sarasota',
        has_left_google_review: false,
      }),
    });

    db.mockImplementation((table) => {
      if (table === 'review_requests') return reviewRequestQueries.shift();
      if (table === 'customers') return customerQuery;
      if (table === 'sms_log') return resolvesTo([]);
      if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue({ service_date: '2026-05-29' }) });
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null) });
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
    });
    getServiceContact.mockReturnValue({ phone: '+19415550199', name: 'Robin' });
    getServiceContactSmsRecipient.mockReturnValue({ phone: '+19415550199', name: 'Robin' });
    renderSmsTemplate.mockResolvedValue('Please review us');

    const result = await ReviewService.processFollowups();

    // Both attempts failed — surfaced as an unrecorded release rather than
    // silently falling into the outer log-only catch.
    expect(result).toEqual({ sent: 0, suppressed: 0, internalFollowups: 0, unrecordedReleases: 1 });
    expect(firstAttempt).toHaveBeenCalledTimes(1);
    expect(secondAttempt).toHaveBeenCalledTimes(1);
  });

  test('an uncertain follow-up handoff THROWN (not returned) is also held, not left eligible (codex #4338 P1, round 2)', async () => {
    // The old catch only logged and returned — followup_sent stayed unset,
    // so the NEXT run's candidate query re-selected this row and could send
    // a duplicate follow-up after a post-handoff audit-persistence throw.
    const updateQuery = chain();
    const reviewRequestQueries = [
      chain(), // deleted-customer follow-up close-out pre-pass
      collection([]),
      collection([
        {
          id: 'rr-uncertain-throw',
          customer_id: 'cust-1',
          sms_sent_at: '2026-05-30T15:00:00.000Z',
          status: 'sent',
          score: null,
        },
      ]),
      resolvesTo([]), // dispatchReviewAsk: deliveredAskRows spacing lookup
      // The callback re-reads the row it is about to send, then checks the
      // sibling-followup dedup, then writes the pre-handoff reservation.
      chain({ first: jest.fn().mockResolvedValue({
        id: 'rr-uncertain-throw',
        customer_id: 'cust-1',
        sms_sent_at: '2026-05-30T15:00:00.000Z',
        status: 'sent',
        score: null,
      }) }),
      chain({ first: jest.fn().mockResolvedValue(null) }),
      chain({ first: jest.fn().mockResolvedValue(null) }), // send-time click guard: no tracked click since the newest completed visit
      updateQuery,
    ];
    const customerQuery = chain({
      first: jest.fn().mockResolvedValue({
        id: 'cust-1',
        first_name: 'Jamie',
        last_name: 'Rios',
        phone: '+19415550123',
        city: 'Sarasota',
        has_left_google_review: false,
      }),
    });

    db.mockImplementation((table) => {
      if (table === 'review_requests') return reviewRequestQueries.shift();
      if (table === 'customers') return customerQuery;
      // dispatchReviewAsk's manual-ask lookup — an empty history lets the
      // spacing gate through (a throw here would correctly HOLD instead).
      if (table === 'sms_log') return resolvesTo([]);
      if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue({ service_date: '2026-05-29' }) });
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null) });
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
    });
    getServiceContact.mockReturnValue({ phone: '+19415550123', name: 'Jamie' });
    getServiceContactSmsRecipient.mockReturnValue({ phone: '+19415550123', name: 'Jamie' });
    renderSmsTemplate.mockResolvedValue('Please review us');
    sendCustomerMessage.mockImplementation(() => {
      throw Object.assign(new Error('audit write failed'), {
        providerOutcome: { sent: false, deliveryOutcome: 'uncertain', code: 'PROVIDER_FAILURE' },
      });
    });

    const result = await ReviewService.processFollowups();

    // Same third state as the returned-uncertain case above: this slice
    // reserved followup_sent BEFORE the handoff, the thrown outcome is
    // converted inside the send callback, and the reservation is kept —
    // neither sent nor suppressed, never reopened.
    expect(result).toEqual({ sent: 0, suppressed: 0, internalFollowups: 0 });
    expect(updateQuery.update).toHaveBeenCalledWith(expect.objectContaining({
      followup_sent: true,
    }));
    expect(updateQuery.update).not.toHaveBeenCalledWith(expect.objectContaining({
      followup_sent: false,
    }));
  });

  test('creates inline review rows as pending until the bundled completion SMS is delivered', async () => {
    const existingQuery = chain({ first: jest.fn().mockResolvedValue(null) });
    const serviceRecordQuery = chain({
      first: jest.fn().mockResolvedValue({
        id: 'sr-1',
        technician_id: 'tech-1',
        tech_name: 'Alex',
        service_type: 'general pest',
        service_date: '2026-06-03',
      }),
    });
    const insert = insertReturning({ id: 'rr-inline' });
    const reviewRequestQueries = [existingQuery, insert.query];

    db.mockImplementation((table) => {
      if (table === 'customers') {
        return chain({
          first: jest.fn().mockResolvedValue({
            id: 'cust-1',
            has_left_google_review: false,
          }),
        });
      }
      if (table === 'notification_prefs') {
        return chain({
          first: jest.fn().mockResolvedValue({
            sms_enabled: true,
            review_request: true,
          }),
        });
      }
      if (table === 'review_requests') return reviewRequestQueries.shift();
      if (table === 'service_records') return serviceRecordQuery;
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
    });

    const result = await ReviewService.createInline({
      customerId: 'cust-1',
      serviceRecordId: 'sr-1',
    });

    expect(insert.holder.payload).toEqual(expect.objectContaining({
      customer_id: 'cust-1',
      service_record_id: 'sr-1',
      triggered_by: 'auto_inline',
      scheduled_for: expect.any(Date),
      sms_sent_at: null,
      status: 'pending',
    }));
    expect(result).toMatchObject({
      requestId: 'rr-inline',
      token: insert.holder.payload.token,
    });
    expect(result.url).toContain(`/rate/${insert.holder.payload.token}`);
  });

  test('does not rebundle an existing review request that was already sent', async () => {
    db.mockImplementation((table) => {
      if (table === 'customers') {
        return chain({
          first: jest.fn().mockResolvedValue({
            id: 'cust-1',
            has_left_google_review: false,
          }),
        });
      }
      if (table === 'notification_prefs') {
        return chain({
          first: jest.fn().mockResolvedValue({
            sms_enabled: true,
            review_request: true,
          }),
        });
      }
      if (table === 'review_requests') {
        return chain({
          first: jest.fn().mockResolvedValue({
            id: 'rr-sent',
            token: 'token-sent',
            status: 'sent',
            sms_sent_at: new Date('2026-06-03T13:00:00.000Z'),
          }),
        });
      }
      if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed visit
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed scheduled visit
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
    });

    const result = await ReviewService.createInline({
      customerId: 'cust-1',
      serviceRecordId: 'sr-1',
    });

    expect(result).toBeNull();
    expect(shortenOrPassthrough).not.toHaveBeenCalled();
  });

  test('does not create inline review rows when review requests are disabled', async () => {
    db.mockImplementation((table) => {
      if (table === 'customers') {
        return chain({
          first: jest.fn().mockResolvedValue({
            id: 'cust-1',
            has_left_google_review: false,
          }),
        });
      }
      if (table === 'notification_prefs') {
        return chain({
          first: jest.fn().mockResolvedValue({
            sms_enabled: true,
            review_request: false,
          }),
        });
      }
      if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed visit
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed scheduled visit
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
    });

    const result = await ReviewService.createInline({
      customerId: 'cust-1',
      serviceRecordId: 'sr-1',
    });

    expect(result).toBeNull();
    expect(shortenOrPassthrough).not.toHaveBeenCalled();
  });

  test('does not rebundle an existing suppressed inline review request', async () => {
    db.mockImplementation((table) => {
      if (table === 'customers') {
        return chain({
          first: jest.fn().mockResolvedValue({
            id: 'cust-1',
            has_left_google_review: false,
          }),
        });
      }
      if (table === 'notification_prefs') {
        return chain({
          first: jest.fn().mockResolvedValue({
            sms_enabled: true,
            review_request: true,
          }),
        });
      }
      if (table === 'review_requests') {
        return chain({
          first: jest.fn().mockResolvedValue({
            id: 'rr-suppressed',
            token: 'token-suppressed',
            status: 'suppressed',
            sms_sent_at: null,
          }),
        });
      }
      if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed visit
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed scheduled visit
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
    });

    const result = await ReviewService.createInline({
      customerId: 'cust-1',
      serviceRecordId: 'sr-1',
    });

    expect(result).toBeNull();
    expect(shortenOrPassthrough).not.toHaveBeenCalled();
  });

  test('manual create paths send immediately when no future delay is supplied', async () => {
    const originalSendSMS = ReviewService.sendSMS;
    ReviewService.sendSMS = jest.fn().mockResolvedValue();
    const insert = insertReturning({ id: 'rr-admin' });

    db.mockImplementation((table) => {
      if (table === 'customers') {
        return chain({
          first: jest.fn().mockResolvedValue({ id: 'cust-1', city: 'Sarasota' }),
        });
      }
      if (table === 'review_requests') {
        // create() with a manual trigger now runs the shared unscheduled-ask
        // gate stack first (codex #3285 r1 P1): getDeliveredAskStats reads
        // this table (…select → rows) and the queued-ask check (…first). Both
        // must come back empty so the gates pass and the insert proceeds.
        return {
          ...chain({
            whereRaw: jest.fn(function () { return this; }),
            orderByRaw: jest.fn(function () { return this; }),
            limit: jest.fn().mockResolvedValue([]),
            first: jest.fn().mockResolvedValue(null),
          }),
          insert: insert.query.insert,
        };
      }
      if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed visit
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed scheduled visit
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
    });

    try {
      await ReviewService.create({
        customerId: 'cust-1',
        triggeredBy: 'admin',
      });

      expect(insert.holder.payload).toEqual(expect.objectContaining({
        customer_id: 'cust-1',
        triggered_by: 'admin',
        scheduled_for: null,
        status: 'pending',
      }));
      // freshCreate: true (codex #4331 P1, structural pass, finding 1) marks
      // this as the fresh-immediate-send call site so a reservation-write
      // failure that survives a retry throws through _createGated's own
      // persistence-failure cleanup instead of returning a refusal this row
      // can never recover from (scheduled_for stays null either way).
      expect(ReviewService.sendSMS).toHaveBeenCalledWith('rr-admin', { expectedPhone: null, freshCreate: true });
    } finally {
      ReviewService.sendSMS = originalSendSMS;
    }
  });

  test('manual create accelerates an existing pending request for the same service', async () => {
    const originalSendSMS = ReviewService.sendSMS;
    ReviewService.sendSMS = jest.fn().mockResolvedValue();
    const refreshedQuery = chain({
      first: jest.fn().mockResolvedValue({
        id: 'rr-existing',
        status: 'sent',
        sms_sent_at: new Date('2026-06-03T14:01:00.000Z'),
      }),
    });
    const reviewRequestQueries = [
      // Same-service idempotency lookup runs FIRST (codex #3285 r8); the
      // pending-unsent row makes this a RESEND, so the gate stack then runs.
      // 1. per-service-record dedupe lookup.
      chain({
        first: jest.fn().mockResolvedValue({
          id: 'rr-existing',
          service_record_id: 'sr-1',
          status: 'pending',
          sms_sent_at: null,
          scheduled_for: new Date('2026-06-03T16:00:00.000Z'),
        }),
      }),
      // 2. getDeliveredAskStats — no delivered asks.
      chain({
        whereRaw: jest.fn(function () { return this; }),
        orderByRaw: jest.fn(function () { return this; }),
        limit: jest.fn().mockResolvedValue([]),
      }),
      // 3. in-flight composer claim check — none.
      chain({ first: jest.fn().mockResolvedValue(null) }),
      // 4. queued-ask check — returns THIS pending row, so the resend is the
      //    one already_queued outcome allowed through (queuedId match).
      chain({
        whereRaw: jest.fn(function () { return this; }),
        first: jest.fn().mockResolvedValue({
          id: 'rr-existing',
          scheduled_for: new Date('2026-06-03T16:00:00.000Z'),
        }),
      }),
      refreshedQuery,
    ];

    db.mockImplementation((table) => {
      if (table === 'customers') {
        return chain({
          first: jest.fn().mockResolvedValue({ id: 'cust-1', city: 'Sarasota' }),
        });
      }
      if (table === 'review_requests') return reviewRequestQueries.shift();
      if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed visit
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed scheduled visit
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
    });

    try {
      const result = await ReviewService.create({
        customerId: 'cust-1',
        serviceRecordId: 'sr-1',
        triggeredBy: 'tech',
      });

      expect(ReviewService.sendSMS).toHaveBeenCalledWith('rr-existing', { expectedPhone: null });
      expect(result).toMatchObject({ id: 'rr-existing', status: 'sent' });
    } finally {
      ReviewService.sendSMS = originalSendSMS;
    }
  });

  test('requeues inline review rows for retryable bundled completion SMS failures', async () => {
    const updateQuery = chain();
    db.mockImplementation((table) => {
      if (table === 'review_requests') return updateQuery;
      if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed visit
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed scheduled visit
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
    });

    const scheduledFor = new Date('2026-06-03T16:00:00.000Z');
    await ReviewService.markInlineRetryable('rr-inline', scheduledFor);

    expect(updateQuery.update).toHaveBeenCalledWith({
      status: 'pending',
      scheduled_for: scheduledFor,
    });
  });

  test('marks inline delivery only for unsent pending/claimed rows', async () => {
    const updateQuery = chain();
    db.mockImplementation((table) => {
      if (table === 'review_requests') return updateQuery;
      if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed visit
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed scheduled visit
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
    });

    await ReviewService.markInlineDelivered('rr-inline');

    expect(updateQuery.where).toHaveBeenCalledWith({ id: 'rr-inline' });
    expect(updateQuery.whereNull).toHaveBeenCalledWith('sms_sent_at');
    // 'pending' = the dispatch path, 'sending' = the composer's pre-send claim.
    expect(updateQuery.whereIn).toHaveBeenCalledWith('status', ['pending', 'sending']);
    expect(updateQuery.update).toHaveBeenCalledWith(expect.objectContaining({
      scheduled_for: null,
      status: 'sent',
    }));
  });

  test('claimInlineForSend claims conditionally and reports a lost claim', async () => {
    const updateQuery = chain();
    db.mockImplementation((table) => {
      if (table === 'review_requests') return updateQuery;
      if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed visit
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed scheduled visit
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
    });

    expect(await ReviewService.claimInlineForSend('rr-inline')).toBeInstanceOf(Date);
    expect(updateQuery.where).toHaveBeenCalledWith({ id: 'rr-inline', triggered_by: 'auto_inline', status: 'pending' });
    expect(updateQuery.whereNull).toHaveBeenCalledWith('sms_sent_at');
    // A Text-only claim clears the owed email leg; a Both claim stamps it
    // (the Quick Links retry path's evidence the ask asked for an email).
    expect(updateQuery.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'sending', email_leg_owed_at: null }));
    expect(await ReviewService.claimInlineForSend('rr-inline', { emailRequested: true })).toBeInstanceOf(Date);
    expect(updateQuery.update).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'sending', email_leg_owed_at: expect.any(Date) }));

    // A colleague's fresh (non-stale) claim already holds the row — the
    // conditional UPDATE matches nothing, the stale lookup finds nothing,
    // and the caller must reject its own send.
    updateQuery.update.mockResolvedValueOnce(0);
    updateQuery.first.mockResolvedValueOnce(undefined);
    expect(await ReviewService.claimInlineForSend('rr-inline')).toBe(false);
  });

  test('a stale claim with outbound-log evidence is repaired to sent, not reclaimed', async () => {
    const rrQuery = chain();
    const smsLogQuery = chain({ whereNotIn: jest.fn(function () { return this; }) });
    rrQuery.update.mockResolvedValueOnce(0); // pending claim misses
    rrQuery.first.mockResolvedValueOnce({ id: 'rr-inline', token: 'tok-64chars' });
    smsLogQuery.first.mockResolvedValueOnce({ id: 'sms-1' }); // the ask already left
    db.mockImplementation((table) => {
      if (table === 'review_requests') return rrQuery;
      if (table === 'sms_log') return smsLogQuery;
      if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed visit
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed scheduled visit
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
    });

    expect(await ReviewService.claimInlineForSend('rr-inline')).toBe(false);
    // The missing delivered stamp is repaired from the log evidence.
    expect(rrQuery.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'sent' }));
  });

  // A stale claim with NO local log evidence is decided by the PROVIDER —
  // twilio.js swallows post-accept sms_log insert failures, so a missing
  // local row proves nothing on its own.
  function wireStaleClaimNoLocalEvidence() {
    const rrQuery = chain();
    // del: releaseUnsentReservation's own delete for a proven-unsent orphan
    // reservation (codex #4333 P1) rides this same table's mock.
    const smsLogQuery = chain({ whereNotIn: jest.fn(function () { return this; }), del: jest.fn().mockResolvedValue(1) });
    rrQuery.update.mockResolvedValueOnce(0); // pending claim misses
    rrQuery.first.mockResolvedValueOnce({
      id: 'rr-inline', token: 'tok-64chars', customer_id: 'cust-1', claimed_at: new Date('2026-06-03T13:00:00.000Z'),
    });
    smsLogQuery.first.mockResolvedValue(undefined);
    const customersQuery = chain({ first: jest.fn().mockResolvedValue({ phone: '+19415550123' }) });
    db.mockImplementation((table) => {
      if (table === 'review_requests') return rrQuery;
      if (table === 'sms_log') return smsLogQuery;
      if (table === 'customers') return customersQuery;
      if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed visit
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed scheduled visit
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
    });
    return { rrQuery, smsLogQuery };
  }

  test('stale claim, provider unreachable → stays blocked (unknown is not "not sent")', async () => {
    const { findOutboundMessageSince } = require('../services/twilio');
    findOutboundMessageSince.mockResolvedValueOnce({ unavailable: true });
    const { rrQuery } = wireStaleClaimNoLocalEvidence();

    expect(await ReviewService.claimInlineForSend('rr-inline')).toBe(false);
    expect(rrQuery.update).toHaveBeenCalledTimes(1); // only the missed pending claim
  });

  test('stale claim, provider has the message → repaired to sent, not reclaimed', async () => {
    const { findOutboundMessageSince } = require('../services/twilio');
    findOutboundMessageSince.mockResolvedValueOnce({ found: true });
    const { rrQuery } = wireStaleClaimNoLocalEvidence();

    expect(await ReviewService.claimInlineForSend('rr-inline')).toBe(false);
    expect(findOutboundMessageSince).toHaveBeenCalledWith(expect.objectContaining({
      to: '+19415550123', bodyFragment: 'tok-64chars',
    }));
    expect(rrQuery.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'sent' }));
  });

  test('stale claim, provider confirms nothing left → pre-provider crash, claim released, and its orphaned reservation is released too (codex #4333 P1)', async () => {
    const { findOutboundMessageSince } = require('../services/twilio');
    // The numbers the customer holds now, then the recipient-less pass that
    // covers a number changed or merged since the claim — "nothing left"
    // means both came back empty.
    findOutboundMessageSince.mockResolvedValueOnce({ found: false });
    findOutboundMessageSince.mockResolvedValueOnce({ found: false });
    const { rrQuery, smsLogQuery } = wireStaleClaimNoLocalEvidence();
    rrQuery.update.mockResolvedValueOnce(1); // the reclaim

    expect(await ReviewService.claimInlineForSend('rr-inline')).toBeInstanceOf(Date);
    expect(rrQuery.update).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'sent' }));
    // The composer's lock-held reservation (correlated by review_request_id
    // — codex #4333 P1) is what this releases: a crash between its commit
    // and sendAndSettle otherwise leaves it stranded, blocking the
    // recovered send this same call just proved should proceed for the
    // full 72h spacing window, then aging into a hidden, uncounted orphan.
    expect(smsLogQuery.del).toHaveBeenCalledTimes(1);
  });


  test('reviewSmsAllowedNow refuses deleted / already-reviewed customers, an exclusive email channel, and fails closed on a read failure', async () => {
    const prefsQuery = chain();
    const customersQuery = chain();
    customersQuery.first.mockResolvedValue({ id: 'cust-1', deleted_at: null, has_left_google_review: false });
    db.mockImplementation((table) => {
      if (table === 'notification_prefs') return prefsQuery;
      if (table === 'customers') return customersQuery;
      if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed visit
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed scheduled visit
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
    });

    // Live customer state the mint-time check can't see: a draft can outlive
    // an archive or the CSR's already-reviewed toggle.
    customersQuery.first.mockResolvedValueOnce({ id: 'cust-1', deleted_at: new Date(), has_left_google_review: false });
    prefsQuery.first.mockResolvedValueOnce(null);
    expect(await ReviewService.reviewSmsAllowedNow('cust-1')).toEqual({ allowed: false, reason: 'customer_deleted' });

    customersQuery.first.mockResolvedValueOnce({ id: 'cust-1', deleted_at: null, has_left_google_review: true });
    prefsQuery.first.mockResolvedValueOnce(null);
    expect(await ReviewService.reviewSmsAllowedNow('cust-1')).toEqual({ allowed: false, reason: 'already_reviewed' });

    prefsQuery.first.mockResolvedValueOnce({ review_request: true, sms_enabled: true, review_request_channel: 'email' });
    expect(await ReviewService.reviewSmsAllowedNow('cust-1')).toEqual({ allowed: false, reason: 'email_only' });

    prefsQuery.first.mockResolvedValueOnce({ review_request: true, sms_enabled: true, review_request_channel: 'both' });
    expect(await ReviewService.reviewSmsAllowedNow('cust-1')).toEqual({ allowed: true });

    prefsQuery.first.mockResolvedValueOnce(null); // no row — SMS consent is re-checked downstream
    expect(await ReviewService.reviewSmsAllowedNow('cust-1')).toEqual({ allowed: true });

    prefsQuery.first.mockRejectedValueOnce(new Error('db down'));
    expect(await ReviewService.reviewSmsAllowedNow('cust-1')).toEqual({ allowed: false, reason: 'prefs_unavailable' });
  });

  // Quick Links "Both": the emailed copy of an inline ask (owner ruling 2026-09-03).
  describe('findInlineAwaitingEmail', () => {
    test('finds the latest texted Both row whose email leg is still owed, inside the cooldown window', async () => {
      const q = chain({ first: jest.fn().mockResolvedValue({ id: 'rr-texted', status: 'sent', sms_sent_at: new Date() }) });
      db.mockImplementation((table) => {
        if (table === 'review_requests') return q;
        if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed visit
        if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed scheduled visit
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
      });

      expect(await ReviewService.findInlineAwaitingEmail('cust-1')).toEqual({ id: 'rr-texted' });
      expect(q.where).toHaveBeenCalledWith({ customer_id: 'cust-1', triggered_by: 'auto_inline' });
      // Texted rows in ANY later lifecycle status (opened / rated …) plus
      // stranded 'sending' claims (r16 P2) — no status list.
      expect(q.where).toHaveBeenCalledWith(expect.any(Function));
      // …but never a row the customer already answered / that was stopped (r17 P2).
      expect(q.whereNotIn).toHaveBeenCalledWith('status', ['completed', 'stopped', 'suppressed', 'failed', 'rated']);
      expect(q.whereNull).toHaveBeenCalledWith('submitted_at');
      expect(q.whereNull).toHaveBeenCalledWith('rated_at');
      expect(q.whereNull).toHaveBeenCalledWith('redirected_at');
      // …nor a non-promoter draft score (score set, category not promoter) — r19 P2.
      const draftPredicate = q.where.mock.calls.map(([a]) => a).filter((a) => typeof a === 'function').pop();
      const qb = { whereNull: jest.fn(() => qb), orWhere: jest.fn(() => qb), whereNotNull: jest.fn(() => qb) };
      draftPredicate(qb);
      expect(qb.whereNull).toHaveBeenCalledWith('score');
      expect(qb.orWhere).toHaveBeenCalledWith({ category: 'promoter' });
      expect(q.whereNull).toHaveBeenCalledWith('sent_at');
      // Only asks that requested an email leg (and still owe it) match —
      // never a Text-only or completion-SMS ask (GH Codex #3856 r8 P1).
      expect(q.whereNotNull).toHaveBeenCalledWith('email_leg_owed_at');
      expect(q.where).toHaveBeenCalledWith('email_leg_owed_at', '>=', expect.any(Date));
      expect(q.orderBy).toHaveBeenCalledWith('email_leg_owed_at', 'desc');
      expect(q.update).not.toHaveBeenCalled();
      expect(await ReviewService.findInlineAwaitingEmail(null)).toBeNull();
    });

    test('a stranded claim (text left, delivered stamp lost) is repaired from evidence and offered; no evidence = not this row (r10 P2)', async () => {
      const stranded = { id: 'rr-stranded', status: 'sending', token: 'tok-64chars', customer_id: 'cust-1', claimed_at: new Date(), sms_sent_at: null };
      const rrQuery = chain({ first: jest.fn().mockResolvedValue(stranded) });
      const smsLogQuery = chain({ whereNotIn: jest.fn(function () { return this; }) });
      smsLogQuery.first.mockResolvedValueOnce({ id: 'sms-1' }); // the ask already left
      db.mockImplementation((table) => {
        if (table === 'review_requests') return rrQuery;
        if (table === 'sms_log') return smsLogQuery;
        if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed visit
        if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed scheduled visit
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
      });
      expect(await ReviewService.findInlineAwaitingEmail('cust-1')).toEqual({ id: 'rr-stranded' });
      expect(rrQuery.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'sent', sms_sent_at: expect.any(Date) }));

      // No local row and the provider positively has nothing → not this row.
      rrQuery.update.mockClear();
      smsLogQuery.first.mockResolvedValue(undefined);
      const customersQuery = chain({ first: jest.fn().mockResolvedValue({ phone: '+19415550123' }) });
      db.mockImplementation((table) => {
        if (table === 'review_requests') return rrQuery;
        if (table === 'sms_log') return smsLogQuery;
        if (table === 'customers') return customersQuery;
        if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed visit
        if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed scheduled visit
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
      });
      require('../services/twilio').findOutboundMessageSince.mockResolvedValueOnce({ found: false });
      require('../services/twilio').findOutboundMessageSince.mockResolvedValueOnce({ found: false });
      expect(await ReviewService.findInlineAwaitingEmail('cust-1')).toBeNull();
      expect(rrQuery.update).not.toHaveBeenCalled();

      // Provider unreachable = unknown: throws so the route fails closed (r14 P2).
      require('../services/twilio').findOutboundMessageSince.mockResolvedValueOnce({ unavailable: true });
      await expect(ReviewService.findInlineAwaitingEmail('cust-1')).rejects.toThrow(/evidence unavailable/);
      expect(rrQuery.update).not.toHaveBeenCalled();
    });
  });

  describe('sendInlineEmailCopy', () => {
    const EmailLib = require('../services/email-template-library');
    let rrUpdate;
    const wire = ({ prefs, prefsThrow = false, email = 'megan@example.com', customerRow = {}, requestRow = {}, technicianName = null } = {}) => {
      rrUpdate = jest.fn().mockResolvedValue(1);
      // The claim's sent_at is COALESCE(sent_at, now) — a raw binding.
      db.raw = (sql, bindings) => ({ sql, bindings });
      getServiceContact.mockReturnValue({ email, name: 'Megan Example' });
      db.mockImplementation((table) => {
        if (table === 'review_requests') {
          const q = chain({
            first: jest.fn().mockResolvedValue({ id: 'rr-1', customer_id: 'cust-1', token: 'tok-1', status: 'sent', ...requestRow }),
            update: rrUpdate,
          });
          // A real promise: the pre-dispatch owed clear is awaited directly,
          // the sent stamp goes through .catch().
          q.update = jest.fn((patch) => rrUpdate(patch));
          return q;
        }
        if (table === 'customers') {
          return chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Megan', city: 'Bradenton', ...customerRow }) });
        }
        if (table === 'technicians') {
          // the by-id name lookup for a row that carries technician_id but no tech_name
          return { where: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue(technicianName ? { name: technicianName } : undefined) };
        }
        if (table === 'notification_prefs') {
          if (prefsThrow) return chain({ first: jest.fn().mockRejectedValue(new Error('db down')) });
          return chain({ first: jest.fn().mockResolvedValue(prefs) });
        }
        if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed visit
        if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed scheduled visit
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
      });
    };

    test('clears any legacy owed-leg marker and returns email_review_requests_disabled with zero SendGrid calls (owner 2026-12-21)', async () => {
      wire({ prefs: { review_request: true, email_enabled: true } });
      expect(await ReviewService.sendInlineEmailCopy('rr-1')).toEqual({ sent: false, reason: 'email_review_requests_disabled' });
      expect(rrUpdate).toHaveBeenCalledWith({ email_leg_owed_at: null });
      expect(EmailLib.sendTemplate).not.toHaveBeenCalled();

      rrUpdate.mockClear();
      expect(await ReviewService.sendInlineEmailCopy(null)).toEqual({ sent: false, reason: 'no_request' });
      expect(rrUpdate).not.toHaveBeenCalled();
    });

    test('_sendOutreachEmail re-reads the contact\'s OWN email switch at the dispatch boundary: a decline that lands during the library\'s awaits aborts before the provider, terminal opted_out (codex #6363 r22)', async () => {
      process.env.GATE_CONTACT_LOGIN = 'true';
      const rrUpdate = jest.fn().mockResolvedValue(1);
      try {
        // The customer row as of the handoff (codex r27 P2: re-read so a removed contact is held too).
        const liveRow = { id: 'cust-1', phone: '+19415550101', service_contact_phone: '+19415550202', service_contact_email: 'megan@example.com' };
        const wireHandoff = ({ prefRows, customerRow = liveRow }) => db.mockImplementation((table) => {
          if (table === 'review_requests') return chain({ update: rrUpdate });
          if (table === 'customers') return chain({ first: jest.fn().mockResolvedValue(customerRow) });
          if (table === 'service_contact_notification_prefs') return chain({ select: jest.fn().mockResolvedValue(prefRows) });
          if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
          throw new Error(`Unexpected table query: ${table}`);
        });
        // The contact's row: email off — written between sendOutreachTouch's read and the handoff.
        wireHandoff({ prefRows: [{ phone_key: '9415550202', email_enabled: false }] });
        const args = { request: { id: 'rr-11' }, customer: { id: 'cust-1', first_name: 'Megan' }, contact: { email: 'megan@example.com', name: 'Megan', phone: '+19415550202', role: 'service_contact' }, reviewUrl: 'https://x/rate/t', techName: 'Adam', manageRetryVia: null };
        const abortIfDeclined = async (opts) => {
          if ((await opts.onQueued({ id: 'em-11' })) === false) return { sent: false, aborted: true, reason: 'aborted_by_caller_before_dispatch' };
          throw new Error('must not dispatch');
        };
        EmailLib.sendTemplate.mockImplementationOnce(abortIfDeclined);
        expect(await ReviewService._sendOutreachEmail(args)).toEqual({ ok: false, blocked: true, terminal: true, channel: 'email', requestId: 'rr-11', reason: 'opted_out' });
        expect(rrUpdate).toHaveBeenCalledWith({ status: 'suppressed' });
        // The holder removed the contact between the resolution and the handoff: held the same way (codex r27 P2).
        wireHandoff({ prefRows: [], customerRow: { ...liveRow, service_contact_phone: null, service_contact_email: null } });
        EmailLib.sendTemplate.mockImplementationOnce(abortIfDeclined);
        expect(await ReviewService._sendOutreachEmail(args)).toEqual({ ok: false, blocked: true, terminal: true, channel: 'email', requestId: 'rr-11', reason: 'opted_out' });
        // Email still on and the contact still listed at the handoff: dispatched as before.
        wireHandoff({ prefRows: [] });
        EmailLib.sendTemplate.mockImplementationOnce(async (opts) => { await opts.onQueued({ id: 'em-12' }); return { sent: true }; });
        expect(await ReviewService._sendOutreachEmail(args)).toEqual({ ok: true, sent: true, channel: 'email', requestId: 'rr-11' });
      } finally {
        delete process.env.GATE_CONTACT_LOGIN;
      }
    });

    test('_sendOutreachEmail (one-off): a post-dispatch throw is uncertain — counted as the ask, never "try again" (r9 P2)', async () => {
      const rrUpdateOneOff = jest.fn().mockResolvedValue(1);
      db.mockImplementation((table) => {
        // The row's status stays 'sent'/'failed' here, never 'sending': these
        // throws are all a definite provider outcome, not the uncertain hold.
        if (table === 'review_requests') return chain({ update: rrUpdateOneOff, first: jest.fn().mockResolvedValue({ status: 'sent' }) });
        if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed visit
        if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed scheduled visit
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
      });
      const args = { request: { id: 'rr-7' }, customer: { id: 'cust-1', first_name: 'Megan' }, contact: { email: 'megan@example.com', name: 'Megan' }, reviewUrl: 'https://x/rate/t', techName: 'Adam', manageRetryVia: null };

      EmailLib.sendTemplate.mockImplementationOnce(async (opts) => {
        await opts.onQueued({ id: 'em-7' });
        throw new Error('post-dispatch bookkeeping failed');
      });
      expect(await ReviewService._sendOutreachEmail(args)).toEqual({ ok: false, terminal: true, channel: 'email', requestId: 'rr-7', reason: 'email_uncertain' });
      expect(rrUpdateOneOff).toHaveBeenCalledWith(expect.objectContaining({ status: 'sent', sent_at: expect.any(Date) }));

      // A REAL send whose sent stamp is lost twice must not read as "sent":
      // the row would be invisible to the gates (r12 P2). Once lost = fine.
      rrUpdateOneOff.mockClear();
      rrUpdateOneOff.mockRejectedValueOnce(new Error('db down')).mockRejectedValueOnce(new Error('db down'));
      EmailLib.sendTemplate.mockResolvedValueOnce({ sent: true });
      expect(await ReviewService._sendOutreachEmail(args)).toEqual({ ok: false, terminal: true, channel: 'email', requestId: 'rr-7', reason: 'email_sent_unrecorded' });
      rrUpdateOneOff.mockClear();
      rrUpdateOneOff.mockRejectedValueOnce(new Error('db blip'));
      EmailLib.sendTemplate.mockResolvedValueOnce({ sent: true });
      expect(await ReviewService._sendOutreachEmail(args)).toEqual({ ok: true, sent: true, channel: 'email', requestId: 'rr-7' });
      // A sequence step keeps its retry contract even when the stamp is lost.
      rrUpdateOneOff.mockRejectedValueOnce(new Error('db down')).mockRejectedValueOnce(new Error('db down'));
      EmailLib.sendTemplate.mockResolvedValueOnce({ sent: true });
      expect(await ReviewService._sendOutreachEmail({ ...args, manageRetryVia: 'sequence' })).toMatchObject({ ok: true, sent: true });

      // Lost twice: no cooldown guard in the DB → the distinct reason tells
      // the operator not to send again (r13 P2).
      rrUpdateOneOff.mockClear();
      rrUpdateOneOff.mockRejectedValueOnce(new Error('db down')).mockRejectedValueOnce(new Error('db down'));
      EmailLib.sendTemplate.mockImplementationOnce(async (opts) => { await opts.onQueued({ id: 'em-10' }); throw new Error('post-dispatch'); });
      expect(await ReviewService._sendOutreachEmail(args)).toMatchObject({ terminal: true, reason: 'email_uncertain_unrecorded' });

      // The cooldown stamp is the duplicate guard: retried once (r11 P2).
      rrUpdateOneOff.mockClear();
      rrUpdateOneOff.mockRejectedValueOnce(new Error('db blip'));
      EmailLib.sendTemplate.mockImplementationOnce(async (opts) => { await opts.onQueued({ id: 'em-9' }); throw new Error('post-dispatch'); });
      expect(await ReviewService._sendOutreachEmail(args)).toMatchObject({ reason: 'email_uncertain' });
      expect(rrUpdateOneOff).toHaveBeenCalledTimes(2);

      // A definite 4xx after dispatch: failed, no cooldown stamp (r16 P2).
      rrUpdateOneOff.mockClear();
      EmailLib.sendTemplate.mockImplementationOnce(async (opts) => {
        await opts.onQueued({ id: 'em-7b' });
        const err = new Error('SendGrid 400');
        err.status = 400;
        throw err;
      });
      expect(await ReviewService._sendOutreachEmail(args)).toEqual({ ok: false, terminal: true, channel: 'email', requestId: 'rr-7', reason: 'email_send_failed' });
      expect(rrUpdateOneOff).toHaveBeenCalledWith({ status: 'failed' });
      expect(rrUpdateOneOff).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'sent' }));

      // Pre-dispatch (no onQueued): nothing reached SendGrid — the plain failure.
      rrUpdateOneOff.mockClear();
      EmailLib.sendTemplate.mockRejectedValueOnce(new Error('template missing'));
      expect(await ReviewService._sendOutreachEmail(args)).toEqual({ ok: false, terminal: true, channel: 'email', requestId: 'rr-7', reason: 'email_send_failed' });
      expect(rrUpdateOneOff).toHaveBeenCalledWith({ status: 'failed' });

      // A sequence step keeps its retry contract (step-stable idempotency key).
      EmailLib.sendTemplate.mockImplementationOnce(async (opts) => {
        await opts.onQueued({ id: 'em-8' });
        throw new Error('post-dispatch bookkeeping failed');
      });
      expect(await ReviewService._sendOutreachEmail({ ...args, manageRetryVia: 'sequence' })).toEqual({ ok: false, retryable: true, channel: 'email', requestId: 'rr-7' });
    });

  });

  test('sendOutreachTouch strictChannel: email channel refuses instead of swapping to SMS', async () => {
    const insert = jest.fn();
    getServiceContact.mockReturnValue({ email: '', name: 'Megan' });
    getServiceContactSmsRecipient.mockReturnValue({ phone: '+19415550101', name: 'Megan' });
    db.mockImplementation((table) => {
      if (table === 'notification_prefs') {
        return chain({ first: jest.fn().mockResolvedValue({ review_request: true, sms_enabled: true, email_enabled: true }) });
      }
      if (table === 'review_requests') return { ...chain({ first: jest.fn().mockResolvedValue(null) }), insert };
      return chain({ first: jest.fn().mockResolvedValue(null) });
    });
    const customer = { id: 'cust-1', first_name: 'Megan', city: 'Bradenton' };

    // Email review requests are off: refused without falling back to SMS.
    const strict = await ReviewService.sendOutreachTouch({ customer, channel: 'email', strictChannel: true });
    expect(strict).toMatchObject({ ok: false, reason: 'email_review_requests_disabled', terminal: true });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
  });

  test('composer mint refuses an email-only review preference', async () => {
    const insert = insertReturning({ id: 'rr-new', token: null });
    db.mockImplementation((table) => {
      if (table === 'customers') {
        return chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', has_left_google_review: false }) });
      }
      if (table === 'notification_prefs') {
        return chain({ first: jest.fn().mockResolvedValue({ review_request: true, sms_enabled: true, review_request_channel: 'email' }) });
      }
      if (table === 'review_requests') {
        return { ...chain({ first: jest.fn().mockResolvedValue(null) }), insert: insert.query.insert };
      }
      if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed visit
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed scheduled visit
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
    });

    expect(await ReviewService.createInline({ customerId: 'cust-1', armSafetyNet: false })).toBeNull();
    expect(insert.query.insert).not.toHaveBeenCalled();
  });

  test('claim token fences mark/release and the pre-provider check — a superseded holder cannot act', async () => {
    const rrQuery = chain();
    db.mockImplementation((table) => {
      if (table === 'review_requests') return rrQuery;
      if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed visit
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed scheduled visit
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
    });
    const mine = new Date('2026-06-03T14:00:00.000Z');
    const theirs = new Date('2026-06-03T14:11:00.000Z'); // a later reclaim

    // Fenced mark + release scope the UPDATE to the token the caller holds.
    await ReviewService.markInlineDelivered('rr-inline', mine);
    expect(rrQuery.where).toHaveBeenCalledWith('claimed_at', mine);
    await ReviewService.releaseInlineClaim('rr-inline', mine);
    expect(rrQuery.where).toHaveBeenCalledWith('claimed_at', mine);

    // Pre-provider fence: the row now carries the reclaim's token.
    rrQuery.first.mockResolvedValueOnce({ claimed_at: theirs });
    expect(await ReviewService.inlineClaimStillHeld('rr-inline', mine)).toBe(false);
    rrQuery.first.mockResolvedValueOnce({ claimed_at: mine });
    expect(await ReviewService.inlineClaimStillHeld('rr-inline', mine)).toBe(true);
  });

  test('a live composer claim blocks every canonical one-off ask path via the gates', async () => {
    // The composer's row is 'sending' + unscheduled: invisible to the queued
    // arm and the delivered stats, yet about to text — the in-flight arm
    // must refuse a concurrent /trigger or satisfaction ask.
    const statsSpy = jest.spyOn(ReviewService, 'getDeliveredAskStats').mockResolvedValue({ count: 0, lastAt: null });
    const rrQuery = chain();
    rrQuery.first.mockResolvedValueOnce({ id: 'rr-in-flight' });
    db.mockImplementation((table) => {
      if (table === 'review_requests') return rrQuery;
      if (table === 'review_sequences') return chain({ first: jest.fn().mockResolvedValue(null) });
      if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed visit
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed scheduled visit
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
    });

    expect(await ReviewService.checkUnscheduledAskGates('cust-1')).toEqual({ allowed: false, outcome: 'in_flight' });
    expect(rrQuery.where).toHaveBeenCalledWith({ customer_id: 'cust-1', status: 'sending' });
    expect(rrQuery.where).toHaveBeenCalledWith('claimed_at', '>=', expect.any(Date));
    statsSpy.mockRestore();
  });

  test('releaseInlineClaim hands a claimed row back to pending', async () => {
    const updateQuery = chain();
    db.mockImplementation((table) => {
      if (table === 'review_requests') return updateQuery;
      if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed visit
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed scheduled visit
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
    });

    await ReviewService.releaseInlineClaim('rr-inline');

    expect(updateQuery.where).toHaveBeenCalledWith({ id: 'rr-inline', status: 'sending' });
    expect(updateQuery.whereNull).toHaveBeenCalledWith('sms_sent_at');
    expect(updateQuery.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'pending' }));
  });

  test('composer mint (armSafetyNet:false) inserts an UNSCHEDULED row', async () => {
    const insert = insertReturning({ id: 'rr-composer', token: null });
    db.mockImplementation((table) => {
      if (table === 'customers') {
        return chain({
          first: jest.fn().mockResolvedValue({ id: 'cust-1', has_left_google_review: false }),
        });
      }
      if (table === 'notification_prefs') {
        return chain({ first: jest.fn().mockResolvedValue(null) });
      }
      if (table === 'review_requests') {
        return {
          ...chain({ first: jest.fn().mockResolvedValue(null) }),
          insert: insert.query.insert,
        };
      }
      if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed visit
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed scheduled visit
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
    });

    const result = await ReviewService.createInline({
      customerId: 'cust-1',
      armSafetyNet: false,
    });

    expect(insert.holder.payload).toEqual(expect.objectContaining({
      customer_id: 'cust-1',
      triggered_by: 'auto_inline',
      scheduled_for: null,
      status: 'pending',
    }));
    expect(result.requestId).toBe('rr-composer');
  });

  test('composer mint reuses an existing pending unscheduled row instead of stacking tokens', async () => {
    const insert = insertReturning({ id: 'rr-new', token: null });
    db.mockImplementation((table) => {
      if (table === 'customers') {
        return chain({
          first: jest.fn().mockResolvedValue({ id: 'cust-1', has_left_google_review: false }),
        });
      }
      if (table === 'notification_prefs') {
        return chain({ first: jest.fn().mockResolvedValue(null) });
      }
      if (table === 'review_requests') {
        return {
          ...chain({
            first: jest.fn().mockResolvedValue({
              id: 'rr-open-tab',
              token: 'token-open-tab',
              status: 'pending',
              sms_sent_at: null,
              scheduled_for: null,
            }),
          }),
          insert: insert.query.insert,
        };
      }
      if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed visit
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed scheduled visit
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
    });

    const result = await ReviewService.createInline({
      customerId: 'cust-1',
      armSafetyNet: false,
    });

    expect(result).toMatchObject({ requestId: 'rr-open-tab', token: 'token-open-tab' });
    expect(insert.query.insert).not.toHaveBeenCalled();
  });

  test('composer reuse also matches a row mid-claim and reuses its short URL', async () => {
    const { existingShortUrlFor } = require('../services/short-url');
    // Another tab's /sms is between claim and delivery-mark: status 'sending'.
    // Minting a fresh token here would ride past the claim gate — the reuse
    // query must see the claimed row too.
    const rrChain = chain({
      first: jest.fn().mockResolvedValue({
        id: 'rr-claimed',
        token: 'token-claimed',
        status: 'sending',
        sms_sent_at: null,
        scheduled_for: null,
      }),
    });
    db.mockImplementation((table) => {
      if (table === 'customers') {
        return chain({
          first: jest.fn().mockResolvedValue({ id: 'cust-1', has_left_google_review: false }),
        });
      }
      if (table === 'notification_prefs') {
        return chain({ first: jest.fn().mockResolvedValue(null) });
      }
      if (table === 'review_requests') return rrChain;
      if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed visit
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed scheduled visit
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
    });
    // The row already has a minted code — the second insert must carry the
    // SAME short URL, or its body slips past the /sms linkInBody claim gate.
    existingShortUrlFor.mockResolvedValueOnce('https://portal.wavespestcontrol.com/s/abc123');

    const result = await ReviewService.createInline({
      customerId: 'cust-1',
      armSafetyNet: false,
    });

    expect(rrChain.whereIn).toHaveBeenCalledWith('status', ['pending', 'sending']);
    expect(result).toMatchObject({
      requestId: 'rr-claimed',
      token: 'token-claimed',
      url: 'https://portal.wavespestcontrol.com/s/abc123',
    });
    expect(shortenOrPassthrough).not.toHaveBeenCalled();
  });

  test('manual-ask detection recognizes the seeded Yelp and Facebook write-a-review links', async () => {
    for (const body of [
      'Review us on Yelp here: yelp.com/writeareview/biz/waves-pest-control-bradenton-6',
      'Review us on Facebook here: facebook.com/wavespestcontrol/reviews',
    ]) {
      db.mockImplementation((table) => {
        if (table === 'sms_log') {
          return chain({
            whereNotIn: jest.fn(function () { return this; }),
            select: jest.fn().mockResolvedValue([
              { message_body: body, created_at: new Date('2026-06-01T12:00:00.000Z') },
            ]),
          });
        }
        if (table === 'review_requests') {
          return chain({ select: jest.fn().mockResolvedValue([]) });
        }
        if (table === 'service_records') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed visit
        if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis() }); // click guard: no completed scheduled visit
      if (table === 'google_reviews') return chain({ first: jest.fn().mockResolvedValue(undefined) }); // click guard: no matcher decision names the customer
      if (table === 'notification_prefs') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected table query: ${table}`);
      });

      const detected = await ReviewService.manualReviewAskSentRecently('cust-1');
      expect(detected).toBe(true);
    }
  });
});
