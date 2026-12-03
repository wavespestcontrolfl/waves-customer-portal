/**
 * Auto-dispatch nearby multi-property pairing (owner 2026-12-02).
 *
 * Pairs two visits belonging to the SAME customer at DIFFERENT properties within
 * 2.0 miles worked by the SAME technician onto consecutive hours of the same day
 * while keeping separate stops, separate hours, real Google road confirmation,
 * and anti-oscillation once paired.
 */
const { _internals: candidateInternals } = require('../services/auto-dispatch/candidate-slots');
const { haversine } = require('../services/auto-dispatch/geo');
const { scoreAppointmentPlacement } = require('../services/auto-dispatch/scoring');
const {
  rankCandidates,
  nearbyMultiPropertyPairingOk,
  breaksNearbyMultiProperty,
} = require('../services/auto-dispatch/move-rules');
const { confirmOnRoads, ROAD_LEGS } = require('../services/auto-dispatch/road-check');
const { isNearbyMultiPropertyPairingEnabled } = require('../services/auto-dispatch/config');
const {
  assertNearbyMultiPropertyPartnerActive,
  assertAnyDestinationPartnerActive,
  assertDoesNotBreakSourceCoVisit,
} = require('../services/auto-dispatch/apply');
const { _internals: { minutesRuleNote, noMoveReason, recordPassOneNoChange } } = require('../services/auto-dispatch');
const fullDayRepack = require('../services/auto-dispatch/full-day-repack');

const {
  NEARBY_MULTI_PROPERTY_MAX_MILES,
  attributablePropertyGeo,
  rowToDayStop,
  isNearbyMultiPropertyPartner,
  hasNearbyMultiProperty,
  hasAdjacentNearbyMultiProperty,
  scoreOnSharedModel,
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
  nearbyMultiPropertyPairingEnabled: true,
};

// Strictly fictional synthetic coordinates (~0.20 mi and ~0.01 mi test distances)
const HOME_A_GEO = { lat: 27.3364, lng: -82.5307 };
const HOME_B_GEO = { lat: 27.3390, lng: -82.5320 }; // ~0.20 mi
const VERY_CLOSE_GEO = { lat: 27.33655, lng: -82.5307 }; // ~0.01 mi
const FAR_GEO = { lat: 27.45, lng: -82.40 }; // > 8 mi away

const SERVICE_HOME_A = {
  id: 'svc-home-a',
  customer_id: 'cust-synth-1',
  property_id: 'prop-synth-a',
  technician_id: 'tech-adam',
  service_type: 'Quarterly Pest Control Service',
  scheduled_date: '2027-01-25',
  window_start: '11:00',
  window_end: '12:00',
  estimated_duration_minutes: 45,
  service_address_line1: '100 Oak Lane',
  service_address_city: 'Sarasota',
  service_address_zip: '34236',
  lat: HOME_A_GEO.lat,
  lng: HOME_A_GEO.lng,
  auto_dispatch_change_count: 0,
};

const PARTNER_HOME_B = {
  id: 'svc-home-b',
  customer_id: 'cust-synth-1',
  property_id: 'prop-synth-b',
  technician_id: 'tech-adam',
  service_type: 'Quarterly Pest Control Service',
  window_start: '14:00',
  window_end: '15:00',
  startMin: 14 * 60,
  endMin: 15 * 60,
  estimated_duration_minutes: 45,
  service_address_line1: '200 Maple Court',
  service_address_city: 'Sarasota',
  service_address_zip: '34236',
  geo: HOME_B_GEO,
  lat: HOME_B_GEO.lat,
  lng: HOME_B_GEO.lng,
};

function makePlacement(overrides = {}) {
  return {
    is_current: false,
    date: '2027-01-28',
    start_time: '15:00',
    technician_id: 'tech-adam',
    detour_minutes: 2,
    stops_that_day: 5,
    route_minutes: 260,
    same_area_share: 0.5,
    capability_level: 'qualified',
    same_tech_co_visit: false,
    nearby_multi_property: false,
    adjacent_nearby_multi_property: false,
    ...overrides,
  };
}

