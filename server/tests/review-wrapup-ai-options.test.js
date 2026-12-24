// Guard tests for PR 2 (GATE_VISIT_FOLLOWUP_AI_REWRITE, owner 2026-12-18):
// 1. 1-call 5-option AI middle-line rewrite returns up to 5 verified 1-segment options.
// 2. Deterministic negative-cue guard skips without calling the LLM ($0).
// 3. All pest names (including roaches, rodents, fleas, bed bugs) are allowed per owner 2026-12-19, while BANNED_RULES still block coaching/claims.
// 4. Hard 50/day cap rejects 51st call with 429 daily_cap_reached.
// 5. Channel (sms|email, never both) and total follow-up count (0|1|2, no stacking) overrides.

jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.raw = jest.fn((s) => s);
  return fn;
});

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const mockCap = jest.fn();
jest.mock('../middleware/public-llm-shared-cap', () => ({ consumeSharedDailyCap: (...args) => mockCap(...args) }));

const WrapupAi = require('../services/review-wrapup-ai');
const PostVisitFollowUp = require('../services/post-visit-followup');

describe('Wrap-up 5-option AI review rewrite (GATE_VISIT_FOLLOWUP_AI_REWRITE)', () => {
  beforeEach(() => {
    mockCap.mockReset().mockResolvedValue({ allowed: true });
  });

  test('returns 5 verified 1-segment options from a single LLM call for mud daubers cue', async () => {
    const invokeModel = jest.fn(async () => ({
      parsed: {
        skip_reason: null,
        options: [
          'Glad we handled those mud daubers around your home.',
          'Appreciate you having us out for those mud daubers.',
          'Good getting those mud dauber spots taken care of.',
          'Thanks for trusting us with those mud daubers.',
          'Happy we got those mud daubers taken care of.',
        ],
      },
    }));
    const res = await WrapupAi.generateReviewMiddleOptions({
      cue: 'mud daubers',
      firstName: 'Pat',
      techName: 'Adam',
      serviceName: 'Quarterly Pest Control Service',
      closing: 'Share how it went:',
      delayDays: 0,
      invokeModel,
    });
    expect(invokeModel).toHaveBeenCalledTimes(1);
    expect(res.skipReason).toBeNull();
    expect(res.options).toHaveLength(5);
    expect(mockCap).toHaveBeenCalledTimes(1);
  });

  test('deterministic bad-cue guard returns skipReason without spending an LLM call', async () => {
    const invokeModel = jest.fn();
    const res = await WrapupAi.generateReviewMiddleOptions({
      cue: 'customer was mad about mud daubers and still seeing bugs',
      firstName: 'Pat',
      techName: 'Adam',
      invokeModel,
    });
    expect(invokeModel).not.toHaveBeenCalled();
    expect(res.options).toEqual([]);
    expect(res.skipReason).toMatch(/skip the review ask/i);
  });

  test('allows all pest names while still filtering Google review coaching and banned claims', () => {
    const valid = WrapupAi.filterVerifiedOptions([
      'Glad we treated those roaches around your home.',
      'Glad we handled those palmetto bugs for you.',
      'Glad we took care of the rodent spots for you.',
      'Please leave us a 5-star Google review if you are happy!',
      'Glad we cleared the bed bugs safely with EPA product.',
      'Glad we handled those mud daubers for you.',
    ], {
      firstName: 'Pat',
      techName: 'Adam',
      closing: 'Share how it went:',
      delayDays: 0,
    });
    expect(valid).toEqual([
      'Glad we treated those roaches around your home.',
      'Glad we handled those palmetto bugs for you.',
      'Glad we took care of the rodent spots for you.',
      'Glad we handled those mud daubers for you.',
    ]);
  });

  test('enforces 50 calls/day hard cap', async () => {
    const invokeModel = jest.fn(async () => ({
      parsed: { skip_reason: null, options: ['Glad we handled those mud daubers for you.'] },
    }));
    mockCap.mockResolvedValue({ allowed: false });
    await expect(
      WrapupAi.generateReviewMiddleOptions({ cue: 'mud daubers', firstName: 'Ronni', techName: 'Adam', invokeModel }),
    ).rejects.toMatchObject({ statusCode: 429, code: 'daily_cap_reached' });
    expect(invokeModel).not.toHaveBeenCalled();
    // The count lives in the database, so a restart does not hand out 50 more; unreadable = no paid call.
    expect(mockCap).toHaveBeenCalledWith({ bucket: 'review-wrapup-ai', defaultMax: 50, failClosed: true });
  });
});

