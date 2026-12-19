/**
 * MOVE RULES — which candidate may move a visit, and what its gain is.
 * PURE (no DB/I/O). The one rule shared by the top-level decision on `best`
 * and by the SLOT_TAKEN fallback list apply.js receives (index.js).
 *
 * Owner 2026-10-09, after a week of 50 moves in which 16 cleared the score
 * bar only on the service-type default time window and some saved no drive:
 *   - A move must save real drive: the visit's modeled detour must drop by
 *     config.minDayMoveDriveSavingMinutes (6). A same-day re-time is held to
 *     it too (owner 2026-10-09: a 2 PM pest visit re-timed to 8 AM for the
 *     default-window credit alone, with no drive saved, is the same
 *     complaint).
 *   - The default time window (pest early morning, lawn late morning: a time
 *     the customer never chose) never counts toward the gain of a move, day
 *     or same-day: it is left out on both sides of the comparison.
 *
 * Two shapes skip the bar and the drive floor, because the visit cannot stay
 * where it is:
 *   - an unplaced recurring due-date visit (no arrival window yet) accepts
 *     any placement over none, on its raw score as before;
 *   - a visit in conflict (current-conflict.js, behind
 *     GATE_AUTO_DISPATCH_CONFLICT_MOVES): it overlaps another customer's
 *     stop, or sits on an owner blackout day, or (mowing-days.js) a Lawn
 *     Care Service visit sits on or next to the customer's mowing day. A free hour on the same day is
 *     taken first when the day itself stays open; then the slot that adds
 *     the least drive. A slot that adds more than
 *     config.conflictMaxAddedDriveMinutes is never taken: the visit stays
 *     and the audit row says CONFLICT_NO_NEAR_SLOT (a person decides).
 *
 * Sunday is the last resort (owner 2026-10-24, "think sundays should be a
 * last resort", with GATE_AUTO_DISPATCH_DAY_RULES opening Sundays to the
 * search): a Sunday slot ranks after every qualifying Monday-Saturday slot,
 * whatever its gain, so it is taken only when no other day qualifies. A free
 * hour on the visit's own day still comes first for an overlap.
 */
const { weekdayOf } = require('./scoring');
const { isBounceBackDate } = require('./bounce-guard');
const { FAMILY_TIE_BREAK_MAX_MIN } = require('./service-category');

function round2(v) { return Math.round(v * 100) / 100; }

function isSundayDate(date) {
  return weekdayOf(date) === 0;
}

function isUnplacedDueDate(service) {
  return !!(service.recurring_dispatch_due_date && !service.window_start);
}

function isDayMove(current, cand) {
  return String(cand.date) !== String(current.date);
}

// Modeled drive minutes the candidate takes off the visit's own detour.
function driveSavingMinutes(current, cand) {
  return round2((Number(current.detour_minutes) || 0) - (Number(cand.detour_minutes) || 0));
}

// A score's total with the default-time credit left out (scoring.js clamps
// it separately; a breakdown without the field falls back to subtraction).
function withoutDefaultTime(score) {
  return score.total_without_default_time ?? (score.total_score - (score.default_time_score || 0));
}

// GATE_AUTO_DISPATCH_DRY_TIME_ORDER: the dry-time credit counts in a same-day
// re-time's gain; on another date it counts for nothing (owner 2026-10-24: no
// automatic day moves for rain). Scores without the field are unchanged.
function gainBasis(score, dayMove) {
  return dayMove && score.total_without_dry_time != null ? score.total_without_dry_time : withoutDefaultTime(score);
}

// Points the candidate gains over the current placement. The default-time
// credit is left out of both totals (a dry-time credit stays in for a same-day
// re-time, see gainBasis), except for an unplaced due-date visit
// (a first placement: the raw difference, as before 2026-10-09).
function moveGain({ service, current, cand, currentScore, candScore }) {
  if (isUnplacedDueDate(service)) return round2(candScore.total_score - currentScore.total_score);
  const dayMove = !!(current && cand) && isDayMove(current, cand);
  return round2(gainBasis(candScore, dayMove) - gainBasis(currentScore, dayMove));
}