describe('nearby multi-property detection (<= 2.0 miles)', () => {
  test('matches distinct properties of same customer/tech within 2.0 mi and rejects > 2.0 mi, same property, or unknown premise', () => {
    expect(NEARBY_MULTI_PROPERTY_MAX_MILES).toBe(2.0);
    expect(haversine(HOME_A_GEO.lat, HOME_A_GEO.lng, HOME_B_GEO.lat, HOME_B_GEO.lng)).toBeLessThan(0.3);
    expect(isNearbyMultiPropertyPartner(SERVICE_HOME_A, 'tech-adam', PARTNER_HOME_B)).toBe(true);
    expect(hasNearbyMultiProperty(SERVICE_HOME_A, 'tech-adam', [PARTNER_HOME_B])).toBe(true);

    const veryClosePartner = { ...PARTNER_HOME_B, property_id: 'prop-synth-c', geo: VERY_CLOSE_GEO, lat: VERY_CLOSE_GEO.lat, lng: VERY_CLOSE_GEO.lng };
    expect(isNearbyMultiPropertyPartner(SERVICE_HOME_A, 'tech-adam', veryClosePartner)).toBe(true);

    // Just over 2.0 miles north of HOME_A_GEO (~2.02 mi)
    const justTooFarGeo = { lat: HOME_A_GEO.lat + 0.0293, lng: HOME_A_GEO.lng };
    expect(haversine(HOME_A_GEO.lat, HOME_A_GEO.lng, justTooFarGeo.lat, justTooFarGeo.lng)).toBeGreaterThan(2.0);
    expect(isNearbyMultiPropertyPartner(SERVICE_HOME_A, 'tech-adam', { ...PARTNER_HOME_B, geo: justTooFarGeo, lat: justTooFarGeo.lat, lng: justTooFarGeo.lng })).toBe(false);

    // Exactly inside boundary (~1.99 mi)
    const justInsideGeo = { lat: HOME_A_GEO.lat + 0.0288, lng: HOME_A_GEO.lng };
    expect(haversine(HOME_A_GEO.lat, HOME_A_GEO.lng, justInsideGeo.lat, justInsideGeo.lng)).toBeLessThanOrEqual(2.0);
    expect(isNearbyMultiPropertyPartner(SERVICE_HOME_A, 'tech-adam', { ...PARTNER_HOME_B, geo: justInsideGeo, lat: justInsideGeo.lat, lng: justInsideGeo.lng })).toBe(true);

    // Legacy rows without property_id and without street addresses must NOT qualify as distinct premises
    expect(isNearbyMultiPropertyPartner(
      { ...SERVICE_HOME_A, property_id: null, service_address_line1: null },
      'tech-adam',
      { ...PARTNER_HOME_B, property_id: null, service_address_line1: null },
    )).toBe(false);

    // When property_id is missing on either side and one visit lacks a stamped service address,
    // never substitute customer_address_line1 to make two visits at the same secondary home look distinct
    expect(isNearbyMultiPropertyPartner(
      {
        ...PARTNER_HOME_B,
        id: 'svc-sec-unstamped',
        property_id: null,
        service_address_line1: null,
        customer_address_line1: '100 Oak Lane',
      },
      'tech-adam',
      { ...PARTNER_HOME_B, property_id: null },
    )).toBe(false);

    // Different address strings without property_id DO qualify
    expect(isNearbyMultiPropertyPartner(
      { ...SERVICE_HOME_A, property_id: null },
      'tech-adam',
      { ...PARTNER_HOME_B, property_id: null },
    )).toBe(true);

    // Same property is handled by same-premise co-visit, never nearby multi-property
    expect(isNearbyMultiPropertyPartner(SERVICE_HOME_A, 'tech-adam', { ...PARTNER_HOME_B, property_id: 'prop-synth-a' })).toBe(false);
    // Diff tech, diff customer, unassigned, or missing geo are rejected
    expect(isNearbyMultiPropertyPartner(SERVICE_HOME_A, 'tech-adam', { ...PARTNER_HOME_B, technician_id: 'tech-2' })).toBe(false);
    expect(isNearbyMultiPropertyPartner(SERVICE_HOME_A, 'tech-adam', { ...PARTNER_HOME_B, technician_id: null })).toBe(false);
    expect(isNearbyMultiPropertyPartner(SERVICE_HOME_A, 'tech-adam', { ...PARTNER_HOME_B, customer_id: 'cust-other' })).toBe(false);
    // Un-geocoded & unstamped distinct property_id visits sharing primary customer coords must NOT measure 0.00 mi!
    const unstampedPropA = {
      id: 'svc-unattrib-a',
      customer_id: 'cust-synth-1',
      property_id: 'prop-unattrib-a',
      technician_id: 'tech-adam',
      window_start: '14:00',
      estimated_duration_minutes: 45,
      svc_lat: null,
      svc_lng: null,
      service_address_line1: null,
      customer_address_line1: '100 Oak Lane',
      customer_city: 'Sarasota',
      customer_state: 'FL',
      customer_zip: '34236',
      customer_latitude: HOME_A_GEO.lat,
      customer_longitude: HOME_A_GEO.lng,
    };
    const unstampedPropB = rowToDayStop({
      ...unstampedPropA,
      id: 'svc-unattrib-b',
      property_id: 'prop-unattrib-b',
    });
    expect(attributablePropertyGeo(unstampedPropA)).toBeNull();
    expect(attributablePropertyGeo(unstampedPropB)).toBeNull();
    expect(isNearbyMultiPropertyPartner(unstampedPropA, 'tech-adam', unstampedPropB)).toBe(false);
    // Even if PARTNER_HOME_B has real coords, unstampedPropA still cannot borrow primary customer coords without stamped street
    expect(isNearbyMultiPropertyPartner(unstampedPropA, 'tech-adam', PARTNER_HOME_B)).toBe(false);
    // Stamped primary-address visit matching customer primary coords DOES attribute and pair with geocoded secondary property
    const stampedPrimary = {
      ...unstampedPropA,
      id: 'svc-stamped-primary',
      property_id: 'prop-synth-a',
      service_address_line1: '100 Oak Lane',
      service_address_city: 'Sarasota',
      service_address_zip: '34236',
    };
    expect(attributablePropertyGeo(stampedPrimary)).toEqual(HOME_A_GEO);
    expect(isNearbyMultiPropertyPartner(stampedPrimary, 'tech-adam', PARTNER_HOME_B)).toBe(true);
    expect(isNearbyMultiPropertyPartner({ ...SERVICE_HOME_A, lat: null, lng: null }, 'tech-adam', PARTNER_HOME_B)).toBe(false);

    // Two different units (Apt 1 vs Apt 2) on the SAME street address with no service coords:
    // customer primary coords belong ONLY to Apt 1 (matching customer_address_line2), never Apt 2!
    const unit1 = {
      ...stampedPrimary,
      id: 'svc-unit-1',
      property_id: 'prop-unit-1',
      service_address_line2: 'Apt 1',
      customer_address_line2: 'Apt 1',
    };
    const unit2 = rowToDayStop({
      ...unit1,
      id: 'svc-unit-2',
      property_id: 'prop-unit-2',
      service_address_line2: 'Apt 2',
    });
    expect(attributablePropertyGeo(unit1)).toEqual(HOME_A_GEO);
    expect(attributablePropertyGeo(unit2)).toBeNull();
    expect(isNearbyMultiPropertyPartner(unit1, 'tech-adam', unit2)).toBe(false);

    // Embedded inline units in street line1 with empty line2 fields (e.g. "100 Oak Lane Apt 1" vs "Apt 2")
    const inlineUnit1 = {
      ...unstampedPropA,
      id: 'svc-inline-1',
      property_id: 'prop-inline-1',
      service_address_line1: '100 Oak Lane Apt 1',
      service_address_line2: null,
      customer_address_line1: '100 Oak Lane Apt 1',
      customer_address_line2: null,
    };
    const inlineUnit2 = rowToDayStop({
      ...inlineUnit1,
      id: 'svc-inline-2',
      property_id: 'prop-inline-2',
      service_address_line1: '100 Oak Lane Apt 2',
    });
    expect(attributablePropertyGeo(inlineUnit1)).toEqual(HOME_A_GEO);
    expect(attributablePropertyGeo(inlineUnit2)).toBeNull();
    expect(isNearbyMultiPropertyPartner(inlineUnit1, 'tech-adam', inlineUnit2)).toBe(false);

    // Partial service pin (only lat without lng, or vice versa) must NOT fall back to customer primary coords
    const partialSvcLat = {
      ...stampedPrimary,
      id: 'svc-partial-lat',
      svc_lat: FAR_GEO.lat,
      svc_lng: null,
    };
    const partialRawLng = {
      ...SERVICE_HOME_A,
      id: 'svc-partial-lng',
      lat: null,
      lng: FAR_GEO.lng,
      customer_address_line1: '100 Oak Lane',
      customer_latitude: HOME_A_GEO.lat,
      customer_longitude: HOME_A_GEO.lng,
    };
    expect(attributablePropertyGeo(partialSvcLat)).toBeNull();
    expect(attributablePropertyGeo(partialRawLng)).toBeNull();
    expect(isNearbyMultiPropertyPartner(partialSvcLat, 'tech-adam', PARTNER_HOME_B)).toBe(false);
    expect(isNearbyMultiPropertyPartner(partialRawLng, 'tech-adam', PARTNER_HOME_B)).toBe(false);

    // Conflicting stamp ("100 Oak Lane Apt 2" + line2 "Apt 1" vs customer in "Apt 1") must also be rejected
    const conflictingStamp = {
      ...unit1,
      id: 'svc-conflict-stamp',
      property_id: 'prop-conflict-stamp',
      service_address_line1: '100 Oak Lane Apt 2',
      service_address_line2: 'Apt 1',
    };
    expect(attributablePropertyGeo(conflictingStamp)).toBeNull();
    expect(isNearbyMultiPropertyPartner(unit1, 'tech-adam', conflictingStamp)).toBe(false);

    // Adjacent-pair scoring and apply.js guards also reject un-geocoded/unstamped property visits sharing primary coords
    const unattribCand = { date: '2027-01-28', start_time: '15:00', technician_id: 'tech-adam', route_order_ids: [unstampedPropB.id, '__candidate__'] };
    const unattribScored = scoreOnSharedModel(unstampedPropA, HOME_A_GEO, unattribCand, [{ ...unstampedPropB, technician_id: 'tech-adam' }], [], { targets: [] });
    expect(unattribScored.nearby_multi_property).toBe(false);
    expect(unattribScored.adjacent_nearby_multi_property).toBe(false);
  });

  test('requires both adjacent route stop order AND consecutive appointment hours (60m apart, rejects empty-hour gaps)', () => {
    const midStop = { id: 'svc-mid', customer_id: 'cust-mid', technician_id: 'tech-adam', geo: FAR_GEO, startMin: 12 * 60, window_start: '12:00' };
    const partner09 = { ...PARTNER_HOME_B, id: 'svc-home-b-09', window_start: '09:00', startMin: 9 * 60 };

    // Adjacent in stop order AND 14:00 -> 15:00 (60m apart) => true
    const candAdjacent = { date: '2027-01-28', start_time: '15:00', technician_id: 'tech-adam', route_order_ids: ['svc-mid', 'svc-home-b', '__candidate__'] };
    const adjacentScored = scoreOnSharedModel(SERVICE_HOME_A, HOME_A_GEO, candAdjacent, [midStop, PARTNER_HOME_B], [], { targets: [] });
    expect(adjacentScored.nearby_multi_property).toBe(true);
    expect(adjacentScored.adjacent_nearby_multi_property).toBe(true);
    expect(adjacentScored.same_tech_co_visit).toBe(false);
    expect(adjacentScored.same_hour_co_visit).toBe(false);

    // Adjacent in stop order, but 09:00 vs 15:00 empty 6-hour gap => false!
    const candEmptyGap = { date: '2027-01-28', start_time: '15:00', technician_id: 'tech-adam', route_order_ids: ['svc-home-b-09', '__candidate__'] };
    const gapScored = scoreOnSharedModel(SERVICE_HOME_A, HOME_A_GEO, candEmptyGap, [partner09], [], { targets: [] });
    expect(gapScored.nearby_multi_property).toBe(true);
    expect(gapScored.adjacent_nearby_multi_property).toBe(false);

    // Intervening unrelated stop in route order (even when hours are 14:00 vs 15:00) => false
    const midAt14 = { ...midStop, id: 'svc-mid-14', window_start: '14:00', startMin: 14 * 60 };
    const candIntervening = { date: '2027-01-28', start_time: '15:00', technician_id: 'tech-adam', route_order_ids: ['svc-home-b', 'svc-mid-14', '__candidate__'] };
    const nonAdjScored = scoreOnSharedModel(SERVICE_HOME_A, HOME_A_GEO, candIntervening, [PARTNER_HOME_B, midAt14], [], { targets: [] });
    expect(nonAdjScored.nearby_multi_property).toBe(true);
    expect(nonAdjScored.adjacent_nearby_multi_property).toBe(false);

    const candScore = scoreAppointmentPlacement(adjacentScored, PREFS_OPEN, { currentTechnicianId: 'tech-adam' });
    expect(candScore.reason_codes).toContain('PAIRED_NEARBY_MULTI_PROPERTY');
    const curScore = scoreAppointmentPlacement({ ...adjacentScored, is_current: true }, PREFS_OPEN, { currentTechnicianId: 'tech-adam' });
    expect(curScore.reason_codes).not.toContain('PAIRED_NEARBY_MULTI_PROPERTY');

    expect(hasAdjacentNearbyMultiProperty(SERVICE_HOME_A, 'tech-adam', [partner09], { id: SERVICE_HOME_A.id, geo: HOME_A_GEO, startMin: 15 * 60 })).toBe(false);
  });
});

