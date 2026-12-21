/**
 * Auto-Dispatch configuration.
 *
 * All knobs are env-driven with conservative defaults. The resolved object is
 * snapshotted into auto_dispatch_runs.config_snapshot on every run so a past
 * run's behavior is always reconstructable even after the env changes.
 *
 * Safety posture: dry_run by default, capped changes per run, customer
 * notifications OFF (the move itself is silent — comms are a separate, gated
 * step). The day-move guard (guardMode) is one of three: 'legacy' = the flat
 * lock window (lockWindowDays, 14 days by default); 'tiers' (GATE_ROUTE_TIERS) =
 * the days-out tier ladder with a 5-day destination floor; 'flex'
 * (GATE_AUTO_DISPATCH_FLEX_TIER, wins over tiers) = a 73-hour freeze and a
 * 5-day destination floor. Since owner 2026-11-03 that freeze is 24 hours
 * (25 in flex) for both modes.
 */

function intEnv(name, def, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = process.env[name];
  if (raw == null || raw === '') return def;
  const n = parseInt(raw, 10);
  if (Number.isNaN(n)) return def;
  return Math.min(max, Math.max(min, n));
}

function boolEnv(name, def) {
  const raw = process.env[name];
  if (raw == null || raw === '') return def;
  return raw === 'true';
}

// GATE_ROUTE_TIERS is read at CALL time through the shared gate parser (same
// pattern as the other redeploy-free gates, and for the same reason: it swaps the
// eligibility/window math auto-dispatch ranks slots with, and gate OFF must be
// byte-for-byte the legacy flat-lock behavior — so the flip is a deliberate,
// redeploy-free act in EVERY environment, never an ambient dev default).
function isRouteTiersEnabled() {
  const { gateEnvValue } = require('../../config/feature-gates');
  try {
    return gateEnvValue('GATE_ROUTE_TIERS');
  } catch (_) {
    return false; // gate unreadable ⇒ off (fail closed to legacy behavior)
  }
}

// GATE_AUTO_DISPATCH_FLEX_TIER — same call-time/fail-closed convention as
// isRouteTiersEnabled above (the flip swaps which day-move window the run
// uses, so it must never be an ambient dev default and never crash the
// config resolution). See feature-gates.js for the full rationale.
function isFlexTierEnabled() {
  const { gateEnvValue } = require('../../config/feature-gates');
  try {
    return gateEnvValue('GATE_AUTO_DISPATCH_FLEX_TIER');
  } catch (_) {
    return false;
  }
}

// GATE_AUTO_DISPATCH_CONFLICT_MOVES: same call-time, fail-closed convention.
function isConflictMovesEnabled() {
  const { gateEnvValue } = require('../../config/feature-gates');
  try {
    return gateEnvValue('GATE_AUTO_DISPATCH_CONFLICT_MOVES');
  } catch (_) {
    return false;
  }
}

const VALID_MODES = new Set(['dry_run', 'apply']);

/**
 * Server-side master switch for actually mutating appointments. Apply mode is
 * IMPOSSIBLE — from cron OR a manual admin run — unless this is explicitly set.
 * Keeps the dry-run validation period safe even though requireAdmin callers can
 * pass {mode:'apply'}: an overrides.mode of 'apply' is downgraded to dry_run
 * here when the gate is off (defense in depth; the route also 403s).
 */
function isApplyAllowed() {
  return process.env.AUTO_DISPATCH_ALLOW_APPLY === 'true';
}

// The web flow may hand off future appointments only when the existing cron
// can place them. Use the same gates and effective mode as the scheduler.
function isCustomerRecurringDispatchEnabled() {
  const { gateEnvValue, isEnabled } = require('../../config/feature-gates');
  const config = getAutoDispatchConfig();
  return gateEnvValue('GATE_CUSTOMER_RECURRING_DISPATCH')
    && isEnabled('cronJobs') && isEnabled('autoDispatch')
    && config.mode === 'apply' && config.maxChangesPerRun > 0
    && !config.requirePortalPreferences;
}

// GATE_AUTO_DISPATCH_ROAD_CHECK: same call-time, fail-closed convention.
function isRoadCheckEnabled() {
  const { gateEnvValue, autoDispatchSharedModelLive } = require('../../config/feature-gates');
  try {
    // The road legs are the shared model's own (candidate-slots.js builds
    // them only on that path), so without that gate there is nothing to measure.
    return gateEnvValue('GATE_AUTO_DISPATCH_ROAD_CHECK') && autoDispatchSharedModelLive();
  } catch (_) {
    return false;
  }
}