// Whether a candidate is a legal KIND of move at all, before the score bar:
// every move, a same-day re-time included, needs the drive saving.
function meetsDriveFloor({ current, cand, config }) {
  const floor = config.minDayMoveDriveSavingMinutes || 0;
  // 0 turns the floor off: the score bar alone decides, as before.
  if (floor <= 0) return true;
  // The legacy model (GATE_AUTO_DISPATCH_SHARED_MODEL off) measures a grouped
  // visit's current detour against its own co-located siblings, so it reads
  // 0 and no saving could ever be shown: the floor has no number to test
  // (Codex #6207 r1 P1). The score bar still applies.
  if (current.detour_group_blind) return true;
  return driveSavingMinutes(current, cand) >= floor;
}

// A conflict move may not add more than the ceiling to the visit's detour.
function withinConflictCeiling({ current, cand, config }) {
  const ceiling = config.conflictMaxAddedDriveMinutes;
  // The legacy grouped shape has no usable current detour (see the floor).
  if (!Number.isFinite(ceiling) || current.detour_group_blind) return true;
  return -driveSavingMinutes(current, cand) <= ceiling;
}

// Owner 2026-11-24 *all rec* (minutes rule): a day move that takes at least
// minutesRuleFloor off the visit's modeled detour qualifies below the score bar
// when it gives up no customer preference and no technician fit and still gains
// points. 10 minutes is only 8.9 route points, so before this a clear drive
// saving could miss the 15-point bar. A first move needs
// config.minutesRuleSavingMinutes (10); a visit already moved needs
// config.minutesRuleSecondMoveSavingMinutes (15; owner "do whatever you rec",
// row 90) in place of the 20-point re-move bar. Real roads must confirm the
// same minutes (road-check.js). 0 turns that half off.
function minutesRuleFloor(service, config) {
  return (service.auto_dispatch_change_count || 0) > 0
    ? (config.minutesRuleSecondMoveSavingMinutes || 0)
    : (config.minutesRuleSavingMinutes || 0);
}

// The customer's own preference credit: the preference score without the
// service-type default window or the dry-time credit (neither is the
// customer's choice; see moveGain).
// In whole hundredths, so equal credits compare equal (16.67 - 4.17 is not 12.5 in floating point).
function ownPreferenceScore(score) {
  const hundredths = (v) => Math.round((Number(v) || 0) * 100);
  return hundredths(score.customer_preference_score) - hundredths(score.default_time_score) - hundredths(score.dry_time_score);
}

// The rule needs the road check (GATE_AUTO_DISPATCH_ROAD_CHECK) and the
// ordinary drive floor on (> 0): without both, road-check.js measures nothing,
// and a minutes-only move must be confirmed on real roads.
// Uses explicit non-regression on customer preference, technician capability,
// and day workload rather than synthetic total-score `gain > 0`, so real
// road-confirmed 10+ min (15+ min on re-move) savings are not vetoed by
// stabilityPenalty, cross-tech continuity (-5), clusterShare dilution, or
// DETOUR_CAP_MIN saturation on far lone stops.
function noScoreRegression(currentScore, candScore) {
  return ownPreferenceScore(candScore) >= ownPreferenceScore(currentScore)
    && (Number(candScore.technician_score) || 0) >= (Number(currentScore.technician_score) || 0)
    && (Number(candScore.workload_score) || 0) >= (Number(currentScore.workload_score) || 0);
}

// Owner 2026-12-01: pulling a same-home co-visit onto a busier day where the
// technician is already at that property saves a full return trip; shift caps,
// route arrival margins, and return-by cutoffs enforce day capacity, so
// workload_score regression does not veto zero-detour co-visit pairing.
function noCoVisitScoreRegression(currentScore, candScore) {
  return ownPreferenceScore(candScore) >= ownPreferenceScore(currentScore)
    && (Number(candScore.technician_score) || 0) >= (Number(currentScore.technician_score) || 0);
}