describe('move-rules nearby multi-property pairing, tie-breaks, and anti-oscillation', () => {
  test('pulls an unpaired home onto an adjacent sister-home day below the 6-min floor and 15-pt bar when GATE_AUTO_DISPATCH_NEARBY_MULTI_PROPERTY & road checks are enabled', () => {
    const prevGate = process.env.GATE_AUTO_DISPATCH_NEARBY_MULTI_PROPERTY;
    try {
      delete process.env.GATE_AUTO_DISPATCH_NEARBY_MULTI_PROPERTY;
      expect(isNearbyMultiPropertyPairingEnabled()).toBe(false);
      for (const nonStrict of ['1', 'on', 'TRUE', 'yes']) {
        process.env.GATE_AUTO_DISPATCH_NEARBY_MULTI_PROPERTY = nonStrict;
        expect(isNearbyMultiPropertyPairingEnabled()).toBe(false);
      }
      process.env.GATE_AUTO_DISPATCH_NEARBY_MULTI_PROPERTY = 'true';
      expect(isNearbyMultiPropertyPairingEnabled()).toBe(true);
    } finally {
      if (prevGate === undefined) delete process.env.GATE_AUTO_DISPATCH_NEARBY_MULTI_PROPERTY;
      else process.env.GATE_AUTO_DISPATCH_NEARBY_MULTI_PROPERTY = prevGate;
    }

    const current = makePlacement({ is_current: true, date: '2027-01-25', detour_minutes: 4 });
    const cand = makePlacement({ date: '2027-01-28', detour_minutes: 2, nearby_multi_property: true, adjacent_nearby_multi_property: true });
    const curScore = scoreAppointmentPlacement(current, PREFS_OPEN, { currentTechnicianId: 'tech-adam' });
    const candScore = scoreAppointmentPlacement(cand, PREFS_OPEN, { currentTechnicianId: 'tech-adam' });

    const rankedOff = rankCandidates({ service: SERVICE_HOME_A, current, currentScore: curScore, scored: [{ cand, sc: candScore }], threshold: 15, config: { ...CONFIG, nearbyMultiPropertyPairingEnabled: false } });
    expect(rankedOff.qualifies).toBe(false);

    const rankedNoRoad = rankCandidates({ service: SERVICE_HOME_A, current, currentScore: curScore, scored: [{ cand, sc: candScore }], threshold: 15, config: { ...CONFIG, roadCheckEnabled: false } });
    expect(rankedNoRoad.qualifies).toBe(false);

    const rankedZeroFloor = rankCandidates({ service: SERVICE_HOME_A, current, currentScore: curScore, scored: [{ cand, sc: candScore }], threshold: 15, config: { ...CONFIG, minDayMoveDriveSavingMinutes: 0 } });
    expect(rankedZeroFloor.qualifies).toBe(false);

    const ranked = rankCandidates({ service: SERVICE_HOME_A, current, currentScore: curScore, scored: [{ cand, sc: candScore }], threshold: 15, config: CONFIG });
    expect(ranked.qualifies).toBe(true);
    expect(ranked.byNearbyMultiProperty).toBe(true);
    expect(ranked.best.nearby_multi_property_pairing_required).toBe(true);
    expect(ranked.best.nearby_multi_property_adjacency_required).toBe(true);
    expect(ranked.best.nearby_multi_property_pairing_applied).toBe(true);
    expect(ranked.best.co_visit_pairing_required).toBeUndefined();
  });

  test('enforces dayRules for Sunday, allows busier-day workload, and blocks non-adjacent, added detour, pref/tech regression, and grouped visits', () => {
    const current = makePlacement({ is_current: true, date: '2027-01-25', detour_minutes: 4 });
    const cand = makePlacement({ date: '2027-01-28', detour_minutes: 2, nearby_multi_property: true, adjacent_nearby_multi_property: true });
    const curSc = { customer_preference_score: 25, default_time_score: 0, dry_time_score: 0, technician_score: 15, workload_score: 10 };
    const goodSc = { ...curSc, workload_score: 2 };

    expect(nearbyMultiPropertyPairingOk({ service: SERVICE_HOME_A, current, cand, currentScore: curSc, candScore: goodSc, config: CONFIG })).toBe(true);
    expect(nearbyMultiPropertyPairingOk({ service: SERVICE_HOME_A, current, cand: { ...cand, date: '2027-01-31' }, currentScore: curSc, candScore: goodSc, config: CONFIG })).toBe(false);
    expect(nearbyMultiPropertyPairingOk({ service: SERVICE_HOME_A, current, cand: { ...cand, date: '2027-01-31' }, currentScore: curSc, candScore: goodSc, config: { ...CONFIG, dayRules: true } })).toBe(true);
    expect(nearbyMultiPropertyPairingOk({ service: SERVICE_HOME_A, current, cand: { ...cand, adjacent_nearby_multi_property: false }, currentScore: curSc, candScore: goodSc, config: CONFIG })).toBe(false);
    expect(nearbyMultiPropertyPairingOk({ service: SERVICE_HOME_A, current, cand: { ...cand, detour_minutes: 5 }, currentScore: curSc, candScore: goodSc, config: CONFIG })).toBe(false);
    expect(nearbyMultiPropertyPairingOk({ service: SERVICE_HOME_A, current, cand: { ...cand, detour_minutes: Number.NaN }, currentScore: curSc, candScore: goodSc, config: CONFIG })).toBe(false);
    expect(nearbyMultiPropertyPairingOk({ service: SERVICE_HOME_A, current, cand, currentScore: curSc, candScore: { ...goodSc, customer_preference_score: 12.5 }, config: CONFIG })).toBe(false);
    expect(nearbyMultiPropertyPairingOk({ service: SERVICE_HOME_A, current, cand, currentScore: curSc, candScore: { ...goodSc, technician_score: 9.75 }, config: CONFIG })).toBe(false);
    expect(nearbyMultiPropertyPairingOk({ service: SERVICE_HOME_A, current: { ...current, grouped: true }, cand, currentScore: curSc, candScore: goodSc, config: CONFIG })).toBe(false);
  });

  test('anti-oscillation protects paired nearby homes, and marks co_visit_pairing_required when moving a nearby pair onto a same-premise day', () => {
    const current = makePlacement({ is_current: true, date: '2027-01-28', detour_minutes: 20, nearby_multi_property: true });
    const unpaired = makePlacement({ date: '2027-01-29', detour_minutes: 0, same_area_share: 1.0, nearby_multi_property: false });
    const curScore = scoreAppointmentPlacement(current, PREFS_OPEN, { currentTechnicianId: 'tech-adam' });
    const unpScore = scoreAppointmentPlacement(unpaired, PREFS_OPEN, { currentTechnicianId: 'tech-adam' });

    expect(breaksNearbyMultiProperty({ current, cand: unpaired })).toBe(true);
    const blocked = rankCandidates({ service: SERVICE_HOME_A, current, currentScore: curScore, scored: [{ cand: unpaired, sc: unpScore }], threshold: 15, config: CONFIG });
    expect(blocked.qualifies).toBe(false);
    expect(blocked.pairProtected).toBe(true);
    expect(blocked.pairProtectedReason).toBe('nearby_multi_property');
    expect(noMoveReason(blocked).reason_code).toBe('NEARBY_MULTI_PROPERTY_PAIR_KEPT');

    const anotherPaired = makePlacement({ date: '2027-01-29', detour_minutes: 0, same_area_share: 1.0, nearby_multi_property: true });
    const pairedOk = rankCandidates({ service: SERVICE_HOME_A, current, currentScore: curScore, scored: [{ cand: anotherPaired, sc: scoreAppointmentPlacement(anotherPaired, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }) }], threshold: 15, config: CONFIG });
    expect(pairedOk.qualifies).toBe(true);
    expect(pairedOk.best.nearby_multi_property_pairing_required).toBe(true);

    const samePremiseDest = makePlacement({ date: '2027-01-29', detour_minutes: 0, same_area_share: 1.0, same_tech_co_visit: true });
    const crossPairOk = rankCandidates({ service: SERVICE_HOME_A, current, currentScore: curScore, scored: [{ cand: samePremiseDest, sc: scoreAppointmentPlacement(samePremiseDest, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }) }], threshold: 15, config: CONFIG });
    expect(crossPairOk.qualifies).toBe(true);
    expect(crossPairOk.best.co_visit_pairing_required).toBe(true);

    // Moving a nearby-paired visit onto an ordinary qualifying day that has BOTH partner types requires EITHER partner at commit
    const dualDest = makePlacement({ date: '2027-01-29', detour_minutes: 0, same_area_share: 1.0, same_tech_co_visit: true, nearby_multi_property: true });
    const dualOk = rankCandidates({ service: SERVICE_HOME_A, current, currentScore: curScore, scored: [{ cand: dualDest, sc: scoreAppointmentPlacement(dualDest, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }) }], threshold: 15, config: CONFIG });
    expect(dualOk.qualifies).toBe(true);
    expect(dualOk.best.any_pairing_partner_required).toBe(true);
    expect(dualOk.best.co_visit_pairing_required).toBeUndefined();
    expect(dualOk.best.nearby_multi_property_pairing_required).toBeUndefined();

    // Moving a visit that has BOTH current partner types onto an ordinary day with BOTH partner types only requires the same-premise guard
    const bothCur = makePlacement({ is_current: true, date: '2027-01-28', detour_minutes: 20, same_tech_co_visit: true, nearby_multi_property: true });
    const bothDualOk = rankCandidates({ service: SERVICE_HOME_A, current: bothCur, currentScore: scoreAppointmentPlacement(bothCur, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }), scored: [{ cand: dualDest, sc: scoreAppointmentPlacement(dualDest, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }) }], threshold: 15, config: CONFIG });
    expect(bothDualOk.qualifies).toBe(true);
    expect(bothDualOk.best.co_visit_pairing_required).toBe(true);
    expect(bothDualOk.best.nearby_multi_property_pairing_required).toBeUndefined();
    expect(bothDualOk.best.any_pairing_partner_required).toBeUndefined();

    // Below-bar move relying on adjacent nearby pairing keeps the specific nearby adjacency requirement even if a non-adjacent same-tech stop exists
    const lowCur = makePlacement({ is_current: true, date: '2027-01-25', detour_minutes: 2 });
    const belowBarDual = makePlacement({ date: '2027-01-29', detour_minutes: 2, same_area_share: 0.9, same_tech_co_visit: true, adjacent_same_tech_co_visit: false, nearby_multi_property: true, adjacent_nearby_multi_property: true });
    const belowBarDualOk = rankCandidates({ service: SERVICE_HOME_A, current: lowCur, currentScore: scoreAppointmentPlacement(lowCur, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }), scored: [{ cand: belowBarDual, sc: scoreAppointmentPlacement(belowBarDual, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }) }], threshold: 15, config: CONFIG });
    expect(belowBarDualOk.qualifies).toBe(true);
    expect(belowBarDualOk.byNearbyMultiProperty).toBe(true);
    expect(belowBarDualOk.best.nearby_multi_property_pairing_required).toBe(true);
    expect(belowBarDualOk.best.nearby_multi_property_adjacency_required).toBe(true);
    expect(belowBarDualOk.best.any_pairing_partner_required).toBeUndefined();

    const forcedCur = { ...current, conflict: { kind: 'mowing_day', date: '2027-01-28' } };
    const forcedRanked = rankCandidates({ service: SERVICE_HOME_A, current: forcedCur, currentScore: curScore, scored: [{ cand: unpaired, sc: unpScore }], threshold: 15, config: CONFIG });
    expect(forcedRanked.qualifies).toBe(true);
    expect(forcedRanked.movesWithoutConflict).toBe(false);
  });

  test('tie-break prefers same-premise > nearby adjacent > nearby non-adjacent > unpaired on equal savings', () => {
    const current = makePlacement({ is_current: true, date: '2027-01-25', detour_minutes: 15 });
    const unpaired = makePlacement({ date: '2027-01-26', detour_minutes: 0 });
    const nearbyNonAdj = makePlacement({ date: '2027-01-27', detour_minutes: 0, nearby_multi_property: true, adjacent_nearby_multi_property: false });
    const nearbyAdj = makePlacement({ date: '2027-01-28', detour_minutes: 0, nearby_multi_property: true, adjacent_nearby_multi_property: true });
    const samePremise = makePlacement({ date: '2027-01-29', detour_minutes: 0, same_tech_co_visit: true });
    const curScore = scoreAppointmentPlacement(current, PREFS_OPEN, { currentTechnicianId: 'tech-adam' });
    const score = (c) => ({ cand: c, sc: scoreAppointmentPlacement(c, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }) });

    const r1 = rankCandidates({ service: SERVICE_HOME_A, current, currentScore: curScore, scored: [score(unpaired), score(nearbyNonAdj), score(nearbyAdj), score(samePremise)], threshold: 10, config: CONFIG });
    expect(r1.ranked.map((c) => c.date)).toEqual(['2027-01-29', '2027-01-28', '2027-01-27', '2027-01-26']);
  });
});