describe('Wrap-up review channel and 0-2 total follow-up count overrides', () => {
  const prevComposer = process.env.GATE_VISIT_FOLLOWUP_COMPOSER;
  const prevAi = process.env.GATE_VISIT_FOLLOWUP_AI_REWRITE;
  const prevSeq = process.env.GATE_REVIEW_SEQUENCES;

  beforeEach(() => {
    process.env.GATE_VISIT_FOLLOWUP_COMPOSER = 'true';
    process.env.GATE_VISIT_FOLLOWUP_AI_REWRITE = 'true';
    process.env.GATE_REVIEW_SEQUENCES = 'true';
  });

  afterAll(() => {
    process.env.GATE_VISIT_FOLLOWUP_COMPOSER = prevComposer;
    process.env.GATE_VISIT_FOLLOWUP_AI_REWRITE = prevAi;
    process.env.GATE_REVIEW_SEQUENCES = prevSeq;
  });

  test('applyComposerPlanOverrides sets exact SMS reminders (0 or 1), clamps legacy 2 -> 1, and preserves disabled email intent without texting', () => {
    const baseRecurring = [{ day: 0, channel: 'sms', templateKey: 'day0_ask' }];
    const baseOneTime = [
      { day: 0, channel: 'sms', templateKey: 'day0_ask' },
      { day: 4, channel: 'sms', templateKey: 'soft_reminder', weekdaysOnly: true },
    ];

    const zero = PostVisitFollowUp.applyComposerPlanOverrides(baseOneTime, { reviewChannel: 'email', reviewFollowupCount: 0 });
    expect(zero).toEqual([{ day: 0, channel: 'email', strictChannel: true, templateKey: 'review_request_email' }]);

    const opener = PostVisitFollowUp.applyComposerPlanOverrides([{ day: 0, channel: 'sms', templateKey: 'first_treatment_ask' }], { reviewChannel: 'email', reviewFollowupCount: 2 });
    expect(opener).toEqual([{ day: 0, channel: 'email', strictChannel: true, templateKey: 'first_treatment_ask' }]);

    const one = PostVisitFollowUp.applyComposerPlanOverrides(baseRecurring, { reviewChannel: 'sms', reviewFollowupCount: 1 });
    expect(one).toHaveLength(2);
    expect(one[1].templateKey).toBe('soft_reminder');

    const clamped = PostVisitFollowUp.applyComposerPlanOverrides(baseRecurring, { reviewFollowupCount: 2 });
    expect(clamped).toHaveLength(2);
    expect(clamped.map((s) => s.channel)).toEqual(['sms', 'sms']);
    expect(clamped[1].templateKey).toBe('soft_reminder');
  });

  test('refuses "both" channel and follow-up count > 2, and downgrades stale "email" channel to email_disabled without blocking visit completion', () => {
    const base = {
      actor: { techRole: 'admin' },
      requestReview: true,
      serviceDate: '2026-12-18',
      firstName: 'Pat',
      techName: 'Adam',
      hasEmail: true,
    };
    expect(() => PostVisitFollowUp.validateVisitComposerPayload({ ...base, body: { reviewChannel: 'both' } })).toThrow(/must be SMS/i);
    expect(PostVisitFollowUp.validateVisitComposerPayload({ ...base, hasEmail: false, body: { reviewChannel: 'email' } }))
      .toMatchObject({ active: true, reviewChannel: 'email_disabled', reviewCustomNote: null });
    expect(PostVisitFollowUp.validateVisitComposerPayload({ ...base, body: { reviewFollowupCount: 2 } }))
      .toMatchObject({ active: true, reviewFollowupCount: 1 });
    expect(() => PostVisitFollowUp.validateVisitComposerPayload({ ...base, body: { reviewFollowupCount: 3 } })).toThrow(/0 to 1/i);
  });

  test('GATE_VISIT_FOLLOWUP_AI_REWRITE off: a stored "no reminders" still holds, and nothing else changes the plan', () => {
    process.env.GATE_VISIT_FOLLOWUP_AI_REWRITE = 'false';
    const base = [{ day: 0, channel: 'sms', templateKey: 'day0_ask' }, { day: 4, channel: 'sms', templateKey: 'soft_reminder' }];
    expect(PostVisitFollowUp.applyComposerPlanOverrides(base, {})).toBe(base);
    expect(PostVisitFollowUp.reapplyStoredComposerOverrides(base, { reviewFollowupCount: 0 })).toEqual([base[0]]);
  });
});
