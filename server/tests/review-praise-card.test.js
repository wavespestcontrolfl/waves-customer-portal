'use strict';

const { countSegments } = require('../services/messaging/segment-counter');
const { normalizeGsmPunctuation } = require('../services/messaging/gsm-normalize');
const Praise = require('../services/review-praise-card');

describe('1-Tap Praise Card templates, pre-screen, classifier cap & copy guard', () => {
  beforeEach(() => {
    Praise.resetClassifierCallsForTest();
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

    // Burn remaining 48 calls to reach the 50/day ceiling
    const now = new Date('2026-12-18T16:00:00Z');
    Praise.resetClassifierCallsForTest();
    for (let i = 0; i < 50; i += 1) {
      await Praise.classifyInboundPraise({ body: "Great job Adam..haven't seen a one.", now, invokeModel: mockModel });
    }
    const callsBeforeCap = mockModel.mock.calls.length;
    const capped = await Praise.classifyInboundPraise({ body: "Great job Adam..haven't seen a one.", now, invokeModel: mockModel });
    expect(capped).toMatchObject({ isPraise: false, reason: 'daily_cap_reached', usedModel: false });
    expect(mockModel.mock.calls.length).toBe(callsBeforeCap);
  });

  test('validatePraiseApprovalCopy strips pasted URLs, blocks Google review/discount copy, and enforces 1-segment GSM-7 cap', () => {
    const stripped = Praise.validatePraiseApprovalCopy('So glad it helped, Pat! https://evil.example/x Mind sharing how it went?');
    expect(stripped.ok).toBe(true);
    expect(stripped.clean).not.toContain('http');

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
        first: async () => null,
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
    } finally {
      gateSpy.mockRestore();
      sendSpy.mockRestore();
      stopSpy.mockRestore();
    }
  });
});