describe('road-check real-road verification for nearby multi-property pairing', () => {
  const mkLegs = (date, stop = HOME_A_GEO) => ({ prev: { lat: 27.31, lng: -82.52 }, stop, next: HOME_B_GEO, date, startMin: 15 * 60 });
  function mockTravel(detourByDate) {
    return {
      preload: jest.fn().mockResolvedValue(undefined),
      lookup: jest.fn((leg) => {
        const d = detourByDate[leg.date];
        if (d == null) return null;
        if (leg.from.lat === 27.31 && leg.to.lat === HOME_A_GEO.lat) return { source: 'google_traffic', minutes: d };
        return { source: 'google_traffic', minutes: 10 };
      }),
    };
  }

  test('never bypasses Google even with 0 straight-line detour; fails closed without travel, on < 0 saving, or on null; promotes below-floor candidates', async () => {
    const current = makePlacement({ is_current: true, date: '2027-01-25', detour_minutes: 4, [ROAD_LEGS]: mkLegs('2027-01-25') });
    const cand = makePlacement({ date: '2027-01-28', detour_minutes: 0, nearby_multi_property: true, adjacent_nearby_multi_property: true, [ROAD_LEGS]: mkLegs('2027-01-28') });
    const ranked = rankCandidates({
      service: SERVICE_HOME_A, current, currentScore: scoreAppointmentPlacement(current, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }),
      scored: [{ cand, sc: scoreAppointmentPlacement(cand, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }) }], threshold: 15, config: CONFIG,
    });
    expect(ranked.byNearbyMultiProperty).toBe(true);

    // 0. Fails closed when travel provider is missing outside apply-mode deferral,
    // preserves provisional pass-1 apply rankings when deferred, promotes ordinary alternatives,
    // and drops unverified nearby normalBest projections on forced overlaps when travel is missing
    const noTravel = await confirmOnRoads(ranked, { service: SERVICE_HOME_A, current, config: CONFIG, travel: null });
    expect(noTravel.qualifies).toBe(false);
    expect(noTravel.roadUnavailable).toBe(true);

    const pass2NoTravel = await confirmOnRoads(ranked, { service: SERVICE_HOME_A, current, config: { ...CONFIG, mode: 'apply' }, travel: null, deferred: false });
    expect(pass2NoTravel.qualifies).toBe(false);
    expect(pass2NoTravel.roadUnavailable).toBe(true);

    const deferredApply = await confirmOnRoads(ranked, { service: SERVICE_HOME_A, current, config: { ...CONFIG, mode: 'apply' }, travel: null, deferred: true });
    expect(deferredApply.qualifies).toBe(true);
    expect(deferredApply.byNearbyMultiProperty).toBe(true);

    const altOrdinary = makePlacement({ date: '2027-01-29', detour_minutes: 0, same_area_share: 1.0, nearby_multi_property: false });
    const synthNearbyTop = {
      qualifies: true,
      best: ranked.best,
      bestScore: ranked.bestScore,
      gain: ranked.gain,
      byMinutes: false,
      byCoVisitPairing: false,
      byNearbyMultiProperty: true,
      ranked: [ranked.best, altOrdinary],
      rankedRows: [
        ranked.rankedRows[0],
        { cand: altOrdinary, sc: scoreAppointmentPlacement(altOrdinary, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }), gain: 20, byMinutes: false, byCoVisitPairing: false, byNearbyMultiProperty: false },
      ],
    };
    const fellBackToOrd = await confirmOnRoads(synthNearbyTop, { service: SERVICE_HOME_A, current, config: CONFIG, travel: null });
    expect(fellBackToOrd.qualifies).toBe(true);
    expect(fellBackToOrd.byNearbyMultiProperty).toBe(false);
    expect(fellBackToOrd.best.date).toBe('2027-01-29');

    const overlapCur = { ...current, conflict: { kind: 'overlap', date: '2027-01-25', with: ['svc-other'] } };
    const overlapWithNearbyProj = {
      qualifies: true,
      best: altOrdinary,
      normalBest: ranked.best,
      normalBestByNearbyMultiProperty: true,
      normalBestNearbyPairingEligible: true,
    };
    const overlapDryRunNoTravel = await confirmOnRoads(overlapWithNearbyProj, { service: SERVICE_HOME_A, current: overlapCur, config: CONFIG, travel: null });
    expect(overlapDryRunNoTravel.qualifies).toBe(true);
    expect(overlapDryRunNoTravel.normalBest).toBeUndefined();

    // Missing travel skips nonpositive-gain byMinutes alternative too (rejects when only road-dependent slots exist)
    const minOnlyAlt = { cand: altOrdinary, sc: scoreAppointmentPlacement(altOrdinary, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }), gain: 0, byMinutes: true, byCoVisitPairing: false, byNearbyMultiProperty: false };
    const noOrdFallback = await confirmOnRoads({ ...synthNearbyTop, ranked: [ranked.best, altOrdinary], rankedRows: [ranked.rankedRows[0], minOnlyAlt] }, { service: SERVICE_HOME_A, current, config: CONFIG, travel: null });
    expect(noOrdFallback.qualifies).toBe(false);
    expect(noOrdFallback.roadUnavailable).toBe(true);

    // Missing travel STILL preserves an independently verifiable same-premise 0-detour co-visit fallback AND overlap normalRankedRows fallback!
    const zeroSpendLegs = { prev: HOME_A_GEO, stop: HOME_A_GEO, next: { lat: 27.36, lng: -82.55 }, date: '2027-01-30', startMin: 15 * 60 };
    const samePremiseAltCand = makePlacement({
      date: '2027-01-30', detour_minutes: 0, same_tech_co_visit: true, adjacent_same_tech_co_visit: true,
      co_visit_pairing_required: true, co_visit_pairing_applied: true, [ROAD_LEGS]: zeroSpendLegs,
    });
    const samePremiseRow = {
      cand: samePremiseAltCand, sc: scoreAppointmentPlacement(samePremiseAltCand, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }),
      gain: 4, byMinutes: false, byCoVisitPairing: true, pairingEligible: true, byNearbyMultiProperty: false,
    };
    const fallbackZeroSpend = await confirmOnRoads({
      ...synthNearbyTop, ranked: [ranked.best, samePremiseAltCand], rankedRows: [ranked.rankedRows[0], samePremiseRow],
    }, { service: SERVICE_HOME_A, current, config: CONFIG, travel: null });
    expect(fallbackZeroSpend.qualifies).toBe(true);
    expect(fallbackZeroSpend.byCoVisitPairing).toBe(true);
    expect(fallbackZeroSpend.best.date).toBe('2027-01-30');

    const overlapFallbackOrd = await confirmOnRoads({
      ...overlapWithNearbyProj,
      normalRankedRows: [
        { cand: ranked.best, sc: ranked.bestScore, gain: ranked.gain, byMinutes: false, byCoVisitPairing: false, byNearbyMultiProperty: true },
        { cand: altOrdinary, sc: scoreAppointmentPlacement(altOrdinary, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }), gain: 20, byMinutes: true, byCoVisitPairing: false, byNearbyMultiProperty: false },
      ],
    }, { service: { ...SERVICE_HOME_A, auto_dispatch_change_count: 1 }, current: overlapCur, config: CONFIG, travel: null });
    expect(overlapFallbackOrd.qualifies).toBe(true);
    expect(overlapFallbackOrd.normalBest.date).toBe('2027-01-29');
    expect(overlapFallbackOrd.normalBestMinutesFloor).toBe(15);

    // Adjacent shared-coords legs STILL query Google (forceLookup: true) and fail closed when travel returns null, including overlap projections
    const sharedCoordsLegs = (date) => ({ prev: HOME_A_GEO, stop: HOME_A_GEO, next: HOME_B_GEO, date, startMin: 15 * 60 });
    const sharedCur = makePlacement({ is_current: true, date: '2027-01-25', detour_minutes: 4, [ROAD_LEGS]: sharedCoordsLegs('2027-01-25') });
    const sharedCand = makePlacement({ date: '2027-01-28', detour_minutes: 0, nearby_multi_property: true, adjacent_nearby_multi_property: true, [ROAD_LEGS]: sharedCoordsLegs('2027-01-28') });
    const sharedRanked = rankCandidates({
      service: SERVICE_HOME_A, current: sharedCur, currentScore: scoreAppointmentPlacement(sharedCur, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }),
      scored: [{ cand: sharedCand, sc: scoreAppointmentPlacement(sharedCand, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }) }], threshold: 15, config: CONFIG,
    });
    const sharedNullRes = await confirmOnRoads(sharedRanked, { service: SERVICE_HOME_A, current: sharedCur, config: CONFIG, travel: mockTravel({}) });
    expect(sharedNullRes.qualifies).toBe(false);
    expect(sharedNullRes.roadUnavailable).toBe(true);
    const sharedOverlapRes = await confirmOnRoads({
      qualifies: true, best: altOrdinary, normalBest: { ...sharedCand, nearby_multi_property_pairing_required: true },
      normalBestByNearbyMultiProperty: true, normalBestNearbyPairingEligible: true,
    }, { service: SERVICE_HOME_A, current: { ...sharedCur, conflict: { kind: 'overlap', date: '2027-01-25', with: ['svc-other'] } }, config: CONFIG, travel: mockTravel({}) });
    expect(sharedOverlapRes.normalBest).toBeUndefined();

    // 1. Confirms with 0 saving when Google checks both days (and preload WAS called — no $0 bypass)
    const tZero = mockTravel({ '2027-01-25': 3, '2027-01-28': 3 });
    const okZero = await confirmOnRoads(ranked, { service: SERVICE_HOME_A, current, config: CONFIG, travel: tZero });
    expect(tZero.preload).toHaveBeenCalled();
    expect(okZero.qualifies).toBe(true);
    expect(okZero.byNearbyMultiProperty).toBe(true);

    // 2. Refuses when Google shows negative road saving
    const badRoad = await confirmOnRoads(ranked, { service: SERVICE_HOME_A, current, config: CONFIG, travel: mockTravel({ '2027-01-25': 2, '2027-01-28': 5 }) });
    expect(badRoad.qualifies).toBe(false);

    // 3. Fails closed when Google returns null
    const unavail = await confirmOnRoads(ranked, { service: SERVICE_HOME_A, current, config: CONFIG, travel: mockTravel({}) });
    expect(unavail.qualifies).toBe(false);
    expect(unavail.roadUnavailable).toBe(true);

    // 4. Candidate that entered via minutes-rule (detour 10 -> 0) gets promoted to nearby pairing if Google saves 3 min (< 6 floor, >= 0 pairing floor)
    const minCurrent = makePlacement({ is_current: true, date: '2027-01-25', detour_minutes: 10, [ROAD_LEGS]: mkLegs('2027-01-25') });
    const minRanked = rankCandidates({
      service: SERVICE_HOME_A, current: minCurrent, currentScore: scoreAppointmentPlacement(minCurrent, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }),
      scored: [{ cand, sc: scoreAppointmentPlacement(cand, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }) }], threshold: 15, config: CONFIG,
    });
    expect(minRanked.byMinutes).toBe(true);
    const promoted = await confirmOnRoads(minRanked, { service: SERVICE_HOME_A, current: minCurrent, config: CONFIG, travel: mockTravel({ '2027-01-25': 4, '2027-01-28': 1 }) });
    expect(promoted.qualifies).toBe(true);
    expect(promoted.byMinutes).toBe(false);
    expect(promoted.byNearbyMultiProperty).toBe(true);
    expect(promoted.best.nearby_multi_property_pairing_required).toBe(true);
    expect(promoted.best.nearby_multi_property_pairing_applied).toBe(true);
  });
});

