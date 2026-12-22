/**
 * Shared 2-hour arrival windows + `home 6` cutoff (owner 2026-11-29, Phase 1).
 *
 * Covers every Phase 1 seam under GATE_SHARED_ARRIVAL_WINDOWS ('off' | 'shadow' | 'true'):
 *   - Core pure rules & `home 6` role/shift cutoff (shared-arrival-windows.js)
 *   - Nightly day-replan planner (10-stop packing, coherence, exclusive >60m, home 6)
 *   - Watch-only shadow logging in day-replan close_gaps (zero live mutations, $0 spend)
 *   - Transactional apply.js assertNoClash (verified shared hour passes; hard clashes fail)
 *   - 4:10 AM vs 4:40 AM anti-ping-pong parity (current-conflict.js + day-quality.js)
 *   - Auto-dispatch candidate-slots.js slotTaken + plan-taken-hour.js + close-gaps.js
 *   - Booking make-room safety on a day holding an existing shared arrival window
 */
const RouteOptimizer = require('../services/route-optimizer');
const {
  MAX_STOPS_PER_SHARED_HOUR,
  PACK_CLOSE_MIN,
  HOME_BY_SIX_MIN,
  sharedArrivalWindowsMode,
  sharedArrivalWindowsLive,
  canShareHour,
  packingPolicyForTech,
  routeFitsSharedHour,
  filterVerifiedDoubleBookedPairs,
} = require('../services/scheduling/shared-arrival-windows');
const { planDay } = require('../services/day-replan/planner');
const { appSimCheck } = require('../services/day-replan/app-sim');
const { _internals: replan } = require('../services/day-replan');
const { _internals: replanApply } = require('../services/day-replan/apply');
const { _internals: closeGaps } = require('../services/day-replan/close-gaps');
const { measureDayQuality } = require('../services/scheduling/day-quality');
const { staleOrderReasons } = require('../services/route-reorder-window-fit');
const { _internals: candidateSlots } = require('../services/auto-dispatch/candidate-slots');
const { _internals: makeRoom } = require('../services/scheduling/booking-make-room');

const HQ = RouteOptimizer.HQ;
const legMin = (a, b) => RouteOptimizer.fallbackLegMetrics(RouteOptimizer.haversine(a.lat, a.lng, b.lat, b.lng)).minutes;

function makeStop(id, start, {
  lat = 27.4989,
  lng = -82.5748,
  end = null,
  est = 35,
  techId = 'tech-1',
  customerId = null,
  routeOrder = null,
  visitId = null,
  serviceType = 'Quarterly Pest Control Service',
  isRecurring = true,
  movable = true,
} = {}) {
  const startH = Number(start.slice(0, 2));
  const endStr = end || `${String(startH + 1).padStart(2, '0')}:00`;
  return {
    id,
    technician_id: techId,
    customer_id: customerId || `cust-${id}`,
    visit_id: visitId,
    status: 'confirmed',
    scheduled_date: '2026-12-05',
    window_start: `${start}:00`,
    window_end: `${endStr}:00`,
    estimated_duration_minutes: est,
    service_type: serviceType,
    is_recurring: isRecurring,
    recurring_parent_id: isRecurring ? `parent-${id}` : null,
    is_callback: false,
    route_order: routeOrder,
    created_at: new Date('2026-11-20T12:00:00Z'),
    lat,
    lng,
    slotStartMin: startH * 60,
    slotWidthMin: (Number(endStr.slice(0, 2)) - startH) * 60,
    workMin: est,
    storedMin: est,
    movable,
    pref: null,
  };
}

