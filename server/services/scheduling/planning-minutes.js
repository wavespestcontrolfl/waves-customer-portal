/**
 * Owner planning minutes (2026-09-25; recurring pest and lawn 35 minutes
 * from 2026-10-30): how long a stop is expected to keep
 * the technician on site, for every route simulation — the booking picker,
 * the nightly reorder pass and the route-quality measurements all read it
 * through route-reorder-window-fit.js's workDuration, so the two sides of
 * scheduling plan the same day. Live with GATE_SCHEDULING_CAPACITY=true
 * (capacity mode) and with GATE_SCHEDULING_CAPACITY=plan (plan-only mode,
 * owner 2026-11-01: these minutes alone, with the one-hour slots, the 8 PM
 * day end and every other hour-mode rule kept; planningTableLive below).
 *
 * "The full hour is wrong": a one-hour arrival window is a promise about when
 * the truck arrives, not how long the work takes. Since 2026-11-26 the table
 * names every routine service (owner per-service table). Rows it does not
 * name (sized jobs such as exclusion, sanitation, bed bug, liquid termite and
 * lawn renovation; combined pest+lawn rows; unnamed services) return null and
 * keep the legacy window/estimate rule.
 *
 * It plans the stops ALREADY on a route, and (placedVisitMinutes, owner
 * 2026-10-30) the visit being placed when the table names its service and its
 * caller's allowance is the legacy hour or less, so an offer and the stops
 * behind it read one set of minutes. A placed visit the table does not name,
 * or one whose allowance is above the hour (add-on minutes, dead-rodent
 * attic, pest + termite), keeps the allowance its caller resolved (booking
 * funnel, estimate profile, re-service catalog) — arrival-route.js marks it
 * `planning_exempt`, and does so for every visit when planningMinutes is
 * false (the night arrival search). These are PLAN minutes only: every row
 * written keeps its one-hour window and estimate (owner 2026-09-25: "a
 * one-hour arrival window is a promise about when the truck arrives, not how
 * long the work takes").
 *
 * Live on the persisted `preserveCapacity` path too, not just the live gate:
 * a reservation_policy_version===2 hold accepted while GATE_SCHEDULING_CAPACITY
 * is rolled back still commits through prepareReservationCommit's
 * preserveCapacity option (slot-reservation.js), and must keep the SAME
 * planning minutes it was offered under — arrival-route.js stamps
 * `preserveCapacity` onto every row it hands to workDuration for exactly
 * this (Codex r1 P0).
 */
const { capacityEnabled } = require('./policy');
const { schedulingPlanMinutesOnly } = require('../../config/feature-gates');
const { isOneTimeLawnName } = require('../../config/one-time-lawn-names');
const { SERVICE_TIME_STANDARDS, PLANNING_MINUTES, isSecondStopFollowUp, sizedServiceMinutes, rodentBaitMinutes, isTermiteCheck, termiteCheckMinutes } = require('./service-time-standards');
const { lawnVisitMethod } = require('./lawn-visit-method');
const { dateOnlyString } = require('../../utils/date-only');

// Capacity mode plans the table, and so does plan-only mode
// (GATE_SCHEDULING_CAPACITY=plan): the 2026-11-01 back-test of Adam's
// 30 days against truck GPS arrivals put the table's arrival error at p50
// 26.5 / p90 63.8 min against 41.0 / 127.6 for the whole hour, which called
// 48 on-time stops late. Plan-only mode changes the minutes and nothing
// else: capacityEnabled() stays false for it.
function planningTableLive() {
  return capacityEnabled() || schedulingPlanMinutesOnly();
}

// The legacy default charge. A stored estimate above it is a real long job
// (e.g. pest + termite bait at 120) and is never planned shorter.
const LEGACY_DEFAULT_MINUTES = 60;
// Owner 2026-12-25: recurring pest, lawn and rodent bait take his times by property size, the same for every technician
// including admin (they replace the universal 25 / 20 of 2026-12-20).

