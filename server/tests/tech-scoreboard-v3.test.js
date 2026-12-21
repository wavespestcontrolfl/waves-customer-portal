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
jest.mock('../services/completion-record-invariants', () => ({
  ...jest.requireActual('../services/completion-record-invariants'),
  deliveryEvidenceForRecords: jest.fn(),
}));

const { readWeekShareSummary } = require('../services/production-share');
const pushNotifications = require('../services/push-notifications');
const {
  readWeeklyPaceSummary,
  __private: { salesSnapshot, isPerfectDay, summarizeRouteStops, resolveClockState, buildQualityRing, buildCareRing, classifyCommissionSettlements },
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
    });

    // Same-driveway grouping (routeStops.js parity): independent pest + lawn rows at same customer+property within 2h = 1 stop; distinct property = separate stop
    const driveway = summarizeRouteStops([
      { id: 'd1', visit_id: null, customer_id: 'c1', property_id: 'p1', window_start: '09:00:00', status: 'completed' },
      { id: 'd2', visit_id: null, customer_id: 'c1', property_id: 'p1', window_start: '10:30:00', status: 'completed' },
      { id: 'd3', visit_id: null, customer_id: 'c1', property_id: 'p2', window_start: '09:30:00', status: 'confirmed' },
    ]);
    expect(driveway).toEqual({ eligible: 2, completed: 1, cancelledExempt: 0 });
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

  test('classifyCommissionSettlements mirrors desiredLines refund offsets (never leaves offset-settled entries stuck Open)', () => {
    // Prior sale $10 paid then fully refunded ($0 earned, $10 paid); new sale $15 earned gets $5 paid + $10 offset -> settled!
    const lines = classifyCommissionSettlements([
      { id: 'e-old', payment_on: '2027-07-01', accepted_on: '2027-06-20', rate_bps: 1000, service_category: 'pest', counted_cents: 0, commission_cents: 0, refund_counted_cents: 10000 },
      { id: 'e-new', payment_on: '2027-07-14', accepted_on: '2027-07-10', rate_bps: 1000, service_category: 'mosquito', counted_cents: 15000, commission_cents: 1500, refund_counted_cents: 0 },
    ], new Map([['e-old', 1000], ['e-new', 500]]));
    expect(lines[0]).toMatchObject({ id: 'e-new', paidCents: 500, openCents: 0, offsetSettledCents: 1000, status: 'offset_settled' });
    expect(lines[1]).toMatchObject({ id: 'e-old', status: 'refunded' });
  });

  test('clock-out cutoff freezes arrival (Quality) and closeout (Reports) readers against post-clock-out updates', async () => {
    const { readArrivalOnTime } = require('../services/tech-scorecard-arrival');
    const { readCloseoutInTwoHours } = require('../services/tech-scorecard-closeout');
    const cutoff = '2027-07-16T20:00:00Z';
    const arrivalConn = {
      raw: jest.fn(async () => ({
        rows: [
          {
            id: 'a1', scheduled_date: '2027-07-16', window_start: '09:00', route_order: 1,
            completed_at: '2027-07-16T14:00:00Z', updated_at: '2027-07-16T14:00:00Z',
            gps_arrived_at: '2027-07-16T13:30:00Z', arrived_at: null,
          },
          {
            id: 'a2', scheduled_date: '2027-07-16', window_start: '15:00', route_order: 2,
            completed_at: '2027-07-16T21:15:00Z', updated_at: '2027-07-16T21:15:00Z',
            gps_arrived_at: '2027-07-16T21:00:00Z', arrived_at: null,
          },
        ],
      })),
    };
    const frozenArrival = await readArrivalOnTime(TECH_ID, { from: '2027-07-16', to: '2027-07-16' }, { cutoffAt: cutoff }, arrivalConn);
    expect(frozenArrival).toMatchObject({ measuredStops: 1, onTimeStops: 1 });

    // Closeout: record 1 delivered after clock-out (20:30Z) must NOT count as on-time at 20:00Z cutoff; record 2 completed after clock-out is excluded
    const { deliveryEvidenceForRecords } = require('../services/completion-record-invariants');
    deliveryEvidenceForRecords.mockResolvedValueOnce(new Map([
      ['r1', { exempt: false, completedAt: new Date('2027-07-16T19:00:00Z'), sendTimes: [new Date('2027-07-16T20:30:00Z')], deliveredIntervals: [], confirmedWithoutTime: false }],
      ['r2', { exempt: false, completedAt: new Date('2027-07-16T20:20:00Z'), sendTimes: [new Date('2027-07-16T20:25:00Z')], deliveredIntervals: [], confirmedWithoutTime: false }],
    ]));
    const closeoutConn = { raw: jest.fn(async () => ({ rows: [{ id: 'r1', created_at: '2027-07-16T19:00:00Z' }, { id: 'r2', created_at: '2027-07-16T20:20:00Z' }] })) };
    const frozenCloseout = await readCloseoutInTwoHours(TECH_ID, { from: '2027-07-16', to: '2027-07-16' }, closeoutConn, { cutoffAt: cutoff });
    expect(frozenCloseout).toMatchObject({ owed: 1, onTime: 0 });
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
      if (table === 'scheduled_services') {
        return {
          where: (cond) => {
            // Driving guard must NOT restrict to today's scheduled_date (prior-date active en_route trips count as driving too).
            // The four-hour limit runs on real PostgreSQL in tech-scorecard-v2-scoreboard-postgres.test.js.
            expect(cond).toEqual({ technician_id: TECH_ID, status: 'en_route' });
            const trip = { modify: () => trip, first: async () => (driving ? { id: 'stop-1' } : null) };
            return trip;
          },
        };
      }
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
        salesLadder: { gateEnabled: false, effectivePlans90d: 4, effectiveRateBps: 500, tierLabel: 'Builder', tierRateBps: 750 },
      },
    });
    expect(notice.body).not.toMatch(/\$/);
    expect(notice.body).toContain('88% of your weekly pace bar.');
    expect(notice.body).not.toMatch(/rate|origination|5%|10%/);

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