function isExactZeroDetour(cand) {
  const d = cand && cand.detour_minutes;
  return d != null && Number.isFinite(Number(d)) && Number(d) === 0;
}

function minutesRuleOk({ service, current, cand, currentScore, candScore, config }) {
  const floor = minutesRuleFloor(service, config);
  if (floor <= 0 || config.roadCheckEnabled !== true || !((config.minDayMoveDriveSavingMinutes || 0) > 0)) return false;
  // A grouped visit moves with its siblings, whose own move counts this row
  // cannot see: it keeps the score bar (candidate-slots.js groupFields).
  if (!current || !cand || !isDayMove(current, cand) || current.grouped || current.detour_group_blind) return false;
  return driveSavingMinutes(current, cand) >= floor && noScoreRegression(currentScore, candScore);
}

function basePairingEligible({ service, current, cand, currentScore, candScore, config }) {
  if (!current || !cand) return false;
  if (!isDayMove(current, cand) || current.grouped || current.detour_group_blind || service?.visit_id != null) return false;
  if (current.same_tech_co_visit === true) return false;
  if (isSundayDate(cand.date) && config?.dayRules !== true) return false;
  return driveSavingMinutes(current, cand) >= 0 && noCoVisitScoreRegression(currentScore, candScore);
}

// Owner 2026-11-28 & 2026-12-01 (same-tech co-visit pairing, behind
// GATE_AUTO_DISPATCH_CO_VISIT_PAIRING / config.coVisitPairingEnabled): an
// unpaired visit may move onto a day where the SAME technician already has
// another active visit for the same customer at the same premise (e.g. Lawn +
// T&S or Rodent Exclusion + Lawn on Adam; Pest + Rodent/Termite on Tech #2)
// ONLY at a slot directly adjacent to (or sharing the exact arrival start hour
// of) that stop (finite detour_minutes === 0 and affirmative
// adjacent_same_tech_co_visit === true) so real-road added drive is
// mathematically 0 with zero extra paid Google road-check calls, while giving
// up no customer preference or technician capability. Sundays are allowed when
// config.dayRules === true (tech work_days / absentTechDays block non-Sunday
// technicians automatically). Separate visits/invoices stay intact.
function coVisitPairingOk({ service, current, cand, currentScore, candScore, config }) {
  if (!config?.coVisitPairingEnabled) return false;
  if (!basePairingEligible({ service, current, cand, currentScore, candScore, config })) return false;
  if (cand.same_tech_co_visit !== true || cand.adjacent_same_tech_co_visit !== true) return false;
  return isExactZeroDetour(cand);
}

// Nearby multi-property pairing (owner 2026-12-02, behind
// GATE_AUTO_DISPATCH_NEARBY_MULTI_PROPERTY / config.nearbyMultiPropertyPairingEnabled):
// an unpaired visit may move onto a day where the same technician already stops at another
// active property of the same customer within 2.0 miles ONLY in an adjacent hour
// (`detour_minutes` finite and non-increasing) and confirmed on real Google roads (no $0 bypass).
function nearbyMultiPropertyPairingOk({ service, current, cand, currentScore, candScore, config }) {
  if (config?.nearbyMultiPropertyPairingEnabled !== true || config?.roadCheckEnabled !== true || !((config?.minDayMoveDriveSavingMinutes || 0) > 0)) return false;
  if (!basePairingEligible({ service, current, cand, currentScore, candScore, config })) return false;
  if (current.nearby_multi_property === true) return false;
  if (cand.nearby_multi_property !== true || cand.adjacent_nearby_multi_property !== true) return false;
  const d = cand.detour_minutes;
  return d != null && Number.isFinite(Number(d));
}

// Protect an already-paired visit from ordinary optimization splitting it off
// its pair via either a date change OR a same-day technician change (zero
// oscillation). Forced conflict moves still bypass.
function breaksSameTechCoVisit({ current, cand }) {
  if (!current || !cand || current.same_tech_co_visit !== true) return false;
  const changesDayOrTech = isDayMove(current, cand)
    || String(cand.technician_id || '') !== String(current.technician_id || '');
  return changesDayOrTech && cand.same_tech_co_visit !== true;
}

