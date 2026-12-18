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
});