describe('Private rate examples and measured progress', () => {
  const rates = (count, score, gateEnabled = true, grace = false, day = '2027-02-01') =>
    salesSnapshot({ gateEnabled, effectivePlans90d: count, activePlans90d: count, earlyCancels90d: 0, exemptCancels90d: 0 },
      { priorMonthQualityScore: score, isNewHireGrace: grace, asOfDate: day });
  it.each([[2, 500, 750], [5, 750, 1000], [11, 1000, 1250], [23, 1250, 1500], [24, 1500, 1500]])(
    'includes the new acceptance after %i active plans without repricing existing plans', (n, rate, next) => {
      const snapshot = rates(n, 80);
      expect(snapshot.effectiveRateBps).toBe(rate);
      expect(snapshot.rateExamples.find(row => row.maxPlans == null || row.maxPlans >= n + 1).appliedBps).toBe(next);
    });
  it('keeps activation, prior quality, grace and the offer start separate', () => {
    for (const snapshot of [rates(12, 99, false), rates(12, null), rates(12, 79)]) {
      expect(snapshot.rateExamples.map(r => r.appliedBps)).toEqual([500, 500, 500, 500, 500]);
    }
    expect(rates(12, null, true, true).rateExamples.map(r => r.appliedBps)).toEqual([500, 750, 1000, 1250, 1500]);
    expect(rates(2, 85, false, false, '2026-12-31')).toMatchObject({ effectiveRateBps: 1000, rateExamples: [] });
  });
  it('never treats missing measurements, office credit or rounded percentages as a perfect day', () => {
    const full = { done: 2, target: 2, pct: 100, status: 'measured' };
    expect(isPerfectDay(full, full, full)).toBe(true);
    expect(isPerfectDay(full, buildQualityRing({}), full)).toBe(false);
    expect(isPerfectDay(full, full, buildCareRing({ status: 'owner_missing', owed: 2 }))).toBe(false);
    expect(isPerfectDay(full, full, buildCareRing({ owed: 0 }))).toBe(false);
    expect(isPerfectDay({ done: 200, target: 201, pct: 100 }, full, full)).toBe(false);
  });
});