function breaksNearbyMultiProperty({ current, cand }) {
  if (!current || !cand || current.nearby_multi_property !== true) return false;
  const changesDayOrTech = isDayMove(current, cand)
    || String(cand.technician_id || '') !== String(current.technician_id || '');
  return changesDayOrTech && cand.nearby_multi_property !== true && cand.same_tech_co_visit !== true;
}

function changesDayOrTech(current, cand) {
  if (!current || !cand) return false;
  return isDayMove(current, cand)
    || String(cand.technician_id || '') !== String(current.technician_id || '');
}

// Ordinary preservation of an existing nearby pair moving onto a day that has
// BOTH partner types: either remaining partner type satisfies the move-off bar
// at commit, unless the move itself depends on below-bar pairing legality.
function preservesAsEitherPartner({
  current, cand, byCoVisitPairing, byNearbyMultiProperty, forced,
}) {
  if (forced || byCoVisitPairing || byNearbyMultiProperty || cand?.co_visit_same_hour === true) return false;
  if (!changesDayOrTech(current, cand)) return false;
  return current.same_tech_co_visit !== true
    && current.nearby_multi_property === true
    && cand.same_tech_co_visit === true
    && cand.nearby_multi_property === true;
}

// Whether committing this candidate depends on a matching active partner at
// the destination (a pairing-only move, a same-start-hour co-visit overlap, or
// an already-paired visit moving to another paired day/tech, where losing the
// destination partner would split the original pair). apply.js rechecks this
// inside the move transaction.
function requiresDestinationPartnerCheck({
  current, cand, byCoVisitPairing, byNearbyMultiProperty, forced,
}) {
  if (forced) return false;
  if (byCoVisitPairing || cand?.co_visit_same_hour === true) return true;
  if (byNearbyMultiProperty && current?.same_tech_co_visit !== true) return false;
  if (preservesAsEitherPartner({ current, cand, byCoVisitPairing, byNearbyMultiProperty, forced })) return false;
  if (!current || !cand || (current.same_tech_co_visit !== true && current.nearby_multi_property !== true)) return false;
  return cand.same_tech_co_visit === true && changesDayOrTech(current, cand);
}

function requiresDestinationNearbyPartnerCheck({
  current, cand, byCoVisitPairing, byNearbyMultiProperty, forced,
}) {
  if (forced) return false;
  if (byNearbyMultiProperty) return true;
  if (byCoVisitPairing || cand?.co_visit_same_hour === true) return false;
  if (preservesAsEitherPartner({ current, cand, byCoVisitPairing, byNearbyMultiProperty, forced })) return false;
  if (current?.same_tech_co_visit === true && cand?.same_tech_co_visit === true) return false;
  if (!current || !cand || current.nearby_multi_property !== true || cand.nearby_multi_property !== true) return false;
  return changesDayOrTech(current, cand);
}

function actionableConflict(current) {
  return current?.conflict && current.conflict.alertOnly !== true ? current.conflict : null;
}

// A visit that must leave its slot whatever the score says. An alert-only
// distance-cap overlap (customer/office-placed or first-night report-only)
// raises a notice without forcing an automatic move (owner 2026-12-19).
function mustMove(service, current) {
  return isUnplacedDueDate(service) || Boolean(actionableConflict(current));
}

const MIN_OPTIONAL_ARRIVAL_MARGIN_MINUTES = 15;

// Optional optimization moves keep at least 15 minutes before window close so
// traffic variation does not trigger a late arrival. Forced conflict/unplaced
// repairs remain exempt so broken visits can always move.
function arrivalMarginTooTight({ cand, forced }) {
  if (forced) return false;
  const margin = cand && cand.arrival_margin_minutes;
  return Number.isFinite(margin) && margin < MIN_OPTIONAL_ARRIVAL_MARGIN_MINUTES;
}

