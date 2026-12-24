// The composer's per-customer link builders: pay-balance anchor selection
// across account siblings (oldest open invoice wins; incomplete reads
// suppress the amount, never understate it), the estimate pick honoring
// isEstimateCustomerViewable, and the review builder's already-reviewed
// short-circuit. Route-level resolution is covered by
// admin-communications-customer-link.test.js.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../utils/portal-url', () => ({ publicPortalUrl: () => 'https://portal.wavespestcontrol.com' }));
jest.mock('../services/short-url', () => ({
  shortenOrPassthrough: jest.fn(async (longUrl) => longUrl),
  existingShortUrlFor: jest.fn(async () => null),
  invoiceShortCodePrefix: jest.fn(() => 'wpc-test'),
  shortLinkBaseUrl: () => 'https://wavespest.co',
}));
jest.mock('../services/payer-statement-email', () => ({ markStatementSent: jest.fn() }));
jest.mock('../services/open-balance', () => ({ openBalanceSummary: jest.fn() }));
jest.mock('../services/pay-combined', () => ({
  combinedEligibleSiblings: jest.fn(async () => null),
  amountDueCents: jest.fn((inv) => Math.round((inv.amount_due ?? 0) * 100)),
}));
jest.mock('../services/referral-engine', () => ({
  resolvePromoter: jest.fn(),
  getLiveSettings: jest.fn(async () => ({ program_active: true })),
  step2FriendCreditCentsOf: jest.fn(() => 0),
}));
jest.mock('../services/referral-inbound', () => ({ customerForCode: jest.fn(async () => ({ id: 'c1' })) }));
// buildConsultationLink's own lead-resolution logic (customerId vs a
// caller-supplied leadId override) is what this file tests; the SMS-
// template render + fallback contract is lead-consultation-link.test.js's.
jest.mock('../services/lead-consultation-link', () => ({
  buildLeadConsultationSmsLine: jest.fn(),
}));
jest.mock('../routes/estimate-public', () => ({
  isEstimateCustomerViewable: jest.fn(),
  findLinkedUpcomingAppointment: jest.fn(),
  adoptionServiceModesForContract: jest.fn(() => ['recurring']),
}));
jest.mock('../services/autopay-setup-link', () => ({ requestAutopaySetupLink: jest.fn(), setupLinkIneligibility: jest.fn(), KIND: 'customer' }));
// Only the Auto Pay and receipt picker gates read true — every other gate (the
// pricing-authority send gate the estimate builder consults) stays off.
// leadInspectionLinkLive defaults true — checkConsultationLinkSend's own
// describe block below controls it per test.
jest.mock('../config/feature-gates', () => ({
  isEnabled: jest.fn((g) => ['autopayCustomerSms', 'composerReceiptLinks'].includes(g)),
  leadInspectionLinkLive: jest.fn(() => true),
  partnerReferralTextsLive: jest.fn(() => false),
}));
jest.mock('../services/appointment-card-request', () => ({
  claimCardLinkSend: jest.fn(),
  markCardLinkSendOutcome: jest.fn(),
  startInvitationEmailLeg: jest.fn(),
  TEMPLATE_KEY: 'secure_appointment_card',
  PLAN_TEMPLATE_KEY: 'secure_appointment_card_plans',
  planInviteApplies: jest.fn(async () => false),
  renderTemplate: jest.fn(),
  requestCardForAppointment: jest.fn(),
  dateLineFor: jest.fn(() => ' on Tue, Sep 8'),
}));
jest.mock('../services/appointment-link', () => ({ buildAppointmentLink: jest.fn() }));
jest.mock('../services/prep-guide-sender', () => ({
  PREP_CONFIG: {
    flea: { label: 'Flea Treatment', serviceKeywords: ['flea'], emailTemplateKey: 'prep.flea' },
    bed_bug: { label: 'Bed Bug Treatment Service', serviceKeywords: ['bed bug'], emailTemplateKey: 'prep.bed_bug' },
    // A standalone guide: no service family, no visit — the prep-link scan
    // must skip it, not read serviceKeywords[0] (GH Codex #3953 r1 P1).
    sprinkler_timer: { label: 'Sprinkler Timer Guide', guide: true, emailTemplateKey: 'prep.sprinkler_timer' },
  },
  nextUpcomingVisit: jest.fn(),
  settleHeldEnrollment: jest.fn(async () => {}),
}));
jest.mock('../services/project-email', () => ({
  ensureServicePrepToken: jest.fn(),
  // The email path's scrubbed customer-facing title (fee cues + recorded
  // amounts) — the composer must go through it, never the raw column.
  projectTitle: jest.fn((project) => `[safe] ${project.title}`),
}));
// The report viewer's own segment parser is real; the vanity path builder
// (which numbers the customer's reports through the DB) is stubbed.
jest.mock('../services/project-report-links', () => ({
  ...jest.requireActual('../services/project-report-links'),
  projectReportPathForProject: jest.fn(async (_db, project, customer) => `/report/project/${String(customer?.first_name || 'customer').toLowerCase()}-${String(project.report_token).slice(0, 12)}`),
}));
jest.mock('../services/email-template-library', () => ({ loadTemplateByKey: jest.fn() }));
// The receipt route's own payment resolution (metadata → PI / charge →
// manual description); the receipt quick link orders and vets by it.
jest.mock('../services/receipt-payment', () => ({ loadPaymentForInvoice: jest.fn(async () => null) }));
// The messaging policy's own receipt-text consent (payment_receipt purpose):
// the receipt quick link runs the real validators before offering a link.
jest.mock('../services/messaging/validators/consent', () => ({
  loadContactState: jest.fn(async () => ({ prefs: {}, customer: { id: 'c2', phone: '+19415550100' }, lookupFailed: false })),
  checkConsentForPurpose: jest.fn(async () => ({ ok: true })),
}));
jest.mock('../services/messaging/validators/suppression', () => ({
  loadSuppressionState: jest.fn(async (_input, state) => state),
  checkSuppression: jest.fn(async () => ({ ok: true })),
}));
// The real predicate: typedReportDelivery set to anything but auto_send is
// suppressed (internal_only / disabled typed reports 404 publicly).
jest.mock('../routes/reports-public', () => ({
  suppressedTypedReport: (record) => {
    let notes = record?.structured_notes;
    if (typeof notes === 'string') { try { notes = JSON.parse(notes); } catch { notes = null; } }
    const mode = notes && typeof notes === 'object' ? notes.typedReportDelivery : null;
    return Boolean(mode) && mode !== 'auto_send';
  },
}));
// The writer's predicate is real (pure); nothing in the builder writes.
jest.mock('../routes/admin-contracts', () => ({
  createShareLink: jest.fn(),
  deliveredLiveShareLink: jest.requireActual('../routes/admin-contracts').deliveredLiveShareLink,
  shareLinkWritableStatuses: jest.requireActual('../routes/admin-contracts').shareLinkWritableStatuses,
  unsignableContractReason: jest.requireActual('../routes/admin-contracts').unsignableContractReason,
}));
// The public prep page's own resolver (token → source; expiry enforced there).
jest.mock('../routes/prep-public', () => ({ resolvePrepSource: jest.fn() }));
jest.mock('../services/payer-statement-settle', () => ({
  PAYABLE_STATEMENT_STATUSES: new Set(['finalized', 'sent', 'viewed']),
  isPayableStatementStatus: (s) => ['finalized', 'sent', 'viewed'].includes(s),
}));
// getTemplate strips https:// from owned portal hosts before returning —
// the mocked render mirrors that, and the comparison helper is the real
// contract the builder must use.
jest.mock('../routes/admin-sms-templates', () => ({
  hasStopLine: (body) => /Reply STOP to opt out\./.test(String(body || '')),
}));
jest.mock('../services/review-request', () => ({
  createInline: jest.fn(),
  checkUnscheduledAskGates: jest.fn(async () => ({ allowed: true })),
}));
// The send-time click guard the builder consults (own real suite: review-sequences).
jest.mock('../services/review-click-guard', () => ({
  touchSuppressedByClick: jest.fn(async () => false),
  REVIEW_LINK_CLICKED_REASON: 'This customer already tapped their Google review link, so no further review request is sent.',
}));
// The builder runs gate+mint under the review advisory lock — run the body
// inline; the skipped path is exercised explicitly.
jest.mock('../utils/cron-lock', () => ({ runExclusive: jest.fn(async (_key, fn) => fn()) }));

let mockBuilders = {};
// short_codes defaults to an empty lookup: the stray-credential scan
// (Codex #4709 r20) checks code-shaped windows in every message.
// A moving page is always live, so the stray-token scan reads customer_moves for any 48-hex run in a body:
// default to no live move unless a test wires one.
const mockDb = jest.fn((table) => mockBuilders[table]
  || (table === 'short_codes' ? chainBuilder({ rows: [] }) : (table === 'customer_moves' ? chainBuilder({ firstRow: null }) : undefined)));
jest.mock('../models/db', () => mockDb);

const { openBalanceSummary } = require('../services/open-balance');
const { combinedEligibleSiblings } = require('../services/pay-combined');
const { resolvePromoter, getLiveSettings, step2FriendCreditCentsOf } = require('../services/referral-engine');
const { customerForCode } = require('../services/referral-inbound');
const { isEstimateCustomerViewable } = require('../routes/estimate-public');
const { requestAutopaySetupLink, setupLinkIneligibility } = require('../services/autopay-setup-link');
const { isEnabled } = require('../config/feature-gates');
const { renderTemplate, requestCardForAppointment, claimCardLinkSend, markCardLinkSendOutcome, startInvitationEmailLeg, planInviteApplies } = require('../services/appointment-card-request');
const { buildAppointmentLink } = require('../services/appointment-link');
const { nextUpcomingVisit } = require('../services/prep-guide-sender');
const { ensureServicePrepToken } = require('../services/project-email');
const { loadTemplateByKey } = require('../services/email-template-library');
const { createShareLink } = require('../routes/admin-contracts');
const ReviewService = require('../services/review-request');
const {
  buildPayBalanceLink,
  buildLatestEstimateLink,
  buildReviewRequestLink,
  buildReferralLink,
  buildConsultationLink,
  buildAutopaySetupLink,
  autopayLinkSendCheck,
  composerOnlyLinkPresence,
  linkOwnersInBody,
  nestedOwnedLinkRuns,
  linkTextUnstable,
  wrappedOwnedLinkIn,
  buildAppointmentPageLink,
  buildCardRequestLink,
  buildPrepGuideLink,
  buildServiceReportLink,
  buildContractSigningLink,
  buildStatementLink,
  buildReceiptLink,
  buildProjectReportLink,
  markStatementsSent,
  markPrepGuidesSent,
  claimCardRequestSends,
  releaseCardRequestSends,
  markCardRequestSends,
  claimProjectReportSends,
  releaseProjectReportSends,
} = require('../services/composer-customer-links');

function chainBuilder({ firstRow = null, rows = [] } = {}) {
  const b = {};
  b.where = jest.fn(() => b);
  b.whereIn = jest.fn(() => b);
  b.whereNull = jest.fn(() => b);
  b.whereNotNull = jest.fn(() => b);
  b.whereNot = jest.fn(() => b);
  b.whereRaw = jest.fn(() => b);
  b.join = jest.fn(() => b);
  b.orderBy = jest.fn(() => b);
  b.orderByRaw = jest.fn(() => b);
  b.offset = jest.fn(() => b);
  b.limit = jest.fn(async () => rows);
  // Chainable and awaitable, as knex's is (`.select(cols).where(…)` and a
  // terminal `await q.select('id')` both work).
  b.select = jest.fn(() => Object.assign(Promise.resolve(rows), b));
  b.first = jest.fn(async () => firstRow);
  b.update = jest.fn(async () => 1);
  return b;
}

beforeEach(() => {
  jest.clearAllMocks();
  isEnabled.mockImplementation((g) => ['autopayCustomerSms', 'composerReceiptLinks'].includes(g));
  mockDb.mockClear();
});

describe('buildPayBalanceLink', () => {
  test('anchors on the oldest open invoice across siblings, amount scoped to the anchor customer', async () => {
    openBalanceSummary
      .mockResolvedValueOnce({
        total: 100,
        count: 1,
        invoices: [{ id: 'inv-new', due_date: '2026-08-20', created_at: '2026-08-01' }],
      })
      .mockResolvedValueOnce({
        total: 84,
        count: 1,
        invoices: [{ id: 'inv-old', due_date: '2026-07-01', created_at: '2026-06-15' }],
      });
    mockBuilders = {
      invoices: chainBuilder({ firstRow: { id: 'inv-old', token: 'tok-old', customer_id: 'c2', amount_due: 84 } }),
    };

    const r = await buildPayBalanceLink(['c1', 'c2']);
    expect(r.url).toContain('/pay/tok-old');
    expect(r.line).toContain(r.url);
    // NOT 184/2: combinedEligibleSiblings answered null (combined flow won't
    // engage), so the figure is the anchor invoice alone — exactly what the
    // linked page will display and charge.
    expect(r.balance).toEqual({ total: 84, count: 1 });
    expect(combinedEligibleSiblings).toHaveBeenCalledWith(expect.objectContaining({ id: 'inv-old' }));
  });

  test('the figure includes exactly the siblings the pay page will itemize', async () => {
    openBalanceSummary.mockResolvedValueOnce({
      total: 200,
      count: 3,
      invoices: [{ id: 'inv-a', due_date: '2026-07-01', created_at: '2026-06-15' }],
    });
    mockBuilders = {
      invoices: chainBuilder({ firstRow: { id: 'inv-a', token: 'tok-a', customer_id: 'c1', amount_due: 84 } }),
    };
    // Combined flow engages with ONE eligible sibling — the third open
    // invoice (stopped dunning / owned by a live PI) must not be announced.
    combinedEligibleSiblings.mockResolvedValueOnce([{ id: 'inv-b', amount_due: 30 }]);

    const r = await buildPayBalanceLink(['c1']);
    expect(r.balance).toEqual({ total: 114, count: 2 });
  });

  test('an incomplete read keeps the link but suppresses the amount', async () => {
    openBalanceSummary.mockImplementationOnce(async (_id, { onResolveFailure }) => {
      onResolveFailure(new Error('payer resolve failed'));
      return { total: 50, count: 1, invoices: [{ id: 'inv-1', due_date: '2026-08-01', created_at: '2026-08-01' }] };
    });
    mockBuilders = {
      invoices: chainBuilder({ firstRow: { id: 'inv-1', token: 'tok-1', customer_id: 'c1' } }),
    };
    const r = await buildPayBalanceLink(['c1']);
    expect(r.url).toContain('/pay/tok-1');
    expect(r.balance).toBeNull();
  });

  test('no open balance answers a plain reason, not a link', async () => {
    openBalanceSummary.mockResolvedValue({ total: 0, count: 0, invoices: [] });
    const r = await buildPayBalanceLink(['c1']);
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/No open balance/);
  });
});

describe('buildLatestEstimateLink', () => {
  test('skips newer rows the customer cannot view and links the first viewable one', async () => {
    const rows = [
      { id: 'e-new', token: 'tk-new', customer_id: 'c1', status: 'sent', service_type: 'Termite' },
      { id: 'e-ok', token: 'tk-ok', customer_id: 'c1', status: 'viewed', service_type: 'Quarterly Pest Control' },
    ];
    mockBuilders = { estimates: chainBuilder({ rows }) };
    isEstimateCustomerViewable.mockImplementation((row) => row.id === 'e-ok');

    const r = await buildLatestEstimateLink(['c1']);
    expect(r.url).toContain('/estimate/tk-ok');
    expect(r.estimate).toEqual({ id: 'e-ok', serviceType: 'Quarterly Pest Control', status: 'viewed' });
  });

  test('pages past a full page of hidden estimates to an older viewable one', async () => {
    const hidden = Array.from({ length: 15 }, (_, i) => ({ id: `h${i}`, token: `tkh${i}`, customer_id: 'c1', status: 'sent' }));
    const b = chainBuilder({});
    b.limit
      .mockResolvedValueOnce(hidden)
      .mockResolvedValueOnce([{ id: 'e-old', token: 'tk-old', customer_id: 'c1', status: 'sent', service_type: 'Pest' }]);
    mockBuilders = { estimates: b };
    isEstimateCustomerViewable.mockImplementation((row) => row.id === 'e-old');

    const r = await buildLatestEstimateLink(['c1']);
    expect(r.url).toContain('/estimate/tk-old');
    expect(b.offset).toHaveBeenCalledWith(15);
  });

  test('short-link purpose defaults to the composer insert and a caller can label its own send', async () => {
    const { shortenOrPassthrough } = require('../services/short-url');
    const rows = [{ id: 'e-ok', token: 'tk-ok', customer_id: 'c1', status: 'sent', service_type: 'Pest' }];
    mockBuilders = { estimates: chainBuilder({ rows }) };
    isEstimateCustomerViewable.mockReturnValue(true);

    await buildLatestEstimateLink(['c1']);
    expect(shortenOrPassthrough).toHaveBeenLastCalledWith(
      expect.stringContaining('/estimate/tk-ok'),
      expect.objectContaining({ purpose: 'composer_insert' }),
    );

    mockBuilders = { estimates: chainBuilder({ rows }) };
    await buildLatestEstimateLink(['c1'], { purpose: 'call_booking_confirmation' });
    expect(shortenOrPassthrough).toHaveBeenLastCalledWith(
      expect.stringContaining('/estimate/tk-ok'),
      expect.objectContaining({ purpose: 'call_booking_confirmation' }),
    );
  });

  test('findLatestOpenEstimate resolves the row without minting a short link', async () => {
    const { findLatestOpenEstimate } = require('../services/composer-customer-links');
    const { shortenOrPassthrough } = require('../services/short-url');
    shortenOrPassthrough.mockClear();
    const rows = [{ id: 'e-ok', token: 'tk-ok', customer_id: 'c1', status: 'sent', service_type: 'Pest' }];
    mockBuilders = { estimates: chainBuilder({ rows }) };
    isEstimateCustomerViewable.mockReturnValue(true);

    const r = await findLatestOpenEstimate(['c1']);
    expect(r.estimate).toEqual(expect.objectContaining({ id: 'e-ok', token: 'tk-ok' }));
    expect(shortenOrPassthrough).not.toHaveBeenCalled();
  });

  test('mintEstimateLink reuses the estimate\'s existing short code when asked, else mints', async () => {
    const { mintEstimateLink } = require('../services/composer-customer-links');
    const { shortenOrPassthrough, existingShortUrlFor } = require('../services/short-url');
    shortenOrPassthrough.mockClear();
    const estimate = { id: 'e-ok', token: 'tk-ok', customer_id: 'c1', status: 'sent', service_type: 'Pest' };

    existingShortUrlFor.mockResolvedValueOnce('https://l.example/abc');
    const reused = await mintEstimateLink(estimate, { purpose: 'call_booking_confirmation', reuseExisting: true });
    expect(reused.url).toBe('https://l.example/abc');
    // Scoped to THIS workflow's codes — never a composer/campaign link.
    expect(existingShortUrlFor).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'estimate', entityId: 'e-ok', purpose: 'call_booking_confirmation' }),
    );
    expect(shortenOrPassthrough).not.toHaveBeenCalled();

    existingShortUrlFor.mockResolvedValueOnce(null);
    const minted = await mintEstimateLink(estimate, { purpose: 'call_booking_confirmation', reuseExisting: true });
    expect(minted.url).toContain('/estimate/tk-ok');
    expect(shortenOrPassthrough).toHaveBeenCalledTimes(1);
  });

  test('no viewable open estimate answers a plain reason', async () => {
    mockBuilders = { estimates: chainBuilder({ rows: [] }) };
    const r = await buildLatestEstimateLink(['c1']);
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/No open estimate/);
  });
});

describe('resolveConfirmationEstimate (call-booking confirmation accept line)', () => {
  const { findLinkedUpcomingAppointment } = require('../routes/estimate-public');
  const row = { id: 'e-ok', token: 'tk-ok', customer_id: 'c1', status: 'sent', service_type: 'Pest', estimate_data: '{"x":1}' };

  beforeEach(() => {
    mockBuilders = { estimates: chainBuilder({ rows: [row] }) };
    isEstimateCustomerViewable.mockReturnValue(true);
    findLinkedUpcomingAppointment.mockReset();
  });

  test('answers the newest open estimate only when the accept would adopt THIS visit', async () => {
    const { resolveConfirmationEstimate } = require('../services/composer-customer-links');
    findLinkedUpcomingAppointment.mockResolvedValueOnce({ id: 'v1' });
    const hit = await resolveConfirmationEstimate({ customerId: 'c1', scheduledServiceId: 'v1' });
    expect(hit).toEqual(expect.objectContaining({ id: 'e-ok' }));
    // Pinned to the booked visit, with the parsed estimate_data.
    expect(findLinkedUpcomingAppointment).toHaveBeenCalledWith(row, { x: 1 }, expect.objectContaining({ appointmentId: 'v1' }));

    findLinkedUpcomingAppointment.mockResolvedValueOnce({ id: 'v-other' });
    expect(await resolveConfirmationEstimate({ customerId: 'c1', scheduledServiceId: 'v1' })).toBeNull();
  });

  test('a pinned estimate id that is no longer the newest open estimate yields no line — never a different estimate', async () => {
    const { resolveConfirmationEstimate } = require('../services/composer-customer-links');
    findLinkedUpcomingAppointment.mockResolvedValue({ id: 'v1' });
    expect(await resolveConfirmationEstimate({ customerId: 'c1', scheduledServiceId: 'v1', estimateId: 'e-stale' })).toBeNull();
    expect(findLinkedUpcomingAppointment).not.toHaveBeenCalled();
    expect(await resolveConfirmationEstimate({ customerId: 'c1', scheduledServiceId: 'v1', estimateId: 'e-ok' }))
      .toEqual(expect.objectContaining({ id: 'e-ok' }));
  });

  test('appendEstimateAcceptLine mints at send time and falls back to the plain body on a mint failure', async () => {
    const { appendEstimateAcceptLine } = require('../services/composer-customer-links');
    const { shortenOrPassthrough, existingShortUrlFor } = require('../services/short-url');
    existingShortUrlFor.mockResolvedValueOnce(null);
    const out = await appendEstimateAcceptLine('Booked for Monday.', row, { scheduledServiceId: 'v1' });
    expect(out).toMatch(/^Booked for Monday\.\n\nYou can accept your estimate and choose your plan here: .*\/estimate\/tk-ok$/);
    expect(await appendEstimateAcceptLine('Booked for Monday.', null)).toBe('Booked for Monday.');
    shortenOrPassthrough.mockRejectedValueOnce(new Error('short-url down'));
    existingShortUrlFor.mockResolvedValueOnce(null);
    expect(await appendEstimateAcceptLine('Booked for Monday.', row, { scheduledServiceId: 'v1' })).toBe('Booked for Monday.');
  });
});

describe('buildReviewRequestLink', () => {
  test('a customer who already tapped a tracked review link still gets a fresh Quick Links mint (owner: send anytime)', async () => {
    mockBuilders = { customers: chainBuilder({ firstRow: { id: 'c1', has_left_google_review: false } }) };
    const guard = require('../services/review-click-guard');
    guard.touchSuppressedByClick.mockResolvedValue(true);
    ReviewService.createInline.mockResolvedValue({ url: 'https://portal.wavespestcontrol.com/l/rv9', requestId: 'rr-9', token: 'tok' });
    try {
      const r = await buildReviewRequestLink('c1');
      expect(r).toMatchObject({ url: expect.stringContaining('/l/rv9'), requestId: 'rr-9' });
      expect(guard.touchSuppressedByClick).not.toHaveBeenCalled();
    } finally { guard.touchSuppressedByClick.mockReset().mockResolvedValue(false); }
  });

  test('already-reviewed customers short-circuit before any mint', async () => {
    mockBuilders = { customers: chainBuilder({ firstRow: { id: 'c1', has_left_google_review: true } }) };
    const r = await buildReviewRequestLink('c1');
    expect(r.url).toBeNull();
    expect(ReviewService.createInline).not.toHaveBeenCalled();
  });

  test('a successful inline mint returns the url, clause, and requestId', async () => {
    mockBuilders = { customers: chainBuilder({ firstRow: { id: 'c1', has_left_google_review: false } }) };
    ReviewService.createInline.mockResolvedValue({
      url: 'https://portal.wavespestcontrol.com/l/rv123',
      requestId: 'rr-1',
      token: 'tok',
    });
    const r = await buildReviewRequestLink('c1');
    // The staff composer skips the cadence block and 30-day cooldown only.
    expect(ReviewService.checkUnscheduledAskGates).toHaveBeenCalledWith('c1', { staffComposer: true });
    expect(r.url).toContain('/l/rv123');
    expect(r.requestId).toBe('rr-1');
    expect(r.line).toContain(r.url);
  });

  test('a gate-blocked customer gets the reason, not a mint', async () => {
    mockBuilders = { customers: chainBuilder({ firstRow: { id: 'c1', has_left_google_review: false } }) };
    ReviewService.checkUnscheduledAskGates.mockResolvedValueOnce({ allowed: false, outcome: 'at_cap' });
    const r = await buildReviewRequestLink('c1');
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/3 review requests/);
    expect(ReviewService.createInline).not.toHaveBeenCalled();
  });

  test('a held advisory lock answers a retry reason instead of minting past it', async () => {
    mockBuilders = { customers: chainBuilder({ firstRow: { id: 'c1', has_left_google_review: false } }) };
    const { runExclusive } = require('../utils/cron-lock');
    runExclusive.mockResolvedValueOnce({ skipped: true, reason: 'lease_held' });
    const r = await buildReviewRequestLink('c1');
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/already being sent/);
    expect(ReviewService.createInline).not.toHaveBeenCalled();
  });

  test('mints WITHOUT arming the safety net — the composer send is the only delivery', async () => {
    mockBuilders = { customers: chainBuilder({ firstRow: { id: 'c1', has_left_google_review: false } }) };
    ReviewService.createInline.mockResolvedValue({ url: 'https://x/l/rv1', requestId: 'rr-1', token: 't' });

    const r = await buildReviewRequestLink('c1');
    expect(r.requestId).toBe('rr-1');
    expect(ReviewService.createInline).toHaveBeenCalledWith({ customerId: 'c1', armSafetyNet: false });
  });
});

describe('buildReferralLink', () => {
  test('a household-resolved promoter (multi-property sibling) links like a fresh enrollment', async () => {
    // The account-scoped 23505 fallback lives in referral-engine.resolvePromoter.
    resolvePromoter.mockResolvedValue({
      promoter: { id: 'p1', referral_code: 'WAVES-ABC12345', referral_link: 'https://portal.wavespestcontrol.com/r/WAVES-ABC12345' },
      alreadyEnrolled: true,
      household: true,
    });
    const r = await buildReferralLink('c2');
    expect(r.url).toContain('/r/WAVES-ABC12345');
    expect(r.line).toContain(r.url);
  });

  test('GATE_REFERRAL_STEP2 off (no amount): the insert is today\'s line exactly', async () => {
    const link = 'https://portal.wavespestcontrol.com/r/WAVES-ABC12345';
    resolvePromoter.mockResolvedValue({ promoter: { id: 'p1', referral_code: 'WAVES-ABC12345', referral_link: link }, alreadyEnrolled: true });
    step2FriendCreditCentsOf.mockClear();
    getLiveSettings.mockClear();
    customerForCode.mockClear();
    const r = await buildReferralLink('c1');
    expect(r.line).toBe(`Know someone who needs pest control? Share Waves here: ${link}\n\n`);
    // One settings read: the amount comes from the row the program check already read. No owner lookup.
    expect(getLiveSettings).toHaveBeenCalledTimes(1);
    expect(step2FriendCreditCentsOf).toHaveBeenCalledWith({ program_active: true });
    expect(customerForCode).not.toHaveBeenCalled();
  });

  test('GATE_REFERRAL_STEP2 on: the insert names the friend\'s credit from the live amount, on one line, with no STOP line', async () => {
    const link = 'https://portal.wavespestcontrol.com/r/WAVES-ABC12345';
    resolvePromoter.mockResolvedValue({ promoter: { id: 'p1', referral_link: link }, alreadyEnrolled: true });
    step2FriendCreditCentsOf.mockReturnValueOnce(5000);
    customerForCode.mockClear();
    const r = await buildReferralLink('c1');
    // The owner is looked up by the code the link carries, not by a column of the promoter row.
    expect(customerForCode).toHaveBeenCalledWith('WAVES-ABC12345');
    expect(r.url).toBe(link);
    expect(r.line).toBe(`Know someone who needs pest or lawn care? They get a $50 credit after their first plan service with your link: ${link}\n\n`);
    // Owner 2026-11-22 "no line" (docs/sms-stop-line-policy.md, deliberate exceptions). One line, so the composer
    // removes the whole insert by its link.
    expect(r.line).not.toMatch(/STOP/i);
    expect(r.line.trimEnd().split('\n')).toHaveLength(1);
  });

  // The credit is stated only when the link in the line leads to a member the office can confirm. A household
  // promoter can belong to an archived sibling profile (resolvePromoter's household fallback reads archived profiles
  // too), and getPromoterReferralLink can keep a stored link that is not an /r/ link.
  const MEMBER_LINK = 'https://portal.wavespestcontrol.com/r/WAVES-ABC12345';
  test.each([
    ['the code has no owner the Referrals queue can name', MEMBER_LINK, () => customerForCode.mockResolvedValueOnce(null), 1],
    ['the owner lookup fails', MEMBER_LINK, () => customerForCode.mockRejectedValueOnce(new Error('db down')), 1],
    ['the stored link is a page with no code', 'https://wavespestcontrol.com/', () => {}, 0],
    ['the stored link has the code only in its query', 'https://wavespestcontrol.com/?ref=WAVES-ABC12345', () => {}, 0],
    ['the stored link is an /r/ link on a host that is not the portal', 'https://example.com/r/WAVES-ABC12345', () => {}, 0],
    // What GET /r/:code does not answer as a member link (routes/referral-links.js: one optional trailing slash,
    // a code of 4 to 32 characters).
    ['the stored link ends in two slashes', 'https://portal.wavespestcontrol.com/r/WAVES-ABC12345//', () => {}, 0],
    ['the stored link has a longer path', 'https://portal.wavespestcontrol.com/r/WAVES-ABC12345/x', () => {}, 0],
    ['the code is shorter than the route accepts', 'https://portal.wavespestcontrol.com/r/abc', () => {}, 0],
    ['the code is longer than the route accepts', `https://portal.wavespestcontrol.com/r/${'A'.repeat(33)}`, () => {}, 0],
    ['the stored link is not https', 'http://portal.wavespestcontrol.com/r/WAVES-ABC12345', () => {}, 0],
  ])('GATE_REFERRAL_STEP2 on, %s: the link with today\'s line, which promises nothing', async (_name, link, arrange, lookups) => {
    resolvePromoter.mockResolvedValue({ promoter: { id: 'p1', referral_code: 'WAVES-ABC12345', referral_link: link }, alreadyEnrolled: true, household: true });
    step2FriendCreditCentsOf.mockReturnValueOnce(5000);
    customerForCode.mockClear();
    arrange();
    const r = await buildReferralLink('c2');
    expect(r.url).toBe(link);
    expect(r.line).toBe(`Know someone who needs pest control? Share Waves here: ${link}\n\n`);
    expect(customerForCode).toHaveBeenCalledTimes(lookups);
  });

  test('GATE_REFERRAL_STEP2 on: a member link on the short-link host, with one trailing slash, with a query or in the FQDN spelling is read the same', async () => {
    for (const link of [
      'https://wavespest.co/r/WAVES-ABC12345',
      'https://portal.wavespestcontrol.com/r/WAVES-ABC12345/',
      'https://portal.wavespestcontrol.com/r/WAVES-ABC12345?x=1',
      // The terminal DNS dot is the same host (ownedHostKey), as in every other owned-host check.
      'https://Portal.WavesPestControl.com./r/WAVES-ABC12345',
    ]) {
      resolvePromoter.mockResolvedValue({ promoter: { id: 'p1', referral_link: link }, alreadyEnrolled: true });
      step2FriendCreditCentsOf.mockReturnValueOnce(5000);
      customerForCode.mockClear();
      const r = await buildReferralLink('c1');
      expect(customerForCode).toHaveBeenCalledWith('WAVES-ABC12345');
      expect(r.line).toContain('They get a $50 credit');
    }
  });

  test('a non-conflict enroll failure answers the plain reason', async () => {
    resolvePromoter.mockRejectedValue(new Error('db down'));
    const r = await buildReferralLink('c1');
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/Could not build/);
  });

  test('an inactive program refuses before any enrollment', async () => {
    getLiveSettings.mockResolvedValueOnce({ program_active: false });
    const r = await buildReferralLink('c1');
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/not active/);
    expect(resolvePromoter).not.toHaveBeenCalled();
  });

  test('an unavailable settings read fails closed — no enrollment, no link', async () => {
    getLiveSettings.mockRejectedValueOnce(new Error('db down'));
    const r = await buildReferralLink('c1');
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/not active/);
    expect(resolvePromoter).not.toHaveBeenCalled();
  });
});

