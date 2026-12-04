'use strict';

/**
 * The short lawn watering text (owner 2026-10-23:
 * "the watering text is a little wordy, needs to be more concise").
 *
 * The report's watering lines are written to stand alone on a page, so the
 * text that sent them verbatim ran to three SMS segments. This writer builds
 * the TEXT ONLY from the frozen instruction's structured fields (hold end,
 * amount, deadline, minutes, the long total), so the times and amounts are the
 * report's own and the two can never disagree. The report, PDF, banner and Ask
 * Waves keep the full lines.
 *
 * Short, but every detail of the full lines that changes what the customer
 * does stays: the hold is on lawn watering only, every amount is "about", the
 * long total says regular watering counts as well as rain, and the rain
 * sentence says to run the watering when the rain does not come. The
 * screenshot shape is then 183 characters (two segments, within the purpose's
 * maxSegments).
 *
 * Pure: no db, no clock, no gate. Returns null for any shape it does not know
 * (an older record, a missing label); the caller then sends the full lines.
 * Every sentence is GSM-7 (ASCII apostrophe and fractions).
 */

const { formatInches, _private: { formatWhen, WEEKDAYS } } = require('./lawn-watering-instruction');
const { afterVisitMorningWindowKind } = require('../lawn-watering-time-line');
const { etDateString, etParts, parseETDateTime, addETDays } = require('../../utils/datetime-et');
const { countSegments } = require('../messaging/segment-counter');

const DRY_LABEL = 'today’s treatment has dried';
const NONE_TEXT = 'No change. Keep your usual schedule.';
const ANY_DAY = 'even on an off day';
const COUNTS = 'Rain and regular watering count.';
const EARLY_MORNING_PHRASE = 'morning between 12:01 and 4 AM';
const EARLY_MORNING_START = '00:01';
const EARLY_MORNING_END = '04:00';
const SIX_AM_PHRASE = 'morning at 6 AM';
const SIX_AM_START = '06:00';
// Four-hour morning run floor (06:00-10:00), symmetric with the 4-hour 00:01-04:00 order window
// and matching SWFWMD's permanent 10 AM morning cutoff so multi-zone runs finish inside verified hours.
const MIN_SIX_AM_RUN_MINUTES = 240;
const MAX_WEEKDAY_OFFSET = 6;

const ascii = (text) => text.replace(/’/g, "'").replace(/½/g, '1/2').replace(/¼/g, '1/4').replace(/¾/g, '3/4');
const label = (value) => (typeof value === 'string' && value.trim() !== '' ? value : null);
const posNum = (value) => {
  const n = Number(value);
  return value != null && value !== '' && Number.isFinite(n) && n > 0 ? n : null;
};

// The hold sentence. `alone` = the whole text is the hold.
function holdSentence(instruction, alone) {
  const until = label(instruction.holdUntilLabel);
  if (!until) return null;
  if (!instruction.holdUntil) {
    // An until-dry hold has no clock end.
    if (until !== DRY_LABEL) return null;
    return alone ? 'Let the treatment dry before you water.' : 'Let the treatment dry first.';
  }
  const waitsForDry = typeof instruction.holdUntilPlanLabel === 'string' && instruction.holdUntilPlanLabel !== until;
  return waitsForDry
    ? `Skip lawn watering until ${until} and the treatment is dry.`
    : `Skip lawn watering until ${until}.`;
}

// How much to run, from the minutes the instruction was frozen with. `when` is
// "by <deadline label>", or the morning window ("Sat morning between 12:01 and
// 4 AM" / "Sat morning at 6 AM") when the caller found one (GATE_LAWN_WATERING_TEXT_HOURS).
function runClause(instruction, when) {
  const m = instruction.minutes || {};
  if (instruction.amountOnly === true) {
    const amount = formatInches(instruction.waterInInches);
    return amount ? `water about ${amount} ${when}` : null;
  }
  if (posNum(m.measured)) return `water ${when}, about ${m.measured} min per zone`;
  const spray = posNum(m.spray);
  const rotor = posNum(m.rotor);
  if (spray && rotor) return `water ${when}: spray zones about ${spray} min, rotor zones about ${rotor} min`;
  if (spray || rotor) return `water ${when}, about ${spray || rotor} min per zone`;
  if (m.unknown === true) return `water ${when}, one full cycle on each zone`;
  return null;
}

