'use strict';

/**
 * Day Replan PR 2B: Same-day overlap clearing engine + Fable 5.2 Must-Fixes #1-#5 & #8.
 * Synthetic fixtures only (zero real customer names, zero network/paid API calls).
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/route-reorder', () => ({ _internals: { LIVE_HOLD_SQL: '(live-hold)' }, CUSTOMER_PREMISE_ALIASES: [] }));
jest.mock('../services/auto-dispatch/preferences', () => ({ getCustomerSchedulingPreferences: jest.fn() }));
jest.mock('../services/scheduling/occupancy', () => ({ techScopedConfirmActive: jest.fn(() => false) }));
jest.mock('../services/auto-dispatch/candidate-slots', () => ({ DAY_OPEN: 8 * 60, DAY_CLOSE: 17 * 60 }));
jest.mock('../services/auto-dispatch/apply', () => { throw new Error('the night writer must not be loaded here'); });
jest.mock('../services/rebooker', () => { throw new Error('the rebooker must not be loaded here'); });

const { getCustomerSchedulingPreferences } = require('../services/auto-dispatch/preferences');
const { techScopedConfirmActive } = require('../services/scheduling/occupancy');
const RouteOptimizer = require('../services/route-optimizer');
const {
  planDay,
  countIllegalOverlaps,
  countMovedHouseholds,
  computeOverlapMaxServiceEndMin,
  computeOverlapMaxReturnAtMin,
  evaluateVerdict,
  OVERLAP_CLEAR_MAX_EXTRA_DRIVE_MIN,
  OVERLAP_CLEAR_MAX_EXTRA_END_MIN,
  OVERLAP_CLEAR_MAX_HOUSEHOLDS_PER_OVERLAP,
} = require('../services/day-replan/planner');
const { appSimCheck, finalVerdict, coVisitGroups } = require('../services/day-replan/app-sim');
const { runDayReplanIfEnabled, _internals: replanInternals } = require('../services/day-replan');
const { _internals: applyInternals } = require('../services/day-replan/apply');
const nightlyAuditEmail = require('../services/auto-dispatch/nightly-audit-email');
const { makeDb, nightLog, zigzagRows, row, makeApplyDeps } = require('./helpers/day-replan-db');

const HQ = { lat: 27.4330885, lng: -82.4056801 };
const H = (hr) => hr * 60;
const NOW = new Date('2026-11-03T12:00:00Z'); // 07:00 ET
const savedEnv = { ...process.env };

const makeStop = (id, hour, {
  movable = true, workMin = 30, slotWidthMin = 60, shareable = true,
  lng = HQ.lng + 0.01, lat = HQ.lat, householdKey = undefined, status = undefined, slotStartMin = undefined,
} = {}) => ({
  id, lat, lng, slotStartMin: slotStartMin ?? H(hour), slotWidthMin, workMin, movable, shareable, pref: null,
  ...(householdKey ? { householdKey } : {}),
  ...(status ? { status } : {}),
});

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.GATE_DAY_REPLAN;
  delete process.env.DAY_REPLAN_DAYS_AHEAD;
  delete process.env.GATE_SHARED_ARRIVAL_WINDOWS;
  delete process.env.GATE_TECH_START_POINTS;
  delete process.env.GATE_AUTO_DISPATCH_DAY_RULES;
  delete process.env.GATE_MULTI_TECH_CONFIRM;
  techScopedConfirmActive.mockReturnValue(false);
  getCustomerSchedulingPreferences.mockResolvedValue({ preferred_time_window: null });
});

afterAll(() => {
  process.env = savedEnv;
});

describe('1. Unified acceptance rule (Must-Fix #1)', () => {
  test('clears a 9 AM overlap with +6 min drive as overlap_cleared when normal drive floor rejects', () => {
    const stops = [
      makeStop('locked8', 8, { movable: false, workMin: 40, lng: HQ.lng + 0.005 }),
      makeStop('locked9', 9, { movable: false, workMin: 30, slotWidthMin: 30, lng: HQ.lng + 0.01 }),
      makeStop('flex9', 9, { movable: true, workMin: 40, lng: HQ.lng + 0.02 }),
      makeStop('locked12', 12, { movable: false, workMin: 40, lng: HQ.lng + 0.03 }),
    ];
    const legMin = (a, b) => {
      if (a.id === 'locked9' && b.id === 'flex9') return 16;
      if (a.id === 'locked12' && b.id === 'flex9') return 35;
      return 10;
    };

    const normal = planDay({ stops, origin: HQ, departureMin: H(8), legMin });
    expect(normal.accepted).toBe(false);
    expect(normal.reason).toBe('saving_below_floor');

    const cleared = planDay({
      stops, origin: HQ, departureMin: H(8), legMin,
      options: { overlapClearAllowanceMin: OVERLAP_CLEAR_MAX_EXTRA_DRIVE_MIN },
    });
    expect(cleared.accepted).toBe(true);
    expect(cleared.reason).toBe('overlap_cleared');
    expect(cleared.currentOverlaps).toBe(1);
    expect(cleared.plannedOverlaps).toBe(0);
    expect(cleared.movedHouseholds).toBe(1);
    expect(cleared.changes).toEqual([{ id: 'flex9', fromMin: H(9), toMin: H(10) }]);
  });

  test('closes trigger hole: rejects increased overlaps, accepts equal overlaps only with >=10m saving, keeps accepted when >=10m saved', () => {
    const base = { current: { driveMin: 100, endMin: H(15), returnAtMin: H(15) + 15 }, minSavingMin: 10, overlapClearAllowanceMin: 15, closeMin: H(17) };
    // Never accept if illegal overlaps increase, even with huge drive savings.
    expect(evaluateVerdict({
      ...base, planned: { driveMin: 70, endMin: H(14), returnAtMin: H(14) + 15 }, currentOverlaps: 1, plannedOverlaps: 2,
    })).toEqual({ accepted: false, reason: 'overlaps_increased' });

    // Equal overlaps (e.g., fixed+fixed) accept ONLY when >= 10m saved.
    expect(evaluateVerdict({
      ...base, planned: { driveMin: 88, endMin: H(15), returnAtMin: H(15) + 15 }, currentOverlaps: 1, plannedOverlaps: 1,
    })).toEqual({ accepted: true, reason: 'accepted' });
    expect(evaluateVerdict({
      ...base, planned: { driveMin: 95, endMin: H(15), returnAtMin: H(15) + 15 }, currentOverlaps: 1, plannedOverlaps: 1,
    })).toEqual({ accepted: false, reason: 'saving_below_floor' });

    // Dropping overlaps AND saving >= 10m within normal bounds keeps 'accepted' (saves money).
    expect(evaluateVerdict({
      ...base, planned: { driveMin: 88, endMin: H(15), returnAtMin: H(15) + 15 }, currentOverlaps: 1, plannedOverlaps: 0, movedHouseholds: 1,
    })).toEqual({ accepted: true, reason: 'accepted' });
  });

  test('flex pass clears two movable 9 AM stops into 8 AM + 9 AM when 10 AM is locked', () => {
    const stops = [
      makeStop('flex9a', 9, { movable: true, workMin: 30, lng: HQ.lng + 0.01 }),
      makeStop('flex9b', 9, { movable: true, workMin: 30, lng: HQ.lng + 0.02 }),
      makeStop('locked10', 10, { movable: false, workMin: 30, lng: HQ.lng + 0.03 }),
    ];
    const res = planDay({
      stops, origin: HQ, departureMin: H(8), legMin: () => 5,
      options: { overlapClearAllowanceMin: OVERLAP_CLEAR_MAX_EXTRA_DRIVE_MIN, closeMin: H(11) },
    });
    expect(res.accepted).toBe(true);
    expect(res.reason).toBe('overlap_cleared');
    expect(res.plannedOverlaps).toBe(0);
    expect(res.changes).toHaveLength(1);
    expect(res.changes[0].toMin).toBe(H(8));
  });

  test('fixed+fixed overlap does not trigger overlap_cleared, but still accepts >=10m drive saving on other movable stops', () => {
    const fixedOnly = [makeStop('f1', 9, { movable: false }), makeStop('f2', 9, { movable: false })];
    const stuck = planDay({
      stops: fixedOnly, origin: HQ, departureMin: H(8), legMin: () => 5,
      options: { overlapClearAllowanceMin: OVERLAP_CLEAR_MAX_EXTRA_DRIVE_MIN },
    });
    expect(stuck.accepted).toBe(false);
    expect(stuck.currentOverlaps).toBe(1);
    expect(stuck.plannedOverlaps).toBe(1);

    // Add a movable zigzag afternoon pair that saves >10m while fixed+fixed stays at 9 AM.
    const withZigzag = [
      makeStop('f1', 9, { movable: false, workMin: 20, lng: HQ.lng + 0.01 }),
      makeStop('f2', 9, { movable: false, workMin: 20, lng: HQ.lng + 0.01 }),
      makeStop('m1', 11, { movable: true, workMin: 20, lng: HQ.lng + 0.30 }),
      makeStop('m2', 12, { movable: true, workMin: 20, lng: HQ.lng + 0.02 }),
      makeStop('m3', 13, { movable: true, workMin: 20, lng: HQ.lng + 0.31 }),
    ];
    const legMin = (a, b) => Math.round(Math.abs((a.lng || HQ.lng) - (b.lng || HQ.lng)) * 120);
    const saved = planDay({
      stops: withZigzag, origin: HQ, departureMin: H(8), legMin,
      options: { overlapClearAllowanceMin: OVERLAP_CLEAR_MAX_EXTRA_DRIVE_MIN },
    });
    expect(saved.accepted).toBe(true);
    expect(saved.reason).toBe('accepted');
    expect(saved.currentOverlaps).toBe(1);
    expect(saved.plannedOverlaps).toBe(1);
    expect(saved.savedMin).toBeGreaterThanOrEqual(10);
  });
});

describe('2. End-of-day cap unit separation, +30 slack, and full-day test (Must-Fix #2)', () => {
  test('cuts default slack to +30 min and checks service-end <= closeMin and return-home <= returnByMin separately', () => {
    expect(OVERLAP_CLEAR_MAX_EXTRA_END_MIN).toBe(30);
    // Mid-day route: +30 passes, +35 fails (old +60 would have allowed +35).
    const midRes = { accepted: true, reason: 'overlap_cleared', currentOverlaps: 1, plannedOverlaps: 0, movedHouseholds: 1 };
    const opts = { overlapClearAllowanceMin: 15, overlapClearMaxExtraEndMin: 30, closeMin: H(17), returnByMin: H(18) };
    expect(finalVerdict(
      midRes,
      { current: { driveMin: 100, endMin: H(15), returnAtMin: H(15) + 15 }, planned: { driveMin: 105, endMin: H(15) + 30, returnAtMin: H(15) + 45, kept: true, promisesOk: true } },
      10, opts,
    )).toEqual({ accepted: true, reason: 'overlap_cleared', savedMin: -5 });
    expect(finalVerdict(
      midRes,
      { current: { driveMin: 100, endMin: H(15), returnAtMin: H(15) + 15 }, planned: { driveMin: 105, endMin: H(15) + 35, returnAtMin: H(15) + 50, kept: true, promisesOk: true } },
      10, opts,
    )).toEqual({ accepted: false, reason: 'app_sim_rejects', savedMin: -5 });

    // Separate units: current service ends 16:45 (<= closeMin 17:00), return home 17:05 (<= returnByMin 18:00).
    // Planned service ends 17:00 (within +15m to closeMin) and return home 17:25 (within +20m <= 17:35 & <= 18:00).
    expect(computeOverlapMaxServiceEndMin(H(16) + 45, opts)).toBe(H(17));
    expect(computeOverlapMaxReturnAtMin(H(17) + 5, opts)).toBe(H(17) + 35);
    expect(finalVerdict(
      midRes,
      { current: { driveMin: 100, endMin: H(16) + 45, returnAtMin: H(17) + 5 }, planned: { driveMin: 112, endMin: H(17), returnAtMin: H(17) + 25, kept: true, promisesOk: true } },
      10, opts,
    )).toEqual({ accepted: true, reason: 'overlap_cleared', savedMin: -12 });

    // Return-home cap rejects independently even when last-service end <= closeMin.
    expect(finalVerdict(
      midRes,
      { current: { driveMin: 100, endMin: H(16) + 30, returnAtMin: H(17) + 45 }, planned: { driveMin: 105, endMin: H(16) + 50, returnAtMin: H(18) + 5, kept: false, promisesOk: true } },
      10, opts,
    )).toEqual({ accepted: false, reason: 'app_sim_rejects', savedMin: -5 });

    // Never stricter than current: day already past closeMin (17:15) and returnByMin (18:10).
    expect(finalVerdict(
      midRes,
      { current: { driveMin: 100, endMin: H(17) + 15, returnAtMin: H(18) + 10 }, planned: { driveMin: 108, endMin: H(17) + 15, returnAtMin: H(18) + 5, kept: false, promisesOk: true } },
      10, opts,
    )).toEqual({ accepted: true, reason: 'overlap_cleared', savedMin: -8 });
    expect(finalVerdict(
      midRes,
      { current: { driveMin: 100, endMin: H(17) + 15, returnAtMin: H(18) + 10 }, planned: { driveMin: 108, endMin: H(17) + 15, returnAtMin: H(18) + 15, kept: false, promisesOk: true } },
      10, opts,
    )).toEqual({ accepted: false, reason: 'app_sim_rejects', savedMin: -8 });
  });

  test('full-day overlap clears cleanly when current service ends near closeMin and return leg pushes arrival past closeMin', () => {
    // Full day: 8 stops spanning 08:00..16:00 (overlap at 09:00, open 16:00 slot).
    // Current service finishes at 16:30 (15:00 locked stop + 30m work, wait—last stop at 15:00 ends 15:40, return 25m -> 16:05)
    // Make last fixed stop at 16:00 (work 45m -> service ends 16:45, return leg 25m -> home arrival 17:10 > closeMin 17:00!)
    // Open hour is 14:00 (between 13:00 and 15:00). Moving flex9 -> 14:00 adds small drive, keeps service <= 16:50 <= 17:00 and home <= 17:15 <= 18:00.
    const stops = [
      makeStop('s8', 8, { movable: false, workMin: 40, lng: HQ.lng + 0.01 }),
      makeStop('s9f', 9, { movable: false, workMin: 35, lng: HQ.lng + 0.02 }),
      makeStop('s9m', 9, { movable: true, workMin: 35, lng: HQ.lng + 0.03 }),
      makeStop('s10', 10, { movable: false, workMin: 40, lng: HQ.lng + 0.04 }),
      makeStop('s11', 11, { movable: false, workMin: 40, lng: HQ.lng + 0.05 }),
      makeStop('s12', 12, { movable: false, workMin: 40, lng: HQ.lng + 0.06 }),
      makeStop('s13', 13, { movable: false, workMin: 40, lng: HQ.lng + 0.07 }),
      makeStop('s15', 15, { movable: false, workMin: 40, lng: HQ.lng + 0.08 }),
      makeStop('s16', 16, { movable: false, workMin: 45, lng: HQ.lng + 0.09 }),
    ];
    const legMin = (a, b) => {
      if (b === HQ) return 25; // return leg pushes home arrival to 17:10 (> closeMin 17:00, <= returnByMin 18:00)
      if (a.id === 's13' && b.id === 's9m') return 12;
      if (a.id === 's9m' && b.id === 's15') return 12;
      return 8;
    };

    const res = planDay({
      stops, origin: HQ, departureMin: H(8), legMin,
      options: {
        overlapClearAllowanceMin: OVERLAP_CLEAR_MAX_EXTRA_DRIVE_MIN,
        overlapClearMaxExtraEndMin: OVERLAP_CLEAR_MAX_EXTRA_END_MIN,
        closeMin: H(17),
        returnByMin: H(18),
      },
    });
    expect(res.current.endMin).toBe(H(16) + 45);
    expect(res.current.returnAtMin).toBe(H(17) + 10);
    expect(res.accepted).toBe(true);
    expect(res.reason).toBe('overlap_cleared');
    expect(res.plannedOverlaps).toBe(0);
    expect(res.best.endMin).toBeLessThanOrEqual(H(17));
    expect(res.best.returnAtMin).toBeLessThanOrEqual(H(18));
    expect(res.changes).toEqual([{ id: 's9m', fromMin: H(9), toMin: H(14) }]);

    // Verify appSimCheck exposes separate endMin and returnAtMin on a real stop sequence.
    const simRows = [
      row('fs1', 0.01, 9, { estimated_duration_minutes: 30 }),
      row('fs2', 0.02, 10, { estimated_duration_minutes: 30 }),
    ];
    const check = appSimCheck({
      groups: simRows.map((r) => [r]),
      baselineOrder: ['fs1', 'fs2'],
      best: { order: ['fs1', 'fs2'], slots: { fs1: H(9), fs2: H(10) } },
      origin: HQ, departureMin: H(8), marginMin: 15, returnByMin: H(18),
    });
    expect(check.current.returnAtMin).toBeGreaterThan(check.current.endMin);
    expect(check.planned.returnAtMin).toBeGreaterThan(check.planned.endMin);
    expect(check.planned.promisesOk).toBe(true);
  });
});

describe('3. Single 9-case overlap parity table across planner, apply.assertNoClash, and nightly-audit-email (Must-Fix #3)', () => {
  const DATE = '2026-12-10';
  const TECH = 'tech-1';
  const EXCLUDED = new Set(['cancelled', 'completed', 'skipped', 'rescheduled', 'no_show']);

  const toMin = (hhmm) => {
    if (!hhmm) return null;
    const [h, m] = String(hhmm).slice(0, 5).split(':').map(Number);
    return h * 60 + m;
  };

  function svcRow(id, hour, {
    cust = `cust-${id}`, dur = 30, endHour = hour + 1, endMinStr = null,
    status = 'confirmed', tech = TECH, visitId = null, rpv = null, heldAt = null,
    addr = `${id} Parity Ln`, lngOffset = 0.01, startStr = null,
    windowsPreclosed = false, suppressedBySibling = false,
  } = {}) {
    const start = startStr !== undefined && startStr !== null ? startStr : (hour == null ? null : `${String(hour).padStart(2, '0')}:00:00`);
    const end = endMinStr !== undefined && endMinStr !== null
      ? endMinStr
      : (hour == null ? null : (endHour == null ? null : `${String(endHour).padStart(2, '0')}:00:00`));
    return {
      id,
      technician_id: tech,
      customer_id: cust,
      visit_id: visitId,
      status,
      scheduled_date: DATE,
      window_start: start,
      window_end: end,
      estimated_duration_minutes: dur,
      service_type: 'Quarterly Pest Control Service',
      reservation_policy_version: rpv,
      reservation_service_mix: rpv === 2 ? { version: 2, primary: 'pest' } : null,
      held_at: heldAt,
      service_address_line1: addr,
      service_address_line2: null,
      service_address_city: 'Bradenton',
      service_address_zip: '34205',
      customer_address_line1: addr,
      customer_city: 'Bradenton',
      customer_zip: '34205',
      lat: HQ.lat,
      lng: HQ.lng + lngOffset,
      windows_preclosed: windowsPreclosed,
      suppressed_by_sibling: suppressedBySibling,
    };
  }

  function effectiveEndMin(r) {
    const s = toMin(r.window_start);
    if (s == null) return null;
    return r.window_end ? toMin(r.window_end) : s + (Number(r.estimated_duration_minutes) || 60);
  }

  function evaluatePlannerOverlaps(allRows, sharedLive) {
    const active = allRows.filter((r) => !EXCLUDED.has(r.status) && !r.held_at && r.window_start != null);
    const ownRows = active.filter((r) => String(r.technician_id || '') === TECH);
    const blockedHours = replanInternals.blockedHoursFor(active, TECH, false);
    const groups = coVisitGroups(ownRows).map((g) => g.map((r) => ({ row: r, why: null, pref: null })));
    const stops = replanInternals.buildPlannerStops(groups);
    const slots = Object.fromEntries(stops.map((s) => [s.id, s.slotStartMin]));
    return countIllegalOverlaps(stops, slots, sharedLive ? 2 : 1, blockedHours) > 0;
  }

  async function evaluateAssertNoClash(allRows, sharedLive) {
    process.env.GATE_SHARED_ARRIVAL_WINDOWS = sharedLive ? 'true' : 'off';
    const active = allRows.filter((r) => !EXCLUDED.has(r.status) && !r.held_at && r.window_start != null);
    const ownRows = active.filter((r) => String(r.technician_id || '') === TECH);
    const groups = coVisitGroups(ownRows);
    const written = groups.flatMap((g) => g.map((r) => ({
      id: r.id,
      customer_id: r.customer_id,
      visit_id: r.visit_id,
      start: String(r.window_start).slice(0, 5),
      end: String(r.window_end || `${String(Math.floor(effectiveEndMin(r) / 60)).padStart(2, '0')}:${String(effectiveEndMin(r) % 60).padStart(2, '0')}`).slice(0, 5),
      ...(g.length > 1 ? { coVisitIds: g.map((x) => x.id) } : {}),
    })));
    const deps = {
      occupancyExcludeStatuses: ['cancelled', 'completed', 'skipped', 'rescheduled', 'no_show'],
      loadDayRows: async () => active,
      findConflicts: async ({ windowStart, windowEnd, excludeServiceIds }) => {
        const s = toMin(windowStart);
        const e = toMin(windowEnd);
        const ex = new Set((excludeServiceIds || []).map(String));
        return active.filter((r) => {
          if (ex.has(String(r.id))) return false;
          if (r.technician_id != null && String(r.technician_id) !== TECH) return false;
          const rs = toMin(r.window_start);
          const re = effectiveEndMin(r);
          return rs != null && re != null && rs < e && re > s;
        });
      },
    };
    const route = { order: ownRows.map((r) => r.id) };
    const fresh = { origin: HQ, blocks: [], returnByMin: sharedLive ? H(18) : null };
    try {
      await applyInternals.assertNoClash({}, deps, { dateStr: DATE, techId: TECH, written, route, fresh, env: { departureMin: H(8) } });
      return false; // no clash = legal
    } catch (err) {
      if (err.code === 'SLOT_TAKEN') return true; // clash = illegal
      throw err;
    }
  }

  function evaluateAuditEmailOverlaps(allRows, sharedLive) {
    process.env.GATE_SHARED_ARRIVAL_WINDOWS = sharedLive ? 'true' : 'off';
    const live = allRows.filter((r) => ['pending', 'confirmed'].includes(r.status) && !r.held_at && r.window_start != null);
    const pairs = [];
    for (let i = 0; i < live.length; i += 1) {
      for (let j = i + 1; j < live.length; j += 1) {
        const a = live[i];
        const b = live[j];
        // Same-customer co-visit pairs never overlap themselves in queryScheduledOverlaps.
        if (String(a.customer_id) === String(b.customer_id)) continue;
        // Same tech OR one unassigned (hard conflict).
        const sameScope = (a.technician_id === TECH && b.technician_id === TECH)
          || (a.technician_id == null && b.technician_id === TECH)
          || (b.technician_id == null && a.technician_id === TECH);
        if (!sameScope) continue;
        const sa = toMin(a.window_start);
        const ea = effectiveEndMin(a);
        const sb = toMin(b.window_start);
        const eb = effectiveEndMin(b);
        if (sa < eb && sb < ea) {
          pairs.push({
            scheduled_date: DATE,
            technician_id: TECH,
            id_a: a.id, visit_id_a: a.visit_id, status_a: a.status,
            start_a: a.window_start, end_a: a.window_end, dur_a: a.estimated_duration_minutes,
            svc_a: a.service_type, rpv_a: a.reservation_policy_version, held_a: a.held_at, tech_a: a.technician_id,
            id_b: b.id, visit_id_b: b.visit_id, status_b: b.status,
            start_b: b.window_start, end_b: b.window_end, dur_b: b.estimated_duration_minutes,
            svc_b: b.service_type, rpv_b: b.reservation_policy_version, held_b: b.held_at, tech_b: b.technician_id,
          });
        }
      }
    }
    const hourCounts = new Map();
    for (const p of pairs) {
      if (String(p.start_a) !== String(p.start_b)) continue;
      const key = `${DATE}|${TECH}|${String(p.start_a).slice(0, 5)}`;
      if (!hourCounts.has(key)) hourCounts.set(key, new Set());
      hourCounts.get(key).add(String(p.id_a));
      hourCounts.get(key).add(String(p.id_b));
    }
    return pairs.some((p) => {
      // Blocked hour (unassigned stop overlapping tech's stop): never an approved shared overlap.
      if (p.tech_a == null || p.tech_b == null) return true;
      return !nightlyAuditEmail.isApprovedSharedOverlap(p, hourCounts);
    });
  }

  const PARITY_CASES = [
    {
      name: '1. co-visit pair counted as one unit (never overlaps itself)',
      sharedLive: true,
      expectedIllegal: false,
      rows: () => [
        svcRow('co1', 9, { cust: 'cust-co', addr: '10 Same House Rd', dur: 30 }),
        svcRow('co2', 9, { cust: 'cust-co', addr: '10 Same House Rd', dur: 25 }),
      ],
    },
    {
      name: '2a. two shareable stops whose combined work is >60 min (40m+40m) are legal under shared windows for one customer (the writer never joins two, owner 2026-12-24)',
      sharedLive: true,
      expectedIllegal: false,
      rows: () => [
        svcRow('sh1', 9, { cust: 'cust-one', dur: 40, lngOffset: 0.01 }),
        svcRow('sh2', 9, { cust: 'cust-one', dur: 40, lngOffset: 0.015 }),
      ],
    },
    {
      name: '2b. co-visit pair whose combined work is >60 min (45m+35m) + another customer at 9 AM is illegal',
      sharedLive: true,
      expectedIllegal: true,
      rows: () => [
        svcRow('co1', 9, { cust: 'cust-co', addr: '10 Same House Rd', dur: 45 }),
        svcRow('co2', 9, { cust: 'cust-co', addr: '10 Same House Rd', dur: 35 }),
        svcRow('other', 9, { dur: 30, lngOffset: 0.015 }),
      ],
    },
    {
      name: '3a. 60-min window with >60 work minutes (75m) sharing the same hour is illegal',
      sharedLive: true,
      expectedIllegal: true,
      rows: () => [
        svcRow('spill', 9, { dur: 75, endHour: 10 }),
        svcRow('s9b', 9, { dur: 30, endHour: 10, lngOffset: 0.015 }),
      ],
    },
    {
      name: '3b. open-ended 9 AM visit with 75m work spilling into 10 AM overlaps a 10 AM visit',
      sharedLive: true,
      expectedIllegal: true,
      rows: () => [
        svcRow('spillOpen', 9, { dur: 75, endHour: null }),
        svcRow('s10', 10, { dur: 30, endHour: 11, lngOffset: 0.015 }),
      ],
    },
    {
      name: '3c. 60-min window (09:00-10:00) with 75m work followed by 10:00-11:00 is legal (2h arrival window absorbs spillover)',
      sharedLive: true,
      expectedIllegal: false,
      rows: () => [
        svcRow('spillNext', 9, { dur: 75, endHour: 10 }),
        svcRow('s10', 10, { dur: 30, endHour: 11, lngOffset: 0.015 }),
      ],
    },
    {
      name: '4a. one shareable stop + one unshareable (visit_id grouped) stop is illegal',
      sharedLive: true,
      expectedIllegal: true,
      rows: () => [
        svcRow('sh1', 9, { dur: 30 }),
        svcRow('grp1', 9, { dur: 30, visitId: 'visit-group-1' }),
      ],
    },
    {
      name: '4b. order independence: unshareable stop listed first + two shareable stops is illegal',
      sharedLive: true,
      expectedIllegal: true,
      rows: () => [
        svcRow('grp1', 9, { dur: 30, visitId: 'visit-group-1' }),
        svcRow('sh1', 9, { dur: 30 }),
        svcRow('sh2', 9, { dur: 30 }),
      ],
    },
    {
      name: '5. a third shareable stop in the same hour is illegal',
      sharedLive: true,
      expectedIllegal: true,
      rows: () => [
        svcRow('s1', 9, { dur: 25, lngOffset: 0.01 }),
        svcRow('s2', 9, { dur: 25, lngOffset: 0.012 }),
        svcRow('s3', 9, { dur: 25, lngOffset: 0.014 }),
      ],
    },
    {
      name: '6. fixed+fixed overlap under legacy maxPerHour=1 is illegal identically across all three checks',
      sharedLive: false,
      expectedIllegal: true,
      rows: () => [
        svcRow('f1', 9, { dur: 30 }),
        svcRow('f2', 9, { dur: 30, lngOffset: 0.015 }),
      ],
    },
    {
      name: '7. cancelled, skipped, and completed visits at 9 AM are excluded (zero illegal overlaps)',
      sharedLive: false,
      expectedIllegal: false,
      rows: () => [
        svcRow('live', 9, { dur: 30, status: 'confirmed' }),
        svcRow('c1', 9, { dur: 30, status: 'cancelled' }),
        svcRow('sk1', 9, { dur: 30, status: 'skipped' }),
        svcRow('dn1', 9, { dur: 30, status: 'completed' }),
      ],
    },
    {
      name: '8. blocked hour (unassigned visit at 9 AM) is illegal even under shared windows',
      sharedLive: true,
      expectedIllegal: true,
      rows: () => [
        svcRow('own9', 9, { dur: 30, tech: TECH }),
        svcRow('unassigned9', 9, { dur: 30, tech: null }),
      ],
    },
    {
      name: '9a. un-frozen windowless placeholder (#9327 windows_preclosed) is not double-counted',
      sharedLive: true,
      expectedIllegal: false,
      rows: () => [
        svcRow('s1', 9, { cust: 'cust-one', dur: 30, lngOffset: 0.01 }),
        svcRow('s2', 9, { cust: 'cust-one', dur: 30, lngOffset: 0.012 }),
        svcRow('ph9327', null, { dur: 30, startStr: null, endMinStr: null, windowsPreclosed: true }),
      ],
    },
    {
      name: '9b. un-frozen same-bucket suppressed co-visit placeholder (#9327) counts as one unit',
      sharedLive: true,
      expectedIllegal: false,
      rows: () => [
        svcRow('owner9', 9, { cust: 'cust-sib', addr: '22 Sibling Way', dur: 30 }),
        svcRow('sib9', 9, { cust: 'cust-sib', addr: '22 Sibling Way', dur: 25, suppressedBySibling: true }),
      ],
    },
  ];

  test.each(PARITY_CASES)('$name', async ({ rows: makeRows, sharedLive, expectedIllegal }) => {
    const rows = makeRows();
    const plannerIllegal = evaluatePlannerOverlaps(rows, sharedLive);
    const applyIllegal = await evaluateAssertNoClash(rows, sharedLive);
    const emailIllegal = evaluateAuditEmailOverlaps(rows, sharedLive);
    expect(plannerIllegal).toBe(expectedIllegal);
    expect(applyIllegal).toBe(expectedIllegal);
    expect(emailIllegal).toBe(expectedIllegal);
  });

  test('countIllegalOverlaps is order-independent for mixed shareable + unshareable stops', () => {
    const s1 = makeStop('s1', 9, { shareable: true, workMin: 30 });
    const s2 = makeStop('s2', 9, { shareable: true, workMin: 30 });
    const big = makeStop('big', 9, { shareable: false, workMin: 90, slotWidthMin: 90 });
    const slots = { s1: H(9), s2: H(9), big: H(9) };
    expect(countIllegalOverlaps([s1, s2, big], slots, 2)).toBe(2);
    expect(countIllegalOverlaps([big, s1, s2], slots, 2)).toBe(2);
    expect(countIllegalOverlaps([s1, big, s2], slots, 2)).toBe(2);
  });
});

describe('4. Hard churn bounds, >2h block lock, >24h old+new lock, $0 API, and undo record (Must-Fix #4)', () => {
  test('drive budget (+15 min) is a hard filter: over-budget plan never wins, in-budget 2-household plan beats over-budget 1-household plan', () => {
    // Current [locked8, locked9, clash9, locked10] drives 25 min; moving clash9 past locked10 to 11 AM drives 45 (+20 > +15) -> REJECTED.
    const overBudgetStops = [
      makeStop('locked8', 8, { movable: false, workMin: 30, lng: HQ.lng + 0.01 }),
      makeStop('locked9', 9, { movable: false, workMin: 30, lng: HQ.lng + 0.01 }),
      makeStop('clash9', 9, { movable: true, workMin: 30, lng: HQ.lng + 0.02 }),
      makeStop('locked10', 10, { movable: false, workMin: 30, lng: HQ.lng + 0.01 }),
    ];
    const overLeg = (a, b) => (a.id === 'locked10' && b.id === 'clash9' ? 25 : 5);
    const rejected = planDay({
      stops: overBudgetStops, origin: HQ, departureMin: H(8), legMin: overLeg,
      options: { overlapClearAllowanceMin: OVERLAP_CLEAR_MAX_EXTRA_DRIVE_MIN },
    });
    expect(rejected.accepted).toBe(false);
    expect(rejected.changes).toEqual([]);

    // In-budget 2-change plan (+0m) beats over-budget 1-change plan (+20m), with locked12 keeping endMin unchanged.
    const choiceStops = [
      makeStop('locked8', 8, { movable: false, workMin: 30, lng: HQ.lng + 0.01 }),
      makeStop('locked9', 9, { movable: false, workMin: 30, lng: HQ.lng + 0.01 }),
      makeStop('clash9', 9, { movable: true, workMin: 30, lng: HQ.lng + 0.02 }),
      makeStop('flex10', 10, { movable: true, workMin: 30, lng: HQ.lng + 0.03 }),
      makeStop('locked12', 12, { movable: false, workMin: 30, lng: HQ.lng + 0.01 }),
    ];
    const choiceLeg = (a, b) => (a.id === 'clash9' && b.id === 'locked12' ? 25 : 5);
    const chosen = planDay({
      stops: choiceStops, origin: HQ, departureMin: H(8), legMin: choiceLeg,
      options: { overlapClearAllowanceMin: OVERLAP_CLEAR_MAX_EXTRA_DRIVE_MIN },
    });
    expect(chosen.accepted).toBe(true);
    expect(chosen.reason).toBe('overlap_cleared');
    expect(chosen.best.driveMin).toBeLessThanOrEqual(chosen.current.driveMin + OVERLAP_CLEAR_MAX_EXTRA_DRIVE_MIN);
    expect(chosen.movedHouseholds).toBe(2);
    expect(chosen.changes.map((c) => c.id).sort()).toEqual(['clash9', 'flex10']);
  });

  test('hard cap of max 2 households moved per overlap removed rejects a 3-household cascade, allows same-household multi-stop', () => {
    expect(OVERLAP_CLEAR_MAX_HOUSEHOLDS_PER_OVERLAP).toBe(2);
    // Cascade where clearing 1 overlap at 9 AM can ONLY succeed by moving 3 distinct households:
    // locked9 @ 9, clash9 @ 9 (pref 10..11), m10 @ 10 (pref 11..12), m11 @ 11 (pref 12..13), locked13 @ 13.
    const cascade = [
      makeStop('locked9', 9, { movable: false, workMin: 30 }),
      { ...makeStop('clash9', 9, { movable: true, workMin: 30, householdKey: 'hh-1' }), pref: { startMin: H(10), endMin: H(11) } },
      { ...makeStop('m10', 10, { movable: true, workMin: 30, householdKey: 'hh-2' }), pref: { startMin: H(11), endMin: H(12) } },
      { ...makeStop('m11', 11, { movable: true, workMin: 30, householdKey: 'hh-3' }), pref: { startMin: H(12), endMin: H(13) } },
      makeStop('locked13', 13, { movable: false, workMin: 30 }),
    ];
    const rejected = planDay({
      stops: cascade, origin: HQ, departureMin: H(8), legMin: () => 5,
      options: { overlapClearAllowanceMin: OVERLAP_CLEAR_MAX_EXTRA_DRIVE_MIN },
    });
    expect(rejected.accepted).toBe(false);
    expect(rejected.changes).toEqual([]);
    // evaluateVerdict also independently enforces the 2-households-per-overlap hard cap.
    expect(evaluateVerdict({
      current: { driveMin: 50, endMin: H(14), returnAtMin: H(14) + 5 },
      planned: { driveMin: 55, endMin: H(14), returnAtMin: H(14) + 5 },
      minSavingMin: 10, currentOverlaps: 1, plannedOverlaps: 0, movedHouseholds: 3,
      overlapClearAllowanceMin: OVERLAP_CLEAR_MAX_EXTRA_DRIVE_MIN, closeMin: H(17),
    })).toEqual({ accepted: false, reason: 'saving_below_floor' });

    // Same 3 stops when m10 and m11 belong to the SAME household ('hh-2') -> 2 distinct households <= 2 -> ACCEPTED!
    const twoHouseholds = cascade.map((s) => (s.id === 'm11' ? { ...s, householdKey: 'hh-2' } : s));
    expect(countMovedHouseholds(twoHouseholds, { locked9: H(9), clash9: H(10), m10: H(11), m11: H(12), locked13: H(13) })).toBe(2);
    const allowed = planDay({
      stops: twoHouseholds, origin: HQ, departureMin: H(8), legMin: () => 5,
      options: { overlapClearAllowanceMin: OVERLAP_CLEAR_MAX_EXTRA_DRIVE_MIN },
    });
    expect(allowed.accepted).toBe(true);
    expect(allowed.reason).toBe('overlap_cleared');
    expect(allowed.movedHouseholds).toBe(2);
  });

  test('skips gap-packing on any tech-day accepted as overlap_cleared (no extra pack moves outside caps)', async () => {
    process.env.GATE_DAY_REPLAN = 'true';
    process.env.DAY_REPLAN_DAYS_AHEAD = '1';
    // 9 AM overlap (locked9 + flex9), plus a movable 3 PM stop that gap-packing WOULD pull earlier if pack ran.
    const rows = [
      row('locked9', 0.01, 9, { auto_dispatch_locked: true, estimated_duration_minutes: 30 }),
      row('flex9', 0.015, 9, { estimated_duration_minutes: 30 }),
      row('late15', 0.02, 15, { estimated_duration_minutes: 30 }),
    ];
    const { conn, db } = makeDb({ rows, log: nightLog(rows) });
    const { deps } = makeApplyDeps(db, { now: NOW });
    const out = await runDayReplanIfEnabled({ now: NOW, conn, deps });
    expect(out.accepted).toBe(1);
    expect(out.packed).toBe(0);
    const insert = db.inserts.find((i) => i.table === 'day_replan_plans').row;
    expect(insert.reason).toBe('overlap_cleared');
    const changes = JSON.parse(insert.changes);
    expect(changes).toEqual([{ id: 'flex9', from: '09:00', to: '10:00' }]);
    // late15 stayed untouched at 15:00 (gap-packing did NOT run!).
    expect(db.rows.find((r) => r.id === 'late15').window_start.slice(0, 5)).toBe('15:00');
  });

  test('preserves #9365 >2h multi_hour_block lock: never enters movable candidate set even during overlap clearing', async () => {
    process.env.GATE_DAY_REPLAN = 'shadow';
    process.env.DAY_REPLAN_DAYS_AHEAD = '1';
    const rows = [
      row('locked8', 0.005, 8, { auto_dispatch_locked: true, estimated_duration_minutes: 30 }),
      row('big3h', 0.01, 9, {
        window_start: '09:00:00', window_end: '12:00:00', estimated_duration_minutes: 180,
      }),
      row('flex9', 0.015, 9, {
        window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 30,
      }),
    ];
    const { conn, db } = makeDb({ rows, log: nightLog(rows) });
    const out = await runDayReplanIfEnabled({ now: NOW, conn });
    expect(out.accepted).toBe(1);
    const insert = db.inserts.find((i) => i.table === 'day_replan_plans').row;
    expect(insert.reason).toBe('overlap_cleared');
    const fixed = JSON.parse(insert.fixed);
    expect(fixed).toContainEqual({ id: 'big3h', why: 'multi_hour_block' });
    const changes = JSON.parse(insert.changes);
    // big3h stayed fixed at 09:00-12:00; flex9 skipped all three hours (09, 10, 11) and landed at 12:00.
    expect(changes).toEqual([{ id: 'flex9', from: '09:00', to: '12:00' }]);
  });

  test('>24h lock enforces BOTH old time and new time (planner skips locked 08:00 destination; apply.recheckVisit also blocks)', async () => {
    // now = 2026-11-03 08:00 ET -> tomorrow 08:00 is 24.00h (<= 24.25h LOCKED); 09:00 is 25.00h (MOVABLE).
    const nowAt8Et = new Date('2026-11-03T13:00:00Z');
    expect(replanInternals.firstUnlockedHour('2026-11-04', nowAt8Et, H(8))).toBe(9);

    process.env.GATE_DAY_REPLAN = 'true';
    process.env.DAY_REPLAN_DAYS_AHEAD = '1';
    // Two movable stops at 09:00, locked stop at 10:00: normally flex pass moves one to 08:00,
    // but 08:00 is <= 24.25h away so planner MUST NOT move into 08:00 (picks 11:00 instead).
    const rows = [
      row('m9a', 0.01, 9, { estimated_duration_minutes: 30 }),
      row('m9b', 0.015, 9, { estimated_duration_minutes: 30 }),
      row('locked10', 0.02, 10, { auto_dispatch_locked: true, estimated_duration_minutes: 30 }),
    ];
    const { conn, db } = makeDb({ rows, log: nightLog(rows) });
    const { deps } = makeApplyDeps(db, { now: nowAt8Et });
    const out = await runDayReplanIfEnabled({ now: nowAt8Et, conn, deps });
    expect(out.accepted).toBe(1);
    const changes = JSON.parse(db.inserts.find((i) => i.table === 'day_replan_plans').row.changes);
    expect(changes).toHaveLength(1);
    expect(changes[0].to).not.toBe('08:00');
    expect(changes[0].to).toBe('11:00');

    // apply.js recheckVisit independently blocks moving a 09:00 stop into 08:00 (within 24.25h).
    const db2 = makeDb({ rows: [row('solo9', 0.01, 9)] });
    const { deps: deps2 } = makeApplyDeps(db2.db, { now: nowAt8Et });
    await expect(
      applyInternals.recheckVisit(db2.conn, deps2, { id: 'solo9', dateStr: '2026-11-04', toStart: H(8) }),
    ).rejects.toMatchObject({ code: 'NOT_MOVABLE', why: 'within_24h' });
  });

  test('the same double-booking is left alone when the office made it (owner 2026-12-24)', async () => {
    process.env.GATE_DAY_REPLAN = 'true';
    process.env.DAY_REPLAN_DAYS_AHEAD = '1';
    const rows = [
      row('office9', 0.01, 9, { estimated_duration_minutes: 30 }),
      row('flex9', 0.02, 9, { estimated_duration_minutes: 30 }),
    ];
    const { conn, db } = makeDb({ rows, log: nightLog([rows[1]]) }); // office9 was booked there: no move history
    const { deps } = makeApplyDeps(db, { now: NOW });
    await runDayReplanIfEnabled({ now: NOW, conn, deps });
    expect(db.rows.map((r) => r.window_start.slice(0, 5))).toEqual(['09:00', '09:00']);
    expect(JSON.parse(db.inserts.find((i) => i.table === 'day_replan_plans').row.fixed)).toEqual(expect.arrayContaining([
      { id: 'office9', why: 'office_shared_hour' }, { id: 'flex9', why: 'office_shared_hour' },
    ]));
  });

  test('appSimCheck makes $0 paid road-time API calls and plan row + reschedule_log record exact before/after times for undo', async () => {
    const spyFallback = jest.spyOn(RouteOptimizer, 'fallbackLegMetrics');
    const spyDistMatrix = RouteOptimizer.getDistanceMatrix ? jest.spyOn(RouteOptimizer, 'getDistanceMatrix') : null;
    process.env.GATE_DAY_REPLAN = 'true';
    process.env.DAY_REPLAN_DAYS_AHEAD = '1';
    const rows = [
      row('locked9', 0.01, 9, { auto_dispatch_locked: true, estimated_duration_minutes: 30 }),
      row('flex9', 0.02, 9, { estimated_duration_minutes: 30 }),
    ];
    const { conn, db } = makeDb({ rows, log: nightLog(rows) });
    const { deps } = makeApplyDeps(db, { now: NOW });
    await runDayReplanIfEnabled({ now: NOW, conn, deps });

    expect(spyFallback).toHaveBeenCalled();
    if (spyDistMatrix) expect(spyDistMatrix).not.toHaveBeenCalled();
    spyFallback.mockRestore();
    if (spyDistMatrix) spyDistMatrix.mockRestore();

    const planRow = db.inserts.find((i) => i.table === 'day_replan_plans').row;
    expect(planRow.reason).toBe('overlap_cleared');
    expect(JSON.parse(planRow.changes)).toEqual([{ id: 'flex9', from: '09:00', to: '08:00' }]);
    const resched = db.inserts.find((i) => i.table === 'reschedule_log').row;
    expect(resched).toMatchObject({
      scheduled_service_id: 'flex9',
      original_date: '2026-11-04',
      new_date: '2026-11-04',
      original_window: '09:00:00-10:00:00',
      new_window: '08:00-09:00',
      initiated_by: 'day_replan',
    });
  });
});

describe('5. Hard runtime iteration cap (Must-Fix #5)', () => {
  test('exhaustive search falls through cleanly to search_budget_exceeded when iteration cap is hit', () => {
    const stops = [
      makeStop('s1', 8, { lng: HQ.lng + 0.01 }),
      makeStop('s2', 9, { lng: HQ.lng + 0.02 }),
      makeStop('s3', 9, { lng: HQ.lng + 0.03 }),
      makeStop('s4', 10, { lng: HQ.lng + 0.04 }),
      makeStop('s5', 11, { lng: HQ.lng + 0.05 }),
    ];
    const res = planDay({
      stops, origin: HQ, departureMin: H(8), legMin: () => 5,
      options: { overlapClearAllowanceMin: 15, maxSearchIterations: 5 },
    });
    expect(res.accepted).toBe(false);
    expect(res.best).toBeNull();
    expect(res.reason).toBe('search_budget_exceeded');
    expect(res.changes).toEqual([]);
  });

  test('local search (10+ stops) falls through cleanly to search_budget_exceeded when iteration cap is hit', () => {
    const stops = Array.from({ length: 10 }, (_, i) => makeStop(`ls${i}`, 8 + Math.min(i, 8), {
      workMin: 25, lng: HQ.lng + 0.01 * (i + 1),
    }));
    const res = planDay({
      stops, origin: HQ, departureMin: H(8), legMin: () => 5,
      options: { overlapClearAllowanceMin: 15, maxPerHour: 2, closeMin: H(18), maxSearchIterations: 3 },
    });
    expect(res.accepted).toBe(false);
    expect(res.best).toBeNull();
    expect(res.reason).toBe('search_budget_exceeded');
    expect(res.changes).toEqual([]);
  });
});

describe('6. Nightly applied cap: max 3 overlap_cleared plans per night (Must-Fix #8)', () => {
  const overlapDay = (dateStr, tag) => [
    row(`f-${tag}`, 0.01, 9, { scheduled_date: dateStr, auto_dispatch_locked: true, estimated_duration_minutes: 30 }),
    row(`m-${tag}`, 0.015, 9, { scheduled_date: dateStr, estimated_duration_minutes: 30 }),
  ];

  test('applies at most 3 overlap_cleared tech-days per night, records overflow as overlap_clear_nightly_cap, and still applies normal drive-saving days', async () => {
    process.env.GATE_DAY_REPLAN = 'true';
    process.env.DAY_REPLAN_DAYS_AHEAD = '5';
    const dates = ['2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07', '2026-11-08'];
    const rows = [
      ...overlapDay(dates[0], 'd1'),
      ...overlapDay(dates[1], 'd2'),
      ...overlapDay(dates[2], 'd3'),
      ...overlapDay(dates[3], 'd4'),
      // Day 5: normal drive-saving zigzag day (reason='accepted') MUST still apply!
      ...zigzagRows().map((r) => ({ ...r, id: `${r.id}-d5`, scheduled_date: dates[4] })),
    ];
    const { conn, db } = makeDb({ rows, log: nightLog(rows) });
    const { deps } = makeApplyDeps(db, { now: NOW });
    const out = await runDayReplanIfEnabled({ now: NOW, conn, deps });

    expect(out.status).toBe('completed');
    const byDate = Object.fromEntries(out.apply.map((a) => [a.date, a]));
    expect(byDate[dates[0]]).toMatchObject({ status: 'applied', reason: 'applied', moved: 1 });
    expect(byDate[dates[1]]).toMatchObject({ status: 'applied', reason: 'applied', moved: 1 });
    expect(byDate[dates[2]]).toMatchObject({ status: 'applied', reason: 'applied', moved: 1 });
    // 4th overlap_cleared day is capped: not written to scheduled_services, recorded clearly on day_replan_plans.
    expect(byDate[dates[3]]).toMatchObject({ status: 'skipped', reason: 'overlap_clear_nightly_cap', moved: 0 });
    expect(db.rows.find((r) => r.id === 'm-d4').window_start.slice(0, 5)).toBe('09:00');
    const d4Plan = db.plans.find((p) => p.service_date === dates[3]);
    expect(d4Plan).toMatchObject({
      accepted: true,
      reason: 'overlap_cleared',
      apply_status: 'skipped',
      apply_reason: 'overlap_clear_nightly_cap',
    });
    expect(JSON.parse(d4Plan.changes)).toEqual([{ id: 'm-d4', from: '09:00', to: '08:00' }]);
    // 5th day (normal drive-saving) still applied cleanly.
    expect(byDate[dates[4]]).toMatchObject({ status: 'applied', reason: 'applied' });
  });

  test('a skipped overlap_cleared attempt (blackout_date) does not burn one of the 3 nightly apply slots', async () => {
    process.env.GATE_DAY_REPLAN = 'true';
    process.env.DAY_REPLAN_DAYS_AHEAD = '4';
    const dates = ['2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07'];
    const rows = dates.flatMap((d, i) => overlapDay(d, `b${i + 1}`));
    const { conn, db } = makeDb({ rows, log: nightLog(rows) });
    const { deps } = makeApplyDeps(db, {
      now: NOW,
      over: { isBlackoutDate: jest.fn(async (d) => d === dates[1]) },
    });
    const out = await runDayReplanIfEnabled({ now: NOW, conn, deps });
    const byDate = Object.fromEntries(out.apply.map((a) => [a.date, a]));
    expect(byDate[dates[0]]).toMatchObject({ status: 'applied' });
    expect(byDate[dates[1]]).toMatchObject({ status: 'skipped', reason: 'blackout_date' });
    expect(byDate[dates[2]]).toMatchObject({ status: 'applied' });
    expect(byDate[dates[3]]).toMatchObject({ status: 'applied' });
  });
});

// Owner 2026-12-26: a restart cut the 4:40 run off. The retry finishes that run; it never plans a finished day again.
describe('7. The retry after a restart finishes the cut-off run', () => {
  const THIS_MORNING = '2026-11-03T09:40:05Z';
  const PLANNED = ['2026-11-04', '2026-11-05'];
  const pair = (date, tag) => [row(`x-${tag}`, 0.01, 14, { scheduled_date: date }), row(`y-${tag}`, 0.015, 14, { scheduled_date: date })];
  const hours = (db, tag) => db.rows.filter((r) => r.id.endsWith(`-${tag}`)).map((r) => r.window_start.slice(0, 5));
  const setup = () => {
    process.env.GATE_DAY_REPLAN = 'true';
    const rows = [...pair(PLANNED[0], 'd1'), ...pair(PLANNED[1], 'd2')];
    const { conn, db } = makeDb({ rows, log: nightLog(rows) });
    const { deps } = makeApplyDeps(db, { now: NOW });
    const run = async (days, resume) => {
      process.env.DAY_REPLAN_DAYS_AHEAD = String(days);
      const out = await runDayReplanIfEnabled({ now: NOW, conn, deps, resume });
      db.plans.forEach((p) => { p.created_at = p.created_at || THIS_MORNING; });
      return out;
    };
    return { conn, db, deps, run };
  };

  test('a day already saved keeps its hours, and the days not reached are planned under the same run', async () => {
    const { db, run } = setup();
    const cut = await run(1, false);
    expect(cut.appliedVisits).toBe(1);
    const saved = hours(db, 'd1');
    const out = await run(2, true);
    expect(hours(db, 'd1')).toEqual(saved);
    expect(out.runId).toBe(cut.runId);
    expect(out.apply).toEqual([expect.objectContaining({ date: PLANNED[1], status: 'applied' })]);
    expect(db.plans.map((p) => [p.service_date, p.run_id, p.apply_status])).toEqual(PLANNED.map((d) => [d, cut.runId, 'applied']));
  });

  test.each([[null], ['failed']])('a day whose save was cut off or failed (%s) is finished in its own row', async (left) => {
    const { db, run } = setup();
    db.plans.push({
      id: 'half', run_id: 'run-cut', mode: 'apply', service_date: PLANNED[0], technician_id: 'tech-1',
      accepted: true, reason: 'overlap_cleared', apply_status: left, created_at: THIS_MORNING,
    });
    const out = await run(1, true);
    expect(out.appliedVisits).toBe(1);
    expect(db.plans).toEqual([expect.objectContaining({ id: 'half', run_id: 'run-cut', apply_status: 'applied' })]);
  });

  test('a cut-off day with nothing left to plan is closed, so no report reads its old plan', async () => {
    const { db, run } = setup();
    db.rows.find((r) => r.id === 'x-d1').status = 'cancelled';
    db.plans.push({
      id: 'half', run_id: 'run-cut', mode: 'apply', service_date: PLANNED[0], technician_id: 'tech-1',
      accepted: true, reason: 'overlap_cleared', close_gaps: '{}', apply_status: null, created_at: THIS_MORNING,
    });
    expect((await run(1, true)).status).toBe('completed');
    expect(db.plans).toEqual([expect.objectContaining({ id: 'half', accepted: false, apply_status: 'skipped', apply_reason: 'day_changed', close_gaps: null })]);
  });

  test('a cut-off day that cannot be read stays unfinished for the next retry', async () => {
    const { conn, db, deps } = setup();
    db.plans.push({
      id: 'half', run_id: 'run-cut', mode: 'apply', service_date: PLANNED[0], technician_id: 'tech-1',
      accepted: true, reason: 'overlap_cleared', apply_status: null, created_at: THIS_MORNING,
    });
    process.env.DAY_REPLAN_DAYS_AHEAD = '1';
    const failing = new Proxy(conn, {
      apply(target, self, args) {
        if (/^scheduled_services/.test(String(args[0]))) throw new Error('read failed');
        return Reflect.apply(target, self, args);
      },
    });
    const out = await runDayReplanIfEnabled({ now: NOW, conn: failing, deps, resume: true });
    expect(out).toMatchObject({ status: 'completed_with_errors', failed: [{ date: PLANNED[0], reason: 'LOAD_FAILED' }] });
    expect(db.plans).toEqual([expect.objectContaining({ id: 'half', accepted: true, apply_status: null })]);
  });

  const threeRepairs = (createdAt) => [1, 2, 3].map((n) => ({
    id: `earlier-${n}`, run_id: 'run-cut', mode: 'apply', service_date: `2026-11-1${n}`, technician_id: 'tech-1',
    accepted: true, reason: 'overlap_cleared', apply_status: 'applied', created_at: createdAt,
  }));
  test.each([
    ['before the restart: the cap is spent', THIS_MORNING, 'skipped', 'overlap_clear_nightly_cap'],
    ['the night before: they do not count', '2026-11-02T09:40:05Z', 'applied', 'applied'],
  ])('three double-booking repairs saved %s', async (_when, createdAt, status, reason) => {
    const { db, run } = setup();
    db.plans.push(...threeRepairs(createdAt));
    const out = await run(1, true);
    expect(out.apply).toEqual([expect.objectContaining({ date: PLANNED[0], status, reason })]);
  });

  test('the finished days cannot be read: nothing is moved', async () => {
    const { conn, db, deps } = setup();
    const failing = new Proxy(conn, {
      apply(target, self, args) {
        if (args[0] === 'day_replan_plans') throw new Error('read failed');
        return Reflect.apply(target, self, args);
      },
    });
    await expect(runDayReplanIfEnabled({ now: NOW, conn: failing, deps, resume: true })).rejects.toThrow('read failed');
    expect([...hours(db, 'd1'), ...hours(db, 'd2')]).toEqual(['14:00', '14:00', '14:00', '14:00']);
  });
});
