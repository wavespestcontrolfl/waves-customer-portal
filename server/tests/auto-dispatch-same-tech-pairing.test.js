/**
 * Auto-dispatch same-tech co-visit pairing (owner 2026-11-28).
 *
 * Pairs two separate visits of the SAME customer at the SAME premise worked by
 * the SAME technician onto the same Monday-Saturday route day (e.g. Lawn +
 * Tree & Shrub on Adam; Pest + Rodent/Termite on Tech #2) while keeping
 * separate visits/invoices and zero oscillation once paired.
 */
const { _internals: candidateInternals } = require('../services/auto-dispatch/candidate-slots');
const { scoreAppointmentPlacement } = require('../services/auto-dispatch/scoring');
const {
  rankCandidates,
  coVisitPairingOk,
  breaksSameTechCoVisit,
} = require('../services/auto-dispatch/move-rules');
const { confirmOnRoads, ROAD_LEGS } = require('../services/auto-dispatch/road-check');
const { assertCoVisitPartnerActive, assertDoesNotBreakSourceCoVisit } = require('../services/auto-dispatch/apply');
const { isCoVisitPairingEnabled } = require('../services/auto-dispatch/config');

const { hasSameTechCoVisit, scoreOnSharedModel } = candidateInternals;

const PREFS_OPEN = {
  preferred_day_indexes: [],
  preferred_time_window: null,
  effective_time_window: { startMin: 8 * 60, endMin: 12 * 60 },
};

const CONFIG = {
  minDayMoveDriveSavingMinutes: 6,
  minutesRuleSavingMinutes: 10,
  minutesRuleSecondMoveSavingMinutes: 15,
  roadCheckEnabled: true,
  conflictMaxAddedDriveMinutes: 20,
  coVisitPairingEnabled: true,
};

const HOME_GEO = { lat: 27.3364, lng: -82.5307 };
const OTHER_GEO = { lat: 27.3900, lng: -82.5000 };

const BASE_SERVICE = {
  id: 'svc-ts-1',
  customer_id: 'cust-1',
  property_id: 'prop-1',
  technician_id: 'tech-adam',
  service_type: 'Tree & Shrub',
  scheduled_date: '2027-01-25',
  window_start: '10:00',
  window_end: '12:00',
  estimated_duration_minutes: 30,
  service_address_line1: '100 Palm Ave',
  service_address_city: 'Sarasota',
  service_address_zip: '34236',
  auto_dispatch_change_count: 0,
};

const PARTNER_LAWN = {
  id: 'svc-lawn-1',
  customer_id: 'cust-1',
  property_id: 'prop-1',
  technician_id: 'tech-adam',
  service_type: 'Lawn Care Service',
  window_start: '08:00',
  window_end: '10:00',
  startMin: 8 * 60,
  endMin: 10 * 60,
  estimated_duration_minutes: 30,
  service_address_line1: '100 Palm Ave',
  service_address_city: 'Sarasota',
  service_address_zip: '34236',
  geo: HOME_GEO,
};

function makePlacement(overrides = {}) {
  return {
    is_current: false,
    date: '2027-01-28', // Thursday
    start_time: '10:00',
    technician_id: 'tech-adam',
    detour_minutes: 0,
    stops_that_day: 4,
    route_minutes: 240,
    same_area_share: 0.5,
    capability_level: 'qualified',
    same_tech_co_visit: false,
    ...overrides,
  };
}

