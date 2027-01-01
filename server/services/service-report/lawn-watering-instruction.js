'use strict';

// The one watering instruction for a lawn visit (pure module, no db, no clock).
//
// Input: the per-product watering rules frozen with the visit (see
// lawn-watering-rule.js), the completion time, and the customer's runtime
// facts. Output: ONE object that the aftercare writer, the banner payload and
// the weekly-plan not-before overlay all read, so the surfaces cannot
// disagree.
//
//   state 'hold'               skip turf watering until a clock time
//   state 'water_in'           water in by a clock time
//   state 'hold_then_water_in' hold, then water in
//   state 'none'               every product resolved, none asks for anything
//   state null                 no claim (fail closed: existing aftercare stays)
//
// Mixed-visit rules, in order:
//   A. any applied product with no rule -> no claim; no other product may
//      force a direction over it.
//   B. until-dry + timed hold -> ONE hold keeping both conditions (the clock
//      time, and not before the treatment has dried).
//   C. hold + water-in -> hold, then water in. The water-in deadline is
//      completion + the rule's window while the hold ends before it. When a
//      TIMED hold reaches that deadline (owner 2026-10-09: every post-emergent
//      herbicide holds 24 hours, and the pre-emergents it rides with water in
//      within 24), the water-in follows the hold: the deadline is re-anchored
//      to the printed hold end + the window ("Skip ... until Sat 10 AM. After
//      that, water in ... by Sun 10 AM"). An until-dry hold with no recorded
//      hours has no printed end, so its synthetic floor never anchors a
//      deadline: a window it reaches is still no claim, for review. Hold end
//      = completion + longest timed hold rounded UP to the clock hour in ET.
//
//   M. (owner 2026-12-30) a hold is PRINTED as the first 4 AM after it ends
//      ("Skip ... until Fri 4 AM"), never as an evening clock time and never
//      with "and the treatment is dry" beside it: by then it is. Only later
//      than the hold the rules ask for, never earlier. A water-in whose run
//      does not fit after that 4 AM keeps the hold's own end (morningHold).
//
//   E. (labelFirst only) a water-in whose window the LABEL writes, a
//      same-day rule (Dylox, water_in_same_day) or a label_window, counts
//      from the application and never follows a hold (owner 2026-10-24:
//      when products clash, check the labels; no office alert). When a hold
//      leaves it no honest deadline (judged by the windows that clash, never
//      by a label window that already fits):
//      E1. as few holds as the clash needs, latest-ending first, shorten to
//          their label_minimum (the owner's 24-hour herbicide hold, a "for
//          best results" line). A label direction (every same-day rule,
//          label_window 'directs') shortens any such hold; a 'best_results'
//          window (T-Storm 2G) shortens only our own rule, never a hold whose
//          part above the minimum is the label's own "for best results" line
//          (label_best_results). A hold with no minimum is the label's own
//          direction and stays. Drying is then judged with SAME_DAY_DRY_HOURS
//          instead of the six-hour floor (a spray on turf dries well inside
//          it in daylight).
//      E2. a 'best_results' window beside a hold it may not shorten follows
//          that hold, as in rule C: both lines are only "for best results",
//          so the hold goes first, then the window.
//      E3. late day, a same-day water-in still without room: an hours
//          minimum the data marks advisory (label_minimum.advisory: a rainfast
//          figure or "avoid applying when rain is forecast", never a "do not
//          irrigate" direction) ends by LATE_HOLD_END, so a full run fits
//          before the day ends. Any other minimum stays.
//      Still no deadline: no claim (water_in_conflict). Two label directions
//      that leave no full run (Dylox with Anuew EZ, "Do not irrigate treated
//      area for 4 hours", after about 5 PM) go to the technician, who must not
//      water during the hold either (lawn-watering-tech-note.js).
//   Y. (labelFirst only) a hold that only protects a bait
//      (yields_to_label_water_in: Advion Insect Granule, whose label only
//      warns that water may weaken it) gives way to a water-in the label
//      directs. instruction.yielded names the bait and the water-in, for the
//      staff note on the next visit.
//   H. (labelFirst only) beside any hold, a water-in with beside_hold_by_hours
//      (a humectant: its maker's "within 24 hours" root-zone step) uses that
//      window, so it follows the hold (rule C) instead of asking for a one-
//      or two-hour rinse that no hold leaves room for (owner 2026-10-24).
//
//   D. a water-in whose window is longer than LONG_WINDOW_HOURS (a
//      pre-emergent: the label allows 14 days to get its ½ inch, owner
//      2026-10-09 "follow the labels") is never a special run: it is one
//      "needs about ½ inch of water by <date>. Rain and your regular watering
//      both count." line with no minutes. It never merges with a short
//      water-in (Arena, Dylox, a fertilizer): the short one keeps its own amount
//      and deadline, and the long line follows it ("In all, ..."). A long-only
//      visit records instruction.longWindow = true. A visit with both records
//      instruction.later = { at, state, lines }: from the short water-in's own
//      deadline (`at`) the live banner prints only the long line, so a
//      deadline that has passed is never shown as current.
//
// Minutes ladder for a water-in (NEVER assumes there is no sprinkler system):
//   1. customer's measured rate (typed inches per week + run minutes + days
//      + one turf head type, via @waves/irrigation-runtime)
//   2. one turf head type on file      -> owner head table (spray 15, rotor 40
//      minutes per quarter inch)
//   3. both head types / nothing on file -> both generic figures
//   4. a head type on file but unusable (drip only, unrecognised) -> "one full
//      cycle"
// No flag ever means "no system": irrigation_system false is a legacy default
// and every other reader treats it as "do not count the schedule", so it (and
// true) are ignored here.
// Generic copy prints minutes only, never "about a quarter inch": at the UF
// rates the runtime uses those minutes are really 0.33-0.38 inch.
// For the "generic" basis only (step 3, no head type on file): the rule-of-thumb
// figures are not the customer's system, so a completion built with
// `plainWhenNoSetup` states the AMOUNT and no minutes ("with about ½ inch by
// ..."), and records instruction.amountOnly (owner 2026-10-08, permanent and
// ungated since 2026-10-09: minutes only when the customer's portal setup gives
// them). The caller passes it at completion (the instruction is then FROZEN);
// an unfrozen re-render passes nothing. This module reads no gate.
//
// Mowing is a SEPARATE result (instruction.mowHold, never part of `lines`: the
// watering text sends `lines` verbatim). It exists only when an applied product
// carries a LABEL-SOURCED mow_hold_days (integer 1..14); the longest hold wins.
// It never depends on the watering state (a visit whose watering is unknown can
// still carry its mow line), and nothing about mowing is ever defaulted or
// derived.
//
// Copy rules: no rain probability, no county/ordinance, no re-entry or drying
// figures, and never "keep ... off", "stay off", "wait" or "dry" beside an
// hours or minutes figure (the banned re-entry pattern). Water-in copy is
// allowed on a non-permitted county day and says so.