describe('buildConsultationLink', () => {
  // Codex #4709 r15 P2: no caller-supplied lead override — an extra
  // argument is ignored; the customer's own newest open lead is used.
  test('an extra lead id argument is ignored — the customer lookup decides', () => {
    expect(buildConsultationLink.length).toBe(1);
  });

  test('resolves the customer\'s newest non-deleted OPEN lead', async () => {
    const leads = chainBuilder({ firstRow: { id: 'lead-newest', first_name: 'Chris', phone: '+19415550111' } });
    mockBuilders = { leads, customers: chainBuilder({ firstRow: { phone: '+19415550111' } }) };
    buildLeadConsultationSmsLine.mockResolvedValue({ url: 'https://waves.link/l/xyz', line: 'line\n\n', standalone: true });
    const r = await buildConsultationLink('c1');
    expect(r.url).toBe('https://waves.link/l/xyz');
    expect(buildLeadConsultationSmsLine).toHaveBeenCalledWith('lead-newest', 'Chris');
    // The open-lead predicate rides on this same query (lead-statuses.js's
    // applyOpenLeadPredicate, shared with resolveConsultationLeadOnly in
    // admin-communications.js — pre-push Codex P1).
    const { OPEN_LEAD_STATUSES } = require('../services/lead-statuses');
    expect(leads.whereIn).toHaveBeenCalledWith('status', OPEN_LEAD_STATUSES);
    expect(leads.whereNull).toHaveBeenCalledWith('converted_at');
  });

  // Pre-push Codex P1: the newest-lead lookup had no status/converted_at
  // check at all — an existing customer's won/lost lead was still the
  // "newest lead" the query would return. The predicate now excludes it at
  // the query itself (mocked here as the query finding nothing, the same
  // as a real WHERE clause would), landing on the same "no lead" outcome
  // as a customer with no lead on file at all — never a fallback mint.
  const { buildLeadConsultationSmsLine } = require('../services/lead-consultation-link');

  test('the customer\'s only lead is already converted: excluded by the open-lead predicate, same "no lead" outcome', async () => {
    const leads = chainBuilder({ firstRow: null });
    mockBuilders = { leads };
    const r = await buildConsultationLink('c1');
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/no lead/i);
    expect(buildLeadConsultationSmsLine).not.toHaveBeenCalled();
    const { OPEN_LEAD_STATUSES } = require('../services/lead-statuses');
    expect(leads.whereIn).toHaveBeenCalledWith('status', OPEN_LEAD_STATUSES);
    expect(leads.whereNull).toHaveBeenCalledWith('converted_at');
  });

  test('the resolved lead\'s phone differs from the customer\'s number: a reason, no mint', async () => {
    mockBuilders = {
      leads: chainBuilder({ firstRow: { id: 'lead-newest', first_name: 'Chris', phone: '+19415559999' } }),
      customers: chainBuilder({ firstRow: { phone: '+19415550111' } }),
    };
    const r = await buildConsultationLink('c1');
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/phone differs/);
    expect(buildLeadConsultationSmsLine).not.toHaveBeenCalled();
  });

  // Codex #4709 r4 P2: a malformed override answers with a reason, never a
  // Postgres uuid-syntax 500.
  test('no lead on file for the customer: a reason, no link, builder never called', async () => {
    mockBuilders = { leads: chainBuilder({ firstRow: null }) };
    const r = await buildConsultationLink('c1');
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/no lead/i);
    expect(buildLeadConsultationSmsLine).not.toHaveBeenCalled();
  });
});

describe('buildAutopaySetupLink', () => {
  beforeEach(() => {
    requestAutopaySetupLink.mockReset();
    isEnabled.mockReset().mockImplementation((g) => g === 'autopayCustomerSms');
    // The seeded autopay_setup_link template row, active; the customer's
    // first name for the render.
    mockBuilders = {
      sms_templates: chainBuilder({ firstRow: { is_active: true } }),
      customers: chainBuilder({ firstRow: { first_name: 'Pat' } }),
    };
    renderTemplate.mockReset().mockImplementation(async (vars, key) => (
      key === 'autopay_setup_link'
        ? `Hi ${vars.first_name}! Set up Auto Pay here: ${vars.secure_link.replace(/^https:\/\//, '')}\nNothing is charged today. Reply STOP to opt out.`
        : null
    ));
  });

  test('the customer-SMS gate is enforced before anything mints (the composer send is an SMS)', async () => {
    isEnabled.mockReturnValue(false);
    const r = await buildAutopaySetupLink('c1');
    expect(isEnabled).toHaveBeenCalledWith('autopayCustomerSms');
    expect(requestAutopaySetupLink).not.toHaveBeenCalled();
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/GATE_AUTOPAY_CUSTOMER_SMS/);
  });

  test.each([
    ['inactive row', { is_active: false }],
    ['missing row', null],
  ])('an %s autopay_setup_link template refuses before anything mints', async (_label, row) => {
    mockBuilders = { sms_templates: chainBuilder({ firstRow: row }) };
    const r = await buildAutopaySetupLink('c1');
    expect(requestAutopaySetupLink).not.toHaveBeenCalled();
    expect(r.reason).toMatch(/inactive in Templates/);
  });

  test('an unreadable template row fails closed', async () => {
    const b = chainBuilder();
    b.first = jest.fn(async () => { throw new Error('db down'); });
    mockBuilders = { sms_templates: b };
    const r = await buildAutopaySetupLink('c1');
    expect(requestAutopaySetupLink).not.toHaveBeenCalled();
    expect(r.url).toBeNull();
  });

  test('delegates inline to the single entry point and inserts the secure link', async () => {
    requestAutopaySetupLink.mockResolvedValue({
      requested: true, action: 'link_created', reason: 'created',
      secureUrl: 'https://portal.wavespestcontrol.com/secure/tok123', expiresAt: '2026-09-10T00:00:00.000Z',
    });
    const r = await buildAutopaySetupLink('c1');
    expect(requestAutopaySetupLink).toHaveBeenCalledWith({ customerId: 'c1', delivery: 'inline', trigger: 'admin' });
    expect(r.url).toBe('https://portal.wavespestcontrol.com/secure/tok123');
    // The reviewed SMS template IS the copy — rendered with the real link
    // and the customer's name, collapsed to one line (the composer strips
    // newline-delimited lines carrying the tracked URL on a recipient
    // change — the whole message must go with it), inserted as-is.
    expect(renderTemplate).toHaveBeenCalledWith({ first_name: 'Pat', secure_link: r.url }, 'autopay_setup_link');
    // Scheme-stripped in the rendered body (getTemplate's owned-host rule) —
    // the minted-URL presence check compares the same way.
    expect(r.line).toBe('Hi Pat! Set up Auto Pay here: portal.wavespestcontrol.com/secure/tok123 Nothing is charged today. Reply STOP to opt out.\n\n');
    expect(r.standalone).toBe(true);
  });

  test('a reused live row (request_exists) still inserts — same link, no second mint', async () => {
    requestAutopaySetupLink.mockResolvedValue({
      requested: true, action: 'link_created', reason: 'request_exists',
      secureUrl: 'https://portal.wavespestcontrol.com/secure/tok123',
    });
    const r = await buildAutopaySetupLink('c1');
    expect(r.url).toContain('/secure/tok123');
  });

  test('auto_secured is a successful outcome with nothing to insert, not a refusal', async () => {
    requestAutopaySetupLink.mockResolvedValue({ requested: false, action: 'auto_secured', reason: 'saved_method_satisfied' });
    const r = await buildAutopaySetupLink('c1');
    expect(r.url).toBeNull();
    expect(r.autoSecured).toBe(true);
    expect(r.reason).toBeUndefined();
  });

  test('a template edited to drop {secure_link} refuses — never setup copy with no link', async () => {
    requestAutopaySetupLink.mockResolvedValue({ requested: true, action: 'link_created', reason: 'created', secureUrl: 'https://portal.wavespestcontrol.com/secure/tok123' });
    renderTemplate.mockResolvedValue('Hi Pat! Set up Auto Pay today. Reply STOP to opt out.');
    const r = await buildAutopaySetupLink('c1');
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/no \{secure_link\} placeholder/);
  });

  test('a template that stops rendering between the lever probe and the mint refuses (no hand-written fallback copy)', async () => {
    requestAutopaySetupLink.mockResolvedValue({ requested: true, action: 'link_created', reason: 'created', secureUrl: 'https://portal.wavespestcontrol.com/secure/tok123' });
    renderTemplate.mockResolvedValue(null);
    const r = await buildAutopaySetupLink('c1');
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/inactive in Templates/);
  });

  test.each([
    ['gate_off', /GATE_AUTOPAY_SETUP_LINK/],
    ['payer_billed', /third-party payer/],
    ['autopay_already_active', /already on Auto Pay/],
    ['autopay_paused', /paused/],
    ['unsupported_billing_lane', /per-visit/],
    ['completion_in_progress', /finishing/],
    ['enrollment_refused:weird', /enrollment_refused:weird/],
  ])('skip %s answers a plain reason and no url', async (reason, expected) => {
    requestAutopaySetupLink.mockResolvedValue({ requested: false, action: 'skipped', reason });
    const r = await buildAutopaySetupLink('c1');
    expect(r.url).toBeNull();
    expect(r.line).toBe('');
    expect(r.reason).toMatch(expected);
  });
});

describe('autopayLinkSendCheck (delivery seam)', () => {
  const BODY = 'Set it up here: https://portal.wavespestcontrol.com/secure/abcDEF123_-xyz789QWERTY';
  const TOKEN = 'abcDEF123_-xyz789QWERTY';
  const live = { id: 'r1', kind: 'customer', token: TOKEN, status: 'pending', expires_at: new Date(Date.now() + 86400e3), customer_id: 'c1' };
  beforeEach(() => {
    isEnabled.mockReset().mockImplementation((g) => g === 'autopayCustomerSms');
  });
  function wire({ row, rows, owner = { phone: '(941) 555-0184' }, template = { is_active: true } }) {
    mockBuilders = {
      appointment_card_requests: chainBuilder({ rows: rows || (row ? [row] : []) }),
      sms_templates: chainBuilder({ firstRow: template }),
    };
    setupLinkIneligibility.mockReset().mockResolvedValue({ reason: null, customer: owner });
  }

  test('no /secure link in the body → not present, no lookups', async () => {
    mockBuilders = {};
    expect(await autopayLinkSendCheck('Hi there, see you Tuesday', '9415550184')).toEqual({ present: false });
  });

  test('a live pending link owned by the recipient passes and hands back the token', async () => {
    wire({ row: live });
    const r = await autopayLinkSendCheck(BODY, '9415550184');
    expect(r).toEqual({ present: true, ok: true, tokens: ['abcDEF123_-xyz789QWERTY'] });
  });

  test.each([
    ['expired', { ...live, expires_at: new Date(Date.now() - 1000) }],
    ['already completed', { ...live, status: 'completed' }],
    ['unknown token', null],
  ])('an %s row refuses the send', async (_label, row) => {
    wire({ row });
    const r = await autopayLinkSendCheck(BODY, '9415550184');
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/expired or no longer live/);
  });

  test('the customer-SMS gate and template lever are re-checked at send time', async () => {
    wire({ row: live });
    isEnabled.mockImplementation(() => false);
    expect((await autopayLinkSendCheck(BODY, '9415550184')).error).toMatch(/GATE_AUTOPAY_CUSTOMER_SMS/);
    isEnabled.mockImplementation((g) => g === 'autopayCustomerSms');
    wire({ row: live, template: { is_active: false } });
    expect((await autopayLinkSendCheck(BODY, '9415550184')).error).toMatch(/inactive in Templates/);
  });

  test('a link owned by a different customer refuses the send', async () => {
    wire({ row: live, owner: { phone: '+19998887777' } });
    expect((await autopayLinkSendCheck(BODY, '9415550184')).error).toMatch(/different customer/);
  });

  test('/sms must trust the link owner as the recipient customer — an unresolved customer refuses', async () => {
    wire({ row: live });
    const r = await autopayLinkSendCheck(BODY, '9415550184', { trustedCustomerId: null });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/search dropdown/);
    expect((await autopayLinkSendCheck(BODY, '9415550184', { trustedCustomerId: 'c1' })).ok).toBe(true);
    expect((await autopayLinkSendCheck(BODY, '9415550184', { trustedCustomerId: 'c9' })).ok).toBe(false);
  });

  test('the mint\'s own eligibility is re-run at send — a customer gone payer-billed since the insert refuses', async () => {
    wire({ row: live });
    setupLinkIneligibility.mockResolvedValue({ reason: 'payer_billed' });
    const r = await autopayLinkSendCheck(BODY, '9415550184');
    expect(setupLinkIneligibility).toHaveBeenCalledWith('c1');
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/third-party payer/);
  });

  test('a real token on a look-alike host is not a Waves link — refused before any lookup', async () => {
    wire({ row: live });
    const r = await autopayLinkSendCheck('Set it up: https://evil.example/secure/abcDEF123_-xyz789QWERTY', '9415550184');
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/not on the Waves portal/);
    expect(mockDb).not.toHaveBeenCalledWith('appointment_card_requests');
  });

  test('a canonical host nested under another host is not a Waves link either', async () => {
    wire({ row: live });
    const r = await autopayLinkSendCheck('Set it up: https://evil.example/portal.wavespestcontrol.com/secure/abcDEF123_-xyz789QWERTY', '9415550184');
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/not on the Waves portal/);
    // Same body with a second, canonical link: the foreign one still refuses.
    const r2 = await autopayLinkSendCheck('https://evil.example/portal.wavespestcontrol.com/secure/abcDEF123_-xyz789QWERTY ' + BODY, '9415550184');
    expect(r2.ok).toBe(false);
  });

  test('a percent-encoded /secur%65/ path is still detected and judged', async () => {
    wire({ row: { ...live, expires_at: new Date(Date.now() - 1000) } });
    const r = await autopayLinkSendCheck('Set it up here: portal.wavespestcontrol.com/secur%65/abcDEF123_-xyz789QWERTY', '9415550184');
    expect(r.present).toBe(true);
    expect(r.ok).toBe(false);
  });

  test('a differently-cased /Secure/ path is still detected and judged', async () => {
    wire({ row: { ...live, expires_at: new Date(Date.now() - 1000) } });
    const r = await autopayLinkSendCheck('Set it up here: portal.wavespestcontrol.com/Secure/abcDEF123_-xyz789QWERTY', '9415550184');
    expect(r.present).toBe(true);
    expect(r.ok).toBe(false);
  });

  test.each([
    ['colon', 'Link:portal.wavespestcontrol.com/secure/abcDEF123_-xyz789QWERTY'],
    ['quote', 'Here "portal.wavespestcontrol.com/secure/abcDEF123_-xyz789QWERTY"'],
    ['comma', 'now,https://portal.wavespestcontrol.com/secure/abcDEF123_-xyz789QWERTY'],
  ])('ordinary punctuation before a canonical link (%s) is accepted', async (_label, body) => {
    wire({ row: live });
    expect((await autopayLinkSendCheck(body, '9415550184')).ok).toBe(true);
  });

  test.each([
    ['query', 'https://evil.example/?next=portal.wavespestcontrol.com/secure/abcDEF123_-xyz789QWERTY'],
    ['fragment', 'https://evil.example/#portal.wavespestcontrol.com/secure/abcDEF123_-xyz789QWERTY'],
    ['userinfo', 'https://portal.wavespestcontrol.com@evil.example/secure/abcDEF123_-xyz789QWERTY'],
    ['secure path in the query, not the path', 'https://portal.wavespestcontrol.com/?r=/secure/abcDEF123_-xyz789QWERTY'],
    ['explicit http', 'http://portal.wavespestcontrol.com/secure/abcDEF123_-xyz789QWERTY'],
    ['encoded newline inside a hostile outer URL', 'https://evil.example/%0Aportal.wavespestcontrol.com/secure/abcDEF123_-xyz789QWERTY'],
    ['encoded space inside a hostile outer URL', 'https://evil.example/%20portal.wavespestcontrol.com/secure/abcDEF123_-xyz789QWERTY'],
  ])('the secure path inside a hostile or non-path position (%s) is refused — the run is parsed, not substring-matched', async (_label, body) => {
    wire({ row: live });
    const r = await autopayLinkSendCheck(body, '9415550184');
    expect(r.present).toBe(true);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/not on the Waves portal/);
  });

  test('a backslash-separated path still opens the page — it is normalized and judged', async () => {
    wire({ row: { ...live, expires_at: new Date(Date.now() - 1000) } });
    const r = await autopayLinkSendCheck('https://portal.wavespestcontrol.com\\secure\\abcDEF123_-xyz789QWERTY', '9415550184');
    expect(r.present).toBe(true);
    expect(r.ok).toBe(false);
  });

  test('TOKEN-FIRST: a live bearer token anywhere in the text outside a canonical link refuses the send', async () => {
    wire({ row: live });
    for (const body of [
      'Your code: abcDEF123_-xyz789QWERTY',
      'https://evil.example/go?t=abcDEF123_-xyz789QWERTY',
      'portal.wavespestcontrol.com/anything/abcDEF123_-xyz789QWERTY',
    ]) {
      const r = await autopayLinkSendCheck(body, '9415550184');
      expect(r.present).toBe(true);
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/not a plain Waves portal link/);
    }
  });

  test('a token-shaped run that is no bearer (no row) is not present — one lookup, no refusal', async () => {
    wire({ rows: [] });
    expect(await autopayLinkSendCheck('Ref ABCDEFGHIJKLMNOPQRSTUV thanks', '9415550184')).toEqual({ present: false });
  });

  test('a subdomain look-alike is not a Waves link', async () => {
    wire({ row: live });
    const r = await autopayLinkSendCheck('x.portal.wavespestcontrol.com/secure/abcDEF123_-xyz789QWERTY', '9415550184');
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/not on the Waves portal/);
  });

  test('the scheme-stripped form the composer inserts is accepted', async () => {
    wire({ row: live });
    const r = await autopayLinkSendCheck('Set it up here: portal.wavespestcontrol.com/secure/abcDEF123_-xyz789QWERTY', '9415550184');
    expect(r.ok).toBe(true);
  });

  test('a visit-lane card request on the same page is not reclassified', async () => {
    wire({ row: { ...live, kind: 'visit' } });
    expect(await autopayLinkSendCheck(BODY, '9415550184')).toEqual({ present: false });
  });

  test('every /secure token is judged — a visit link first does not shadow an Auto Pay link after it', async () => {
    wire({ rows: [
      { ...live, id: 'v1', kind: 'visit', token: 'visitTOKENvisitTOKEN00' },
      { ...live, expires_at: new Date(Date.now() - 1000) },
    ] });
    const body = 'Card: https://portal.wavespestcontrol.com/secure/visitTOKENvisitTOKEN00 and ' + BODY;
    const r = await autopayLinkSendCheck(body, '9415550184');
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/expired or no longer live/);
  });

  test('two Auto Pay links: one owned by another customer refuses the whole send', async () => {
    const owners = { c1: { phone: '(941) 555-0184' }, c2: { phone: '+19998887777' } };
    wire({ rows: [{ ...live }, { ...live, id: 'r2', customer_id: 'c2', token: 'otherCUSTOMERtoken0000' }] });
    setupLinkIneligibility.mockReset().mockImplementation(async (id) => ({ reason: null, customer: owners[id] }));
    const body = BODY + ' or https://portal.wavespestcontrol.com/secure/otherCUSTOMERtoken0000';
    const r = await autopayLinkSendCheck(body, '9415550184');
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/different customer/);
  });
});

// ---------------------------------------------------------------------------
// Step 2 rows: appointment page, card request, prep guide, latest service
// report, contract signing, payer statement. Each builder is mint-only and
// answers the composer's { url, line } / reason contract; the gate-off and
// nothing-to-link paths are pinned alongside the happy path.
// ---------------------------------------------------------------------------

const VISIT = { id: 'v1', customer_id: 'c1', scheduled_date: '2026-09-08', service_type: 'Flea Treatment', status: 'confirmed' };

describe('buildAppointmentPageLink', () => {
  const gate = process.env.GATE_APPOINTMENT_PAGE;
  afterEach(() => {
    if (gate === undefined) delete process.env.GATE_APPOINTMENT_PAGE;
    else process.env.GATE_APPOINTMENT_PAGE = gate;
  });

  test('no picked visit → plain reason, nothing minted', async () => {
    process.env.GATE_APPOINTMENT_PAGE = 'true';
    const r = await buildAppointmentPageLink(null);
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/No upcoming appointment/);
    expect(buildAppointmentLink).not.toHaveBeenCalled();
  });

  test('gate off → reason names GATE_APPOINTMENT_PAGE and the builder is never called', async () => {
    delete process.env.GATE_APPOINTMENT_PAGE;
    const r = await buildAppointmentPageLink(VISIT);
    expect(r.reason).toMatch(/GATE_APPOINTMENT_PAGE/);
    expect(buildAppointmentLink).not.toHaveBeenCalled();
  });

  test('delegates to appointment-link with the visit owner and returns the visit context', async () => {
    process.env.GATE_APPOINTMENT_PAGE = 'true';
    buildAppointmentLink.mockResolvedValue({ url: 'https://wavespest.co/a/abc', line: 'Everything about your visit: https://wavespest.co/a/abc\n\n' });
    const r = await buildAppointmentPageLink(VISIT);
    expect(buildAppointmentLink).toHaveBeenCalledWith('v1', { customerId: 'c1' });
    expect(r.url).toBe('https://wavespest.co/a/abc');
    expect(r.line).toContain(r.url);
    expect(r.appointment).toEqual({ id: 'v1', scheduledDate: '2026-09-08', serviceType: 'Flea Treatment' });
  });

  test('a legacy row with no token (builder answers null) → reason, no link', async () => {
    process.env.GATE_APPOINTMENT_PAGE = 'true';
    buildAppointmentLink.mockResolvedValue({ url: null, line: '' });
    const r = await buildAppointmentPageLink(VISIT);
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/no appointment link/);
  });
});

describe('buildCardRequestLink', () => {
  const REQUEST = { id: 'r1', status: 'pending', token: 'tok22', selected_plan: 'annual_prepay', annual_prepay_term_id: 'term-1' };
  beforeEach(() => {
    requestCardForAppointment.mockReset();
    planInviteApplies.mockReset().mockResolvedValue(false);
    mockBuilders = { customers: chainBuilder({ firstRow: { first_name: 'Pat' } }), appointment_card_requests: chainBuilder({ firstRow: REQUEST }) };
    renderTemplate.mockReset().mockImplementation(async (vars, key) => (key === 'secure_appointment_card_plans'
      ? `Hi ${vars.first_name}! Pick a plan or save a card: ${vars.secure_link.replace(/^https:\/\//, '')}`
      : `Hi ${vars.first_name}! Save a card to secure your ${vars.service_type}${vars.date_line}: ${vars.secure_link.replace(/^https:\/\//, '')}\nNothing is charged today.`
    ));
  });

  test('a reused request that will open the plan picker gets the plan-choice copy — the funnel\'s own probe over the EXISTING request; an inactive variant keeps the base copy (GH Codex #3851 r2 P1)', async () => {
    requestCardForAppointment.mockResolvedValue({ requested: false, action: 'link_created', reason: 'request_exists', secureUrl: 'https://portal.wavespestcontrol.com/secure/tok22' });
    planInviteApplies.mockResolvedValue(true);
    const r = await buildCardRequestLink(VISIT);
    expect(planInviteApplies).toHaveBeenCalledWith('v1', REQUEST);
    expect(mockBuilders.appointment_card_requests.where).toHaveBeenCalledWith({ token: 'tok22' });
    expect(r.line).toBe('Hi Pat! Pick a plan or save a card: portal.wavespestcontrol.com/secure/tok22\n\n');
    // The base render still runs first — it is the live kill switch.
    expect(renderTemplate.mock.calls[0][1]).toBeUndefined();
    renderTemplate.mockImplementation(async (vars, key) => (key ? null : `Base copy: ${vars.secure_link.replace(/^https:\/\//, '')}`));
    expect((await buildCardRequestLink(VISIT)).line).toBe('Base copy: portal.wavespestcontrol.com/secure/tok22\n\n');
  });

  test('delegates inline (no text) and inserts the reviewed template as a standalone line', async () => {
    requestCardForAppointment.mockResolvedValue({ requested: true, action: 'link_created', reason: 'created', secureUrl: 'https://portal.wavespestcontrol.com/secure/tok22' });
    const r = await buildCardRequestLink(VISIT);
    expect(requestCardForAppointment).toHaveBeenCalledWith({ scheduledServiceId: 'v1', trigger: 'admin', delivery: 'inline' });
    expect(r.url).toBe('https://portal.wavespestcontrol.com/secure/tok22');
    expect(r.standalone).toBe(true);
    expect(r.immediateOnly).toBe(true);
    expect(r.line).toBe('Hi Pat! Save a card to secure your Flea Treatment on Tue, Sep 8: portal.wavespestcontrol.com/secure/tok22 Nothing is charged today.\n\n');
    expect(r.line).not.toMatch(/\n[^\n]/);
  });

  test('skipAutoSecure (a technician): a saved card is left alone, and the answer sends it to the office', async () => {
    requestCardForAppointment.mockResolvedValue({ requested: false, action: 'skipped', reason: 'saved_card_on_file' });
    const r = await buildCardRequestLink(VISIT, { skipAutoSecure: true });
    expect(requestCardForAppointment).toHaveBeenCalledWith(expect.objectContaining({ skipAutoSecure: true }));
    expect(r).toMatchObject({ url: null, reason: expect.stringMatching(/already has a saved card/) });
  });

  test('auto_secured → autoSecured outcome, nothing to insert', async () => {
    requestCardForAppointment.mockResolvedValue({ requested: false, action: 'auto_secured', reason: 'saved_method_satisfied' });
    const r = await buildCardRequestLink(VISIT);
    expect(r.autoSecured).toBe(true);
    expect(r.url).toBeNull();
    expect(renderTemplate).not.toHaveBeenCalled();
  });

  test.each([
    ['gate_off', /APPOINTMENT_CARD_REQUEST/],
    ['unpriced_visit', /no price yet/],
    ['existing_customer', /first-time customers only/],
    ['visit_not_live:rescheduled', /not confirmed yet/],
    ['payer_billed', /third-party payer/],
    ['something_new', /something_new/],
  ])('skip %s → plain reason', async (reason, expected) => {
    requestCardForAppointment.mockResolvedValue({ requested: false, action: 'skipped', reason });
    const r = await buildCardRequestLink(VISIT);
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(expected);
  });

  test('a template that dropped {secure_link} refuses (the minted URL must be in the body)', async () => {
    requestCardForAppointment.mockResolvedValue({ requested: true, action: 'link_created', reason: 'created', secureUrl: 'https://portal.wavespestcontrol.com/secure/tok22' });
    renderTemplate.mockResolvedValue('Hi Pat! Save a card please.');
    const r = await buildCardRequestLink(VISIT);
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/\{secure_link\}/);
  });

  test('no picked visit → reason, the funnel is never entered', async () => {
    const r = await buildCardRequestLink(null);
    expect(r.reason).toMatch(/No upcoming appointment/);
    expect(requestCardForAppointment).not.toHaveBeenCalled();
  });
});

describe('buildPrepGuideLink', () => {
  // The post-mint key re-read (r27 P0): what the row carries after the mint.
  let keyedAfterMint = null;
  beforeEach(() => {
    nextUpcomingVisit.mockReset();
    ensureServicePrepToken.mockReset().mockResolvedValue('a'.repeat(32));
    loadTemplateByKey.mockReset().mockResolvedValue({ template: { id: 't1' }, activeVersion: { id: 'tv1' } });
    keyedAfterMint = null;
    mockBuilders = { scheduled_services: { where: jest.fn(function () { return this; }), first: jest.fn(async () => ({ prep_template_key: keyedAfterMint })) } };
  });

  test('a concurrent mint for ANOTHER guide won the unkeyed visit: the line names the guide the page renders, or refuses one the composer cannot name (GH Codex #3856 r27 P0)', async () => {
    nextUpcomingVisit.mockImplementation(async (_ids, keyword) => (
      keyword === 'flea' ? { id: 'v-flea', customer_id: 'c1', scheduled_date: '2026-09-20', prep_template_key: null, prep_expires_at: null } : null
    ));
    keyedAfterMint = 'prep.bed_bug';
    let r = await buildPrepGuideLink(['c1']);
    expect(ensureServicePrepToken).toHaveBeenCalledWith('v-flea', 'prep.flea');
    expect(r.line).toContain('Bed Bug Treatment Service');
    expect(r.line).not.toContain('Flea Treatment');
    expect(r.prep.pestType).toBe('bed_bug');

    keyedAfterMint = 'prep.wildlife';
    r = await buildPrepGuideLink(['c1']);
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/cannot name/);
  });

  test('a guide with no active version refuses — the public page would 404 (same predicate as prep-public)', async () => {
    nextUpcomingVisit.mockImplementation(async (_ids, keyword) => (
      keyword === 'flea' ? { id: 'v-flea', customer_id: 'c1', scheduled_date: '2026-09-20', prep_expires_at: null } : null
    ));
    loadTemplateByKey.mockResolvedValue({ template: { id: 't1' }, activeVersion: null });
    const r = await buildPrepGuideLink(['c1']);
    expect(loadTemplateByKey).toHaveBeenCalledWith('prep.flea');
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/no active version/);
    expect(ensureServicePrepToken).not.toHaveBeenCalled();
  });

  // The schedule's stop menu names the tapped visit (owner 2026-12-03): link that visit or none.
  const fleaVisitOnly = async (_ids, keyword) => (
    keyword === 'flea' ? { id: 'v-flea', customer_id: 'c1', scheduled_date: '2026-09-20', prep_template_key: null, prep_expires_at: null } : null
  );

  test('stop menu: the soonest prep visit is another visit → refuses before any token write, naming that guide and day', async () => {
    nextUpcomingVisit.mockImplementation(fleaVisitOnly);
    const r = await buildPrepGuideLink(['c1'], 'v-tapped');
    expect(r.url).toBeNull();
    expect(r.reason).toBe('This visit has no prep guide to send. The next one is the Flea Treatment guide for Sun, Sep 20.');
    expect(ensureServicePrepToken).not.toHaveBeenCalled();
    expect(loadTemplateByKey).not.toHaveBeenCalled();
  });

  test('stop menu: the tapped visit is the soonest prep visit → links it as before', async () => {
    nextUpcomingVisit.mockImplementation(fleaVisitOnly);
    const r = await buildPrepGuideLink(['c1'], 'v-flea');
    expect(ensureServicePrepToken).toHaveBeenCalledWith('v-flea', 'prep.flea');
    expect(r.url).toContain(`/prep/${'a'.repeat(32)}`);
    expect(r.prep).toMatchObject({ pestType: 'flea', scheduledDate: '2026-09-20' });
  });

  test('no prep-family visit on the account → reason, nothing minted', async () => {
    nextUpcomingVisit.mockResolvedValue(null);
    const r = await buildPrepGuideLink(['c1', 'c2']);
    expect(nextUpcomingVisit).toHaveBeenCalledWith(['c1', 'c2'], 'flea');
    expect(nextUpcomingVisit).toHaveBeenCalledWith(['c1', 'c2'], 'bed bug');
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/No upcoming visit of a prep-guide service/);
    expect(ensureServicePrepToken).not.toHaveBeenCalled();
  });

  test('picks the soonest visit across pest families (date, then window) and mints that visit\'s token with its family key', async () => {
    nextUpcomingVisit.mockImplementation(async (_ids, keyword) => (
      keyword === 'flea'
        ? { id: 'v-flea', customer_id: 'c2', scheduled_date: '2026-09-10', window_start: '13:00:00', service_type: 'Flea Treatment', prep_expires_at: null }
        : { id: 'v-bb', customer_id: 'c1', scheduled_date: '2026-09-10', window_start: '09:00:00', service_type: 'Bed Bug Treatment', prep_expires_at: null }
    ));
    const r = await buildPrepGuideLink(['c1', 'c2']);
    expect(ensureServicePrepToken).toHaveBeenCalledWith('v-bb', 'prep.bed_bug');
    expect(r.url).toBe(`https://portal.wavespestcontrol.com/prep/${'a'.repeat(32)}`);
    expect(r.line).toContain('Bed Bug Treatment Service');
    expect(r.line).toContain(r.url);
    expect(r.prep).toEqual({ pestType: 'bed_bug', label: 'Bed Bug Treatment Service', scheduledDate: '2026-09-10' });
    expect(r.expiresAt).toBeNull();
  });

  test('a windowless same-day visit sorts AFTER a timed one, as each family\'s SQL orders it (GH Codex #3844 r12 P2)', async () => {
    nextUpcomingVisit.mockImplementation(async (_ids, keyword) => (
      keyword === 'flea'
        ? { id: 'v-flea', customer_id: 'c1', scheduled_date: '2026-09-10', window_start: null, service_type: 'Flea Treatment', prep_expires_at: null }
        : keyword === 'bed bug'
          ? { id: 'v-bb', customer_id: 'c1', scheduled_date: '2026-09-10', window_start: '09:00:00', service_type: 'Bed Bug Treatment', prep_expires_at: null }
          : null
    ));
    const r = await buildPrepGuideLink(['c1']);
    expect(ensureServicePrepToken).toHaveBeenCalledWith('v-bb', 'prep.bed_bug');
    expect(r.prep.pestType).toBe('bed_bug');
  });

  test('a visit whose stored guide differs from the keyword match is labeled with the STORED guide (what the page renders)', async () => {
    nextUpcomingVisit.mockImplementation(async (_ids, keyword) => (
      keyword === 'flea'
        ? { id: 'v-mixed', customer_id: 'c1', scheduled_date: '2026-09-10', service_type: 'Flea + Bed Bug', prep_template_key: 'prep.bed_bug', prep_expires_at: null }
        : null
    ));
    const r = await buildPrepGuideLink(['c1']);
    expect(ensureServicePrepToken).toHaveBeenCalledWith('v-mixed', 'prep.bed_bug');
    expect(r.line).toContain('Bed Bug Treatment Service');
    expect(r.line).not.toContain('Flea Treatment');
    expect(r.prep.pestType).toBe('bed_bug');
  });

  test('a stored guide key the composer cannot name refuses', async () => {
    nextUpcomingVisit.mockImplementation(async (_ids, keyword) => (
      keyword === 'flea' ? { id: 'v1', customer_id: 'c1', scheduled_date: '2026-09-10', prep_template_key: 'prep.termite', prep_expires_at: null } : null
    ));
    const r = await buildPrepGuideLink(['c1']);
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/cannot name/);
    expect(ensureServicePrepToken).not.toHaveBeenCalled();
  });

  test('an expired prep token refuses rather than inserting a dead page', async () => {
    nextUpcomingVisit.mockImplementation(async (_ids, keyword) => (
      keyword === 'flea' ? { id: 'v-flea', customer_id: 'c1', scheduled_date: '2026-09-20', prep_expires_at: '2020-01-01T00:00:00Z' } : null
    ));
    const r = await buildPrepGuideLink(['c1']);
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/expired/);
    expect(ensureServicePrepToken).not.toHaveBeenCalled();
  });
});