const capital = (text) => text.charAt(0).toUpperCase() + text.slice(1);

// The long (pre-emergent) total beside a short water-in, from `later`.
function laterSentence(instruction) {
  const later = instruction.later;
  const amount = formatInches(later && later.waterInInches);
  const at = later && Date.parse(later.waterInBy);
  const from = Date.parse(instruction.completedAt);
  if (!amount || !Number.isFinite(at) || !Number.isFinite(from)) return null;
  return `Get about ${amount} total by ${formatWhen(new Date(at), new Date(from))}. ${COUNTS}`;
}

/**
 * @param {object} instruction  frozen buildWateringInstruction result
 * @param {object} [opts]
 * @param {string|null} [opts.morningWindow]  phrase from morningWindowPhrase (e.g.
 *   'Sat morning between 12:01 and 4 AM' or 'Sat morning at 6 AM'): replaces
 *   "by <deadline>" on the plain run clause. Default null = deadline wording, byte for byte.
 * @returns {string|null}       the steps for the text, or null (send the full lines)
 */
function shortWateringText(instruction, { morningWindow = null } = {}) {
  if (!instruction || typeof instruction !== 'object') return null;
  const { state } = instruction;
  if (state === 'none') return NONE_TEXT;
  if (!['hold', 'water_in', 'hold_then_water_in'].includes(state)) return null;
  const parts = [];
  const hasHold = state !== 'water_in';
  if (hasHold) {
    const hold = holdSentence(instruction, state === 'hold');
    if (!hold) return null;
    parts.push(hold);
  }
  if (state !== 'hold') {
    const by = label(instruction.waterInByLabel);
    if (!by) return null;
    if (instruction.longWindow === true) {
      const amount = formatInches(instruction.waterInInches);
      if (!amount) return null;
      parts.push(`${hasHold ? 'Then get' : 'Get'} about ${amount} of water by ${by}. ${COUNTS}`);
    } else {
      const run = runClause(instruction, morningWindow || `by ${by}`);
      if (!run) return null;
      parts.push(`${hasHold ? `Then ${run}` : capital(run)}, ${ANY_DAY}.`);
      if (instruction.later) {
        const later = laterSentence(instruction);
        if (!later) return null;
        parts.push(later);
      }
    }
  }
  return ascii(parts.join(' '));
}

// Minimum cycle minutes prescribed by the frozen instruction (0 when amount-only or unknown).
// When both spray and rotor zones are printed, require at least one of each back-to-back.
function prescribedCycleMinutes(instruction) {
  const m = instruction && instruction.minutes;
  if (!m || typeof m !== 'object') return 0;
  const measured = posNum(m.measured) || 0;
  const spray = posNum(m.spray) || 0;
  const rotor = posNum(m.rotor) || 0;
  return Math.max(measured, spray + rotor);
}