const CADENCE = /quarterly|monthly|weekly|annual|every \d+ (weeks?|months?)|every other month/;
const ONE_TIME = /one[- ]?time/;

function isRecurring(stop, name) {
  if (ONE_TIME.test(name)) return false;
  return stop.is_recurring === true || CADENCE.test(name);
}

// Sized jobs (owner 2026-11-26: "big jobs use the minutes written on the
// job"): the table names none of them, so they keep the legacy
// window/estimate rule, and a stored estimate above the hour is always kept.
const SIZED_JOB = /exclusion|sanitation|wire mesh|roof[- ]entry|bird box|wildlife|bed ?bug|fumigat|trench|liquid|bora[- ]?care|pre[- ]?treat|installation|install\b|setup|set-up|dethatch|aerat|renovat|overseed|plugging|sod\b|misting|guarantee|membership/;
const LAWN_SPOT = /fire ant|insect spot|spot treatment|weed|soil test|pre-?emergent/;

const ROACH_RULES = [
  [/vehicle.*roach|roach.*vehicle/, 'vehicleRoach', 'vehicleRoachFollowUp'],
  [/german (cock)?roach/, 'germanRoach', 'germanRoachFollowUp'],
  [/roach/, 'cockroach', 'cockroachFollowUp'],
];

function pestMinutes(stop, name, opts) {
  const sizing = opts?.sizing ?? null;
  const newVisit = opts?.newVisit === true;
  const roach = ROACH_RULES.find(([re]) => re.test(name));
  if (roach) return PLANNING_MINUTES[isSecondStopFollowUp(stop) ? roach[2] : roach[1]];
  if (/vehicle|web sweep/.test(name)) return PLANNING_MINUTES.smallPestJob;
  let kind = 'quarterlyPest';
  if (newVisit || !isRecurring(stop, name)) kind = 'oneTimePest';
  else if (/semi[- ]?annual/.test(name)) kind = 'semiannualPest';
  else if (/bi-?monthly|every other month|every 2 months/.test(name)) kind = 'biMonthlyPest';
  else if (/monthly/.test(name)) kind = 'monthlyPest';
  const base = kind === 'quarterlyPest' ? PLANNING_MINUTES.recurringPest : PLANNING_MINUTES[kind];
  return sizedServiceMinutes(kind, sizing, { plan: true, newVisit }) ?? base;
}

function rodentTermiteMinutes(name, { sizing = null, newVisit = false, day } = {}) {
  if (/inspection|assessment/.test(name)) {
    return sizedServiceMinutes('assessment', sizing, { plan: true, newVisit }) ?? PLANNING_MINUTES.assessment;
  }
  if (/rodent/.test(name)) {
    if (/follow[- ]?up|trap check|trap[- ]only|retainer|commercial.*bait/.test(name)) return PLANNING_MINUTES.rodentCheck;
    if (/bait\s*station|\brodent[\s_]+bait\b/.test(name)) return rodentBaitMinutes(sizing, { install: newVisit, day });
    if (/trapping/.test(name)) {
      return sizedServiceMinutes('rodentTrapping', sizing, { plan: true, newVisit }) ?? PLANNING_MINUTES.rodentTrapping;
    }
    return sizedServiceMinutes('rodentTermite', sizing, { plan: true, newVisit }) ?? PLANNING_MINUTES.rodentTermite;
  }
  if (/spot|foam/.test(name)) return PLANNING_MINUTES.termiteTreatment;
  if (isTermiteCheck(name)) return termiteCheckMinutes(sizing, { install: newVisit });
  return PLANNING_MINUTES.rodentTermite;
}

const SIZED_SPECIALTY_RULES = [
  [/mosquito/, 'mosquito', PLANNING_MINUTES.mosquito],
  [/\bpalms?\b/, 'palm', SERVICE_TIME_STANDARDS.palm.planMinutes],
  [/tree|shrub/, 'treeShrub', PLANNING_MINUTES.treeShrub],
];