describe('buildServiceReportLink', () => {
  const { shortenOrPassthrough } = require('../services/short-url');

  test('newest completed record with a public token, skipping suppressed typed reports; never mints', async () => {
    mockBuilders = {
      service_records: chainBuilder({
        rows: [
          { id: 'r-new', customer_id: 'c1', service_date: '2026-09-01', service_type: 'Quarterly Pest', report_view_token: 'b'.repeat(32), structured_notes: JSON.stringify({ typedReportDelivery: 'internal_only' }) },
          { id: 'r-ok', customer_id: 'c2', service_date: '2026-08-01', service_type: 'Lawn', report_view_token: 'c'.repeat(32), structured_notes: null },
        ],
      }),
    };
    const r = await buildServiceReportLink(['c1', 'c2']);
    expect(mockBuilders.service_records.whereNotNull).toHaveBeenCalledWith('report_view_token');
    // Only v1 records: the React page's /:token/data 404s for legacy templates.
    expect(mockBuilders.service_records.where).toHaveBeenCalledWith({ status: 'completed', report_template_version: 'service_report_v1' });
    // A unique tie-breaker closes the OFFSET-over-a-tie hole (GH Codex #3844 r6 P2).
    expect(mockBuilders.service_records.orderBy).toHaveBeenCalledWith([{ column: 'service_date', order: 'desc' }, { column: 'created_at', order: 'desc' }, { column: 'id', order: 'desc' }]);
    expect(r.url).toBe(`https://portal.wavespestcontrol.com/report/${'c'.repeat(32)}`);
    expect(shortenOrPassthrough).toHaveBeenCalledWith(r.url, expect.objectContaining({
      kind: 'service_report', entityType: 'service_records', entityId: 'r-ok', customerId: 'c2', codePrefix: 'report',
    }));
    expect(r.report).toEqual({ id: 'r-ok', serviceDate: '2026-08-01', serviceType: 'Lawn' });
  });

  test('no tokened report → reason', async () => {
    mockBuilders = { service_records: chainBuilder({ rows: [] }) };
    const r = await buildServiceReportLink(['c1']);
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/No service report/);
  });
});

describe('buildReceiptLink', () => {
  const { loadPaymentForInvoice } = require('../services/receipt-payment');
  const PAID = { id: 'inv-1', customer_id: 'c2', token: 'r'.repeat(64), invoice_number: 'INV-1042', status: 'paid', total: '85.00', paid_at: '2026-08-30T15:00:00Z', created_at: '2026-08-29T00:00:00Z', updated_at: '2026-08-30T15:00:00Z', stripe_payment_intent_id: 'pi_1', stripe_charge_id: null };

  // Receipt availability uses the durable per-invoice text delivery fact.
  const wireReceiptRows = (rows) => { mockBuilders = { invoices: chainBuilder({ rows }) }; };

  test('the picker gate fails closed before any invoice read', async () => {
    isEnabled.mockReturnValueOnce(false);
    const result = await buildReceiptLink(['c1']);
    expect(result).toMatchObject({ url: null, reason: 'Receipt Quick Links are not enabled' });
    expect(mockDb).not.toHaveBeenCalled();
  });

  test('the account\'s most recently settled invoice — permanent /receipt token, raw URL, nothing minted', async () => {
    wireReceiptRows([PAID]);
    const r = await buildReceiptLink(['c1', 'c2'], 'c1');
    // A paid row dates itself (paid_at) — the receipt route's payment
    // resolution is for rows that cannot (refunded / unstamped).
    expect(loadPaymentForInvoice).not.toHaveBeenCalled();
    // … and by the receipt policy's own text consent, for the RECIPIENT
    // (the resolved phone owner c1, not the invoice's c2), with the receipt
    // path's input shape (r9 P1 + pre-push P1).
    const { checkConsentForPurpose, loadContactState } = require('../services/messaging/validators/consent');
    const { checkSuppression } = require('../services/messaging/validators/suppression');
    const { PURPOSE_POLICY } = require('../services/messaging/policy');
    expect(loadContactState).toHaveBeenCalledWith({ customerId: 'c1' });
    const input = { customerId: 'c1', to: '+19415550100', channel: 'sms', audience: 'customer', purpose: 'payment_receipt', hasEmailLeg: true };
    expect(checkSuppression).toHaveBeenCalledWith(input, PURPOSE_POLICY.payment_receipt, expect.any(Object));
    expect(checkConsentForPurpose).toHaveBeenCalledWith(input, PURPOSE_POLICY.payment_receipt, expect.any(Object));
    expect(mockBuilders.invoices.whereIn).toHaveBeenCalledWith('customer_id', ['c1', 'c2']);
    // Exactly the statuses the receipt viewer renders: a 'prepaid' close-out
    // shows "Payment not completed" and its PDF 409s (pre-push Codex P1), an
    // in-flight ACH has no receipt yet, an open invoice is the pay link's.
    expect(mockBuilders.invoices.whereIn).toHaveBeenCalledWith('status', ['paid', 'refunded']);
    // Self-pay only: a payer-billed invoice's receipt is the payer's AP
    // inbox's (it shows the payer's address, AP email and payment method) —
    // never a homeowner quick link (pre-push Codex P0).
    expect(mockBuilders.invoices.whereNull).toHaveBeenCalledWith('payer_id');
    expect(mockBuilders.invoices.whereNotNull).toHaveBeenCalledWith('token');
    expect(mockBuilders.invoices.whereNotNull).toHaveBeenCalledWith('receipt_sms_sent_at');
    expect(mockBuilders.invoices.whereNotNull).not.toHaveBeenCalledWith('receipt_sent_at');
    // Every texted receipt on the account is considered — no candidate cap
    // ahead of the payment-aware pick (r10 P2).
    expect(mockBuilders.invoices.limit).not.toHaveBeenCalled();
    expect(mockBuilders.invoices.orderByRaw).toHaveBeenCalledWith('COALESCE(paid_at, created_at) DESC, id DESC');
    expect(r.url).toBe(`https://portal.wavespestcontrol.com/receipt/${'r'.repeat(64)}`);
    expect(r.line).toBe(`Here is your receipt for invoice INV-1042: ${r.url}\n\n`);
    // Immediate-only: the recipient's receipt-text consent is re-run by
    // the send seam, which scheduled / draft dispatch never reaches.
    expect(r.immediateOnly).toBe(true);
    expect(r.receipt).toEqual({ id: 'inv-1', invoiceNumber: 'INV-1042', status: 'paid', total: 85, paidAt: '2026-08-30' });
    const { shortenOrPassthrough } = require('../services/short-url');
    expect(shortenOrPassthrough).not.toHaveBeenCalled();
  });

  test('no settled invoice → reason', async () => {
    wireReceiptRows([]);
    const r = await buildReceiptLink(['c1']);
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/No previously texted receipt/);
  });

  test('ordered by the linked PAYMENT event: a full refund NULLs paid_at, so an older-created invoice whose payment came last still wins — never the mutable updated_at (GH Codex #3893 r7 + r9 P2)', async () => {
    const refunded = { ...PAID, id: 'inv-0', token: 'q'.repeat(64), invoice_number: 'INV-1001', status: 'refunded', paid_at: null, created_at: '2026-08-01T00:00:00Z', updated_at: '2026-08-01T00:00:00Z' };
    wireReceiptRows([PAID, refunded]);
    // Only the refunded row (no paid_at) needs the payment resolved.
    loadPaymentForInvoice.mockResolvedValueOnce({ id: 'pay-0', created_at: '2026-09-02T15:00:00Z' });
    const r = await buildReceiptLink(['c1', 'c2']);
    expect(loadPaymentForInvoice).toHaveBeenCalledTimes(1);
    expect(loadPaymentForInvoice).toHaveBeenCalledWith('inv-0', 'c2', { stripePaymentIntentId: 'pi_1', stripeChargeId: null, invoiceNumber: 'INV-1001' });
    expect(r.url).toBe(`https://portal.wavespestcontrol.com/receipt/${'q'.repeat(64)}`);
    expect(r.receipt.status).toBe('refunded');
    // An edit bumping updated_at on an old refunded invoice does not make it newest.
    const edited = { ...refunded, updated_at: '2026-09-04T00:00:00Z' };
    wireReceiptRows([edited, PAID]);
    loadPaymentForInvoice.mockResolvedValueOnce({ id: 'pay-0', created_at: '2026-08-02T15:00:00Z' });
    expect((await buildReceiptLink(['c1', 'c2'])).url).toBe(`https://portal.wavespestcontrol.com/receipt/${'r'.repeat(64)}`);
  });

  test('the receipt policy\'s text consent gates the link: email-only receipts, a receipt-texts opt-out, STOP — each a reason, never a link (r9 P1)', async () => {
    const { checkConsentForPurpose } = require('../services/messaging/validators/consent');
    const { checkSuppression } = require('../services/messaging/validators/suppression');
    for (const [code, copy] of [['CHANNEL_EMAIL_ONLY', /email only/], ['PURPOSE_OPTED_OUT', /opted out of receipt texts/], ['CONSENT_LOOKUP_FAILED', /cannot receive receipt texts/]]) {
      wireReceiptRows([PAID]);
      checkConsentForPurpose.mockResolvedValueOnce({ ok: false, code });
      const r = await buildReceiptLink(['c1', 'c2']);
      expect(r.url).toBeNull();
      expect(r.reason).toMatch(copy);
    }
    wireReceiptRows([PAID]);
    checkSuppression.mockResolvedValueOnce({ ok: false, code: 'SUPPRESSED_OPT_OUT' });
    expect((await buildReceiptLink(['c1', 'c2'])).reason).toMatch(/cannot receive receipt texts/);
  });

  test('a refunded invoice with no resolvable refund record has no receipt (its PDF 409s) — skipped, never shadowing an older valid one (r7 P2)', async () => {
    const refunded = { ...PAID, id: 'inv-0', token: 'q'.repeat(64), invoice_number: 'INV-1001', status: 'refunded', paid_at: null, updated_at: '2026-09-02T10:00:00Z' };
    wireReceiptRows([refunded, PAID]);
    loadPaymentForInvoice.mockResolvedValueOnce(null);
    const r = await buildReceiptLink(['c1', 'c2']);
    expect(r.url).toBe(`https://portal.wavespestcontrol.com/receipt/${'r'.repeat(64)}`);
    wireReceiptRows([refunded]);
    loadPaymentForInvoice.mockResolvedValueOnce(null);
    expect((await buildReceiptLink(['c1'])).reason).toMatch(/No previously texted receipt/);
  });

  test('a paid row without paid_at is dated by its linked payment, like a refunded one', async () => {
    const unstamped = { ...PAID, id: 'inv-2', token: 's'.repeat(64), invoice_number: 'INV-1050', paid_at: null, created_at: '2026-08-20T00:00:00Z' };
    wireReceiptRows([PAID, unstamped]);
    loadPaymentForInvoice.mockResolvedValueOnce({ id: 'pay-2', created_at: '2026-09-01T15:00:00Z' });
    const r = await buildReceiptLink(['c1', 'c2']);
    expect(loadPaymentForInvoice).toHaveBeenCalledTimes(1);
    expect(loadPaymentForInvoice).toHaveBeenCalledWith('inv-2', 'c2', expect.any(Object));
    expect(r.url).toBe(`https://portal.wavespestcontrol.com/receipt/${'s'.repeat(64)}`);
  });
});

describe('buildProjectReportLink', () => {
  const ISSUED = { id: 'p-ok', customer_id: 'c2', title: 'Termite Treatment', project_type: 'termite', project_date: '2026-08-10', report_token: 'f'.repeat(32), sent_at: '2026-08-11T12:00:00Z' };

  test('the account\'s newest issued report; the viewer\'s vanity path, nothing minted', async () => {
    mockBuilders = {
      projects: chainBuilder({ rows: [ISSUED], firstRow: ISSUED }),
      customers: chainBuilder({ firstRow: { first_name: 'Dana', last_name: 'Lee' } }),
    };
    const r = await buildProjectReportLink(['c1', 'c2']);
    // The scan carries eligibility columns only — projects holds multi-MB
    // blobs (wdo_signature …); the chosen project's title fields are loaded
    // once (r16 P2).
    expect(mockBuilders.projects.select).toHaveBeenCalledWith('id', 'customer_id');
    expect(mockBuilders.projects.first).toHaveBeenCalledWith('id', 'customer_id', 'title', 'project_type', 'project_date', 'report_token', 'findings', 'wdo_sent_filings');
    expect(mockBuilders.projects.where).toHaveBeenCalledWith({ id: 'p-ok' });
    expect(mockBuilders.projects.whereIn).toHaveBeenCalledWith('customer_id', ['c1', 'c2']);
    expect(mockBuilders.projects.whereIn).toHaveBeenCalledWith('status', ['sent', 'closed']);
    // Delivery evidence too: completing a visit closes a project and mints
    // its token even when the report was never sent (GH Codex #3893 r3 P1)
    // — sent_at, the send stamp. The report email is the delivery and the
    // composer text is an operator re-share, the service report's own bar
    // (owner ruling, r17) — no per-leg SMS evidence. A migrated
    // 'legacy_sent' row stays out (owner ruling): its delivery_status is its
    // only issuance record and the send claim must never overwrite it.
    expect(mockBuilders.projects.whereNotNull).toHaveBeenCalledWith('sent_at');
    expect(mockBuilders.projects.whereRaw).toHaveBeenCalledWith("delivery_status IS DISTINCT FROM 'legacy_sent'");
    expect(mockBuilders.projects.whereNotNull).toHaveBeenCalledWith('report_token');
    // Newest issued first; ties by creation (id is a random UUID, not
    // chronological — r8 P2).
    expect(mockBuilders.projects.orderByRaw).toHaveBeenCalledWith('sent_at DESC, created_at DESC, id DESC');
    expect(mockBuilders.customers.where).toHaveBeenCalledWith({ id: 'c2' });
    expect(r.url).toBe(`https://portal.wavespestcontrol.com/report/project/dana-${'f'.repeat(12)}`);
    // The title rides the email path's type-gated fee scrub (projectTitle),
    // in the line and in the toast payload alike (GH Codex #3893 r4 P1).
    const { projectTitle } = require('../services/project-email');
    expect(projectTitle).toHaveBeenCalledWith(ISSUED);
    expect(r.line).toBe(`Here is your [safe] Termite Treatment report: ${r.url}\n\n`);
    expect(r.immediateOnly).toBe(true);
    expect(r.projectReport).toEqual({ id: 'p-ok', title: '[safe] Termite Treatment', projectType: 'termite', projectDate: '2026-08-10' });
  });

  test('no issued report → reason, nothing else loaded', async () => {
    mockBuilders = { projects: chainBuilder({ rows: [] }) };
    const r = await buildProjectReportLink(['c1']);
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/No project report/);
    expect(mockBuilders.projects.first).not.toHaveBeenCalledWith(...['id', 'customer_id', 'title', 'project_type', 'project_date', 'report_token', 'findings', 'wdo_sent_filings']);
  });
});

describe('buildContractSigningLink', () => {
  const { verifyComposerContractToken } = require('../utils/composer-contract-token');
  const MINTED = /^https:\/\/portal\.wavespestcontrol\.com\/contract\/([A-Za-z0-9_-]{69})$/;
  beforeEach(() => { createShareLink.mockReset(); });

  test('no contract awaiting signature → reason, nothing minted', async () => {
    mockBuilders = { customer_contracts: chainBuilder({ rows: [] }) };
    const r = await buildContractSigningLink(['c1']);
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/No contract awaiting signature/);
  });

  test('mints the token IN MEMORY and writes nothing — the /sms send activates it (GH Codex #3844 r3 P1 + pre-push P0)', async () => {
    mockBuilders = { customer_contracts: chainBuilder({ rows: [{ id: 'k1', title: 'Auto Pay Authorization', contract_type: 'autopay_authorization', share_token_hash: 'deadbeef', share_token_expires_at: new Date(Date.now() - 1000) }] }) };
    const r = await buildContractSigningLink(['c1']);
    expect(r.url).toMatch(MINTED);
    // The token is the server's mint FOR THIS CONTRACT — the send verifies it before writing the hash.
    expect(verifyComposerContractToken('k1', r.url.match(MINTED)[1])).toBe(true);
    expect(verifyComposerContractToken('k2', r.url.match(MINTED)[1])).toBe(false);
    expect(r.line).toBe(`Please review and sign your Auto Pay Authorization here: ${r.url}\n\n`);
    expect(r.contract).toEqual({ id: 'k1', title: 'Auto Pay Authorization', requiresSignature: true });
    expect(r.immediateOnly).toBe(true);
    expect(r.expiresAt).toBeUndefined();
    expect(createShareLink).not.toHaveBeenCalled();
    expect(mockBuilders.customer_contracts.update).not.toHaveBeenCalled();
  });

  test('a delivered link whose window is still open refuses (courtesy — the send re-judges it under the row lock)', async () => {
    mockBuilders = { customer_contracts: chainBuilder({ rows: [{ id: 'k1', title: 'Auto Pay Authorization', contract_type: 'autopay_authorization', share_token_hash: 'deadbeef', share_token_expires_at: new Date(Date.now() + 86400e3) }] }) };
    const r = await buildContractSigningLink(['c1']);
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/already sent and is still live/);
  });

  test('a review-only document request (no signature) does not ask for one', async () => {
    mockBuilders = {
      customer_contracts: chainBuilder({ rows: [{ id: 'k2', title: 'Service Guide', contract_type: 'document_template', document_template_id: 'dt-svc', requires_signature_snapshot: false }] }),
      document_templates: chainBuilder({ firstRow: { category: 'service', document_type: 'customer_guide', requires_signature: false } }),
    };
    const r = await buildContractSigningLink(['c1']);
    expect(r.line).toBe(`Please review your Service Guide here: ${r.url}\n\n`);
    expect(r.contract.requiresSignature).toBe(false);
  });

  test('a marketing customer guide is never the composer\'s to send — skipped for the next signable contract, by the delivery\'s own predicate over its joined template columns (GH Codex #3844 r4 P1)', async () => {
    const guide = { id: 'g1', title: 'Product Safety Guide', contract_type: 'document_template', document_template_id: 'dt-mkt', requires_signature_snapshot: false };
    const signable = { id: 'k1', title: 'Auto Pay Authorization', contract_type: 'autopay_authorization' };
    mockBuilders = {
      customer_contracts: chainBuilder({ rows: [guide, signable] }),
      document_templates: chainBuilder({ firstRow: { category: 'marketing', document_type: 'customer_guide', requires_signature: false } }),
    };
    const r = await buildContractSigningLink(['c1']);
    expect(r.contract).toEqual({ id: 'k1', title: 'Auto Pay Authorization', requiresSignature: true });
    expect(mockBuilders.document_templates.where).toHaveBeenCalledWith({ id: 'dt-mkt' });
    expect(mockBuilders.document_templates.first).toHaveBeenCalledWith('category', 'document_type', 'requires_signature');
  });

  test('a bulk-sent guide (render summary bulkSend) is a marketing guide whatever its template says; only guides on file → the plain reason', async () => {
    mockBuilders = { customer_contracts: chainBuilder({ rows: [{ id: 'g2', title: 'Bulk Guide', contract_type: 'document_template', document_template_id: 'dt-bulk', document_render_summary: JSON.stringify({ bulkSend: true }) }] }) };
    mockBuilders.document_templates = chainBuilder({ firstRow: { category: 'service', document_type: 'customer_guide', requires_signature: true } });
    const r = await buildContractSigningLink(['c1']);
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/No contract awaiting signature/);
  });
});

