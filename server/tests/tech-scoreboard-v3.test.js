'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/push-notifications', () => ({ sendToAdminUser: jest.fn(async () => ({ sent: 1 })) }));
jest.mock('../services/production-share', () => ({
  ...jest.requireActual('../services/production-share'),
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
  __private: { summarizeRouteStops, resolveClockState, buildQualityRing, buildCareRing },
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

  test('exempts cancelled stops only, keeps rescheduled/skipped eligible, and freezes post-clock-out mutations', () => {
    const clockOutMs = Date.parse('2027-07-16T20:00:00Z');
    const summary = summarizeRouteStops([
      { id: 's1', visit_id: 'v1', status: 'completed', completed_at: '2027-07-16T18:00:00Z' },
      { id: 's2', visit_id: 'v1', status: 'completed', completed_at: '2027-07-16T18:05:00Z' },
      { id: 's3', visit_id: 'v2', status: 'cancelled', updated_at: '2027-07-16T15:00:00Z' },
      { id: 's4', visit_id: 'v3', status: 'rescheduled', updated_at: '2027-07-16T15:00:00Z' },
      { id: 's5', visit_id: 'v4', status: 'completed', completed_at: '2027-07-16T21:30:00Z' }, // after clock-out -> stays open
      { id: 's6', visit_id: 'v5', status: 'cancelled', updated_at: '2027-07-16T21:45:00Z' }, // cancelled after clock-out -> not exempt
    ], clockOutMs);
    expect(summary).toEqual({
      eligible: 4,
      completed: 1,
      cancelledExempt: 1,
      activeEnRoute: false,
    });
  });

  test('resolves clock-out pause timestamp (29 CFR 785.11-.13) and leaves unmeasured arrival as unmeasured (never fake 100%)', () => {
    expect(resolveClockState([{ status: 'active', clock_out: null }])).toEqual({ clockStatus: 'clocked_in', pausedAt: null, pausedAtMs: null });
    expect(resolveClockState([{ status: 'completed', clock_out: '2027-07-16T20:00:00Z' }])).toEqual({
      clockStatus: 'paused_clocked_out', pausedAt: '2027-07-16T20:00:00.000Z', pausedAtMs: Date.parse('2027-07-16T20:00:00Z'),
    });
    expect(resolveClockState([])).toEqual({ clockStatus: 'off_duty', pausedAt: null, pausedAtMs: null });
    expect(buildQualityRing({ measuredStops: 0, onTimeStops: 0 })).toEqual({ done: 0, target: 0, pct: null, status: 'unmeasured' });
    expect(buildQualityRing({ measuredStops: 5, onTimeStops: 4 })).toEqual({ done: 4, target: 5, pct: 80, status: 'measured' });
    expect(buildCareRing({ status: 'owner_missing', owed: 3, onTime: 2 })).toEqual({ done: 3, target: 3, pct: 100, status: 'owner_missing' });
  });

  test('readWeeklyPaceSummary enforces plan-count price privacy and triggers 4-shift protection ONLY for per_shift > 4 shifts', async () => {
    readWeekShareSummary.mockResolvedValueOnce({
      weekStart: '2027-07-12', weekEnd: '2027-07-18', configured: true, recordedNoProductionShare: false,
      barType: 'per_shift', shifts: 5, barShifts: 4, creditedCents: 460000, barCents: 400000, aboveBarCents: 60000, shareCents: 13200,
    });
    const perShift = await readWeeklyPaceSummary({}, TECH_ID, '2027-07-16');
    expect(perShift).toEqual({
      weekStart: '2027-07-12', weekEnd: '2027-07-18', configured: true, barType: 'per_shift',
      shiftsWorked: 5, barShifts: 4, fourDayBarProtected: true, pacePct: 115, paceBand: 'above_bar', aboveBar: true,
    });
    expect(JSON.stringify(perShift)).not.toMatch(/creditedCents|barCents|aboveBarCents|shareCents|460000|400000/i);

    // Weekly barType with 2 shifts (barShifts=1) must NOT report 4-shift protection
    readWeekShareSummary.mockResolvedValueOnce({
      weekStart: '2027-07-12', weekEnd: '2027-07-18', configured: true, recordedNoProductionShare: false,
      barType: 'weekly', shifts: 2, barShifts: 1, creditedCents: 200000, barCents: 400000, aboveBarCents: 0, shareCents: 0,
    });
    const weekly = await readWeeklyPaceSummary({}, TECH_ID, '2027-07-16');
    expect(weekly).toMatchObject({ barType: 'weekly', shiftsWorked: 2, barShifts: 1, fourDayBarProtected: false, pacePct: 50 });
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
    const query = (table) => {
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
    query.raw = jest.fn(async () => ({ rows: [] }));
    query.transaction = jest.fn(async (fn) => fn(query));
    return query;
  }

  test('sendScoreboardPushIfAllowed enforces ephemeral + beforeHandoff recheck and fails closed on dark/off-clock/driving/cap', async () => {
    const notice = buildThursdayPaceRecap({
      monthly: { complete: true, score: 91 },
      leanV3: {
        weeklyPace: { configured: true, barType: 'weekly', aboveBar: false, pacePct: 88 },
        salesLadder: { gateEnabled: false, effectivePlans90d: 7, effectiveRateBps: 1000, tierLabel: 'Builder', tierRateBps: 1300 },
      },
    });
    expect(notice.body).not.toMatch(/\$/);
    expect(notice.body).toMatch(/88% of your weekly pace bar\. 10% current origination rate/);

    delete process.env.GATE_TECH_REWARDS_SCOREBOARD;
    const darkConn = makePushConn();
    expect(await sendScoreboardPushIfAllowed(TECH_ID, notice, { conn: darkConn })).toEqual({ sent: false, reason: 'gate_dark' });
    expect(darkConn.transaction).not.toHaveBeenCalled();

    process.env.GATE_TECH_REWARDS_SCOREBOARD = 'true';
    expect(await sendScoreboardPushIfAllowed(TECH_ID, notice, { conn: makePushConn({ clockedIn: false }) })).toEqual({ sent: false, reason: 'off_clock' });
    expect(await sendScoreboardPushIfAllowed(TECH_ID, notice, { conn: makePushConn({ driving: true }) })).toEqual({ sent: false, reason: 'driving' });
    expect(await sendScoreboardPushIfAllowed(TECH_ID, notice, { conn: makePushConn({ todayPushCount: 2 }) })).toEqual({ sent: false, reason: 'daily_cap_reached' });
    expect(await sendScoreboardPushIfAllowed(TECH_ID, notice, { conn: makePushConn({ insertRows: [] }) })).toEqual({ sent: false, reason: 'already_sent' });
    expect(pushNotifications.sendToAdminUser).not.toHaveBeenCalled();

    const liveConn = makePushConn();
    const ok = await sendScoreboardPushIfAllowed(TECH_ID, notice, { conn: liveConn, now: new Date('2027-07-15T20:00:00Z') });
    expect(ok).toEqual({ sent: true, reason: null, notificationId: 'notif-1' });
    expect(pushNotifications.sendToAdminUser).toHaveBeenCalledWith(
      TECH_ID,
      expect.objectContaining({ title: 'Thursday route pace recap', url: '/admin/timetracking?tab=scoreboard', priority: 'low', ephemeral: true }),
      expect.objectContaining({ beforeHandoff: expect.any(Function) }),
    );
    const { beforeHandoff } = pushNotifications.sendToAdminUser.mock.calls[0][2];
    expect(await beforeHandoff()).toBe(true);
  });

  test('buildFridayPayRecap stays lock-screen safe (zero dollar amounts) and weeklyRecapKindForTime gates Thu/Fri ET windows', () => {
    const recap = buildFridayPayRecap({
      leanV3: { fridayPay: { latestCheck: { netCents: 112450, commissionCents: 18500, reviewBonusCents: 6000 } } },
    });
    expect(recap.type).toBe('scoreboard_fri_recap');
    expect(recap.body).toMatch(/Friday paycheck summary is ready/i);
    expect(recap.body).not.toMatch(/\$/);
    expect(weeklyRecapKindForTime(new Date('2027-07-15T19:00:00Z'))).toBeNull();
    expect(weeklyRecapKindForTime(new Date('2027-07-15T20:41:00Z'))).toBe('thursday');
    expect(weeklyRecapKindForTime(new Date('2027-07-16T15:41:00Z'))).toBeNull();
    expect(weeklyRecapKindForTime(new Date('2027-07-16T16:41:00Z'))).toBe('friday');
  });
});