// GATE_AUTO_DISPATCH_PROOFREADER: same call-time, fail-closed convention.
function isProofreaderEnabled() {
  const { gateEnvValue } = require('../../config/feature-gates');
  try {
    return gateEnvValue('GATE_AUTO_DISPATCH_PROOFREADER');
  } catch (_) {
    return false;
  }
}

// GATE_AUTO_DISPATCH_CO_VISIT_PAIRING: strict 'true', dark by default.
// Gates pairing-only moves below the ordinary score/drive bar (which can invoke
// the paid nightly move proofreader); tiebreaker + pair protection stay live.
function isCoVisitPairingEnabled() {
  const { autoDispatchCoVisitPairingLive } = require('../../config/feature-gates');
  try {
    return typeof autoDispatchCoVisitPairingLive === 'function' && autoDispatchCoVisitPairingLive();
  } catch (_) {
    return false;
  }
}

// GATE_AUTO_DISPATCH_NEARBY_MULTI_PROPERTY: strict 'true', dark by default.
// Gates below-bar nearby multi-property pairing moves (which widen paid Google
// Route Matrix checks and proofreader calls); tiebreaker + pair protection stay live.
function isNearbyMultiPropertyPairingEnabled() {
  const { autoDispatchNearbyMultiPropertyLive } = require('../../config/feature-gates');
  try {
    return typeof autoDispatchNearbyMultiPropertyLive === 'function' && autoDispatchNearbyMultiPropertyLive();
  } catch (_) {
    return false;
  }
}

// GATE_AUTO_DISPATCH_ARRIVAL_SEARCH: 'shadow', 'true' or 'off', same
// call-time, fail-closed convention. Off unless the shared model is on: an
// arrival-search slot may sit in an hour the writer's one-stop-per-hour probe
// refuses, and only the shared model's slot_taken filter drops those before
// the write (the 2026-09-26 night with GATE_SCHEDULING_CAPACITY on: 72 failed
// writes, all SLOT_TAKEN).
function arrivalSearchMode() {
  const { autoDispatchArrivalSearchMode, autoDispatchSharedModelLive } = require('../../config/feature-gates');
  try {
    return autoDispatchSharedModelLive() ? autoDispatchArrivalSearchMode() : 'off';
  } catch {
    return 'off';
  }
}

// GATE_AUTO_DISPATCH_DAY_RULES, same call-time, fail-closed convention.
function dayRulesEnabled() {
  const { autoDispatchDayRulesLive } = require('../../config/feature-gates');
  try {
    return autoDispatchDayRulesLive() === true;
  } catch {
    return false;
  }
}

// GATE_AUTO_DISPATCH_KEEP_TECH, same call-time, fail-closed convention.
function keepTechEnabled() {
  const { autoDispatchKeepTechLive } = require('../../config/feature-gates');
  try {
    return autoDispatchKeepTechLive() === true;
  } catch {
    return false;
  }
}

function loneStopClearConfig(overrides) {
  return {
    // LONE-STOP DAY CLEAR (owner 2026-12-21): post-Pass-2 pass that clears a
    // true 1-stop tech-day onto an active non-Sunday workday when real Google
    // roads confirm >= minDayMoveDriveSavingMinutes saved (capped at 1 clear
    // per visit ever). 0 = off.
    loneStopClearMaxPerRun: overrides.loneStopClearMaxPerRun
      ?? intEnv('AUTO_DISPATCH_LONE_STOP_CLEAR_MAX_PER_RUN', 3, { min: 0, max: 20 }),
  };
}

function pairingRuleConfig(overrides) {
  const specs = [
    ['coVisitPairingEnabled', isCoVisitPairingEnabled],
    ['nearbyMultiPropertyPairingEnabled', isNearbyMultiPropertyPairingEnabled],
  ];
  const out = {};
  for (const [key, fallback] of specs) {
    out[key] = overrides[key] ?? fallback();
  }
  return out;
}