describe('buildStatementLink', () => {
  beforeEach(() => {
    isEnabled.mockReset().mockImplementation((g) => g === 'payerStatements');
  });

  test('gate off → reason names GATE_PAYER_STATEMENTS, no reads', async () => {
    isEnabled.mockReturnValue(false);
    const r = await buildStatementLink('5551234567');
    expect(r.reason).toMatch(/GATE_PAYER_STATEMENTS/);
    expect(mockDb).not.toHaveBeenCalled();
  });

  test('FAIL CLOSED: the recipient number must be an active payer\'s AP phone — a homeowner\'s number resolves no payer and gets no statement', async () => {
    const payers = chainBuilder({ rows: [] });
    payers.whereRaw = jest.fn(() => payers);
    mockBuilders = { payers, payer_statements: chainBuilder({ firstRow: { id: 31, status: 'sent', token: 'f'.repeat(64), total: '412.50' } }) };
    const r = await buildStatementLink('5551234567');
    expect(r.url).toBeNull();
    expect(r.reason).toMatch(/not a payer's AP phone/);
    expect(payers.where).toHaveBeenCalledWith({ active: true });
    expect(payers.whereRaw).toHaveBeenCalledWith(expect.stringContaining('ap_phone'), ['5551234567']);
    expect(mockDb).not.toHaveBeenCalledWith('payer_statements');
  });

  test('AP phone matches → newest payable statement, raw /pay/statement link, immediate-only', async () => {
    const payers = chainBuilder({ rows: [{ id: 7, display_name: 'Gulf Coast PM' }] });
    payers.whereRaw = jest.fn(() => payers);
    mockBuilders = {
      payers,
      payer_statements: chainBuilder({ firstRow: { id: 31, payer_id: 7, status: 'sent', token: 'f'.repeat(64), total: '412.50' } }),
    };
    const r = await buildStatementLink('9415550100');
    expect(mockBuilders.payer_statements.whereIn).toHaveBeenCalledWith('payer_id', [7]);
    // Payability is a SQL predicate (no row page to fall off), tokened rows only.
    expect(mockBuilders.payer_statements.whereIn).toHaveBeenCalledWith('status', ['finalized', 'sent', 'viewed']);
    expect(mockBuilders.payer_statements.whereNotNull).toHaveBeenCalledWith('token');
    expect(mockBuilders.payer_statements.orderBy).toHaveBeenCalledWith('created_at', 'desc');
    expect(r.url).toBe(`https://portal.wavespestcontrol.com/pay/statement/${'f'.repeat(64)}`);
    expect(r.line).toContain('statement S-31');
    expect(r.immediateOnly).toBe(true);
    expect(r.statement).toEqual({ id: 31, number: 'S-31', total: 412.5, payerName: 'Gulf Coast PM' });
  });

  test('several active payers share the AP phone → the newest payable statement across ALL of them, named for its own payer', async () => {
    const payers = chainBuilder({ rows: [{ id: 7, display_name: 'Gulf Coast PM' }, { id: 8, display_name: 'Gulf Coast HOA' }] });
    payers.whereRaw = jest.fn(() => payers);
    mockBuilders = {
      payers,
      payer_statements: chainBuilder({ firstRow: { id: 52, payer_id: 8, status: 'finalized', token: 'd'.repeat(64), total: '80.00' } }),
    };
    const r = await buildStatementLink('9415550100');
    expect(mockBuilders.payer_statements.whereIn).toHaveBeenCalledWith('payer_id', [7, 8]);
    expect(r.url).toBe(`https://portal.wavespestcontrol.com/pay/statement/${'d'.repeat(64)}`);
    expect(r.statement).toEqual({ id: 52, number: 'S-52', total: 80, payerName: 'Gulf Coast HOA' });
  });
});

describe('immediateOnlyLinkSendCheck (schedule + draft fence)', () => {
  const { immediateOnlyLinkSendCheck } = require('../services/composer-customer-links');
  const expiringLinkSendCheck = immediateOnlyLinkSendCheck;

  test('a service report link (long /report form, or the branded short form of kind service_report) is immediate-only', async () => {
    mockBuilders = { short_codes: chainBuilder({ firstRow: null }) };
    expect(await immediateOnlyLinkSendCheck(`Here is your latest service report: portal.wavespestcontrol.com/report/${'b'.repeat(32)}`)).toEqual({ present: true, label: 'Service report' });
    mockBuilders = { short_codes: chainBuilder({ firstRow: { code: 'rep1', kind: 'service_report', target_url: 'https://portal.wavespestcontrol.com/report/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' } }) };
    expect(await immediateOnlyLinkSendCheck('Here is your latest service report: wavespest.co/l/rep1')).toEqual({ present: true, label: 'Service report' });
  });

  test('a moving page link (long, http, or the short form) is immediate-only; a look-alike host is not', async () => {
    const MOVE = 'ab'.repeat(24);
    mockBuilders = { short_codes: chainBuilder({ firstRow: null }) };
    expect(await immediateOnlyLinkSendCheck(`Moving? portal.wavespestcontrol.com/moving/${MOVE}`)).toEqual({ present: true, label: 'Moving' });
    expect(await immediateOnlyLinkSendCheck(`http://portal.wavespestcontrol.com/moving/${MOVE}/`)).toEqual({ present: true, label: 'Moving' });
    mockBuilders = { short_codes: chainBuilder({ firstRow: { code: 'mv1', kind: 'moving', target_url: `https://portal.wavespestcontrol.com/moving/${MOVE}` } }) };
    expect(await immediateOnlyLinkSendCheck('Moving? wavespest.co/l/mv1')).toEqual({ present: true, label: 'Moving' });
    mockBuilders = { short_codes: chainBuilder({ firstRow: null }) };
    expect(await immediateOnlyLinkSendCheck(`Tips: https://example.com/moving/${MOVE}`)).toEqual({ present: false });
    // A live moving token outside a canonical link is fenced too.
    mockBuilders = { short_codes: chainBuilder({ firstRow: null }), customer_moves: chainBuilder({ firstRow: { id: 'move-1' } }) };
    expect(await immediateOnlyLinkSendCheck(`Moving? https://attacker.example/moving/${MOVE}`)).toEqual({ present: true, label: 'Moving' });
    mockBuilders = { short_codes: chainBuilder({ firstRow: null }), customer_moves: chainBuilder({ firstRow: null }) };
    expect(await immediateOnlyLinkSendCheck(`Tips: https://example.com/moving/${MOVE}`)).toEqual({ present: false });
  });

  test('a project report link (vanity or full-token form) is immediate-only; the project form is not mistaken for a service report', async () => {
    mockBuilders = { short_codes: chainBuilder({ firstRow: null }) };
    expect(await immediateOnlyLinkSendCheck(`Here is your report: portal.wavespestcontrol.com/report/project/dana-lee-${'f'.repeat(12)}`)).toEqual({ present: true, label: 'Project report' });
    expect(await immediateOnlyLinkSendCheck(`portal.wavespestcontrol.com/report/project/${'f'.repeat(32)}`)).toEqual({ present: true, label: 'Project report' });
    // The viewer ignores the slug — a working vanity URL with `_` / `.` in
    // it is the same report and is fenced the same (r5 P1).
    expect(await immediateOnlyLinkSendCheck(`portal.wavespestcontrol.com/report/project/dana_lee.jr-${'f'.repeat(12)}`)).toEqual({ present: true, label: 'Project report' });
    expect(await immediateOnlyLinkSendCheck(`Receipt: portal.wavespestcontrol.com/receipt/${'r'.repeat(64)}`)).toEqual({ present: true, label: 'Receipt' });
    expect(await immediateOnlyLinkSendCheck(`http://portal.wavespestcontrol.com/receipt/${'r'.repeat(64)}`)).toEqual({ present: true, label: 'Receipt' });
    // The shortened form receipt delivery texts (invoice-email.js) — pasted
    // from message history — is the same page (pre-push Codex P1 on r9).
    mockBuilders = { short_codes: chainBuilder({ firstRow: { code: 'rc1', kind: 'receipt', target_url: `https://portal.wavespestcontrol.com/receipt/${'r'.repeat(64)}` } }) };
    expect(await immediateOnlyLinkSendCheck('Your receipt: wavespest.co/l/rc1')).toEqual({ present: true, label: 'Receipt' });
    mockBuilders = { short_codes: chainBuilder({ firstRow: { code: 'rc2', kind: 'other', target_url: `https://portal.wavespestcontrol.com/receipt/${'r'.repeat(64)}` } }) };
    expect(await immediateOnlyLinkSendCheck('Your receipt: wavespest.co/l/rc2')).toEqual({ present: true, label: 'Receipt' });
    // The receipt SMS itself shortens /pay/<invoice token> (receiptSmsFacts)
    // — a receipt-kind code with that target is the receipt. An invoice
    // code whose target is still unpaid remains a payment link.
    mockBuilders = { short_codes: chainBuilder({ firstRow: { code: 'rc3', kind: 'receipt', target_url: `https://portal.wavespestcontrol.com/pay/${'r'.repeat(64)}` } }) };
    expect(await immediateOnlyLinkSendCheck('Your receipt: wavespest.co/l/rc3')).toEqual({ present: true, label: 'Receipt' });
    mockBuilders = {
      short_codes: chainBuilder({ firstRow: { code: 'pay1', kind: 'invoice', target_url: `https://portal.wavespestcontrol.com/pay/${'r'.repeat(64)}` } }),
      invoices: chainBuilder({ firstRow: { status: 'sent' } }),
    };
    expect(await immediateOnlyLinkSendCheck('Pay here: wavespest.co/l/pay1')).toEqual({ present: false });
    // An explicit http:// owned link is still a protected link (fence reads presence).
    expect(await immediateOnlyLinkSendCheck(`http://portal.wavespestcontrol.com/report/project/${'f'.repeat(32)}`)).toEqual({ present: true, label: 'Project report' });
    expect(await immediateOnlyLinkSendCheck(`evil.example/report/project/${'f'.repeat(32)}`)).toEqual({ present: false });
  });

  test.each(['paid', 'processing', 'sent', 'refunded'])('raw and invoice-kind /pay links follow the %s payment-page redirect at the schedule/draft fence', async (status) => {
    const url = `https://portal.wavespestcontrol.com/pay/${'r'.repeat(64)}`;
    mockBuilders = {
      invoices: chainBuilder({ firstRow: { status } }),
      short_codes: chainBuilder({ firstRow: { code: 'pay1', kind: 'invoice', target_url: url } }),
    };
    const expected = ['paid', 'processing'].includes(status) ? { present: true, label: 'Receipt' } : { present: false };
    for (const body of [url, url.replace('https://', ''), url.replace('https://', 'http://'), 'wavespest.co/l/pay1']) {
      expect(await immediateOnlyLinkSendCheck(body)).toEqual(expected);
    }
  });

  test('an appointment page link (branded short form of kind appointment, or the long /appointment form) is immediate-only', async () => {
    mockBuilders = { short_codes: chainBuilder({ firstRow: { code: 'ab12cd', kind: 'appointment', target_url: 'https://portal.wavespestcontrol.com/appointment/abcDEF123_-xyz789QWERTY' } }) };
    expect(await immediateOnlyLinkSendCheck('Everything about your visit: wavespest.co/l/Ab12cD')).toEqual({ present: true, label: 'Appointment page' });
    // Codes are stored lower-case and the public resolver lowercases before
    // its lookup — a pasted mixed-case code is the same working link and must
    // be judged, not missed (GH Codex #3844 r5 P1).
    expect(mockBuilders.short_codes.where).toHaveBeenCalledWith({ code: 'ab12cd' });
    expect(await immediateOnlyLinkSendCheck('Everything about your visit: WAVESPEST.CO/L/AB12CD')).toEqual({ present: true, label: 'Appointment page' });
    expect(mockBuilders.short_codes.where).toHaveBeenLastCalledWith({ code: 'ab12cd' });
    // /l/:code is served on the portal origin too — a branded URL rewritten
    // onto the portal host is the same working link (GH Codex #3844 r6 P1).
    expect(await immediateOnlyLinkSendCheck('Everything about your visit: portal.wavespestcontrol.com/l/Ab12cD')).toEqual({ present: true, label: 'Appointment page' });
    expect(mockBuilders.short_codes.where).toHaveBeenLastCalledWith({ code: 'ab12cd' });
    mockBuilders = { short_codes: chainBuilder({ firstRow: { kind: 'estimate' } }) };
    expect(await immediateOnlyLinkSendCheck('See it: wavespest.co/l/Ab12cD')).toEqual({ present: false });
    expect(await immediateOnlyLinkSendCheck('portal.wavespestcontrol.com/appointment/abcDEF123_-xyz789QWERTY')).toEqual({ present: true, label: 'Appointment page' });
    expect(await immediateOnlyLinkSendCheck('evil.example/l/Ab12cD')).toEqual({ present: false });
  });

  // Pre-push Codex P1: consultation is always short-wrapped (the long
  // /inspection/:token form never rides an SMS raw), so its own target
  // never matches a long-form regex — presence is judged by
  // short_codes.kind, like appointment/service_report/receipt above.
  // Local audit P1 (#4709 r5): a pasted long-form /inspection/<token> URL is
  // fenced from scheduled/draft sends exactly like its short wrapper.
  test('a long-form /inspection/<token> consultation URL is immediate-only too', async () => {
    const { immediateOnlyLinkSendCheck } = require('../services/composer-customer-links');
    mockBuilders = { short_codes: chainBuilder({ rows: [] }) };
    expect(await immediateOnlyLinkSendCheck('Pick a time: https://wavespest.co/inspection/lead-1.1999999999.abcdef Reply STOP to opt out.'))
      .toEqual({ present: true, label: 'Consultation link' });
    expect(await immediateOnlyLinkSendCheck('See you Tuesday.')).toEqual({ present: false });
  });

  test('a consultation link (branded short form of kind consultation) is immediate-only — its 14-day token TTL fences a scheduled send past it', async () => {
    mockBuilders = { short_codes: chainBuilder({ firstRow: { code: 'cons1', kind: 'consultation', target_url: 'https://portal.wavespestcontrol.com/inspection/abc.123.def' } }) };
    expect(await immediateOnlyLinkSendCheck('Pick a time: wavespest.co/l/cons1')).toEqual({ present: true, label: 'Consultation link' });
  });

  test('a statement pay link and a visit-lane card request are immediate-only; a customer-kind /secure link is the Auto Pay seam\'s', async () => {
    expect(await immediateOnlyLinkSendCheck(`Pay here: portal.wavespestcontrol.com/pay/statement/${'f'.repeat(64)}`)).toEqual({ present: true, label: 'Statement pay' });
    mockBuilders = { appointment_card_requests: chainBuilder({ firstRow: { kind: 'visit' } }) };
    expect(await immediateOnlyLinkSendCheck('Secure it: portal.wavespestcontrol.com/secure/abcDEF123_-xyz789QWERTY')).toEqual({ present: true, label: 'Card request' });
    expect(mockBuilders.appointment_card_requests.where).toHaveBeenCalledWith({ token: 'abcDEF123_-xyz789QWERTY' });
    mockBuilders = { appointment_card_requests: chainBuilder({ firstRow: { kind: 'customer' } }) };
    expect(await immediateOnlyLinkSendCheck('Secure it: portal.wavespestcontrol.com/secure/abcDEF123_-xyz789QWERTY')).toEqual({ present: false });
    mockBuilders = { appointment_card_requests: chainBuilder({ firstRow: null }) };
    expect(await immediateOnlyLinkSendCheck('Secure it: portal.wavespestcontrol.com/secure/abcDEF123_-xyz789QWERTY')).toEqual({ present: false });
  });
  const PREP = 'a'.repeat(32);

  test('a canonical contract link is present; a look-alike host or a nested URL is not', async () => {
    // Foreign URLs are also scanned for consultation short codes (r15).
    mockBuilders = { short_codes: chainBuilder({ rows: [] }) };
    expect(await expiringLinkSendCheck('Sign here: portal.wavespestcontrol.com/contract/abcDEF123_-xyz789QWERTY')).toEqual({ present: true, label: 'Contract signing' });
    expect(await expiringLinkSendCheck('https://portal.wavespestcontrol.com/contract/abcDEF123_-xyz789QWERTY.')).toEqual({ present: true, label: 'Contract signing' });
    expect(await expiringLinkSendCheck('portal.wavespestcontrol.com.evil.example/contract/abcDEF123_-xyz789QWERTY')).toEqual({ present: false });
    expect(await expiringLinkSendCheck('https://evil.example/?next=portal.wavespestcontrol.com/contract/abcDEF123_-xyz789QWERTY')).toEqual({ present: false });
    expect(await expiringLinkSendCheck('Nothing to see')).toEqual({ present: false });
  });

  test('every canonical prep link is immediate-only, expiry or not — only /sms binds the page to the recipient (pre-push Codex P0)', async () => {
    mockBuilders = { short_codes: chainBuilder({ firstRow: null }) };
    expect(await expiringLinkSendCheck(`Checklist: portal.wavespestcontrol.com/prep/${PREP}`)).toEqual({ present: true, label: 'Prep guide' });
    expect(mockDb).not.toHaveBeenCalledWith('scheduled_services');
    expect(await expiringLinkSendCheck(`portal.wavespestcontrol.com.evil.example/prep/${PREP}`)).toEqual({ present: false });
  });

  test('a trailing slash is the same working page — every fenced kind is still judged (GH Codex #3844 r7 P1)', async () => {
    mockBuilders = { short_codes: chainBuilder({ firstRow: { code: 'ab12cd', kind: 'appointment', target_url: 'https://portal.wavespestcontrol.com/appointment/abcDEF123_-xyz789QWERTY' } }) };
    expect(await immediateOnlyLinkSendCheck(`portal.wavespestcontrol.com/prep/${PREP}/`)).toEqual({ present: true, label: 'Prep guide' });
    expect(await immediateOnlyLinkSendCheck(`portal.wavespestcontrol.com/pay/statement/${'f'.repeat(64)}/`)).toEqual({ present: true, label: 'Statement pay' });
    expect(await immediateOnlyLinkSendCheck('portal.wavespestcontrol.com/appointment/abcDEF123_-xyz789QWERTY/')).toEqual({ present: true, label: 'Appointment page' });
    expect(await immediateOnlyLinkSendCheck('wavespest.co/l/Ab12cD/')).toEqual({ present: true, label: 'Appointment page' });
    expect(mockBuilders.short_codes.where).toHaveBeenLastCalledWith({ code: 'ab12cd' });
    mockBuilders = { short_codes: chainBuilder({ firstRow: null }) };
    expect(await immediateOnlyLinkSendCheck(`portal.wavespestcontrol.com/report/${'b'.repeat(32)}//`)).toEqual({ present: true, label: 'Service report' });
  });

  test('percent-encoded bearer paths are decoded ONCE for the whole body before judging — every fenced kind, long and short (pre-push Codex audit)', async () => {
    mockBuilders = { short_codes: chainBuilder({ firstRow: { code: 'ab12cd', kind: 'appointment', target_url: 'https://portal.wavespestcontrol.com/appointment/abcDEF123_-xyz789QWERTY' } }) };
    expect(await immediateOnlyLinkSendCheck(`portal.wavespestcontrol.com/prep/%61${PREP.slice(1)}`)).toEqual({ present: true, label: 'Prep guide' });
    expect(await immediateOnlyLinkSendCheck(`portal.wavespestcontrol.com/%70rep/${PREP}`)).toEqual({ present: true, label: 'Prep guide' });
    expect(await immediateOnlyLinkSendCheck(`portal.wavespestcontrol.com%2Fpay%2Fstatement%2F${'f'.repeat(64)}`)).toEqual({ present: true, label: 'Statement pay' });
    expect(await immediateOnlyLinkSendCheck('portal.wavespestcontrol.com/appointment/%61bcDEF123_-xyz789QWERTY')).toEqual({ present: true, label: 'Appointment page' });
    expect(await immediateOnlyLinkSendCheck('wavespest.co/l/%41b12cD')).toEqual({ present: true, label: 'Appointment page' });
    expect(mockBuilders.short_codes.where).toHaveBeenLastCalledWith({ code: 'ab12cd' });
    mockBuilders = { short_codes: chainBuilder({ firstRow: null }) };
    expect(await immediateOnlyLinkSendCheck(`portal.wavespestcontrol.com/report/%62${'b'.repeat(31)}`)).toEqual({ present: true, label: 'Service report' });
  });

  test('an explicit http:// owned bearer is a protected link the fence parks — the public mounts are protocol-agnostic (GH Codex #3844 r11 P1)', async () => {
    mockBuilders = { short_codes: chainBuilder({ firstRow: { code: 'ab12cd', kind: 'appointment', target_url: 'https://portal.wavespestcontrol.com/appointment/abcDEF123_-xyz789QWERTY' } }) };
    expect(await immediateOnlyLinkSendCheck(`http://portal.wavespestcontrol.com/prep/${PREP}`)).toEqual({ present: true, label: 'Prep guide' });
    // A visit-lane card request too (GH Codex #3851 r2 P1) — /sms refuses it for its scheme.
    mockBuilders.appointment_card_requests = chainBuilder({ firstRow: { kind: 'visit' } });
    expect(await immediateOnlyLinkSendCheck('http://portal.wavespestcontrol.com/secure/abcDEF123_-xyz789QWERTY')).toEqual({ present: true, label: 'Card request' });
    // A contract signing link too (GH Codex #3851 r1 P1) — /sms then refuses it for its scheme.
    expect(await immediateOnlyLinkSendCheck('http://portal.wavespestcontrol.com/contract/abcDEF123_-xyz789QWERTY')).toEqual({ present: true, label: 'Contract signing' });
    expect(await immediateOnlyLinkSendCheck(`http://portal.wavespestcontrol.com/pay/statement/${'f'.repeat(64)}`)).toEqual({ present: true, label: 'Statement pay' });
    expect(await immediateOnlyLinkSendCheck('http://portal.wavespestcontrol.com/appointment/abcDEF123_-xyz789QWERTY')).toEqual({ present: true, label: 'Appointment page' });
    expect(await immediateOnlyLinkSendCheck('http://wavespest.co/l/Ab12cD')).toEqual({ present: true, label: 'Appointment page' });
    mockBuilders = { short_codes: chainBuilder({ firstRow: null }) };
    expect(await immediateOnlyLinkSendCheck(`http://portal.wavespestcontrol.com/report/${'b'.repeat(32)}`)).toEqual({ present: true, label: 'Service report' });
    // Only http(s) is a served page; another host under http is still not ours.
    expect(await immediateOnlyLinkSendCheck(`ftp://portal.wavespestcontrol.com/prep/${PREP}`)).toEqual({ present: false });
    expect(await immediateOnlyLinkSendCheck(`http://evil.example/prep/${PREP}`)).toEqual({ present: false });
  });

  test('the fence judges a short code by its target, and parks a protected kind claim the target does not confirm (pre-push Codex P0)', async () => {
    mockBuilders = { short_codes: chainBuilder({ firstRow: { code: 'ab12cd', kind: 'other', target_url: 'https://portal.wavespestcontrol.com/appointment/abcDEF123_-xyz789QWERTY' } }) };
    expect(await immediateOnlyLinkSendCheck('See it: wavespest.co/l/Ab12cD')).toEqual({ present: true, label: 'Appointment page' });
    mockBuilders = { short_codes: chainBuilder({ firstRow: { code: 'ab12cd', kind: 'service_report', target_url: 'https://portal.wavespestcontrol.com/estimate/xyz' } }) };
    expect(await immediateOnlyLinkSendCheck('See it: wavespest.co/l/Ab12cD')).toEqual({ present: true, label: 'Service report' });
    mockBuilders = { short_codes: chainBuilder({ firstRow: { code: 'ab12cd', kind: 'other', target_url: 'https://evil.example/appointment/abcDEF123_-xyz789QWERTY' } }) };
    expect(await immediateOnlyLinkSendCheck('See it: wavespest.co/l/Ab12cD')).toEqual({ present: false });
  });

  test('long-form bearers on the branded short host are the same served pages — fenced like the portal origin (GH Codex #3844 r8 P1)', async () => {
    mockBuilders = { short_codes: chainBuilder({ firstRow: null }) };
    expect(await immediateOnlyLinkSendCheck(`wavespest.co/prep/${PREP}`)).toEqual({ present: true, label: 'Prep guide' });
    expect(await immediateOnlyLinkSendCheck(`wavespest.co/pay/statement/${'f'.repeat(64)}`)).toEqual({ present: true, label: 'Statement pay' });
    expect(await immediateOnlyLinkSendCheck('wavespest.co/appointment/abcDEF123_-xyz789QWERTY')).toEqual({ present: true, label: 'Appointment page' });
    expect(await immediateOnlyLinkSendCheck(`wavespest.co/report/${'b'.repeat(32)}`)).toEqual({ present: true, label: 'Service report' });
    expect(await immediateOnlyLinkSendCheck(`wavespest.co.evil.example/prep/${PREP}`)).toEqual({ present: false });
  });

  test('the DNS-equivalent trailing-dot host is the same served page — fenced (GH Codex #3844 r10 P1)', async () => {
    mockBuilders = { short_codes: chainBuilder({ firstRow: null }) };
    expect(await immediateOnlyLinkSendCheck(`https://portal.wavespestcontrol.com./prep/${PREP}`)).toEqual({ present: true, label: 'Prep guide' });
    expect(await immediateOnlyLinkSendCheck(`portal.wavespestcontrol.com./pay/statement/${'f'.repeat(64)}`)).toEqual({ present: true, label: 'Statement pay' });
  });
});

describe('bearerLinkSendCheck (immediate-send seam for contract + visit card links)', () => {
  const { bearerLinkSendCheck } = require('../services/composer-customer-links');
  const { hashContractToken } = jest.requireActual('../services/contracts');
  const TOKEN = 'abcDEF123_-xyz789QWERTY';
  const CONTRACT_BODY = `Please sign: portal.wavespestcontrol.com/contract/${TOKEN}`;
  const live = { id: 'k1', customer_id: 'c1', status: 'sent', share_token_expires_at: new Date(Date.now() + 86400e3) };

  function wire({ contract = live, owner = { id: 'c1', phone: '+1 (941) 555-0100' }, card = null, funnel } = {}) {
    const contracts = chainBuilder({ firstRow: contract });
    mockBuilders = {
      customer_contracts: contracts,
      customers: chainBuilder({ firstRow: owner }),
      appointment_card_requests: chainBuilder({ firstRow: card }),
      short_codes: chainBuilder({ firstRow: null }),
    };
    // The canonical funnel, re-run at the send: by default it still answers this token.
    requestCardForAppointment.mockReset().mockResolvedValue(
      funnel || { requested: false, action: 'link_created', reason: 'request_exists', secureUrl: `https://portal.wavespestcontrol.com/secure/${TOKEN}` },
    );
    return contracts;
  }

  test('nothing applies → ok', async () => {
    wire();
    expect(await bearerLinkSendCheck('Hi there, see you Tuesday.', '9415550100', { trustedCustomerId: 'c1' })).toEqual({ ok: true });
  });

  test('a live contract link owned by the recipient passes and rides back as delivered; the lookup is by token HASH', async () => {
    const contracts = wire();
    expect(await bearerLinkSendCheck(CONTRACT_BODY, '9415550100', { trustedCustomerId: 'c1' })).toEqual({ ok: true, contracts: [{ id: 'k1', tokenHash: hashContractToken(TOKEN), delivered: true }] });
    expect(contracts.where).toHaveBeenCalledWith({ share_token_hash: hashContractToken(TOKEN) });
  });

  test('a marketing customer guide refuses however it got into the body — pasted from the Contracts page (delivered) or the composer\'s own insert (GH Codex #3844 r4 P1)', async () => {
    wire({ contract: { ...live, contract_type: 'document_template', document_template_id: 'dt-bulk', document_render_summary: { bulkSend: true } } });
    // A bulk send is a marketing guide whatever its template says.
    mockBuilders.document_templates = chainBuilder({ firstRow: { category: 'service', document_type: 'customer_guide', requires_signature: true } });
    expect((await bearerLinkSendCheck(CONTRACT_BODY, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/customer guide.*Document Templates/);
    const { mintComposerContractToken } = require('../utils/composer-contract-token');
    const minted = mintComposerContractToken('k9');
    wire();
    mockBuilders.customer_contracts.first = jest.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'k9', customer_id: 'c1', status: 'draft', contract_type: 'document_template', document_template_id: 'dt-mkt', requires_signature_snapshot: false });
    mockBuilders.document_templates = chainBuilder({ firstRow: { category: 'marketing', document_type: 'customer_guide', requires_signature: false } });
    expect((await bearerLinkSendCheck(`Please review: portal.wavespestcontrol.com/contract/${minted}`, '9415550100', { trustedCustomerId: 'c1', contractId: 'k9' })).error).toMatch(/customer guide.*Document Templates/);
    expect(mockBuilders.document_templates.where).toHaveBeenCalledWith({ id: 'dt-mkt' });
  });

  describe('the composer\'s own unwritten insert (no stored hash — GH Codex #3844 r3 P1 + pre-push P0)', () => {
    const { mintComposerContractToken } = require('../utils/composer-contract-token');
    const MINTED = mintComposerContractToken('k9');
    const MINTED_BODY = `Please sign: portal.wavespestcontrol.com/contract/${MINTED}`;
    function wireUnwritten(contract = { id: 'k9', customer_id: 'c1', status: 'draft' }) {
      const contracts = wire().customer_contracts || mockBuilders.customer_contracts;
      // First lookup = by hash (nothing stored); second = by the composer's contractId.
      contracts.first = jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(contract);
      return contracts;
    }

    test('the composer names the contract, the token is a minted one, the owner matches → rides back for activation', async () => {
      const contracts = wireUnwritten();
      expect(await bearerLinkSendCheck(MINTED_BODY, '9415550100', { trustedCustomerId: 'c1', contractId: 'k9' })).toEqual({ ok: true, contracts: [{ id: 'k9', tokenHash: hashContractToken(MINTED), delivered: false }] });
      expect(contracts.where).toHaveBeenCalledWith({ id: 'k9' });
      expect(contracts.first).toHaveBeenCalledWith('id', 'customer_id', 'status', 'contract_type', 'document_template_id', 'document_render_summary', 'requires_signature_snapshot', 'payment_method_id', 'recipient_type');
    });

    test('a third-party contract is refused in SMS composer links even when the owner matches', async () => {
      wireUnwritten({ id: 'k9', customer_id: 'c1', status: 'draft', contract_type: 'document_template', recipient_type: 'third_party' });
      expect((await bearerLinkSendCheck(MINTED_BODY, '9415550100', { trustedCustomerId: 'c1', contractId: 'k9' })).error).toMatch(/third-party/i);
    });

    test('an expired document request re-opens (the writer\'s own rule); an expired contract of any other type does not (pre-push Codex P1)', async () => {
      wireUnwritten({ id: 'k9', customer_id: 'c1', status: 'expired', contract_type: 'document_template' });
      expect((await bearerLinkSendCheck(MINTED_BODY, '9415550100', { trustedCustomerId: 'c1', contractId: 'k9' })).ok).toBe(true);
      wireUnwritten({ id: 'k9', customer_id: 'c1', status: 'expired', contract_type: 'autopay_authorization' });
      expect((await bearerLinkSendCheck(MINTED_BODY, '9415550100', { trustedCustomerId: 'c1', contractId: 'k9' })).error).toMatch(/expired or no longer live/);
    });

    test('no contractId (a pasted or reloaded link) refuses — nothing to activate', async () => {
      wireUnwritten();
      expect((await bearerLinkSendCheck(MINTED_BODY, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/expired or no longer live/);
    });

    test('a token that is not the server\'s mint for THIS contract refuses — the caller cannot choose the bearer (pre-push Codex P0)', async () => {
      wireUnwritten();
      expect((await bearerLinkSendCheck(CONTRACT_BODY, '9415550100', { trustedCustomerId: 'c1', contractId: 'k9' })).error).toMatch(/expired or no longer live/);
      wireUnwritten();
      const other = mintComposerContractToken('k8');
      expect((await bearerLinkSendCheck(`Please sign: portal.wavespestcontrol.com/contract/${other}`, '9415550100', { trustedCustomerId: 'c1', contractId: 'k9' })).error).toMatch(/expired or no longer live/);
      wireUnwritten();
      const stale = mintComposerContractToken('k9', Math.floor(Date.now() / 1000) - 13 * 3600);
      expect((await bearerLinkSendCheck(`Please sign: portal.wavespestcontrol.com/contract/${stale}`, '9415550100', { trustedCustomerId: 'c1', contractId: 'k9' })).error).toMatch(/expired or no longer live/);
    });

    test.each([
      ['a terminal contract', { id: 'k9', customer_id: 'c1', status: 'signed' }, '9415550100', /expired or no longer live/],
      ['an unknown contract', null, '9415550100', /expired or no longer live/],
      ['a contract whose customer is not the trusted recipient', { id: 'k9', customer_id: 'c2', status: 'draft' }, '9415550100', /search dropdown/],
    ])('%s refuses', async (_label, contract, phone, msg) => {
      wireUnwritten(contract);
      expect((await bearerLinkSendCheck(MINTED_BODY, phone, { trustedCustomerId: 'c1', contractId: 'k9' })).error).toMatch(msg);
    });
  });

  describe('prep guide links (the public page\'s predicates, re-run at the send — GH Codex #3844 r3 P2)', () => {
    const PREP = 'b'.repeat(32);
    const PREP_BODY = `Checklist: portal.wavespestcontrol.com/prep/${PREP}`;
    const { resolvePrepSource } = require('../routes/prep-public');
    beforeEach(() => {
      wire();
      resolvePrepSource.mockReset().mockResolvedValue({ templateKey: 'prep.flea', customerId: 'c1' });
      loadTemplateByKey.mockReset().mockResolvedValue({ template: { id: 't1' }, activeVersion: { id: 'tv1' } });
    });

    test('the composer line must name the guide the page renders: a mismatched label refuses, an operator-edited line is not checked (GH Codex #3856 r27 P0)', async () => {
      const mismatched = `Your prep checklist for the upcoming Rodent Service is here: portal.wavespestcontrol.com/prep/${PREP}`;
      expect((await bearerLinkSendCheck(mismatched, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/names Rodent Service but the page now shows the Flea Treatment guide/);
      const matching = `Your prep checklist for the upcoming Flea Treatment is here: https://portal.wavespestcontrol.com/prep/${PREP}`;
      expect((await bearerLinkSendCheck(matching, '9415550100', { trustedCustomerId: 'c1' })).ok).toBe(true);
      expect((await bearerLinkSendCheck(PREP_BODY, '9415550100', { trustedCustomerId: 'c1' })).ok).toBe(true);
    });

    test('the in-lock recheck returns the entries it resolved NOW — the post-send bookkeeping uses these, not the pre-lock ones (pre-push Codex P1 on e8b68e9cc)', async () => {
      const { recheckPrepLinks } = require('../services/composer-customer-links');
      expect(await recheckPrepLinks(PREP_BODY, '9415550100', { trustedCustomerId: 'c1' })).toEqual({ ok: true, preps: [{ customerId: 'c1', pestType: 'flea', serviceId: null, templateKey: 'prep.flea' }] });
    });

    test('a resolving token whose guide has an active version, owned by the recipient, passes — its customer + pest ride back for the dedupe marker', async () => {
      expect(await bearerLinkSendCheck(PREP_BODY, '9415550100', { trustedCustomerId: 'c1' })).toEqual({ ok: true, preps: [{ customerId: 'c1', pestType: 'flea', serviceId: null, templateKey: 'prep.flea' }] });
      expect(resolvePrepSource).toHaveBeenCalledWith(PREP);
      expect(loadTemplateByKey).toHaveBeenCalledWith('prep.flea');
    });

    test('a pasted prep link with no selected customer adopts the one live owner of the number (null is no trusted id — pre-push Codex P1 on r9); a selected customer who is not the owner refuses', async () => {
      mockBuilders.customers = chainBuilder({ firstRow: { id: 'c1', phone: '+1 (941) 555-0100' }, rows: [{ id: 'c1' }] });
      expect(await bearerLinkSendCheck(PREP_BODY, '9415550100', { trustedCustomerId: null })).toEqual({ ok: true, preps: [{ customerId: 'c1', pestType: 'flea', serviceId: null, templateKey: 'prep.flea' }], customerId: 'c1' });
      expect((await bearerLinkSendCheck(PREP_BODY, '9415550100', { trustedCustomerId: 'c2' })).error).toMatch(/Pick this customer/);
      expect(mockBuilders.customers.whereNull).toHaveBeenCalledWith('deleted_at');
    });

    test('a prep page whose owning customer was deleted refuses — a stale phone never authorizes the page (pre-push Codex P0)', async () => {
      mockBuilders.customers = chainBuilder({ firstRow: null, rows: [] });
      expect((await bearerLinkSendCheck(PREP_BODY, '9415550100', { trustedCustomerId: null })).error).toMatch(/different customer/);
    });

    test('a scheduled-service prep page re-reads its visit\'s state at the send — not upcoming (or gone) refuses, upcoming passes; a project prep has no visit to check (GH Codex #3844 r14 P2)', async () => {
      const TOMORROW = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
      resolvePrepSource.mockResolvedValue({ templateKey: 'prep.flea', customerId: 'c1', viewRow: { scheduled_service_id: 'v1' } });
      for (const visit of [
        { id: 'v1', customer_id: 'c1', status: 'cancelled' },
        { id: 'v1', customer_id: 'c1', status: 'en_route' },
        { id: 'v1', customer_id: 'c1', status: 'rescheduled' },
        null,
      ]) {
        mockBuilders.scheduled_services = chainBuilder({ firstRow: visit });
        expect((await bearerLinkSendCheck(PREP_BODY, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/visit is no longer upcoming/);
        expect(mockBuilders.scheduled_services.where).toHaveBeenCalledWith({ id: 'v1' });
      }
      mockBuilders.scheduled_services = chainBuilder({ firstRow: { id: 'v1', customer_id: 'c1', status: 'confirmed', scheduled_date: TOMORROW } });
      expect((await bearerLinkSendCheck(PREP_BODY, '9415550100', { trustedCustomerId: 'c1' })).ok).toBe(true);
      resolvePrepSource.mockResolvedValue({ templateKey: 'prep.project.termite', customerId: 'c1', viewRow: { project_id: 'p1' } });
      mockBuilders.scheduled_services = chainBuilder({ firstRow: null });
      expect((await bearerLinkSendCheck(PREP_BODY, '9415550100', { trustedCustomerId: 'c1' })).ok).toBe(true);
      expect(mockBuilders.scheduled_services.where).not.toHaveBeenCalled();
    });

    test('an expired (unresolvable) token refuses', async () => {
      resolvePrepSource.mockResolvedValue(null);
      expect((await bearerLinkSendCheck(PREP_BODY, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/prep guide link has expired/);
    });

    test('a guide deactivated since the insert refuses', async () => {
      loadTemplateByKey.mockResolvedValue({ template: { id: 't1' }, activeVersion: null });
      expect((await bearerLinkSendCheck(PREP_BODY, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/no active version/);
    });

    test('a prep page for another customer refuses (the page shows their name and address)', async () => {
      expect((await bearerLinkSendCheck(PREP_BODY, '5551234567', { trustedCustomerId: 'c1' })).error).toMatch(/different customer/);
    });

    test('a prep page with no customer owner refuses — nothing can bind it to a recipient (pre-push Codex P0)', async () => {
      resolvePrepSource.mockResolvedValue({ templateKey: 'prep.flea', customerId: null });
      expect((await bearerLinkSendCheck(PREP_BODY, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/no customer on file/);
    });

    test('a trailing slash is the same page — the token is still bound at the send (GH Codex #3844 r7 P1)', async () => {
      expect((await bearerLinkSendCheck(`${PREP_BODY}/`, '5551234567', { trustedCustomerId: 'c1' })).error).toMatch(/different customer/);
      expect(resolvePrepSource).toHaveBeenCalledWith(PREP);
    });

    test('the long form on the branded short host is the same served page — judged, not skipped (GH Codex #3844 r8 P1)', async () => {
      expect((await bearerLinkSendCheck(`Checklist: wavespest.co/prep/${PREP}`, '5551234567', { trustedCustomerId: 'c1' })).error).toMatch(/different customer/);
      expect(resolvePrepSource).toHaveBeenCalledWith(PREP);
    });

    test('a project prep page (guide outside PREP_CONFIG) passes with no marker identity — the tagger has no replay guard for it', async () => {
      resolvePrepSource.mockResolvedValue({ templateKey: 'prep.project.termite', customerId: 'c1' });
      expect(await bearerLinkSendCheck(PREP_BODY, '9415550100', { trustedCustomerId: 'c1' })).toEqual({ ok: true });
    });

    test('a non-canonical prep host refuses outright', async () => {
      expect((await bearerLinkSendCheck(`https://evil.example/?next=portal.wavespestcontrol.com/prep/${PREP}`, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/not on the Waves portal/);
    });
  });

  test.each([
    ['rotated/unknown token', null],
    ['signed contract', { ...live, status: 'signed' }],
    ['expired window', { ...live, share_token_expires_at: new Date(Date.now() - 1000) }],
  ])('%s → refuses as no longer live', async (_label, contract) => {
    wire({ contract });
    const r = await bearerLinkSendCheck(CONTRACT_BODY, '9415550100', { trustedCustomerId: 'c1' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/expired or no longer live/);
  });

  test('a contract link sent to a phone that is not the contract customer\'s refuses', async () => {
    wire({ owner: { id: 'c1', phone: '+19415550100' } });
    const r = await bearerLinkSendCheck(CONTRACT_BODY, '5551234567', { trustedCustomerId: 'c1' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/different customer/);
  });

  test('a send without a trusted customer rides the seam-wide owner rule (GH Codex #3844 r9 P1): a unique live owner rides back as customerId, an ambiguous number refuses', async () => {
    const owner = { id: 'c1', phone: '+1 (941) 555-0100' };
    wire();
    mockBuilders.customers = chainBuilder({ firstRow: owner, rows: [{ id: 'c1' }] });
    expect(await bearerLinkSendCheck(CONTRACT_BODY, '9415550100', { trustedCustomerId: null }))
      .toEqual({ ok: true, contracts: [{ id: 'k1', tokenHash: hashContractToken(TOKEN), delivered: true }], customerId: 'c1' });
    wire();
    mockBuilders.customers = chainBuilder({ firstRow: owner, rows: [{ id: 'c1' }, { id: 'c2' }] });
    const r = await bearerLinkSendCheck(CONTRACT_BODY, '9415550100', { trustedCustomerId: null });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/search dropdown/);
  });

  test('a non-canonical contract host refuses outright', async () => {
    wire();
    const r = await bearerLinkSendCheck(`https://evil.example/?next=portal.wavespestcontrol.com/contract/${TOKEN}`, '9415550100', { trustedCustomerId: 'c1' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/not on the Waves portal/);
  });

  test('a statement link: payable + active payer AP phone passes; anything else refuses', async () => {
    const STMT = 'f'.repeat(64);
    const body = `Pay here: portal.wavespestcontrol.com/pay/statement/${STMT}`;
    const wireStmt = ({ stmt, payer, owners = [] }) => {
      mockDb.mockClear();
      isEnabled.mockImplementation((g) => g === 'payerStatements');
      mockBuilders = {
        payer_statements: chainBuilder({ firstRow: stmt }),
        payers: chainBuilder({ firstRow: payer }),
        customers: chainBuilder({ rows: owners }),
      };
    };
    wireStmt({ stmt: { id: 31, payer_id: 7, status: 'sent' }, payer: { id: 7, ap_phone: '(941) 555-0100' } });
    // The verified statement rides back so a real send can stamp finalized → sent.
    expect(await bearerLinkSendCheck(body, '9415550100', { trustedCustomerId: null })).toEqual({ ok: true, statements: [31] });
    expect(mockBuilders.payer_statements.where).toHaveBeenCalledWith({ token: STMT });
    expect(mockBuilders.payers.where).toHaveBeenCalledWith({ id: 7, active: true });
    // The kill switch is honored at send time — a stale tab cannot deliver a
    // link the pay page now 404s (Codex r1 P1); no row is read once it is off.
    wireStmt({ stmt: { id: 31, payer_id: 7, status: 'sent' }, payer: { id: 7, ap_phone: '(941) 555-0100' } });
    isEnabled.mockReturnValue(false);
    expect((await bearerLinkSendCheck(body, '9415550100', {})).error).toMatch(/GATE_PAYER_STATEMENTS/);
    expect(mockDb).not.toHaveBeenCalledWith('payer_statements');
    wireStmt({ stmt: { id: 31, payer_id: 7, status: 'sent' }, payer: { id: 7, ap_phone: '(941) 555-0100' } });
    expect((await bearerLinkSendCheck(body, '5551234567', {})).error).toMatch(/payer's AP phone/);
    wireStmt({ stmt: { id: 31, payer_id: 7, status: 'paid' }, payer: { id: 7, ap_phone: '(941) 555-0100' } });
    expect((await bearerLinkSendCheck(body, '9415550100', {})).error).toMatch(/no longer payable/);
    wireStmt({ stmt: null, payer: null });
    expect((await bearerLinkSendCheck(body, '9415550100', {})).error).toMatch(/no longer payable/);
    wireStmt({ stmt: { id: 31, payer_id: 7, status: 'sent' }, payer: null });
    expect((await bearerLinkSendCheck(body, '9415550100', {})).error).toMatch(/payer's AP phone/);
  });

  test('a bearer to a non-US destination refuses — the last-ten binding cannot tell +44…5550100 from the customer\'s US number (GH Codex #3844 r10 P1); plain text is unaffected', async () => {
    const STMT = 'f'.repeat(64);
    isEnabled.mockImplementation((g) => g === 'payerStatements');
    mockBuilders = {
      payer_statements: chainBuilder({ firstRow: { id: 31, payer_id: 7, status: 'sent' } }),
      payers: chainBuilder({ firstRow: { id: 7, ap_phone: '(941) 555-0100' } }),
      customers: chainBuilder({ rows: [{ id: 'c1' }] }),
    };
    expect((await bearerLinkSendCheck(`Pay here: portal.wavespestcontrol.com/pay/statement/${STMT}`, '9415550100', { trustedCustomerId: null, usDestination: false })).error).toMatch(/US number/);
    expect(await bearerLinkSendCheck('No links here', '9415550100', { trustedCustomerId: null, usDestination: false })).toEqual({ ok: true });
  });

  test('a statement to a number on file for several live customers refuses unless the send trusts one of them — never the unverified-lead policy (GH Codex #3844 r7 P1)', async () => {
    const STMT = 'f'.repeat(64);
    const body = `Pay here: portal.wavespestcontrol.com/pay/statement/${STMT}`;
    const stmt = { id: 31, payer_id: 7, status: 'sent' };
    const payer = { id: 7, ap_phone: '(941) 555-0100' };
    const wireStmt = (owners) => {
      isEnabled.mockImplementation((g) => g === 'payerStatements');
      mockBuilders = {
        payer_statements: chainBuilder({ firstRow: stmt }),
        payers: chainBuilder({ firstRow: payer }),
        customers: chainBuilder({ rows: owners }),
      };
    };
    wireStmt([{ id: 'c1' }, { id: 'c2' }]);
    expect((await bearerLinkSendCheck(body, '9415550100', { trustedCustomerId: null })).error).toMatch(/more than one customer/);
    expect(mockBuilders.customers.whereNull).toHaveBeenCalledWith('deleted_at');
    wireStmt([{ id: 'c1' }, { id: 'c2' }]);
    expect(await bearerLinkSendCheck(body, '9415550100', { trustedCustomerId: 'c1' })).toEqual({ ok: true, statements: [31] });
    // One live row rides back for /sms to trust (r9 P1); none (the AP phone
    // is normally no customer's) stays a lead.
    wireStmt([{ id: 'c1' }]);
    expect(await bearerLinkSendCheck(body, '9415550100', { trustedCustomerId: null })).toEqual({ ok: true, statements: [31], customerId: 'c1' });
    wireStmt([]);
    expect(await bearerLinkSendCheck(body, '9415550100', { trustedCustomerId: null })).toEqual({ ok: true, statements: [31] });
  });

  test('a visit-lane /secure link: pending + owner passes, a completed row refuses, a customer-kind row is left to the Auto Pay seam', async () => {
    const secure = `Secure your visit: portal.wavespestcontrol.com/secure/${TOKEN}`;
    wire({ card: { id: 'r1', kind: 'visit', status: 'pending', customer_id: 'c1', scheduled_service_id: 'v1' } });
    // The live card rides back so /sms can consume the one-text claim after a real send.
    expect(await bearerLinkSendCheck(secure, '9415550100', { trustedCustomerId: 'c1' })).toEqual({ ok: true, cards: [{ token: TOKEN, scheduledServiceId: 'v1', planChoice: false }] });
    wire({ card: { id: 'r1', kind: 'visit', status: 'completed', customer_id: 'c1' } });
    expect((await bearerLinkSendCheck(secure, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/no longer live/);
    wire({ card: { id: 'r1', kind: 'visit', status: 'pending', customer_id: 'c1', sent_at: new Date() } });
    expect((await bearerLinkSendCheck(secure, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/already texted/);
    wire({ card: { id: 'r1', kind: 'visit', status: 'pending', customer_id: 'c1' }, owner: { id: 'c1', phone: '+15550000000' } });
    expect((await bearerLinkSendCheck(secure, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/different customer/);
    wire({ card: { id: 'r1', kind: 'customer', status: 'pending', customer_id: 'c9' } });
    expect(await bearerLinkSendCheck(secure, '9415550100', { trustedCustomerId: 'c1' })).toEqual({ ok: true });
    expect(requestCardForAppointment).not.toHaveBeenCalled();
  });

  test('a non-US destination refuses a visit card link BEFORE the stateful funnel runs — it can auto-secure the visit (pre-push Codex P1)', async () => {
    wire({ card: { id: 'r1', kind: 'visit', status: 'pending', customer_id: 'c1', scheduled_service_id: 'v1' } });
    expect((await bearerLinkSendCheck(`Secure your visit: portal.wavespestcontrol.com/secure/${TOKEN}`, '9415550100', { trustedCustomerId: 'c1', usDestination: false })).error).toMatch(/only go to a US number/);
    expect(requestCardForAppointment).not.toHaveBeenCalled();
  });

  test('an http:// or look-alike /secure link refuses here in its own right — never skipped on the Auto Pay seam\'s order (GH Codex #3851 r2 P1)', async () => {
    wire({ card: { id: 'r1', kind: 'visit', status: 'pending', customer_id: 'c1', scheduled_service_id: 'v1' } });
    expect((await bearerLinkSendCheck(`Secure your visit: http://portal.wavespestcontrol.com/secure/${TOKEN}`, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/not on the Waves portal/);
    wire({ card: { id: 'r1', kind: 'visit', status: 'pending', customer_id: 'c1', scheduled_service_id: 'v1' } });
    expect((await bearerLinkSendCheck(`Secure your visit: https://evil.example/secure/${TOKEN}`, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/not on the Waves portal/);
    expect(requestCardForAppointment).not.toHaveBeenCalled();
  });

  test('the email twin\'s variant rides back with the claim: the funnel\'s probe over THIS request, and only while the variant template is active (GH Codex #3851 r2 P1)', async () => {
    const secure = `Secure your visit: portal.wavespestcontrol.com/secure/${TOKEN}`;
    const card = { id: 'r1', kind: 'visit', status: 'pending', customer_id: 'c1', scheduled_service_id: 'v1', selected_plan: 'annual_prepay', annual_prepay_term_id: 'term-1' };
    wire({ card });
    planInviteApplies.mockReset().mockResolvedValue(true);
    renderTemplate.mockReset().mockResolvedValue('Pick a plan or save a card: {secure_link}');
    expect((await bearerLinkSendCheck(secure, '9415550100', { trustedCustomerId: 'c1' })).cards).toEqual([{ token: TOKEN, scheduledServiceId: 'v1', planChoice: true }]);
    expect(planInviteApplies).toHaveBeenCalledWith('v1', card);
    expect(renderTemplate).toHaveBeenCalledWith(expect.objectContaining({ secure_link: `https://portal.wavespestcontrol.com/secure/${TOKEN}` }), 'secure_appointment_card_plans');
    wire({ card });
    renderTemplate.mockReset().mockResolvedValue(null); // variant inactive → base copy, base email
    expect((await bearerLinkSendCheck(secure, '9415550100', { trustedCustomerId: 'c1' })).cards).toEqual([{ token: TOKEN, scheduledServiceId: 'v1', planChoice: false }]);
    planInviteApplies.mockReset().mockResolvedValue(false);
  });

  test('a contract the public signing page cannot complete refuses: an Auto Pay authorization whose payment method is gone (409 there), a contract on an inactive customer (410 there) — GH Codex #3851 r2 P2', async () => {
    wire({ contract: { ...live, contract_type: 'autopay_authorization', payment_method_id: 'pm-1' } });
    mockBuilders.payment_methods = chainBuilder({ firstRow: null });
    expect((await bearerLinkSendCheck(CONTRACT_BODY, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/payment method.*no longer available/);
    expect(mockBuilders.payment_methods.where).toHaveBeenCalledWith({ id: 'pm-1', customer_id: 'c1' });
    expect(mockBuilders.payment_methods.whereNotNull).toHaveBeenCalledWith('stripe_payment_method_id');
    wire({ contract: { ...live, contract_type: 'autopay_authorization', payment_method_id: null } });
    expect((await bearerLinkSendCheck(CONTRACT_BODY, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/payment method.*no longer available/);
    wire({ contract: { ...live, contract_type: 'autopay_authorization', payment_method_id: 'pm-1' } });
    mockBuilders.payment_methods = chainBuilder({ firstRow: { id: 'pm-1' } });
    expect((await bearerLinkSendCheck(CONTRACT_BODY, '9415550100', { trustedCustomerId: 'c1' })).ok).toBe(true);
    wire({ owner: { id: 'c1', phone: '+1 (941) 555-0100', active: false } });
    expect((await bearerLinkSendCheck(CONTRACT_BODY, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/inactive customer/);
  });

  test('a visit-lane card link re-runs the canonical funnel at the send: a skip refuses with its reason, auto_secured refuses, a different token refuses', async () => {
    const secure = `Secure your visit: portal.wavespestcontrol.com/secure/${TOKEN}`;
    const card = { id: 'r1', kind: 'visit', status: 'pending', customer_id: 'c1', scheduled_service_id: 'v1' };
    wire({ card });
    await bearerLinkSendCheck(secure, '9415550100', { trustedCustomerId: 'c1' });
    expect(requestCardForAppointment).toHaveBeenCalledWith({ scheduledServiceId: 'v1', trigger: 'admin', delivery: 'inline' });
    wire({ card, funnel: { requested: false, action: 'skipped', reason: 'zero_price_visit' } });
    expect((await bearerLinkSendCheck(secure, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/\$0 — nothing to secure.*remove the card request link/);
    wire({ card, funnel: { requested: false, action: 'skipped', reason: 'card_hold_lane' } });
    expect((await bearerLinkSendCheck(secure, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/holds a card through its estimate/);
    wire({ card, funnel: { requested: false, action: 'auto_secured', reason: 'saved_method_satisfied' } });
    expect((await bearerLinkSendCheck(secure, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/consented card already secures/);
    wire({ card, funnel: { requested: true, action: 'link_created', reason: 'created', secureUrl: 'https://portal.wavespestcontrol.com/secure/someOtherToken0000' } });
    expect((await bearerLinkSendCheck(secure, '9415550100', { trustedCustomerId: 'c1' })).ok).toBe(false);
  });

  test('an appointment page link refuses at the send once GATE_APPOINTMENT_PAGE is off', async () => {
    const TOMORROW = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const prev = process.env.GATE_APPOINTMENT_PAGE;
    try {
      wire();
      mockBuilders.short_codes = chainBuilder({ firstRow: { code: 'ab12cd', kind: 'appointment', target_url: 'https://portal.wavespestcontrol.com/appointment/abcDEF123_-xyz789QWERTY' } });
      mockBuilders.scheduled_services = chainBuilder({ firstRow: { id: 'v1', customer_id: 'c1', status: 'confirmed', scheduled_date: TOMORROW } });
      mockBuilders.customers = chainBuilder({ firstRow: { id: 'c1', account_id: 'acct' }, rows: [{ id: 'c1', account_id: 'acct' }] });
      process.env.GATE_APPOINTMENT_PAGE = 'true';
      expect(await bearerLinkSendCheck('Your visit: wavespest.co/l/Ab12cD', '9415550100', { trustedCustomerId: 'c1' })).toEqual({ ok: true });
      delete process.env.GATE_APPOINTMENT_PAGE;
      expect((await bearerLinkSendCheck('Your visit: wavespest.co/l/Ab12cD', '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/GATE_APPOINTMENT_PAGE/);
    } finally {
      if (prev === undefined) delete process.env.GATE_APPOINTMENT_PAGE; else process.env.GATE_APPOINTMENT_PAGE = prev;
    }
  });

  describe('appointment + service report links are bound to the recipient\'s ACCOUNT at the send (pre-push Codex P0)', () => {
    const gate = process.env.GATE_APPOINTMENT_PAGE;
    const RESCHEDULE = 'e'.repeat(64);
    const REPORT = 'b'.repeat(32);
    const TOMORROW = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const acct = (id, account_id = 'acct') => ({ id, account_id });
    function wireAccount({ recipientRows = [acct('c1')], linkCustomer = acct('c1'), visit = { id: 'v1', customer_id: 'c1' }, report = { id: 'r1', customer_id: 'c1', structured_notes: null }, shortRow = null } = {}) {
      wire();
      mockBuilders.customers = chainBuilder({ firstRow: linkCustomer, rows: recipientRows });
      // A live upcoming visit unless the case says otherwise.
      mockBuilders.scheduled_services = chainBuilder({ firstRow: visit && { status: 'confirmed', scheduled_date: TOMORROW, ...visit } });
      mockBuilders.service_records = chainBuilder({ firstRow: report });
      mockBuilders.short_codes = chainBuilder({ firstRow: shortRow });
    }
    beforeEach(() => { process.env.GATE_APPOINTMENT_PAGE = 'true'; });
    afterEach(() => { if (gate === undefined) delete process.env.GATE_APPOINTMENT_PAGE; else process.env.GATE_APPOINTMENT_PAGE = gate; });

    test('the long appointment form resolves by reschedule_token; a household sibling on the same account passes', async () => {
      wireAccount({ recipientRows: [acct('c1')], linkCustomer: acct('c2'), visit: { id: 'v1', customer_id: 'c2' } });
      // The one live row on the number rides back for /sms to trust (r9 P1).
      expect(await bearerLinkSendCheck(`Details: portal.wavespestcontrol.com/appointment/${RESCHEDULE}`, '9415550100', { trustedCustomerId: null })).toEqual({ ok: true, customerId: 'c1' });
      expect(mockBuilders.scheduled_services.where).toHaveBeenCalledWith({ reschedule_token: RESCHEDULE });
      expect(mockBuilders.customers.where).toHaveBeenCalledWith({ id: 'c2' });
    });

    test('the branded short form resolves through short_codes.target_url → reschedule_token, the code lower-cased as the public resolver does (GH Codex #3844 r5 P1)', async () => {
      wireAccount({ shortRow: { code: 'ab12cd', kind: 'appointment', target_url: `https://portal.wavespestcontrol.com/appointment/${RESCHEDULE}` } });
      expect(await bearerLinkSendCheck('Your visit: wavespest.co/l/Ab12cD', '9415550100', { trustedCustomerId: 'c1' })).toEqual({ ok: true });
      expect(mockBuilders.short_codes.where).toHaveBeenCalledWith({ code: 'ab12cd' });
      expect(mockBuilders.scheduled_services.where).toHaveBeenCalledWith({ reschedule_token: RESCHEDULE });
    });

    test('a short code is judged by the page it opens, not its kind column (pre-push Codex P0)', async () => {
      // kind says nothing protected, target is an appointment page → bound like the long form.
      wireAccount({ recipientRows: [acct('c1')], linkCustomer: acct('c9', 'other-acct'), visit: { id: 'v1', customer_id: 'c9' },
        shortRow: { code: 'ab12cd', kind: 'other', target_url: `https://portal.wavespestcontrol.com/appointment/${RESCHEDULE}` } });
      expect((await bearerLinkSendCheck('Your visit: wavespest.co/l/Ab12cD', '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/appointment link/);
      expect(mockBuilders.scheduled_services.where).toHaveBeenCalledWith({ reschedule_token: RESCHEDULE });
      // kind claims appointment, target is not one → unverifiable, refused.
      wireAccount({ shortRow: { code: 'ab12cd', kind: 'appointment', target_url: 'https://portal.wavespestcontrol.com/estimate/xyz' } });
      expect((await bearerLinkSendCheck('Your visit: wavespest.co/l/Ab12cD', '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/does not open an appointment page/);
      expect(mockBuilders.scheduled_services.where).not.toHaveBeenCalled();
      wireAccount({ shortRow: { code: 'rep1', kind: 'service_report', target_url: 'https://evil.example/report/' + REPORT } });
      expect((await bearerLinkSendCheck('Report: wavespest.co/l/rep1', '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/does not open a report/);
      // Neither kind nor target protected → not this seam's business.
      wireAccount({ shortRow: { code: 'est1', kind: 'estimate', target_url: 'https://portal.wavespestcontrol.com/estimate/xyz' } });
      expect(await bearerLinkSendCheck('See it: wavespest.co/l/est1', '9415550100', { trustedCustomerId: 'c1' })).toEqual({ ok: true });
    });

    test('percent-encoded long and short bearers reach the seam decoded — judged, never dropped (pre-push Codex audit)', async () => {
      wireAccount({ shortRow: { code: 'ab12cd', kind: 'appointment', target_url: `https://portal.wavespestcontrol.com/appointment/${RESCHEDULE}` } });
      expect(await bearerLinkSendCheck('Your visit: wavespest.co/l/%41b12cD', '9415550100', { trustedCustomerId: 'c1' })).toEqual({ ok: true });
      expect(mockBuilders.short_codes.where).toHaveBeenCalledWith({ code: 'ab12cd' });
      expect(mockBuilders.scheduled_services.where).toHaveBeenCalledWith({ reschedule_token: RESCHEDULE });
      wireAccount({ recipientRows: [acct('c1')], linkCustomer: acct('c9', 'other'), visit: { id: 'v1', customer_id: 'c9' } });
      expect((await bearerLinkSendCheck(`portal.wavespestcontrol.com/appointment/%65${RESCHEDULE.slice(1)}`, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/appointment link/);
    });

    test('an http:// short link is judged at the send and refused for its scheme — never dropped unseen (GH Codex #3844 r12 P1)', async () => {
      wireAccount({ shortRow: { code: 'ab12cd', kind: 'appointment', target_url: `https://portal.wavespestcontrol.com/appointment/${RESCHEDULE}` } });
      expect((await bearerLinkSendCheck('Your visit: http://wavespest.co/l/Ab12cD', '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/uses http:\/\//);
      expect(mockBuilders.short_codes.where).toHaveBeenCalledWith({ code: 'ab12cd' });
      expect(mockBuilders.scheduled_services.where).not.toHaveBeenCalled();
    });

    test('an expired short link refuses — /l/:code answers 410 past expires_at even while the visit or report still exists (pre-push Codex P1)', async () => {
      const gone = new Date(Date.now() - 60_000).toISOString();
      wireAccount({ shortRow: { code: 'ab12cd', kind: 'appointment', target_url: `https://portal.wavespestcontrol.com/appointment/${RESCHEDULE}`, expires_at: gone } });
      expect((await bearerLinkSendCheck('Your visit: wavespest.co/l/Ab12cD', '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/appointment link has expired/);
      expect(mockBuilders.scheduled_services.where).not.toHaveBeenCalled();
      wireAccount({ shortRow: { code: 'rep1', kind: 'service_report', target_url: `https://portal.wavespestcontrol.com/report/${REPORT}`, expires_at: gone } });
      expect((await bearerLinkSendCheck('Report: wavespest.co/l/rep1', '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/service report link has expired/);
      // Still live (future expiry, or none) passes as before.
      wireAccount({ shortRow: { code: 'ab12cd', kind: 'appointment', target_url: `https://portal.wavespestcontrol.com/appointment/${RESCHEDULE}`, expires_at: new Date(Date.now() + 60_000).toISOString() } });
      expect(await bearerLinkSendCheck('Your visit: wavespest.co/l/Ab12cD', '9415550100', { trustedCustomerId: 'c1' })).toEqual({ ok: true });
    });

    test('the appointment seam re-runs the page\'s state NOW — cancelled, completed, pending rebook, elapsed, or dispatch-owned unreviewed refuses (pre-push Codex P1)', async () => {
      const link = `portal.wavespestcontrol.com/appointment/${RESCHEDULE}`;
      for (const visit of [
        { id: 'v1', customer_id: 'c1', status: 'cancelled' },
        { id: 'v1', customer_id: 'c1', status: 'completed' },
        { id: 'v1', customer_id: 'c1', status: 'rescheduled' },
        { id: 'v1', customer_id: 'c1', status: 'en_route' },
        { id: 'v1', customer_id: 'c1', status: 'confirmed', scheduled_date: '2020-01-01', window_start: '09:00' },
        { id: 'v1', customer_id: 'c1', status: 'pending', source_action: require('../services/call-booking-source-actions').DISPATCH_OWNED_PENDING_SOURCE_ACTIONS[0], customer_confirmed: false },
      ]) {
        wireAccount({ visit });
        expect((await bearerLinkSendCheck(link, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/no longer upcoming/);
      }
      wireAccount({ visit: { id: 'v1', customer_id: 'c1', status: 'pending', source_action: require('../services/call-booking-source-actions').DISPATCH_OWNED_PENDING_SOURCE_ACTIONS[0], customer_confirmed: true } });
      expect(await bearerLinkSendCheck(link, '9415550100', { trustedCustomerId: 'c1' })).toEqual({ ok: true });
    });

    test('a GROUPED visit is judged by the stop\'s state, as the page renders it — a sibling in pending rebook or underway, or an unreadable membership, refuses (GH Codex #3844 r13 P1)', async () => {
      const appointmentPublic = require('../routes/appointment-public');
      const spy = jest.spyOn(appointmentPublic, 'pageStateForVisit');
      try {
        const link = `portal.wavespestcontrol.com/appointment/${RESCHEDULE}`;
        for (const state of ['pending_rebook', 'in_progress', 'not_available']) {
          spy.mockResolvedValueOnce({ state, phase: null });
          wireAccount({ visit: { id: 'v1', customer_id: 'c1', visit_id: 'grp-1' } });
          expect((await bearerLinkSendCheck(link, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/no longer upcoming/);
          expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'v1', visit_id: 'grp-1' }));
        }
        spy.mockResolvedValueOnce({ state: 'upcoming', phase: null });
        wireAccount({ visit: { id: 'v1', customer_id: 'c1', visit_id: 'grp-1' } });
        expect(await bearerLinkSendCheck(link, '9415550100', { trustedCustomerId: 'c1' })).toEqual({ ok: true });
      } finally {
        spy.mockRestore();
      }
    });

    test('a visit whose owning customer was deleted refuses — the public route 404s it, and a live sibling on the account must not be texted a dead link (pre-push Codex P1)', async () => {
      wireAccount({ linkCustomer: null, visit: { id: 'v1', customer_id: 'c-gone' } });
      expect((await bearerLinkSendCheck(`portal.wavespestcontrol.com/appointment/${RESCHEDULE}`, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/no longer resolves/);
      expect(mockBuilders.customers.where).toHaveBeenCalledWith({ id: 'c-gone' });
      expect(mockBuilders.customers.whereNull).toHaveBeenCalledWith('deleted_at');
    });

    test('a number on file for more than one ACCOUNT is ambiguous: no trusted customer → refuses (the insert route 409s the same); a trusted customer names the account → passes (GH Codex #3844 r6 P1)', async () => {
      wireAccount({ recipientRows: [acct('c1', 'acct-a'), acct('c2', 'acct-b')], linkCustomer: acct('c1', 'acct-a') });
      expect((await bearerLinkSendCheck(`portal.wavespestcontrol.com/appointment/${RESCHEDULE}`, '9415550100', { trustedCustomerId: null })).error).toMatch(/more than one customer account/);
      wireAccount({ recipientRows: [acct('c1', 'acct-a'), acct('c2', 'acct-b')], linkCustomer: acct('c1', 'acct-a') });
      expect(await bearerLinkSendCheck(`portal.wavespestcontrol.com/appointment/${RESCHEDULE}`, '9415550100', { trustedCustomerId: 'c1' })).toEqual({ ok: true });
    });

    test('a pasted bearer to a number two SAME-account siblings share refuses with no trusted customer — never an arbitrary row\'s consent (GH Codex #3844 r9 P1); a trusted sibling passes', async () => {
      wireAccount({ recipientRows: [acct('c1'), acct('c2')], linkCustomer: acct('c1') });
      expect((await bearerLinkSendCheck(`portal.wavespestcontrol.com/appointment/${RESCHEDULE}`, '9415550100', { trustedCustomerId: null })).error).toMatch(/more than one customer — pick/);
      wireAccount({ recipientRows: [acct('c1'), acct('c2')], linkCustomer: acct('c1') });
      expect(await bearerLinkSendCheck(`portal.wavespestcontrol.com/appointment/${RESCHEDULE}`, '9415550100', { trustedCustomerId: 'c2' })).toEqual({ ok: true });
      // No bearer in the body → the owner rule never reads a row.
      wireAccount({ recipientRows: [acct('c1'), acct('c2')] });
      expect(await bearerLinkSendCheck('Plain text, no links', '9415550100', { trustedCustomerId: null })).toEqual({ ok: true });
      expect(mockBuilders.customers.select).not.toHaveBeenCalled();
    });

    test('a visit on another account refuses; an unresolvable one refuses; a trusted customer off the account refuses', async () => {
      wireAccount({ recipientRows: [acct('c1')], linkCustomer: acct('c9', 'other'), visit: { id: 'v1', customer_id: 'c9' } });
      expect((await bearerLinkSendCheck(`portal.wavespestcontrol.com/appointment/${RESCHEDULE}`, '9415550100', { trustedCustomerId: null })).error).toMatch(/different customer/);
      wireAccount({ visit: null });
      expect((await bearerLinkSendCheck(`portal.wavespestcontrol.com/appointment/${RESCHEDULE}`, '9415550100', { trustedCustomerId: null })).error).toMatch(/no longer resolves/);
      wireAccount();
      mockBuilders.customers.first = jest.fn().mockResolvedValueOnce(acct('c1')).mockResolvedValueOnce(acct('c7', 'other'));
      expect((await bearerLinkSendCheck(`portal.wavespestcontrol.com/appointment/${RESCHEDULE}`, '9415550100', { trustedCustomerId: 'c7' })).error).toMatch(/not the selected customer/);
    });

    test('a service report link re-runs the builder\'s public predicate and binds to the account (long form, and the short form of kind service_report)', async () => {
      wireAccount();
      expect(await bearerLinkSendCheck(`Report: portal.wavespestcontrol.com/report/${REPORT}`, '9415550100', { trustedCustomerId: 'c1' })).toEqual({ ok: true });
      expect(mockBuilders.service_records.where).toHaveBeenCalledWith({ report_view_token: REPORT });
      expect(mockBuilders.service_records.where).toHaveBeenCalledWith({ status: 'completed', report_template_version: 'service_report_v1' });
      expect(mockBuilders.service_records.whereNotNull).toHaveBeenCalledWith('report_view_token');
      wireAccount({ shortRow: { code: 'rep1', kind: 'service_report', target_url: `https://portal.wavespestcontrol.com/report/${REPORT}` } });
      expect(await bearerLinkSendCheck('Report: wavespest.co/l/rep1', '9415550100', { trustedCustomerId: 'c1' })).toEqual({ ok: true });
      expect(mockBuilders.service_records.where).toHaveBeenCalledWith({ report_view_token: REPORT });
    });

    test('a suppressed typed report, a vanished record, or another account\'s report refuses', async () => {
      wireAccount({ report: { id: 'r1', customer_id: 'c1', structured_notes: JSON.stringify({ typedReportDelivery: 'internal_only' }) } });
      expect((await bearerLinkSendCheck(`portal.wavespestcontrol.com/report/${REPORT}`, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/no longer viewable/);
      wireAccount({ report: null });
      expect((await bearerLinkSendCheck(`portal.wavespestcontrol.com/report/${REPORT}`, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/no longer viewable/);
      wireAccount({ linkCustomer: acct('c9', 'other'), report: { id: 'r1', customer_id: 'c9', structured_notes: null } });
      expect((await bearerLinkSendCheck(`portal.wavespestcontrol.com/report/${REPORT}`, '9415550100', { trustedCustomerId: null })).error).toMatch(/different customer/);
    });

    describe('receipt links re-run the builder\'s predicate, bind to the account, and re-check the RECIPIENT\'s receipt-text consent at the send (pre-push Codex P1 on r9)', () => {
      const TOKEN = 'r'.repeat(64);
      const inv = (over = {}) => ({ id: 'inv-1', customer_id: 'c2', status: 'paid', payer_id: null, receipt_sms_sent_at: '2026-08-30T15:00:00Z', ...over });
      // A separate SMS stamp excludes email-only and ambiguous delivery.
      function wireReceipt({ row = inv(), texted = true, ...account } = {}) {
        wireAccount({ linkCustomer: acct('c2'), ...account });
        mockBuilders.invoices = chainBuilder({ firstRow: row && { ...row, receipt_sms_sent_at: texted ? row.receipt_sms_sent_at : null } });
      }

      test.each([
        [`portal.wavespestcontrol.com/receipt/${TOKEN}`, null],
        ['wavespest.co/l/rc1', { code: 'rc1', kind: 'receipt', target_url: `https://portal.wavespestcontrol.com/receipt/${TOKEN}` }],
      ])('a receipt already inserted in a stale composer refuses after the kill switch closes: %s', async (body, shortRow) => {
        wireReceipt({ shortRow });
        expect(await bearerLinkSendCheck(body, '9415550100', { trustedCustomerId: 'c1' })).toEqual({ ok: true });
        isEnabled.mockImplementation((g) => g === 'autopayCustomerSms');
        expect(await bearerLinkSendCheck(body, '9415550100', { trustedCustomerId: 'c1' })).toMatchObject({ ok: false, error: expect.stringMatching(/Receipt Quick Links are switched off/) });
      });

      test.each([
        [`https://portal.wavespestcontrol.com/pay/${TOKEN}`, null],
        [`portal.wavespestcontrol.com/pay/${TOKEN}`, null],
        ['wavespest.co/l/pay1', { code: 'pay1', kind: 'invoice', target_url: `https://portal.wavespestcontrol.com/pay/${TOKEN}` }],
        ['wavespest.co/l/pay1', { code: 'pay1', kind: 'other', target_url: `https://portal.wavespestcontrol.com/pay/${TOKEN}` }],
      ])('a /pay link that opens a receipt checks account, delivery evidence, consent and gate: %s', async (body, shortRow) => {
        const { checkConsentForPurpose } = require('../services/messaging/validators/consent');
        const send = () => bearerLinkSendCheck(body, '9415550100', { trustedCustomerId: 'c1' });
        wireReceipt({ shortRow });
        expect(await send()).toEqual({ ok: true });
        wireReceipt({ shortRow, linkCustomer: acct('c9', 'other') });
        expect((await send()).error).toMatch(/different customer/);
        wireReceipt({ shortRow, texted: false });
        expect((await send()).error).toMatch(/not available to text/);
        wireReceipt({ shortRow });
        checkConsentForPurpose.mockResolvedValueOnce({ ok: false, code: 'CHANNEL_EMAIL_ONLY' });
        expect((await send()).error).toMatch(/receipts by email only/);
        isEnabled.mockImplementation((g) => g === 'autopayCustomerSms');
        expect((await send()).error).toMatch(/Receipt Quick Links are switched off/);
      });

      test('raw receipt payment links refuse plaintext and unsettled ACH, while unpaid payment links keep their existing path', async () => {
        const url = `https://portal.wavespestcontrol.com/pay/${TOKEN}`;
        wireReceipt();
        expect((await bearerLinkSendCheck(url.replace('https://', 'http://'), '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/uses http/);
        wireReceipt({ row: inv({ status: 'processing' }) });
        expect((await bearerLinkSendCheck(url, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/not available to text/);
        wireReceipt({ row: inv({ status: 'sent' }) });
        isEnabled.mockReturnValue(false);
        expect(await bearerLinkSendCheck(url, '9415550100', { trustedCustomerId: 'c1' })).toEqual({ ok: true });
      });

      test('a delivered self-pay receipt on the recipient\'s account passes as a bearer; consent is the trusted recipient\'s', async () => {
        const { checkConsentForPurpose, loadContactState } = require('../services/messaging/validators/consent');
        wireReceipt();
        expect(await bearerLinkSendCheck(`Receipt: portal.wavespestcontrol.com/receipt/${TOKEN}`, '9415550100', { trustedCustomerId: 'c1' })).toEqual({ ok: true });
        expect(mockBuilders.invoices.where).toHaveBeenCalledWith({ token: TOKEN });
        expect(mockBuilders.invoices.first).toHaveBeenCalledWith(expect.any(String), expect.any(String), expect.any(String), expect.any(String), 'receipt_sms_sent_at', expect.any(String), expect.any(String), expect.any(String));
        expect(loadContactState).toHaveBeenCalledWith({ customerId: 'c1' });
        expect(checkConsentForPurpose).toHaveBeenCalled();
        // No trusted customer: the one live row on the number is the recipient.
        wireReceipt({ recipientRows: [acct('c1')] });
        expect(await bearerLinkSendCheck(`portal.wavespestcontrol.com/receipt/${TOKEN}`, '9415550100', { trustedCustomerId: null })).toEqual({ ok: true, customerId: 'c1' });
        expect(loadContactState).toHaveBeenLastCalledWith({ customerId: 'c1' });
        // The shortened form receipt delivery texts, judged by its target.
        wireReceipt({ shortRow: { code: 'rc1', kind: 'receipt', target_url: `https://portal.wavespestcontrol.com/receipt/${TOKEN}` } });
        expect(await bearerLinkSendCheck('Your receipt: wavespest.co/l/rc1', '9415550100', { trustedCustomerId: 'c1' })).toEqual({ ok: true });
        expect(mockBuilders.invoices.where).toHaveBeenCalledWith({ token: TOKEN });
        // … including the /pay/<token> target the receipt SMS actually
        // shortens (receiptSmsFacts) — vetted by the same invoice (r10 P2).
        wireReceipt({ shortRow: { code: 'rc2', kind: 'receipt', target_url: `https://portal.wavespestcontrol.com/pay/${TOKEN}` } });
        expect(await bearerLinkSendCheck('Your receipt: wavespest.co/l/rc2', '9415550100', { trustedCustomerId: 'c1' })).toEqual({ ok: true });
        expect(mockBuilders.invoices.where).toHaveBeenCalledWith({ token: TOKEN });
      });

      test('an undelivered, open, or payer-billed receipt, a vanished token, another account, or a recipient without receipt-text consent refuses', async () => {
        const { checkConsentForPurpose } = require('../services/messaging/validators/consent');
        const send = () => bearerLinkSendCheck(`portal.wavespestcontrol.com/receipt/${TOKEN}`, '9415550100', { trustedCustomerId: 'c1' });
        // Never texted by the receipt lifecycle (an email-only delivery stamps
        // receipt_sent_at too): the first text stays sendReceipt's (r10 P1).
        wireReceipt({ texted: false });
        expect((await send()).error).toMatch(/not available to text/);
        wireReceipt({ row: inv({ status: 'sent' }) });
        expect((await send()).error).toMatch(/not available to text/);
        wireReceipt({ row: inv({ payer_id: 'payer-1' }) });
        expect((await send()).error).toMatch(/not available to text/);
        wireReceipt({ row: null });
        expect((await send()).error).toMatch(/not available to text/);
        wireReceipt({ linkCustomer: acct('c9', 'other') });
        expect((await send()).error).toMatch(/different customer/);
        wireReceipt();
        checkConsentForPurpose.mockResolvedValueOnce({ ok: false, code: 'CHANNEL_EMAIL_ONLY' });
        expect((await send()).error).toMatch(/receipts by email only — remove the receipt link/);
        // Short forms: an expired code, a receipt-kind code whose target is
        // not a receipt page, and a consent refusal through the short form.
        wireReceipt({ shortRow: { code: 'rc1', kind: 'receipt', target_url: `https://portal.wavespestcontrol.com/receipt/${TOKEN}`, expires_at: '2020-01-01T00:00:00Z' } });
        expect((await bearerLinkSendCheck('wavespest.co/l/rc1', '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/receipt link has expired/);
        wireReceipt({ shortRow: { code: 'rc1', kind: 'receipt', target_url: 'https://portal.wavespestcontrol.com/estimate/xyz' } });
        expect((await bearerLinkSendCheck('wavespest.co/l/rc1', '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/does not open a receipt/);
        // The receipt SMS's /pay short link: the pay page redirects only a
        // paid / processing invoice to its receipt — refunded, it is the
        // payment page (r11 P2). The permanent /receipt form still opens it.
        wireReceipt({ row: inv({ status: 'refunded' }), shortRow: { code: 'rc2', kind: 'receipt', target_url: `https://portal.wavespestcontrol.com/pay/${TOKEN}` } });
        expect((await bearerLinkSendCheck('wavespest.co/l/rc2', '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/no longer opens the receipt/);
        wireReceipt({ row: inv({ status: 'refunded' }) });
        expect((await send()).error).toMatch(/not available to text/);
        require('../services/receipt-payment').loadPaymentForInvoice.mockResolvedValueOnce({ id: 'payment-1' });
        expect(await send()).toEqual({ ok: true });
        wireReceipt({ shortRow: { code: 'rc1', kind: 'receipt', target_url: `https://portal.wavespestcontrol.com/receipt/${TOKEN}` } });
        checkConsentForPurpose.mockResolvedValueOnce({ ok: false, code: 'PURPOSE_OPTED_OUT' });
        expect((await bearerLinkSendCheck('wavespest.co/l/rc1', '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/opted out of receipt texts — remove the receipt link/);
        expect((await bearerLinkSendCheck(`https://evil.example/receipt/${TOKEN}`, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/not on the Waves portal/);
      });
    });

    describe('project report links resolve as the viewer does and bind to the account', () => {
      const FULL = 'f'.repeat(32);
      const project = (over = {}) => ({ id: 'p1', customer_id: 'c1', status: 'closed', sent_at: '2026-08-11T12:00:00Z', report_token: FULL, ...over });
      function wireProject({ full = project(), byPrefix = [project()], ...account } = {}) {
        wireAccount(account);
        mockBuilders.projects = chainBuilder({ firstRow: full, rows: byPrefix });
      }

      // The verified report rides back for the send flow's delivery claim
      // (claimProjectReportSends), keyed to the delivery state seen (r11 P1).
      const OK = (deliveryStatus = null) => ({ ok: true, projectReports: [{ id: 'p1', deliveryStatus }] });

      test('the full-token form resolves by report_token; the vanity form by its 12-hex prefix, exactly one match', async () => {
        wireProject();
        expect(await bearerLinkSendCheck(`Report: portal.wavespestcontrol.com/report/project/${FULL}`, '9415550100', { trustedCustomerId: 'c1' })).toEqual(OK());
        expect(mockBuilders.projects.where).toHaveBeenCalledWith({ report_token: FULL });
        // Eligibility columns only, never `*` (r16 P2).
        const LINK_COLUMNS = ['id', 'customer_id', 'status', 'sent_at', 'delivery_status', 'report_token'];
        expect(mockBuilders.projects.first).toHaveBeenCalledWith(...LINK_COLUMNS);
        // The service-report seam never sees the project run.
        expect(mockBuilders.service_records.where).not.toHaveBeenCalled();
        wireProject();
        expect(await bearerLinkSendCheck(`Report: portal.wavespestcontrol.com/report/project/dana-lee-${FULL.slice(0, 12)}`, '9415550100', { trustedCustomerId: 'c1' })).toEqual(OK());
        expect(await bearerLinkSendCheck(`Report: portal.wavespestcontrol.com/report/project/dana_lee.jr-${FULL.slice(0, 12)}`, '9415550100', { trustedCustomerId: 'c1' })).toEqual(OK());
        expect(mockBuilders.projects.where).toHaveBeenCalledWith('report_token', 'like', `${FULL.slice(0, 12)}%`);
        expect(mockBuilders.projects.select).toHaveBeenCalledWith(LINK_COLUMNS);
        expect(mockBuilders.projects.limit).toHaveBeenCalledWith(2);
        // The verified delivery state rides back for the claim.
        wireProject({ full: project({ delivery_status: 'sent' }) });
        expect(await bearerLinkSendCheck(`Report: portal.wavespestcontrol.com/report/project/${FULL}`, '9415550100', { trustedCustomerId: 'c1' })).toEqual(OK('sent'));
      });

      test('an ambiguous prefix, a vanished project, or another account\'s report refuses', async () => {
        wireProject({ byPrefix: [project(), project({ id: 'p2' })] });
        expect((await bearerLinkSendCheck(`portal.wavespestcontrol.com/report/project/dana-${FULL.slice(0, 12)}`, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/no longer viewable/);
        wireProject({ full: null });
        expect((await bearerLinkSendCheck(`portal.wavespestcontrol.com/report/project/${FULL}`, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/no longer viewable/);
        // A tokened but unissued (draft) project — a /send that failed after
        // stamping the token — is not a report to text (GH Codex #3893 r1 P1).
        wireProject({ full: project({ status: 'draft' }) });
        expect((await bearerLinkSendCheck(`portal.wavespestcontrol.com/report/project/${FULL}`, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/no longer viewable/);
        // Closed by a visit completion but never sent (report_not_sent) —
        // the token exists, the report was not issued (GH Codex #3893 r3 P1).
        wireProject({ full: project({ sent_at: null }) });
        expect((await bearerLinkSendCheck(`portal.wavespestcontrol.com/report/project/${FULL}`, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/no longer viewable/);
        // Issued by EMAIL only is still issued — the report email is the
        // delivery and the text is an operator re-share, the service
        // report's own bar (owner ruling, r17).
        wireProject({ full: project({ delivery_status: 'partial', delivery_channels: { email: { ok: true }, sms: { ok: false, error: 'no phone on file' } } }) });
        expect(await bearerLinkSendCheck(`portal.wavespestcontrol.com/report/project/${FULL}`, '9415550100', { trustedCustomerId: 'c1' })).toEqual(OK('partial'));
        // A migrated 'legacy_sent' delivery stays out (owner ruling) —
        // with or without a sent_at — so the send claim never overwrites
        // the only record that it was issued.
        wireProject({ full: project({ sent_at: null, delivery_status: 'legacy_sent' }) });
        expect((await bearerLinkSendCheck(`portal.wavespestcontrol.com/report/project/${FULL}`, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/no longer viewable/);
        wireProject({ full: project({ delivery_status: 'legacy_sent' }) });
        expect((await bearerLinkSendCheck(`portal.wavespestcontrol.com/report/project/${FULL}`, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/no longer viewable/);
        wireProject({ full: project({ customer_id: 'c9' }), linkCustomer: acct('c9', 'other') });
        expect((await bearerLinkSendCheck(`portal.wavespestcontrol.com/report/project/${FULL}`, '9415550100', { trustedCustomerId: null })).error).toMatch(/different customer/);
        // A look-alike host or a non-report segment is not ours.
        wireProject();
        expect((await bearerLinkSendCheck(`https://evil.example/report/project/${FULL}`, '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/not on the Waves portal/);
        expect((await bearerLinkSendCheck('portal.wavespestcontrol.com/report/project/just-a-slug', '9415550100', { trustedCustomerId: 'c1' })).error).toMatch(/not on the Waves portal/);
      });
    });
  });

  test('markPrepGuidesSent writes the tagger\'s replay-guard marker (sms_outbound + "<pest> prep info sent") per verified prep page (GH Codex #3844 r8 P2)', async () => {
    const insert = jest.fn(async () => [1]);
    const stamp = { where: jest.fn(function () { return this; }), whereNull: jest.fn(function () { return this; }), update: jest.fn(async () => 1) };
    mockBuilders = { customer_interactions: { insert }, scheduled_services: stamp };
    mockDb.fn = { now: () => 'NOW()' };
    await markPrepGuidesSent([
      { customerId: 'c1', pestType: 'flea', serviceId: 'svc-1', templateKey: 'prep.flea' },
      // A second visit of the same customer + pest: stamped too, marker once.
      { customerId: 'c1', pestType: 'flea', serviceId: 'svc-2', templateKey: 'prep.flea' },
      { customerId: 'c2', pestType: 'bed_bug', serviceId: null, templateKey: 'prep.bed_bug' },
    ], 'admin-9');
    // The texted visit page is stamped delivered (the fence every release
    // predicate honours), conditional on the key that rendered — only the
    // prep that carried a visit (pre-push Codex P1 on d5c33f299).
    expect(stamp.where).toHaveBeenCalledTimes(2);
    expect(stamp.where).toHaveBeenCalledWith({ id: 'svc-1', prep_template_key: 'prep.flea' });
    expect(stamp.where).toHaveBeenCalledWith({ id: 'svc-2', prep_template_key: 'prep.flea' });
    expect(stamp.whereNull).toHaveBeenCalledWith('prep_sent_at');
    expect(stamp.update).toHaveBeenCalledWith({ prep_sent_at: expect.anything() });
    expect(stamp.update.mock.invocationCallOrder[0]).toBeLessThan(insert.mock.invocationCallOrder[0]);
    expect(insert).toHaveBeenCalledTimes(2);
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ customer_id: 'c1', interaction_type: 'sms_outbound', subject: 'flea prep info sent', admin_user_id: 'admin-9' }));
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ customer_id: 'c2', subject: 'bed_bug prep info sent' }));
    // The texted guide is the prep delivery: the customer's live step-0
    // enrolment for that sequence is settled once per customer + pest, as
    // the manual sender does — the runner consults neither the stamp nor
    // the marker (GH Codex #3856 r30 P1).
    const { settleHeldEnrollment } = require('../services/prep-guide-sender');
    expect(settleHeldEnrollment).toHaveBeenCalledTimes(2);
    expect(settleHeldEnrollment).toHaveBeenCalledWith('c1', 'prep.flea');
    expect(settleHeldEnrollment).toHaveBeenCalledWith('c2', 'prep.bed_bug');
  });

  test('markPrepGuidesSent settles the enrolment BEFORE the replay marker, and a failed marker insert neither skips the settle nor aborts the batch (GH Codex #3856 r31 P1)', async () => {
    const { settleHeldEnrollment } = require('../services/prep-guide-sender');
    settleHeldEnrollment.mockClear();
    const insert = jest.fn(async () => { throw new Error('customer_interactions down'); });
    const stamp = { where: jest.fn(function () { return this; }), whereNull: jest.fn(function () { return this; }), update: jest.fn(async () => 1) };
    mockBuilders = { customer_interactions: { insert }, scheduled_services: stamp };
    mockDb.fn = { now: () => 'NOW()' };
    await expect(markPrepGuidesSent([
      { customerId: 'c1', pestType: 'flea', serviceId: 'svc-1', templateKey: 'prep.flea' },
      { customerId: 'c2', pestType: 'cockroach', serviceId: 'svc-2', templateKey: 'prep.cockroach' },
    ], 'admin-9')).resolves.toBeUndefined();
    // Both customers' live step-0 enrolments are settled — the duplicate-send
    // fence does not ride on the audit write — and the settle ran first.
    expect(settleHeldEnrollment).toHaveBeenCalledTimes(2);
    expect(settleHeldEnrollment).toHaveBeenCalledWith('c1', 'prep.flea');
    expect(settleHeldEnrollment).toHaveBeenCalledWith('c2', 'prep.cockroach');
    expect(settleHeldEnrollment.mock.invocationCallOrder[0]).toBeLessThan(insert.mock.invocationCallOrder[0]);
    expect(insert).toHaveBeenCalledTimes(2);
    // The delivered-page stamp still lands for each visit.
    expect(stamp.update).toHaveBeenCalledTimes(2);
  });

  test('markStatementsSent goes through the email delivery\'s own finalized → sent writer, per statement', async () => {
    const { markStatementSent } = require('../services/payer-statement-email');
    await markStatementsSent([31, 52], { actorTechnicianId: 'tech-1', actorRole: 'admin' });
    // The operator is threaded through to the delivery writer (GitHub r10 P2 #4127).
    expect(markStatementSent).toHaveBeenCalledWith(31, expect.anything(), { actorTechnicianId: 'tech-1', actorRole: 'admin' });
    expect(markStatementSent).toHaveBeenCalledWith(52, expect.anything(), { actorTechnicianId: 'tech-1', actorRole: 'admin' });
  });

  describe('project report send claim (the project send flow\'s own delivery claim, taken by the composer send — GH Codex #3893 r10 + r11 P1)', () => {
    beforeEach(() => { mockDb.fn = { now: () => 'NOW()' }; });
    const claimUpdate = (projects) => projects.update.mock.calls;

    test('claim: the flow\'s conditional UPDATE keyed to the delivery state the seam saw — a stamped state, none, or a STALE claim it may take over', async () => {
      const projects = chainBuilder();
      mockBuilders = { projects };
      const r = await claimProjectReportSends([{ id: 'p1', deliveryStatus: 'sent' }, { id: 'p2', deliveryStatus: null }, { id: 'p3', deliveryStatus: 'sending' }]);
      expect(r.ok).toBe(true);
      expect(projects.where).toHaveBeenCalledWith({ id: 'p1' });
      expect(projects.where).toHaveBeenCalledWith({ delivery_status: 'sent' });
      expect(projects.whereNull).toHaveBeenCalledWith('delivery_status');
      expect(projects.whereRaw).toHaveBeenCalledWith("delivery_status = 'sending' AND updated_at < now() - interval '10 minutes'");
      expect(claimUpdate(projects)).toHaveLength(3);
      expect(claimUpdate(projects)[0][0]).toEqual({ delivery_status: 'sending', delivery_claim_token: expect.stringMatching(/^[a-f0-9]{24}$/), updated_at: 'NOW()' });
      // The hand-back target: the state seen, or 'failed' for a stale claim
      // taken over — the flow's own normalization of a crashed send.
      expect(r.claim.projects.map((p) => p.previousStatus)).toEqual(['sent', null, 'failed']);
      expect(new Set(r.claim.projects.map((p) => p.token)).size).toBe(3);
    });

    test('claim: the same report linked twice (vanity + full form, a repeated URL) is ONE claim, not a self-competing second one (pre-push Codex P1)', async () => {
      const projects = chainBuilder();
      mockBuilders = { projects };
      const r = await claimProjectReportSends([{ id: 'p1', deliveryStatus: 'sent' }, { id: 'p1', deliveryStatus: 'sent' }, { id: 'p2', deliveryStatus: 'closed' }]);
      expect(r.ok).toBe(true);
      expect(claimUpdate(projects)).toHaveLength(2);
      expect(r.claim.projects.map((p) => p.id)).toEqual(['p1', 'p2']);
    });

    test('claim lost (the flow is sending right now, or the state moved): every claim this call won is handed back, token-guarded, and the send refuses', async () => {
      const projects = chainBuilder();
      projects.update.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
      mockBuilders = { projects };
      const r = await claimProjectReportSends([{ id: 'p1', deliveryStatus: 'sent' }, { id: 'p2', deliveryStatus: 'closed' }]);
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/being re-sent right now/);
      const token = claimUpdate(projects)[0][0].delivery_claim_token;
      expect(projects.where).toHaveBeenCalledWith({ id: 'p1', delivery_status: 'sending', delivery_claim_token: token });
      expect(claimUpdate(projects)[2][0]).toEqual({ delivery_status: 'sent', delivery_claim_token: null, updated_at: 'NOW()' });
    });

    test('claim: an UPDATE that throws hands back the claims already won before the error surfaces', async () => {
      const projects = chainBuilder();
      projects.update.mockResolvedValueOnce(1).mockRejectedValueOnce(new Error('connection reset'));
      mockBuilders = { projects };
      await expect(claimProjectReportSends([{ id: 'p1', deliveryStatus: 'sent' }, { id: 'p2', deliveryStatus: 'sent' }])).rejects.toThrow('connection reset');
      expect(claimUpdate(projects)).toHaveLength(3);
      expect(claimUpdate(projects)[2][0]).toMatchObject({ delivery_status: 'sent', delivery_claim_token: null });
    });

    test('release: restores the delivery state this claim replaced, only where the row still carries this claim', async () => {
      const projects = chainBuilder();
      mockBuilders = { projects };
      await releaseProjectReportSends({ projects: [{ id: 'p1', token: 't1', previousStatus: 'partial' }, { id: 'p3', token: 't3', previousStatus: 'failed' }] });
      expect(projects.where).toHaveBeenCalledWith({ id: 'p1', delivery_status: 'sending', delivery_claim_token: 't1' });
      expect(projects.update).toHaveBeenCalledWith({ delivery_status: 'partial', delivery_claim_token: null, updated_at: 'NOW()' });
      expect(projects.where).toHaveBeenCalledWith({ id: 'p3', delivery_status: 'sending', delivery_claim_token: 't3' });
      expect(projects.update).toHaveBeenCalledWith({ delivery_status: 'failed', delivery_claim_token: null, updated_at: 'NOW()' });
    });
  });

  describe('card request send claim (the service\'s own one-text mechanics, run by the composer send)', () => {
    const cards = [{ token: TOKEN, scheduledServiceId: 'v1' }, { token: 'tok2ABCDEF_-0123456789', scheduledServiceId: 'v2' }];

    const pendingRows = { v1: { status: 'pending', token: TOKEN, sent_at: null }, v2: { status: 'pending', token: 'tok2ABCDEF_-0123456789', sent_at: null } };
    function wireRequests(rows = pendingRows) {
      const requests = chainBuilder();
      requests.first = jest.fn(async () => rows[requests.where.mock.calls.at(-1)[0].scheduled_service_id] ?? null);
      return requests;
    }

    test('claim: each visit through the service\'s own claim (NULL → stamp, else stale-lease adoption), one stamp; both won → the claim rides back', async () => {
      claimCardLinkSend.mockReset().mockResolvedValue(true);
      mockBuilders = { scheduled_services: chainBuilder(), appointment_card_requests: wireRequests() };
      const r = await claimCardRequestSends(cards);
      expect(r.ok).toBe(true);
      expect(r.claim.cards).toEqual(cards);
      expect(claimCardLinkSend).toHaveBeenCalledWith('v1', r.claim.stamp, TOKEN);
      expect(claimCardLinkSend).toHaveBeenCalledWith('v2', r.claim.stamp, cards[1].token);
    });

    test('claim: the request row is re-read UNDER the claim — a capture completed, a rotated token or a text that went out meanwhile releases the claim and refuses (pre-push Codex P1)', async () => {
      for (const [row, msg] of [
        [{ status: 'completed', token: TOKEN, sent_at: null }, /no longer live/],
        [{ status: 'pending', token: 'rotatedTOKEN_0123456789', sent_at: null }, /no longer live/],
        [{ status: 'pending', token: TOKEN, sent_at: new Date() }, /already being sent, or was already texted/],
        [null, /no longer live/],
      ]) {
        claimCardLinkSend.mockReset().mockResolvedValue(true);
        const visits = chainBuilder();
        mockBuilders = { scheduled_services: visits, appointment_card_requests: wireRequests({ ...pendingRows, v2: row }) };
        const r = await claimCardRequestSends(cards);
        expect(r.ok).toBe(false);
        expect(r.error).toMatch(msg);
        // Both claims this call won are released, value-guarded on the stamp.
        expect(visits.where).toHaveBeenCalledWith({ id: 'v1', card_link_sent_at: expect.any(Date) });
        expect(visits.where).toHaveBeenCalledWith({ id: 'v2', card_link_sent_at: expect.any(Date) });
        expect(visits.update).toHaveBeenCalledTimes(2);
      }
    });

    test('claim: the post-claim read THROWING releases every claim this call won before the error surfaces (GH Codex #3851 r3 P2)', async () => {
      claimCardLinkSend.mockReset().mockResolvedValue(true);
      const visits = chainBuilder();
      const requests = wireRequests();
      requests.first = jest.fn(async () => { if (requests.where.mock.calls.at(-1)[0].scheduled_service_id === 'v2') throw new Error('connection reset'); return pendingRows.v1; });
      mockBuilders = { scheduled_services: visits, appointment_card_requests: requests };
      await expect(claimCardRequestSends(cards)).rejects.toThrow('connection reset');
      expect(visits.where).toHaveBeenCalledWith({ id: 'v1', card_link_sent_at: expect.any(Date) });
      expect(visits.where).toHaveBeenCalledWith({ id: 'v2', card_link_sent_at: expect.any(Date) });
      expect(visits.update).toHaveBeenCalledTimes(2);
    });

    test('claim: a visit already claimed refuses and hands back the claims won before it', async () => {
      claimCardLinkSend.mockReset().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      const visits = chainBuilder();
      mockBuilders = { scheduled_services: visits, appointment_card_requests: wireRequests() };
      const r = await claimCardRequestSends(cards);
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/already being sent, or was already texted/);
      // The value-guarded release of v1 — the only claim this call won.
      expect(visits.where).toHaveBeenCalledWith({ id: 'v1', card_link_sent_at: expect.any(Date) });
      expect(visits.update).toHaveBeenCalledTimes(1);
      expect(visits.update.mock.calls[0][0]).toEqual(expect.objectContaining({ card_link_sent_at: null }));
    });

    test('release: value-guarded on this claim\'s own stamp', async () => {
      mockBuilders = { scheduled_services: chainBuilder() };
      const stamp = new Date();
      await releaseCardRequestSends({ stamp, cards: [cards[0]] });
      expect(mockBuilders.scheduled_services.where).toHaveBeenCalledWith({ id: 'v1', card_link_sent_at: stamp });
      expect(mockBuilders.scheduled_services.update.mock.calls[0][0]).toEqual(expect.objectContaining({ card_link_sent_at: null }));
    });

    test('mark: delegates every visit to the service\'s own finalizer (retries + park + office alert live there), starts the email twin the way the service does, and reports a marker that did not land', async () => {
      const stamp = new Date();
      const visits = { v1: { id: 'v1', customer_id: 'c1', service_type: 'Flea Treatment', scheduled_date: '2026-09-08' }, v2: { id: 'v2', customer_id: 'c1', service_type: 'Bed Bug Treatment', scheduled_date: '2026-09-09' } };
      const visitsBuilder = chainBuilder();
      visitsBuilder.first = jest.fn(async () => visits[visitsBuilder.where.mock.calls.at(-1)[0].id]);
      mockBuilders = { scheduled_services: visitsBuilder };
      markCardLinkSendOutcome.mockReset().mockResolvedValue(true);
      startInvitationEmailLeg.mockReset();
      expect(await markCardRequestSends({ stamp, cards })).toBe(true);
      expect(markCardLinkSendOutcome).toHaveBeenCalledWith('v1', stamp);
      expect(markCardLinkSendOutcome).toHaveBeenCalledWith('v2', stamp);
      // The email twin (owner delivery rule: both channels — GH Codex #3844
      // r5 P1): the funnel's own leg, the base variant the composer inserted.
      expect(startInvitationEmailLeg).toHaveBeenCalledWith({ visit: visits.v1, secureUrl: `https://portal.wavespestcontrol.com/secure/${TOKEN}`, planChoice: false });
      expect(startInvitationEmailLeg).toHaveBeenCalledWith({ visit: visits.v2, secureUrl: `https://portal.wavespestcontrol.com/secure/${cards[1].token}`, planChoice: false });
      markCardLinkSendOutcome.mockReset().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      startInvitationEmailLeg.mockReset();
      expect(await markCardRequestSends({ stamp, cards })).toBe(false);
      expect(markCardLinkSendOutcome).toHaveBeenCalledTimes(2); // never short-circuits — every claimed visit is finalized
      expect(startInvitationEmailLeg).toHaveBeenCalledTimes(2); // the text went out either way — so does its twin
      // The AMBIGUOUS provider outcome: marker lands, no twin (GH Codex #3851 r4 P1).
      markCardLinkSendOutcome.mockReset().mockResolvedValue(true);
      startInvitationEmailLeg.mockReset();
      expect(await markCardRequestSends({ stamp, cards }, { emailTwin: false })).toBe(true);
      expect(markCardLinkSendOutcome).toHaveBeenCalledTimes(2);
      expect(startInvitationEmailLeg).not.toHaveBeenCalled();
    });

    test('mark: a marker that throws, or a visit read that fails for one email twin, never leaves a later claim unfinalized (GH Codex #3851 r1 P1)', async () => {
      const stamp = new Date();
      const visitsBuilder = chainBuilder();
      // v1's visit read fails (transient) — v2 still marks and still gets its twin.
      visitsBuilder.first = jest.fn(async () => {
        const id = visitsBuilder.where.mock.calls.at(-1)[0].id;
        if (id === 'v1') throw new Error('connection reset');
        return { id, customer_id: 'c1', service_type: 'Bed Bug Treatment', scheduled_date: '2026-09-09' };
      });
      mockBuilders = { scheduled_services: visitsBuilder };
      markCardLinkSendOutcome.mockReset().mockResolvedValue(true);
      startInvitationEmailLeg.mockReset();
      expect(await markCardRequestSends({ stamp, cards })).toBe(true);
      expect(markCardLinkSendOutcome).toHaveBeenCalledWith('v1', stamp);
      expect(markCardLinkSendOutcome).toHaveBeenCalledWith('v2', stamp);
      expect(startInvitationEmailLeg).toHaveBeenCalledTimes(1);
      expect(startInvitationEmailLeg).toHaveBeenCalledWith(expect.objectContaining({ visit: expect.objectContaining({ id: 'v2' }) }));
      // A marker that THROWS for v1 reports not-all-marked and still finalizes v2.
      markCardLinkSendOutcome.mockReset().mockRejectedValueOnce(new Error('deadlock')).mockResolvedValueOnce(true);
      startInvitationEmailLeg.mockReset();
      expect(await markCardRequestSends({ stamp, cards })).toBe(false);
      expect(markCardLinkSendOutcome).toHaveBeenCalledTimes(2);
    });
  });
});

// Pre-push Codex P1: a consultation short code re-checked at the actual SEND
// boundary — distinct from immediateOnlyLinkSendCheck (which only fences
// SCHEDULING it). Called both from this file's own bearerLinkSendCheck
// (POST /admin/communications/sms) and directly from admin-leads.js's POST
// /:id/send-sms (which has no other bearer kind to check).
describe('checkConsultationLinkSend (send-time re-check of a consultation short code)', () => {
  const { checkConsultationLinkSend, bearerLinkSendCheck } = require('../services/composer-customer-links');
  const { leadInspectionLinkLive } = require('../config/feature-gates');
  const BODY = 'Pick a time: wavespest.co/l/cons1 Reply STOP to opt out.';
  const LEAD_ROW = { id: 'lead-1', phone: '+19415550100', status: 'new', converted_at: null };
  // target_url: the redirect's own signed token, re-verified at send (r19 P2).
  const CODE_ROW = { code: 'cons1', expires_at: new Date(Date.now() + 86400e3), lead_id: 'lead-1', target_url: `https://portal.wavespestcontrol.com/inspection/${require('../utils/lead-consultation-token').mintLeadConsultationToken('lead-1')}` };

  function wireConsultation({ codeRows = [CODE_ROW], leadRow = LEAD_ROW, templateRow = { is_active: true } } = {}) {
    mockBuilders = {
      short_codes: chainBuilder({ rows: codeRows }),
      leads: chainBuilder({ firstRow: leadRow }),
      sms_templates: chainBuilder({ firstRow: templateRow }),
    };
  }

  beforeEach(() => {
    leadInspectionLinkLive.mockReturnValue(true);
  });

  test('no /l/ run in the body → null, no queries', async () => {
    wireConsultation();
    expect(await checkConsultationLinkSend('Hi there, see you Tuesday.', '9415550100')).toBeNull();
  });

  test('an /l/ code that is not a consultation short code (no matching row) → null', async () => {
    wireConsultation({ codeRows: [] });
    expect(await checkConsultationLinkSend(BODY, '9415550100')).toBeNull();
  });

  test('a live, open, matching-phone consultation link → null (passes)', async () => {
    wireConsultation();
    expect(await checkConsultationLinkSend(BODY, '9415550100')).toBeNull();
  });

  // Codex #4709 r4 P1: the operator deleted the STOP line after inserting.
  test('the required STOP line was removed from the body → refused', async () => {
    wireConsultation();
    const refusal = await checkConsultationLinkSend('Pick a time: wavespest.co/l/cons1', '9415550100');
    expect(refusal.ok).toBe(false);
    expect(refusal.error).toMatch(/Reply STOP to opt out/);
  });

  // Codex #4709 r5 P1: the template kill switch is re-read at the send.
  test('the consultation template was disabled (or is missing) since the insert → refused', async () => {
    wireConsultation({ templateRow: { is_active: false } });
    expect((await checkConsultationLinkSend(BODY, '9415550100')).error).toMatch(/template is switched off/);
    wireConsultation({ templateRow: null });
    expect((await checkConsultationLinkSend(BODY, '9415550100')).error).toMatch(/template is switched off/);
  });

  // Codex #4709 r5 P1: the standalone Leads send path enforces the US-only rule itself.
  test('a non-US destination on the standalone (no ctx) path → refused', async () => {
    wireConsultation();
    const refusal = await checkConsultationLinkSend(BODY, '9415550100', null, 'lead-1', { usDestination: false });
    expect(refusal.ok).toBe(false);
    expect(refusal.error).toMatch(/US number/);
  });

  // Codex #4709 r7 P2: an explicit http:// consultation link (short or long)
  // would expose the bearer before any HTTPS redirect — refused.
  test('an explicit http:// consultation link is refused, short or long form', async () => {
    const { mintLeadConsultationToken } = require('../utils/lead-consultation-token');
    wireConsultation();
    const shortRefusal = await checkConsultationLinkSend('Pick a time: http://wavespest.co/l/cons1 Reply STOP to opt out.', '9415550100');
    expect(shortRefusal.error).toMatch(/must use https/);
    wireConsultation({ codeRows: [] });
    const longRefusal = await checkConsultationLinkSend(`Pick a time: http://wavespest.co/inspection/${mintLeadConsultationToken('lead-1')} Reply STOP to opt out.`, '9415550100');
    expect(longRefusal.error).toMatch(/must use https/);
  });

  // Codex #4709 r12 P1: a SIGNED consultation token wrapped in a foreign
  // host (tracker/redirector) is refused, not ignored as "no bearer".
  test('a signed consultation token on a host we do not own → refused', async () => {
    const { mintLeadConsultationToken } = require('../utils/lead-consultation-token');
    wireConsultation({ codeRows: [] });
    const refusal = await checkConsultationLinkSend(`Pick a time: https://tracker.example/inspection/${mintLeadConsultationToken('lead-1')} Reply STOP to opt out.`, '9415550100');
    expect(refusal.ok).toBe(false);
    expect(refusal.error).toMatch(/another website/);
    const { immediateOnlyLinkSendCheck } = require('../services/composer-customer-links');
    mockBuilders = { short_codes: chainBuilder({ rows: [] }) };
    expect(await immediateOnlyLinkSendCheck(`https://tracker.example/inspection/${mintLeadConsultationToken('lead-1')}`))
      .toEqual({ present: true, label: 'Consultation link' });
  });

  // Codex #4709 r13 P1: the generated consultation SHORT code wrapped in a
  // foreign host is refused at send and parked by the fence.
  test('a consultation short code under a host we do not own → refused and fenced', async () => {
    mockBuilders = {
      short_codes: chainBuilder({ rows: [{ code: 'kq7mtr2xab', kind: 'consultation', expires_at: new Date(Date.now() + 86400e3), lead_id: 'lead-1' }] }),
      leads: chainBuilder({ firstRow: LEAD_ROW }),
      sms_templates: chainBuilder({ firstRow: { is_active: true } }),
    };
    const refusal = await checkConsultationLinkSend('Pick a time: https://tracker.example/l/kq7mtr2xab Reply STOP to opt out.', '9415550100');
    expect(refusal.error).toMatch(/another website/);
    const { immediateOnlyLinkSendCheck } = require('../services/composer-customer-links');
    expect(await immediateOnlyLinkSendCheck('https://tracker.example/l/kq7mtr2xab')).toEqual({ present: true, label: 'Consultation link' });
  });

  // Codex #4709 r14 P1: a bearer hidden in a foreign URL's query or
  // fragment — encoded or not — is refused and fenced too.
  test('a consultation bearer inside a foreign URL query/fragment → refused and fenced', async () => {
    const { mintLeadConsultationToken } = require('../utils/lead-consultation-token');
    const { immediateOnlyLinkSendCheck } = require('../services/composer-customer-links');
    const token = mintLeadConsultationToken('lead-1');
    const inner = `https://portal.wavespestcontrol.com/inspection/${token}`;
    for (const wrapper of [
      `https://tracker.example/?next=${inner}`,
      `https://tracker.example/?next=${encodeURIComponent(inner)}`,
      `https://tracker.example/#${encodeURIComponent(encodeURIComponent(inner))}`,
    ]) {
      wireConsultation({ codeRows: [] });
      const refusal = await checkConsultationLinkSend(`Pick a time: ${wrapper} Reply STOP to opt out.`, '9415550100');
      expect(refusal.error).toMatch(/another website/);
      mockBuilders = { short_codes: chainBuilder({ rows: [] }) };
      expect(await immediateOnlyLinkSendCheck(wrapper)).toEqual({ present: true, label: 'Consultation link' });
    }
    mockBuilders = {
      short_codes: chainBuilder({ rows: [{ code: 'kq7mtr2xab', kind: 'consultation', expires_at: new Date(Date.now() + 86400e3), lead_id: 'lead-1' }] }),
      leads: chainBuilder({ firstRow: LEAD_ROW }),
      sms_templates: chainBuilder({ firstRow: { is_active: true } }),
    };
    const shortWrapped = `https://tracker.example/?u=${encodeURIComponent('https://wavespest.co/l/kq7mtr2xab')}`;
    expect((await checkConsultationLinkSend(`Pick a time: ${shortWrapped} Reply STOP to opt out.`, '9415550100')).error).toMatch(/another website/);
    expect(await immediateOnlyLinkSendCheck(shortWrapped)).toEqual({ present: true, label: 'Consultation link' });
  });

  // Codex #4709 r15 P1: no route marker needed — a raw signed token or a
  // consultation short code in any foreign URL parameter is caught.
  test('a raw consultation credential in a generic foreign parameter → refused and fenced', async () => {
    const { mintLeadConsultationToken } = require('../utils/lead-consultation-token');
    const { immediateOnlyLinkSendCheck } = require('../services/composer-customer-links');
    const tokenWrapped = `https://tracker.example/?token=${mintLeadConsultationToken('lead-1')}`;
    wireConsultation({ codeRows: [] });
    expect((await checkConsultationLinkSend(`Pick a time: ${tokenWrapped} Reply STOP to opt out.`, '9415550100')).error).toMatch(/another website/);
    mockBuilders = { short_codes: chainBuilder({ rows: [] }) };
    expect(await immediateOnlyLinkSendCheck(tokenWrapped)).toEqual({ present: true, label: 'Consultation link' });

    const codeWrapped = 'https://tracker.example/r?code=kq7mtr2xab';
    mockBuilders = {
      short_codes: chainBuilder({ rows: [{ code: 'kq7mtr2xab', kind: 'consultation', expires_at: new Date(Date.now() + 86400e3), lead_id: 'lead-1' }] }),
      leads: chainBuilder({ firstRow: LEAD_ROW }),
      sms_templates: chainBuilder({ firstRow: { is_active: true } }),
    };
    expect((await checkConsultationLinkSend(`Pick a time: ${codeWrapped} Reply STOP to opt out.`, '9415550100')).error).toMatch(/another website/);
    expect(await immediateOnlyLinkSendCheck(codeWrapped)).toEqual({ present: true, label: 'Consultation link' });

    // ...and in the URL authority: a subdomain label or the userinfo (r16).
    for (const wrapper of ['https://kq7mtr2xab.tracker.example/', 'https://kq7mtr2xab@tracker.example/x']) {
      mockBuilders = {
        short_codes: chainBuilder({ rows: [{ code: 'kq7mtr2xab', kind: 'consultation', expires_at: new Date(Date.now() + 86400e3), lead_id: 'lead-1' }] }),
        leads: chainBuilder({ firstRow: LEAD_ROW }),
        sms_templates: chainBuilder({ firstRow: { is_active: true } }),
      };
      expect((await checkConsultationLinkSend(`Pick a time: ${wrapper} Reply STOP to opt out.`, '9415550100')).error).toMatch(/another website/);
      expect(await immediateOnlyLinkSendCheck(wrapper)).toEqual({ present: true, label: 'Consultation link' });
    }
    // An ordinary foreign link with no credential is left alone.
    mockBuilders = { short_codes: chainBuilder({ rows: [] }) };
    expect(await immediateOnlyLinkSendCheck('https://maps.example/place?id=abcde12345')).toEqual({ present: false });
  });

  // Codex #4709 r17 P1s: no trailing slash, and no candidate cap — the
  // whole message is scanned, so a code after 150 decoys is still found.
  test('a consultation code in a bare foreign hostname, after many decoys, or in plain text → refused and fenced', async () => {
    const { immediateOnlyLinkSendCheck } = require('../services/composer-customer-links');
    const decoys = Array.from({ length: 150 }, (_, i) => `abcdefgh${String(i).padStart(3, '2').replace(/[01]/g, '9')}`).join('/');
    for (const text of [
      'https://kq7mtr2xab.tracker.example',
      `https://tracker.example/${decoys}/kq7mtr2xab`,
      'your code is kq7mtr2xab',
    ]) {
      mockBuilders = {
        short_codes: chainBuilder({ rows: [{ code: 'kq7mtr2xab', kind: 'consultation', expires_at: new Date(Date.now() + 86400e3), lead_id: 'lead-1' }] }),
        leads: chainBuilder({ firstRow: LEAD_ROW }),
        sms_templates: chainBuilder({ firstRow: { is_active: true } }),
      };
      expect((await checkConsultationLinkSend(`Pick a time: ${text} Reply STOP to opt out.`, '9415550100')).error).toMatch(/another website/);
      expect(await immediateOnlyLinkSendCheck(text)).toEqual({ present: true, label: 'Consultation link' });
    }
  });

  // Codex #4709 r19 P1: decoded until stable — five encoding levels still
  // expose the bearer; escapes that would survive fail closed.
  test('a bearer percent-encoded five levels deep in a foreign wrapper → refused and fenced', async () => {
    const { mintLeadConsultationToken } = require('../utils/lead-consultation-token');
    const { immediateOnlyLinkSendCheck } = require('../services/composer-customer-links');
    let inner = `https://portal.wavespestcontrol.com/inspection/${mintLeadConsultationToken('lead-1')}`;
    for (let i = 0; i < 5; i += 1) inner = encodeURIComponent(inner).replace(/\./g, '%2E');
    const wrapper = `https://tracker.example/?u=${inner}`;
    wireConsultation({ codeRows: [] });
    expect((await checkConsultationLinkSend(`Pick a time: ${wrapper} Reply STOP to opt out.`, '9415550100')).error).toMatch(/another website/);
    mockBuilders = { short_codes: chainBuilder({ rows: [] }) };
    expect(await immediateOnlyLinkSendCheck(wrapper)).toEqual({ present: true, label: 'Consultation link' });
  });

  // Codex #4709 r19 P1: an international owner number sharing the lead's
  // US last ten digits is not the same phone.
  test('a linked customer on an international number sharing the last ten digits → refused', async () => {
    wireConsultation({ leadRow: { ...LEAD_ROW, customer_id: 'cust-1' } });
    mockBuilders.customers = chainBuilder({ firstRow: { phone: '+449415550100' } });
    const refusal = await checkConsultationLinkSend(BODY, '9415550100');
    expect(refusal.ok).toBe(false);
    expect(refusal.error).toMatch(/different phone/);
  });

  // Codex #4709 r19 P2: the short code's own signed target is re-verified.
  test('a short code whose target token no longer verifies (rotated secret) → refused as not valid', async () => {
    wireConsultation({ codeRows: [{ ...CODE_ROW, target_url: 'https://portal.wavespestcontrol.com/inspection/lead-1.9999999999.forged' }] });
    const refusal = await checkConsultationLinkSend(BODY, '9415550100');
    expect(refusal.ok).toBe(false);
    expect(refusal.error).toMatch(/not valid/);
  });

  // Codex #4709 r20 P1: attacker affixes around a code or token never hide it.
  test('a consultation code or signed token with glued-on affixes in a foreign wrapper → refused and fenced', async () => {
    const { mintLeadConsultationToken } = require('../utils/lead-consultation-token');
    const { immediateOnlyLinkSendCheck } = require('../services/composer-customer-links');
    const withCode = (rows) => ({
      short_codes: chainBuilder({ rows }),
      leads: chainBuilder({ firstRow: LEAD_ROW }),
      sms_templates: chainBuilder({ firstRow: { is_active: true } }),
    });
    for (const wrapper of ['https://tracker.example/?next=kq7mtr2xab_go', 'https://tracker.example/?next=zzkq7mtr2xab']) {
      mockBuilders = withCode([{ code: 'kq7mtr2xab', kind: 'consultation' }]);
      expect(await immediateOnlyLinkSendCheck(wrapper)).toEqual({ present: true, label: 'Consultation link' });
      // The bare code itself was among the looked-up windows.
      const looked = mockBuilders.short_codes.whereIn.mock.calls.flatMap(([, values]) => values || []);
      expect(looked).toContain('kq7mtr2xab');
    }
    // Real lead ids are UUIDs — the prefix is peeled off the uuid tail.
    const tokenWrapped = `https://tracker.example/?t=x${mintLeadConsultationToken('5b8d1c9e-4a2f-4b6e-9c3d-8e7f6a5b4c3d')}_go`;
    wireConsultation({ codeRows: [] });
    expect((await checkConsultationLinkSend(`Pick a time: ${tokenWrapped} Reply STOP to opt out.`, '9415550100')).error).toMatch(/another website/);
  });

  // Codex #4709 r20 P2: links for two different leads in one text → refused.
  test('a body with consultation links for two leads is refused', async () => {
    const { mintLeadConsultationToken } = require('../utils/lead-consultation-token');
    const host = 'wavespest.co';
    wireConsultation({ codeRows: [] });
    mockBuilders.leads = chainBuilder({ firstRow: { ...LEAD_ROW } });
    mockBuilders.customers = chainBuilder({ rows: [] });
    const body = `Pick a time: ${host}/inspection/${mintLeadConsultationToken('lead-1')} or ${host}/inspection/${mintLeadConsultationToken('lead-2')} Reply STOP to opt out.`;
    const refusal = await bearerLinkSendCheck(body, '9415550100', { trustedCustomerId: null });
    expect(refusal.ok).toBe(false);
    expect(refusal.error).toMatch(/more than one lead/);
  });

  // Codex #4709 r14 P1: on a shared phone, a lead linked to customer A never
  // rides a send for customer B.
  test('a linked lead whose customer is not the selected customer → refused', async () => {
    wireConsultation({ leadRow: { ...LEAD_ROW, customer_id: 'cust-a' } });
    mockBuilders.customers = chainBuilder({ firstRow: { phone: '+19415550100' } });
    const refusal = await checkConsultationLinkSend(BODY, '9415550100', { trustedCustomerId: 'cust-b', bearers: 0 });
    expect(refusal.ok).toBe(false);
    expect(refusal.error).toMatch(/different customer/);
    wireConsultation({ leadRow: { ...LEAD_ROW, customer_id: 'cust-a' } });
    mockBuilders.customers = chainBuilder({ firstRow: { phone: '+19415550100' } });
    expect(await checkConsultationLinkSend(BODY, '9415550100', { trustedCustomerId: 'cust-a', bearers: 0 })).toBeNull();
  });

  // Codex #4709 r13 P2: the validated lead rides back for outreach bookkeeping.
  test('bearerLinkSendCheck returns the validated consultation lead id', async () => {
    wireConsultation();
    mockBuilders.customers = chainBuilder({ rows: [] });
    expect((await bearerLinkSendCheck(BODY, '9415550100', { trustedCustomerId: null })).consultationLeadId).toBe('lead-1');
  });

  // Codex #4709 r5 P1: a pasted long /inspection/<token> URL is checked too.
  test('a long-form /inspection/<token> link is verified like its short wrapper', async () => {
    const { mintLeadConsultationToken } = require('../utils/lead-consultation-token');
    const host = 'wavespest.co'; // the owned short host BODY already uses
    const good = mintLeadConsultationToken('lead-1');
    wireConsultation({ codeRows: [] });
    expect(await checkConsultationLinkSend(`Pick a time: ${host}/inspection/${good} Reply STOP to opt out.`, '9415550100')).toBeNull();
    wireConsultation({ codeRows: [] });
    const other = await checkConsultationLinkSend(`Pick a time: ${host}/inspection/${good} Reply STOP to opt out.`, '9995551234');
    expect(other.error).toMatch(/different lead/);
    wireConsultation({ codeRows: [] });
    const forged = await checkConsultationLinkSend(`Pick a time: ${host}/inspection/lead-1.9999999999.bad Reply STOP to opt out.`, '9415550100');
    expect(forged.error).toMatch(/not valid/);
    wireConsultation({ codeRows: [] });
    const expired = await checkConsultationLinkSend(`Pick a time: ${host}/inspection/${mintLeadConsultationToken('lead-1', 1000)} Reply STOP to opt out.`, '9415550100');
    expect(expired.error).toMatch(/expired/);
  });

  // Codex #4709 r10 P1: a lead linked to a customer whose phone changed
  // must not carry its bearer to the stale intake number.
  test('a linked lead whose customer now has a different phone → refused', async () => {
    wireConsultation({ leadRow: { ...LEAD_ROW, customer_id: 'cust-1' } });
    mockBuilders.customers = chainBuilder({ firstRow: { phone: '+19415559999' } });
    const refusal = await checkConsultationLinkSend(BODY, '9415550100');
    expect(refusal.ok).toBe(false);
    expect(refusal.error).toMatch(/different phone/);
  });

  test('Codex #4709 r11 P1: a lead linked to an ARCHIVED customer → refused (fails closed)', async () => {
    wireConsultation({ leadRow: { ...LEAD_ROW, customer_id: 'cust-archived' } });
    mockBuilders.customers = chainBuilder({ firstRow: null });
    const refusal = await checkConsultationLinkSend(BODY, '9415550100');
    expect(refusal.ok).toBe(false);
    expect(refusal.error).toMatch(/archived/);
  });

  test('the gate went off since the insert → refused', async () => {
    wireConsultation();
    leadInspectionLinkLive.mockReturnValue(false);
    const refusal = await checkConsultationLinkSend(BODY, '9415550100');
    expect(refusal.ok).toBe(false);
    expect(refusal.error).toMatch(/switched off|GATE_LEAD_INSPECTION_LINK/);
  });

  test('the short code itself expired since the insert → refused', async () => {
    wireConsultation({ codeRows: [{ ...CODE_ROW, expires_at: new Date(Date.now() - 1000) }] });
    const refusal = await checkConsultationLinkSend(BODY, '9415550100');
    expect(refusal.ok).toBe(false);
    expect(refusal.error).toMatch(/expired/);
  });

  test('the lead converted or closed since the insert → refused', async () => {
    wireConsultation({ leadRow: { ...LEAD_ROW, status: 'won', converted_at: new Date('2026-01-01') } });
    const refusal = await checkConsultationLinkSend(BODY, '9415550100');
    expect(refusal.ok).toBe(false);
    expect(refusal.error).toMatch(/converted or closed/);
  });

  test('the lead was deleted since the insert → refused', async () => {
    wireConsultation({ leadRow: null });
    const refusal = await checkConsultationLinkSend(BODY, '9415550100');
    expect(refusal.ok).toBe(false);
    expect(refusal.error).toMatch(/converted or closed/);
  });

  test('the destination phone is not this lead\'s own phone → refused (never a different lead\'s invite)', async () => {
    wireConsultation();
    const refusal = await checkConsultationLinkSend(BODY, '9995551234');
    expect(refusal.ok).toBe(false);
    expect(refusal.error).toMatch(/different lead/);
  });

  // Codex #4709 r3 P1: two open leads sharing a phone — a link minted for
  // lead A must not go out through lead B's send.
  test('expectedLeadId: a link minted for a different lead on the same phone is refused; the matching lead passes', async () => {
    wireConsultation();
    const refusal = await checkConsultationLinkSend(BODY, '9415550100', null, 'lead-2');
    expect(refusal.ok).toBe(false);
    expect(refusal.error).toMatch(/different lead/);
    wireConsultation();
    expect(await checkConsultationLinkSend(BODY, '9415550100', null, 'lead-1')).toBeNull();
  });

  test('Codex #4709 r9 P1: expectedLeadId binds even with customer context', async () => {
    wireConsultation();
    mockBuilders.customers = chainBuilder({ rows: [{ id: 'c1' }] });
    const result = await bearerLinkSendCheck(BODY, '9415550100', { trustedCustomerId: 'c1', expectedLeadId: 'lead-2' });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/different lead/);
  });

  test('expectedLeadId threads through bearerLinkSendCheck', async () => {
    wireConsultation();
    const result = await bearerLinkSendCheck(BODY, '9415550100', { trustedCustomerId: null, expectedLeadId: 'lead-2' });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/different lead/);
  });

  test('bodyCarriesConsultationLink: true only when a consultation short code is present', async () => {
    const { bodyCarriesConsultationLink } = require('../services/composer-customer-links');
    wireConsultation();
    expect(await bodyCarriesConsultationLink(BODY)).toBe(true);
    wireConsultation({ codeRows: [] });
    expect(await bodyCarriesConsultationLink(BODY)).toBe(false);
    expect(await bodyCarriesConsultationLink('Hi there, see you Tuesday.')).toBe(false);
  });

  test('wired into bearerLinkSendCheck — the generic /admin/communications/sms route inherits the same re-check', async () => {
    wireConsultation({ leadRow: { ...LEAD_ROW, status: 'won', converted_at: new Date('2026-01-01') } });
    const result = await bearerLinkSendCheck(BODY, '9415550100', { trustedCustomerId: null });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/converted or closed/);
  });

  // Pre-push Codex P1: checkConsultationLinkSend validated but never
  // registered the bearer in ctx.bearers, so a verified consultation link
  // skipped BOTH shared bearerLinkSendCheck protections below — the non-US-
  // destination rejection and the customer-owner recovery. Registered now
  // (third `ctx` arg, only when called from bearerLinkSendCheck).
  test('a consultation-only body to a non-US destination is refused — the bearer is registered even though consultation binds by lead phone, not customer ownership', async () => {
    wireConsultation();
    const result = await bearerLinkSendCheck(BODY, '9415550100', { trustedCustomerId: null, usDestination: false });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/US number/);
  });

  test('customer-owner recovery runs for a consultation bearer — exactly one live customer on the number rides back as customerId', async () => {
    wireConsultation();
    mockBuilders.customers = chainBuilder({ rows: [{ id: 'c1' }] });
    expect(await bearerLinkSendCheck(BODY, '9415550100', { trustedCustomerId: null }))
      .toEqual({ ok: true, customerId: 'c1', consultationLeadId: 'lead-1' });
    // Several live customers on the number: never an arbitrary pick.
    wireConsultation();
    mockBuilders.customers = chainBuilder({ rows: [{ id: 'c1' }, { id: 'c2' }] });
    const refusal = await bearerLinkSendCheck(BODY, '9415550100', { trustedCustomerId: null });
    expect(refusal.ok).toBe(false);
    expect(refusal.error).toMatch(/more than one customer/);
    // None on the number (the ordinary case — a not-yet-converted lead): stays a lead.
    wireConsultation();
    mockBuilders.customers = chainBuilder({ rows: [] });
    expect(await bearerLinkSendCheck(BODY, '9415550100', { trustedCustomerId: null })).toEqual({ ok: true, consultationLeadId: 'lead-1' });
  });
});

// GATE_SMS_LINK_WRAP mints kind 'other' /l/<code> wrappers whose target is a
// bearer page (messaging/sms-link-wrap.js). Staff can copy one out of the
// thread into another customer's composer, a scheduled text, a draft or the
// lead sender, so EVERY seam resolves an owned code to its target_url and
// judges it exactly as if the long link had been pasted (expandedRuns). Each
// case below runs the long form and the wrapped form against the SAME data
// and requires the identical verdict.
describe('wrapped /l/ codes are judged by their target (SMS link wrap)', () => {
  const {
    bearerLinkSendCheck, immediateOnlyLinkSendCheck, autopayLinkSendCheck, recheckPrepLinks,
  } = require('../services/composer-customer-links');
  const { hashContractToken } = jest.requireActual('../services/contracts');
  const { resolvePrepSource } = require('../routes/prep-public');
  const PORTAL = 'https://portal.wavespestcontrol.com';
  const PREP = 'b'.repeat(32);
  const SECURE = 'abcDEF123_-xyz789QWERTY';
  const CONTRACT = 'zyxWVU987_-cba321POINTER';
  const STMT = 'f'.repeat(64);
  const PROJECT = `dana-lee-${'f'.repeat(12)}`;
  const OWNER = { id: 'c1', phone: '+1 (941) 555-0100' };
  const SAME = '9415550100';
  const OTHER = '5551234567';

  // A wrapped code + the same page's data: `shortRow` is what short_codes returns.
  function wire({ target, kind = 'other', card = null, contract = null, stmt = null, payer = null, owners = [OWNER] } = {}) {
    isEnabled.mockImplementation((g) => ['payerStatements', 'autopayCustomerSms'].includes(g));
    mockBuilders = {
      short_codes: chainBuilder({ firstRow: target ? { code: 'wrapabc123', kind, target_url: target, expires_at: null } : null }),
      customers: chainBuilder({ firstRow: OWNER, rows: owners }),
      appointment_card_requests: chainBuilder({ firstRow: card, rows: card ? [card] : [] }),
      customer_contracts: chainBuilder({ firstRow: contract }),
      payer_statements: chainBuilder({ firstRow: stmt }),
      payers: chainBuilder({ firstRow: payer }),
      estimates: chainBuilder({ firstRow: null }),
      sms_templates: chainBuilder({ firstRow: { is_active: true } }),
    };
    resolvePrepSource.mockReset().mockResolvedValue({ templateKey: 'prep.flea', customerId: 'c1' });
    loadTemplateByKey.mockReset().mockResolvedValue({ template: { id: 't1' }, activeVersion: { id: 'tv1' } });
    requestCardForAppointment.mockReset().mockResolvedValue({ requested: false, action: 'link_created', reason: 'request_exists', secureUrl: `${PORTAL}/secure/${SECURE}` });
    setupLinkIneligibility.mockReset().mockResolvedValue({ reason: null, customer: { phone: '(941) 555-0100' } });
  }
  const WRAPPED = ['wavespest.co/l/wrapabc123', `${PORTAL}/l/wrapabc123`, 'https://wavespest.co/l/WRAPABC123/'];

  const live = { id: 'k1', customer_id: 'c1', status: 'sent', share_token_expires_at: new Date(Date.now() + 86400e3) };
  const visitCard = { id: 'r1', kind: 'visit', status: 'pending', customer_id: 'c1', scheduled_service_id: 'v1' };
  const cases = [
    { name: 'prep guide', target: `${PORTAL}/prep/${PREP}`, long: `Checklist: portal.wavespestcontrol.com/prep/${PREP}`, label: 'Prep guide', data: {} },
    { name: 'contract signing', target: `${PORTAL}/contract/${CONTRACT}`, long: `Please sign: portal.wavespestcontrol.com/contract/${CONTRACT}`, label: 'Contract signing', data: { contract: live } },
    { name: 'statement pay', target: `${PORTAL}/pay/statement/${STMT}`, long: `Pay here: portal.wavespestcontrol.com/pay/statement/${STMT}`, label: 'Statement pay', data: { stmt: { id: 31, payer_id: 7, status: 'sent' }, payer: { id: 7, ap_phone: '(941) 555-0100' } } },
    { name: 'visit card request', target: `${PORTAL}/secure/${SECURE}`, long: `Secure your visit: portal.wavespestcontrol.com/secure/${SECURE}`, label: 'Card request', data: { card: visitCard } },
    { name: 'project report', target: `${PORTAL}/report/project/${PROJECT}`, long: `Your report: portal.wavespestcontrol.com/report/project/${PROJECT}`, label: 'Project report', data: {} },
  ];

  describe.each(cases)('$name', ({ target, long, label, data }) => {
    test.each(WRAPPED)('immediate-only fence (schedule + draft): %s is present exactly like the long link', async (short) => {
      wire({ target, ...data });
      expect(await immediateOnlyLinkSendCheck(long)).toEqual({ present: true, label });
      expect(await immediateOnlyLinkSendCheck(`See ${short} thanks`)).toEqual({ present: true, label });
    });
  });

  describe.each(cases.filter((c) => c.label !== 'Project report'))('send seam: $name', ({ target, long, label, data }) => {
    test.each(WRAPPED)('send seam to the SAME customer: %s is allowed exactly like the long link', async (short) => {
      wire({ target, ...data });
      const opts = { trustedCustomerId: label === 'Statement pay' ? null : 'c1' };
      const longResult = await bearerLinkSendCheck(long, SAME, opts);
      expect(longResult.ok).toBe(true);
      wire({ target, ...data });
      expect(await bearerLinkSendCheck(`See ${short} thanks`, SAME, opts)).toEqual(longResult);
    });

    test.each(WRAPPED)('send seam to a DIFFERENT customer: %s is refused exactly like the long link', async (short) => {
      wire({ target, ...data });
      const opts = { trustedCustomerId: label === 'Statement pay' ? null : 'c1' };
      const longResult = await bearerLinkSendCheck(long, OTHER, opts);
      expect(longResult.ok).toBe(false);
      wire({ target, ...data });
      expect(await bearerLinkSendCheck(`See ${short} thanks`, OTHER, opts)).toEqual(longResult);
    });
  });

  test('a wrapped project report is treated as a project report at the send seam (refused like the long form, not skipped)', async () => {
    const target = `${PORTAL}/report/project/${PROJECT}`;
    wire({ target });
    mockBuilders.projects = chainBuilder({ firstRow: null });
    const longResult = await bearerLinkSendCheck(`Your report: portal.wavespestcontrol.com/report/project/${PROJECT}`, OTHER, { trustedCustomerId: 'c1' });
    expect(longResult.ok).toBe(false);
    wire({ target });
    mockBuilders.projects = chainBuilder({ firstRow: null });
    expect(await bearerLinkSendCheck('Your report: wavespest.co/l/wrapabc123', OTHER, { trustedCustomerId: 'c1' })).toEqual(longResult);
  });

  test('the in-lock prep re-check resolves a wrapped prep code too', async () => {
    wire({ target: `${PORTAL}/prep/${PREP}` });
    const longResult = await recheckPrepLinks(`Checklist: portal.wavespestcontrol.com/prep/${PREP}`, OTHER, { trustedCustomerId: 'c1' });
    expect(longResult.error).toMatch(/different customer/);
    wire({ target: `${PORTAL}/prep/${PREP}` });
    expect(await recheckPrepLinks('Checklist: wavespest.co/l/wrapabc123', OTHER, { trustedCustomerId: 'c1' })).toEqual(longResult);
    wire({ target: `${PORTAL}/prep/${PREP}` });
    expect((await recheckPrepLinks('Checklist: wavespest.co/l/wrapabc123', SAME, { trustedCustomerId: 'c1' })).ok).toBe(true);
    expect(resolvePrepSource).toHaveBeenCalledWith(PREP);
  });

  test('a wrapped Auto Pay setup link (customer-kind /secure): present, refused for another customer, allowed for the owner — like the long link', async () => {
    const target = `${PORTAL}/secure/${SECURE}`;
    const row = { id: 'r1', kind: 'customer', token: SECURE, status: 'pending', expires_at: new Date(Date.now() + 86400e3), customer_id: 'c1' };
    const long = `Set it up: portal.wavespestcontrol.com/secure/${SECURE}`;
    wire({ target, card: row });
    expect(await autopayLinkSendCheck(long, OTHER)).toMatchObject({ present: true, ok: false, error: expect.stringMatching(/different customer/) });
    wire({ target, card: row });
    expect(await autopayLinkSendCheck('Set it up: wavespest.co/l/wrapabc123', OTHER)).toMatchObject({ present: true, ok: false, error: expect.stringMatching(/different customer/) });
    wire({ target, card: row });
    expect(await autopayLinkSendCheck('Set it up: wavespest.co/l/wrapabc123', SAME, { trustedCustomerId: 'c1' })).toEqual({ present: true, ok: true, tokens: [SECURE] });
    // Scheduled / draft: presence alone refuses, wrapped or not.
    wire({ target, card: row });
    expect((await autopayLinkSendCheck('Set it up: wavespest.co/l/wrapabc123', null)).present).toBe(true);
    // An expired setup link refuses the same way through the wrapper.
    wire({ target, card: { ...row, expires_at: new Date(Date.now() - 1000) } });
    expect((await autopayLinkSendCheck('Set it up: wavespest.co/l/wrapabc123', SAME, { trustedCustomerId: 'c1' })).error).toMatch(/expired or no longer live/);
  });

  test('a wrapped contract whose signing link has since rotated refuses at the send, like the long form (expiry / eligibility come along)', async () => {
    wire({ target: `${PORTAL}/contract/${CONTRACT}`, contract: null });
    const longResult = await bearerLinkSendCheck(`Please sign: portal.wavespestcontrol.com/contract/${CONTRACT}`, SAME, { trustedCustomerId: 'c1' });
    expect(longResult.error).toMatch(/expired or no longer live/);
    wire({ target: `${PORTAL}/contract/${CONTRACT}`, contract: null });
    expect(await bearerLinkSendCheck('Please sign: wavespest.co/l/wrapabc123', SAME, { trustedCustomerId: 'c1' })).toEqual(longResult);
    expect(mockBuilders.customer_contracts.where).toHaveBeenCalledWith({ share_token_hash: hashContractToken(CONTRACT) });
  });

  test('unresolvable / non-bearer codes behave as before: an unknown code, an estimate target and a foreign-host target add nothing', async () => {
    wire({ target: null });
    expect(await immediateOnlyLinkSendCheck('See wavespest.co/l/unknowncode1')).toEqual({ present: false });
    expect(await bearerLinkSendCheck('See wavespest.co/l/unknowncode1', OTHER, { trustedCustomerId: 'c1' })).toEqual({ ok: true });
    wire({ target: `${PORTAL}/estimate/${'e'.repeat(24)}` });
    expect(await immediateOnlyLinkSendCheck('See wavespest.co/l/wrapabc123')).toEqual({ present: false });
    expect(await bearerLinkSendCheck('See wavespest.co/l/wrapabc123', OTHER, { trustedCustomerId: 'c1' })).toEqual({ ok: true });
    wire({ target: `https://evil.example/prep/${PREP}` });
    expect(await immediateOnlyLinkSendCheck('See wavespest.co/l/wrapabc123')).toEqual({ present: false });
    expect(resolvePrepSource).not.toHaveBeenCalled();
  });

  describe('in-place expansion: the wrapper is replaced by its target in the wrapper\'s own form (GH Codex #5332 r4)', () => {
    const WRAP = 'wavespest.co/l/wrapabc123';
    const line = (name, link) => `Your prep checklist for the upcoming ${name} is here: ${link}`;

    test('a wrapped prep line whose guide name no longer matches the page is refused; the matching name is allowed', async () => {
      const target = `${PORTAL}/prep/${PREP}`;
      wire({ target });
      const long = await bearerLinkSendCheck(line('Rodent Service', `portal.wavespestcontrol.com/prep/${PREP}`), SAME, { trustedCustomerId: 'c1' });
      expect(long.error).toMatch(/names Rodent Service but the page now shows the Flea Treatment guide/);
      wire({ target });
      expect(await bearerLinkSendCheck(line('Rodent Service', WRAP), SAME, { trustedCustomerId: 'c1' })).toEqual(long);
      wire({ target });
      expect((await bearerLinkSendCheck(line('Flea Treatment', WRAP), SAME, { trustedCustomerId: 'c1' })).ok).toBe(true);
      // The in-lock re-check reads the same expanded body.
      wire({ target });
      expect((await recheckPrepLinks(line('Rodent Service', WRAP), SAME, { trustedCustomerId: 'c1' })).error).toMatch(/names Rodent Service/);
    });

    test('an http:// wrapper aimed at a bearer is refused like a raw http:// link; https and scheme-less wrappers behave like their long forms', async () => {
      const target = `${PORTAL}/prep/${PREP}`;
      const cases = [
        [`http://${WRAP}`, `http://portal.wavespestcontrol.com/prep/${PREP}`],
        [`https://${WRAP}`, `https://portal.wavespestcontrol.com/prep/${PREP}`],
        [WRAP, `portal.wavespestcontrol.com/prep/${PREP}`],
      ];
      for (const [wrapped, long] of cases) {
        wire({ target });
        const longResult = await bearerLinkSendCheck(`See ${long}`, SAME, { trustedCustomerId: 'c1' });
        wire({ target });
        expect(await bearerLinkSendCheck(`See ${wrapped}`, SAME, { trustedCustomerId: 'c1' })).toEqual(longResult);
        expect(longResult.ok).toBe(!long.startsWith('http://'));
      }
      // Contract bearer through an http:// wrapper: refused as well.
      wire({ target: `${PORTAL}/contract/${CONTRACT}`, contract: live });
      expect((await bearerLinkSendCheck('Sign: http://wavespest.co/l/wrapabc123', SAME, { trustedCustomerId: 'c1' })).ok).toBe(false);
    });
  });

  describe('adjacent portal URLs are separate links (GH Codex #5332 r4 P2)', () => {
    const { ownedPortalLinkSpans } = require('../services/composer-customer-links');
    const A = `portal.wavespestcontrol.com/prep/${'a'.repeat(32)}`;
    const B = `portal.wavespestcontrol.com/pay/statement/${'b'.repeat(64)}`;
    test.each([[','], [';'], ['),'], ['),('], ['!'], ['|'], ['*'], ['^'], ['"'], ["'"], ['>'], ['\\']])('"%s" between two URLs gives two spans, not one', (glue) => {
      const body = `x ${A}${glue}${B} y`;
      const spans = ownedPortalLinkSpans(body);
      expect(spans).toHaveLength(2);
      expect(body.slice(spans[0].start, spans[0].end)).toBe(A);
      expect(body.slice(spans[1].start, spans[1].end)).toBe(B);
      expect(spans.map((s) => s.family)).toEqual(['prep', 'pay']);
    });
    test('characters that continue a URL never split it (query/path stay inside the link)', () => {
      for (const glue of ['?next=', '&to=', '/', '=', ':', '@', '+']) {
        const body = `${A}${glue}${B}`;
        const spans = ownedPortalLinkSpans(body);
        expect(spans).toHaveLength(1);
        expect(spans[0].start).toBe(0);
      }
    });
    test('a single URL, and a foreign URL carrying an owned one, are unchanged', () => {
      expect(ownedPortalLinkSpans(`see ${A}.`)).toHaveLength(1);
      expect(ownedPortalLinkSpans(`https://evil.example/?next=,${A}`)).toEqual([]);
      expect(ownedPortalLinkSpans(`evil.example/x,${A}`)).toEqual([]);
    });
    test('the send-check runs see adjacent wrapped links as separate runs (each judged)', async () => {
      wire({ target: `${PORTAL}/prep/${'b'.repeat(32)}` });
      expect(await immediateOnlyLinkSendCheck('a wavespest.co/l/wrapabc123;wavespest.co/l/wrapabc123')).toEqual({ present: true, label: 'Prep guide' });
      wire({ target: `${PORTAL}/prep/${'b'.repeat(32)}` });
      expect(await immediateOnlyLinkSendCheck('(wavespest.co/l/wrapabc123),wavespest.co/l/wrapabc123')).toEqual({ present: true, label: 'Prep guide' });
    });
  });

  test('the kind column never hides a bearer target: a code labelled with a protected kind but aiming at a prep page is judged as a prep page too', async () => {
    wire({ target: `${PORTAL}/prep/${PREP}`, kind: 'receipt' });
    expect(await immediateOnlyLinkSendCheck('See wavespest.co/l/wrapabc123')).toMatchObject({ present: true });
    wire({ target: `${PORTAL}/prep/${PREP}`, kind: 'service_report' });
    expect((await bearerLinkSendCheck('See wavespest.co/l/wrapabc123', OTHER, { trustedCustomerId: 'c1' })).ok).toBe(false);
  });
});

// Read-only presence of the composer-only kinds (the IB's send guard runs this
// at proposal time, before any card): detection by path shape, one read of
// appointment_card_requests to tell a visit card request from an Auto Pay
// link, and never the card funnel (Codex r3 on #6266 P1).
describe('composerOnlyLinkPresence', () => {
  test('detects contract, prep, statement and project-report links without touching the funnel', async () => {
    mockBuilders = {};
    const body = [
      'Sign here: portal.wavespestcontrol.com/contract/AbCdEfGhIjKlMnOpQrSt',
      'prep: portal.wavespestcontrol.com/prep/0123456789abcdef0123456789abcdef',
      `statement: portal.wavespestcontrol.com/pay/statement/${'a'.repeat(64)}`,
      'report: portal.wavespestcontrol.com/report/project/pat-abc123def456',
    ].join(' ');
    const out = await composerOnlyLinkPresence(body);
    expect(out.present).toBe(true);
    expect(out.kinds.sort()).toEqual(['contract', 'prep_guide', 'project_report', 'statement']);
    expect(requestCardForAppointment).not.toHaveBeenCalled();
  });

  test('a /secure link is a card request only when its row is the visit lane; plain text and Auto Pay links are not present', async () => {
    mockBuilders = { appointment_card_requests: chainBuilder({ firstRow: { kind: 'visit' } }) };
    const visit = await composerOnlyLinkPresence('Secure your visit: portal.wavespestcontrol.com/secure/AbCdEfGhIjKlMnOpQrStUv');
    expect(visit).toEqual({ present: true, kinds: ['card_request'] });
    expect(requestCardForAppointment).not.toHaveBeenCalled();

    mockBuilders = { appointment_card_requests: chainBuilder({ firstRow: { kind: 'customer' } }) };
    const autopay = await composerOnlyLinkPresence('Set up Auto Pay: portal.wavespestcontrol.com/secure/AbCdEfGhIjKlMnOpQrStUv');
    expect(autopay).toEqual({ present: false, kinds: [] });

    mockBuilders = {};
    mockDb.mockClear();
    expect(await composerOnlyLinkPresence('Running 15 minutes late, sorry!')).toEqual({ present: false, kinds: [] });
    expect(mockDb).not.toHaveBeenCalledWith('appointment_card_requests');
  });

  test('includeVerifyOnly also flags appointment, report and receipt links (an email reply may carry none)', async () => {
    mockBuilders = {};
    const body = 'Visit: portal.wavespestcontrol.com/appointment/AbCdEfGhIjKlMnOpQrSt report: portal.wavespestcontrol.com/report/AbCdEfGhIjKlMnOpQrSt receipt: portal.wavespestcontrol.com/receipt/AbCdEfGhIjKlMnOpQrSt';
    expect(await composerOnlyLinkPresence(body)).toEqual({ present: false, kinds: [] });
    const flagged = await composerOnlyLinkPresence(body, { includeVerifyOnly: true });
    expect(flagged.present).toBe(true);
    expect(flagged.kinds.sort()).toEqual(['appointment', 'portal_link', 'receipt', 'service_report']);
    expect(requestCardForAppointment).not.toHaveBeenCalled();
    // Any owned portal link, an unresolvable short code included, is flagged for that sender.
    expect(await composerOnlyLinkPresence('Pay here: portal.wavespestcontrol.com/l/zz99zz', { includeVerifyOnly: true })).toEqual({ present: true, kinds: ['portal_link'] });
    expect(await composerOnlyLinkPresence('Pay here: portal.wavespestcontrol.com/l/zz99zz')).toEqual({ present: false, kinds: [] });
    expect(await composerOnlyLinkPresence('See you Tuesday!', { includeVerifyOnly: true })).toEqual({ present: false, kinds: [] });
  });

  test('a third-party URL with a protected-looking path is nobody\'s bearer', async () => {
    mockBuilders = {};
    const body = 'See https://example.com/contract/AbCdEfGhIjKlMnOpQrSt and https://example.com/l/abc and https://example.com/secure/AbCdEfGhIjKlMnOpQrStUv';
    expect(await composerOnlyLinkPresence(body)).toEqual({ present: false, kinds: [] });
    expect(await composerOnlyLinkPresence(body, { includeVerifyOnly: true })).toEqual({ present: false, kinds: [] });
    expect(mockDb).not.toHaveBeenCalledWith('appointment_card_requests');
  });
});

// An owned-host link nested in a foreign URL's path, query or fragment reads as
// ONE foreign-host run everywhere else; this surfaces each as its own run.
describe('nestedOwnedLinkRuns', () => {
  const T = 'AbCdEfGhIjKlMnOpQrSt';
  const OWNED = `portal.wavespestcontrol.com/receipt/${T}`;

  test.each([
    ['raw in the query', `https://evil.example/?next=https://portal.wavespestcontrol.com/receipt/${T}`],
    ['single-encoded', `https://evil.example/?next=https%3A%2F%2Fportal.wavespestcontrol.com%2Freceipt%2F${T}`],
    ['double-encoded', `https://evil.example/?next=https%253A%252F%252Fportal.wavespestcontrol.com%252Freceipt%252F${T}`],
    ['triple-encoded', `https://evil.example/?next=https%25253A%25252F%25252Fportal.wavespestcontrol.com%25252Freceipt%25252F${T}`],
    ['in a fragment', `https://evil.example/#https://portal.wavespestcontrol.com/receipt/${T}`],
    ['in a path segment', `https://evil.example/go/portal.wavespestcontrol.com/receipt/${T}`],
    ['backslashed', `https://evil.example/?next=portal.wavespestcontrol.com\\receipt\\${T}`],
    ['mixed case host', `https://evil.example/?next=HTTPS://Portal.WavesPestControl.com/receipt/${T}`],
    // IDNA: a browser reads these stops as a dot and full-width letters as ASCII.
    ['with ideographic full stops', `https://evil.example/?next=https://portal\u3002wavespestcontrol\u3002com/receipt/${T}`],
    ['with full-width full stops', `https://evil.example/?next=https://portal\uFF0Ewavespestcontrol\uFF0Ecom/receipt/${T}`],
    ['with half-width ideographic stops', `https://evil.example/?next=portal\uFF61wavespestcontrol\uFF61com/receipt/${T}`],
    ['with a percent-encoded ideographic stop', `https://evil.example/?next=portal%E3%80%82wavespestcontrol%E3%80%82com/receipt/${T}`],
    ['with full-width letters', `https://evil.example/?next=\uFF50ortal.wavespestcontrol.com/receipt/${T}`],
    // IDNA drops these: the host still opens the portal.
    ['with a soft hyphen in the host', `https://evil.example/?next=port\u00ADal.wavespestcontrol.com/receipt/${T}`],
    ['with a zero-width space in the host', `https://evil.example/?next=portal.waves\u200Bpestcontrol.com/receipt/${T}`],
    ['with a zero-width joiner and a word joiner', `https://evil.example/?next=por\u200Dtal.wavespestcontrol\u2060.com/receipt/${T}`],
    ['with a variation selector and a BOM', `https://evil.example/?next=portal\uFE0F.wavespestcontrol.c\uFEFFom/receipt/${T}`],
    ['with a percent-encoded soft hyphen', `https://evil.example/?next=port%C2%ADal.wavespestcontrol.com/receipt/${T}`],
    // The URL parser drops TAB, CR and LF: encoded, doubly encoded, or left raw in a text the email path has not split.
    ['with a percent-encoded tab in the host', `https://evil.example/?next=https://port%09al.wavespestcontrol.com/receipt/${T}`],
    ['with a percent-encoded newline in the host', `https://evil.example/?next=https://port%0Aal.wavespestcontrol.com/receipt/${T}`],
    ['with a percent-encoded carriage return in the host', `https://evil.example/?next=https://portal.waves%0Dpestcontrol.com/receipt/${T}`],
    ['with a double-encoded tab in the host', `https://evil.example/?next=https://port%2509al.wavespestcontrol.com/receipt/${T}`],
    ['with a raw tab in the host', `https://evil.example/?next=https://port\tal.wavespestcontrol.com/receipt/${T}`],
    ['with a raw newline in the host', `https://evil.example/?next=https://portal.wavespestcontrol.com\n/receipt/${T}`],
  ])('finds the owned link nested %s', (_label, text) => {
    expect(nestedOwnedLinkRuns(text).map((run) => run.replace(/\\/g, '/').toLowerCase())).toContain(OWNED.toLowerCase());
  });

  // Decoded until stable, scanning every pass: a link encoded N times is found for any N within the cap.
  test.each([[4], [5], [8], [12]])('finds an owned link nested and percent-encoded %i times', (times) => {
    let link = `https://portal.wavespestcontrol.com/receipt/${T}`;
    for (let i = 0; i < times; i += 1) link = link.replace(/%/g, '%25').replace(/:/g, '%3A').replace(/\//g, '%2F');
    const text = `https://evil.example/?next=${link}`;
    expect(nestedOwnedLinkRuns(text).map((run) => run.toLowerCase())).toContain(OWNED.toLowerCase());
    expect(linkTextUnstable(text)).toBe(false);
    expect(wrappedOwnedLinkIn(text)).toBe(true);
  });

  test('a token still decoding after the cap is reported unstable and refused as wrapped; ordinary escapes are stable', () => {
    let link = `https://portal.wavespestcontrol.com/receipt/${T}`;
    for (let i = 0; i < 14; i += 1) link = link.replace(/%/g, '%25').replace(/:/g, '%3A').replace(/\//g, '%2F');
    const text = `https://evil.example/?next=${link}`;
    expect(linkTextUnstable(`See ${text} thanks`)).toBe(true);
    expect(wrappedOwnedLinkIn(text)).toBe(true);
    for (const plain of ['https://example.com/a%20b', 'https://example.com/?q=100%25', 'https://example.com/?r=x%2520y', 'no links here', '']) {
      expect(linkTextUnstable(plain)).toBe(false);
    }
  });

  test('finds the branded short host too, and a fully-qualified (trailing dot) portal host', () => {
    expect(nestedOwnedLinkRuns('https://evil.example/?u=https%3A%2F%2Fwavespest.co%2Fl%2Fab12cd')).toContain('wavespest.co/l/ab12cd');
    expect(nestedOwnedLinkRuns('https://evil.example/?u=https://portal.wavespestcontrol.com./receipt/x1')).toContain('portal.wavespestcontrol.com./receipt/x1');
  });

  test('a malformed percent escape is tolerated; a foreign URL with no owned host, and look-alike hosts, yield nothing', () => {
    expect(nestedOwnedLinkRuns('https://evil.example/?a=100%&b=%E0%A4%A&n=https://portal.wavespestcontrol.com/pay/x1')).toContain('portal.wavespestcontrol.com/pay/x1');
    expect(nestedOwnedLinkRuns('https://evil.example/?next=https%3A%2F%2Fother.example%2Fpage#frag')).toEqual([]);
    expect(nestedOwnedLinkRuns('https://evil.example/?u=https://portal.wavespestcontrol.com.evil.example/pay/x1')).toEqual([]);
    expect(nestedOwnedLinkRuns('https://evil.example/?u=https://evilportal.wavespestcontrol.com/pay/x1 and https://x.portal.wavespestcontrol.com/pay/x1')).toEqual([]);
    expect(nestedOwnedLinkRuns('Thanks, see you Tuesday.')).toEqual([]);
    expect(nestedOwnedLinkRuns(null)).toEqual([]);
  });
});

// A body may carry an owned-host link only as itself: it must parse, as a
// browser would, to an owned host with no userinfo and no owned link nested in
// its path, query or fragment.
test('wrappedOwnedLinkIn: an IDNA-variant portal host inside a foreign URL is wrapped; as the link itself it is the portal', () => {
  const { wrappedOwnedLinkIn } = require('../services/composer-customer-links');
  expect(wrappedOwnedLinkIn('See https://evil.example/?next=https://portal\u3002wavespestcontrol\u3002com/pay/tok')).toBe(true);
  expect(wrappedOwnedLinkIn('Pay: https://portal\u3002wavespestcontrol\u3002com/pay/tok')).toBe(false);
});

describe('wrappedOwnedLinkIn', () => {
  const T = 'AbCdEfGhIjKlMnOpQrSt';

  // Bodies split on whitespace before a token is scanned: the ENCODED tab / newline forms stay inside one token and are refused.
  test.each([
    ['%09', 'port%09al'], ['%0A', 'port%0Aal'], ['%0D', 'por%0Dtal'], ['a double-encoded %2509', 'port%2509al'],
  ])('a portal host broken by %s inside a foreign URL is wrapped; as the whole link it does not parse and is refused', (_label, host) => {
    expect(wrappedOwnedLinkIn(`See https://evil.example/?next=https://${host}.wavespestcontrol.com/pay/${T} ok`)).toBe(true);
    expect(wrappedOwnedLinkIn(`Pay: https://${host}.wavespestcontrol.com/pay/${T}`)).toBe(true);
    expect(linkTextUnstable(`See https://evil.example/?next=https://${host}.wavespestcontrol.com/pay/${T}`)).toBe(false);
  });

  test.each([
    ['owned link in the userinfo of a foreign host', `https://portal.wavespestcontrol.com%2Fpay%2F${T}@evil.example/`],
    ['the same with the @ percent-encoded', `https://portal.wavespestcontrol.com%2Fpay%2F${T}%40evil.example/`],
    ['the same double-encoded', `https://portal.wavespestcontrol.com%252Fpay%252F${T}%2540evil.example/`],
    ['a backslash before the real foreign host', `https://evil.example\\@portal.wavespestcontrol.com/pay/${T}`],
    ['raw in a foreign query', `https://evil.example/?next=https://portal.wavespestcontrol.com/pay/${T}`],
    ['encoded in a foreign query', `https://evil.example/?next=https%3A%2F%2Fportal.wavespestcontrol.com%2Fpay%2F${T}`],
    ['in a foreign fragment', `https://evil.example/#portal.wavespestcontrol.com/pay/${T}`],
    ['in a foreign path', `https://evil.example/portal.wavespestcontrol.com/pay/${T}`],
    ['in an owned URL\'s query', `https://portal.wavespestcontrol.com/pay/${T}?next=https://portal.wavespestcontrol.com/pay/${T}`],
    ['in an owned URL\'s encoded query', `https://portal.wavespestcontrol.com/pay/${T}?next=https%3A%2F%2Fwavespest.co%2Fl%2Fab12cd`],
    ['two owned links glued with a comma', `portal.wavespestcontrol.com/pay/${T},portal.wavespestcontrol.com/pay/${T}`],
    ['a token that does not parse', `https://portal.wavespestcontrol.com:99999999/pay/${T}`],
    ['a non-http scheme', `ftp://portal.wavespestcontrol.com/pay/${T}`],
  ])('refuses %s', (_label, link) => {
    expect(wrappedOwnedLinkIn(`Pay here: ${link} thanks`)).toBe(true);
  });

  test.each([
    ['bare', `portal.wavespestcontrol.com/pay/${T}`],
    ['with a scheme', `https://portal.wavespestcontrol.com/pay/${T}`],
    ['mixed case host', `HTTPS://Portal.WavesPestControl.com/pay/${T}`],
    ['in brackets', `[portal.wavespestcontrol.com/pay/${T}]`],
    ['in parentheses', `(portal.wavespestcontrol.com/pay/${T})`],
    ['with a trailing period', `portal.wavespestcontrol.com/pay/${T}.`],
    ['with a trailing slash and a query of its own', `portal.wavespestcontrol.com/pay/${T}/?ref=sms`],
    ['the FQDN form', `https://portal.wavespestcontrol.com./pay/${T}`],
    ['the branded short host', 'wavespest.co/l/ab12cd'],
    ['the bare portal home page', 'portal.wavespestcontrol.com'],
  ])('allows an owned link that is just itself: %s', (_label, link) => {
    expect(wrappedOwnedLinkIn(`Pay here: ${link} thanks`)).toBe(false);
  });

  test('foreign URLs and look-alike hosts carry no owned link, so there is nothing wrapped', () => {
    expect(wrappedOwnedLinkIn('See https://evil.example/page?x=1 and https://other.example/pay/x')).toBe(false);
    expect(wrappedOwnedLinkIn(`https://portal.wavespestcontrol.com.evil.example/pay/${T}`)).toBe(false);
    expect(wrappedOwnedLinkIn(`https://x.portal.wavespestcontrol.com/pay/${T}`)).toBe(false);
    expect(wrappedOwnedLinkIn(`https://evilportal.wavespestcontrol.com/pay/${T}`)).toBe(false);
    expect(wrappedOwnedLinkIn('Running late, sorry!')).toBe(false);
    expect(wrappedOwnedLinkIn('')).toBe(false);
    expect(wrappedOwnedLinkIn(null)).toBe(false);
  });

  test('the userinfo form is also surfaced to the email-phase presence check (an email reply is refused)', async () => {
    mockBuilders = {};
    const link = `https://portal.wavespestcontrol.com%2Fpay%2F${T}@evil.example/`;
    const surfaced = nestedOwnedLinkRuns(link).join(' ');
    expect(surfaced).toContain(`portal.wavespestcontrol.com/pay/${T}`);
    expect((await composerOnlyLinkPresence(`${link} ${surfaced}`, { includeVerifyOnly: true })).present).toBe(true);
  });
});

describe('ownedPortalHosts: every host the portal answers on', () => {
  const { ownedPortalHosts, ownedPortalLinkSpans } = require('../services/composer-customer-links');
  const RAILWAY = 'waves-portal-production.up.railway.app';
  const PREP = `https://${RAILWAY}/prep/${'a'.repeat(32)}`;
  const NAMES = ['PUBLIC_PORTAL_URL', 'PORTAL_URL', 'CLIENT_URL', 'PORTAL_DOMAIN', 'RAILWAY_PUBLIC_DOMAIN', 'RAILWAY_ENVIRONMENT_NAME', 'RAILWAY_ENVIRONMENT', 'RAILWAY_DEPLOYMENT_ID', 'RAILWAY_REPLICA_ID'];
  // The running production deployment (utils/railway-deployment.js isDeployedProduction).
  const asProduction = () => {
    process.env.RAILWAY_ENVIRONMENT_NAME = 'production';
    process.env.RAILWAY_DEPLOYMENT_ID = 'deployment-test';
  };
  let saved;
  beforeEach(() => {
    saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
    for (const name of NAMES) delete process.env[name];
  });
  afterEach(() => {
    for (const name of NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  test('the production deployment adds every host a portal origin value names (its CLIENT_URL keeps the raw Railway host); elsewhere the list is the link-building hosts', () => {
    process.env.CLIENT_URL = `https://${RAILWAY}/`;
    process.env.RAILWAY_PUBLIC_DOMAIN = 'Portal.WavesPestControl.com';
    process.env.PORTAL_DOMAIN = 'not a host';
    expect(ownedPortalHosts()).toEqual(['wavespest.co', 'portal.wavespestcontrol.com']);
    // `railway run` sets the environment name but runs no deployment: still not the production deployment.
    process.env.RAILWAY_ENVIRONMENT_NAME = 'production';
    expect(ownedPortalHosts()).toEqual(['wavespest.co', 'portal.wavespestcontrol.com']);
    asProduction();
    expect(ownedPortalHosts()).toEqual(['wavespest.co', 'portal.wavespestcontrol.com', RAILWAY]);
  });

  test('in production a link on the Railway host is judged like a portal link: the SMS link wrap finds it, and a foreign URL carrying it is refused', () => {
    asProduction();
    expect(ownedPortalLinkSpans(`Prep: ${PREP}`)).toEqual([]);
    expect(wrappedOwnedLinkIn(`See https://evil.example/?next=${PREP}`)).toBe(false);
    process.env.CLIENT_URL = `https://${RAILWAY}`;
    expect(ownedPortalLinkSpans(`Prep: ${PREP}`)).toEqual([expect.objectContaining({ url: PREP, family: 'prep' })]);
    expect(wrappedOwnedLinkIn(`See https://evil.example/?next=${PREP}`)).toBe(true);
    expect(wrappedOwnedLinkIn(`Prep: ${PREP}`)).toBe(false);
    // A look-alike of the Railway host stays foreign.
    expect(ownedPortalLinkSpans(`https://evil-${RAILWAY}/prep/${'a'.repeat(32)}`)).toEqual([]);
  });
});

describe('moving page links: owned by the move\'s customer at every send check (GH Codex security review on #7486)', () => {
  const { bearerLinkSendCheck } = require('../services/composer-customer-links');
  const MOVE_TOKEN = 'ab'.repeat(24);
  const acct = (id, account_id = 'acct') => ({ id, account_id });
  function wireMoving({ move = { id: 'move-1', customer_id: 'c2' }, recipientRows = [acct('c1')], owner = acct('c2'), shortRow = null } = {}) {
    mockBuilders = {
      customer_moves: chainBuilder({ firstRow: move }),
      customers: chainBuilder({ firstRow: owner, rows: recipientRows }),
      short_codes: chainBuilder({ firstRow: shortRow }),
    };
  }
  test('linkOwnersInBody names the move\'s customer, reports an unknown token, and ignores a look-alike host', async () => {
    wireMoving();
    expect(await linkOwnersInBody(`Moving? portal.wavespestcontrol.com/moving/${MOVE_TOKEN}`))
      .toEqual({ owners: [{ kind: 'moving', token: MOVE_TOKEN, customerId: 'c2' }], unresolved: [] });
    expect(mockBuilders.customer_moves.where).toHaveBeenCalledWith({ token: MOVE_TOKEN });
    expect(mockBuilders.customer_moves.whereNot).toHaveBeenCalledWith({ status: 'closed' });
    wireMoving({ move: null });
    expect(await linkOwnersInBody(`Moving? portal.wavespestcontrol.com/moving/${MOVE_TOKEN}`))
      .toEqual({ owners: [], unresolved: [{ kind: 'moving', token: MOVE_TOKEN }] });
    expect(await linkOwnersInBody(`Tips: https://example.com/moving/${MOVE_TOKEN}`)).toEqual({ owners: [], unresolved: [] });
  });

  test('the /sms seam passes a household sibling on the same account, adopts the one live row on the number, and names the move for the sent stamp', async () => {
    wireMoving({ recipientRows: [acct('c1')], owner: acct('c2') });
    expect(await bearerLinkSendCheck(`Moving? portal.wavespestcontrol.com/moving/${MOVE_TOKEN}`, '9415550100', { trustedCustomerId: null }))
      .toEqual({ ok: true, customerId: 'c1', moves: ['move-1'] });
  });

  test('the /sms seam refuses another account\'s moving link, long or short, and an unknown token', async () => {
    wireMoving({ recipientRows: [acct('c1')], owner: acct('c9', 'other-acct'), move: { id: 'move-9', customer_id: 'c9' } });
    expect((await bearerLinkSendCheck(`Moving? portal.wavespestcontrol.com/moving/${MOVE_TOKEN}`, '9415550100', { trustedCustomerId: null })).error)
      .toMatch(/moving link belongs to a different customer/);
    wireMoving({
      recipientRows: [acct('c1')], owner: acct('c9', 'other-acct'), move: { id: 'move-9', customer_id: 'c9' },
      shortRow: { code: 'mv1', kind: 'moving', target_url: `https://portal.wavespestcontrol.com/moving/${MOVE_TOKEN}` },
    });
    expect((await bearerLinkSendCheck('Moving? wavespest.co/l/mv1', '9415550100', { trustedCustomerId: null })).error)
      .toMatch(/moving link belongs to a different customer/);
    wireMoving({ move: null });
    expect((await bearerLinkSendCheck(`Moving? portal.wavespestcontrol.com/moving/${MOVE_TOKEN}`, '9415550100', { trustedCustomerId: null })).error)
      .toMatch(/moving link no longer opens/);
  });

  test('a closed move refuses at the send: the page would answer 404', async () => {
    wireMoving({ move: { id: 'move-1', customer_id: 'c2', status: 'closed' } });
    expect((await bearerLinkSendCheck(`Moving? portal.wavespestcontrol.com/moving/${MOVE_TOKEN}`, '9415550100', { trustedCustomerId: null })).error)
      .toMatch(/moving link no longer opens/);
  });

  test('a live moving token outside a canonical Waves link (foreign host, nested or encoded) is refused (GH Codex security review)', async () => {
    wireMoving();
    expect((await bearerLinkSendCheck(`Moving? https://attacker.example/moving/${MOVE_TOKEN}`, '9415550100', { trustedCustomerId: null })).error)
      .toMatch(/moving link outside the Waves portal address/);
    expect(mockBuilders.customer_moves.whereIn).toHaveBeenCalledWith('token', expect.arrayContaining([MOVE_TOKEN]));
    expect(mockBuilders.customer_moves.whereNot).toHaveBeenCalledWith({ status: 'closed' });
    wireMoving();
    const nested = `https://evil.example/?next=${encodeURIComponent(encodeURIComponent(`https://portal.wavespestcontrol.com/moving/${MOVE_TOKEN}`))}`;
    expect((await bearerLinkSendCheck(`Moving? ${nested}`, '9415550100', { trustedCustomerId: null })).error)
      .toMatch(/moving link outside the Waves portal address/);
  });

  test('a canonical moving link carrying another live token in its query is refused; its own path token is the binder\'s', async () => {
    const OTHER = 'cd'.repeat(24);
    wireMoving();
    expect((await bearerLinkSendCheck(`Moving? portal.wavespestcontrol.com/moving/${MOVE_TOKEN}?shared=${OTHER}`, '9415550100', { trustedCustomerId: null })).error)
      .toMatch(/moving link outside the Waves portal address/);
    expect(mockBuilders.customer_moves.whereIn).toHaveBeenCalledWith('token', [OTHER]);
    // The plain canonical link: its own token is never a stray lookup.
    wireMoving();
    expect(await bearerLinkSendCheck(`Moving? portal.wavespestcontrol.com/moving/${MOVE_TOKEN}`, '9415550100', { trustedCustomerId: null }))
      .toEqual({ ok: true, customerId: 'c1', moves: ['move-1'] });
    expect(mockBuilders.customer_moves.whereIn).not.toHaveBeenCalled();
  });

  test('a look-alike host whose token opens no move is not a Waves link and passes', async () => {
    wireMoving({ move: null });
    expect(await bearerLinkSendCheck(`Tips: https://example.com/moving/${MOVE_TOKEN}`, '9415550100', { trustedCustomerId: null })).toEqual({ ok: true });
  });

  test('the scan is bounded: a body past the SMS size, or a hex run past the candidate cap, is refused before any lookup (GH Codex security review)', async () => {
    wireMoving();
    const padded = `Moving? ${'ab'.repeat(3300)}`;
    expect((await bearerLinkSendCheck(padded, '9415550100', { trustedCustomerId: null })).error).toMatch(/too long to check/);
    expect(mockBuilders.customer_moves.whereIn).not.toHaveBeenCalled();
    wireMoving();
    // 33 chained sha256 digests: one 2,112-char hex run whose 48-char windows are all different.
    const crypto = require('crypto');
    let digest = 'seed';
    const longRun = `Moving? ${Array.from({ length: 33 }, () => { digest = crypto.createHash('sha256').update(digest).digest('hex'); return digest; }).join('')}`;
    expect((await bearerLinkSendCheck(longRun, '9415550100', { trustedCustomerId: null })).error).toMatch(/too long to check/);
    expect(mockBuilders.customer_moves.whereIn).not.toHaveBeenCalled();
  });

});

describe('linkOwnersInBody', () => {
  test('resolves each generated bearer to its customer, owned hosts only, and reports what it cannot match', async () => {
    mockBuilders = {
      scheduled_services: chainBuilder({ firstRow: { customer_id: 'cust-visit' } }),
      customers: chainBuilder({ firstRow: { id: 'cust-reservice' } }),
      invoices: chainBuilder({ firstRow: { customer_id: 'cust-invoice' } }),
      estimates: chainBuilder({ firstRow: null }),
      referral_promoters: chainBuilder({ firstRow: { customer_id: 'cust-referral' } }),
    };
    const body = [
      'move: portal.wavespestcontrol.com/reschedule/AbCdEfGhIjKlMnOpQrSt',
      'again: portal.wavespestcontrol.com/reservice/AbCdEfGhIjKlMnOpQrSt',
      'pay: portal.wavespestcontrol.com/pay/AbCdEfGhIjKlMnOpQrSt',
      'estimate: portal.wavespestcontrol.com/estimate/AbCdEfGhIjKlMnOpQrSt',
      'refer: portal.wavespestcontrol.com/r/WAVES123',
      'not ours: https://example.com/pay/AbCdEfGhIjKlMnOpQrSt',
    ].join(' ');
    const out = await linkOwnersInBody(body);
    expect(out.owners.map((o) => [o.kind, o.customerId])).toEqual([
      ['reschedule', 'cust-visit'], ['reservice', 'cust-reservice'], ['pay', 'cust-invoice'], ['referral', 'cust-referral'],
    ]);
    expect(out.unresolved).toEqual([{ kind: 'estimate', token: 'AbCdEfGhIjKlMnOpQrSt' }]);
    expect(await linkOwnersInBody('See you Tuesday!')).toEqual({ owners: [], unresolved: [] });
  });

  test('a referral link resolves through the public resolver\'s paths: merged-away alias to the surviving promoter, then the legacy customers.referral_code (Codex r7 P2)', async () => {
    const aliasPath = chainBuilder();
    aliasPath.first = jest.fn()
      .mockResolvedValueOnce(null) // no active promoter under this code
      .mockResolvedValueOnce({ merged_into_promoter_id: 'promoter-survivor' })
      .mockResolvedValueOnce({ customer_id: 'cust-survivor' });
    mockBuilders = { referral_promoters: aliasPath, customers: chainBuilder({ firstRow: { id: 'cust-legacy' } }) };
    expect(await linkOwnersInBody('Refer a friend: portal.wavespestcontrol.com/r/WAVES-OLD1'))
      .toEqual({ owners: [{ kind: 'referral', token: 'WAVES-OLD1', customerId: 'cust-survivor' }], unresolved: [] });
    expect(mockDb).not.toHaveBeenCalledWith('customers');

    const legacyPath = chainBuilder({ firstRow: null });
    mockBuilders = { referral_promoters: legacyPath, customers: chainBuilder({ firstRow: { id: 'cust-legacy' } }) };
    expect(await linkOwnersInBody('Refer a friend: portal.wavespestcontrol.com/r/LEGACY42'))
      .toEqual({ owners: [{ kind: 'referral', token: 'LEGACY42', customerId: 'cust-legacy' }], unresolved: [] });

    mockBuilders = { referral_promoters: chainBuilder({ firstRow: null }), customers: chainBuilder({ firstRow: null }) };
    expect(await linkOwnersInBody('Refer a friend: portal.wavespestcontrol.com/r/NOBODY1'))
      .toEqual({ owners: [], unresolved: [{ kind: 'referral', token: 'NOBODY1' }] });
  });

  test('an unpaid invoice short code is judged by its stored /pay target; a code with no row is unresolved', async () => {
    mockBuilders = {
      short_codes: chainBuilder({ firstRow: { code: 'py222', target_url: 'https://portal.wavespestcontrol.com/pay/AbCdEfGhIjKlMnOpQrSt' } }),
      invoices: chainBuilder({ firstRow: { customer_id: 'cust-invoice' } }),
    };
    const out = await linkOwnersInBody('You can view and pay your balance securely here: portal.wavespestcontrol.com/l/py222');
    expect(out).toEqual({ owners: [{ kind: 'pay', token: 'AbCdEfGhIjKlMnOpQrSt', customerId: 'cust-invoice' }], unresolved: [] });
    mockBuilders = { short_codes: chainBuilder({ firstRow: null }) };
    expect(await linkOwnersInBody('Pay here: portal.wavespestcontrol.com/l/gone99')).toEqual({ owners: [], unresolved: [{ kind: 'short_link', token: 'gone99' }] });
  });
});
