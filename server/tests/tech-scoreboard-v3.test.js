'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/push-notifications', () => ({ sendToAdminUser: jest.fn(async () => ({ sent: 1 })) }));
jest.mock('../services/production-share', () => ({
  readWeekShareSummary: jest.fn(),
}));
jest.mock('../services/dynamic-sales-ladder', () => ({
  ...jest.requireActual('../services/dynamic-sales-ladder'),
  readTechnicianLadderSnapshot: jest.fn(),
}));

const { readWeekShareSummary } = require('../services/production-share');
const pushNotifications = require('../services/push-notifications');
const {
  readWeeklyPaceSummary,
  __private: { summarizeRouteStops, resolveClockStatus, buildQualityRing, buildCareRing },
} = require('../services/tech-scoreboard-v3-daily');
const {
  MAX_SCOREBOARD_PUSHES_PER_DAY,
  evaluatePushEligibility,
  buildThursdayPaceRecap,
  buildFridayPayRecap,
  weeklyRecapKindForTime,
  sendScoreboardPushIfAllowed,
} = require('../services/tech-scoreboard-v3-notifications');

const TECH_ID = '00000000-0000-4000-8000-000000000011';

describe('Lean Scoreboard v3 daily rings & price-privacy pace', () => {
  beforeEach(() => jest.clearAllMocks());

  test('exempts day-of customer/office cancels without penalizing Route ring and groups combined stops', () => {
    const summary = summarizeRouteStops([
      { id: 's1', visit_id: 'v1', status: 'completed' },
      { id: 's2', visit_id: 'v1', status: 'completed' },
      { id: 's3', visit_id: 'v2', status: 'cancelled' },
      { id: 's4', visit_id: 'v3', status: 'rescheduled' },
      { id: 's5', visit_id: 'v4', status: 'en_route' },
      { id: 's6', visit_id: 'v5', status: 'completed' },
      { id: 's7', visit_id: 'v5', status: 'skipped' },
    ]);
    expect(summary).toEqual({
      eligible: 3,
      completed: 2,
      cancelledExempt: 2,
      activeEnRoute: true,
    });
  });

  test('resolves clock-out pause (29 CFR 785.11-.13) and ring fallbacks cleanly', () => {
    expect(resolveClockStatus([{ status: 'active' }])).toBe('clocked_in');
    expect(resolveClockStatus([{ status: 'completed' }])).toBe('paused_clocked_out');
    expect(resolveClockStatus([])).toBe('off_duty');
    expect(buildQualityRing({ measuredStops: 0, onTimeStops: 0 }, 4)).toEqual({ done: 4, target: 4, pct: 100, status: 'verified' });
    expect(buildQualityRing({ measuredStops: 5, onTimeStops: 4 }, 5)).toEqual({ done: 4, target: 5, pct: 80, status: 'measured' });
    expect(buildCareRing({ status: 'owner_missing', owed: 3, onTime: 2 })).toEqual({ done: 3, target: 3, pct: 100, status: 'owner_missing' });
  });

  test('readWeeklyPaceSummary enforces plan-count price privacy (zero dollar amounts exposed) and 4-shift bar protection', async () => {
    readWeekShareSummary.mockResolvedValueOnce({
      weekStart: '2027-07-12',
      weekEnd: '2027-07-18',
      configured: true,
      recordedNoProductionShare: false,
      shifts: 5,
      barShifts: 4,
      creditedCents: 460000,
      barCents: 400000,
      aboveBarCents: 60000,
      shareCents: 13200,
    });
    const pace = await readWeeklyPaceSummary({}, TECH_ID, '2027-07-16');
    expect(pace).toEqual({
      weekStart: '2027-07-12',
      weekEnd: '2027-07-18',
      configured: true,
      shiftsWorked: 5,
      barShifts: 4,
      fourDayBarProtected: true,
      pacePct: 115,
      paceBand: 'above_bar',
      aboveBar: true,
    });
    const serialized = JSON.stringify(pace);
    expect(serialized).not.toMatch(/creditedCents|barCents|aboveBarCents|shareCents|460000|400000/i);
  });
});