// The 2026-10-09 move rules (move-rules.js), resolved apart from
// getAutoDispatchConfig to keep that function inside its complexity budget.
function moveRuleConfig(overrides, flexTierEnabled) {
  return {
    // A DAY move must save at least this many modeled drive minutes on the
    // visit's own detour (owner 2026-10-09: 16 of 50 moves in a week cleared
    // the score bar on the default time window and a lighter day alone, some
    // with no drive saved). A same-day re-time is held to it too. 0 = off.
    minDayMoveDriveSavingMinutes: overrides.minDayMoveDriveSavingMinutes
      ?? intEnv('AUTO_DISPATCH_MIN_DAY_MOVE_DRIVE_SAVING_MINUTES', 6, { min: 0, max: 120 }),
    // MINUTES RULE (owner 2026-11-24 *all rec*): a first day move saving this
    // many modeled detour minutes (and as many on real roads) qualifies below
    // the score bar when preference and technician fit do not drop
    // (move-rules.js minutesRuleOk). 0 = off.
    minutesRuleSavingMinutes: overrides.minutesRuleSavingMinutes
      ?? intEnv('AUTO_DISPATCH_MINUTES_RULE_SAVING_MINUTES', 10, { min: 0, max: 120 }),
    // The same rule for a visit already moved once (owner 2026-11-24 "do whatever
    // you rec": 15 minutes in place of the 20-point re-move bar). 0 = off.
    minutesRuleSecondMoveSavingMinutes: overrides.minutesRuleSecondMoveSavingMinutes
      ?? intEnv('AUTO_DISPATCH_MINUTES_RULE_SECOND_MOVE_SAVING_MINUTES', 15, { min: 0, max: 120 }),
    // CONFLICT MOVES (GATE_AUTO_DISPATCH_CONFLICT_MOVES): a visit that overlaps
    // another customer's stop, or sits on an owner blackout day, moves to the
    // best legal slot without the score bar. See current-conflict.js.
    conflictMovesEnabled: overrides.conflictMovesEnabled ?? isConflictMovesEnabled(),
    // The most modeled drive a conflict move may ADD to the visit's own detour
    // (read-only replay 2026-10-09: 13 of 28 overlap moves added drive, up to
    // 49 minutes). Past it the visit stays and needs a person. Applies to a
    // closed-day move too. Owner decision pending on the number.
    conflictMaxAddedDriveMinutes: overrides.conflictMaxAddedDriveMinutes
      ?? intEnv('AUTO_DISPATCH_CONFLICT_MAX_ADDED_DRIVE_MINUTES', 15, { min: 0, max: 240 }),
    // The most automatic DAY moves one visit may have, counted from the durable
    // reschedule_log (move-limit.js). Under the flex tier the default is 0 = no
    // limit, since the owner's 2026-11-22 "this is all too limiting": every flex
    // move stays inside its band around the visit's durable original date, a
    // second move needs the higher re-move score (removeStabilityFloor), and
    // nothing moves inside 25 hours or after a time was told. The route-tiers
    // and legacy guards search around the CURRENT date, so there the 2026-10-09
    // default of 2 ("at most two") stays: the cap is what stops nightly drift.
    // The env var overrides both. When on: a same-day change of the hour does not
    // count (owner 2026-11-22, "days"); a forced move of a placed visit counts
    // when it changes the day; the first placement of a visit with no arrival
    // window never counts.
    maxAutoMovesPerVisit: overrides.maxAutoMovesPerVisit
      ?? intEnv('AUTO_DISPATCH_MAX_MOVES_PER_VISIT', flexTierEnabled ? 0 : 2, { min: 0, max: 20 }),
    // BOUNCE COOLDOWN (bounce-guard.js): under flex mode there is no per-visit
    // move-count cap, so an ordinary optimization may not bounce a visit BACK
    // onto a date auto-dispatch moved it off within this many days. Default 30
    // covers the full 30-day lookahead horizon while leaving forward moves
    // uncapped. Conflict moves, first placements, and same-day re-times are
    // exempt. 0 = off.
    bounceCooldownDays: overrides.bounceCooldownDays
      ?? intEnv('AUTO_DISPATCH_BOUNCE_COOLDOWN_DAYS', flexTierEnabled ? 30 : 0, { min: 0, max: 60 }),
    // ROAD CHECK (GATE_AUTO_DISPATCH_ROAD_CHECK, road-check.js): an ordinary
    // move's drive saving is measured again on Google's traffic-aware roads
    // before the visit moves. The cap is the most route-matrix legs one run
    // may buy; past it a move is judged on the model alone.
    roadCheckEnabled: overrides.roadCheckEnabled ?? isRoadCheckEnabled(),
    roadCheckMaxElements: overrides.roadCheckMaxElements
      ?? intEnv('AUTO_DISPATCH_ROAD_CHECK_MAX_ELEMENTS', 600, { min: 0, max: 5000 }),
    // In apply mode, pass 1 judges on the model and Google is asked only in
    // pass 2, for a move about to be written (never for a cap-held one; owner
    // 2026-10-28, Google cost "way too high"). Dry runs ask in pass 1
    // (road-check.js deferredToApply).
    // MOVE PROOFREADER (GATE_AUTO_DISPATCH_PROOFREADER, proofreader/nightly.js;
    // owner 2026-10-12): one model reads the customer record before a move in
    // apply mode. Allow moves the visit; hold and unknown leave it, and an
    // unknown tells a person. The cap is the most model calls one run may
    // make; past it a move waits for the next run.
    proofreaderEnabled: overrides.proofreaderEnabled ?? isProofreaderEnabled(),
    proofreaderMaxCalls: overrides.proofreaderMaxCalls
      ?? intEnv('AUTO_DISPATCH_PROOFREADER_MAX_CALLS', 60, { min: 0, max: 1000 }),
    // No proofreader call starts later than this many seconds into the run.
    // The 04:10 run holds the writer lock the 04:20 route reorder needs; a
    // call can take two minutes, so 300 ends the last one by about 04:17.
    proofreaderDeadlineSeconds: overrides.proofreaderDeadlineSeconds
      ?? intEnv('AUTO_DISPATCH_PROOFREADER_DEADLINE_SECONDS', 300, { min: 0, max: 3600 }),
    // ARRIVAL SEARCH (GATE_AUTO_DISPATCH_ARRIVAL_SEARCH, owner 2026-10-24):
    // 'true' = the candidate search uses find-time's arrival-window engine
    // (candidate-slots.js); 'shadow' = the run also records what that search
    // would do for each visit and decides on today's search; 'off' = today.
    arrivalSearch: overrides.arrivalSearch ?? arrivalSearchMode(),
    // DAY RULES (GATE_AUTO_DISPATCH_DAY_RULES, owner 2026-10-24): Sundays are
    // searched, as the last resort (move-rules.js), and the van leaves at the
    // Settings departure time (index.js reads it once per run). The cap is
    // the most visits one run moves onto a Sunday; past it a Sunday move
    // waits for the next run. 0 = no Sunday moves.
    dayRules: overrides.dayRules ?? dayRulesEnabled(),
    maxSundayMovesPerRun: overrides.maxSundayMovesPerRun
      ?? intEnv('AUTO_DISPATCH_MAX_SUNDAY_MOVES_PER_RUN', 2, { min: 0, max: 1000 }),
    // KEEP TECH (GATE_AUTO_DISPATCH_KEEP_TECH, owner 2026-10-25): a visit that
    // has a technician stays with that technician. The candidate search drops
    // other technicians' slots (`other_tech`) and apply.js refuses a change
    // (TECH_CHANGE_BLOCKED). Unassigned visits are unchanged.
    keepTech: overrides.keepTech ?? keepTechEnabled(),
    // W20 (owner 2026-11-26): day-only confirmations are NOT frozen before the 72h reminder;
    // only explicit time-window promises freeze the slot (told-visits.js NIGHT_FREEZE_ANY_PROMISE).
    // Kept in config_snapshot as a recorded fact: AutoDispatchPage.jsx reads it to state the rule
    // each run used — older snapshots saved with dayOnlyPromise: true still show "its day or time",
    // while new runs record false and show "its time".
    dayOnlyPromise: require('./told-visits').NIGHT_FREEZE_ANY_PROMISE === true,
  };
}

