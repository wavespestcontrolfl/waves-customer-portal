// Guard tests for PR 1 (owner 2026-12-18):
// 1. 5:00 PM ET cutoff ("same-day ok"): cold reminders, late backdated closeouts,
//    and delayed review SMS stop at 5:00 PM ET (deferred to 10:00 AM ET next morning),
//    while immediate same-day evening after_report Day-0 asks and manual sends stay allowed.
// 2. 1-tap safe pest chips: whitelisted exterior/lawn pests only, strict lock-screen
//    privacy exclusion of sensitive pests, every chip verified <= 1 GSM-7 SMS segment.

jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.raw = jest.fn((s) => s);
  fn.fn = { now: jest.fn(() => 'NOW()') };
  return fn;
});

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

jest.mock('../services/review-click-guard', () => ({
  tapPauseActive: jest.fn(async () => false),
  customerAskedForLink: jest.fn(async () => false),
  touchSuppressedByClick: jest.fn(async () => false),
}));

jest.mock('../services/review-ask-history', () => {
  const actual = jest.requireActual('../services/review-ask-history');
  return {
    ...actual,
    deliveredAskRows: jest.fn(async () => []),
    lastDeliveredAskAt: jest.fn(async () => null),
  };
});

const db = require('../models/db');
const ReviewService = require('../services/review-request');
const PostVisitFollowUp = require('../services/post-visit-followup');
const { etParts } = require('../utils/datetime-et');