describe('hasSameTechCoVisit detection', () => {
  test('matches same customer, same technician, and same property_id (Lawn + T&S on Adam; Pest + Rodent on Tech #2)', () => {
    expect(hasSameTechCoVisit(BASE_SERVICE, 'tech-adam', [PARTNER_LAWN])).toBe(true);

    const pestSvc = { ...BASE_SERVICE, id: 'svc-pest-1', technician_id: 'tech-2', service_type: 'General Pest Control' };
    const rodentStop = { ...PARTNER_LAWN, id: 'svc-rodent-1', technician_id: 'tech-2', service_type: 'Rodent Bait Stations' };
    expect(hasSameTechCoVisit(pestSvc, 'tech-2', [rodentStop])).toBe(true);
  });

  test('matches same normalized address when property_id is absent, and refuses different unit or second property', () => {
    const svcNoProp = { ...BASE_SERVICE, property_id: null };
    const stopSameAddr = { ...PARTNER_LAWN, property_id: null };
    expect(hasSameTechCoVisit(svcNoProp, 'tech-adam', [stopSameAddr])).toBe(true);

    const stopOtherProp = { ...PARTNER_LAWN, property_id: 'prop-2', service_address_line1: '999 Oak Rd' };
    expect(hasSameTechCoVisit(BASE_SERVICE, 'tech-adam', [stopOtherProp])).toBe(false);

    const stopOtherUnit = {
      ...PARTNER_LAWN,
      property_id: null,
      service_address_line2: 'Unit 204',
    };
    expect(hasSameTechCoVisit({ ...svcNoProp, service_address_line2: 'Unit 101' }, 'tech-adam', [stopOtherUnit])).toBe(false);
  });

  test('refuses different technician, unassigned stop, or different customer', () => {
    expect(hasSameTechCoVisit(BASE_SERVICE, 'tech-adam', [{ ...PARTNER_LAWN, technician_id: 'tech-matt' }])).toBe(false);
    expect(hasSameTechCoVisit(BASE_SERVICE, 'tech-adam', [{ ...PARTNER_LAWN, technician_id: null }])).toBe(false);
    expect(hasSameTechCoVisit(BASE_SERVICE, 'tech-adam', [{ ...PARTNER_LAWN, customer_id: 'cust-other' }])).toBe(false);
  });

  test('scoreOnSharedModel stamps same_tech_co_visit, adjacent_same_tech_co_visit, and scoring emits PAIRED_SAME_TECH_CO_VISIT', () => {
    const cand = { date: '2027-01-28', start_time: '10:00', technician_id: 'tech-adam', capability_level: 'qualified' };
    const placement = { targets: [] };
    const paired = scoreOnSharedModel(BASE_SERVICE, HOME_GEO, cand, [PARTNER_LAWN], [], placement, OTHER_GEO);
    expect(paired.same_tech_co_visit).toBe(true);
    expect(paired.adjacent_same_tech_co_visit).toBe(true);
    expect(paired.detour_minutes).toBe(0);

    const unpaired = scoreOnSharedModel(BASE_SERVICE, HOME_GEO, cand, [{ ...PARTNER_LAWN, customer_id: 'cust-2', geo: OTHER_GEO }], [], placement, OTHER_GEO);
    expect(unpaired.same_tech_co_visit).toBe(false);
    expect(unpaired.adjacent_same_tech_co_visit).toBe(false);

    const pairedScore = scoreAppointmentPlacement(paired, PREFS_OPEN, { currentTechnicianId: 'tech-adam', changeCount: 0 });
    expect(pairedScore.reason_codes).toContain('PAIRED_SAME_TECH_CO_VISIT');

    const currentScore = scoreAppointmentPlacement({ ...paired, is_current: true }, PREFS_OPEN, { currentTechnicianId: 'tech-adam', changeCount: 0 });
    expect(currentScore.reason_codes).not.toContain('PAIRED_SAME_TECH_CO_VISIT');
  });
});