const { resolveApplicationRate, normalizeRuntimeInputs, OWNER_MINUTES_PER_QUARTER_INCH } = require('@waves/irrigation-runtime');
// ET wall-clock extraction lives in the one shared module; only the deadline
// rounding below is specific to this writer.
const { etParts, etDateString, parseETDateTime, addETDays } = require('../../utils/datetime-et');

const HOUR_MS = 3600000;
// Latest ET wall time a same-day water-in deadline may print ("11 PM tonight"),
// and the least time it must leave after completion: a full cycle of several
// rotor zones at about 40 minutes each.
const SAME_DAY_CUTOFF = '23:00';
const SAME_DAY_MIN_LEAD_MS = 3 * HOUR_MS;
// Label first: when completion or a hold leaves less than that before 11 PM,
// the label's "the same day" runs to its end, printed 11:59 PM, still with the
// full lead.
const LATE_SAME_DAY_CUTOFF = '23:59';
// E3: the latest end of an hours minimum shortened for a late same-day run.
const LATE_HOLD_END = '21:00';
// A water-in window longer than LONG_WINDOW_HOURS is met by rain and the
// customer's regular schedule (rule D), never by a one-off run. One constant:
// the rule validator refuses a same-day rule on such a window.
const { LONG_WINDOW_HOURS } = require('./lawn-watering-rule');

// Owner table: minutes per zone for a quarter inch. Scaled linearly (rounded
// to 5) for any other rule depth.
// One table, in the irrigation package: the lawn report's card derives weekly inches from the same constant.
const GENERIC_MINUTES_PER_QUARTER_INCH = OWNER_MINUTES_PER_QUARTER_INCH;
const BASE_INCHES = 0.25;

const HOLD_SECOND_LINE = 'That gives today’s treatment time to work.';
const PLAN_LINE = 'Then follow this week’s plan below.';
const ANY_DAY_LINE = 'Run it even if it is not your usual day.';
const LONG_COUNTS_LINE = 'Rain and your regular watering both count.';
// A water-in shallower than the plan's per-run depth is partial credit only.
const PARTIAL_CREDIT_LINE = `${ANY_DAY_LINE} That counts toward this week’s watering.`;
// Plan-dependent sentences are NEVER part of the instruction (which is frozen
// at completion): they are composed at each render from the plan present on
// THAT render, by composeBannerLines below.
const NONE_LINE_1 = 'No watering change from today’s treatment.';
const NONE_LINE_2 = 'Follow this week’s plan below.';
// An "until dry" hold has no printed duration (fixed drying figures are
// prohibited customer copy). This floor is used ONLY as the base for the
// water-in deadline maths and is never printed.
const DRY_HOLD_FLOOR_HOURS = 6; // used only when no dry-hold rule carries hold_hours
// Rule E only: the drying allowance beside a same-day water-in the label requires.
const SAME_DAY_DRY_HOURS = 2;
const DRY_LABEL = 'today’s treatment has dried';
const DRY_PLAN_LABEL = 'the spray has dried';
const FULL_CYCLE = 'one full cycle on each turf zone';
// The live banner's invitation under an amount-only water-in (banner.setupLine).
// Never part of `lines`: the PDF, the watering text and Ask Waves do not carry it.
const SETUP_INVITE_LINE = 'Add your sprinkler setup and we’ll give you minutes for each zone.';