function evaluatePairingEligibility({ service, current, cand, currentScore, candScore, config, forced, barMet }) {
  const breaksSamePremise = breaksSameTechCoVisit({ current, cand });
  const breaksNearby = breaksNearbyMultiProperty({ current, cand });
  const breaksCoVisit = breaksSamePremise || breaksNearby;
  const barOrMinutesOk = !breaksCoVisit && barMet;
  const samePremisePairingOk = !breaksCoVisit && coVisitPairingOk({ service, current, cand, currentScore, candScore, config });
  const nearbyPairingOk = !breaksCoVisit && !samePremisePairingOk
    && nearbyMultiPropertyPairingOk({ service, current, cand, currentScore, candScore, config });
  const byCoVisitPairing = !forced && samePremisePairingOk && !barOrMinutesOk;
  const byNearbyMultiProperty = !forced && nearbyPairingOk && !barOrMinutesOk;
  const partnerCtx = { current, cand, byCoVisitPairing, byNearbyMultiProperty, forced };
  return {
    breaksSamePremise,
    breaksNearby,
    breaksCoVisit,
    barOrMinutesOk,
    samePremisePairingOk,
    nearbyPairingOk,
    byCoVisitPairing,
    byNearbyMultiProperty,
    needsPartnerCheck: requiresDestinationPartnerCheck(partnerCtx),
    needsNearbyPartnerCheck: requiresDestinationNearbyPartnerCheck(partnerCtx),
    needsAnyPartnerCheck: preservesAsEitherPartner(partnerCtx),
  };
}

function scoreCandidateRow({ cand, sc }, index, {
  service, current, currentScore, threshold, config, forced, conflict, recentLeftDates,
}) {
  const gain = moveGain({ service, current, currentScore, cand, candScore: sc });
  const normalFloorOk = meetsDriveFloor({ current, cand, config });
  const floorOk = forced || normalFloorOk;
  const ceilingOk = !conflict || withinConflictCeiling({ current, cand, config });
  const dayMove = isDayMove(current, cand);
  const bounceBlocked = dayMove && isBounceBackDate(recentLeftDates, cand.date);
  const tightArrival = arrivalMarginTooTight({ cand });
  const rawMinutesOk = normalFloorOk && gain < threshold
    && minutesRuleOk({ service, current, cand, currentScore, candScore: sc, gain, config });
  const barMet = normalFloorOk && (gain >= threshold || rawMinutesOk);
  const p = evaluatePairingEligibility({ service, current, cand, currentScore, candScore: sc, config, forced, barMet });
  const minutesOk = !p.breaksCoVisit && rawMinutesOk;
  const ordinaryQualifies = p.barOrMinutesOk || p.samePremisePairingOk || p.nearbyPairingOk;
  const normalOk = !bounceBlocked && !tightArrival && ordinaryQualifies;
  return {
    cand, sc, gain, index, floorOk, ceilingOk, bounceBlocked, tightArrival, ordinaryQualifies,
    // Would this slot move the visit with no conflict to force it?
    normalOk,
    minutesOk,
    pairingOk: p.samePremisePairingOk,
    pairingOnly: p.samePremisePairingOk && !p.barOrMinutesOk,
    nearbyPairingEligible: p.nearbyPairingOk,
    nearbyPairingOnly: p.nearbyPairingOk && !p.barOrMinutesOk,
    breaksSamePremise: p.breaksSamePremise,
    breaksNearby: p.breaksNearby,
    breaksCoVisit: p.breaksCoVisit,
    wouldQualifyWithoutPair: !bounceBlocked && !tightArrival && barMet,
    needsPartnerCheck: p.needsPartnerCheck,
    needsNearbyPartnerCheck: p.needsNearbyPartnerCheck,
    needsAnyPartnerCheck: p.needsAnyPartnerCheck,
    saving: driveSavingMinutes(current, cand),
    qualifies: forced ? ceilingOk : normalOk,
    byMinutes: !forced && minutesOk,
    byCoVisitPairing: p.byCoVisitPairing,
    byNearbyMultiProperty: p.byNearbyMultiProperty,
    sameDay: !dayMove,
    sunday: isSundayDate(cand.date),
  };
}