describe('GATE_SHARED_ARRIVAL_WINDOWS — Phase 1 + home 6', () => {
  const prevGate = process.env.GATE_SHARED_ARRIVAL_WINDOWS;
  const prevCap = process.env.GATE_SCHEDULING_CAPACITY;

  afterEach(() => {
    if (prevGate === undefined) delete process.env.GATE_SHARED_ARRIVAL_WINDOWS;
    else process.env.GATE_SHARED_ARRIVAL_WINDOWS = prevGate;
    if (prevCap === undefined) delete process.env.GATE_SCHEDULING_CAPACITY;
    else process.env.GATE_SCHEDULING_CAPACITY = prevCap;
  });

  describe('gate mode reader & packingPolicyForTech (home 6)', () => {
    it('reads off / shadow / true strictly at call time', () => {
      delete process.env.GATE_SHARED_ARRIVAL_WINDOWS;
      expect(sharedArrivalWindowsMode()).toBe('off');
      expect(sharedArrivalWindowsLive()).toBe(false);

      process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'SHADOW ';
      expect(sharedArrivalWindowsMode()).toBe('shadow');
      expect(sharedArrivalWindowsLive()).toBe(false);

      process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'true';
      expect(sharedArrivalWindowsMode()).toBe('true');
      expect(sharedArrivalWindowsLive()).toBe(true);

      process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'yes';
      expect(sharedArrivalWindowsMode()).toBe('off');
    });

    it('enforces back-at-office by 6:00 PM for hired technicians and stays flexible for admin', () => {
      const hired = packingPolicyForTech({ role: 'technician', shift: null });
      expect(hired).toEqual({
        maxPerHour: MAX_STOPS_PER_SHARED_HOUR,
        closeMin: PACK_CLOSE_MIN,
        returnByMin: HOME_BY_SIX_MIN,
        homeBySixEnforced: true,
      });

      const unknownRole = packingPolicyForTech({ role: null, shift: null });
      expect(unknownRole.returnByMin).toBe(HOME_BY_SIX_MIN);
      expect(unknownRole.homeBySixEnforced).toBe(true);

      const admin = packingPolicyForTech({ role: 'admin', shift: null });
      expect(admin).toEqual({
        maxPerHour: MAX_STOPS_PER_SHARED_HOUR,
        closeMin: PACK_CLOSE_MIN,
        returnByMin: null,
        homeBySixEnforced: false,
      });

      const shifted = packingPolicyForTech({ role: 'admin', shift: { startMin: 8 * 60, endMin: 17 * 60 } });
      expect(shifted.closeMin).toBe(17 * 60);
      expect(shifted.returnByMin).toBe(17 * 60);
      expect(shifted.homeBySixEnforced).toBe(true);
    });
  });

  describe('canShareHour & routeFitsSharedHour invariants', () => {
    it('allows only standard <=60-min ungrouped stops to share an hour', () => {
      expect(canShareHour(makeStop('a', '09:00', { est: 35 }))).toBe(true);
      expect(canShareHour(makeStop('b', '09:00', { est: 60 }))).toBe(true);
      expect(canShareHour(makeStop('long-work', '09:00', { est: 75 }))).toBe(false);
      expect(canShareHour(makeStop('long-span', '09:00', { end: '11:00', est: 45 }))).toBe(false);
      expect(canShareHour(makeStop('grouped', '09:00', { visitId: 'v-1' }))).toBe(false);
      expect(canShareHour({ ...makeStop('hold', '09:00'), customer_id: null, reservation_expires_at: new Date(Date.now() + 60000) })).toBe(false);
      expect(canShareHour({ ...makeStop('iv', '09:00'), _interview: true })).toBe(false);
    });

    it('certifies 2 nearby stops sharing 09:00 and rejects 3 stops, >60m, missing coords, or late arrival', () => {
      const a = makeStop('a', '09:00', { lat: 27.4989, lng: -82.5748, est: 35, routeOrder: 1 });
      const b = makeStop('b', '09:00', { lat: 27.5010, lng: -82.5720, est: 35, routeOrder: 2 });
      const ok = routeFitsSharedHour({ stops: [a, b], origin: HQ, departureMin: 8 * 60 });
      expect(ok.fits).toBe(true);
      expect(ok.sharedHours).toEqual([9]);

      const c = makeStop('c', '09:00', { lat: 27.5020, lng: -82.5710, est: 30, routeOrder: 3 });
      expect(routeFitsSharedHour({ stops: [a, b, c], origin: HQ, departureMin: 8 * 60 })).toMatchObject({
        fits: false,
        reason: 'shared_hour_cap_exceeded',
      });

      const longJob = makeStop('long', '09:00', { lat: 27.5010, lng: -82.5720, end: '11:00', est: 90, routeOrder: 2 });
      expect(routeFitsSharedHour({ stops: [a, longJob], origin: HQ, departureMin: 8 * 60 })).toMatchObject({
        fits: false,
        reason: 'exclusive_stop_overlap',
      });

      const noPin = makeStop('nopin', '09:00', { lat: null, lng: null, est: 35, routeOrder: 2 });
      expect(routeFitsSharedHour({ stops: [a, noPin], origin: HQ, departureMin: 8 * 60 })).toMatchObject({
        fits: false,
        reason: 'missing_coordinates',
      });

      // Second stop ~34 miles away fails the 4.0-mile straight-line pair cap immediately
      const farStart = makeStop('s1', '09:00', { lat: 27.4989, lng: -82.5748, est: 60, routeOrder: 1 });
      const farAway = makeStop('s2', '09:00', { lat: 27.0500, lng: -82.3500, est: 35, routeOrder: 2 });
      expect(routeFitsSharedHour({ stops: [farStart, farAway], origin: HQ, departureMin: 8 * 60 })).toMatchObject({
        fits: false,
        reason: 'shared_pair_too_far',
      });

      // Nearby pair (<= 4.0 mi) still fails with arrival_margin_exceeded when an earlier far long job delays arrival past end - 15m
      const longEarly = makeStop('s0', '08:00', { end: '11:00', lat: 27.0500, lng: -82.3500, est: 180, serviceType: 'Wood Treatment Service', routeOrder: 1 });
      const lateNearA = makeStop('s1n', '11:00', { lat: 27.5000, lng: -82.5740, est: 60, routeOrder: 2 });
      const lateNearB = makeStop('s2n', '11:00', { lat: 27.5020, lng: -82.5720, est: 35, routeOrder: 3 });
      expect(routeFitsSharedHour({ stops: [longEarly, lateNearA, lateNearB], origin: HQ, departureMin: 8 * 60 })).toMatchObject({
        fits: false,
        reason: 'arrival_margin_exceeded',
      });
    });

    it('enforces returnByMin (home 6) for hired techs while keeping admin flexible', () => {
      // Far south stop starting at 17:00 with 40m work + ~30m drive back to HQ => returns ~18:10
      const lateSouth = makeStop('late', '17:00', { lat: 27.2500, lng: -82.5000, est: 40, routeOrder: 1 });
      expect(routeFitsSharedHour({ stops: [lateSouth], origin: HQ, departureMin: 8 * 60, returnByMin: HOME_BY_SIX_MIN })).toMatchObject({
        fits: false,
        reason: 'past_return_cutoff',
      });
      expect(routeFitsSharedHour({ stops: [lateSouth], origin: HQ, departureMin: 8 * 60, returnByMin: null }).fits).toBe(true);
    });
  });

  describe('day-replan planner: 10-stop packing, coherence, exclusive jobs, and home 6', () => {
    it('keeps maxPerHour=1 strictly non-overlapping and packs 10 nearby stops into shared morning hours when maxPerHour=2', () => {
      // Production runs with GATE_SCHEDULING_CAPACITY=plan (35 min planned work for recurring pest).
      process.env.GATE_SCHEDULING_CAPACITY = 'plan';
      // 10 nearby Bradenton stops spread across 08:00..17:00 (35 min planned work each)
      const stops = Array.from({ length: 10 }, (_, i) => makeStop(`s${i + 1}`, `${String(8 + i).padStart(2, '0')}:00`, {
        lat: 27.4989 + (i * 0.002),
        lng: -82.5748 + (i * 0.002),
        est: 35,
        routeOrder: i + 1,
      }));

      // Legacy maxPerHour=1 with closeMin=17:00 cannot even place 10 stops into 9 clock hours (08..16)
      const legacy = planDay({ stops, origin: HQ, departureMin: 8 * 60, legMin, options: { maxPerHour: 1, closeMin: 17 * 60, packAllowanceMin: 0 } });
      expect(legacy.best).toBeNull();

      // Shared arrival windows (maxPerHour=2, closeMin=18:00, returnByMin=18:00) packs all 10 stops cleanly!
      const shared = planDay({
        stops,
        origin: HQ,
        departureMin: 8 * 60,
        legMin,
        options: { maxPerHour: 2, closeMin: PACK_CLOSE_MIN, returnByMin: HOME_BY_SIX_MIN, packAllowanceMin: 0 },
      });
      expect(shared.best).not.toBeNull();
      // Packed finish should be hours earlier than the 17:35 un-packed finish, freeing afternoon hours!
      expect(shared.best.endMin).toBeLessThan(16 * 60);

      // Verify per-hour cap <= 2 and coherent non-decreasing slot order (staleOrderReasons === [])
      const counts = new Map();
      const orderedRows = shared.best.order.map((id, idx) => {
        const stop = stops.find((s) => s.id === id);
        const slot = shared.best.slots[id];
        const hour = slot / 60;
        counts.set(hour, (counts.get(hour) || 0) + 1);
        return {
          ...stop,
          route_order: idx + 1,
          window_start: `${String(hour).padStart(2, '0')}:00:00`,
          window_end: `${String(hour + 1).padStart(2, '0')}:00:00`,
        };
      });
      expect(Math.max(...counts.values())).toBe(2);
      expect(staleOrderReasons(orderedRows, orderedRows, { futureDay: true })).toEqual([]);

      // Verify app-sim agrees and keeps return <= 18:00
      const check = appSimCheck({
        groups: stops.map((s) => [s]),
        baselineOrder: shared.current.order,
        best: shared.best,
        origin: HQ,
        departureMin: 8 * 60,
        marginMin: 15,
        returnByMin: HOME_BY_SIX_MIN,
      });
      expect(check.planned.kept).toBe(true);
    });

    it('keeps >60-min stops and blockedHours strictly exclusive even with maxPerHour=2', () => {
      const longFixed = makeStop('long', '09:00', { lat: 27.499, lng: -82.574, end: '11:00', est: 90, movable: false });
      const movable = makeStop('m1', '12:00', { lat: 27.500, lng: -82.573, est: 30, movable: true });
      const plan = planDay({
        stops: [longFixed, movable],
        origin: HQ,
        departureMin: 8 * 60,
        legMin,
        options: { maxPerHour: 2, blockedHours: [8], closeMin: PACK_CLOSE_MIN, packAllowanceMin: 0 },
      });
      expect(plan.best).not.toBeNull();
      // Cannot share blockedHour 8 or longFixed's 9/10 hours; must land at 11:00
      expect(plan.best.slots.m1).toBe(11 * 60);
    });
  });

  describe('day-replan shadow mode (watch-only, zero live mutations)', () => {
    it('logs compact non-PII shared_windows metrics in close_gaps while keeping live plan unchanged', async () => {
      process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'shadow';
      const rows = [
        makeStop('s1', '08:00', { lat: 27.4989, lng: -82.5748, est: 30, routeOrder: 1 }),
        makeStop('s2', '10:00', { lat: 27.4995, lng: -82.5742, est: 30, routeOrder: 2 }),
        makeStop('s3', '12:00', { lat: 27.5005, lng: -82.5732, est: 30, routeOrder: 3 }),
        makeStop('s4', '14:00', { lat: 27.5015, lng: -82.5722, est: 30, routeOrder: 4 }),
      ];
      const dayContext = {
        dateStr: '2026-12-05',
        now: new Date('2026-11-29T09:40:00Z'),
        allRows: rows,
        visitCounts: new Map(),
        customerCounts: new Map(),
        sent24: new Set(),
        reminder24hOff: new Set(),
        toldLock: false,
      };
      const runEnv = {
        runId: 'run-1',
        mode: 'shadow',
        techHomes: new Map(),
        departureMin: 8 * 60,
        techBlind: false,
        openMin: 8 * 60,
        closeMin: 17 * 60,
        sharedWindowsMode: 'shadow',
        techRoles: new Map([['tech-1', 'technician']]),
        shiftOf: () => null,
      };
      const entries = rows.map((row) => ({ row, why: null, pref: null }));
      const plan = {
        entries,
        blocks: [],
        origin: HQ,
        dayContext,
        rowGroups: rows.map((r) => [r]),
        stops: rows,
        result: {
          current: { order: rows.map((r) => r.id), driveMin: 20, endMin: 14 * 60 + 30 },
          best: { order: rows.map((r) => r.id), slots: { s1: 480, s2: 540, s3: 600, s4: 660 }, driveMin: 20, endMin: 11 * 60 + 30 },
          changes: [],
        },
        check: {
          current: { driveMin: 20, endMin: 14 * 60 + 30 },
          planned: { driveMin: 20, endMin: 11 * 60 + 30, kept: true },
        },
        verdict: { accepted: false, reason: 'saving_below_floor', savedMin: 0 },
      };

      const shadow = replan.computeSharedWindowShadow(runEnv, plan, { techId: 'tech-1', livePacked: null });
      expect(shadow).toBeTruthy();
      expect(shadow.mode).toBe('shadow');
      expect(shadow.homeBySixEnforced).toBe(true);
      expect(shadow.sharedHourCount).toBeGreaterThanOrEqual(1);
      expect(shadow.returnAtMin).toBeLessThanOrEqual(HOME_BY_SIX_MIN);
      expect(Number.isFinite(shadow.slotsBeforeClose)).toBe(true);
      expect(Number.isFinite(shadow.extraSlotsBeforeClose)).toBe(true);
      expect(Number.isFinite(shadow.tailExtraSlots)).toBe(true);
      expect(shadow.slotsBeforeClose + shadow.tailExtraSlots).toBe(shadow.slots);
      expect(shadow.sellableMinBeforeClose + shadow.tailExtraSellableMin).toBe(shadow.sellableMin);
      // Verify zero PII keys
      expect(JSON.stringify(shadow)).not.toMatch(/cust-|address|phone/i);
    });

    it('separates 5-6 PM tail extension from before-5-PM online-bookable slot gains on unchanged days', () => {
      process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'shadow';
      const rows = [
        makeStop('u1', '08:00', { lat: 27.4989, lng: -82.5748, est: 30, routeOrder: 1 }),
        makeStop('u2', '13:00', { lat: 27.5005, lng: -82.5732, est: 30, routeOrder: 2 }),
      ];
      const dayContext = {
        dateStr: '2026-12-06',
        now: new Date('2026-11-30T09:40:00Z'),
        allRows: rows,
        visitCounts: new Map(),
        customerCounts: new Map(),
        sent24: new Set(),
        reminder24hOff: new Set(),
        toldLock: false,
      };
      const runEnv = {
        runId: 'run-2',
        mode: 'shadow',
        techHomes: new Map(),
        departureMin: 8 * 60,
        techBlind: false,
        openMin: 8 * 60,
        closeMin: 17 * 60,
        sharedWindowsMode: 'shadow',
        techRoles: new Map([['admin-1', 'admin']]),
        shiftOf: () => null,
      };
      const entries = rows.map((row) => ({ row, why: 'customer_asked_time', pref: null }));
      const plan = {
        entries,
        blocks: [],
        origin: HQ,
        dayContext,
        rowGroups: rows.map((r) => [r]),
        stops: rows,
        result: {
          current: { order: rows.map((r) => r.id), driveMin: 10, endMin: 14 * 60 },
          best: { order: rows.map((r) => r.id), slots: { u1: 480, u2: 780 }, driveMin: 10, endMin: 14 * 60 },
          changes: [],
        },
        check: {
          current: { driveMin: 10, endMin: 14 * 60 },
          planned: { driveMin: 10, endMin: 14 * 60, kept: true },
        },
        verdict: { accepted: false, reason: 'saving_below_floor', savedMin: 0 },
      };

      const shadow = replan.computeSharedWindowShadow(runEnv, plan, { techId: 'admin-1', livePacked: null });
      expect(shadow.accepted).toBe(false);
      expect(shadow.sharedHourCount).toBe(0);
      expect(shadow.extraSlotsBeforeClose).toBe(0);
      expect(shadow.extraSellableMinBeforeClose).toBe(0);
      expect(shadow.tailExtraSellableMin).toBe(60);
      expect(shadow.tailExtraSlots).toBe(1);
    });
  });

  describe('4:10 AM vs 4:40 AM parity: day-replan apply + current-conflict + day-quality', () => {
    it('suppresses false double-booking alerts and assertNoClash rejections ONLY for route-verified shared hours', async () => {
      const a = makeStop('a', '09:00', { lat: 27.4989, lng: -82.5748, est: 35, routeOrder: 1 });
      const b = makeStop('b', '09:00', { lat: 27.5010, lng: -82.5720, est: 35, routeOrder: 2 });

      // Gate OFF: day-quality reports doubleBookedVisits = 1 pair
      delete process.env.GATE_SHARED_ARRIVAL_WINDOWS;
      const qualityOff = measureDayQuality(RouteOptimizer, [a, b], { home: HQ, modeledDepartureMinutes: 8 * 60 });
      expect(qualityOff.doubleBookedVisits).toHaveLength(1);

      // Gate ON: verified shared hour suppresses doubleBookedVisits cleanly
      process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'true';
      const qualityOn = measureDayQuality(RouteOptimizer, [a, b], { home: HQ, modeledDepartureMinutes: 8 * 60 });
      expect(qualityOn.doubleBookedVisits).toEqual([]);

      // Gate ON with 3 stops in 09:00: STILL flags doubleBookedVisits!
      const c = makeStop('c', '09:00', { lat: 27.5020, lng: -82.5710, est: 30, routeOrder: 3 });
      const qualityThree = measureDayQuality(RouteOptimizer, [a, b, c], { home: HQ, modeledDepartureMinutes: 8 * 60 });
      expect(qualityThree.doubleBookedVisits.length).toBeGreaterThan(0);

      // Gate ON with infeasible far-apart pair: STILL flags doubleBookedVisits!
      const farA = makeStop('fa', '09:00', { lat: 27.4989, lng: -82.5748, est: 60, routeOrder: 1 });
      const farB = makeStop('fb', '09:00', { lat: 27.0500, lng: -82.3500, est: 35, routeOrder: 2 });
      const qualityFar = measureDayQuality(RouteOptimizer, [farA, farB], { home: HQ, modeledDepartureMinutes: 8 * 60 });
      expect(qualityFar.doubleBookedVisits).toHaveLength(1);

      // assertNoClash with gate ON: allows verified same-tech shared hour in route.order
      const deps = {
        occupancyExcludeStatuses: ['cancelled', 'completed'],
        findConflicts: jest.fn().mockResolvedValue([{ id: 'a', technician_id: 'tech-1', customer_id: 'cust-a' }]),
        loadDayRows: jest.fn().mockResolvedValue([a, b]),
      };
      await expect(replanApply.assertNoClash({}, deps, {
        dateStr: '2026-12-05',
        techId: 'tech-1',
        written: [{ id: 'b', start: '09:00', end: '10:00' }],
        route: { order: ['a', 'b'] },
        fresh: { origin: HQ, blocks: [], returnByMin: HOME_BY_SIX_MIN },
        env: { departureMin: 8 * 60 },
      })).resolves.toBeUndefined();

      // assertNoClash STILL rejects an unassigned clash even when gate is ON
      deps.findConflicts.mockResolvedValue([{ id: 'u1', technician_id: null, customer_id: 'cust-u1' }]);
      await expect(replanApply.assertNoClash({}, deps, {
        dateStr: '2026-12-05',
        techId: 'tech-1',
        written: [{ id: 'b', start: '09:00', end: '10:00' }],
        route: { order: ['a', 'b'] },
        fresh: { origin: HQ, blocks: [], returnByMin: HOME_BY_SIX_MIN },
        env: { departureMin: 8 * 60 },
      })).rejects.toMatchObject({ code: 'SLOT_TAKEN' });
    });

    it('keeps auto-dispatch current-conflict quiet for verified shared hours and flags invalid overlaps', async () => {
      jest.resetModules();
      process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'true';
      const a = makeStop('a', '09:00', { lat: 27.4989, lng: -82.5748, est: 35, routeOrder: 1 });

      jest.doMock('../services/rebooker', () => ({
        probeMoveConflicts: jest.fn().mockResolvedValue({
          rows: [
            { id: 'a', technician_id: 'tech-1', customer_id: 'cust-a', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 35 },
            { id: 'b', technician_id: 'tech-1', customer_id: 'cust-b', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 35 },
          ],
        }),
        occupancyProbeEnd: () => '10:00',
      }));
      const mockShared = require('../services/scheduling/shared-arrival-windows');
      const spy = jest.spyOn(mockShared, 'verifyTechDaySharedHour').mockResolvedValue({ ok: true, reason: null });
      const { _internals: conflictInternals } = require('../services/auto-dispatch/current-conflict');
      const ids = await conflictInternals.overlappingStopIds(a, { db: {} }, new Set(['a']), '2026-12-05');
      expect(ids).toEqual([]);
      expect(spy).toHaveBeenCalledTimes(1);

      // If per-hour Bad Pair verification fails (e.g. 3rd stop or >4.0 mi), overlap IS still returned!
      spy.mockResolvedValueOnce({ ok: false, reason: 'shared_hour_cap_exceeded' });
      const badIds = await conflictInternals.overlappingStopIds(a, { db: {} }, new Set(['a']), '2026-12-05');
      expect(badIds).toEqual(['b']);

      // Gate OFF: skips verification and flags overlap immediately
      delete process.env.GATE_SHARED_ARRIVAL_WINDOWS;
      const offIds = await conflictInternals.overlappingStopIds(a, { db: {} }, new Set(['a']), '2026-12-05');
      expect(offIds).toEqual(['b']);
      spy.mockRestore();
      jest.dontMock('../services/rebooker');
    });
  });

  describe('candidate-slots slotTaken, close-gaps hourFree, and booking-make-room safety', () => {
    it('allows verified same-tech shared hour in candidate-slots slotTaken when gate is ON and blocks hard clashes', () => {
      const a = makeStop('a', '09:00', { lat: 27.4989, lng: -82.5748, est: 35, routeOrder: 1 });
      const b = makeStop('b', '11:00', { lat: 27.5010, lng: -82.5720, est: 35, routeOrder: 2 });
      const placement = { windows: [{ start: '09:00', end: '10:00' }] };
      const occupied = [{
        id: 'a', technician_id: 'tech-1', customer_id: 'cust-a', startMin: 540, endMin: 600,
        visit_id: null, reservation_expires_at: null, _interview: false,
      }];
      const sharedCtx = {
        service: b,
        geo: { lat: b.lat, lng: b.lng },
        cand: { technician_id: 'tech-1', date: '2026-12-05', start_time: '09:00', end_time: '10:00' },
        dayStopList: [a],
        home: HQ,
        departureMin: 8 * 60,
        role: 'technician',
        shift: null,
      };

      delete process.env.GATE_SHARED_ARRIVAL_WINDOWS;
      expect(candidateSlots.slotTaken(placement, occupied, sharedCtx)).toBe(true);

      process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'true';
      expect(candidateSlots.slotTaken(placement, occupied, sharedCtx)).toBe(false);

      // Booked interview in 09:00 is STILL taken
      expect(candidateSlots.slotTaken(placement, [{ ...occupied[0], _interview: true }], sharedCtx)).toBe(true);
    });

    it('respects maxPerHour=2 in close-gaps hourFree while keeping >60m stops and blockedHours exclusive', () => {
      const a = makeStop('a', '09:00', { est: 35 });
      const b = makeStop('b', '11:00', { est: 35 });
      const c = makeStop('c', '09:00', { est: 35 });
      const longJob = makeStop('long', '13:00', { end: '15:00', est: 90 });
      const rowHours = (r) => {
        const s = Number(r.window_start.slice(0, 2));
        const e = Number(r.window_end.slice(0, 2));
        return Array.from({ length: Math.max(1, e - s) }, (_, i) => s + i);
      };
      // Hour 9 has 1 shareable stop -> free under maxPerHour=2, taken under maxPerHour=1
      expect(closeGaps.hourFree({ group: [b], groups: [[a], [b]], rowHours, maxPerHour: 1 }, 9)).toBe(false);
      expect(closeGaps.hourFree({ group: [b], groups: [[a], [b]], rowHours, maxPerHour: 2 }, 9)).toBe(true);
      // Hour 9 has 2 stops -> full under maxPerHour=2
      expect(closeGaps.hourFree({ group: [b], groups: [[a], [c], [b]], rowHours, maxPerHour: 2 }, 9)).toBe(false);
      // Hour 13 has a 90m stop -> exclusive, cannot share
      expect(closeGaps.hourFree({ group: [b], groups: [[longJob], [b]], rowHours, maxPerHour: 2 }, 13)).toBe(false);
      // Blocked hour 10 -> exclusive
      expect(closeGaps.hourFree({ group: [b], groups: [[a], [b]], rowHours, blockedHours: [10], maxPerHour: 2 }, 10)).toBe(false);
    });

    it('keeps booking-make-room safe on a day holding an existing shared arrival window', () => {
      const s1 = makeStop('s1', '09:00', { est: 35 });
      const s2 = makeStop('s2', '09:00', { est: 35 });
      const s3 = makeStop('s3', '10:00', { est: 35 });
      // Shifting 10:00 -> 11:00 works cleanly past an earlier 09:00 shared pair
      const chainLater = makeRoom.buildChain([s1, s2, s3], { startMin: 10 * 60, durationMin: 60, closeMin: 17 * 60 });
      expect(chainLater.moves).toHaveLength(1);
      expect(chainLater.moves[0].row.id).toBe('s3');
      expect(chainLater.moves[0].toMin).toBe(11 * 60);

      // Attempting to push a shared 09:00 pair refuses cleanly instead of creating overlapping moved stops
      const chainShared = makeRoom.buildChain([s1, s2, s3], { startMin: 9 * 60, durationMin: 60, closeMin: 17 * 60 });
      expect(chainShared.reason).toBe('moved_stops_overlap');
    });

    it('filterVerifiedDoubleBookedPairs uses per-hour Bad Pair rules (keeps >4.0 mi or missing coords, clears nearby pairs)', () => {
      const a = makeStop('a', '09:00', { lat: 27.4989, lng: -82.5748 });
      const near = makeStop('b', '09:00', { lat: 27.5100, lng: -82.5650 });
      const far = makeStop('c', '09:00', { lat: 27.3300, lng: -82.5300 });
      const noPin = makeStop('d', '09:00', { lat: null, lng: null });
      const nearPairs = [{ ids: ['a', 'b'], minutes: 60 }];
      expect(filterVerifiedDoubleBookedPairs({ pairs: nearPairs, stops: [a, near] })).toEqual([]);
      const farPairs = [{ ids: ['a', 'c'], minutes: 60 }];
      expect(filterVerifiedDoubleBookedPairs({ pairs: farPairs, stops: [a, far] })).toEqual(farPairs);
      const noPinPairs = [{ ids: ['a', 'd'], minutes: 60 }];
      expect(filterVerifiedDoubleBookedPairs({ pairs: noPinPairs, stops: [a, noPin] })).toEqual(noPinPairs);
    });

    it('plan-taken-hour keeps route-verified shared hours when gate is ON and hands off when gate is OFF or infeasible', async () => {
      jest.resetModules();
      const mockClashRows = jest.fn().mockResolvedValue([
        { id: 'a', technician_id: 'tech-1', customer_id: 'cust-a', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 35 },
      ]);
      jest.doMock('../services/scheduling/window-rules', () => ({
        ...jest.requireActual('../services/scheduling/window-rules'),
        seriesCandidateDateClashRows: mockClashRows,
      }));
      jest.doMock('../services/auto-dispatch/current-conflict', () => ({
        isOtherStop: () => true,
        samePlaceIdsAt: jest.fn().mockResolvedValue(new Set()),
      }));
      const sharedMod = require('../services/scheduling/shared-arrival-windows');
      const verifySpy = jest.spyOn(sharedMod, 'verifyTechDaySharedHours').mockResolvedValue({ fits: true, sharedHours: [9] });
      const { takenHourHandoff } = require('../services/scheduling/plan-taken-hour');
      const candidate = {
        customer_id: 'cust-b',
        technician_id: 'tech-1',
        scheduled_date: '2026-12-20',
        window_start: '09:00:00',
        window_end: '10:00:00',
        estimated_duration_minutes: 35,
        lat: 27.5010,
        lng: -82.5720,
      };
      const now = new Date('2026-11-29T12:00:00Z');

      delete process.env.GATE_SHARED_ARRIVAL_WINDOWS;
      expect(await takenHourHandoff({}, candidate, { now })).toBe(true);

      process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'true';
      expect(await takenHourHandoff({}, candidate, { now })).toBe(false);
      // Probe-only plan writers do not persist route_order: must certify retained order without permutations.
      expect(verifySpy).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ allowEqualHourPermutations: false }),
      );

      verifySpy.mockResolvedValueOnce({ fits: false, reason: 'shared_hour_cap_exceeded' });
      expect(await takenHourHandoff({}, candidate, { now })).toBe(true);

      verifySpy.mockRestore();
      jest.dontMock('../services/scheduling/window-rules');
      jest.dontMock('../services/auto-dispatch/current-conflict');
    });

    it('inserts unnumbered candidates at their proposed hour when candidateId is set, while keeping exact currentOrder otherwise', () => {
      const s09 = makeStop('s09', '09:00', { lat: 27.4989, lng: -82.5748, est: 35, routeOrder: 1 });
      const s11 = makeStop('s11', '11:00', { lat: 27.5030, lng: -82.5700, est: 35, routeOrder: 2 });
      const cand09 = makeStop('cand09', '09:00', { lat: 27.5005, lng: -82.5730, est: 35, routeOrder: null });

      // Without candidateId (retained-order check): unnumbered cand09 sorts after numbered s11 -> misses 09:00-11:00 window!
      expect(routeFitsSharedHour({ stops: [s09, s11, cand09], origin: HQ, departureMin: 8 * 60 })).toMatchObject({
        fits: false,
        reason: 'arrival_margin_exceeded',
      });

      // With candidateId (for writers that persist route_order): inserts cand09 at 09:00 -> fits cleanly!
      const inserted = routeFitsSharedHour({
        stops: [s09, s11, cand09],
        origin: HQ,
        departureMin: 8 * 60,
        allowEqualHourPermutations: true,
        candidateId: 'cand09',
      });
      expect(inserted.fits).toBe(true);
      expect(inserted.order.indexOf('cand09')).toBeLessThan(inserted.order.indexOf('s11'));
    });

    it('preserves v2 combined allocation identity in day-replan plannerStop so short allocations stay exclusive', () => {
      const v2Row = {
        ...makeStop('alloc-1', '09:00', { est: 30 }),
        reservation_policy_version: 2,
        reservation_service_mix: { version: 2, allocatedServiceIds: ['alloc-1', 'alloc-2'] },
      };
      expect(canShareHour(v2Row)).toBe(false);
      const stop = replan.plannerStop([{ row: v2Row, why: null, pref: null }]);
      expect(stop.shareable).toBe(false);
    });

    it('loads live technician shift inside verifyTechDaySharedHours to enforce earlier shift return cutoffs', async () => {
      jest.resetModules();
      process.env.GATE_TECH_SHIFT_HOURS = 'true';
      const lateStop = makeStop('late-1', '15:00', { lat: 27.2500, lng: -82.5000, est: 45, routeOrder: 1 });
      jest.doMock('../services/scheduling/day-stops', () => ({
        dayStopsQuery: () => ({ where: () => Promise.resolve([lateStop]) }),
        guardedCoordSelects: () => [],
      }));
      jest.doMock('../services/scheduling/tech-start-point', () => ({
        loadTechStartPoints: jest.fn().mockResolvedValue(new Map()),
        homeFromMap: () => HQ,
      }));
      jest.doMock('../services/scheduling/departure-time', () => ({
        dayDepartureMinutes: jest.fn().mockResolvedValue(8 * 60),
      }));
      const loadTechShifts = jest.fn().mockResolvedValue(() => ({ startMin: 8 * 60, endMin: 16 * 60 }));
      jest.doMock('../services/technician-eligibility', () => ({ loadTechShifts }));

      const fakeConn = (table) => ({
        where: () => ({
          whereNot: () => ({ where: () => ({ select: () => Promise.resolve([]) }) }),
          first: () => Promise.resolve(table === 'technicians' ? { role: 'admin' } : null),
        }),
      });
      const { verifyTechDaySharedHours } = require('../services/scheduling/shared-arrival-windows');
      const verdict = await verifyTechDaySharedHours(fakeConn, {
        dateStr: '2026-12-05',
        techId: 'tech-1',
        enforceReturnBySix: true,
      });
      expect(loadTechShifts).toHaveBeenCalledTimes(1);
      // Even though role='admin', the 16:00 shift end forces returnAtMin <= 16:00; 15:00 + 45m + ~30m drive > 16:00!
      expect(verdict).toMatchObject({ fits: false, reason: 'past_return_cutoff' });

      delete process.env.GATE_TECH_SHIFT_HOURS;
      jest.dontMock('../services/scheduling/day-stops');
      jest.dontMock('../services/scheduling/tech-start-point');
      jest.dontMock('../services/scheduling/departure-time');
      jest.dontMock('../services/technician-eligibility');
    });

    it('marks every booked hour of a multi-start grouped visit as exclusive in routeFitsSharedHour', () => {
      const g1 = makeStop('g1', '13:00', { lat: 27.4989, lng: -82.5748, est: 45, visitId: 'visit-group-1', routeOrder: 1 });
      const g2 = makeStop('g2', '14:00', { lat: 27.4989, lng: -82.5748, est: 45, visitId: 'visit-group-1', routeOrder: 2 });
      const overlapHour14 = makeStop('s14', '14:00', { lat: 27.5005, lng: -82.5730, est: 30, routeOrder: 3 });

      expect(routeFitsSharedHour({ stops: [g1, g2, overlapHour14], origin: HQ, departureMin: 8 * 60 })).toMatchObject({
        fits: false,
        reason: 'exclusive_stop_overlap',
        hour: 14,
      });
    });

    it('suppresses a verified morning shared pair in day-quality even when an unrelated grouped afternoon visit exists', () => {
      process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'true';
      const a = makeStop('a', '09:00', { lat: 27.4989, lng: -82.5748, est: 35, routeOrder: 1 });
      const b = makeStop('b', '09:00', { lat: 27.5010, lng: -82.5720, est: 35, routeOrder: 2 });
      const g1 = makeStop('g1', '14:00', { lat: 27.5020, lng: -82.5710, est: 35, visitId: 'v-afternoon', routeOrder: 3 });
      const g2 = makeStop('g2', '14:00', { lat: 27.5020, lng: -82.5710, est: 35, visitId: 'v-afternoon', routeOrder: 4 });

      const quality = measureDayQuality(RouteOptimizer, [a, b, g1, g2], { home: HQ, modeledDepartureMinutes: 8 * 60 });
      expect(quality.uncertaintyReasons).toContain('grouped_work_requires_review');
      expect(quality.doubleBookedVisits).toEqual([]);
    });

    it('enforces the return cutoff for non-overlapping 17:00-18:00 candidate placements for hired techs while keeping admin flexible', () => {
      process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'true';
      const farSouth = makeStop('late-south', '17:00', { lat: 27.2500, lng: -82.5000, est: 40 });
      const placement = { windows: [{ start: '17:00', end: '18:00' }] };
      const baseCtx = {
        service: farSouth,
        geo: { lat: farSouth.lat, lng: farSouth.lng },
        cand: { technician_id: 'tech-1', date: '2026-12-05', start_time: '17:00', end_time: '18:00' },
        dayStopList: [],
        home: HQ,
        departureMin: 8 * 60,
        shift: null,
      };
      // Non-overlapping 17:00-18:00 far south returns ~18:10 -> taken (blocked) for hired tech, allowed for admin!
      expect(candidateSlots.slotTaken(placement, [], { ...baseCtx, role: 'technician' })).toBe(true);
      expect(candidateSlots.slotTaken(placement, [], { ...baseCtx, role: 'admin' })).toBe(false);
    });

    it('uses bookedVisitOrLiveHold in loadTechDayForSharedCheck so booked visits with expired hold timestamps stay exclusive', async () => {
      jest.resetModules();
      const { bookedVisitOrLiveHold } = require('../services/scheduling/reservation-occupancy');
      const whereCalls = [];
      const bookedLongJobWithExpiredHold = {
        ...makeStop('long-booked', '09:00', { lat: 27.4989, lng: -82.5748, est: 90, windowEnd: '10:30', routeOrder: 1 }),
        customer_id: 'cust-booked-1',
        reservation_expires_at: '2026-01-01T00:00:00Z',
      };
      jest.doMock('../services/scheduling/day-stops', () => ({
        dayStopsQuery: () => ({
          where: (fn) => {
            whereCalls.push(fn);
            return Promise.resolve([bookedLongJobWithExpiredHold]);
          },
        }),
        guardedCoordSelects: () => [],
      }));
      jest.doMock('../services/scheduling/tech-start-point', () => ({
        loadTechStartPoints: jest.fn().mockResolvedValue(new Map()),
        homeFromMap: () => HQ,
      }));
      jest.doMock('../services/scheduling/departure-time', () => ({
        dayDepartureMinutes: jest.fn().mockResolvedValue(8 * 60),
      }));
      const fakeConn = (table) => ({
        where: () => ({
          whereNot: () => ({ where: () => ({ select: () => Promise.resolve([]) }) }),
          first: () => Promise.resolve(table === 'technicians' ? { role: 'technician', ramp_extra_minutes: 0 } : null),
        }),
      });
      const { verifyTechDaySharedHours } = require('../services/scheduling/shared-arrival-windows');
      const incoming = makeStop('cand-short', '09:00', { lat: 27.5005, lng: -82.5730, est: 30, windowEnd: '10:00' });
      const verdict = await verifyTechDaySharedHours(fakeConn, {
        dateStr: '2026-12-05',
        techId: 'tech-1',
        candidateStop: incoming,
        candidateId: incoming.id,
        allowEqualHourPermutations: true,
      });
      expect(whereCalls).toContain(bookedVisitOrLiveHold);
      expect(verdict).toMatchObject({ fits: false, reason: 'exclusive_stop_overlap' });
      jest.dontMock('../services/scheduling/day-stops');
      jest.dontMock('../services/scheduling/tech-start-point');
      jest.dontMock('../services/scheduling/departure-time');
    });
  });

  describe('same-house co-visit inside a 2-stop shared hour (Arm 2 SLOT_TAKEN regression)', () => {
    function makePremiseStop(id, start, opts = {}) {
      const {
        customerAddress = '100 Sample Way',
        customerCity = 'Bradenton',
        customerState = 'FL',
        customerZip = '34205',
        serviceAddress = null,
        serviceCity = null,
        serviceZip = null,
        createdAt = new Date('2026-11-20T12:00:00Z'),
        ...rest
      } = opts;
      return {
        ...makeStop(id, start, rest),
        created_at: createdAt,
        service_address_line1: serviceAddress,
        service_address_line2: null,
        service_address_city: serviceCity,
        service_address_zip: serviceZip,
        customer_address_line1: customerAddress,
        customer_address_line2: null,
        customer_city: customerCity,
        customer_state: customerState,
        customer_zip: customerZip,
      };
    }

    it('keeps a same-house co-visit adjacent to its partner inside a 2-stop shared hour and fails closed on 3rd stops or heavy pairs', () => {
      const a1 = makePremiseStop('a1', '15:00', {
        customerId: 'cust-a', lat: 27.4989, lng: -82.5748, est: 20, routeOrder: 1,
      });
      const b1 = makePremiseStop('b1', '15:00', {
        customerId: 'cust-b', lat: 27.5010, lng: -82.5720, est: 25, routeOrder: 2, customerAddress: '200 Oak St',
      });
      const a2 = makePremiseStop('a2', '15:00', {
        customerId: 'cust-a', lat: 27.4989, lng: -82.5748, est: 25, routeOrder: null,
      });

      const ok = routeFitsSharedHour({
        stops: [a1, b1, a2],
        origin: HQ,
        departureMin: 8 * 60,
        allowEqualHourPermutations: true,
        candidateId: 'a2',
      });
      expect(ok.fits).toBe(true);
      expect(ok.sharedHours).toEqual([15]);
      expect(Math.abs(ok.order.indexOf('a1') - ok.order.indexOf('a2'))).toBe(1);

      // Fail closed: same customer at a DIFFERENT stamped property is a 3rd physical stop.
      const a2OtherHouse = makePremiseStop('a2-other', '15:00', {
        customerId: 'cust-a', lat: 27.4989, lng: -82.5748, est: 25, routeOrder: null, serviceAddress: '999 Other Rd',
      });
      expect(routeFitsSharedHour({
        stops: [a1, b1, a2OtherHouse], origin: HQ, departureMin: 8 * 60, allowEqualHourPermutations: true, candidateId: 'a2-other',
      })).toMatchObject({ fits: false, reason: 'shared_hour_cap_exceeded' });

      // Fail closed: a 3rd distinct customer at 15:00 still exceeds the 2-stop cap.
      const c1 = makePremiseStop('c1', '15:00', {
        customerId: 'cust-c', lat: 27.5020, lng: -82.5710, est: 25, routeOrder: null, customerAddress: '300 Pine St',
      });
      expect(routeFitsSharedHour({
        stops: [a1, b1, c1], origin: HQ, departureMin: 8 * 60, allowEqualHourPermutations: true, candidateId: 'c1',
      })).toMatchObject({ fits: false, reason: 'shared_hour_cap_exceeded' });

      // Fail closed: same-house co-visit whose combined work exceeds 60 min (35 + 35 = 70) cannot share with Cust B.
      const heavyA1 = { ...a1, est: 35, estimated_duration_minutes: 35, workMin: 35 };
      const heavyA2 = { ...a2, est: 35, estimated_duration_minutes: 35, workMin: 35 };
      expect(routeFitsSharedHour({
        stops: [heavyA1, b1, heavyA2], origin: HQ, departureMin: 8 * 60, allowEqualHourPermutations: true, candidateId: 'a2',
      })).toMatchObject({ fits: false, reason: 'exclusive_stop_overlap' });

      // Fail closed: a numbered day that splits [a1, b1, a2] without candidateId still reports cap exceeded.
      const splitNumberedA2 = { ...a2, route_order: 3 };
      expect(routeFitsSharedHour({
        stops: [a1, b1, splitNumberedA2], origin: HQ, departureMin: 8 * 60,
      })).toMatchObject({ fits: false, reason: 'shared_hour_cap_exceeded' });
    });

    it('preserves actual retained order for probe-only checks while collapsing adjacent unnumbered co-visits', () => {
      const a1 = makePremiseStop('a1', '15:00', {
        customerId: 'cust-a', lat: 27.4989, lng: -82.5748, est: 20, routeOrder: null, createdAt: new Date('2026-11-01T12:00:00Z'),
      });
      const b1 = makePremiseStop('b1', '15:00', {
        customerId: 'cust-b', lat: 27.5010, lng: -82.5720, est: 25, routeOrder: null, createdAt: new Date('2026-11-05T12:00:00Z'), customerAddress: '200 Oak St',
      });
      const a2 = makePremiseStop('a2', '15:00', {
        customerId: 'cust-a', lat: 27.4989, lng: -82.5748, est: 25, routeOrder: null, createdAt: new Date('2026-11-10T12:00:00Z'),
      });

      // Probe-only check (no candidateId, no permutations): retained order [a1, b1, a2] must NOT be silently regrouped.
      expect(routeFitsSharedHour({ stops: [a1, b1, a2], origin: HQ, departureMin: 8 * 60 })).toMatchObject({
        fits: false,
        reason: 'shared_hour_cap_exceeded',
      });

      // Persisting writers (candidateId set): places a2 right after a1 and returns the adjacent order to persist.
      const persisting = routeFitsSharedHour({
        stops: [a1, b1, a2], origin: HQ, departureMin: 8 * 60, allowEqualHourPermutations: true, candidateId: 'a2',
      });
      expect(persisting.fits).toBe(true);
      expect(Math.abs(persisting.order.indexOf('a1') - persisting.order.indexOf('a2'))).toBe(1);

      // Probe-only check when retained order ALREADY keeps [a1, a2] adjacent ([b1 (earlier), a1, a2]): passes cleanly.
      const earlierB1 = { ...b1, created_at: new Date('2026-10-25T12:00:00Z') };
      const adjacentProbe = routeFitsSharedHour({ stops: [earlierB1, a1, a2], origin: HQ, departureMin: 8 * 60 });
      expect(adjacentProbe.fits).toBe(true);
      expect(adjacentProbe.sharedHours).toEqual([15]);

      // Numbered existing day probed without candidateId (plan-taken-hour): stays fail-closed.
      const numberedExisting = routeFitsSharedHour({
        stops: [{ ...a1, route_order: 1 }, { ...b1, route_order: 2 }, a2],
        origin: HQ,
        departureMin: 8 * 60,
      });
      expect(numberedExisting).toMatchObject({ fits: false, reason: 'shared_hour_cap_exceeded' });
    });

    it('loadServiceCoordsForSharedCheck returns guarded coords plus service and customer premise columns', async () => {
      const { loadServiceCoordsForSharedCheck } = require('../services/scheduling/shared-arrival-windows');
      const fakeConn = (table) => {
        expect(table).toBe('scheduled_services');
        return {
          leftJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          first: jest.fn().mockResolvedValue({
            lat: '27.4989',
            lng: '-82.5748',
            service_address_line1: null,
            service_address_line2: null,
            service_address_city: null,
            service_address_zip: null,
            customer_address_line1: '100 Sample Way',
            customer_address_line2: null,
            customer_city: 'Bradenton',
            customer_state: 'FL',
            customer_zip: '34205',
          }),
        };
      };
      fakeConn.raw = (sql) => sql;
      const loaded = await loadServiceCoordsForSharedCheck(fakeConn, 'svc-1');
      expect(loaded).toEqual({
        lat: 27.4989,
        lng: -82.5748,
        service_address_line1: null,
        service_address_line2: null,
        service_address_city: null,
        service_address_zip: null,
        customer_address_line1: '100 Sample Way',
        customer_address_line2: null,
        customer_city: 'Bradenton',
        customer_state: 'FL',
        customer_zip: '34205',
      });

      const noCoordsConn = () => ({
        leftJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        first: jest.fn().mockResolvedValue({ lat: null, lng: null, customer_address_line1: '100 Sample Way' }),
      });
      noCoordsConn.raw = (sql) => sql;
      expect(await loadServiceCoordsForSharedCheck(noCoordsConn, 'svc-1')).toBeNull();
    });

    it('serializes loadTechDayForSharedCheck metadata reads when running inside a Knex transaction', async () => {
      jest.resetModules();
      let active = 0;
      let maxActive = 0;
      const track = (val) => new Promise((resolve) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        setTimeout(() => { active -= 1; resolve(val); }, 5);
      });

      jest.doMock('../services/scheduling/day-stops', () => ({
        dayStopsQuery: () => ({ where: () => Promise.resolve([]) }),
        guardedCoordSelects: () => [],
      }));
      jest.doMock('../services/scheduling/tech-start-point', () => ({
        loadTechStartPoints: () => track(new Map()),
        homeFromMap: () => HQ,
      }));
      jest.doMock('../services/scheduling/departure-time', () => ({
        dayDepartureMinutes: () => track(8 * 60),
      }));
      jest.doMock('../services/scheduling/tech-ramp', () => ({
        loadTechRampMinutes: () => track(0),
        normalizeRampMinutes: (v) => Number(v) || 0,
      }));
      jest.doMock('../services/technician-eligibility', () => ({
        loadTechShifts: () => track(() => null),
      }));

      const fakeTrx = (table) => ({
        where: () => ({
          whereNot: () => ({ where: () => ({ select: () => track([]) }) }),
          first: () => track(table === 'technicians' ? { role: 'technician' } : null),
        }),
      });
      fakeTrx.isTransaction = true;

      const { loadTechDayForSharedCheck } = require('../services/scheduling/shared-arrival-windows');
      await loadTechDayForSharedCheck(fakeTrx, { dateStr: '2026-12-07', techId: 'tech-1', loadShift: true });
      expect(maxActive).toBe(1);

      // Chainable Knex query excludes both 'available' and 'reminder' block_types.
      const whereNotArgs = [];
      const chainableConn = (table) => {
        const q = {
          where: () => q,
          whereNot: (...args) => { whereNotArgs.push([table, ...args]); return q; },
          select: async () => (table === 'tech_schedule_blocks'
            ? [
              { start_time: '08:00:00', end_time: '08:15:00', block_type: 'reminder' },
              { start_time: '14:00:00', end_time: '14:30:00', block_type: 'blocked' },
            ]
            : []),
          first: async () => (table === 'technicians' ? { role: 'admin' } : null),
        };
        return q;
      };
      const loaded = await loadTechDayForSharedCheck(chainableConn, { dateStr: '2026-12-07', techId: 'tech-1' });
      expect(whereNotArgs).toEqual([
        ['tech_schedule_blocks', 'block_type', 'available'],
        ['tech_schedule_blocks', 'block_type', 'reminder'],
      ]);
      expect(loaded.blockedIntervals).toEqual([{ startMin: 840, endMin: 870 }]);

      jest.dontMock('../services/scheduling/day-stops');
      jest.dontMock('../services/scheduling/tech-start-point');
      jest.dontMock('../services/scheduling/departure-time');
      jest.dontMock('../services/scheduling/tech-ramp');
      jest.dontMock('../services/technician-eligibility');
    });

    it('hydrates customer premise fields in plan-taken-hour for unstamped candidates even when coords are already present', async () => {
      jest.resetModules();
      process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'true';
      jest.doMock('../services/scheduling/window-rules', () => ({
        ...jest.requireActual('../services/scheduling/window-rules'),
        seriesCandidateDateClashRows: jest.fn().mockResolvedValue([
          { id: 'b1', technician_id: 'tech-1', customer_id: 'cust-b', window_start: '15:00:00', window_end: '16:00:00', estimated_duration_minutes: 25 },
        ]),
      }));
      jest.doMock('../services/auto-dispatch/current-conflict', () => ({
        isOtherStop: () => true,
        samePlaceIdsAt: jest.fn().mockResolvedValue(new Set()),
      }));
      const sharedMod = require('../services/scheduling/shared-arrival-windows');
      const verifySpy = jest.spyOn(sharedMod, 'verifyTechDaySharedHours').mockResolvedValue({ fits: true, sharedHours: [15] });
      const { takenHourHandoff } = require('../services/scheduling/plan-taken-hour');

      const conn = (table) => {
        if (table === 'customers') {
          return {
            where: () => ({
              first: () => Promise.resolve({
                latitude: 27.4989, longitude: -82.5748, address_line1: '100 Sample Way', address_line2: null, city: 'Bradenton', state: 'FL', zip: '34205',
              }),
            }),
          };
        }
        return { where: () => ({ first: () => Promise.resolve(null) }) };
      };
      const candidate = {
        customer_id: 'cust-a',
        technician_id: 'tech-1',
        scheduled_date: '2026-12-20',
        window_start: '15:00:00',
        window_end: '16:00:00',
        estimated_duration_minutes: 25,
        lat: 27.4989,
        lng: -82.5748,
      };
      expect(await takenHourHandoff(conn, candidate, { now: new Date('2026-11-29T12:00:00Z') })).toBe(false);
      expect(verifySpy).toHaveBeenCalledWith(
        conn,
        expect.objectContaining({
          candidateStop: expect.objectContaining({
            visit_id: null,
            service_address_line1: null,
            customer_address_line1: '100 Sample Way',
            customer_zip: '34205',
          }),
        }),
      );

      verifySpy.mockRestore();
      jest.dontMock('../services/scheduling/window-rules');
      jest.dontMock('../services/auto-dispatch/current-conflict');
    });
  });

  describe('2026-12-19 overlap & shared-hour rules (4.0-mi cap, per-hour Bad Pair, max 2 consecutive, Adam 33/32)', () => {
    const sharedWindows = require('../services/scheduling/shared-arrival-windows');

    it('enforces the single 4.0-mile straight-line pair cap (passes 2.92 mi & 3.54 mi, rejects 4.08 mi & 10.29 mi & missing coords)', () => {
      const {
        MAX_SHARED_PAIR_STRAIGHT_MILES, sharedPairStraightMiles, sharedPairWithinDistance,
      } = sharedWindows;
      expect(MAX_SHARED_PAIR_STRAIGHT_MILES).toBe(4.0);
      const base = { lat: 27.4989, lng: -82.5748 };
      const at292 = { lat: 27.4989 + (2.92 / 69.05), lng: -82.5748 };
      const at354 = { lat: 27.4989 + (3.54 / 69.05), lng: -82.5748 };
      const at408 = { lat: 27.4989 + (4.08 / 69.05), lng: -82.5748 };
      const at1029 = { lat: 27.4989 - (10.29 / 69.05), lng: -82.5748 };
      expect(sharedPairStraightMiles(base, at292)).toBeLessThan(3.0);
      expect(sharedPairWithinDistance(base, at292)).toBe(true);
      expect(sharedPairWithinDistance(base, at354)).toBe(true);
      expect(sharedPairWithinDistance(base, at408)).toBe(false);
      expect(sharedPairWithinDistance(base, at1029)).toBe(false);
      expect(sharedPairWithinDistance(base, { lat: null, lng: null })).toBe(false);
      // Missing coordinates report missing_coordinates (never downgraded to distance-only exemption)
      const noPinOcc = sharedWindows.checkSharedHourOccupancy(sharedWindows.collapsePhysicalStops([
        makeStop('np1', '09:00', { lat: 27.4989, lng: -82.5748, est: 35, routeOrder: 1 }),
        makeStop('np2', '09:00', { lat: null, lng: null, est: 35, routeOrder: 2 }),
      ]));
      expect(noPinOcc).toMatchObject({ ok: false, reason: 'missing_coordinates', hour: 9 });
    });

    it('isolates Sun Dec 20 shape per hour in filterVerifiedDoubleBookedPairs: clean 10 AM (2.92 mi) and 5 PM (3.54 mi) clear while 1 PM 3-stop overbook stays flagged', () => {
      process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'true';
      const stops = [
        makeStop('am1', '10:00', { lat: 27.4989, lng: -82.5748, est: 35, routeOrder: 1 }),
        makeStop('am2', '10:00', { lat: 27.4989 + (2.92 / 69.05), lng: -82.5748, est: 30, serviceType: 'Waves Assessment', routeOrder: 2 }),
        makeStop('pm1', '13:00', { lat: 27.4989, lng: -82.5748, est: 35, routeOrder: 3 }),
        makeStop('pm2', '13:00', { lat: 27.5000, lng: -82.5740, est: 35, routeOrder: 4 }),
        makeStop('pm3', '13:00', { lat: 27.5010, lng: -82.5730, est: 35, routeOrder: 5 }),
        makeStop('ev1', '17:00', { lat: 27.4989, lng: -82.5748, est: 35, serviceType: 'Recurring Lawn Care Service', routeOrder: 6 }),
        makeStop('ev2', '17:00', { lat: 27.4989 + (3.54 / 69.05), lng: -82.5748, est: 30, serviceType: 'Waves Assessment', routeOrder: 7 }),
      ];
      const occ = sharedWindows.checkSharedHourOccupancy(sharedWindows.collapsePhysicalStops(stops));
      expect(occ.sharedHours).toEqual([10, 17]);
      expect(occ.invalidHours.get(13)).toBe('shared_hour_cap_exceeded');

      const pairs = [
        { ids: ['am1', 'am2'], minutes: 60 },
        { ids: ['pm1', 'pm2'], minutes: 60 },
        { ids: ['ev1', 'ev2'], minutes: 60 },
      ];
      expect(filterVerifiedDoubleBookedPairs({ pairs, stops })).toEqual([{ ids: ['pm1', 'pm2'], minutes: 60 }]);
    });

    it('keeps distance-cap violations alertOnly on Night 1 and for office/customer-placed or reassigned stops, while auto-placed stops after Night 1 remain movable', async () => {
      const { _internals: conflictInternals } = require('../services/auto-dispatch/current-conflict');
      const { mustMove } = require('../services/auto-dispatch/move-rules');
      const makeMockDb = (rescheduleRow, { auditRow = null, manualAssignRow = null } = {}) => (table) => {
        if (table === 'audit_log') {
          return { where: () => ({ where: () => ({ first: async () => manualAssignRow }) }) };
        }
        if (table === 'auto_dispatch_audit_logs') {
          return { where: () => ({ orderBy: () => ({ first: async () => auditRow }) }) };
        }
        return {
          where: () => ({
            whereNotNull: () => ({
              orderBy: () => ({
                first: async () => rescheduleRow,
              }),
            }),
          }),
        };
      };
      const svc = { id: 'svc-1', technician_id: 'tech-a', scheduled_date: '2026-12-22', window_start: '10:00:00' };
      const t1 = new Date('2026-12-20T09:10:00Z');
      const matchAuto = { initiated_by: 'auto_dispatch', new_date: '2026-12-22', new_window: '10:00-11:00', created_at: t1 };
      const matchReplan = { initiated_by: 'day_replan', new_date: '2026-12-22', new_window: '10:00:00-11:00:00', created_at: t1 };
      const staleAuto = { initiated_by: 'auto_dispatch', new_date: '2026-12-22', new_window: '09:00-10:00', created_at: t1 };
      // First night (2026-12-20 ET) is report-only even for auto_dispatch-placed visits
      expect(await conflictInternals.isDistanceCapAlertOnly(
        makeMockDb(matchAuto, { auditRow: { new_technician_id: 'tech-a' } }), svc, new Date('2026-12-20T09:10:00Z'),
      )).toBe(true);
      // After Night 1 (2026-12-21 ET): matching auto_dispatch / day_replan -> NOT alertOnly; stale/admin/null -> alertOnly
      expect(await conflictInternals.isDistanceCapAlertOnly(
        makeMockDb(matchAuto, { auditRow: { new_technician_id: 'tech-a' } }), svc, new Date('2026-12-21T09:10:00Z'),
      )).toBe(false);
      expect(await conflictInternals.isDistanceCapAlertOnly(
        makeMockDb(matchReplan), svc, new Date('2026-12-21T09:10:00Z'),
      )).toBe(false);
      // Manual technician reassignment invalidates automatic placement provenance (both via audit_log and audit technician mismatch)
      expect(await conflictInternals.isDistanceCapAlertOnly(
        makeMockDb(matchAuto, { auditRow: { new_technician_id: 'tech-b' } }), svc, new Date('2026-12-21T09:10:00Z'),
      )).toBe(true);
      expect(await conflictInternals.isDistanceCapAlertOnly(
        makeMockDb(matchReplan, { manualAssignRow: { id: 'audit-1' } }), svc, new Date('2026-12-21T09:10:00Z'),
      )).toBe(true);
      expect(await conflictInternals.isDistanceCapAlertOnly(
        makeMockDb(staleAuto), svc, new Date('2026-12-21T09:10:00Z'),
      )).toBe(true);
      expect(await conflictInternals.isDistanceCapAlertOnly(
        makeMockDb({ initiated_by: 'admin', new_date: '2026-12-22', new_window: '10:00-11:00', created_at: t1 }), svc, new Date('2026-12-21T09:10:00Z'),
      )).toBe(true);
      expect(await conflictInternals.isDistanceCapAlertOnly(
        makeMockDb(null), svc, new Date('2026-12-21T09:10:00Z'),
      )).toBe(true);
      // move-rules mustMove ignores alertOnly overlaps so customer/office stops are never forced off their hour
      expect(mustMove(svc, { conflict: { kind: 'overlap', date: '2026-12-22', with: ['x'], alertOnly: true } })).toBe(false);
      expect(mustMove(svc, { conflict: { kind: 'overlap', date: '2026-12-22', with: ['x'] } })).toBe(true);
    });

    it('preserves existing shared-hour stop order when preserveExistingOrder is true', () => {
      // Existing 09:00 pair ordered [far, near] relative to HQ; swapping would save travel,
      // but preserveExistingOrder must retain [far, near] while still permitting candidate swaps at 11:00.
      const far = makeStop('s-far', '09:00', { lat: 27.495, lng: -82.46, est: 25, routeOrder: 1 });
      const near = makeStop('s-near', '09:00', { lat: 27.495, lng: -82.50, est: 25, routeOrder: 2 });
      const h11 = makeStop('s-11', '11:00', { lat: 27.495, lng: -82.47, est: 25, routeOrder: 3 });
      const cand = makeStop('s-cand', '11:00', { lat: 27.495, lng: -82.49, est: 25, routeOrder: null });
      const verdict = routeFitsSharedHour({
        stops: [far, near, h11, cand],
        origin: { lat: 27.495, lng: -82.52 },
        departureMin: 8 * 60,
        allowEqualHourPermutations: true,
        preserveExistingOrder: true,
        candidateId: cand.id,
      });
      expect(verdict.fits).toBe(true);
      expect(verdict.order.indexOf('s-far')).toBeLessThan(verdict.order.indexOf('s-near'));
    });

    it('never clears a 2-hour job overlapping a later-hour stop in current-conflict', async () => {
      jest.resetModules();
      process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'true';
      const longJob = makeStop('long1', '09:00', { end: '11:00', est: 120, serviceType: 'Wood Treatment Service', routeOrder: 1 });
      jest.doMock('../services/rebooker', () => ({
        probeMoveConflicts: jest.fn().mockResolvedValue({
          rows: [
            { id: 'long1', technician_id: 'tech-1', customer_id: 'cust-a', window_start: '09:00:00', window_end: '11:00:00', estimated_duration_minutes: 120 },
            { id: 'later10', technician_id: 'tech-1', customer_id: 'cust-b', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 35 },
          ],
        }),
        occupancyProbeEnd: () => '11:00',
      }));
      const mockShared = require('../services/scheduling/shared-arrival-windows');
      const spy = jest.spyOn(mockShared, 'verifyTechDaySharedHour').mockResolvedValue({ ok: true, reason: null });
      const { _internals: conflictInternals } = require('../services/auto-dispatch/current-conflict');
      const ids = await conflictInternals.overlappingStopIds(longJob, { db: {} }, new Set(['long1']), '2026-12-22');
      expect(ids).toEqual(['later10']);
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
      jest.dontMock('../services/rebooker');
    });

    it('enforces max 2 consecutive automatic shared hours in routeFitsSharedHour', () => {
      const { MAX_CONSECUTIVE_SHARED_HOURS, exceedsConsecutiveSharedHours } = sharedWindows;
      expect(MAX_CONSECUTIVE_SHARED_HOURS).toBe(2);
      expect(exceedsConsecutiveSharedHours([9, 10], 2, 10)).toBe(false);
      expect(exceedsConsecutiveSharedHours([9, 10, 12, 13], 2, 13)).toBe(false);
      expect(exceedsConsecutiveSharedHours([9, 10, 11], 2, 11)).toBe(true);

      const s = [
        makeStop('a1', '09:00', { lat: 27.4989, lng: -82.5748, est: 25, routeOrder: 1 }),
        makeStop('a2', '09:00', { lat: 27.4995, lng: -82.5745, est: 25, routeOrder: 2 }),
        makeStop('b1', '10:00', { lat: 27.5000, lng: -82.5740, est: 25, routeOrder: 3 }),
        makeStop('b2', '10:00', { lat: 27.5005, lng: -82.5735, est: 25, routeOrder: 4 }),
        makeStop('c1', '11:00', { lat: 27.5010, lng: -82.5730, est: 25, routeOrder: 5 }),
        makeStop('c2', '11:00', { lat: 27.5015, lng: -82.5725, est: 25, routeOrder: 6 }),
      ];
      expect(routeFitsSharedHour({
        stops: s, origin: HQ, departureMin: 8 * 60, maxConsecutiveSharedHours: 2, targetHour: 11,
      })).toMatchObject({ fits: false, reason: 'consecutive_shared_hours_exceeded' });
    });

    it('uses universal 25m pest / 20m lawn for all roles including admin while keeping property sizing and ramp intact', () => {
      process.env.GATE_SCHEDULING_CAPACITY = 'plan';
      const { plannedWorkMinutes } = require('../services/scheduling/planning-minutes');
      const { findProjectedLateStops, verifyPlannedSharedDay } = sharedWindows;

      const pest = { service_type: 'Quarterly Pest Control Service', is_recurring: true, estimated_duration_minutes: 60 };
      const lawn = { service_type: 'Recurring Lawn Care Service', is_recurring: true, estimated_duration_minutes: 60 };
      expect(plannedWorkMinutes(pest)).toBe(25);
      expect(plannedWorkMinutes(lawn)).toBe(20);
      // Even a legacy stop payload carrying admin_truck_plan must stay at universal 25/20
      expect(plannedWorkMinutes({ ...pest, admin_truck_plan: true })).toBe(25);
      expect(plannedWorkMinutes({ ...lawn, admin_truck_plan: true })).toBe(20);
      // Large-lot property sizing above 33m remains intact
      const largeLawn = {
        ...lawn,
        property_sizing: { turfSqFt: 25000 },
      };
      expect(plannedWorkMinutes(largeLawn)).toBeGreaterThan(20);

      // Tight 10-stop stacked day (5 shared hours): admin and hired tech use identical universal 25m planning clock
      const packedDay = Array.from({ length: 10 }, (_, i) => makeStop(`d${i}`, `${String(8 + Math.floor(i / 2)).padStart(2, '0')}:00`, {
        lat: 27.4989 + i * 0.015, lng: -82.5748 + i * 0.015, est: 60, routeOrder: i + 1,
        serviceType: 'Quarterly Pest Control Service',
      }));
      const adminLate = findProjectedLateStops(packedDay, { origin: HQ, departureMin: 8 * 60, role: 'admin' });
      const techLate = findProjectedLateStops(packedDay, { origin: HQ, departureMin: 8 * 60, role: 'technician' });
      expect(adminLate).toEqual(techLate);
      expect(adminLate).toHaveLength(0);

      // verifyPlannedSharedDay enforces both routeFitsSharedHour and touched consecutive-hour cap
      const threeConsec = [
        makeStop('a1', '09:00', { lat: 27.4989, lng: -82.5748, est: 25, routeOrder: 1 }),
        makeStop('a2', '09:00', { lat: 27.4995, lng: -82.5745, est: 25, routeOrder: 2 }),
        makeStop('b1', '10:00', { lat: 27.5000, lng: -82.5740, est: 25, routeOrder: 3 }),
        makeStop('b2', '10:00', { lat: 27.5005, lng: -82.5735, est: 25, routeOrder: 4 }),
        makeStop('c1', '11:00', { lat: 27.5010, lng: -82.5730, est: 25, routeOrder: 5 }),
        makeStop('c2', '11:00', { lat: 27.5015, lng: -82.5725, est: 25, routeOrder: 6 }),
        makeStop('d1', '14:00', { lat: 27.5020, lng: -82.5720, est: 25, routeOrder: 7 }),
      ];
      expect(verifyPlannedSharedDay({
        stops: threeConsec, origin: HQ, departureMin: 8 * 60, touchedHours: [11],
      })).toMatchObject({ ok: false, reason: 'consecutive_shared_hours_exceeded' });
      // Pre-existing 3-hour stack is not blocked when only an unrelated solo hour (14:00) was touched
      expect(verifyPlannedSharedDay({
        stops: threeConsec, origin: HQ, departureMin: 8 * 60, touchedHours: [14],
      })).toMatchObject({ ok: true, reason: null });
    });

    it('persists routeOrderIds from candidate-slots evaluateSlotOccupancy when a shared-hour move fits', () => {
      process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'true';
      const a = makeStop('a', '09:00', { lat: 27.4989, lng: -82.5748, est: 35, routeOrder: 1 });
      const b = makeStop('b', '11:00', { lat: 27.5010, lng: -82.5720, est: 35, routeOrder: 2 });
      const placement = { windows: [{ start: '09:00', end: '10:00' }] };
      const occupied = [{
        id: 'a', technician_id: 'tech-1', customer_id: 'cust-a', startMin: 540, endMin: 600,
        visit_id: null, reservation_expires_at: null, _interview: false,
      }];
      const occ = candidateSlots.evaluateSlotOccupancy(placement, occupied, {
        service: b,
        geo: { lat: b.lat, lng: b.lng },
        cand: { technician_id: 'tech-1', date: '2026-12-22', start_time: '09:00', end_time: '10:00' },
        dayStopList: [a],
        home: HQ,
        departureMin: 8 * 60,
        role: 'technician',
        shift: null,
      });
      expect(occ.taken).toBe(false);
      expect(occ.sharedHourMove).toBe(true);
      expect(Array.isArray(occ.routeOrderIds)).toBe(true);
      expect(occ.routeOrderIds).toHaveLength(2);
      expect(new Set(occ.routeOrderIds)).toEqual(new Set(['a', '__candidate__']));
    });

    it('isolates valid nearby shared pairs from Bad Pairs in findScheduledOverlaps (Dec 20 scenario)', () => {
      process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'true';
      const { findScheduledOverlaps } = require('../services/auto-dispatch/nightly-audit-overlaps');
      const { isApprovedSharedOverlap } = require('../services/auto-dispatch/nightly-audit-email');
      const stops = [
        // 10 AM valid nearby pair (2.92 mi)
        makeStop('a1', '10:00', { lat: 27.4989, lng: -82.5748, est: 35, routeOrder: 1 }),
        makeStop('a2', '10:00', { lat: 27.4989 + (2.92 / 69.05), lng: -82.5748, est: 30, routeOrder: 2, serviceType: 'Waves Assessment' }),
        // 1 PM Bad Pair (3 customers)
        makeStop('b1', '13:00', { lat: 27.4989, lng: -82.5748, est: 35, routeOrder: 3 }),
        makeStop('b2', '13:00', { lat: 27.5000, lng: -82.5740, est: 35, routeOrder: 4 }),
        makeStop('b3', '13:00', { lat: 27.5010, lng: -82.5730, est: 35, routeOrder: 5 }),
        // 5 PM valid nearby pair (3.54 mi)
        makeStop('c1', '17:00', { lat: 27.4989, lng: -82.5748, est: 35, routeOrder: 6 }),
        makeStop('c2', '17:00', { lat: 27.4989 + (3.54 / 69.05), lng: -82.5748, est: 30, routeOrder: 7, serviceType: 'Waves Assessment' }),
      ].map((s) => ({ ...s, scheduled_date: '2026-12-20', customer_name: `Cust ${s.id}`, city: 'Bradenton' }));
      const overlaps = findScheduledOverlaps(stops).filter((r) => !isApprovedSharedOverlap(r));
      const flaggedIds = new Set(overlaps.flatMap((o) => [String(o.id_a), String(o.id_b)]));
      expect(flaggedIds.has('a1')).toBe(false);
      expect(flaggedIds.has('c1')).toBe(false);
      expect(flaggedIds.has('b1')).toBe(true);
      expect(flaggedIds.has('b2')).toBe(true);
      expect(flaggedIds.has('b3')).toBe(true);
    });

    it('rejects a 10:00 shared pair whose work runs into an 11:00–12:00 schedule block while allowing a quick pair far from HQ that finishes before the block', () => {
      process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'true';
      const { findScheduledOverlaps } = require('../services/auto-dispatch/nightly-audit-overlaps');
      const { isApprovedSharedOverlap } = require('../services/auto-dispatch/nightly-audit-email');
      const dayMetaByKey = new Map([['2026-12-20|tech-1', { origin: HQ, blockedIntervals: [{ startMin: 11 * 60, endMin: 12 * 60 }] }]]);
      const longPair = [
        makeStop('p1', '10:00', { lat: 27.4989, lng: -82.5748, est: 60, routeOrder: 1 }),
        makeStop('p2', '10:00', { lat: 27.5000, lng: -82.5740, est: 60, routeOrder: 2 }),
      ].map((s) => ({ ...s, scheduled_date: '2026-12-20', customer_name: `Cust ${s.id}`, city: 'Bradenton' }));
      expect(findScheduledOverlaps(longPair, { dayMetaByKey }).filter((r) => !isApprovedSharedOverlap(r))).toHaveLength(1);

      // Two nearby 25m stops 25 miles away from HQ at 10:00 finish before 11:00 without charging a second home-to-route drive
      const prevCap = process.env.GATE_SCHEDULING_CAPACITY;
      process.env.GATE_SCHEDULING_CAPACITY = 'plan';
      try {
        const quickFarPair = [
          makeStop('q1', '10:00', { lat: 27.1500, lng: -82.4500, est: 25, routeOrder: 1 }),
          makeStop('q2', '10:00', { lat: 27.1520, lng: -82.4510, est: 25, routeOrder: 2 }),
        ].map((s) => ({ ...s, scheduled_date: '2026-12-20', customer_name: `Cust ${s.id}`, city: 'Venice' }));
        expect(findScheduledOverlaps(quickFarPair, { dayMetaByKey }).filter((r) => !isApprovedSharedOverlap(r))).toHaveLength(0);
      } finally {
        if (prevCap === undefined) delete process.env.GATE_SCHEDULING_CAPACITY;
        else process.env.GATE_SCHEDULING_CAPACITY = prevCap;
      }
    });

    it('renders Projected Late Days as an informational line in nightly-audit-email without inflating highCount', () => {
      const { _private } = require('../services/auto-dispatch/nightly-audit-email');
      const email = _private.composeNightlyAuditEmail({
        todayEt: '2026-12-19',
        run: { id: 'run-1', status: 'completed', mode: 'apply', total_evaluated: 5, total_changed: 0, total_failed: 0 },
        moves: [],
        overlaps: [],
        splitVisits: [],
        projectedLateDays: [
          { date: '2026-12-20', tech: 'Adam Benetti', lateCount: 2, firstLateTime: '5:00 PM', maxLateMin: 18 },
        ],
      });
      expect(email.subject).not.toContain('HIGH');
      expect(email.text).toContain('Projected late');
      expect(email.text).toContain('Adam Benetti');
    });

    it('enforces max 2 consecutive shared hours in day-replan planner', () => {
      const { planDay } = require('../services/day-replan/planner');
      const stops = [
        { id: 'h08a', lat: 27.4989, lng: -82.5748, slotStartMin: 8 * 60, slotWidthMin: 60, workMin: 20, movable: false, pref: null },
        { id: 'h08b', lat: 27.5000, lng: -82.5740, slotStartMin: 8 * 60, slotWidthMin: 60, workMin: 20, movable: false, pref: null },
        { id: 'h09a', lat: 27.4989, lng: -82.5748, slotStartMin: 9 * 60, slotWidthMin: 60, workMin: 20, movable: false, pref: null },
        { id: 'h09b', lat: 27.5000, lng: -82.5740, slotStartMin: 9 * 60, slotWidthMin: 60, workMin: 20, movable: false, pref: null },
        { id: 'h10a', lat: 27.4989, lng: -82.5748, slotStartMin: 10 * 60, slotWidthMin: 60, workMin: 20, movable: false, pref: null },
        { id: 'h12a', lat: 27.5000, lng: -82.5740, slotStartMin: 12 * 60, slotWidthMin: 60, workMin: 20, movable: true, pref: null },
      ];
      const base = { stops, origin: HQ, departureMin: 8 * 60, legMin: () => 5 };
      const capped = planDay({ ...base, options: { maxPerHour: 2, maxConsecutiveSharedHours: 2 } });
      expect(capped.best).not.toBeNull();
      expect(capped.best.slots.h12a).not.toBe(10 * 60);
      const relaxed = planDay({ ...base, options: { maxPerHour: 2, maxConsecutiveSharedHours: 3 } });
      expect(relaxed.best).not.toBeNull();
      expect(relaxed.best.slots.h12a).toBe(10 * 60);
    });
  });
});