describe('move-rules same-tech co-visit pairing and anti-oscillation', () => {
  test('pairs an unpaired visit onto a same-tech partner day even below the 6-min drive floor and 15-pt score bar', () => {
    const current = makePlacement({
      is_current: true,
      date: '2027-01-25', // Monday
      detour_minutes: 4, // below ordinary 6-min drive floor
      same_tech_co_visit: false,
    });
    const pairedCand = makePlacement({
      date: '2027-01-28', // Thursday (Lawn partner already there)
      detour_minutes: 0,
      same_tech_co_visit: true,
      adjacent_same_tech_co_visit: true,
    });
    const currentScore = scoreAppointmentPlacement(current, PREFS_OPEN, { currentTechnicianId: 'tech-adam' });
    const candScore = scoreAppointmentPlacement(pairedCand, PREFS_OPEN, { currentTechnicianId: 'tech-adam' });

    // Gate OFF (default) and non-strict env values ('1', 'on', 'TRUE'): pairing-only exception stays dark ($0 proofreader spend).
    const prevGate = process.env.GATE_AUTO_DISPATCH_CO_VISIT_PAIRING;
    try {
      delete process.env.GATE_AUTO_DISPATCH_CO_VISIT_PAIRING;
      expect(isCoVisitPairingEnabled()).toBe(false);
      for (const nonStrict of ['1', 'on', 'TRUE', 'yes']) {
        process.env.GATE_AUTO_DISPATCH_CO_VISIT_PAIRING = nonStrict;
        expect(isCoVisitPairingEnabled()).toBe(false);
      }
      process.env.GATE_AUTO_DISPATCH_CO_VISIT_PAIRING = 'true';
      expect(isCoVisitPairingEnabled()).toBe(true);
    } finally {
      if (prevGate === undefined) delete process.env.GATE_AUTO_DISPATCH_CO_VISIT_PAIRING;
      else process.env.GATE_AUTO_DISPATCH_CO_VISIT_PAIRING = prevGate;
    }
    const rankedOff = rankCandidates({
      service: BASE_SERVICE,
      current,
      currentScore,
      scored: [{ cand: pairedCand, sc: candScore }],
      threshold: 15,
      config: { ...CONFIG, coVisitPairingEnabled: false },
    });
    expect(rankedOff.qualifies).toBe(false);

    // Gate ON: qualifies via pairing-only exception with affirmative adjacency + finite 0 detour.
    const ranked = rankCandidates({
      service: BASE_SERVICE,
      current,
      currentScore,
      scored: [{ cand: pairedCand, sc: candScore }],
      threshold: 15,
      config: CONFIG,
    });

    expect(ranked.qualifies).toBe(true);
    expect(ranked.byCoVisitPairing).toBe(true);
    expect(ranked.best.date).toBe('2027-01-28');
    expect(ranked.best.co_visit_pairing_applied).toBe(true);
  });

  test('already-paired visit never splits onto an unpaired day under ordinary optimization (zero oscillation)', () => {
    const current = makePlacement({
      is_current: true,
      date: '2027-01-28',
      detour_minutes: 20, // e.g. non-adjacent on paired day (20 min -> 0 saves +17.78 pts)
      same_area_share: 0.1,
      same_tech_co_visit: true,
    });
    const unpairedDayCand = makePlacement({
      date: '2027-01-29', // Friday (unpaired)
      detour_minutes: 0, // saves 10 min + big score gain, but breaks the pair!
      same_area_share: 1.0,
      same_tech_co_visit: false,
    });
    const currentScore = scoreAppointmentPlacement(current, PREFS_OPEN, { currentTechnicianId: 'tech-adam' });
    const candScore = scoreAppointmentPlacement(unpairedDayCand, PREFS_OPEN, { currentTechnicianId: 'tech-adam' });

    expect(breaksSameTechCoVisit({ current, cand: unpairedDayCand })).toBe(true);
    const ranked = rankCandidates({
      service: BASE_SERVICE,
      current,
      currentScore,
      scored: [{ cand: unpairedDayCand, sc: candScore }],
      threshold: 15,
      config: CONFIG,
    });
    expect(ranked.qualifies).toBe(false);
    expect(ranked.pairProtected).toBe(true);

    // Moving an already-paired visit onto ANOTHER paired day is allowed when it clears the bar,
    // and marks co_visit_pairing_required so apply.js rechecks the destination partner inside trx.
    const anotherPairedDay = makePlacement({
      date: '2027-01-29',
      detour_minutes: 0,
      same_area_share: 1.0,
      same_tech_co_visit: true,
    });
    const rankedPairedToPaired = rankCandidates({
      service: BASE_SERVICE,
      current,
      currentScore,
      scored: [{ cand: anotherPairedDay, sc: scoreAppointmentPlacement(anotherPairedDay, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }) }],
      threshold: 15,
      config: CONFIG,
    });
    expect(rankedPairedToPaired.qualifies).toBe(true);
    expect(rankedPairedToPaired.best.co_visit_pairing_required).toBe(true);

    // Same-day re-time on the paired day IS still allowed when it saves drive!
    const sameDayAdjacent = makePlacement({
      date: '2027-01-28',
      start_time: '09:00',
      detour_minutes: 0,
      same_area_share: 1.0,
      same_tech_co_visit: true,
    });
    const sameDayScore = scoreAppointmentPlacement(sameDayAdjacent, PREFS_OPEN, { currentTechnicianId: 'tech-adam' });
    const rankedSameDay = rankCandidates({
      service: BASE_SERVICE,
      current,
      currentScore,
      scored: [{ cand: sameDayAdjacent, sc: sameDayScore }],
      threshold: 15,
      config: CONFIG,
    });
    expect(rankedSameDay.qualifies).toBe(true);
    expect(rankedSameDay.best.date).toBe('2027-01-28');
  });

  test('forced conflict still moves an already-paired visit while normalOk stays false', () => {
    const current = makePlacement({
      is_current: true,
      date: '2027-01-28',
      detour_minutes: 10,
      same_tech_co_visit: true,
      conflict: { kind: 'mowing_day', date: '2027-01-28' },
    });
    const unpairedCand = makePlacement({
      date: '2027-01-29',
      detour_minutes: 0,
      same_area_share: 1.0,
      same_tech_co_visit: false,
    });
    const currentScore = scoreAppointmentPlacement(current, PREFS_OPEN, { currentTechnicianId: 'tech-adam' });
    const candScore = scoreAppointmentPlacement(unpairedCand, PREFS_OPEN, { currentTechnicianId: 'tech-adam' });

    const ranked = rankCandidates({
      service: BASE_SERVICE,
      current,
      currentScore,
      scored: [{ cand: unpairedCand, sc: candScore }],
      threshold: 15,
      config: CONFIG,
    });
    expect(ranked.qualifies).toBe(true);
    expect(ranked.movesWithoutConflict).toBe(false);
  });

  test('coVisitPairingOk blocks Sunday, non-adjacent or positive detour, preference/capability/workload regression, and grouped units', () => {
    const current = makePlacement({ is_current: true, date: '2027-01-25', detour_minutes: 4, same_tech_co_visit: false });
    const baseCand = makePlacement({ date: '2027-01-28', detour_minutes: 0, same_tech_co_visit: true, adjacent_same_tech_co_visit: true });
    const curSc = { customer_preference_score: 25, default_time_score: 0, dry_time_score: 0, technician_score: 15, workload_score: 5 };
    const goodSc = { ...curSc };

    expect(coVisitPairingOk({ current, cand: baseCand, currentScore: curSc, candScore: goodSc, config: CONFIG })).toBe(true);
    // Gate off refused
    expect(coVisitPairingOk({ current, cand: baseCand, currentScore: curSc, candScore: goodSc, config: { ...CONFIG, coVisitPairingEnabled: false } })).toBe(false);
    // Missing or false adjacency refused
    expect(coVisitPairingOk({ current, cand: { ...baseCand, adjacent_same_tech_co_visit: undefined }, currentScore: curSc, candScore: goodSc, config: CONFIG })).toBe(false);
    expect(coVisitPairingOk({ current, cand: { ...baseCand, adjacent_same_tech_co_visit: false }, currentScore: curSc, candScore: goodSc, config: CONFIG })).toBe(false);
    // Missing, NaN, or positive detour refused
    expect(coVisitPairingOk({ current, cand: { ...baseCand, detour_minutes: undefined }, currentScore: curSc, candScore: goodSc, config: CONFIG })).toBe(false);
    expect(coVisitPairingOk({ current, cand: { ...baseCand, detour_minutes: Number.NaN }, currentScore: curSc, candScore: goodSc, config: CONFIG })).toBe(false);
    expect(coVisitPairingOk({ current, cand: { ...baseCand, detour_minutes: 2 }, currentScore: curSc, candScore: goodSc, config: CONFIG })).toBe(false);
    // Sunday refused
    expect(coVisitPairingOk({ current, cand: { ...baseCand, date: '2027-01-31' }, currentScore: curSc, candScore: goodSc, config: CONFIG })).toBe(false);
    // Added detour refused
    expect(coVisitPairingOk({ current, cand: { ...baseCand, detour_minutes: 5 }, currentScore: curSc, candScore: goodSc, config: CONFIG })).toBe(false);
    // Preference regression refused
    expect(coVisitPairingOk({ current, cand: baseCand, currentScore: curSc, candScore: { ...goodSc, customer_preference_score: 12.5 }, config: CONFIG })).toBe(false);
    // Technician skill regression refused
    expect(coVisitPairingOk({ current, cand: baseCand, currentScore: curSc, candScore: { ...goodSc, technician_score: 9.75 }, config: CONFIG })).toBe(false);
    // Workload regression refused
    expect(coVisitPairingOk({ current, cand: baseCand, currentScore: curSc, candScore: { ...goodSc, workload_score: 3 }, config: CONFIG })).toBe(false);
    // Grouped visit refused
    expect(coVisitPairingOk({ current: { ...current, grouped: true }, cand: baseCand, currentScore: curSc, candScore: goodSc, config: CONFIG })).toBe(false);
  });

  test('same-day technician change that splits an existing pair is blocked by breaksSameTechCoVisit', () => {
    const current = makePlacement({
      is_current: true, date: '2027-01-28', technician_id: 'tech-adam', detour_minutes: 20, same_tech_co_visit: true,
    });
    const otherTechSameDay = makePlacement({
      date: '2027-01-28', technician_id: 'tech-matt', detour_minutes: 0, same_tech_co_visit: false,
    });
    expect(breaksSameTechCoVisit({ current, cand: otherTechSameDay })).toBe(true);
    const ranked = rankCandidates({
      service: BASE_SERVICE,
      current,
      currentScore: scoreAppointmentPlacement(current, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }),
      scored: [{ cand: otherTechSameDay, sc: scoreAppointmentPlacement(otherTechSameDay, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }) }],
      threshold: 10,
      config: CONFIG,
    });
    expect(ranked.qualifies).toBe(false);
    expect(ranked.pairProtected).toBe(true);
  });

  test('prefers same-tech co-visit slot over an unpaired slot when modeled drive savings tie', () => {
    const current = makePlacement({ is_current: true, date: '2027-01-25', detour_minutes: 15, same_tech_co_visit: false });
    const unpaired = makePlacement({ date: '2027-01-27', detour_minutes: 0, same_tech_co_visit: false });
    const paired = makePlacement({ date: '2027-01-28', detour_minutes: 0, same_tech_co_visit: true });

    const currentScore = scoreAppointmentPlacement(current, PREFS_OPEN, { currentTechnicianId: 'tech-adam' });
    const ranked = rankCandidates({
      service: BASE_SERVICE,
      current,
      currentScore,
      scored: [
        { cand: unpaired, sc: scoreAppointmentPlacement(unpaired, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }) },
        { cand: paired, sc: scoreAppointmentPlacement(paired, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }) },
      ],
      threshold: 10,
      config: CONFIG,
    });

    expect(ranked.qualifies).toBe(true);
    expect(ranked.best.date).toBe('2027-01-28');
  });
});

