/**
 * Placement scoring for auto-dispatch — PURE (no DB/I/O), unit-testable.
 *
 * 0–100, higher = better. Weights (sum 100):
 *   route efficiency 40 · customer preference 25 · technician 15
 *   route density 10 · workload balance 5 · same-tech continuity 5
 * Minus a stability penalty on candidates that move an already-moved visit.
 *
 * The same function scores the CURRENT placement and each candidate; the
 * orchestrator compares totals and only moves when the gain clears the
 * configured minimum (AUTO_DISPATCH_MIN_SCORE_IMPROVEMENT, points on this scale).
 *
 * GATE_AUTO_DISPATCH_SHARED_MODEL (owner-approved 2026-09-26, dispatch
 * backlog item 3): the stop-COUNT density term (WEIGHTS.density, "more
 * stops that day = better") is replaced by a stop-CLUSTER term at the SAME
 * 10-point weight — the share of the placement's day already within a few
 * miles of the visit (route-model.js clusterShare, on `p.same_area_share`),
 * and the stop-count workload term measures the day's planned route minutes
 * instead (`p.route_minutes`, see workloadScoreFor). Total weights and the
 * move thresholds are unchanged either way. Gate off, or a placement
 * carrying neither field (candidate-slots.js only populates them when the
 * gate is on): the legacy stop-count terms, byte for byte.
 */

const { autoDispatchSharedModelLive } = require('../../config/feature-gates');

const WEIGHTS = { route: 40, preference: 25, technician: 15, density: 10, workload: 5, continuity: 5 };
const DETOUR_CAP_MIN = 45;   // detour ≥ cap → 0 route-efficiency credit
const DENSITY_CAP = 6;       // stops/day at/above this → full density credit
const TIME_PROXIMITY_MIN = 90; // soft credit fades to 0 this many minutes outside the window
const CAPABILITY_FACTOR = { qualified: 1, review_required: 0.65, missing: 0.5, deactivated: 0 };

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function round2(v) { return Math.round(v * 100) / 100; }

function hhmmToMin(t) {
  if (!t) return null;
  const [h, m] = String(t).split(':').map(Number);
  if (Number.isNaN(h)) return null;
  return h * 60 + (m || 0);
}