describe('Lean Scoreboard v3 parked-push guard & Thu/Fri recaps', () => {
  const OLD_GATE = process.env.GATE_TECH_REWARDS_SCOREBOARD;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GATE_TECH_REWARDS_SCOREBOARD = 'true';
  });

  afterAll(() => {
    if (OLD_GATE === undefined) delete process.env.GATE_TECH_REWARDS_SCOREBOARD;
    else process.env.GATE_TECH_REWARDS_SCOREBOARD = OLD_GATE;
  });

  test('evaluatePushEligibility blocks gate_dark, off_clock, driving, and >= 2 pushes/day cap', () => {
    expect(MAX_SCOREBOARD_PUSHES_PER_DAY).toBe(2);
    expect(evaluatePushEligibility({ gateEnabled: false, clockedIn: true, driving: false, todayPushCount: 0 })).toEqual({ allowed: false, reason: 'gate_dark' });
    expect(evaluatePushEligibility({ gateEnabled: true, clockedIn: false, driving: false, todayPushCount: 0 })).toEqual({ allowed: false, reason: 'off_clock' });
    expect(evaluatePushEligibility({ gateEnabled: true, clockedIn: true, driving: true, todayPushCount: 0 })).toEqual({ allowed: false, reason: 'driving' });
    expect(evaluatePushEligibility({ gateEnabled: true, clockedIn: true, driving: false, todayPushCount: 2 })).toEqual({ allowed: false, reason: 'daily_cap_reached' });
    expect(evaluatePushEligibility({ gateEnabled: true, clockedIn: true, driving: false, todayPushCount: 1 })).toEqual({ allowed: true, reason: null });
  });

  function makePushConn({ clockedIn = true, driving = false, todayPushCount = 0, insertRows = [{ id: 'notif-1' }] } = {}) {
    const trx = (table) => {
      if (table === 'time_entries') return { where: () => ({ first: async () => (clockedIn ? { id: 'shift-1' } : null) }) };
      if (table === 'scheduled_services') return { where: () => ({ first: async () => (driving ? { id: 'stop-1' } : null) }) };
      if (table === 'tech_notifications') {
        return {
          where: () => ({ where: () => ({ whereRaw: () => ({ count: () => ({ first: async () => ({ n: todayPushCount }) }) }) }) }),
          insert: () => ({ onConflict: () => ({ ignore: () => ({ returning: async () => insertRows }) }) }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    };
    trx.raw = jest.fn(async () => ({ rows: [] }));
    return { transaction: jest.fn(async (fn) => fn(trx)) };
  }

  test('sendScoreboardPushIfAllowed fails closed when gate off, off-clock, driving, or capped; sends when parked & clocked in', async () => {
    const notice = buildThursdayPaceRecap({
      monthly: { complete: true, score: 91 },
      leanV3: {
        weeklyPace: { configured: true, aboveBar: false, pacePct: 88 },
        salesLadder: { effectivePlans90d: 7, tierLabel: 'Builder', tierRateBps: 1300 },
      },
    });
    expect(notice.body).not.toMatch(/\$/);
    expect(notice.body).toMatch(/88% of your 4-shift pace bar.*7 active 90d plans.*Builder 13%/);

    // Gate dark -> zero transaction / zero push
    delete process.env.GATE_TECH_REWARDS_SCOREBOARD;
    const darkConn = makePushConn();
    expect(await sendScoreboardPushIfAllowed(TECH_ID, notice, { conn: darkConn })).toEqual({ sent: false, reason: 'gate_dark' });
    expect(darkConn.transaction).not.toHaveBeenCalled();
    expect(pushNotifications.sendToAdminUser).not.toHaveBeenCalled();

    process.env.GATE_TECH_REWARDS_SCOREBOARD = 'true';
    expect(await sendScoreboardPushIfAllowed(TECH_ID, notice, { conn: makePushConn({ clockedIn: false }) })).toEqual({ sent: false, reason: 'off_clock' });
    expect(await sendScoreboardPushIfAllowed(TECH_ID, notice, { conn: makePushConn({ driving: true }) })).toEqual({ sent: false, reason: 'driving' });
    expect(await sendScoreboardPushIfAllowed(TECH_ID, notice, { conn: makePushConn({ todayPushCount: 2 }) })).toEqual({ sent: false, reason: 'daily_cap_reached' });
    expect(await sendScoreboardPushIfAllowed(TECH_ID, notice, { conn: makePushConn({ insertRows: [] }) })).toEqual({ sent: false, reason: 'already_sent' });
    expect(pushNotifications.sendToAdminUser).not.toHaveBeenCalled();

    const ok = await sendScoreboardPushIfAllowed(TECH_ID, notice, { conn: makePushConn(), now: new Date('2027-07-15T20:00:00Z') });
    expect(ok).toEqual({ sent: true, reason: null, notificationId: 'notif-1' });
    expect(pushNotifications.sendToAdminUser).toHaveBeenCalledWith(TECH_ID, expect.objectContaining({
      title: 'Thursday route pace recap',
      url: '/admin/timetracking?tab=scoreboard',
      priority: 'low',
    }));
  });

  test('buildFridayPayRecap formats Paid-to-the-Cent paycheck summary with zero customer PII and weeklyRecapKindForTime gates Thu/Fri ET windows', () => {
    const recap = buildFridayPayRecap({
      leanV3: { fridayPay: { latestCheck: { netCents: 112450, commissionCents: 18500, reviewBonusCents: 6000 } } },
      commission: { yearToDateCents: 40000 },
      reviews: { count: 4 },
    });
    expect(recap.type).toBe('scoreboard_fri_recap');
    expect(recap.body).toContain('$1124.50 net ($185.00 commission, $60.00 reviews)');
    // 2027-07-15 is Thursday, 2027-07-16 is Friday (EDT = UTC-4)
    expect(weeklyRecapKindForTime(new Date('2027-07-15T19:00:00Z'))).toBeNull(); // Thu 3:00 PM EDT
    expect(weeklyRecapKindForTime(new Date('2027-07-15T20:41:00Z'))).toBe('thursday'); // Thu 4:41 PM EDT
    expect(weeklyRecapKindForTime(new Date('2027-07-16T15:41:00Z'))).toBeNull(); // Fri 11:41 AM EDT
    expect(weeklyRecapKindForTime(new Date('2027-07-16T16:41:00Z'))).toBe('friday'); // Fri 12:41 PM EDT
  });
});