describe('road-check integration for same-tech co-visit pairing', () => {
  const legs = (date) => ({
    prev: { lat: 27.30, lng: -82.50 },
    stop: HOME_GEO,
    next: { lat: 27.36, lng: -82.55 },
    date,
    startMin: 10 * 60,
  });

  function mockTravel(detourByDate) {
    return {
      preload: jest.fn().mockResolvedValue(undefined),
      lookup: jest.fn((leg) => {
        const d = detourByDate[leg.date];
        if (d == null) return null;
        // Make in + out - base = d cleanly: prev->stop = d, stop->next = 10, prev->next = 10
        if (leg.from.lat === 27.30 && leg.to.lat === HOME_GEO.lat) return { source: 'google_traffic', minutes: d };
        return { source: 'google_traffic', minutes: 10 };
      }),
    };
  }

  const adjacentLegs = (date) => ({
    prev: HOME_GEO,
    stop: HOME_GEO,
    next: { lat: 27.36, lng: -82.55 },
    date,
    startMin: 10 * 60,
  });

  test('adjacent same-premise co-visit pairing confirms with ZERO Google API calls ($0 incremental spend)', async () => {
    const current = makePlacement({
      is_current: true, date: '2027-01-25', detour_minutes: 4, same_tech_co_visit: false, [ROAD_LEGS]: legs('2027-01-25'),
    });
    const cand = makePlacement({
      date: '2027-01-28', detour_minutes: 0, same_tech_co_visit: true, adjacent_same_tech_co_visit: true, [ROAD_LEGS]: adjacentLegs('2027-01-28'),
    });
    const ranked = rankCandidates({
      service: BASE_SERVICE,
      current,
      currentScore: scoreAppointmentPlacement(current, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }),
      scored: [{ cand, sc: scoreAppointmentPlacement(cand, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }) }],
      threshold: 15,
      config: CONFIG,
    });
    expect(ranked.byCoVisitPairing).toBe(true);

    const travel = mockTravel({});
    const ok = await confirmOnRoads(ranked, {
      service: BASE_SERVICE,
      current,
      config: CONFIG,
      travel,
    });
    expect(ok.qualifies).toBe(true);
    expect(ok.byCoVisitPairing).toBe(true);
    expect(travel.preload).not.toHaveBeenCalled();

    // Non-adjacent road legs do NOT get the zero-spend shortcut and fail closed when Google shows added drive or is unavailable.
    const nonAdjacentCand = { ...cand, [ROAD_LEGS]: legs('2027-01-28') };
    const rankedNonAdj = {
      ...ranked,
      best: nonAdjacentCand,
      ranked: [nonAdjacentCand],
      rankedRows: [{ ...ranked.rankedRows[0], cand: nonAdjacentCand }],
    };
    const bad = await confirmOnRoads(rankedNonAdj, {
      service: BASE_SERVICE,
      current,
      config: CONFIG,
      travel: mockTravel({ '2027-01-25': 2, '2027-01-28': 6 }),
    });
    expect(bad.qualifies).toBe(false);
    expect(bad.roadFailed).toBe(true);

    const unavail = await confirmOnRoads(rankedNonAdj, {
      service: BASE_SERVICE,
      current,
      config: CONFIG,
      travel: mockTravel({}),
    });
    expect(unavail.qualifies).toBe(false);
    expect(unavail.roadUnavailable).toBe(true);
  });

  test('pairing candidate that also cleared minutes-rule still passes when Google confirms 3 min and requires partner check', async () => {
    const current = makePlacement({
      is_current: true, date: '2027-01-25', detour_minutes: 10, same_tech_co_visit: false, [ROAD_LEGS]: legs('2027-01-25'),
    });
    const cand = makePlacement({
      date: '2027-01-28', detour_minutes: 0, same_tech_co_visit: true, adjacent_same_tech_co_visit: true, [ROAD_LEGS]: adjacentLegs('2027-01-28'),
    });
    const ranked = rankCandidates({
      service: BASE_SERVICE,
      current,
      currentScore: scoreAppointmentPlacement(current, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }),
      scored: [{ cand, sc: scoreAppointmentPlacement(cand, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }) }],
      threshold: 15,
      config: CONFIG,
    });
    expect(ranked.byMinutes).toBe(true);
    expect(ranked.rankedRows[0].pairingEligible).toBe(true);

    // Google confirms 3 min on current day (cand short-circuits to 0 with same coords -> saving = 3 >= 0 pairing floor -> PASS via pairing!).
    const ok = await confirmOnRoads(ranked, {
      service: BASE_SERVICE,
      current,
      config: CONFIG,
      travel: mockTravel({ '2027-01-25': 3 }),
    });
    expect(ok.qualifies).toBe(true);
    expect(ok.byMinutes).toBe(false);
    expect(ok.byCoVisitPairing).toBe(true);
    expect(ok.best.co_visit_pairing_required).toBe(true);
    expect(ok.best.co_visit_pairing_applied).toBe(true);
  });
});