/**
 * Resolve the effective config. `overrides` (e.g. from the manual-run admin
 * endpoint) win over env; `mode` is always validated to dry_run|apply and is
 * force-downgraded to dry_run unless the server apply gate is enabled.
 */
function getAutoDispatchConfig(overrides = {}) {
  const envMode = process.env.AUTO_DISPATCH_MODE;
  let mode = overrides.mode || (VALID_MODES.has(envMode) ? envMode : 'dry_run');
  if (!VALID_MODES.has(mode)) mode = 'dry_run';

  const applyAllowed = isApplyAllowed();
  const applyBlocked = mode === 'apply' && !applyAllowed;
  if (applyBlocked) mode = 'dry_run'; // hard safety: never mutate without the gate

  const routeTiersEnabled = overrides.routeTiersEnabled ?? isRouteTiersEnabled();
  const flexTierEnabled = overrides.flexTierEnabled ?? isFlexTierEnabled();

  return {
    mode,
    applyAllowed,
    applyBlocked,
    lockWindowDays: overrides.lockWindowDays
      ?? intEnv('AUTO_DISPATCH_LOCK_WINDOW_DAYS', 14, { min: 0, max: 365 }),
    lookaheadDays: overrides.lookaheadDays
      ?? intEnv('AUTO_DISPATCH_LOOKAHEAD_DAYS', 90, { min: 1, max: 365 }),
    // Candidate slots are searched within ± this many days of the visit's
    // existing scheduled_date, so route optimization can't collapse the
    // recurring cadence by pulling the visit far from its intended date.
    dateToleranceDays: overrides.dateToleranceDays
      ?? intEnv('AUTO_DISPATCH_DATE_TOLERANCE_DAYS', 7, { min: 1, max: 60 }),
    minScoreImprovement: overrides.minScoreImprovement
      ?? intEnv('AUTO_DISPATCH_MIN_SCORE_IMPROVEMENT', 15, { min: 0, max: 100 }),
    ...moveRuleConfig(overrides, flexTierEnabled),
    ...loneStopClearConfig(overrides),
    ...pairingRuleConfig(overrides),
    maxChangesPerRun: overrides.maxChangesPerRun
      ?? intEnv('AUTO_DISPATCH_MAX_CHANGES_PER_RUN', 100, { min: 0, max: 100000 }),
    // Self-heal: per-run cap on geocoding MISSING_GEO customers (each is a Google
    // Geocoding API call). The set shrinks as customers get geocoded, so this
    // mainly bounds the first run / a surge of new customers.
    maxGeocodesPerRun: overrides.maxGeocodesPerRun
      ?? intEnv('AUTO_DISPATCH_MAX_GEOCODES_PER_RUN', 50, { min: 0, max: 5000 }),
    requirePortalPreferences: overrides.requirePortalPreferences
      ?? boolEnv('AUTO_DISPATCH_REQUIRE_PORTAL_PREFERENCES', false),
    notifyCustomers: overrides.notifyCustomers
      ?? boolEnv('AUTO_DISPATCH_NOTIFY_CUSTOMERS', false),
    // The largest improvement is enough to justify moving an already-moved
    // appointment a second time (defeats the stability penalty). Keeps the
    // job from thrashing the same customer across daily runs.
    removeStabilityFloor: overrides.removeStabilityFloor
      ?? intEnv('AUTO_DISPATCH_RESTABILIZE_IMPROVEMENT', 35, { min: 0, max: 100 }),
    // ROUTE-TIERS: when true, the flat lock window above is replaced by the
    // tier ladder in ./route-tiers.js (radius by days-out + drift budget +
    // destination floor + reminder freeze). When false, NOTHING tier-related
    // runs — behavior is the legacy flat lock, byte for byte.
    routeTiersEnabled,
    // FLEX-TIER: when true, auto-dispatch's day-move guard is the Flexible
    // tier (flex-tier.js: 25h night freeze, a ±5-day radius (±7 for a visit that repeats every 8 weeks or less often) clamped by the
    // series' adjacent occurrence) instead of the route-tiers days-out
    // ladder. Independent of routeTiersEnabled; guardMode below gives this
    // one precedence when both are somehow on.
    flexTierEnabled,
    // The ONE resolved day-move guard for this run/config — 'flex' | 'tiers'
    // | 'legacy'. Derived here (not re-derived per caller) so it is the
    // SINGLE source of truth for every consumer: the orchestrator's per-visit
    // guard (index.js) AND apply.js's grouped-member guard, which receives
    // this same config object — a grouped move's siblings are always
    // checked under the identical mode as the tapped row that triggered it.
    guardMode: flexTierEnabled ? 'flex' : (routeTiersEnabled ? 'tiers' : 'legacy'),
    ...flexPolicyFacts(flexTierEnabled),
  };
}

// What the admin page states for a flex run (AutoDispatchPage policyText), saved in config_snapshot so a run keeps
// the rule it ran under: the night freeze in hours (the run always passes lock24h, owner 2026-11-03) and the widest
// band (±7, owner 2026-11-22) and the 2-month band (±6, owner 2026-11-24); flexBandRadius decides which visits get them. A run saved before these fields existed
// has neither, and the page then states only what every flex run had in common.
function flexPolicyFacts(flexTierEnabled) {
  if (!flexTierEnabled) return {};
  const flexTier = require('./flex-tier');
  return { flexFreezeHours: flexTier.flexFreezeHoursFor(true), flexWideRadiusDays: flexTier.FLEX_TIER_WIDE_RADIUS_DAYS, flexBimonthlyRadiusDays: flexTier.FLEX_TIER_BIMONTHLY_RADIUS_DAYS };
}

module.exports = {
  getAutoDispatchConfig, isApplyAllowed, isRouteTiersEnabled, isFlexTierEnabled, isConflictMovesEnabled, isRoadCheckEnabled, isProofreaderEnabled, isCoVisitPairingEnabled, isNearbyMultiPropertyPairingEnabled, isCustomerRecurringDispatchEnabled, VALID_MODES,
};