// Weekday (0=Sun..6=Sat) of a YYYY-MM-DD calendar date, tz-independent (noon UTC).
function weekdayOf(dateStr) {
  if (!dateStr) return null;
  const d = new Date(`${String(dateStr).split('T')[0]}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : d.getUTCDay();
}

// --- workload balance: planned route minutes (shared model) or stop count
// (legacy). The legacy term gives full credit up to 6 stops and none at 10.
// The shared model measures the day as route-model.js's route_minutes — drive
// plus the owner planning minutes of every stop, the moving visit included
// (Codex r1: planning minutes must reach the comparison). Owner 2026-11-24
// *all rec*: a full day is 12 stops (owner 11-22), about 300 planning minutes
// (pest 25) plus about 180 drive = 480, so the term gives full credit up to
// 480 minutes and none at 570 (7:30 departure to the 17:00 day close,
// candidate-slots.js DAY_CLOSE). The old 360 / 600 bounds pushed visits off
// any day past about 6 stops. Same 5-point weight either way.
const ROUTE_MINUTES_FULL_CREDIT = 480;
const ROUTE_MINUTES_NO_CREDIT = 570;
function workloadScoreFor(p, stops) {
  if (autoDispatchSharedModelLive() && Number.isFinite(p.route_minutes)) {
    return WEIGHTS.workload * clamp(
      1 - (p.route_minutes - ROUTE_MINUTES_FULL_CREDIT) / (ROUTE_MINUTES_NO_CREDIT - ROUTE_MINUTES_FULL_CREDIT), 0, 1,
    );
  }
  return WEIGHTS.workload * (stops <= 6 ? 1 : clamp(1 - (stops - 6) / 4, 0, 1));
}

// --- route density: same-area clustering (shared model) or stop count
// (legacy) --- a separate function (rather than inline in
// scoreAppointmentPlacement) so its own branching doesn't add to that
// function's complexity count; see the module doc for the gate contract.
function densityOrClusterScore(p, stops) {
  const useClusterTerm = autoDispatchSharedModelLive() && Number.isFinite(p.same_area_share);
  return useClusterTerm
    ? WEIGHTS.density * clamp(p.same_area_share, 0, 1)
    : WEIGHTS.density * clamp(stops / DENSITY_CAP, 0, 1);
}

// --- time-of-day credit --- a separate function for the same complexity
// reason as densityOrClusterScore. `defaultTimeScore` is the share of the
// credit that came from the service-type DEFAULT window, not from a time the
// customer set: move-rules.js leaves it out of a day move's gain (owner
// 2026-10-09).
//
// GATE_AUTO_DISPATCH_DRY_TIME_ORDER (dry-time.js): with dry_time.counts_in_gain
// the default-window credit is reported as `dryTimeScore` instead, so
// total_without_default_time keeps it (a same-day re-time gains from it) and
// total_without_dry_time leaves it out (move-rules.js uses that for a day move).
function timeCreditFor(p, prefs, timeW, reasons) {
  const win = prefs.effective_time_window;
  const startMin = hhmmToMin(p.start_time);
  if (!win || startMin == null) return { timeScore: timeW, defaultTimeScore: 0, dryTimeScore: 0 }; // no usable window → neutral
  let timeScore = timeW;
  if (startMin >= win.startMin && startMin < win.endMin) {
    reasons.push(prefs.preferred_time_window ? 'MATCHES_PREFERRED_TIME' : 'MATCHES_SERVICE_TIME_DEFAULT');
  } else {
    const dist = Math.min(Math.abs(startMin - win.startMin), Math.abs(startMin - win.endMin));
    timeScore = timeW * clamp(1 - dist / TIME_PROXIMITY_MIN, 0, 1);
  }
  const defaultCredit = prefs.preferred_time_window ? 0 : timeScore;
  return prefs.dry_time?.counts_in_gain
    ? { timeScore, defaultTimeScore: 0, dryTimeScore: defaultCredit }
    : { timeScore, defaultTimeScore: defaultCredit, dryTimeScore: 0 };
}

// Score fields that exist only when the dry-time credit counts in the gain.
function dryTimeFields(prefs, raw, dryTimeScore) {
  if (!prefs.dry_time?.counts_in_gain) return {};
  return { dry_time_score: round2(dryTimeScore), total_without_dry_time: round2(clamp(raw - dryTimeScore, 0, 100)) };
}

/**
 * @param p  placement metrics { is_current, detour_minutes, stops_that_day,
 *           technician_id, date 'YYYY-MM-DD', start_time 'HH:MM', capability_level }
 * @param prefs normalized preferences (preferences.js)
 * @param ctx  { currentTechnicianId, changeCount }
 */
function scoreAppointmentPlacement(p, prefs, ctx = {}) {
  const reasons = [];

  // --- route efficiency (less detour = better) ---
  const detour = Math.max(0, p.detour_minutes || 0);
  const routeScore = WEIGHTS.route * clamp(1 - detour / DETOUR_CAP_MIN, 0, 1);

  // --- customer preference (day + time, split 50/50) ---
  const dayW = WEIGHTS.preference * 0.5;
  const timeW = WEIGHTS.preference * 0.5;
  let prefScore = 0;

  const dayIdx = prefs.preferred_day_indexes || [];
  if (dayIdx.length === 0) {
    prefScore += dayW; // no explicit day pref → neutral full credit
  } else {
    const dow = weekdayOf(p.date);
    if (dow != null && dayIdx.includes(dow)) {
      prefScore += dayW;
      reasons.push('MATCHES_PREFERRED_DAY');
    }
  }

  const { timeScore, defaultTimeScore, dryTimeScore } = timeCreditFor(p, prefs, timeW, reasons);
  prefScore += timeScore;

  // --- technician skill ---
  const techScore = WEIGHTS.technician * (CAPABILITY_FACTOR[p.capability_level] ?? 0.5);

  // --- route density: same-area clustering (shared model) or stop count (legacy) ---
  const stops = p.stops_that_day || 0;
  const densityScore = densityOrClusterScore(p, stops);

  // --- workload balance (penalize overloaded days) ---
  const workloadScore = workloadScoreFor(p, stops);

  // --- same-technician continuity ---
  let continuityScore = 0;
  if (p.is_current) {
    continuityScore = WEIGHTS.continuity; // staying put keeps its tech
  } else if (ctx.currentTechnicianId && p.technician_id
    && String(ctx.currentTechnicianId) === String(p.technician_id)) {
    continuityScore = WEIGHTS.continuity;
  }

  // --- stability penalty (candidates only): discourage re-moving a moved visit ---
  let stabilityPenalty = 0;
  if (!p.is_current && (ctx.changeCount || 0) > 0) {
    stabilityPenalty = Math.min(15, 5 * ctx.changeCount);
  }
  if (!p.is_current && p.same_tech_co_visit === true) {
    reasons.push('PAIRED_SAME_TECH_CO_VISIT');
  }
  if (!p.is_current && p.nearby_multi_property === true) {
    reasons.push('PAIRED_NEARBY_MULTI_PROPERTY');
  }

  const raw = routeScore + prefScore + techScore + densityScore + workloadScore + continuityScore - stabilityPenalty;
  const total = clamp(raw, 0, 100);

  return {
    total_score: round2(total),
    // The same total with the default-time credit left out BEFORE the clamp
    // (move-rules.js compares day moves on it; subtracting the credit from a
    // clamped total under-counts a placement at the cap, Codex #6207 r7 P2).
    total_without_default_time: round2(clamp(raw - defaultTimeScore, 0, 100)),
    route_efficiency_score: round2(routeScore),
    customer_preference_score: round2(prefScore),
    default_time_score: round2(defaultTimeScore),
    technician_score: round2(techScore),
    density_score: round2(densityScore),
    workload_score: round2(workloadScore),
    continuity_score: round2(continuityScore),
    stability_penalty: round2(stabilityPenalty),
    reason_codes: reasons,
    ...dryTimeFields(prefs, raw, dryTimeScore),
  };
}

module.exports = {
  scoreAppointmentPlacement, WEIGHTS, weekdayOf,
  _internals: { hhmmToMin, ROUTE_MINUTES_FULL_CREDIT, ROUTE_MINUTES_NO_CREDIT, workloadScoreFor },
};