function specialtyMinutes(stop, name, { sizing = null, newVisit = false } = {}) {
  const sized = SIZED_SPECIALTY_RULES.find(([re]) => re.test(name));
  if (sized) return sizedServiceMinutes(sized[1], sizing, { plan: true, newVisit }) ?? sized[2];
  if (/honey ?bees?\b/.test(name)) return PLANNING_MINUTES.honeyBee;
  if (/\bbees?\b|wasp|hornet|yellow ?jacket|mud dauber|stinging insect/.test(name)) return PLANNING_MINUTES.stingingInsect;
  if (/flea|tick/.test(name)) return PLANNING_MINUTES[isSecondStopFollowUp(stop) ? 'fleaTickFollowUp' : 'fleaTick'];
  if (/roach|web sweep/.test(name)) return pestMinutes(stop, name, { sizing, newVisit });
  if (/trap[- ]only|trap check/.test(name)) return PLANNING_MINUTES.rodentCheck;
  return null;
}

function mistingMaintenanceMinutes(stop, name) {
  if (!/misting/.test(name) || /installation|install\b|setup|set-up|design|consult/.test(name)) return null;
  if (/refill/.test(name)) return PLANNING_MINUTES.mistingRefill;
  if (/service|plan|maintenance/.test(name)) {
    // A booked service-plan visit carrying a refill add-on stores its combined
    // duration (e.g. 30 + 20 = 50m) below the 60m legacy default; keep that
    // explicit combined duration instead of shrinking it back to 30m.
    const est = Number(stop?.estimated_duration_minutes) || 0;
    if (est > PLANNING_MINUTES.mistingServicePlan && est < LEGACY_DEFAULT_MINUTES) return est;
    return PLANNING_MINUTES.mistingServicePlan;
  }
  return null;
}

function lawnTableMinutes(stop, name, opts) {
  const sizing = opts?.sizing ?? null;
  const newVisit = opts?.newVisit === true;
  const lawnMethod = lawnVisitMethod({ ...stop, property_sizing: sizing });
  if (LAWN_SPOT.test(name) && !/fertiliz/.test(name)) return PLANNING_MINUTES.lawnSpot;
  if (!newVisit && !isRecurring(stop, name)) {
    return sizedServiceMinutes('lawnRound', sizing, { plan: true, lawnMethod }) ?? PLANNING_MINUTES.lawnRound;
  }
  const monthly = !newVisit && /^(?!.*\bbi[- ]?monthly\b).*\bmonthly\b/.test(name);
  const kind = monthly ? 'monthlyLawn' : 'recurringLawn';
  const base = PLANNING_MINUTES[kind] + (newVisit ? 5 : 0);
  return sizedServiceMinutes(kind, sizing, { plan: true, newVisit, lawnMethod }) ?? base;
}

function callbackTableMinutes(stop, name, sizing) {
  if (/rodent/.test(name) && /follow[- ]?up|trap check/.test(name)) return PLANNING_MINUTES.rodentCheck;
  if (stop.is_callback === true || /re-?service|callback/.test(name)) {
    if (/lawn|turf/.test(name)) return sizedServiceMinutes('lawnSpot', sizing) ?? PLANNING_MINUTES.lawnSpot;
    return PLANNING_MINUTES.reService;
  }
  return null;
}

// "Pest" and "weed" in a one-time lawn's name are the whole lawn's treatment, never a house visit or a spot spray.
function planningName(stop) {
  const name = String(stop.service_type || '').toLowerCase();
  return isOneTimeLawnName(name) ? 'one-time lawn care' : name;
}

// Owner 2026-12-26: "Leave WDO at 45 minutes for everything." No size, and no longer length stored on the visit, changes it.
const WDO = /wdo|wood[- ]destroying/;
const isWdoOnly = (name) => WDO.test(name) && !/\s\+\s/.test(name);

