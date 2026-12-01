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

const {
  isSamePremiseSameHourPartner,
  verifyTechDayCoVisitSameHour,
} = require('../services/scheduling/shared-arrival-windows');

const {
  hasSameTechCoVisit,
  scoreOnSharedModel,
  evaluateSlotOccupancy,
  coVisitPartnerStartSlots,
} = candidateInternals;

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

  test('coVisitPairingOk enforces dayRules for Sunday, allows busier-day workload, and still blocks non-adjacent/positive detour, preference/capability regression, and grouped units', () => {
    const current = makePlacement({ is_current: true, date: '2027-01-25', detour_minutes: 4, same_tech_co_visit: false });
    const baseCand = makePlacement({ date: '2027-01-28', detour_minutes: 0, same_tech_co_visit: true, adjacent_same_tech_co_visit: true });
    const curSc = { customer_preference_score: 25, default_time_score: 0, dry_time_score: 0, technician_score: 15, workload_score: 10 };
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
    // Sunday refused when dayRules is off, allowed when dayRules is on (tech work_days blocks non-Sunday techs)
    expect(coVisitPairingOk({ current, cand: { ...baseCand, date: '2027-01-31' }, currentScore: curSc, candScore: goodSc, config: CONFIG })).toBe(false);
    expect(coVisitPairingOk({ current, cand: { ...baseCand, date: '2027-01-31' }, currentScore: curSc, candScore: goodSc, config: { ...CONFIG, dayRules: true } })).toBe(true);
    // Added detour refused
    expect(coVisitPairingOk({ current, cand: { ...baseCand, detour_minutes: 5 }, currentScore: curSc, candScore: goodSc, config: CONFIG })).toBe(false);
    // Preference regression refused
    expect(coVisitPairingOk({ current, cand: baseCand, currentScore: curSc, candScore: { ...goodSc, customer_preference_score: 12.5 }, config: CONFIG })).toBe(false);
    // Technician skill regression refused
    expect(coVisitPairingOk({ current, cand: baseCand, currentScore: curSc, candScore: { ...goodSc, technician_score: 9.75 }, config: CONFIG })).toBe(false);
    // Busier-day workload regression ALLOWED for zero-detour co-visit pairing (owner 2026-12-01; shift/arrival caps still govern capacity)
    expect(coVisitPairingOk({ current, cand: baseCand, currentScore: curSc, candScore: { ...goodSc, workload_score: 3 }, config: CONFIG })).toBe(true);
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

    // Same-hour co-visit recheck passes when partner still starts at 13:00, and refuses 409 when partner was retimed to 15:00!
    const exclPartner = { ...activePartner, id: 'svc-excl-1', window_start: '13:00', window_end: '15:00' };
    const sameHourBest = {
      date: '2027-01-28',
      start_time: '13:00',
      co_visit_pairing_required: true,
      co_visit_same_hour_required: true,
      co_visit_adjacency_required: true,
    };
    await expect(assertCoVisitPartnerActive(
      fakeTrx({ customersById: { 'cust-1': cust1 }, partners: [exclPartner] }),
      { ...BASE_SERVICE, lat: HOME_GEO.lat, lng: HOME_GEO.lng },
      sameHourBest,
      'tech-adam',
      refuse,
    )).resolves.toBeUndefined();

    await expect(assertCoVisitPartnerActive(
      fakeTrx({ customersById: { 'cust-1': cust1 }, partners: [{ ...exclPartner, window_start: '15:00', window_end: '17:00' }] }),
      { ...BASE_SERVICE, lat: HOME_GEO.lat, lng: HOME_GEO.lng },
      sameHourBest,
      'tech-adam',
      refuse,
    )).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe('same-start-hour >60m co-visit pairing (owner 2026-12-01)', () => {
  const { isCoVisitSameHourMoveAllowed } = require('../services/rebooker');
  const EXCLUSION_STOP = {
    id: 'svc-excl-1',
    visit_id: null,
    customer_id: 'cust-1',
    property_id: 'prop-1',
    technician_id: 'tech-adam',
    service_type: 'Rodent Exclusion',
    window_start: '13:00',
    window_end: '15:00',
    startMin: 13 * 60,
    endMin: 15 * 60,
    estimated_duration_minutes: 120,
    route_order: 2,
    service_address_line1: '100 Palm Ave',
    service_address_city: 'Sarasota',
    service_address_zip: '34236',
    lat: HOME_GEO.lat,
    lng: HOME_GEO.lng,
    geo: HOME_GEO,
  };
  const EARLY_STOP = {
    id: 'svc-early-1',
    visit_id: null,
    customer_id: 'cust-early',
    property_id: 'prop-early',
    technician_id: 'tech-adam',
    service_type: 'General Pest Control',
    window_start: '09:00',
    window_end: '10:00',
    startMin: 9 * 60,
    endMin: 10 * 60,
    estimated_duration_minutes: 30,
    route_order: 1,
    service_address_line1: '200 Bay Rd',
    service_address_city: 'Sarasota',
    service_address_zip: '34236',
    lat: OTHER_GEO.lat,
    lng: OTHER_GEO.lng,
    geo: OTHER_GEO,
  };
  const LATE_STOP = {
    id: 'svc-late-1',
    visit_id: null,
    customer_id: 'cust-late',
    property_id: 'prop-late',
    technician_id: 'tech-adam',
    service_type: 'General Pest Control',
    window_start: '15:00',
    window_end: '16:00',
    startMin: 15 * 60,
    endMin: 16 * 60,
    estimated_duration_minutes: 30,
    route_order: 3,
    service_address_line1: '300 Gulf Blvd',
    service_address_city: 'Sarasota',
    service_address_zip: '34236',
    lat: OTHER_GEO.lat,
    lng: OTHER_GEO.lng,
    geo: OTHER_GEO,
  };

  test('rankCandidates prefers exact same-start-hour co-visit over different-hour adjacent slot on saving ties', () => {
    const current = makePlacement({ is_current: true, date: '2027-01-25', detour_minutes: 10, same_tech_co_visit: false });
    const diffHour = makePlacement({
      date: '2027-01-28', start_time: '11:00', detour_minutes: 0, same_tech_co_visit: true, adjacent_same_tech_co_visit: true, same_hour_co_visit: false,
    });
    const sameHour = makePlacement({
      date: '2027-01-28', start_time: '13:00', detour_minutes: 0, same_tech_co_visit: true, adjacent_same_tech_co_visit: true, same_hour_co_visit: true, co_visit_same_hour: true,
    });
    const ranked = rankCandidates({
      service: BASE_SERVICE,
      current,
      currentScore: scoreAppointmentPlacement(current, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }),
      scored: [
        { cand: diffHour, sc: scoreAppointmentPlacement(diffHour, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }) },
        { cand: sameHour, sc: scoreAppointmentPlacement(sameHour, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }) },
      ],
      threshold: 15,
      config: CONFIG,
    });
    expect(ranked.qualifies).toBe(true);
    expect(ranked.best.start_time).toBe('13:00');
    expect(ranked.best.co_visit_pairing_required).toBe(true);
    expect(ranked.best.co_visit_same_hour_required).toBe(true);
  });

  test('evaluateSlotOccupancy admits 120m Exclusion + 30m Lawn at 13:00 even with GATE_SHARED_ARRIVAL_WINDOWS shadow and enforces arrival margins, blocks, return cutoff, and non-partner clashes', () => {
    const prevShared = process.env.GATE_SHARED_ARRIVAL_WINDOWS;
    process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'shadow';
    try {
      const lawnService = { ...BASE_SERVICE, id: 'svc-lawn-move', service_type: 'Lawn Care Service', estimated_duration_minutes: 30, visit_id: null };
      const placement = { windows: [{ start: '13:00', end: '13:30' }] };
      const occupied = [{ id: 'svc-excl-1', technician_id: 'tech-adam', customer_id: 'cust-1', visit_id: null, startMin: 13 * 60, endMin: 15 * 60 }];
      const baseCtx = {
        service: lawnService,
        geo: HOME_GEO,
        cand: { technician_id: 'tech-adam', date: '2027-01-28', start_time: '13:00', end_time: '13:30' },
        dayStopList: [EARLY_STOP, EXCLUSION_STOP, LATE_STOP],
        coVisitPairingEnabled: true,
        home: HOME_GEO,
        departureMin: 8 * 60,
        role: 'admin',
        shift: null,
        blockedIntervals: [],
      };

      // Clean >60m same-premise co-visit (120m + 30m = 150m; arrives at 15:00 stop ~15:45 <= 16:45) -> ADMITTED with adjacent route order!
      const ok = evaluateSlotOccupancy(placement, occupied, baseCtx);
      expect(ok.taken).toBe(false);
      expect(ok.coVisitSameHour).toBe(true);
      expect(ok.routeOrderIds).toEqual(['svc-early-1', 'svc-excl-1', '__candidate__', 'svc-late-1']);

      // scoreOnSharedModel uses that certified route order to stay adjacent to Exclusion on the numbered day!
      const scored = scoreOnSharedModel(
        lawnService,
        HOME_GEO,
        { ...baseCtx.cand, co_visit_same_hour: true, route_order_ids: ok.routeOrderIds },
        baseCtx.dayStopList,
        [],
        { targets: [] },
        HOME_GEO,
      );
      expect(scored.detour_minutes).toBe(0);
      expect(scored.same_tech_co_visit).toBe(true);
      expect(scored.adjacent_same_tech_co_visit).toBe(true);
      expect(scored.same_hour_co_visit).toBe(true);

      // Tight downstream stop (14:00–16:00 deadline 15:45; 13:00 + 150m = 15:30 + drive to far stop > 15:45) -> REJECTED!
      const farTightStop = { ...LATE_STOP, window_start: '14:00', window_end: '15:00', startMin: 14 * 60, endMin: 15 * 60, lat: 27.60, lng: -82.40, geo: { lat: 27.60, lng: -82.40 } };
      const tight = evaluateSlotOccupancy(placement, occupied, { ...baseCtx, dayStopList: [EARLY_STOP, EXCLUSION_STOP, farTightStop] });
      expect(tight.taken).toBe(true);

      // Hired technician with shift ending 16:00: 13:00 + 150m + 30m work + drive home > 16:00 -> REJECTED!
      const pastShift = evaluateSlotOccupancy(placement, occupied, { ...baseCtx, role: 'technician', shift: { startMin: 8 * 60, endMin: 16 * 60 } });
      expect(pastShift.taken).toBe(true);

      // Schedule block colliding with extended stay (15:00–16:00 block) -> REJECTED!
      const blocked = evaluateSlotOccupancy(placement, occupied, {
        ...baseCtx, dayStopList: [EARLY_STOP, EXCLUSION_STOP], blockedIntervals: [{ startMin: 15 * 60, endMin: 16 * 60 }],
      });
      expect(blocked.taken).toBe(true);

      // Unrelated customer or second property or interview in the same hour -> REJECTED!
      const otherPropStop = { ...EXCLUSION_STOP, property_id: 'prop-2', service_address_line1: '999 Oak Rd' };
      expect(evaluateSlotOccupancy(placement, occupied, { ...baseCtx, dayStopList: [EARLY_STOP, otherPropStop] }).taken).toBe(true);
      expect(evaluateSlotOccupancy(placement, [...occupied, { id: 'int-1', _interview: true, startMin: 13 * 60, endMin: 14 * 60 }], baseCtx).taken).toBe(true);
    } finally {
      if (prevShared === undefined) delete process.env.GATE_SHARED_ARRIVAL_WINDOWS;
      else process.env.GATE_SHARED_ARRIVAL_WINDOWS = prevShared;
    }
  });

  test('isSamePremiseSameHourPartner and isCoVisitSameHourMoveAllowed enforce strict premise, start-time, and writer boundaries', () => {
    const lawnCand = {
      ...BASE_SERVICE,
      id: 'svc-lawn-2',
      visit_id: null,
      technician_id: 'tech-adam',
      window_start: '13:00',
      window_end: '13:30',
      lat: HOME_GEO.lat,
      lng: HOME_GEO.lng,
    };
    expect(isSamePremiseSameHourPartner(lawnCand, EXCLUSION_STOP, 'tech-adam')).toBe(true);
    // Reject off-hour legacy starts (e.g. 13:30): auto-dispatch stays strictly on the hourly grid.
    expect(isSamePremiseSameHourPartner({ ...lawnCand, window_start: '13:30' }, { ...EXCLUSION_STOP, window_start: '13:30' }, 'tech-adam')).toBe(false);
    expect(isSamePremiseSameHourPartner(lawnCand, { ...EXCLUSION_STOP, window_start: '14:00' }, 'tech-adam')).toBe(false);
    expect(isSamePremiseSameHourPartner(lawnCand, { ...EXCLUSION_STOP, property_id: 'prop-2' }, 'tech-adam')).toBe(false);
    expect(isSamePremiseSameHourPartner(lawnCand, { ...EXCLUSION_STOP, technician_id: 'tech-2' }, 'tech-adam')).toBe(false);
    expect(isSamePremiseSameHourPartner(lawnCand, { ...EXCLUSION_STOP, visit_id: 'v-1' }, 'tech-adam')).toBe(false);

    const prevGate = process.env.GATE_AUTO_DISPATCH_CO_VISIT_PAIRING;
    try {
      process.env.GATE_AUTO_DISPATCH_CO_VISIT_PAIRING = 'true';
      expect(isCoVisitSameHourMoveAllowed({ initiatedBy: 'auto_dispatch', options: {}, service: lawnCand, keptTechId: 'tech-adam', overlapAdvisory: false })).toBe(true);
      expect(isCoVisitSameHourMoveAllowed({ initiatedBy: 'customer', options: {}, service: lawnCand, keptTechId: 'tech-adam', overlapAdvisory: false })).toBe(false);
      expect(isCoVisitSameHourMoveAllowed({ initiatedBy: 'auto_dispatch', options: {}, service: { ...lawnCand, visit_id: 'v-1' }, keptTechId: 'tech-adam', overlapAdvisory: false })).toBe(false);
      process.env.GATE_AUTO_DISPATCH_CO_VISIT_PAIRING = 'false';
      expect(isCoVisitSameHourMoveAllowed({ initiatedBy: 'auto_dispatch', options: {}, service: lawnCand, keptTechId: 'tech-adam', overlapAdvisory: false })).toBe(false);
      expect(isCoVisitSameHourMoveAllowed({ initiatedBy: 'admin', options: { allowCoVisitSameHour: true }, service: lawnCand, keptTechId: 'tech-adam', overlapAdvisory: false })).toBe(true);
    } finally {
      if (prevGate === undefined) delete process.env.GATE_AUTO_DISPATCH_CO_VISIT_PAIRING;
      else process.env.GATE_AUTO_DISPATCH_CO_VISIT_PAIRING = prevGate;
    }
  });

  test('coVisitPartnerStartSlots emits Sunday partner start for Sunday-working tech and blocks non-Sunday work_days or dayRules=false', async () => {
    const prevSharedModel = process.env.GATE_AUTO_DISPATCH_SHARED_MODEL;
    const prevWorkDays = process.env.GATE_TECH_WORK_DAYS;
    process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = 'true';
    process.env.GATE_TECH_WORK_DAYS = 'true';
    try {
      const sundayPartnerRow = {
        id: 'svc-excl-sun',
        visit_id: null,
        customer_id: 'cust-1',
        property_id: 'prop-1',
        technician_id: 'tech-adam',
        scheduled_date: '2027-01-31', // Sunday
        window_start: '13:00',
        window_end: '15:00',
        estimated_duration_minutes: 120,
        status: 'confirmed',
        reservation_expires_at: null,
        service_type: 'Rodent Exclusion',
        service_address_line1: '100 Palm Ave',
        service_address_city: 'Sarasota',
        service_address_zip: '34236',
        svc_lat: HOME_GEO.lat,
        svc_lng: HOME_GEO.lng,
      };
      const monThuPartnerRow = { ...sundayPartnerRow, id: 'svc-excl-sun-2', technician_id: 'tech-2' };
      const makeDb = (partnerRows, techRows) => (table) => {
        const chain = {
          where: jest.fn(() => chain),
          whereNot: jest.fn(() => chain),
          whereBetween: jest.fn(() => chain),
          whereNull: jest.fn(() => chain),
          whereNotNull: jest.fn(() => chain),
          whereNotIn: jest.fn(() => chain),
          whereIn: jest.fn(() => chain),
          leftJoin: jest.fn(() => chain),
          orderBy: jest.fn(() => chain),
          select: jest.fn(async () => {
            if (table === 'scheduled_services') return partnerRows;
            if (table === 'technicians') return techRows;
            if (table === 'technician_absences') return [];
            if (table === 'blackout_dates' || table === 'company_blackout_dates') return [];
            return [];
          }),
          first: jest.fn(async () => null),
          pluck: jest.fn(async () => []),
        };
        return chain;
      };
      const adamTech = { id: 'tech-adam', name: 'Adam', work_days: [0, 3, 4, 5, 6] };
      const hiredTech = { id: 'tech-2', name: 'Tech 2', work_days: [1, 2, 3, 4] };
      const baseCtx = {
        db: makeDb([sundayPartnerRow, monThuPartnerRow], [adamTech, hiredTech]),
        coVisitPairingEnabled: true,
        dayRules: true,
        nowDate: new Date('2027-01-20T12:00:00Z'),
        shiftOf: () => null,
      };
      const svc = { ...BASE_SERVICE, technician_id: null, lat: HOME_GEO.lat, lng: HOME_GEO.lng };

      // Adam (works Sun) gets 13:00 Sunday slot; Tech 2 (Mon-Thu) is blocked by work_days!
      const slots = await coVisitPartnerStartSlots(svc, HOME_GEO, baseCtx, '2027-01-25', '2027-02-02', []);
      expect(slots).toHaveLength(1);
      expect(slots[0]).toMatchObject({ date: '2027-01-31', start_time: '13:00', end_time: '13:30', technician: { id: 'tech-adam', name: 'Adam' } });

      // Legacy off-hour partner start (13:30) is rejected outright — never copied or rounded.
      const offHourPartner = { ...sundayPartnerRow, id: 'svc-excl-half', window_start: '13:30', window_end: '15:30' };
      const offHourSlots = await coVisitPartnerStartSlots(
        svc, HOME_GEO, { ...baseCtx, db: makeDb([offHourPartner], [adamTech]) }, '2027-01-25', '2027-02-02', [],
      );
      expect(offHourSlots).toEqual([]);

      // When dayRules is false, Sunday partner slot is NOT emitted!
      const noSun = await coVisitPartnerStartSlots(svc, HOME_GEO, { ...baseCtx, dayRules: false }, '2027-01-25', '2027-02-02', []);
      expect(noSun).toEqual([]);
    } finally {
      if (prevSharedModel === undefined) delete process.env.GATE_AUTO_DISPATCH_SHARED_MODEL;
      else process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = prevSharedModel;
      if (prevWorkDays === undefined) delete process.env.GATE_TECH_WORK_DAYS;
      else process.env.GATE_TECH_WORK_DAYS = prevWorkDays;
    }
  });

  test('verifyTechDayCoVisitSameHour clears >60m same-premise co-visit and rejects non-partner or block-spilling clashes', async () => {
    const prevShared = process.env.GATE_SHARED_ARRIVAL_WINDOWS;
    process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'shadow';
    try {
      const makeDayConn = (stopRows, blockRows = [], role = 'admin') => {
        const fn = (table) => {
          const rows = table === 'scheduled_services' ? stopRows : (table === 'tech_schedule_blocks' ? blockRows : []);
          const chain = {
            where: jest.fn(() => chain),
            andWhere: jest.fn(() => chain),
            orWhere: jest.fn(() => chain),
            whereNot: jest.fn(() => chain),
            whereNotIn: jest.fn(() => chain),
            whereIn: jest.fn(() => chain),
            whereNull: jest.fn(() => chain),
            whereNotNull: jest.fn(() => chain),
            leftJoin: jest.fn(() => chain),
            orderBy: jest.fn(() => chain),
            select: jest.fn(() => chain),
            first: jest.fn(async () => (table === 'technicians' ? { role } : null)),
            then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject),
            catch: (reject) => Promise.resolve(rows).catch(reject),
          };
          return chain;
        };
        fn.raw = jest.fn((sql) => sql);
        return fn;
      };
      const lawnCand = {
        ...BASE_SERVICE,
        id: 'svc-lawn-commit',
        visit_id: null,
        technician_id: 'tech-adam',
        window_start: '13:00',
        window_end: '13:30',
        estimated_duration_minutes: 30,
        lat: HOME_GEO.lat,
        lng: HOME_GEO.lng,
      };
      const ok = await verifyTechDayCoVisitSameHour(
        makeDayConn([EARLY_STOP, EXCLUSION_STOP, LATE_STOP]),
        {
          dateStr: '2027-01-28',
          techId: 'tech-adam',
          candidateStop: lawnCand,
          candidateId: lawnCand.id,
          clashIds: ['svc-excl-1'],
          shift: null,
        },
      );
      expect(ok.fits).toBe(true);
      expect(ok.order).toEqual(['svc-early-1', 'svc-excl-1', 'svc-lawn-commit', 'svc-late-1']);

      // Unrelated stop in clashIds fails closed!
      const badClash = await verifyTechDayCoVisitSameHour(
        makeDayConn([EARLY_STOP, EXCLUSION_STOP, LATE_STOP]),
        {
          dateStr: '2027-01-28',
          techId: 'tech-adam',
          candidateStop: lawnCand,
          candidateId: lawnCand.id,
          clashIds: ['svc-excl-1', 'svc-late-1'],
          shift: null,
        },
      );
      expect(badClash.fits).toBe(false);
      expect(badClash.reason).toBe('non_covisit_clash');

      // Block spilling at 15:00-16:00 fails closed!
      const badBlock = await verifyTechDayCoVisitSameHour(
        makeDayConn([EARLY_STOP, EXCLUSION_STOP], [{ start_time: '15:00', end_time: '16:00' }]),
        {
          dateStr: '2027-01-28',
          techId: 'tech-adam',
          candidateStop: lawnCand,
          candidateId: lawnCand.id,
          clashIds: ['svc-excl-1'],
          shift: null,
        },
      );
      expect(badBlock.fits).toBe(false);
      expect(badBlock.reason).toBe('blocked_interval_overlap');
    } finally {
      if (prevShared === undefined) delete process.env.GATE_SHARED_ARRIVAL_WINDOWS;
      else process.env.GATE_SHARED_ARRIVAL_WINDOWS = prevShared;
    }
  });
});