// ── Time helpers ─────────────────────────────────────────────────────────
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function toDate(value) {
  if (value == null || value === '') return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

// Whole-hour rounding on the absolute clock. Every US zone offset is a whole
// number of hours, so an absolute hour boundary is a wall-clock hour boundary
// on both sides of a DST change.
// M: the hour watering starts again after a hold, and the latest start the text
// recommends: a run is judged to fit from that latest start.
const MORNING_START = '04:00';
const MORNING_LATEST_START = '06:00';
function ceilToHour(date) {
  return new Date(Math.ceil(date.getTime() / HOUR_MS) * HOUR_MS);
}
function floorToHour(date) {
  return new Date(Math.floor(date.getTime() / HOUR_MS) * HOUR_MS);
}

function clockLabel(hour, minute = 0) {
  return `${hour % 12 || 12}${minute ? `:${String(minute).padStart(2, '0')}` : ''} ${hour < 12 ? 'AM' : 'PM'}`;
}

// A water-in DEADLINE: rounds DOWN (rounding up would hand the customer more
// time than the rule allows), but only to the hour when the window is at least
// two hours. A short window keeps minute precision, and a deadline is never at
// or before its base (a 15-minute rule completed at 2:40 PM must not read
// "by 2 PM"): if flooring would land there, the exact instant is used.
function deadlineAfter(base, hours) {
  const exact = new Date(base.getTime() + hours * HOUR_MS);
  const floored = hours >= 2 ? floorToHour(exact) : new Date(Math.floor(exact.getTime() / 60000) * 60000);
  return floored.getTime() > base.getTime() ? floored : exact;
}

// "8 PM tonight" / "10 AM today" on the visit's own day, else "Wed 4 PM".
// Anchored to the (frozen) visit day, never to "now", so a permanent report
// link reads the same forever.
function formatWhen(date, anchor) {
  const at = etParts(date);
  const clock = clockLabel(at.hour, at.minute);
  const atDay = etDateString(date);
  const fromDay = etDateString(anchor);
  if (fromDay === atDay) return `${clock} ${at.hour >= 17 ? 'tonight' : 'today'}`;
  // A weekday alone is ambiguous once the target is six or more days out.
  const days = Math.round((Date.parse(`${atDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / 86400000);
  if (days >= 6) return `${WEEKDAYS[at.dayOfWeek]}, ${MONTHS[at.month - 1]} ${at.day} at ${clock}`;
  return `${WEEKDAYS[at.dayOfWeek]} ${clock}`;
}

// "¼ inch", "½ inch", "0.27 inch", "1 inch", "1.5 inches": exact quarter
// fractions in words, otherwise up to two decimals. Singular up to one inch.
function formatInches(value) {
  const n = Math.round(Number(value) * 100) / 100;
  if (!Number.isFinite(n) || n <= 0) return null;
  const quarters = { 0.25: '¼', 0.5: '½', 0.75: '¾' };
  const text = quarters[n] || String(n);
  return `${text} ${n <= 1 ? 'inch' : 'inches'}`;
}

// ── Mow hold ─────────────────────────────────────────────────────────────
const MOW_HOLD_MIN_DAYS = 1;
const MOW_HOLD_MAX_DAYS = 14;

// A label mow hold is a whole number of days, 1..14. Anything else (null,
// strings, fractions, out of range) is "the label says nothing": no claim.
function normalizeMowHoldDays(value) {
  return typeof value === 'number' && Number.isInteger(value)
    && value >= MOW_HOLD_MIN_DAYS && value <= MOW_HOLD_MAX_DAYS ? value : null;
}

function mowHoldLine(untilLabel, days) {
  return `Mowing: hold off until ${untilLabel}, ${days} ${days === 1 ? 'day' : 'days'} after today's treatment.`;
}

// The longest valid label hold across the applied products. A label day is 24
// elapsed hours from the visit ("postpone mowing for 24 hours"), so the end is
// completion + days * 24 h, rounded UP to the hour (rounding down would let the
// customer mow before the label interval ends), and the line names that clock
// time ("Fri 4 PM"), never a bare weekday that reads as "any time Friday".
function buildMowHold(entries, completedAt) {
  const at = toDate(completedAt);
  if (!at) return null;
  const days = (Array.isArray(entries) ? entries : [])
    .map((entry) => normalizeMowHoldDays(entry && typeof entry === 'object' ? entry.mowHoldDays : null))
    .filter((d) => d != null);
  if (!days.length) return null;
  const longest = Math.max(...days);
  const until = ceilToHour(new Date(at.getTime() + longest * 24 * HOUR_MS));
  const untilLabel = formatWhen(until, at);
  return {
    days: longest,
    untilAt: until.toISOString(),
    untilDate: etDateString(until),
    untilLabel,
    line: mowHoldLine(untilLabel, longest),
  };
}

// Shape check for a frozen mowHold read back from structured_notes: anything
// else is ignored (no claim), never repaired.
function isValidMowHold(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && normalizeMowHoldDays(value.days) != null
    && typeof value.untilDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.untilDate)
    // untilAt arrived after the first shape: a record frozen without it replays
    // as written (record, not clock); when present it must parse.
    && (value.untilAt === undefined || (typeof value.untilAt === 'string' && Number.isFinite(Date.parse(value.untilAt))))
    && typeof value.untilLabel === 'string' && value.untilLabel.length > 0
    && typeof value.line === 'string' && value.line.length > 0;
}

// ── Rule aggregation ─────────────────────────────────────────────────────
function ruleOf(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const rule = entry.mode ? entry : entry.rule;
  return rule && typeof rule === 'object' && ['hold', 'water_in', 'none'].includes(rule.mode) ? rule : null;
}

function nameOf(entry) {
  return entry && typeof entry === 'object' && !entry.mode && entry.name ? String(entry.name) : null;
}

function finitePositive(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// A rule nobody checked against the label or set as an owner rule.
const isGuessed = (r) => r.source !== 'label' && r.source !== 'owner';

// E. A short water-in's window strength: 'directs' when the label directs it
// (a same-day rule, or label_window 'directs'), 'best_results' for a label
// "for best results" window, null for our own or a maker window (rule C).
function windowStrength(rule) {
  if (rule.water_in_same_day === true || rule.label_window === 'directs') return 'directs';
  return rule.label_window === 'best_results' ? 'best_results' : null;
}
function strongestWindow(waterIns) {
  const strengths = waterIns.map(windowStrength);
  if (strengths.includes('directs')) return 'directs';
  return strengths.includes('best_results') ? 'best_results' : null;
}
// E1. May this hold shorten to its label minimum for a window of this strength?
const bendsFor = (hold, strength) => !!hold.label_minimum
  && (strength === 'directs' || (strength === 'best_results' && hold.label_best_results !== true));
// H. The window a water-in asks for: beside a hold, a beside_hold_by_hours one.
const windowHoursOf = (rule, besideHold) => finitePositive(besideHold && rule.beside_hold_by_hours ? rule.beside_hold_by_hours : rule.water_in_by_hours, 24);

// Weakest provenance among the rules that drive the instruction.
function ruleSourceOf(rules) {
  if (rules.some(isGuessed)) return 'default';
  return rules.some((r) => r.source === 'owner') ? 'owner' : 'label';
}

// ── Minutes ladder ───────────────────────────────────────────────────────
function scaledMinutes(perQuarterInch, inches) {
  return Math.max(5, Math.round((perQuarterInch * (inches / BASE_INCHES)) / 5) * 5);
}

function minutesFor(runtime, inches, plainWhenNoSetup = false) {
  const empty = { spray: null, rotor: null, unknown: false, measured: null };
  const rt = runtime && typeof runtime === 'object' && runtime.unconfirmed !== true ? runtime : null;

  const rateInput = rt ? {
    explicitInchesPerWeek: rt.explicitInchesPerWeek,
    runMinutes: rt.runMinutes,
    wateringDays: rt.wateringDays,
    systemType: rt.headTypes,
  } : null;

  if (rateInput) {
    const rate = resolveApplicationRate(rateInput);
    if (rate.rateSource === 'measured' && rate.rateInPerHr > 0) {
      const measured = Math.max(1, Math.round((inches / rate.rateInPerHr) * 60));
      return { minutes: { ...empty, measured }, basis: 'measured', clause: `each zone about ${measured} minutes` };
    }
  }

  const heads = rateInput ? normalizeRuntimeInputs(rateInput).headTypes : [];
  const turfHeads = heads.filter((h) => h !== 'drip');
  const known = turfHeads.filter((h) => GENERIC_MINUTES_PER_QUARTER_INCH[h] != null);
  const spray = scaledMinutes(GENERIC_MINUTES_PER_QUARTER_INCH.spray, inches);
  const rotor = scaledMinutes(GENERIC_MINUTES_PER_QUARTER_INCH.rotor, inches);

  if (known.length === 1 && turfHeads.length === 1) {
    const kind = known[0];
    const value = kind === 'spray' ? spray : rotor;
    return { minutes: { ...empty, [kind]: value }, basis: 'head_type', clause: `each zone about ${value} minutes` };
  }
  if (known.length === 2) {
    return { minutes: { ...empty, spray, rotor }, basis: 'mixed_heads', clause: `spray zones about ${spray} minutes and rotor zones about ${rotor} minutes` };
  }
  // A head type IS on file but names no usable turf head (drip only,
  // unrecognised): one full cycle. Anything else on file (a toggle, run
  // minutes) is not a head type.
  const onFile = heads.length > 0;
  if (onFile) {
    return { minutes: { ...empty, unknown: true }, basis: 'unknown_heads', clause: FULL_CYCLE };
  }
  // No head type on file: never assume no sprinklers. The amount alone when the
  // caller is a completion build (plainWhenNoSetup); both generic figures on an
  // unfrozen re-render.
  if (plainWhenNoSetup) {
    return { minutes: { ...empty }, basis: 'generic', clause: null, amountOnly: true, amount: formatInches(inches) };
  }
  return { minutes: { ...empty, spray, rotor }, basis: 'generic', clause: `spray heads about ${spray} minutes a zone and rotors about ${rotor} minutes` };
}

// ── The instruction ──────────────────────────────────────────────────────
function emptyInstruction() {
  return {
    state: null,
    holdUntil: null,
    holdUntilLabel: null,
    holdUntilPlanLabel: null,
    expiresAt: null,
    completedAt: null,
    waterInBy: null,
    waterInByLabel: null,
    waterInInches: null,
    minutes: { spray: null, rotor: null, unknown: false, measured: null },
    lines: [],
    ruleSource: null,
    products: [],
    mowHold: null,
  };
}

// Owner 2026-10-27: a lawn visit closed on a later day than it was worked
// (lawn-watering-late-close.js) gets no steps: its "today" would be the close
// day. The same empty, state-null shape as every other no claim, so nothing
// freezes and no banner, text or mow line is built.
function lateCloseInstruction() {
  return withNoClaim(emptyInstruction(), 'late_close');
}

/**
 * @param {object} input
 * @param {Array}  input.rules        per applied product: a rule object, null,
 *                                    or { name, rule, mowHoldDays }
 * @param {Date|string|null} input.completedAt
 * (Times are always America/New_York; see utils/datetime-et.js.)
 * @param {object|null} [input.runtime] { runMinutes, wateringDays, headTypes,
 *                                    explicitInchesPerWeek, zones, unconfirmed }
 * @returns {object}
 */
// The water-in deadline, or null when no honest one exists.
// C. Completion + the rule's window while the hold ends before it. A hold that
// reaches it: when the effective hold end is a TIMED end (a printed clock
// time), the water-in follows the hold and the deadline becomes that hold end
// + the window (owner 2026-10-09). When the effective end is the until-dry
// floor (synthetic, never printed) the pair cannot be honoured together: no
// claim, for review, never a deadline anchored to an invented figure. A
// same-day rule (label: water in "the same day") also caps it at
// SAME_DAY_CUTOFF on the completion's ET day, and when the later of completion
// and the hold's end leaves less than SAME_DAY_MIN_LEAD before the cutoff, the
// watering run cannot fit: no claim, never a next-day or impossible deadline
// (so a 24-hour hold beside Dylox stays no claim).
// `follow` false (E): the window is the label's own and counts from the
// application, so a hold that reaches it leaves no deadline (never re-anchored).
// `lateDay` (label first): a same-day deadline may run to LATE_SAME_DAY_CUTOFF.
function waterInDeadline(at, waterIns, byHours, holdEnd, { timedEnd = null, follow = true, lateDay = false } = {}) {
  let by = deadlineAfter(at, byHours);
  if (holdEnd && holdEnd.getTime() >= by.getTime()) {
    if (!follow || !timedEnd || timedEnd.getTime() < holdEnd.getTime()) return null;
    by = deadlineAfter(timedEnd, byHours);
  }
  if (!waterIns.some((r) => r.water_in_same_day === true)) return by;
  // The run can start only once completion AND any hold are behind it.
  const start = Math.max(at.getTime(), holdEnd ? holdEnd.getTime() : 0);
  let cutoff = parseETDateTime(`${etDateString(at)}T${SAME_DAY_CUTOFF}`);
  if (cutoff.getTime() - start < SAME_DAY_MIN_LEAD_MS) {
    if (!lateDay) return null;
    // The day's last minute ends at midnight: the lead is counted to it.
    cutoff = parseETDateTime(`${etDateString(at)}T${LATE_SAME_DAY_CUTOFF}`);
    if (cutoff.getTime() + 60000 - start < SAME_DAY_MIN_LEAD_MS) return null;
  }
  if (cutoff.getTime() < by.getTime()) by = cutoff;
  return by;
}

// The water-in half of the instruction: amount, deadline and minutes. Fills the
// water-in fields of `out` and returns the detail the lines are written from,
// or null when no honest deadline exists (C. see waterInDeadline).
function applyWaterIn(out, { waterIns, runtime, plainWhenNoSetup, at, holdEnd, timedEnd, followLabel = false, besideHold = false, labelFirst = false }) {
  const inches = Math.max(...waterIns.map((r) => finitePositive(r.water_in_inches, BASE_INCHES)));
  const detail = { inches, ...minutesFor(runtime, inches, plainWhenNoSetup) };
  const by = labelFirst
    ? earliestDeadline(at, waterIns, { holdEnd, timedEnd, followLabel, besideHold })
    : waterInDeadline(at, waterIns, Math.min(...waterIns.map((r) => finitePositive(r.water_in_by_hours, 24))), holdEnd, { timedEnd });
  if (!by) return null;
  out.minutes = detail.minutes;
  const allZones = allZonesMinutes(detail.minutes, runtime);
  if (allZones) out.allZonesMinutes = allZones;
  out.waterInInches = inches;
  out.waterInBy = by.toISOString();
  out.waterInByLabel = formatWhen(by, at);
  if (detail.amountOnly) out.amountOnly = true;
  return detail;
}

// Label first: each water-in gets its own deadline and the visit's is the
// earliest. A label window counts from the application (E; only E2's
// `followLabel` lets a "for best results" one follow the hold); our own window
// follows the hold (rule C). One water-in with no honest deadline leaves the
// visit none. (Gate off: one deadline from the shortest window, as before.)
function earliestDeadline(at, waterIns, { holdEnd, timedEnd, followLabel, besideHold }) {
  const deadlines = waterIns.map((r) => {
    const strength = windowStrength(r);
    const follow = !strength || (followLabel && strength === 'best_results');
    return waterInDeadline(at, [r], windowHoursOf(r, besideHold), holdEnd, { timedEnd, follow, lateDay: true });
  });
  if (deadlines.some((deadline) => !deadline)) return null;
  return new Date(Math.min(...deadlines.map((deadline) => deadline.getTime())));
}

// The water-in sentences. Minutes: "by <when>" then "Run <clause>" (one line after
// a hold). Amount only (no sprinkler setup on file): "with about ½ inch by <when>".
function waterInLines(detail, whenLabel, afterHold) {
  const lead = afterHold ? 'After that, water in' : 'Water in';
  if (detail.amountOnly) return [`${lead} today’s treatment with about ${detail.amount} by ${whenLabel}.`];
  return afterHold
    ? [`${lead} today’s treatment by ${whenLabel}: run ${detail.clause}.`]
    : [`${lead} today’s treatment by ${whenLabel}.`, `Run ${detail.clause}.`];
}

// D. The long-window water-in: the largest amount, by the shortest of the long
// windows from completion (a hold inside it changes nothing: the regular
// schedule resumes after the hold).
function longWaterIn(longs, at) {
  const inches = Math.max(...longs.map((r) => finitePositive(r.water_in_inches, BASE_INCHES)));
  const byHours = Math.min(...longs.map((r) => finitePositive(r.water_in_by_hours, 24)));
  const by = deadlineAfter(at, byHours);
  return { inches, by, label: formatWhen(by, at) };
}

// Two lines when the long water-in is the instruction's own water-in; one
// combined line when it follows a short water-in, so the visit stays short.
function longWaterInLines(long, lead, combined) {
  const needs = `${lead} needs about ${formatInches(long.inches)} of water by ${long.label}.`;
  return combined ? [`${needs} ${LONG_COUNTS_LINE}`] : [needs, LONG_COUNTS_LINE];
}

// Each resolved rule by what it asks of the customer. A water-in is short (a
// one-off run) or long (rule D) by its own window.
// rain_counts: a label step rain may do ("if no rain falls within 7 days,
// irrigate"), worded as a long window whatever its length; label first, a
// label_window one (T-Storm 2G, one day) is a run.
const isLongWaterIn = (r, labelFirst) => (r.rain_counts === true && !(labelFirst && r.label_window))
  || finitePositive(r.water_in_by_hours, 24) > LONG_WINDOW_HOURS;
const RULE_GROUP = {
  hold: () => 'holds',
  water_in: (r, labelFirst) => (isLongWaterIn(r, labelFirst) ? 'longs' : 'waterIns'),
  none: () => 'nones',
};
function groupRules(resolved, labelFirst) {
  const groups = { holds: [], waterIns: [], longs: [], nones: [] };
  resolved.forEach((r) => {
    const groupOf = RULE_GROUP[r.mode];
    if (groupOf) groups[groupOf(r, labelFirst)].push(r);
  });
  return groups;
}

// "None" is a positive claim: every product resolved and at least one of them
// is label or owner sourced; only guessed nones are no claim.
function noneInstruction(out, nones, list) {
  if (nones.every(isGuessed)) return withNoClaim(out, 'unchecked_rules', list.map(nameOf));
  out.state = 'none';
  out.ruleSource = ruleSourceOf(nones);
  out.lines = [NONE_LINE_1];
  return out;
}

// When the visit's holds end. Each hold is timed or until-dry. An until-dry
// rule's EXPLICIT hold_hours is a recorded minimum, so it counts as a timed
// hold too (printed as a clock time beside the drying condition). The
// synthetic six-hour floor is for the conflict check only and is never printed.
function holdWindow(holds, at, dryFloorHours = DRY_HOLD_FLOOR_HOURS) {
  const dryHolds = holds.filter((r) => r.hold_until === 'dry');
  const dryHours = dryHolds.map((r) => Number(r.hold_hours)).filter((h) => Number.isFinite(h) && h > 0);
  const timedHours = [
    ...holds.filter((r) => r.hold_until !== 'dry').map((r) => finitePositive(r.hold_hours, 24)),
    ...dryHours,
  ];
  const timedEnd = timedHours.length
    ? ceilToHour(new Date(at.getTime() + Math.max(...timedHours) * HOUR_MS))
    : null;
  const dryEnd = dryHolds.length && !dryHours.length
    ? new Date(at.getTime() + dryFloorHours * HOUR_MS)
    : null;
  const effectiveEnd = [timedEnd, dryEnd].filter(Boolean).sort((x, y) => y - x)[0] || null;
  return { timedEnd, effectiveEnd, waitsForDry: dryHolds.length > 0 };
}

// E. A hold shortened to the label's own minimum (rule unchanged when it
// carries none).
function toLabelMinimum(rule) {
  const minimum = rule && rule.label_minimum;
  if (!minimum || typeof minimum !== 'object') return rule;
  const { label_minimum: _drop, hold_until: _until, hold_hours: _hours, ...rest } = rule;
  return {
    ...rest,
    ...(minimum.hold_until === 'dry' ? { hold_until: 'dry' } : {}),
    hold_hours: Number.isFinite(Number(minimum.hold_hours)) && Number(minimum.hold_hours) > 0 ? Number(minimum.hold_hours) : null,
  };
}

// Why a visit has no instruction, for the office alert only. Never
// enumerable, so it reaches no payload, freeze or log by accident.
// `parts` (water_in_conflict, same_day_too_late): { holdProducts, waterInProducts }
// for the technician's note, which names the product to water in.
function withNoClaim(out, reason, products = [], parts = {}) {
  const names = (list) => [...new Set(list.filter(Boolean))];
  const named = Object.fromEntries(Object.entries(parts).map(([key, list]) => [key, names(list)]));
  Object.defineProperty(out, 'noClaim', {
    value: { reason, products: names(products), ...named },
    enumerable: false,
  });
  return out;
}

// Minutes one run takes: a visit that prints both head types needs at least one
// zone of each, back to back (0 when the instruction prints no minutes).
function runMinutes(minutes) {
  const { measured, spray, rotor } = minutes || {};
  return Math.max(finitePositive(measured, 0), finitePositive(spray, 0) + finitePositive(rotor, 0));
}

// Minutes every zone takes in turn, when the zone count is on file (else 0).
function allZonesMinutes(minutes, runtime) {
  const { measured, spray, rotor } = minutes || {};
  return finitePositive(runtime && runtime.zones, 0) * Math.max(finitePositive(measured, 0), finitePositive(spray, 0), finitePositive(rotor, 0));
}

// When a morning's run is done: one zone may start as late as 6 AM, and every
// zone on file starts at 4 AM. The text's morning (lawn-watering-short-text.js) reads it too.
function morningRunEndMs(day, instruction) {
  const at = (time) => parseETDateTime(`${day}T${time}`).getTime();
  return Math.max(
    at(MORNING_LATEST_START) + runMinutes(instruction.minutes) * 60000,
    at(MORNING_START) + finitePositive(instruction.allZonesMinutes, 0) * 60000,
  );
}

// M. The hold as printed: it ends at the first 4 AM at or after its own end,
// with no drying condition. When a water-in's run would not fit between that
// morning and its deadline, the hold's own end stays; the drying condition
// stays with it only when the clock time alone does not cover drying.
function morningHold(hold, at, { short, long, out }) {
  if (!hold) return null;
  const end = hold.effectiveEnd;
  let day = end;
  let start = parseETDateTime(`${etDateString(day)}T${MORNING_START}`);
  if (start.getTime() < end.getTime()) {
    day = addETDays(end, 1);
    start = parseETDateTime(`${etDateString(day)}T${MORNING_START}`);
  }
  const fits = (!short || morningRunEndMs(etDateString(day), out) <= Date.parse(out.waterInBy))
    && (!long || start.getTime() < long.by.getTime());
  // Rain counts from a recorded end only, never from the drying allowance.
  const ownEnd = hold.timedEnd && hold.timedEnd.getTime() === end.getTime() ? end : null;
  // A run due the day of the visit cannot wait for a morning: it still waits for the treatment to dry.
  const sameDay = !!short && etDateString(new Date(out.waterInBy)) === etDateString(at);
  if (fits && !sameDay) return { timedEnd: start, effectiveEnd: start, waitsForDry: false, ownEnd };
  const dryByThen = !sameDay && !!hold.timedEnd && hold.timedEnd.getTime() - at.getTime() >= DRY_HOLD_FLOOR_HOURS * HOUR_MS;
  return { ...hold, waitsForDry: hold.waitsForDry && !dryByThen };
}

// B. Until-dry + timed hold is ONE hold that keeps both conditions: the clock
// time, and not before the treatment has dried (never a number beside
// dry/dried). Fills the hold fields of `out` and returns the label the hold
// line prints.
function applyHold(out, hold, at) {
  if (!hold.timedEnd) {
    out.holdUntilLabel = DRY_LABEL;
    out.holdUntilPlanLabel = DRY_PLAN_LABEL;
    return DRY_LABEL;
  }
  out.holdUntil = hold.timedEnd.toISOString();
  out.holdUntilLabel = formatWhen(hold.timedEnd, at);
  // Rain counts from the hold's own end, not from the 4 AM printed for it (lawn-watering-forecast.js).
  if (hold.ownEnd && hold.ownEnd.getTime() < hold.timedEnd.getTime()) out.holdEndsAt = hold.ownEnd.toISOString();
  // The plan overlay ("Not before …:") keeps the drying condition too, or
  // the plan card would release a run at the clock time on a wet treatment.
  out.holdUntilPlanLabel = hold.waitsForDry ? `${out.holdUntilLabel} and ${DRY_PLAN_LABEL}` : out.holdUntilLabel;
  return hold.waitsForDry ? `${out.holdUntilLabel}, and not before ${DRY_LABEL}` : out.holdUntilLabel;
}

// A long-only visit: the long line is the instruction's own water-in.
function applyLongOnly(out, long) {
  out.longWindow = true;
  out.minutes = { spray: null, rotor: null, unknown: false, measured: null };
  out.waterInInches = long.inches;
  out.waterInBy = long.by.toISOString();
  out.waterInByLabel = long.label;
}

// A short water-in beside a long one (Arena beside a pre-emergent): the short
// step is over at ITS OWN deadline while the long line has days to run. `later`
// is what the live banner says from that moment: the long line worded as on a
// long-only visit, and nothing about the short run. It is frozen with the
// instruction; nothing is recomputed at read time. A timed hold has ended by
// then (waterInDeadline never puts the short deadline before the printed hold
// end); a hold that waits for drying has no clock end, so its line stays,
// without its clock time. waterInInches / waterInBy are the long water-in's
// own amount and deadline: the read-time rain check (lawn-water-in-rain.js)
// measures rain through that deadline against that amount.
function laterPhase(out, hold, long) {
  const dry = !!hold && hold.waitsForDry;
  return {
    at: out.waterInBy,
    state: dry ? 'hold_then_water_in' : 'water_in',
    waterInInches: long.inches,
    waterInBy: long.by.toISOString(),
    lines: [
      ...(dry ? [`Skip your turf watering until ${DRY_LABEL}.`] : []),
      ...longWaterInLines(long, dry ? 'Today’s treatment then' : 'Today’s treatment', false),
    ],
  };
}

const LONG_LEAD = { short: 'In all, it', hold: 'Today’s treatment then', alone: 'Today’s treatment' };

// State, expiry and lines from the parts the visit has: a hold, a short
// water-in, a long water-in (any of them null).
function finishInstruction(out, { hold, holdLabel, short, long }) {
  const holdLines = hold ? [`Skip your turf watering until ${holdLabel}.`] : [];
  if (!short && !long) {
    out.state = 'hold';
    // A hold that waits for the treatment to dry has no clock end: dryness is
    // a condition, so it never expires on a synthetic clock (the plan-week
    // scope bounds it). A purely timed hold ends at its clock time.
    out.expiresAt = hold.timedEnd && !hold.waitsForDry ? hold.timedEnd.toISOString() : null;
    out.lines = [...holdLines, HOLD_SECOND_LINE];
    return out;
  }
  const shortLines = short ? [...waterInLines(short, out.waterInByLabel, !!hold), ANY_DAY_LINE] : [];
  // The long line closes the instruction: alone it is the water-in, after a
  // short water-in it is the total ("In all").
  const longLines = long ? longWaterInLines(long, LONG_LEAD[(short && 'short') || (hold && 'hold') || 'alone'], !!short) : [];
  out.state = hold ? 'hold_then_water_in' : 'water_in';
  // The live banner lasts until the LAST deadline it names. A hold that waits
  // for drying keeps the whole note live past it: the drying condition never
  // ends by the clock.
  out.expiresAt = hold && hold.waitsForDry ? null : (long ? long.by.toISOString() : out.waterInBy);
  out.lines = [...holdLines, ...shortLines, ...longLines];
  if (short && long) out.later = laterPhase(out, hold, long);
  return out;
}

// The products whose resolved rule passes `test`, by name (a no-claim's list).
function namesWhere(list, resolved, test) {
  return list.filter((entry, i) => test(resolved[i])).map(nameOf);
}

// E3. Late day: every hold at its label minimum, and an advisory hours minimum
// that would end after LATE_HOLD_END on the visit's ET day ends then (a whole
// number of hours, at least one). A minimum not marked advisory is never cut.
function lateDayHold(holds, at) {
  const latest = parseETDateTime(`${etDateString(at)}T${LATE_HOLD_END}`).getTime();
  return holdWindow(holds.map((rule) => {
    const minimum = toLabelMinimum(rule);
    const hours = Number(rule.label_minimum && rule.label_minimum.hold_hours);
    if (!(hours > 0) || rule.label_minimum.advisory !== true || at.getTime() + hours * HOUR_MS <= latest) return minimum;
    return { ...minimum, hold_hours: Math.max(1, Math.floor((latest - at.getTime()) / HOUR_MS)) };
  }), at, SAME_DAY_DRY_HOURS);
}

// The label windows a hold window leaves with no deadline: only they may
// shorten a hold, by their own strength.
function clashingWindows(window, waterIns, at, besideHold) {
  return waterIns.filter((r) => windowStrength(r)
    && !waterInDeadline(at, [r], windowHoursOf(r, besideHold), window.effectiveEnd, { timedEnd: window.timedEnd, follow: false, lateDay: true }));
}

// The latest-ending hold a window of this strength may shorten, or null.
function latestBendable(holds, at, strength) {
  const endOf = (rule) => holdWindow([rule], at).effectiveEnd.getTime();
  return holds.filter((r) => bendsFor(r, strength)).sort((a, b) => endOf(b) - endOf(a))[0] || null;
}

// E1-E3 after the hold as it stands left no deadline. E1, one hold at a time:
// the windows the holds now leave with no deadline decide the strength, and the
// latest-ending hold it may shorten goes to its label minimum, until the
// water-ins fit or no hold may shorten (the first round shortens none: the
// 2-hour drying allowance alone). Then E2 for a "for best results" window
// still clashing (it follows the holds as they now are), or E3 for a same-day
// one (the late-day cut, from the holds' own minimums). `attempt(window,
// followLabel)` is applyWaterIn for this visit.
function resolveClash(holds, waterIns, at, { attempt, besideHold }) {
  let current = holds;
  for (;;) {
    const window = holdWindow(current, at, SAME_DAY_DRY_HOURS);
    const short = attempt(window, false);
    if (short) return { hold: window, short };
    const clashing = clashingWindows(window, waterIns, at, besideHold);
    const strength = strongestWindow(clashing);
    const next = strength ? latestBendable(current, at, strength) : null;
    if (!next) return lastClashTries({ holds, window, clashing, strength, at, attempt });
    current = current.map((r) => (r === next ? toLabelMinimum(r) : r));
  }
}

function lastClashTries({ holds, window, clashing, strength, at, attempt }) {
  const tries = [
    ...(strength === 'best_results' ? [{ window, followLabel: true }] : []),
    ...(clashing.some((r) => r.water_in_same_day === true) ? [{ window: lateDayHold(holds, at), followLabel: false }] : []),
  ];
  for (const { window: tryWindow, followLabel } of tries) {
    const short = attempt(tryWindow, followLabel);
    if (short) return { hold: tryWindow, short };
  }
  return null;
}

// C and E: the short water-in and the hold beside it. Returns { hold, short },
// or { noClaim, products, holdProducts, waterInProducts } when no honest
// deadline exists (see waterInDeadline and the header).
function decideShortWaterIn(out, { holds, waterIns, list, resolved, runtime, plainWhenNoSetup, at, labelFirst }) {
  const first = holds.length ? holdWindow(holds, at) : null;
  if (!waterIns.length) return { hold: first, short: null };
  const besideHold = labelFirst && holds.length > 0;
  const attempt = (window, followLabel) => applyWaterIn(out, {
    waterIns, runtime, plainWhenNoSetup, at, followLabel, besideHold, labelFirst, holdEnd: window && window.effectiveEnd, timedEnd: window && window.timedEnd,
  });
  // The hold as it stands first (rule C for our own windows); then, label first, E1-E3.
  const short = attempt(first, false);
  if (short) return { hold: first, short };
  const settled = labelFirst && first ? resolveClash(holds, waterIns, at, { attempt, besideHold }) : null;
  if (settled) return settled;
  // With no hold, only a same-day water-in fails: too late in the day to fit a run.
  return {
    noClaim: holds.length ? 'water_in_conflict' : 'same_day_too_late',
    products: namesWhere(list, resolved, (r) => holds.includes(r) || waterIns.includes(r)),
    holdProducts: namesWhere(list, resolved, (r) => holds.includes(r)),
    waterInProducts: namesWhere(list, resolved, (r) => waterIns.includes(r)),
  };
}

// Y. Holds that only protect a bait give way to a water-in the label directs.
function yieldedHolds(holds, waterIns, labelFirst) {
  if (!labelFirst || strongestWindow(waterIns) !== 'directs') return [];
  return holds.filter((r) => r.yields_to_label_water_in === true);
}

// { yielded } when a bait gave way (else {}): the bait products, and the
// water-ins the label directs that they gave way to.
function yieldedField({ list, resolved, yielded, waterIns }) {
  if (!yielded.length) return {};
  const unique = (names) => [...new Set(names.filter(Boolean))];
  return {
    yielded: {
      holds: unique(namesWhere(list, resolved, (r) => yielded.includes(r))),
      waterIns: unique(namesWhere(list, resolved, (r) => waterIns.includes(r) && windowStrength(r) === 'directs')),
    },
  };
}

// A long water-in due inside the hold: no claim, naming the hold and the long water-in.
function longClash(out, { list, resolved, holds, longs }) {
  return withNoClaim(out, 'water_in_conflict', namesWhere(list, resolved, (r) => holds.includes(r) || longs.includes(r)), {
    holdProducts: namesWhere(list, resolved, (r) => holds.includes(r)),
    waterInProducts: namesWhere(list, resolved, (r) => longs.includes(r)),
  });
}

// A long water-in whose deadline falls inside the hold cannot be followed (a
// 7-day hold beside a 7-day "if no rain, irrigate" step).
const longInsideHold = (long, hold) => !!(long && hold && hold.effectiveEnd && long.by.getTime() <= hold.effectiveEnd.getTime());

// The per-product summary the instruction carries.
function productSummaries(list, resolved) {
  return list.map((entry, index) => {
    const rule = resolved[index];
    return { name: nameOf(entry), mode: rule ? rule.mode : null, source: rule ? (rule.source || null) : null };
  });
}

function buildWateringInstruction({ rules, completedAt, runtime = null, plainWhenNoSetup, labelFirst = false } = {}) {
  const out = emptyInstruction();
  const list = Array.isArray(rules) ? rules : [];
  const resolved = list.map(ruleOf);
  const at = toDate(completedAt);
  if (!list.length) return withNoClaim(out, 'no_products');
  if (!at) return withNoClaim(out, 'no_completion_time');
  // The visit's completion instant the lines are anchored to ("today",
  // "tonight"): the watering text checks freshness against it.
  out.completedAt = at.toISOString();
  out.products = productSummaries(list, resolved);

  // The mow hold is decided before any watering early return below.
  out.mowHold = buildMowHold(list, at);

  // A. Any applied product with no rule: no claim, the legacy fail-closed path.
  // No other product may force a direction over a product we know nothing about.
  if (resolved.some((r) => !r)) {
    return withNoClaim(out, 'unruled_product', namesWhere(list, resolved, (r) => !r));
  }
  // Label first: a guessed rule (the catalog default, never checked against the
  // label) is no claim either, so the customer never gets a guess (owner
  // 2026-10-22: every text accurate). The office alert names the product.
  if (labelFirst && resolved.some(isGuessed)) {
    return withNoClaim(out, 'unchecked_rules', namesWhere(list, resolved, isGuessed));
  }

  const groups = groupRules(resolved, labelFirst);
  const { waterIns, longs, nones } = groups;
  if (!groups.holds.length && !waterIns.length && !longs.length) return noneInstruction(out, nones, list);
  const yielded = yieldedHolds(groups.holds, waterIns, labelFirst);
  const holds = groups.holds.filter((r) => !yielded.includes(r));

  const decided = decideShortWaterIn(out, { holds, waterIns, list, resolved, runtime, plainWhenNoSetup, at, labelFirst });
  if (decided.noClaim) {
    return withNoClaim(out, decided.noClaim, decided.products, { holdProducts: decided.holdProducts, waterInProducts: decided.waterInProducts });
  }
  const { short } = decided;
  const long = longs.length ? longWaterIn(longs, at) : null;
  // A long water-in due inside the hold cannot be followed. Gate off: as before.
  if (labelFirst && longInsideHold(long, decided.hold)) return longClash(out, { list, resolved, holds, longs });
  const hold = morningHold(decided.hold, at, { short, long, out });
  Object.assign(out, yieldedField({ list, resolved, yielded, waterIns }));
  out.ruleSource = ruleSourceOf([...holds, ...waterIns, ...longs]);
  if (long && !short) applyLongOnly(out, long);
  const holdLabel = hold ? applyHold(out, hold, at) : null;
  return finishInstruction(out, { hold, holdLabel, short, long });
}

/**
 * The banner's lines for THIS render: the frozen treatment-specific lines plus
 * the plan-dependent sentence, judged on the weekly plan present now.
 *   hold / none    -> "follow this week's plan" when a plan renders below
 *   water_in       -> the any-day sentence becomes "... That counts toward this
 *                     week's watering." when the water-in is shallower than the
 *                     plan's run (no credit for a full run)
 * @param {object} instruction  buildWateringInstruction result (frozen or fresh)
 * @param {{hasWeekPlan?: boolean, planRunInches?: number|null}} [plan]
 */
function composeBannerLines(instruction, { hasWeekPlan = false, planRunInches = null } = {}) {
  const lines = Array.isArray(instruction?.lines) ? instruction.lines.slice() : [];
  if (!lines.length || !hasWeekPlan) return lines;
  if (instruction.state === 'hold') lines.push(PLAN_LINE);
  else if (instruction.state === 'none') lines.push(NONE_LINE_2);
  else if (planRunInches != null && Number.isFinite(Number(planRunInches))
    && Number(instruction.waterInInches) < Number(planRunInches) - 0.001
    && lines[lines.length - 1] === ANY_DAY_LINE) lines[lines.length - 1] = PARTIAL_CREDIT_LINE;
  return lines;
}

/**
 * GATE_LAWN_WATER_IN_RAIN, read time only: a water-in frozen with BOTH generic figures ("spray heads about 30 minutes a zone
 * and rotors about 80 minutes": no head type was on file) says the amount first, then the same two figures:
 * "...by Sat 9 AM: about ½ inch — around 30 minutes on spray heads or 80 on rotors." The minutes are the ones the
 * instruction was frozen with (one rate table, minutesFor); nothing is recomputed. Anything else comes back as the very same
 * object: a head type or a measured rate on file (one figure), mixed heads on file, an amount-only instruction (owner
 * 2026-10-08: minutes only when the customer's setup gives them), a hold-only or none instruction, or lines that are not
 * the generic ones (an older record).
 */
function withAmountLine(instruction) {
  if (!instruction || typeof instruction !== 'object' || !Array.isArray(instruction.lines)) return instruction;
  if (!['water_in', 'hold_then_water_in'].includes(instruction.state) || instruction.amountOnly === true) return instruction;
  const m = instruction.minutes;
  const spray = m && Number(m.spray);
  const rotor = m && Number(m.rotor);
  if (!m || m.measured != null || m.unknown === true || !Number.isFinite(spray) || !Number.isFinite(rotor) || spray <= 0 || rotor <= 0) return instruction;
  const amount = formatInches(instruction.waterInInches);
  if (!amount) return instruction;
  const clause = `spray heads about ${spray} minutes a zone and rotors about ${rotor} minutes`;
  const tail = `about ${amount} — around ${spray} minutes on spray heads or ${rotor} on rotors.`;
  const lines = instruction.lines.slice();
  const afterHold = lines.findIndex((line) => typeof line === 'string' && line.startsWith('After that, water in today’s treatment by ') && line.endsWith(`: run ${clause}.`));
  if (afterHold >= 0) {
    lines[afterHold] = `${lines[afterHold].slice(0, -`run ${clause}.`.length)}${tail}`;
    return { ...instruction, lines };
  }
  const runAt = lines.findIndex((line) => line === `Run ${clause}.`);
  if (runAt < 1 || !(typeof lines[runAt - 1] === 'string' && lines[runAt - 1].startsWith('Water in today’s treatment by ') && lines[runAt - 1].endsWith('.'))) return instruction;
  lines[runAt - 1] = `${lines[runAt - 1].slice(0, -1)}: ${tail}`;
  lines.splice(runAt, 1);
  return { ...instruction, lines };
}

module.exports = {
  buildWateringInstruction,
  lateCloseInstruction,
  composeBannerLines,
  withAmountLine,
  formatInches,
  SETUP_INVITE_LINE,
  normalizeMowHoldDays,
  isValidMowHold,
  GENERIC_MINUTES_PER_QUARTER_INCH,
  LONG_WINDOW_HOURS,
  _private: { ceilToHour, floorToHour, formatWhen, WEEKDAYS, minutesFor, morningRunEndMs, deadlineAfter, buildMowHold, MORNING_START, MORNING_LATEST_START },
};
