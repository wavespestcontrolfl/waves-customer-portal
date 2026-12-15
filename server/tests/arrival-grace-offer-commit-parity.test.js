'use strict';

/**
 * Offer-vs-commit parity for hour/plan-mode arrival-window grace (owner 2026-11-29;
 * live Dec 17 409 loop regression 2026-12-14).
 *
 * Commit-side `occupancy.js` (`routeAllowsGracedCandidate` -> `placementAllowsGrace`)
 * requires `result?.feasible === true` before waiving a strict travel_gap conflict.
 * Offer-side `customer-route-check.js` must therefore drop any slot that relied on
 * arrival-window grace whenever `placementAllowsGrace` fails — including `baseline_late`,
 * `day_end`, `target_late`, `route_unverified`, timeout, load errors, skipped checks,
 * and `floorBlocks` rescue — so a customer can never loop offer -> 409 -> same offer.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/scheduling/arrival-route', () => ({
  arrivalWindowRoutingEnabled: jest.fn(() => true),
  loadArrivalRouteContext: jest.fn(),
  evaluateArrivalPlacement: jest.fn(),
}));

const arrivalRoute = require('../services/scheduling/arrival-route');
const {
  travelGapAdmission,
  markNeedsArrivalGrace,
  slotNeedsArrivalGrace,
  placementAllowsGrace,
} = require('../services/scheduling/travel-gap');
const { filterOfferedSlots } = require('../services/scheduling/customer-route-check');
const { etDateString } = require('../utils/datetime-et');

const addDays = (date, n) => {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const TODAY = etDateString(new Date());
const SOON = addDays(TODAY, 2);
const TARGET = { prospective: { lat: 27.5427, lng: -82.4168, estimated_duration_minutes: 60 } };
const mkSlot = (date, start, tech = 'tech-1', graced = false) => {
  const s = { date, windowStart: start, windowEnd: `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:00`, techId: tech };
  return graced ? markNeedsArrivalGrace(s) : s;
};

beforeEach(() => {
  jest.clearAllMocks();
  arrivalRoute.arrivalWindowRoutingEnabled.mockReturnValue(true);
  arrivalRoute.loadArrivalRouteContext.mockResolvedValue({
    rows: [{ technician_id: 'tech-1', window_start: '07:00' }],
    target: { route_order: null },
  });
  arrivalRoute.evaluateArrivalPlacement.mockReturnValue({ feasible: true });
});

describe('travel-gap admission and non-wire grace marker', () => {
  const prevGap = process.env.GATE_SLOT_TRAVEL_GAP;
  beforeEach(() => { process.env.GATE_SLOT_TRAVEL_GAP = 'true'; });
  afterEach(() => {
    if (prevGap === undefined) delete process.env.GATE_SLOT_TRAVEL_GAP;
    else process.env.GATE_SLOT_TRAVEL_GAP = prevGap;
  });

  test('distinguishes strict-clear slots from grace-dependent slots and rejects overlaps/holds', () => {
    const candidate = { startMin: 13 * 60, endMin: 14 * 60, windowMinutes: 60, expectedMinutes: 45, lat: 27.5427, lng: -82.4168 };
    const farNeighbor = {
      startMin: 12 * 60, endMin: 13 * 60, windowMinutes: 60, expectedMinutes: 45,
      lat: 27.4845, lng: -82.6077, technician_id: 'tech-1', hold: false,
    };
    const nearbyNeighbor = {
      startMin: 12 * 60, endMin: 13 * 60, windowMinutes: 60, expectedMinutes: 30,
      lat: 27.5427, lng: -82.4168, technician_id: 'tech-1', hold: false,
    };
    const holdNeighbor = { ...farNeighbor, hold: true };

    expect(travelGapAdmission(candidate, [nearbyNeighbor], { arrivalGraceMinutes: 120, technicianId: 'tech-1', requireAssignedTech: true }))
      .toEqual({ allowed: true, usedGrace: false });
    expect(travelGapAdmission(candidate, [farNeighbor], { arrivalGraceMinutes: 120, technicianId: 'tech-1', requireAssignedTech: true }))
      .toEqual({ allowed: true, usedGrace: true });
    expect(travelGapAdmission(candidate, [farNeighbor], { arrivalGraceMinutes: 0, technicianId: 'tech-1', requireAssignedTech: true }))
      .toEqual({ allowed: false, usedGrace: false });
    expect(travelGapAdmission(candidate, [holdNeighbor], { arrivalGraceMinutes: 120, technicianId: 'tech-1', requireAssignedTech: true }))
      .toEqual({ allowed: false, usedGrace: false });
  });

  test('markNeedsArrivalGrace survives object spread but stays invisible to JSON and Object.keys', () => {
    const original = markNeedsArrivalGrace({ date: SOON, windowStart: '13:00', techId: 'tech-1' });
    const cloned = { ...original, rainChance: 20 };
    expect(slotNeedsArrivalGrace(original)).toBe(true);
    expect(slotNeedsArrivalGrace(cloned)).toBe(true);
    expect(Object.keys(cloned)).toEqual(['date', 'windowStart', 'techId', 'rainChance']);
    expect(JSON.parse(JSON.stringify(cloned))).toEqual({ date: SOON, windowStart: '13:00', techId: 'tech-1', rainChance: 20 });
    expect(placementAllowsGrace({ feasible: true })).toBe(true);
    expect(placementAllowsGrace({ feasible: false, reason: 'arrival_window' })).toBe(false);
  });
});

describe('customer-route-check graced-slot certification (409 loop guard)', () => {
  test('drops graced slot on baseline_late + day_end day while keeping strict-valid slot on same day', async () => {
    arrivalRoute.evaluateArrivalPlacement.mockReturnValue({
      feasible: false,
      reason: 'arrival_window',
      lateness: {
        targetLate: false,
        newlyLateStopIds: [],
        baselineLateStopIds: ['stop-1', 'stop-2'],
        dayEndExceeded: true,
      },
    });
    const gracedDec17 = mkSlot(SOON, '13:00', 'tech-1', true);
    const strictDec17 = mkSlot(SOON, '15:00', 'tech-1', false);

    const { slots, report } = await filterOfferedSlots({
      surface: 'estimate', mode: 'on', slots: [gracedDec17, strictDec17],
      target: TARGET, durationMinutes: 60, today: new Date(),
    });
    expect(slots).toEqual([strictDec17]);
    expect(report.graceRemoved).toBe(1);
    expect(report.removed).toBe(0);
  });

  test('floorBlocks rescues ordinary strict slots but NEVER resurrects a failed graced slot', async () => {
    const gracedBad = mkSlot(SOON, '13:00', 'tech-1', true);
    const strictNewlyLate = mkSlot(SOON, '15:00', 'tech-1', false);
    arrivalRoute.evaluateArrivalPlacement.mockImplementation((_ctx, { windowStart }) => (
      windowStart === '13:00'
        ? { feasible: false, reason: 'arrival_window', lateness: { targetLate: false, newlyLateStopIds: [], baselineLateStopIds: ['s1'], dayEndExceeded: true } }
        : { feasible: false, reason: 'arrival_window', lateness: { targetLate: false, newlyLateStopIds: ['s2'], baselineLateStopIds: [], dayEndExceeded: false } }
    ));

    const { slots, report } = await filterOfferedSlots({
      surface: 'estimate', mode: 'on', slots: [gracedBad, strictNewlyLate],
      target: TARGET, durationMinutes: 60, today: new Date(),
    });
    expect(report.floorKept).toBe(true);
    expect(report.graceRemoved).toBe(1);
    // Strict slot rescued by floor; guaranteed-409 graced slot stays dropped.
    expect(slots).toEqual([strictNewlyLate]);
  });

  test('fails closed for graced slots on timeout, route load failure, missing tech, or skipped check', async () => {
    const graced = mkSlot(SOON, '13:00', 'tech-1', true);
    const strict = mkSlot(SOON, '15:00', 'tech-1', false);

    // 1. Skipped (arrival windows off)
    arrivalRoute.arrivalWindowRoutingEnabled.mockReturnValue(false);
    const skipped = await filterOfferedSlots({
      surface: 'estimate', mode: 'on', slots: [graced, strict], target: TARGET, durationMinutes: 60, today: new Date(),
    });
    expect(skipped.slots).toEqual([strict]);

    // 2. Load error
    arrivalRoute.arrivalWindowRoutingEnabled.mockReturnValue(true);
    arrivalRoute.loadArrivalRouteContext.mockRejectedValueOnce(new Error('db down'));
    const errored = await filterOfferedSlots({
      surface: 'estimate', mode: 'on', slots: [graced, strict], target: TARGET, durationMinutes: 60, today: new Date(),
    });
    expect(errored.slots).toEqual([strict]);
    expect(errored.report.graceRemoved).toBe(1);

    // 3. Missing technician
    const noTech = await filterOfferedSlots({
      surface: 'estimate', mode: 'on', slots: [mkSlot(SOON, '13:00', null, true), strict],
      target: TARGET, durationMinutes: 60, today: new Date(),
    });
    expect(noTech.slots).toEqual([strict]);
    expect(noTech.report.graceRemoved).toBe(1);

    // 4. Budget timeout drops remaining unevaluated graced slots
    arrivalRoute.loadArrivalRouteContext.mockImplementationOnce(() => new Promise((r) => setTimeout(() => r({ rows: [] }), 80)));
    const timedOut = await filterOfferedSlots({
      surface: 'estimate', mode: 'on', slots: [graced, strict],
      target: TARGET, durationMinutes: 60, today: new Date(), budgetMs: 10,
    });
    expect(timedOut.report.timedOut).toBe(true);
    expect(timedOut.slots).toEqual([strict]);
    expect(timedOut.report.graceRemoved).toBe(1);
  });

  test('mirrors occupancy.js place:true fallback when target.route_order is null', async () => {
    const graced = mkSlot(SOON, '13:00', 'tech-1', true);
    arrivalRoute.evaluateArrivalPlacement.mockImplementation((_ctx, opts) => (
      opts.place ? { feasible: true } : { feasible: false, reason: 'arrival_window', lateness: { targetLate: true, newlyLateStopIds: [], baselineLateStopIds: [], dayEndExceeded: false } }
    ));

    const { slots, report } = await filterOfferedSlots({
      surface: 'estimate', mode: 'on', slots: [graced],
      target: TARGET, durationMinutes: 60, today: new Date(),
    });
    expect(slots).toEqual([graced]);
    expect(report.graceRemoved).toBe(0);
  });
});

describe('estimate-slots-public 409 anti-loop refresh strip', () => {
  test('POST /:token/reserve invalidates estimate cache and calls stripRefusedSlotFromRefresh', () => {
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '../routes/estimate-slots-public.js'),
      'utf8',
    );
    expect(src).toContain("if (typeof invalidateEstimate === 'function') invalidateEstimate(estimate.id);");
    expect(src).toContain('stripRefusedSlotFromRefresh(fresh, refusedSlotId, estimate.id)');
    expect(src).toContain('refreshSlotsAfterConflict(estimate, slotOpts, svcErr.slotId || slotId)');
  });

  test('stripRefusedSlotFromRefresh drops signed refused slot from primary/expander/calendarSlots and promotes fallback', () => {
    const { stripRefusedSlotFromRefresh } = require('../routes/estimate-slots-public')._internals;
    const refusedSlotId = '2026-12-17_13-00_tech-1.1797600000000.120.fakesig';
    const dec17Slot = { date: '2026-12-17', windowStart: '13:00', windowEnd: '14:00', techId: 'tech-1', slotId: '2026-12-17_13-00_tech-1.1797600099999.120.newsig' };
    const dec17OtherTech = { date: '2026-12-17', windowStart: '13:00', windowEnd: '14:00', techId: 'tech-2', slotId: '2026-12-17_13-00_tech-2.1797600099999.120.newsig' };
    const dec21Slot = { date: '2026-12-21', windowStart: '13:00', windowEnd: '14:00', techId: 'tech-1', slotId: '2026-12-21_13-00_tech-1.1797600099999.120.newsig' };

    const cleaned = stripRefusedSlotFromRefresh({
      primary: [dec17Slot],
      expander: [dec21Slot, dec17OtherTech],
      calendarSlots: [dec17Slot, dec21Slot, dec17OtherTech],
    }, refusedSlotId, 'est-1395');

    expect(cleaned.primary).toEqual([dec21Slot]);
    expect(cleaned.expander).toEqual([dec17OtherTech]);
    expect(cleaned.calendarSlots).toEqual([dec21Slot, dec17OtherTech]);
  });
});

describe('confirmation rebuild preservation & alternate-tech fallback', () => {
  test('applyRouteCheck certifies graced candidates on confirmation rebuilds without filtering strict slots', async () => {
    const { applyRouteCheck } = require('../routes/booking')._internals;
    const gracedBad = markNeedsArrivalGrace({ date: SOON, start_time: '13:00', technician_id: 'tech-bad' });
    const gracedOk = markNeedsArrivalGrace({ date: SOON, start_time: '13:00', technician_id: 'tech-ok' });
    const strictNewlyLate = { date: SOON, start_time: '15:00', technician_id: 'tech-1' };

    arrivalRoute.evaluateArrivalPlacement.mockImplementation((_ctx, { windowStart }) => (
      windowStart === '15:00'
        ? { feasible: false, reason: 'arrival_window', lateness: { targetLate: false, newlyLateStopIds: ['s1'], baselineLateStopIds: [], dayEndExceeded: false } }
        : { feasible: true }
    ));
    arrivalRoute.loadArrivalRouteContext.mockImplementation(async ({ technicianId }) => (
      technicianId === 'tech-bad'
        ? Promise.reject(new Error('unverified'))
        : { rows: [{ technician_id: technicianId, window_start: '07:00' }], target: { route_order: null } }
    ));

    const confirmRes = await applyRouteCheck(null, [gracedBad, gracedOk, strictNewlyLate], {
      stripUncertified: false,
      confirmTarget: { lat: 27.5427, lng: -82.4168, duration: 60, excludeServiceIds: [], today: new Date() },
    });
    expect(confirmRes).toEqual([gracedOk, strictNewlyLate]);
    // Strict slots must NOT consume confirmation route-check budget.
    expect(arrivalRoute.loadArrivalRouteContext).not.toHaveBeenCalledWith(expect.objectContaining({ technicianId: 'tech-1' }));

    // Practice line (noCustomerReads -> stripUncertified: true, confirmTarget: null) never loads customers/route context.
    arrivalRoute.loadArrivalRouteContext.mockClear();
    expect(await applyRouteCheck(null, [gracedBad, strictNewlyLate], { stripUncertified: true, confirmTarget: null })).toEqual([strictNewlyLate]);
    expect(arrivalRoute.loadArrivalRouteContext).not.toHaveBeenCalled();
    expect(await applyRouteCheck({ voice: true }, [gracedBad, strictNewlyLate], { stripUncertified: true })).toEqual([strictNewlyLate]);
  });

  test('dedupeBestByStart honors service-line priority before grace, and prefers strict within same rank', () => {
    const { dedupeBestByStart, tagGracedCandidate } = require('../routes/booking')._internals;
    const { collapseSameStartSlots } = require('../services/estimate-slot-availability')._internals;

    const homeGraced = tagGracedCandidate({ date: SOON, start_time: '13:00', windowStart: '13:00', techId: 'home-1', technician_id: 'home-1', routeOptimal: true }, true, 0);
    const gapStrict = tagGracedCandidate({ date: SOON, start_time: '13:00', windowStart: '13:00', techId: 'gap-2', technician_id: 'gap-2', routeOptimal: false }, false, 1);
    const homeStrict = tagGracedCandidate({ date: SOON, start_time: '13:00', windowStart: '13:00', techId: 'home-2', technician_id: 'home-2', routeOptimal: false }, false, 0);

    // Home tech (rank 0) beats gap tech (rank 1) even when home is certified graced.
    expect([...dedupeBestByStart([gapStrict, homeGraced]).values()]).toEqual([homeGraced]);
    // Within the same line rank (0), strict-clear beats graced.
    expect([...dedupeBestByStart([homeGraced, homeStrict]).values()]).toEqual([homeStrict]);

    expect(collapseSameStartSlots([homeGraced, homeStrict])).toEqual([homeStrict]);
  });

  test('routeCheckWithFunnelFallback keeps re-funneling past 2+ failed graced seed days to a strict day', async () => {
    const { routeCheckWithFunnelFallback } = require('../services/estimate-slot-availability')._internals;
    const d1 = addDays(TODAY, 2);
    const d2 = addDays(TODAY, 3);
    const d3 = addDays(TODAY, 4);
    const day1Bad = mkSlot(d1, '13:00', 'tech-1', true);
    const day2Bad = mkSlot(d2, '13:00', 'tech-1', true);
    const day3Strict = mkSlot(d3, '13:00', 'tech-1', false);

    arrivalRoute.evaluateArrivalPlacement.mockReturnValue({
      feasible: false,
      reason: 'arrival_window',
      lateness: { targetLate: false, newlyLateStopIds: [], baselineLateStopIds: ['s1'], dayEndExceeded: true },
    });

    const out = await routeCheckWithFunnelFallback({
      allBookable: [day1Bad, day2Bad, day3Strict],
      funnelDays: new Set(),
      preferredSeedDates: [d1, d2, d3],
      funneledEligible: [day1Bad],
      funnel: { mode: 'seed', seedDate: d1 },
      checkOpts: { coords: { lat: 27.54, lng: -82.41 }, estimateId: 'est-1', durationMinutes: 60, mode: 'on' },
    });
    expect(out.routeChecked).toEqual([day3Strict]);
    expect(out.funnel?.seedDate).toBe(d3);
  });

  test('GUARD: filterOfferedSlots always passes cacheLocation: true so serviceId route checks never call paid geocoding', async () => {
    const { filterOfferedSlots } = require('../services/scheduling/customer-route-check');
    arrivalRoute.loadArrivalRouteContext.mockClear();
    await filterOfferedSlots({
      surface: 'reschedule',
      mode: 'on',
      slots: [mkSlot(SOON, '13:00', 'tech-1', true)],
      target: { serviceId: 'svc-unpinned-1', excludeServiceIds: ['svc-unpinned-1'] },
      durationMinutes: 60,
      today: TODAY,
      conn: {},
    });
    expect(arrivalRoute.loadArrivalRouteContext).toHaveBeenCalledWith(expect.objectContaining({
      serviceId: 'svc-unpinned-1',
      cacheLocation: true,
    }));
  });
});
