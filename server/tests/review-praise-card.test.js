'use strict';

const { countSegments } = require('../services/messaging/segment-counter');
const { normalizeGsmPunctuation } = require('../services/messaging/gsm-normalize');
const mockCap = jest.fn();
jest.mock('../middleware/public-llm-shared-cap', () => ({ consumeSharedDailyCap: (...args) => mockCap(...args) }));
const mockRecipient = jest.fn();
jest.mock('../services/recipient-optin', () => ({ ...jest.requireActual('../services/recipient-optin'), resolveServiceContactSmsRecipient: (...args) => mockRecipient(...args) }));
const Praise = require('../services/review-praise-card');

describe('1-Tap Praise Card templates, pre-screen, classifier cap & copy guard', () => {
  beforeEach(() => {
    mockCap.mockReset().mockResolvedValue({ allowed: true });
    mockRecipient.mockReset().mockResolvedValue({ name: 'Pat Rivera', phone: '+19415550199' });
  });

  test('all 5 static praise templates + 12-char name + server-locked short link fit 1 GSM-7 segment', () => {
    expect(Praise.PRAISE_TEMPLATES).toHaveLength(5);
    const rendered = Praise.renderAllPraiseTemplates('Christopher2');
    for (const tpl of rendered) {
      expect(tpl.body).not.toMatch(/google\s+review/i);
      expect(tpl.body).not.toMatch(/Waves Pest Control/i);
      const check = Praise.validatePraiseApprovalCopy(tpl.body);
      expect({ id: tpl.id, ok: check.ok, error: check.error }).toEqual({ id: tpl.id, ok: true, error: undefined });
      const withLink = normalizeGsmPunctuation(`${check.clean}\n\nhttps://portal.wavespestcontrol.com/l/1234567`);
      const seg = countSegments(withLink);
      expect({ id: tpl.id, encoding: seg.encoding, segments: seg.segmentCount }).toEqual({ id: tpl.id, encoding: 'GSM_7', segments: 1 });
    }
  });

  test('deterministic pre-filter catches real praise and skips courtesy, tapbacks, auto-responders, complaints, and open billing/scheduling questions at $0', () => {
    expect(Praise.preScreenPraiseCandidate("Great job Adam..haven't seen a one.").candidate).toBe(true);
    expect(Praise.preScreenPraiseCandidate('Hi Adam, sure thing, everything was excellent!').candidate).toBe(true);
    expect(Praise.preScreenPraiseCandidate('Hey Adam looks good here no traps popped in or out').candidate).toBe(true);
    expect(Praise.preScreenPraiseCandidate('The roaches are gone, great job!').candidate).toBe(true);
    expect(Praise.preScreenPraiseCandidate('No more fleas, everything looks great!').candidate).toBe(true);

    // Must skip at $0 without calling the LLM:
    expect(Praise.preScreenPraiseCandidate('Thanks!').reason).toBe('too_short');
    expect(Praise.preScreenPraiseCandidate('Sounds good, thank you').reason).toBe('no_praise_signal');
    expect(Praise.preScreenPraiseCandidate('Liked “I would also highly recommend moving the potted plants”').reason).toBe('tapback_reaction');
    expect(Praise.preScreenPraiseCandidate('Thank you for reaching out. Operations hours are Monday through Friday, 9 AM to 5 PM EST.').reason).toBe('auto_responder');
    expect(Praise.preScreenPraiseCandidate('The ants just disappeared so it seems very effective. I did want to ask you about the cost, quote was $135 and bill was $220.').reason).toBe('open_billing_or_schedule');
    expect(Praise.preScreenPraiseCandidate('Thank you so much for coming out, can you reschedule Tuesday to Thursday?').reason).toBe('open_billing_or_schedule');
    expect(Praise.preScreenPraiseCandidate('Still seeing ants in the kitchen, not working at all').reason).toBe('complaint_or_issue');
  });

  test('Haiku classifier enforces 50 calls/ET day hard cap and rejects praise when has_open_question is true', async () => {
    const mockModel = jest.fn(async () => ({
      parsed: { is_praise: true, has_open_question: false, reason: 'genuine praise' },
    }));
    const good = await Praise.classifyInboundPraise({ body: "Great job Adam..haven't seen a one.", invokeModel: mockModel });
    expect(good).toMatchObject({ isPraise: true, usedModel: true });

    const withQuestion = await Praise.classifyInboundPraise({
      body: 'Everything was excellent, thank you so much for coming out!',
      invokeModel: async () => ({ parsed: { is_praise: true, has_open_question: true, reason: 'asks question' } }),
    });
    expect(withQuestion.isPraise).toBe(false);

    // The count lives in the database, so a restart does not hand out 50 more; unreadable = no paid call.
    expect(mockCap).toHaveBeenCalledWith({ bucket: 'review-praise-classifier', defaultMax: 50, failClosed: true });
    mockCap.mockResolvedValue({ allowed: false });
    const callsBeforeCap = mockModel.mock.calls.length;
    const capped = await Praise.classifyInboundPraise({ body: "Great job Adam..haven't seen a one.", invokeModel: mockModel });
    expect(capped).toMatchObject({ isPraise: false, reason: 'daily_cap_reached', usedModel: false });
    expect(mockModel.mock.calls.length).toBe(callsBeforeCap);
  });

  test('validatePraiseApprovalCopy strips pasted URLs, blocks Google review/discount copy, and enforces 1-segment GSM-7 cap', () => {
    const stripped = Praise.validatePraiseApprovalCopy('So glad it helped, Pat! https://evil.example/x Mind sharing how it went?');
    expect(stripped.ok).toBe(true);
    expect(stripped.clean).not.toContain('http');

    for (const link of ['So glad it helped! See evil.example.com for more', 'So glad it helped, Pat! {review_url} thanks', 'So glad {tech} could help you out today!']) {
      expect({ link, ok: Praise.validatePraiseApprovalCopy(link).ok }).toEqual({ link, ok: false });
    }
    expect(Praise.validatePraiseApprovalCopy('So glad it helped.Mind sharing how it went?').ok).toBe(true);
    expect(Praise.validatePraiseApprovalCopy('Mind leaving us a 5-star Google review?').ok).toBe(false);
    expect(Praise.validatePraiseApprovalCopy('We will give you a $20 discount if you leave a review!').ok).toBe(false);
    expect(Praise.validatePraiseApprovalCopy('A'.repeat(130)).ok).toBe(false);
  });

  test('handleInboundSmsForPraise is a strict no-op when GATE_REVIEW_PRAISE_CARD is off', async () => {
    const res = await Praise.handleInboundSmsForPraise({
      customer: { id: 'c1', first_name: 'Pat' },
      smsLogId: 'sms-1',
      body: "Great job Adam..haven't seen a one.",
      env: {},
    });
    expect(res).toEqual({ created: false, reason: 'gate_off' });
  });

  test('handleInboundSmsForPraise builds a valid composeAdminAlert spec with action and /admin/communications?thread= link', async () => {
    const alertCompose = require('../services/admin-alert-compose');
    const ReviewService = require('../services/review-request');
    const gateSpy = jest.spyOn(ReviewService, 'checkUnscheduledAskGates').mockResolvedValue({ allowed: true });
    const captured = [];
    const raiseSpy = jest.spyOn(alertCompose, 'raiseAdminAlert').mockImplementation(async (cat, spec, opts) => {
      const composed = alertCompose.composeAdminAlert(spec);
      captured.push({ cat, spec, opts, composed });
      return { id: 'alert-new' };
    });
    const fakeDb = (table) => {
      const chain = {
        where: () => chain,
        whereRaw: () => chain,
        whereIn: () => chain,
        whereNull: () => chain,
        whereNotNull: () => chain,
        andWhere: () => chain,
        first: async () => (table === 'sms_log' ? { from_phone: '(941) 555-0199' } : null),
      };
      return chain;
    };
    try {
      const res = await Praise.handleInboundSmsForPraise({
        db: fakeDb,
        customer: { id: 'cust-42', first_name: 'Pat', last_name: 'Rivera', phone: '+19415550199' },
        smsLogId: 'sms-42',
        body: "Great job Adam..haven't seen a one.",
        invokeModel: async () => ({ parsed: { is_praise: true, has_open_question: false, reason: 'praise' } }),
        env: { GATE_REVIEW_PRAISE_CARD: 'true' },
      });
      expect(res.created).toBe(true);
      expect(gateSpy).toHaveBeenCalledWith('cust-42', { isAsk: true, allowActiveSequence: true });
      expect(captured).toHaveLength(1);
      expect(captured[0].spec.action).toBe('send review link to Pat');
      expect(captured[0].spec.link).toBe('/admin/communications?thread=cust-42');
      expect(captured[0].opts.bannerKind).toBe('review_praise_card');
      expect(captured[0].composed.headline).toBe('Comms — send review link to Pat');
    } finally {
      raiseSpy.mockRestore();
      gateSpy.mockRestore();
    }
  });

  test('approvePraiseCard enforces shared cap/cooldown via sendGatedAsk, claims atomically, calls stopReviewSequence for active+deferred enrollments, handles deferred queued sends, and rejects expired cards', async () => {
    const ReviewService = require('../services/review-request');
    const gateSpy = jest.spyOn(ReviewService, 'checkUnscheduledAskGates').mockResolvedValue({ allowed: true });
    const sendSpy = jest.spyOn(ReviewService, 'sendGatedAsk');
    const stopSpy = jest.spyOn(ReviewService, 'stopReviewSequence').mockResolvedValue({ stopped: true });
    const alertUpdates = [];
    const makeDb = (alertRow, { claimRows = 1 } = {}) => (table) => {
      let checkingDone = false;
      const chain = {
        where: (arg) => { if (typeof arg === 'function') arg(chain); return chain; },
        orWhere: (arg) => { if (typeof arg === 'function') arg(chain); return chain; },
        whereIn: (col) => { if (col === 'resolution') checkingDone = true; return chain; },
        whereRaw: () => chain,
        whereNull: () => chain,
        whereNotNull: () => chain,
        andWhere: () => chain,
        first: async () => {
          if (table === 'notifications') return checkingDone ? null : alertRow;
          if (table === 'sms_log') return { from_phone: '9415550199' };
          if (table === 'customers') return { id: 'cust-7', first_name: 'Pat', phone: '+19415550199', has_left_google_review: false };
          return null;
        },
        select: async () => (table === 'review_sequences' ? [{ id: 'seq-active' }, { id: 'seq-deferred' }] : []),
        update: async (patch) => {
          if (table === 'notifications') {
            alertUpdates.push(patch);
            return patch.resolution === 'praise_claiming' ? claimRows : 1;
          }
          return 1;
        },
      };
      return chain;
    };

    try {
      // 1. Expired card is rejected with 410 before sending
      const expired = await Praise.approvePraiseCard({
        db: makeDb({ id: 'a-exp', metadata: { customerId: 'cust-7', expiresAt: '2026-12-17T00:00:00Z' } }),
        alertId: 'a-exp',
        now: new Date('2026-12-18T12:00:00Z'),
      });
      expect(expired).toEqual({ statusCode: 410, error: 'Praise card has expired.' });
      expect(sendSpy).not.toHaveBeenCalled();

      // 2. Shared 3-in-180d cap / 30d cooldown blocks approval cleanly
      gateSpy.mockResolvedValueOnce({ allowed: false, outcome: 'at_cap' });
      const capped = await Praise.approvePraiseCard({
        db: makeDb({ id: 'a-cap', metadata: { customerId: 'cust-7', firstName: 'Pat', expiresAt: '2026-12-20T00:00:00Z' } }),
        alertId: 'a-cap',
        now: new Date('2026-12-18T12:00:00Z'),
      });
      expect(capped).toEqual({ statusCode: 409, error: 'Cannot send praise review ask (at_cap).' });
      expect(sendSpy).not.toHaveBeenCalled();

      // 3. Already-claimed card (race loser) returns 409 without sending
      const raceLoser = await Praise.approvePraiseCard({
        db: makeDb({ id: 'a-race', metadata: { customerId: 'cust-7', firstName: 'Pat', expiresAt: '2026-12-20T00:00:00Z' } }, { claimRows: 0 }),
        alertId: 'a-race',
        now: new Date('2026-12-18T12:00:00Z'),
      });
      expect(raceLoser).toEqual({ statusCode: 409, error: 'Praise card was already claimed.' });
      expect(sendSpy).not.toHaveBeenCalled();

      // 4. Live send calls sendGatedAsk with allowActiveSequence + body + skipLegacyFollowup, and stops active+deferred sequences
      sendSpy.mockResolvedValueOnce({ outcome: 'sent', requestId: 'req-1' });
      const sentRes = await Praise.approvePraiseCard({
        db: makeDb({ id: 'a-1', metadata: { customerId: 'cust-7', firstName: 'Pat', expiresAt: '2026-12-20T00:00:00Z' } }),
        alertId: 'a-1',
        body: 'So glad it helped, Pat! Mind sharing how your Waves visit went?',
        now: new Date('2026-12-18T12:00:00Z'),
      });
      expect(sentRes.statusCode).toBe(200);
      expect(sentRes.payload).toMatchObject({ ok: true, sent: true, queued: false, requestId: 'req-1' });
      expect(sendSpy.mock.calls[0][0]).toMatchObject({
        customerId: 'cust-7',
        body: 'So glad it helped, Pat! Mind sharing how your Waves visit went?\n\n{review_url}',
        skipLegacyFollowup: true,
        strictChannel: true,
        allowActiveSequence: true,
        approvedPhone: '+19415550199', // pinned, so a later retry cannot reach another number
      });
      expect(stopSpy).toHaveBeenCalledWith('seq-active', 'praise_card_approved');
      expect(stopSpy).toHaveBeenCalledWith('seq-deferred', 'praise_card_approved');
      expect(alertUpdates.some((u) => u.resolution === 'praise_sent')).toBe(true);

      // 5. Durably queued send (outcome: 'deferred') closes alert as praise_queued
      sendSpy.mockResolvedValueOnce({ outcome: 'deferred', requestId: 'req-q', nextAllowedAt: '2026-12-19T14:00:00Z' });
      const queuedRes = await Praise.approvePraiseCard({
        db: makeDb({ id: 'a-2', metadata: { customerId: 'cust-7', firstName: 'Pat', expiresAt: '2026-12-20T00:00:00Z' } }),
        alertId: 'a-2',
        now: new Date('2026-12-18T12:00:00Z'),
      });
      expect(queuedRes.statusCode).toBe(200);
      expect(queuedRes.payload).toMatchObject({ ok: true, sent: false, queued: true, deferred: true, requestId: 'req-q' });
      expect(alertUpdates.some((u) => u.resolution === 'praise_queued')).toBe(true);

      const approve = (id) => Praise.approvePraiseCard({
        db: makeDb({ id, metadata: { customerId: 'cust-7', smsLogId: 'sms-7', firstName: 'Pat', expiresAt: '2026-12-20T00:00:00Z' } }),
        alertId: id,
        now: new Date('2026-12-18T12:00:00Z'),
      });
      const lastUpdate = () => alertUpdates[alertUpdates.length - 1];

      // 6. Another ask was already queued: this text was not sent, so the card opens again
      sendSpy.mockResolvedValueOnce({ outcome: 'already_queued', nextAllowedAt: '2026-12-19T14:00:00Z' });
      stopSpy.mockClear();
      expect(await approve('a-3')).toMatchObject({ statusCode: 409 });
      expect(lastUpdate()).toEqual({ done_at: null, resolution: null });
      expect(stopSpy).not.toHaveBeenCalled();

      // 7. The phone company may have it: say so, and keep the card closed so nobody sends it twice
      sendSpy.mockResolvedValueOnce({ outcome: 'blocked', code: 'SMS_DELIVERY_UNCERTAIN', reason: 'Check the conversation first.', requestId: 'req-u' });
      expect(await approve('a-4')).toEqual({ statusCode: 409, error: 'Check the conversation first.' });
      expect(lastUpdate()).toEqual({ resolution: 'praise_queued' });

      // 8. Sent, but the scheduled asks could not be stopped (tried twice): staff are told
      sendSpy.mockResolvedValueOnce({ outcome: 'sent', requestId: 'req-8' });
      stopSpy.mockReset().mockRejectedValue(new Error('db down'));
      expect(await approve('a-5')).toMatchObject({ statusCode: 409, error: expect.stringContaining('could not be stopped') });
      expect(stopSpy).toHaveBeenCalledTimes(2);
      expect(lastUpdate()).toEqual({ resolution: 'praise_sent' });

      // 9. The text would now reach someone other than the person who wrote: nothing goes out
      sendSpy.mockClear();
      mockRecipient.mockResolvedValue({ name: 'Tenant', phone: '+19415550123' });
      expect(await approve('a-6')).toMatchObject({ statusCode: 409, error: expect.stringContaining('different number') });
      expect(sendSpy).not.toHaveBeenCalled();
    } finally {
      gateSpy.mockRestore();
      sendSpy.mockRestore();
      stopSpy.mockRestore();
    }
  });

  test('no card, and no paid AI call, when the text would reach someone other than the person who wrote the praise', async () => {
    const ReviewService = require('../services/review-request');
    const gateSpy = jest.spyOn(ReviewService, 'checkUnscheduledAskGates').mockResolvedValue({ allowed: true });
    mockRecipient.mockResolvedValue({ name: 'Tenant', phone: '+19415550123' });
    const invokeModel = jest.fn();
    const chain = (table) => new Proxy({}, { get: (_t, key) => (key === 'first' ? async () => (table === 'sms_log' ? { from_phone: '+19415550199' } : null) : () => chain(table)) });
    try {
      expect(await Praise.handleInboundSmsForPraise({
        db: chain, customer: { id: 'cust-42', first_name: 'Pat', phone: '+19415550199' }, smsLogId: 'sms-42',
        body: "Great job Adam..haven't seen a one.", invokeModel, env: { GATE_REVIEW_PRAISE_CARD: 'true' },
      })).toEqual({ created: false, reason: 'writer_is_not_recipient' });
      expect(invokeModel).not.toHaveBeenCalled();
    } finally { gateSpy.mockRestore(); }
  });

  test('Dismiss closes an open praise card and never another alert', async () => {
    const episodes = require('../services/admin-alert-episodes');
    const closeSpy = jest.spyOn(episodes, 'closeAdminAlertIds').mockResolvedValue(1);
    const db = (row) => () => ({ where: (w) => ({ whereNull: () => ({ first: async () => (w.category === row.category ? row : undefined) }) }) });
    try {
      expect(await Praise.dismissPraiseCard({ db: db({ id: 'n-1', category: 'invoice_overdue' }), alertId: 'n-1' })).toBe(0);
      expect(closeSpy).not.toHaveBeenCalled();
      expect(await Praise.dismissPraiseCard({ db: db({ id: 'n-2', category: 'review_praise_card' }), alertId: 'n-2' })).toBe(1);
    } finally { closeSpy.mockRestore(); }
  });
});