describe('Review 5:00 PM ET cutoff ("same-day ok", owner 2026-12-18)', () => {
  const { clampDelayedReviewSendET, nextTouchRunAt, resolvePostServiceFirstTouch } = ReviewService.__private;

  test('clampDelayedReviewSendET shifts evening (>=5 PM) and early (<9 AM) sends to 10:00 AM ET', () => {
    // 6:49 PM ET Mon Dec 7 -> 10:00 AM ET Tue Dec 8
    const evening = new Date('2026-12-07T18:49:00-05:00');
    const clampedEvening = clampDelayedReviewSendET(evening);
    const pe = etParts(clampedEvening);
    expect([pe.year, pe.month, pe.day, pe.hour, pe.minute]).toEqual([2026, 12, 8, 10, 0]);

    // 7:30 AM ET -> 10:00 AM ET same day
    const early = new Date('2026-12-08T07:30:00-05:00');
    const clampedEarly = clampDelayedReviewSendET(early);
    const pm = etParts(clampedEarly);
    expect([pm.year, pm.month, pm.day, pm.hour, pm.minute]).toEqual([2026, 12, 8, 10, 0]);

    // 2:15 PM ET -> untouched
    const midday = new Date('2026-12-08T14:15:00-05:00');
    expect(clampDelayedReviewSendET(midday).getTime()).toBe(midday.getTime());

    // Friday 6:00 PM ET with weekdaysOnly -> Monday 10:00-10:30 AM ET
    const friEvening = new Date('2026-12-04T18:00:00-05:00');
    const monMorning = clampDelayedReviewSendET(friEvening, { weekdaysOnly: true });
    const pw = etParts(monMorning);
    expect([pw.year, pw.month, pw.day, pw.hour]).toEqual([2026, 12, 7, 10]);
  });

  test('nextTouchRunAt shifts an evening-started Day-4 SMS reminder to 10:00 AM ET (evening closeout regression guard)', () => {
    // Visit ended Thu Dec 3 at 6:44 PM ET; Day-4 soft_reminder must NOT land at 6:49 PM Mon Dec 7.
    const startedAt = new Date('2026-12-03T18:44:00-05:00');
    const now = new Date('2026-12-03T18:59:00-05:00');
    const at = nextTouchRunAt({
      startedAt,
      step: { day: 4, channel: 'sms', templateKey: 'soft_reminder', weekdaysOnly: true },
      previousStep: { day: 0, channel: 'sms', templateKey: 'day0_ask' },
      now,
    });
    const p = etParts(at);
    expect(p.hour).toBeLessThan(17);
    expect(p.hour).toBeGreaterThanOrEqual(9);
    expect(p.hour).toBe(10);
  });

  test('resolvePostServiceFirstTouch keeps same-day evening after_report but defers late backdated closeout after 5 PM', () => {
    const eveningClose = new Date('2026-12-17T17:32:00-05:00');
    const anchor = { status: 'sent', at: eveningClose.toISOString() };

    const sameDay = resolvePostServiceFirstTouch({
      reportTextAnchor: anchor,
      completedAt: eveningClose,
      svcType: 'Quarterly Pest Control Service',
      isBackfill: false,
    });
    expect(sameDay.timingReason).toBe('after_report');

    const backfill = resolvePostServiceFirstTouch({
      reportTextAnchor: anchor,
      completedAt: eveningClose,
      svcType: 'Quarterly Pest Control Service',
      isBackfill: true,
    });
    expect(backfill.timingReason).toBe('smart_window');
    const p = etParts(backfill.firstTouchAt);
    expect(p.day).toBe(18);
    expect(p.hour).toBe(10);
  });

  test('_runSequenceStepUnlocked defers Day-4 follow-up SMS at 6:00 PM ET without sending', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-07T18:15:00-05:00'));
    const updates = [];
    const seqRow = {
      id: 'seq-evening-1',
      customer_id: 'cust-1',
      status: 'active',
      started_by: 'post_service',
      started_at: '2026-12-03T23:44:00Z',
      current_step: 1,
      touches_sent: 1,
      next_run_at: '2026-12-07T23:10:00Z',
      plan: JSON.stringify([
        { day: 0, channel: 'sms', templateKey: 'day0_ask' },
        { day: 4, channel: 'sms', templateKey: 'soft_reminder', weekdaysOnly: true },
      ]),
      decision: JSON.stringify({ reason: 'follow_up_scheduled' }),
      customer_requested: null,
      service_record_id: null,
    };

    const makeBuilder = (table) => {
      const b = {
        where: jest.fn((arg) => { if (typeof arg === 'function') arg(b); return b; }),
        andWhere: jest.fn((arg) => { if (typeof arg === 'function') arg(b); return b; }),
        orWhere: jest.fn((arg) => { if (typeof arg === 'function') arg(b); return b; }),
        whereNull: jest.fn(() => b),
        whereIn: jest.fn(() => b),
        whereNotNull: jest.fn(() => b),
        whereNot: jest.fn(() => b),
        whereRaw: jest.fn(() => b),
        andWhereRaw: jest.fn(() => b),
        orWhereRaw: jest.fn(() => b),
        modify: jest.fn((fn) => { if (typeof fn === 'function') fn(b); return b; }),
        leftJoin: jest.fn(() => b),
        orderBy: jest.fn(() => b),
        limit: jest.fn(() => b),
        max: jest.fn(async () => [{ max: null }]),
        select: jest.fn(async () => []),
        first: jest.fn(async () => {
          if (table === 'review_sequences') return seqRow;
          if (table === 'customers') return { id: 'cust-1', first_name: 'Vincent', phone: '+19415550101', has_left_review: false };
          if (table === 'notification_prefs') return { review_request: true, sms_enabled: true, email_enabled: true };
          return null;
        }),
        update: jest.fn(async (payload) => {
          updates.push({ table, payload });
          return 1;
        }),
      };
      return b;
    };
    db.mockImplementation((table) => makeBuilder(table));

    const sendSpy = jest.spyOn(ReviewService, 'sendOutreachTouch').mockResolvedValue({ ok: true, sent: true });
    const statsSpy = jest.spyOn(ReviewService, 'getDeliveredAskStats').mockResolvedValue({ count: 1 });
    const manualSpy = jest.spyOn(ReviewService, 'manualReviewAskSentRecently').mockResolvedValue(false);
    try {
      const res = await ReviewService._runSequenceStepUnlocked('seq-evening-1');
      expect(res.ran).toBe(false);
      expect(res.deferred).toBe(true);
      expect(res.reason).toBe('evening_cutoff');
      expect(sendSpy).not.toHaveBeenCalled();
      const p = etParts(res.retryAt);
      expect([p.year, p.month, p.day, p.hour]).toEqual([2026, 12, 8, 10]);
      expect(updates.some((u) => u.table === 'review_sequences' && JSON.parse(u.payload.decision).reason === 'evening_cutoff')).toBe(true);
    } finally {
      sendSpy.mockRestore();
      statsSpy.mockRestore();
      manualSpy.mockRestore();
      jest.useRealTimers();
    }
  });
  test('eveningCutoffRetryAt recognizes operator technician IDs, requires same ET day on after_report, and applies to resolved SMS fallback', () => {
    const { eveningCutoffRetryAt } = ReviewService.__private;
    const friEvening = new Date('2026-12-18T22:30:00Z'); // 5:30 PM ET Friday
    const thursEvening = new Date('2026-12-17T22:30:00Z'); // 5:30 PM ET Thursday

    expect(
      eveningCutoffRetryAt(
        { current_step: 0, touches_sent: 0, started_by: 'tech-uuid-adam', started_at: friEvening, decision: '{}' },
        { day: 0, channel: 'sms' },
        friEvening,
      ),
    ).toBeNull();

    const afterReportDecision = JSON.stringify({ reason: 'after_report' });
    expect(
      eveningCutoffRetryAt(
        { current_step: 0, touches_sent: 0, started_by: 'post_service', started_at: friEvening, decision: afterReportDecision },
        { day: 0, channel: 'sms' },
        friEvening,
      ),
    ).toBeNull();
    const overdueRetry = eveningCutoffRetryAt(
      { current_step: 0, touches_sent: 0, started_by: 'post_service', started_at: thursEvening, decision: afterReportDecision },
      { day: 0, channel: 'sms' },
      friEvening,
    );
    expect(overdueRetry).toBeInstanceOf(Date);
    expect(etParts(overdueRetry).hour).toBe(10);

    const fallbackRetry = eveningCutoffRetryAt(
      { current_step: 2, touches_sent: 2, started_by: 'post_service', started_at: thursEvening, decision: '{}' },
      { day: 7, channel: 'email' },
      friEvening,
      'sms',
    );
    expect(fallbackRetry).toBeInstanceOf(Date);
    expect(etParts(fallbackRetry).hour).toBe(10);
  });
});