function hhmmAfterSixAm(minutes) {
  const total = 6 * 60 + Math.ceil(minutes);
  if (!Number.isFinite(total) || total >= 24 * 60) return null;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

/**
 * The morning window the short text may name (owner 2026-12-03, GATE_LAWN_WATERING_TEXT_HOURS):
 * walks up to 5 ET calendar days after the completion day (6+ days out is ambiguous as a bare
 * weekday and keeps the deadline wording) to find the first lawful morning window that starts
 * at or after `max(holdUntil || completedAt, nowMs)`, fits the prescribed cycle duration, and
 * finishes by `waterInBy`.
 *   - Under a policy that allows 06:00 through max(10:00, 06:00 + prescribed cycle) (or explicit
 *     noHourRestriction): `<Day> morning at 6 AM`.
 *   - Under a water-shortage order allowing 12:01-4:00 AM (e.g. SWFWMD Modified Phase III) whose
 *     elapsed span fits the prescribed cycle: `<Day> morning between 12:01 and 4 AM`.
 *   - Never recommends evening (8 PM - midnight) watering; same-day deadlines, zero-day policies,
 *     cycles that overrun the verified window, or unknown/expired policies return null so the text
 *     keeps its "by <deadline>" wording.
 * Pure: `policyAt(instant)` returns the restriction policy in force at the candidate window start.
 * @returns {string|null}
 */
function morningWindowPhrase(instruction, policyAt, opts) {
  if (!instruction || typeof policyAt !== 'function') return null;
  const baseFloor = Date.parse(instruction.holdUntil || instruction.completedAt);
  const completed = Date.parse(instruction.completedAt);
  const deadline = Date.parse(instruction.waterInBy);
  if (![baseFloor, completed, deadline].every(Number.isFinite)) return null;
  const nowMs = opts && opts.nowMs;
  const minStartMs = opts && opts.minStartMs;
  let floor = Number.isFinite(nowMs) ? Math.max(baseFloor, nowMs) : baseFloor;
  if (Number.isFinite(minStartMs)) floor = Math.max(floor, minStartMs);
  if (floor > deadline) return null;
  const cycleMinutes = prescribedCycleMinutes(instruction);
  const sixAmMinutes = Math.max(MIN_SIX_AM_RUN_MINUTES, cycleMinutes);
  const sixAmMinEnd = hhmmAfterSixAm(sixAmMinutes);
  const completedDate = new Date(completed);
  for (let offset = 0; offset < MAX_WEEKDAY_OFFSET; offset += 1) {
    const day = etDateString(addETDays(completedDate, offset));
    const earlyStart = parseETDateTime(`${day}T${EARLY_MORNING_START}`);
    if (earlyStart.getTime() > deadline) return null;
    const earlyEnd = parseETDateTime(`${day}T${EARLY_MORNING_END}`);
    if (earlyStart.getTime() >= floor && earlyEnd.getTime() <= deadline
      && cycleMinutes * 60000 <= (earlyEnd.getTime() - earlyStart.getTime())
      && afterVisitMorningWindowKind(policyAt(earlyStart), { minEnd: sixAmMinEnd }) === 'early_morning_order') {
      return `${WEEKDAYS[etParts(earlyStart).dayOfWeek]} ${EARLY_MORNING_PHRASE}`;
    }
    const sixStart = parseETDateTime(`${day}T${SIX_AM_START}`);
    if (sixAmMinEnd && sixStart.getTime() >= floor && sixStart.getTime() + sixAmMinutes * 60000 <= deadline
      && afterVisitMorningWindowKind(policyAt(sixStart), { minEnd: sixAmMinEnd }) === 'morning_6am') {
      return `${WEEKDAYS[etParts(sixStart).dayOfWeek]} ${SIX_AM_PHRASE}`;
    }
  }
  return null;
}

/**
 * The short rain sentence, for a visit whose full forecast sentence is valid
 * for the text (the caller passes textForecastLine's result as `fullLine`).
 * @returns {string|null}  null = keep the full sentence
 */
function shortForecastSentence(instruction, fullLine) {
  if (!fullLine || !instruction || !instruction.forecast) return null;
  const { forecast } = instruction;
  const rain = formatInches(forecast.inches);
  const amount = formatInches(instruction.waterInInches);
  const checkpoint = label(forecast.checkpointLabel);
  if (!rain || !amount || !checkpoint) return null;
  if (forecast.afterHold === true) {
    const from = label(instruction.holdUntilLabel);
    if (!from) return null;
    return ascii(`Rain forecast: about ${rain} between ${from} and ${checkpoint}. If ${amount} falls, skip the run. If not, run it.`);
  }
  return ascii(`Rain forecast: about ${rain} by ${checkpoint}. If ${amount} falls by then, skip the run. If not, run it.`);
}

// ── Natural tech-voice lawn watering text (GATE_LAWN_WATERING_TEXT_VOICE, owner 2026-12-04) ──

const GSM7_FIRST_NAME_RE = /^[A-Za-z][A-Za-z'-]{0,19}$/;
const KEEP_OFF_LINES = Object.freeze({
  dry: "Keep people and pets off the lawn until it's dry.",
  watered_in_and_dry: "Keep people and pets off the lawn until it's watered in and dry.",
});

function cleanTechFirstName(raw) {
  const first = String(raw || '').trim().split(/\s+/)[0] || '';
  return GSM7_FIRST_NAME_RE.test(first) ? first : null;
}

function keepOffLineFor(reentryRule) {
  return (typeof reentryRule === 'string' && KEEP_OFF_LINES[reentryRule]) || null;
}

function humanWhenPhrase(morningWindow, byLabel, includeOffDay) {
  if (morningWindow && morningWindow.endsWith(` ${EARLY_MORNING_PHRASE}`)) {
    const day = morningWindow.slice(0, -(EARLY_MORNING_PHRASE.length + 1));
    return includeOffDay ? `${day} morning (12:01-4 AM, ok on an off day)` : `${day} morning (12:01-4 AM)`;
  }
  if (morningWindow) {
    return includeOffDay ? `${morningWindow} (ok on an off day)` : morningWindow;
  }
  return includeOffDay ? `by ${byLabel} (ok on an off day)` : `by ${byLabel}`;
}

function humanRunDetail(instruction, when, preferInches) {
  const m = instruction.minutes || {};
  if (instruction.amountOnly === true || preferInches) {
    const amount = formatInches(instruction.waterInInches);
    return amount ? `about ${amount} ${when}` : null;
  }
  if (posNum(m.measured)) return `about ${m.measured} min per zone ${when}`;
  const spray = posNum(m.spray);
  const rotor = posNum(m.rotor);
  if (spray && rotor) return `${when}: spray zones about ${spray} min, rotors about ${rotor} min`;
  if (spray || rotor) return `about ${spray || rotor} min per zone ${when}`;
  if (m.unknown === true) return `one full cycle per zone ${when}`;
  return null;
}

function parseHoldInfo(instruction) {
  const until = label(instruction.holdUntilLabel);
  if (!until) return null;
  if (!instruction.holdUntil) {
    return until === DRY_LABEL ? { dryOnly: true } : null;
  }
  const waitsForDry = typeof instruction.holdUntilPlanLabel === 'string' && instruction.holdUntilPlanLabel !== until;
  return { dryOnly: false, until, waitsForDry };
}

function humanForecastLine(instruction, forecastLine) {
  if (!forecastLine || !instruction || !instruction.forecast) return null;
  const { forecast } = instruction;
  const rain = formatInches(forecast.inches);
  const amount = formatInches(instruction.waterInInches);
  const checkpoint = label(forecast.checkpointLabel);
  if (!rain || !amount || !checkpoint) return null;
  if (forecast.afterHold === true) {
    const from = label(instruction.holdUntilLabel);
    if (!from) return null;
    return `About ${rain} of rain is forecast between ${from} and ${checkpoint} - if ${amount} falls, skip watering; if not, run it.`;
  }
  return `About ${rain} of rain is forecast by ${checkpoint} - if ${amount} falls, skip watering; if not, run it.`;
}

function humanHoldPrefix(hold) {
  if (hold.dryOnly) return 'Hold off watering until the treatment is dry.';
  return hold.waitsForDry
    ? `Hold off watering until ${hold.until} and it's dry.`
    : `Hold off watering until ${hold.until}.`;
}

function humanHoldRunLead(hold) {
  if (hold.dryOnly) return 'Let it dry first, then run';
  return hold.waitsForDry
    ? `Hold off watering until ${hold.until} and it's dry, then run`
    : `Hold off watering until ${hold.until}, then run`;
}

function buildHumanLongWindowParts(instruction, hold, by) {
  const amount = formatInches(instruction.waterInInches);
  if (!amount) return null;
  const parts = [];
  if (hold) parts.push(humanHoldPrefix(hold));
  parts.push(`${hold ? 'Then get' : 'Get'} about ${amount} of water by ${by}. ${COUNTS}`);
  return parts;
}

function buildHumanActionParts(instruction, opts) {
  const { state } = instruction;
  if (state === 'none') return ['No watering change today - keep your normal schedule.'];
  const hold = state !== 'water_in' ? parseHoldInfo(instruction) : null;
  if (state !== 'water_in' && !hold) return null;
  if (state === 'hold') return [humanHoldPrefix(hold)];
  const by = label(instruction.waterInByLabel);
  if (!by) return null;
  if (instruction.longWindow === true) return buildHumanLongWindowParts(instruction, hold, by);
  const when = humanWhenPhrase(opts.morningWindow, by, opts.includeOffDay);
  const detail = humanRunDetail(instruction, when, opts.preferInches);
  if (!detail) return null;
  const parts = [hold ? `${humanHoldRunLead(hold)} ${detail}.` : `Run ${detail}.`];
  if (instruction.later) {
    const later = laterSentence(instruction);
    if (!later) return null;
    parts.push(later);
  }
  const rain = opts.includeRain && opts.forecastLine ? humanForecastLine(instruction, opts.forecastLine) : null;
  if (rain) parts.push(rain);
  return parts;
}

function assembleHumanBody(instruction, opts) {
  const tech = opts.tech;
  const lead = opts.shortLead
    ? (tech ? `${tech} at Waves:` : 'Waves:')
    : (tech ? `Hey, it's ${tech} with Waves.` : "Hey, it's Waves.");
  const keepOff = opts.keepOff;
  const actionParts = buildHumanActionParts(instruction, opts);
  if (!actionParts) return null;
  // Combine dry keep-off + clock hold smoothly when hold-only.
  if (instruction.state === 'hold' && keepOff === KEEP_OFF_LINES.dry && actionParts.length === 1 && actionParts[0].startsWith('Hold off watering until ')) {
    const tail = actionParts[0].charAt(0).toLowerCase() + actionParts[0].slice(1);
    return ascii(`${lead} Keep people and pets off the lawn until it's dry, and ${tail}`);
  }
  return ascii([lead, keepOff, ...actionParts].filter(Boolean).join(' '));
}

const TRIM_PASSES = Object.freeze([
  { shortLead: false, includeOffDay: true, includeRain: true, preferInches: false },
  { shortLead: false, includeOffDay: false, includeRain: true, preferInches: false },
  { shortLead: true, includeOffDay: false, includeRain: true, preferInches: false },
  { shortLead: true, includeOffDay: false, includeRain: false, preferInches: false },
  { shortLead: true, includeOffDay: false, includeRain: false, preferInches: true },
]);

/**
 * Natural, deterministic tech-voice lawn watering text (GATE_LAWN_WATERING_TEXT_VOICE, owner 2026-12-04).
 * Pure: no db, no clock, no gate. Always GSM-7 ASCII within `maxSegments` (default 2), using safety-preserving
 * priority trimming (never drops hold or keep-off; returns null for unknown shapes or anything still over budget).
 * @returns {string|null}
 */
function humanWateringText(instruction, {
  morningWindow = null,
  techFirstName = null,
  reentryRule = null,
  forecastLine = null,
  maxSegments = 2,
} = {}) {
  if (!instruction || typeof instruction !== 'object') return null;
  if (!['none', 'hold', 'water_in', 'hold_then_water_in'].includes(instruction.state)) return null;
  const tech = cleanTechFirstName(techFirstName);
  const keepOff = keepOffLineFor(reentryRule);
  for (const pass of TRIM_PASSES) {
    const body = assembleHumanBody(instruction, { ...pass, morningWindow, forecastLine, tech, keepOff });
    if (!body) continue;
    const { encoding, segmentCount } = countSegments(body);
    if (encoding === 'GSM_7' && segmentCount <= maxSegments) return body;
  }
  return null;
}

module.exports = { shortWateringText, shortForecastSentence, morningWindowPhrase, humanWateringText };