describe('apply.js transaction guards and index.js audit note', () => {
  test('assertNearbyMultiPropertyPartnerActive enforces consecutive hours & neighbor order; assertDoesNotBreakSourceCoVisit still guards source same-premise pairs', async () => {
    function fakeTrx({ customersById = {}, partners = [], loadedRow = null }) {
      return (table) => {
        const state = { idEq: null, idsIn: null };
        const chain = {
          where: jest.fn((a, b) => { if ((a === 'id' || a === 'scheduled_services.id') && b != null) state.idEq = String(b); return chain; }),
          whereIn: jest.fn((col, vals) => { if (col === 'id') state.idsIn = (vals || []).map(String); return chain; }),
          whereNot: jest.fn(() => chain),
          whereNotIn: jest.fn(() => chain),
          whereNull: jest.fn(() => chain),
          whereNotNull: jest.fn(() => chain),
          orderBy: jest.fn(() => chain),
          forShare: jest.fn(() => chain),
          first: jest.fn(async () => (table === 'customers' ? customersById[state.idEq] || Object.values(customersById)[0] : loadedRow) || undefined),
          select: jest.fn(async () => (table === 'scheduled_services' ? partners : (state.idsIn || Object.keys(customersById)).map((id) => customersById[id]).filter(Boolean))),
        };
        return chain;
      };
    }

    const refuse = (id, why) => Object.assign(new Error(`${id}: ${why}`), { statusCode: 409 });
    const cust1 = { id: 'cust-synth-1', address_line1: '100 Oak Lane', city: 'Sarasota', state: 'FL', zip: '34236', latitude: HOME_A_GEO.lat, longitude: HOME_A_GEO.lng };
    const custMid = { id: 'cust-mid', address_line1: '999 Far Rd', city: 'Sarasota', state: 'FL', zip: '34236', latitude: FAR_GEO.lat, longitude: FAR_GEO.lng };
    const activeNearbyPartner = { ...PARTNER_HOME_B, status: 'pending', reservation_expires_at: null };
    const best = { date: '2027-01-28', start_time: '15:00', nearby_multi_property_pairing_required: true, nearby_multi_property_adjacency_required: true };

    await expect(assertNearbyMultiPropertyPartnerActive(fakeTrx({ customersById: { 'cust-synth-1': cust1 }, partners: [activeNearbyPartner] }), SERVICE_HOME_A, best, 'tech-adam', refuse, {})).resolves.toBeUndefined();
    await expect(assertNearbyMultiPropertyPartnerActive(fakeTrx({ customersById: { 'cust-synth-1': cust1 }, partners: [] }), SERVICE_HOME_A, best, 'tech-adam', refuse, {})).rejects.toThrow(/nearby multi-property partner/);

    // Empty 6-hour gap between 09:00 partner and 15:00 candidate refuses even in expected-neighbor mode
    const gapPartner = { ...activeNearbyPartner, window_start: '09:00' };
    await expect(assertNearbyMultiPropertyPartnerActive(
      fakeTrx({ customersById: { 'cust-synth-1': cust1 }, partners: [gapPartner] }),
      SERVICE_HOME_A, { ...best, route_order_ids: ['svc-home-b', '__candidate__'] }, 'tech-adam', refuse, {},
    )).rejects.toThrow(/adjacent nearby multi-property partner/);

    const interveningMid = { id: 'svc-mid', customer_id: 'cust-mid', technician_id: 'tech-adam', status: 'confirmed', window_start: '12:00', reservation_expires_at: null, lat: FAR_GEO.lat, lng: FAR_GEO.lng, service_address_line1: '999 Far Rd', service_address_city: 'Sarasota', service_address_zip: '34236' };
    await expect(assertNearbyMultiPropertyPartnerActive(
      fakeTrx({ customersById: { 'cust-synth-1': cust1, 'cust-mid': custMid }, partners: [gapPartner, interveningMid] }),
      SERVICE_HOME_A, best, 'tech-adam', refuse, {},
    )).rejects.toThrow(/adjacent nearby multi-property partner/);

    // Source guard rejects splitting a source nearby pair on an unpaired move
    await expect(assertDoesNotBreakSourceCoVisit(
      fakeTrx({ customersById: { 'cust-synth-1': cust1 }, partners: [activeNearbyPartner] }),
      SERVICE_HOME_A, { date: '2027-01-29', technician_id: 'tech-adam' }, 'tech-adam', refuse, { sourceCoVisitCheck: true }, { id: 'dest' },
    )).rejects.toThrow(/nearby multi-property pair/);

    // Source guard STILL protects a newly added source same-premise pair when destination is only nearby-paired!
    const sourceSamePremise = { ...activeNearbyPartner, id: 'svc-src-same', property_id: 'prop-synth-a', service_address_line1: '100 Oak Lane', geo: HOME_A_GEO, lat: HOME_A_GEO.lat, lng: HOME_A_GEO.lng };
    await expect(assertDoesNotBreakSourceCoVisit(
      fakeTrx({ customersById: { 'cust-synth-1': cust1 }, partners: [sourceSamePremise] }),
      SERVICE_HOME_A, { date: '2027-01-29', technician_id: 'tech-adam', nearby_multi_property_pairing_required: true }, 'tech-adam', refuse, { sourceCoVisitCheck: true }, { id: 'dest' },
    )).rejects.toThrow(/same-tech co-visit/);

    // Un-geocoded & unstamped distinct property visits sharing primary customer coords fail attribution in apply.js too
    const unattribMoving = { ...SERVICE_HOME_A, property_id: 'prop-unattrib-a', service_address_line1: null, lat: null, lng: null };
    const unattribPartner = { ...activeNearbyPartner, property_id: 'prop-unattrib-b', service_address_line1: null, lat: null, lng: null };
    await expect(assertNearbyMultiPropertyPartnerActive(
      fakeTrx({ customersById: { 'cust-synth-1': cust1 }, partners: [unattribPartner] }),
      unattribMoving, best, 'tech-adam', refuse, {},
    )).rejects.toThrow(/nearby multi-property partner/);
    await expect(assertDoesNotBreakSourceCoVisit(
      fakeTrx({ customersById: { 'cust-synth-1': cust1 }, partners: [unattribPartner] }),
      unattribMoving, { date: '2027-01-29', technician_id: 'tech-adam' }, 'tech-adam', refuse, { sourceCoVisitCheck: true }, { id: 'dest' },
    )).resolves.toBeUndefined();

    // Dual-partner ordinary preservation accepts either remaining partner, rejects only when BOTH vanish, and passes verified destination types to source check
    const anyBest = { date: '2027-01-29', start_time: '15:00', any_pairing_partner_required: true };
    const verifiedNearbyOnly = await assertAnyDestinationPartnerActive(
      fakeTrx({ customersById: { 'cust-synth-1': cust1 }, partners: [activeNearbyPartner] }),
      SERVICE_HOME_A, anyBest, 'tech-adam', refuse,
    );
    expect(verifiedNearbyOnly).toEqual({ samePremise: false, nearby: true });
    const verifiedSamePremiseOnly = await assertAnyDestinationPartnerActive(
      fakeTrx({ customersById: { 'cust-synth-1': cust1 }, partners: [sourceSamePremise] }),
      SERVICE_HOME_A, anyBest, 'tech-adam', refuse,
    );
    expect(verifiedSamePremiseOnly).toEqual({ samePremise: true, nearby: false });
    await expect(assertAnyDestinationPartnerActive(
      fakeTrx({ customersById: { 'cust-synth-1': cust1 }, partners: [] }),
      SERVICE_HOME_A, anyBest, 'tech-adam', refuse,
    )).rejects.toThrow(/active pairing partner/);
    await expect(assertDoesNotBreakSourceCoVisit(
      fakeTrx({ customersById: { 'cust-synth-1': cust1 }, partners: [sourceSamePremise] }),
      SERVICE_HOME_A, anyBest, 'tech-adam', refuse, { sourceCoVisitCheck: true }, { id: 'dest' }, verifiedSamePremiseOnly,
    )).resolves.toBeUndefined();
    await expect(assertDoesNotBreakSourceCoVisit(
      fakeTrx({ customersById: { 'cust-synth-1': cust1 }, partners: [sourceSamePremise] }),
      SERVICE_HOME_A, anyBest, 'tech-adam', refuse, { sourceCoVisitCheck: true }, { id: 'dest' }, verifiedNearbyOnly,
    )).rejects.toThrow(/same-tech co-visit/);
    await expect(assertDoesNotBreakSourceCoVisit(
      fakeTrx({ customersById: { 'cust-synth-1': cust1 }, partners: [activeNearbyPartner] }),
      SERVICE_HOME_A, anyBest, 'tech-adam', refuse, { sourceCoVisitCheck: true }, { id: 'dest' }, verifiedNearbyOnly,
    )).resolves.toBeUndefined();

    // Below-threshold nearby pairing (nearby_multi_property_pairing_applied: true) STILL rejects if source gained a nearby partner
    await expect(assertDoesNotBreakSourceCoVisit(
      fakeTrx({ customersById: { 'cust-synth-1': cust1 }, partners: [activeNearbyPartner] }),
      SERVICE_HOME_A,
      { date: '2027-01-29', technician_id: 'tech-adam', nearby_multi_property_pairing_required: true, nearby_multi_property_pairing_applied: true },
      'tech-adam',
      refuse,
      { sourceCoVisitCheck: true },
      { id: 'dest' },
    )).rejects.toThrow(/nearby multi-property pair/);

    // Ordinary qualifying move between two nearby-paired days (no pairing_applied) is allowed
    await expect(assertDoesNotBreakSourceCoVisit(
      fakeTrx({ customersById: { 'cust-synth-1': cust1 }, partners: [activeNearbyPartner] }),
      SERVICE_HOME_A,
      { date: '2027-01-29', technician_id: 'tech-adam', nearby_multi_property_pairing_required: true },
      'tech-adam',
      refuse,
      { sourceCoVisitCheck: true },
      { id: 'dest' },
    )).resolves.toBeUndefined();
  });

  test('minutesRuleNote records nearby_multi_property_pairing metadata cleanly and full-day repack skips pair-protected entries', async () => {
    const current = makePlacement({ is_current: true, date: '2027-01-25', detour_minutes: 4 });
    const cand = makePlacement({ date: '2027-01-28', detour_minutes: 2, nearby_multi_property: true, adjacent_nearby_multi_property: true, nearby_multi_property_pairing_applied: true });
    expect(minutesRuleNote({
      service: SERVICE_HOME_A, current, currentScore: scoreAppointmentPlacement(current, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }),
      cand, candScore: scoreAppointmentPlacement(cand, PREFS_OPEN, { currentTechnicianId: 'tech-adam' }), threshold: 15, config: CONFIG,
    })).toEqual({ nearby_multi_property_pairing: { saving_floor_minutes: 0, max_miles: 2 } });

    const repackCtx = { tierWindow: { dateFrom: '2027-01-25', dateTo: '2027-02-05' }, tierMeta: { mode: 'flex' } };
    expect(fullDayRepack.isEligibleEntry(SERVICE_HOME_A, { kind: 'no_change', conflict: null }, repackCtx)).toBe(true);
    expect(fullDayRepack.isEligibleEntry(SERVICE_HOME_A, { kind: 'no_change', conflict: null, current: { nearby_multi_property: true } }, repackCtx)).toBe(false);
    expect(fullDayRepack.isEligibleEntry(SERVICE_HOME_A, { kind: 'no_change', conflict: null, current: { same_tech_co_visit: true } }, repackCtx)).toBe(false);
    expect(fullDayRepack.isEligibleEntry(SERVICE_HOME_A, { kind: 'no_change', conflict: null, pairProtected: true }, repackCtx)).toBe(false);

    // Real evaluatePlacement no_change paths (both no-slots AND non-qualifying pairProtected) carry current & exclude repack eligibility
    const evaluateWithSlots = async (mockResult) => {
      let isolatedEval;
      jest.isolateModules(() => {
        jest.doMock('../services/auto-dispatch/candidate-slots', () => ({
          findValidCandidateSlots: jest.fn(async () => mockResult),
          SCORE_CAP: 80,
          _internals: {},
        }));
        isolatedEval = require('../services/auto-dispatch')._internals.evaluatePlacement;
      });
      return isolatedEval(SERVICE_HOME_A, PREFS_OPEN, { tierWindow: repackCtx.tierWindow, tierMeta: repackCtx.tierMeta }, { ...CONFIG, minScoreImprovement: 15, removeStabilityFloor: 20 });
    };
    const emptyEval = await evaluateWithSlots({
      current: { ...current, nearby_multi_property: true },
      candidates: [],
      drops: {},
      skipped: {},
    });
    expect(emptyEval.kind).toBe('no_change');
    expect(emptyEval.current.nearby_multi_property).toBe(true);
    expect(fullDayRepack.isEligibleEntry(SERVICE_HOME_A, emptyEval, repackCtx)).toBe(false);

    const protectedEval = await evaluateWithSlots({
      current: { ...current, date: '2027-01-28', detour_minutes: 20, nearby_multi_property: true },
      candidates: [makePlacement({ date: '2027-01-29', detour_minutes: 0, same_area_share: 1.0, nearby_multi_property: false })],
      drops: {},
      skipped: {},
    });
    expect(protectedEval.kind).toBe('no_change');
    expect(protectedEval.reason_code).toBe('NEARBY_MULTI_PROPERTY_PAIR_KEPT');
    expect(protectedEval.pairProtected).toBe(true);
    expect(protectedEval.current.nearby_multi_property).toBe(true);
    expect(fullDayRepack.isEligibleEntry(SERVICE_HOME_A, protectedEval, repackCtx)).toBe(false);

    // recordPassOneNoChange excludes SAME_TECH_CO_VISIT_KEPT and NEARBY_MULTI_PROPERTY_PAIR_KEPT from post-pass queues
    const origSharedGate = process.env.GATE_AUTO_DISPATCH_SHARED_MODEL;
    const origRepackGate = process.env.GATE_AUTO_DISPATCH_FULL_DAY_REPACK;
    const auditSpy = jest.spyOn(require('../services/auto-dispatch/audit'), 'logDecision').mockResolvedValue(null);
    try {
      process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = 'true';
      process.env.GATE_AUTO_DISPATCH_FULL_DAY_REPACK = 'shadow';
      const mkRun = () => ({
        runId: 'run-test',
        config: {
          mode: 'dry_run',
          guardMode: 'flex',
          roadCheckEnabled: true,
          minDayMoveDriveSavingMinutes: 6,
          minutesRuleSavingMinutes: 10,
          minutesRuleSecondMoveSavingMinutes: 15,
        },
        unmovedReasons: {},
        conflicts: new Map(),
        pairEligible: new Map(),
        rainTermDeferred: new Map(),
        swapEligible: new Map(),
        repackEligible: new Map(),
      });
      const evalPlain = { kind: 'no_change', conflict: null, current: { nearby_multi_property: false }, audit: {} };

      const runSame = mkRun();
      await recordPassOneNoChange(runSame, SERVICE_HOME_A, PREFS_OPEN, repackCtx, evalPlain, { reason_code: 'SAME_TECH_CO_VISIT_KEPT', reason_description: 'kept' });
      expect(runSame.pairEligible.size).toBe(0);
      expect(runSame.swapEligible.size).toBe(0);
      expect(runSame.repackEligible.size).toBe(0);

      const runNearby = mkRun();
      await recordPassOneNoChange(runNearby, SERVICE_HOME_A, PREFS_OPEN, repackCtx, evalPlain, { reason_code: 'NEARBY_MULTI_PROPERTY_PAIR_KEPT', reason_description: 'kept' });
      expect(runNearby.pairEligible.size).toBe(0);
      expect(runNearby.swapEligible.size).toBe(0);
      expect(runNearby.repackEligible.size).toBe(0);

      const runOrdinary = mkRun();
      await recordPassOneNoChange(runOrdinary, SERVICE_HOME_A, PREFS_OPEN, repackCtx, evalPlain, { reason_code: 'NO_DRIVE_SAVING', reason_description: 'low' });
      expect(runOrdinary.pairEligible.size).toBe(1);
      expect(runOrdinary.swapEligible.size).toBe(1);
      expect(runOrdinary.repackEligible.size).toBe(1);
    } finally {
      auditSpy.mockRestore();
      if (origSharedGate === undefined) delete process.env.GATE_AUTO_DISPATCH_SHARED_MODEL;
      else process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = origSharedGate;
      if (origRepackGate === undefined) delete process.env.GATE_AUTO_DISPATCH_FULL_DAY_REPACK;
      else process.env.GATE_AUTO_DISPATCH_FULL_DAY_REPACK = origRepackGate;
    }
  });
});