function tableMinutes(stop, { propertySizing = null, newVisit = false } = {}) {
  const name = planningName(stop);
  if (/\s\+\s/.test(name)) return null;
  if (WDO.test(name)) return PLANNING_MINUTES.wdoInspection;
  const sizing = propertySizing || stop.property_sizing || null;
  const cb = callbackTableMinutes(stop, name, sizing);
  if (cb != null) return cb;
  const misting = mistingMaintenanceMinutes(stop, name);
  if (misting != null) return misting;
  if (SIZED_JOB.test(name)) return null;
  if (/rodent|termite|foam|assessment|inspection/.test(name)) return rodentTermiteMinutes(name, { sizing, newVisit, day: dateOnlyString(stop.scheduled_date) });
  const pest = /pest/.test(name);
  const lawn = /lawn|turf/.test(name);
  const programs = [pest, lawn, /tree|shrub|\bpalms?\b/.test(name), /mosquito/.test(name)].filter(Boolean).length;
  if (programs > 1) return null;
  if (LAWN_SPOT.test(name) && !/fertiliz/.test(name)) return PLANNING_MINUTES.lawnSpot;
  if (lawn) return lawnTableMinutes(stop, name, { sizing, newVisit });
  return specialtyMinutes(stop, name, { sizing, newVisit }) ?? (pest ? pestMinutes(stop, name, { sizing, newVisit }) : null);
}

function deliberateEstimate(stop) {
  // window_end is duration-driven (AGENTS.md), so a stored estimate above the
  // legacy default is real work whether or not it matches the window span.
  // A wide window carrying the default estimate still plans at the table:
  // the span alone is never charged as work.
  if (isWdoOnly(planningName(stop))) return 0;
  const estimate = Number(stop.estimated_duration_minutes) || 0;
  return estimate > LEGACY_DEFAULT_MINUTES ? estimate : 0;
}

// Lines on a visit that are bills, not work: "Termite Bond Service (1-Year Term)", "Prior Unbilled Visit", setup fees, memberships.
const BILLING_ONLY = /\bbond\b|unbilled|\bfees?\b|membership|guarantee|discount|\bcredit\b/;

/** The services booked inside the visit that are work, not bills. */
const addOnWork = (stop) => (stop.property_sizing?.addOnVisits || []).filter((addOn) => !BILLING_ONLY.test(String(addOn.service_type || '').toLowerCase()));

/** Minutes of the services booked inside the visit (property-sizing-sync.js attachAddOnVisits), each at its own table time for this
 *  home (owner 2026-12-26). A line the table does not name adds nothing. */
function addOnMinutes(stop, own) {
  // A misting plan visit's stored 31 to 59 minutes is already its combined time.
  if (/misting/.test(planningName(stop)) && own > PLANNING_MINUTES.mistingServicePlan) return 0;
  const { scheduled_date } = stop;
  return addOnWork(stop)
    .reduce((sum, addOn) => sum + (tableMinutes({ ...addOn, scheduled_date }, { newVisit: addOn.is_new_visit === true }) ?? 0), 0);
}

/** Planned on-site minutes for one scheduled_services row, or null when the
 *  gate is off, the row is the visit being placed, or the table does not name
 *  its service. A capacity route group (arrival-route.js groupRouteStops —
 *  every stop, grouped or alone) already carries the sum of its members'
 *  planned minutes; its window span must not inflate that back to an hour. */