describe('partner adjacency & apply.js transaction partner recheck', () => {
  test('adjacent_same_tech_co_visit rejects an unrelated co-located neighbor when the real partner sits elsewhere on the route', () => {
    const OTHER_GEO = { lat: 27.45, lng: -82.40 };
    const unrelatedSameCoords = {
      id: 'svc-other-unit',
      customer_id: 'cust-other',
      property_id: 'prop-other',
      technician_id: 'tech-adam',
      geo: HOME_GEO,
      startMin: 8 * 60,
      window_start: '08:00',
      service_address_line1: '100 Palm Ave Unit B',
      service_address_city: 'Sarasota',
      service_address_zip: '34236',
    };
    const middleStop = {
      id: 'svc-mid',
      customer_id: 'cust-mid',
      technician_id: 'tech-adam',
      geo: OTHER_GEO,
      startMin: 11 * 60,
      window_start: '11:00',
    };
    const realPartnerLater = {
      id: 'svc-lawn-late',
      customer_id: 'cust-1',
      property_id: 'prop-1',
      technician_id: 'tech-adam',
      geo: HOME_GEO,
      startMin: 14 * 60,
      window_start: '14:00',
      service_address_line1: '100 Palm Ave',
      service_address_city: 'Sarasota',
      service_address_zip: '34236',
    };
    const cand = {
      date: '2027-01-28',
      start_time: '09:00',
      technician_id: 'tech-adam',
      route_order_ids: ['svc-other-unit', '__candidate__', 'svc-mid', 'svc-lawn-late'],
    };
    const scored = scoreOnSharedModel(
      BASE_SERVICE,
      HOME_GEO,
      cand,
      [unrelatedSameCoords, middleStop, realPartnerLater],
      [],
      { targets: [] },
    );
    expect(scored.same_tech_co_visit).toBe(true);
    expect(scored.adjacent_same_tech_co_visit).toBe(false);
  });

  test('apply.js transaction partner recheck (assertCoVisitPartnerActive) handles active, vanished, retimed non-adjacent, and partial member rows', async () => {
    function fakeTrx({ customersById = {}, partners = [], loadedRow = null }) {
      return (table) => {
        const state = { idEq: null, idsIn: null };
        const chain = {
          where: jest.fn((a, b) => {
            if ((a === 'id' || a === 'scheduled_services.id') && b != null) state.idEq = String(b);
            return chain;
          }),
          whereIn: jest.fn((col, vals) => {
            if (col === 'id') state.idsIn = (vals || []).map(String);
            return chain;
          }),
          whereNot: jest.fn(() => chain),
          whereNotIn: jest.fn(() => chain),
          whereNull: jest.fn(() => chain),
          whereNotNull: jest.fn(() => chain),
          orderBy: jest.fn(() => chain),
          forShare: jest.fn(() => chain),
          first: jest.fn(async () => {
            if (table === 'customers') return customersById[state.idEq] || Object.values(customersById)[0] || undefined;
            if (table === 'scheduled_services') return loadedRow || undefined;
            return undefined;
          }),
          select: jest.fn(async () => {
            if (table === 'scheduled_services') return partners;
            if (table === 'customers') {
              return (state.idsIn || Object.keys(customersById))
                .map((id) => customersById[id])
                .filter(Boolean);
            }
            return [];
          }),
        };
        return chain;
      };
    }

    const refuse = (id, why) => Object.assign(new Error(`${id}: ${why}`), { statusCode: 409 });
    const cust1 = {
      id: 'cust-1', address_line1: '100 Palm Ave', address_line2: null, city: 'Sarasota', state: 'FL', zip: '34236',
      latitude: HOME_GEO.lat, longitude: HOME_GEO.lng,
    };
    const custMid = {
      id: 'cust-mid', address_line1: '500 Far Rd', address_line2: null, city: 'Sarasota', state: 'FL', zip: '34236',
      latitude: 27.45, longitude: -82.40,
    };
    const activePartner = {
      id: 'svc-lawn-1',
      customer_id: 'cust-1',
      property_id: 'prop-1',
      technician_id: 'tech-adam',
      status: 'pending',
      window_start: '08:00',
      reservation_expires_at: null,
      lat: HOME_GEO.lat,
      lng: HOME_GEO.lng,
      service_address_line1: '100 Palm Ave',
      service_address_line2: null,
      service_address_city: 'Sarasota',
      service_address_zip: '34236',
    };
    const best = { date: '2027-01-28', start_time: '09:00', co_visit_pairing_required: true };

    await expect(assertCoVisitPartnerActive(
      fakeTrx({ customersById: { 'cust-1': cust1 }, partners: [activePartner] }),
      BASE_SERVICE,
      best,
      'tech-adam',
      refuse,
    )).resolves.toBeUndefined();

    // Partner vanished (cancelled / reassigned since scoring) -> 409 refusal!
    await expect(assertCoVisitPartnerActive(
      fakeTrx({ customersById: { 'cust-1': cust1 }, partners: [] }),
      BASE_SERVICE,
      best,
      'tech-adam',
      refuse,
    )).rejects.toMatchObject({ statusCode: 409 });

    // Partial member row (from visit-groups alignMember, omitting customer_id) loads full fields from DB and passes!
    await expect(assertCoVisitPartnerActive(
      fakeTrx({ customersById: { 'cust-1': cust1 }, partners: [activePartner], loadedRow: BASE_SERVICE }),
      { id: BASE_SERVICE.id, service_type: BASE_SERVICE.service_type, window_start: '09:00' },
      best,
      'tech-adam',
      refuse,
    )).resolves.toBeUndefined();

    // Uncertified pairing-only move (co_visit_adjacency_required, no route_order_ids): passes when adjacent...
    const adjBest = { date: '2027-01-28', start_time: '09:00', co_visit_pairing_required: true, co_visit_adjacency_required: true };
    await expect(assertCoVisitPartnerActive(
      fakeTrx({ customersById: { 'cust-1': cust1 }, partners: [activePartner] }),
      { ...BASE_SERVICE, lat: HOME_GEO.lat, lng: HOME_GEO.lng },
      adjBest,
      'tech-adam',
      refuse,
    )).resolves.toBeUndefined();

    // ...and refuses with 409 when staff retimed the partner to 14:00 behind a 11:00 stop!
    const middleStop = {
      id: 'svc-mid',
      customer_id: 'cust-mid',
      technician_id: 'tech-adam',
      status: 'pending',
      window_start: '11:00',
      reservation_expires_at: null,
      lat: 27.45,
      lng: -82.40,
      service_address_line1: '500 Far Rd',
      service_address_city: 'Sarasota',
      service_address_zip: '34236',
    };
    const retimedPartner = { ...activePartner, window_start: '14:00' };
    await expect(assertCoVisitPartnerActive(
      fakeTrx({ customersById: { 'cust-1': cust1, 'cust-mid': custMid }, partners: [middleStop, retimedPartner] }),
      { ...BASE_SERVICE, lat: HOME_GEO.lat, lng: HOME_GEO.lng },
      adjBest,
      'tech-adam',
      refuse,
    )).rejects.toMatchObject({ statusCode: 409 });

    // Certified route order rejects a partner whose coordinates drifted since scoring!
    const certBest = {
      date: '2027-01-28',
      start_time: '09:00',
      co_visit_pairing_required: true,
      co_visit_adjacency_required: true,
      route_order_ids: ['svc-lawn-1', '__candidate__'],
    };
    const driftedPartner = { ...activePartner, lat: 27.45, lng: -82.40 };
    await expect(assertCoVisitPartnerActive(
      fakeTrx({ customersById: { 'cust-1': cust1 }, partners: [driftedPartner] }),
      { ...BASE_SERVICE, lat: HOME_GEO.lat, lng: HOME_GEO.lng },
      certBest,
      'tech-adam',
      refuse,
    )).rejects.toMatchObject({ statusCode: 409 });

    // Post-scoring source-day pair guard refuses an ordinary move to an unpaired day if a partner appeared on source day!
    await expect(assertDoesNotBreakSourceCoVisit(
      fakeTrx({ customersById: { 'cust-1': cust1 }, partners: [activePartner] }),
      BASE_SERVICE,
      { date: '2027-01-28' },
      'tech-adam',
      refuse,
      { sourceCoVisitCheck: true },
      { date: '2027-01-28' },
    )).rejects.toMatchObject({ statusCode: 409 });

    // Non-pairing move skips recheck cleanly.
    await expect(assertCoVisitPartnerActive(
      fakeTrx({ customersById: { 'cust-1': cust1 }, partners: [] }),
      BASE_SERVICE,
      { date: '2027-01-28' },
      'tech-adam',
      refuse,
    )).resolves.toBeUndefined();
  });
});