describe('Wrap-up 1-tap pest chips (GSM-7 1-segment guard)', () => {
  test('extracts pest chips from visit notes including roaches, rodents, fleas, and bed bugs (owner 2026-12-19)', () => {
    const sampleChips = PostVisitFollowUp.extractSafePestChips([
      'Quarterly Pest Control Service',
      'Paper Wasp, Yellowjacket, or Mud Dauber? A Florida Wasp Identification Guide',
    ]);
    expect(sampleChips.map((c) => c.key)).toEqual(['mud_daubers', 'wasps']);

    const pestChips = PostVisitFollowUp.extractSafePestChips([
      'German cockroach infestation in kitchen, bed bugs in master bedroom, rats and mice in attic, fleas on carpet',
    ]);
    expect(pestChips.map((c) => c.key)).toEqual(['roaches', 'rodents', 'fleas', 'bed_bugs']);
    expect(PostVisitFollowUp.extractSafePestChips(['Discussed the new service rate and pumice stone'])).toEqual([]);
  });

  test('every safe pest chip passes composerCopyViolations and fits 1 GSM-7 segment at day 0 and day 7', () => {
    for (const chip of PostVisitFollowUp.SAFE_PEST_CHIP_CATALOG) {
      for (const delayDays of [0, 7]) {
        const check = PostVisitFollowUp.composerCopyViolations(chip.middle, {
          kind: 'review_ask',
          firstName: 'Christopher', // 11-letter name stress test
          techName: 'Alexander',
          closing: 'Share how it went:',
          delayDays,
        });
        expect({ key: chip.key, delayDays, ok: check.ok, errors: check.errors, seg: check.segmentCount }).toEqual({
          key: chip.key,
          delayDays,
          ok: true,
          errors: [],
          seg: 1,
        });
      }
    }
  });
});