function pickBouncedTop(rows, forced, qualifying, byGain) {
  if (forced || qualifying.length > 0) return null;
  const bounced = rows.filter((r) => r.bounceBlocked && !r.tightArrival && r.ordinaryQualifies);
  return bounced.sort((a, b) => byBarThenSaving(a, b, 'byMinutes', byGain))[0] || null;
}

function pickTightArrivalTop(rows, forced, qualifying, bouncedTop, byGain) {
  if (forced || qualifying.length > 0 || bouncedTop) return null;
  const tight = rows.filter((r) => r.tightArrival && !r.bounceBlocked && r.ordinaryQualifies);
  return tight.sort((a, b) => byBarThenSaving(a, b, 'byMinutes', byGain))[0] || null;
}

function pickPairProtectedTop(rows, forced, qualifying, bouncedTop, tightTop, byGain) {
  if (forced || qualifying.length > 0 || bouncedTop || tightTop) return null;
  const blocked = rows.filter((r) => r.breaksCoVisit && r.wouldQualifyWithoutPair);
  return blocked.sort((a, b) => byBarThenSaving(a, b, 'byMinutes', byGain))[0] || null;
}

function pairProtectedReasonOf(pairProtectedTop) {
  if (!pairProtectedTop) return null;
  if (pairProtectedTop.breaksNearby && !pairProtectedTop.breaksSamePremise) return 'nearby_multi_property';
  return 'same_premise';
}

function noQualifyingFlags({ qualifying, bouncedTop, tightTop, pairProtectedTop, top, forced, conflict, threshold }) {
  const none = qualifying.length === 0 && Boolean(top);
  return {
    bounceBlocked: Boolean(bouncedTop),
    tightArrivalBlocked: Boolean(tightTop),
    pairProtected: Boolean(pairProtectedTop),
    pairProtectedReason: pairProtectedReasonOf(pairProtectedTop),
    floorFailed: none && !bouncedTop && !tightTop && !pairProtectedTop && !forced && !top.floorOk && top.gain >= threshold,
    ceilingFailed: none && Boolean(conflict) && !top.ceilingOk,
  };
}

/**
 * Rank scored candidates for one visit. Returns
 *   { best, bestScore, gain, qualifies, floorFailed, bounceBlocked, ranked }
 * `best` is the candidate the audit describes: the top qualifying one, else
 * the top bounce-blocked qualifying candidate (if any), else the top one by
 * gain (so a no-change row still shows the nearest miss).
 * `ranked` holds every qualifying candidate, best first (the SLOT_TAKEN
 * fallback list). `floorFailed` says the nearest miss was a move that
 * saved too little drive; `bounceBlocked` says every otherwise-qualifying
 * candidate would bounce the visit back onto a recently-left date.
 */
function candWithPairingFlags(cand, {
  needsPartnerCheck, needsNearbyPartnerCheck, needsAnyPartnerCheck, byCoVisitPairing, byNearbyMultiProperty,
}) {
  if (!needsPartnerCheck && !needsNearbyPartnerCheck && !needsAnyPartnerCheck) return cand;
  return {
    ...cand,
    ...(needsPartnerCheck ? {
      co_visit_pairing_required: true,
      ...(cand?.co_visit_same_hour === true ? { co_visit_same_hour_required: true } : {}),
      ...(byCoVisitPairing ? { co_visit_adjacency_required: true, co_visit_pairing_applied: true } : {}),
    } : {}),
    ...(needsNearbyPartnerCheck ? {
      nearby_multi_property_pairing_required: true,
      ...(byNearbyMultiProperty ? { nearby_multi_property_adjacency_required: true, nearby_multi_property_pairing_applied: true } : {}),
    } : {}),
    ...(needsAnyPartnerCheck ? { any_pairing_partner_required: true } : {}),
  };
}