function plannedWorkMinutes(stop) {
  if (!stop || stop.planning_exempt) return null;
  // The row's own flag first: the night search stamps preserveCapacity on
  // every stop of every simulation step (arrival-route.js), and the gate read
  // behind planningTableLive is two process.env reads. In plan mode that read
  // was 4.5 of the 5.4 CPU-seconds the mode added to a 46-visit sample of the
  // 04:10 run (Nov 2 2026, the night the move checks ran out of time).
  if (!stop.preserveCapacity && !planningTableLive()) return null;
  if (stop.memberIds) return Number(stop.estimated_duration_minutes) || null;
  const planned = tableMinutes(stop, { newVisit: stop.is_new_visit === true });
  // A stored length above the hour already holds the services inside the visit.
  if (planned != null) return deliberateEstimate(stop) ? Math.max(planned, deliberateEstimate(stop)) : planned + addOnMinutes(stop, planned);
  // A joined label ("Quarterly Pest + Termite Bait Station Service") names no
  // single row, but its stored long estimate is still real work (as before
  // the 2026-11-26 table, when its first program matched and kept it).
  return /\s\+\s/.test(String(stop.service_type || '')) && deliberateEstimate(stop) ? deliberateEstimate(stop) : null;
}

/** Planned minutes for the visit BEING PLACED, or null to keep its caller's
 *  allowance. The table applies when it names the visit's service and the
 *  allowance is the legacy hour or less — the same line deliberateEstimate
 *  draws for the stops on the route, so a visit never plans differently
 *  placed than it does once placed. A longer allowance is real work (add-on
 *  minutes, dead-rodent attic 90, pest + termite 120) and never shrinks; a
 *  home that takes longer still than that plans at its size. A WDO is 45
 *  whatever the allowance (owner 2026-12-26).
 *  `combined_services` (find-time.js) marks a prospective visit that holds
 *  several services under one joined label, which names no single table row.
 *  Live in capacity or plan-only mode (planningTableLive), or on the
 *  persisted `preserveCapacity` path. */
function placedVisitMinutes(target, allowanceMinutes, { preserveCapacity = false } = {}) {
  if (!target || target.combined_services === true) return null;
  if (!planningTableLive() && !preserveCapacity) return null;
  const allowance = Number(allowanceMinutes);
  if (!(allowance > 0)) return null;
  const planned = tableMinutes(target, { newVisit: target.is_new_visit === true });
  if (planned == null) return null;
  if (allowance > LEGACY_DEFAULT_MINUTES && !isWdoOnly(planningName(target))) return planned > allowance ? planned : null;
  return planned + addOnMinutes(target, planned);
}

/** Planned minutes for the NEW visit a customer books online (the estimate
 *  page, /book, a text booking), for the travel-gap credit the offer and its
 *  booking check share (expected-service-minutes.js `newVisit`; owner
 *  2026-11-09, picker audit option A): every service the table names plans
 *  at the one-time 45, whatever its plan's cadence. A first visit is a full
 *  first service; a "Quarterly" label would otherwise read the recurring 35.
 *  The service's FAMILY decides, never its cadence words: the estimate page's
 *  label ("Lawn Care (Every 6 weeks)", or a bare "Lawn Care"), a combined
 *  hold's mix key ('lawn_care') and the hold row's name must all read alike,
 *  or a booking check could refuse the hour its offer showed. So the name is
 *  probed as recurring (a one-time lawn visit, which the table does not
 *  name, stays on the catalog) with engine-key underscores read as spaces.
 *  Null keeps the catalog: the table not live, a service it does not name,
 *  or an allowance above the legacy hour (real long work never shrinks). */
function newVisitMinutes(name, allowanceMinutes, propertySizing = null) {
  if (!planningTableLive()) return null;
  const allowance = Number(allowanceMinutes);
  const family = String(name || '').replace(/_/g, ' ');
  if (!(allowance > 0) || (allowance > LEGACY_DEFAULT_MINUTES && !isWdoOnly(family.toLowerCase()))) return null;
  const resolved = tableMinutes({ service_type: family, is_recurring: true }, { propertySizing, newVisit: true });
  if (resolved == null) return null;
  return Math.min(resolved, allowance);
}

module.exports = { PLANNING_MINUTES, addOnWork, tableMinutes, plannedWorkMinutes, placedVisitMinutes, newVisitMinutes, planningTableLive };