function rankCandidates({ service, current, currentScore, scored, threshold, config, recentLeftDates = null }) {
  const forced = mustMove(service, current);
  const conflict = actionableConflict(current);
  const sameDayFirst = Boolean(conflict && conflict.kind === 'overlap');
  const rowCtx = { service, current, currentScore, threshold, config, forced, conflict, recentLeftDates };
  const rows = scored.map((entry, index) => scoreCandidateRow(entry, index, rowCtx));
  // Stable: ties keep encounter order (Array#sort is stable in V8). A
  // conflict move ranks by least added drive before score. A Sunday ranks
  // after every other day (the last resort, see the header).
  const byGain = (a, b) => (sameDayFirst ? Number(b.sameDay) - Number(a.sameDay) : 0)
    || Number(a.sunday) - Number(b.sunday)
    || (conflict ? b.saving - a.saving : 0) || b.gain - a.gain || a.index - b.index;
  // A same-day free hour still comes first for an overlap; then Sunday last, then bar before minutes rule.
  const qualifying = rows.filter((r) => r.qualifies).sort((a, b) => (sameDayFirst ? Number(b.sameDay) - Number(a.sameDay) : 0)
    || byBarThenSaving(a, b, 'byMinutes', byGain));
  const bouncedTop = pickBouncedTop(rows, forced, qualifying, byGain);
  const tightTop = pickTightArrivalTop(rows, forced, qualifying, bouncedTop, byGain);
  const pairProtectedTop = pickPairProtectedTop(rows, forced, qualifying, bouncedTop, tightTop, byGain);
  // Nothing qualifies: the audit shows the bounced/tight/pair-protected winner (if any), else the nearest miss.
  const top = qualifying[0] || bouncedTop || tightTop || pairProtectedTop || rows.slice().sort(byGain)[0] || null;
  const candWithPairingFlag = (r) => candWithPairingFlags(r.cand, r);
  return {
    best: top && candWithPairingFlag(top),
    bestScore: top && top.sc,
    gain: top ? top.gain : 0,
    qualifies: qualifying.length > 0,
    // The slot taken qualifies only by the minutes rule (audit + road floor).
    byMinutes: Boolean(qualifying[0] && qualifying[0].byMinutes),
    // The slot taken qualifies via same-tech co-visit pairing (0-detour adjacent stop).
    byCoVisitPairing: Boolean(qualifying[0] && qualifying[0].byCoVisitPairing),
    // The slot taken qualifies via nearby same-customer multi-property pairing (<= 2 mi adjacent stop).
    byNearbyMultiProperty: Boolean(qualifying[0] && qualifying[0].byNearbyMultiProperty),
    ...noQualifyingFlags({ qualifying, bouncedTop, tightTop, pairProtectedTop, top, forced, conflict, threshold }),
    // A visit in conflict that an ordinary optimization would move anyway:
    // it still moves after its overlapping partner has left.
    movesWithoutConflict: Boolean(conflict) && rows.some((r) => r.normalOk && !r.cand.past_cap),
    // ...and the slot it would take then: ranked by gain alone, the order of
    // a visit with no conflict (Codex #6207 r10 P2).
    ...normalBestOf(conflict, rows, service, config),
    ranked: qualifying.map(candWithPairingFlag),
    // The same list with each slot's score and gain (road-check.js).
    rankedRows: qualifying.map((r) => ({
      cand: candWithPairingFlag(r), sc: r.sc, gain: r.gain, byMinutes: r.byMinutes,
      byCoVisitPairing: r.byCoVisitPairing, pairingEligible: r.pairingOk,
      byNearbyMultiProperty: r.byNearbyMultiProperty, nearbyPairingEligible: r.nearbyPairingEligible,
    })),
  };
}

// Effective drive saving for ordering ALREADY-QUALIFYING candidates (strict
// weak ordering, transitive across every permutation; never changes which
// candidates qualify). Bounded to +-1.5 min (<= 3.0 min max swing between a
// matching-family day and an opposite-family day); when family ties are neutral
// (0), raw saving order and equal-saving co-visit tie-breaking stay unchanged.
function effectiveSaving(row) {
  const raw = Number(row.cand && row.cand.service_family_tie) || 0;
  return row.saving + Math.max(-FAMILY_TIE_BREAK_MAX_MIN, Math.min(FAMILY_TIE_BREAK_MAX_MIN, raw));
}

// Order of qualifying slots (strict weak ordering — transitive across every
// permutation): Sunday last (owner 2026-10-24); then bigger effective drive
// saving (modeled drive saving plus bounded <=3 min same-family tie-break);
// then same-tech co-visit pairing on saving ties; then exact same arrival
// start hour (owner 2026-12-01, one arrival window & one reminder); then
// nearby same-customer multi-property pairing (adjacent first); then `rest`.
function byBarThenSaving(a, b, _flag, rest) {
  return Number(a.sunday) - Number(b.sunday)
    || effectiveSaving(b) - effectiveSaving(a)
    || Number(Boolean(b.cand && b.cand.same_tech_co_visit)) - Number(Boolean(a.cand && a.cand.same_tech_co_visit))
    || Number(Boolean(b.cand && b.cand.same_hour_co_visit)) - Number(Boolean(a.cand && a.cand.same_hour_co_visit))
    || Number(Boolean(b.cand && b.cand.nearby_multi_property)) - Number(Boolean(a.cand && a.cand.nearby_multi_property))
    || Number(Boolean(b.cand && b.cand.adjacent_nearby_multi_property)) - Number(Boolean(a.cand && a.cand.adjacent_nearby_multi_property))
    || rest(a, b);
}

function normalBestOf(conflict, rows, service, config) {
  if (!conflict) return {};
  // A past_cap slot is in the list only for the conflict repair (legacyCap).
  // Ranked like an ordinary move: Sunday last, bigger drive saving first.
  const sorted = rows.filter((r) => r.normalOk && !r.cand.past_cap)
    .sort((a, b) => byBarThenSaving(a, b, 'minutesOk', (x, y) => y.gain - x.gain || x.index - y.index));
  const top = sorted[0];
  if (!top) return {};
  const projectedCand = (r) => candWithPairingFlags(r.cand, {
    needsPartnerCheck: Boolean(r.pairingOnly || r.cand?.co_visit_same_hour === true),
    needsNearbyPartnerCheck: Boolean(r.nearbyPairingOnly),
    byCoVisitPairing: r.pairingOnly,
    byNearbyMultiProperty: r.nearbyPairingOnly,
  });
  // The road floor the projected move must keep (road-check.js withProjectionChecked).
  return {
    normalBest: projectedCand(top),
    normalBestScore: top.sc,
    normalRankedRows: sorted.map((r) => ({
      cand: projectedCand(r), sc: r.sc, gain: r.gain, byMinutes: r.minutesOk,
      byCoVisitPairing: r.pairingOnly, pairingEligible: r.pairingOk,
      byNearbyMultiProperty: r.nearbyPairingOnly, nearbyPairingEligible: r.nearbyPairingEligible,
    })),
    ...(top.minutesOk ? { normalBestMinutesFloor: minutesRuleFloor(service, config) } : {}),
    ...(top.minutesOk && !(top.gain > 0) ? { normalBestNeedsRoad: true } : {}),
    ...(top.pairingOnly ? { normalBestByCoVisitPairing: true } : {}),
    ...(top.pairingOk ? { normalBestPairingEligible: true } : {}),
    ...(top.nearbyPairingOnly ? { normalBestByNearbyMultiProperty: true } : {}),
    ...(top.nearbyPairingEligible ? { normalBestNearbyPairingEligible: true } : {}),
  };
}

module.exports = {
  isUnplacedDueDate, isDayMove, driveSavingMinutes, moveGain, meetsDriveFloor, withinConflictCeiling, mustMove, rankCandidates,
  isSundayDate, minutesRuleOk, minutesRuleFloor, ownPreferenceScore, coVisitPairingOk, nearbyMultiPropertyPairingOk,
  breaksSameTechCoVisit, breaksNearbyMultiProperty, MIN_OPTIONAL_ARRIVAL_MARGIN_MINUTES, arrivalMarginTooTight,
};
