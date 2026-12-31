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

const { formatInches, _private: { formatWhen, WEEKDAYS, morningRunEndMs, MORNING_START } } = require('./lawn-watering-instruction');
const { etDateString, etParts, parseETDateTime, addETDays } = require('../../utils/datetime-et');
const { rainFrom } = require('./lawn-watering-forecast');
const { countSegments } = require('../messaging/segment-counter');
const { lawnKeepOffLines } = require('../pet-keep-off');

const DRY_LABEL = 'today’s treatment has dried';
const NONE_TEXT = 'No change. Keep your usual schedule.';
const ANY_DAY = 'even on an off day';
const COUNTS = 'Rain and regular watering count.';
// Owner 2026-12-30: "starting at 4 a.m.", in the morning, regardless of drought rules.
const MORNING_PHRASE = 'morning starting at 4 AM';
const MORNING_BEST = 'Early morning is the best time to water.';
const MAX_WEEKDAY_OFFSET = 6;
const TIGHT_START_MS = 2 * 60 * 60 * 1000; // 4 AM to the latest advertised start, 6 AM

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
 *   'Sat morning starting at 4 AM'): replaces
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

/**
 * The morning window the short text may name (owner 2026-12-20, superseding
 * 2026-12-03 rule-gated hours): walks up to 5 ET calendar days after the
 * completion day (6+ days out is ambiguous as a bare weekday and keeps the
 * deadline wording) to find the first morning (4 AM start, 6 AM at the latest) where:
 *   - 04:00 starts at or after `max(holdUntil || completedAt, nowMs, minStartMs)`
 *   - the run finishes by `waterInBy` (morningRunEndMs: one zone from 6 AM, every zone on file from 4 AM).
 * Always recommends `<Day> morning starting at 4 AM` regardless of county
 * drought rules; never recommends evening watering; same-day deadlines with no
 * qualifying morning return null so the text keeps its "by <deadline>" wording.
 * @returns {string|null}
 */
function effectiveWindowFloor(instruction, opts) {
  const baseFloor = Date.parse(instruction.holdUntil || instruction.completedAt);
  if (!Number.isFinite(baseFloor)) return NaN;
  let floor = baseFloor;
  if (opts && Number.isFinite(opts.nowMs)) floor = Math.max(floor, opts.nowMs);
  if (opts && Number.isFinite(opts.minStartMs)) floor = Math.max(floor, opts.minStartMs);
  return floor;
}

function morningWindowPhrase(instruction, opts = {}) {
  if (!instruction || typeof instruction !== 'object') return null;
  const floor = effectiveWindowFloor(instruction, opts);
  const completed = Date.parse(instruction.completedAt);
  const deadline = Date.parse(instruction.waterInBy);
  if (![floor, completed, deadline].every(Number.isFinite) || floor > deadline) return null;
  const completedDate = new Date(completed);
  for (let offset = 0; offset < MAX_WEEKDAY_OFFSET; offset += 1) {
    const day = etDateString(addETDays(completedDate, offset));
    const start = parseETDateTime(`${day}T${MORNING_START}`);
    if (start.getTime() > deadline) return null;
    if (start.getTime() >= floor && morningRunEndMs(day, instruction) <= deadline) {
      return `${WEEKDAYS[etParts(start).dayOfWeek]} ${MORNING_PHRASE}`;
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
    const from = label(rainFrom(instruction).label);
    if (!from) return null;
    return ascii(`Rain forecast: about ${rain} between ${from} and ${checkpoint}. If ${amount} falls, skip the run. If not, run it.`);
  }
  return ascii(`Rain forecast: about ${rain} by ${checkpoint}. If ${amount} falls by then, skip the run. If not, run it.`);
}

// ── Natural tech-voice lawn watering text (GATE_LAWN_WATERING_TEXT_VOICE, owner 2026-12-04) ──

const GSM7_FIRST_NAME_RE = /^[A-Za-z][A-Za-z'-]{0,19}$/;
// Owner 2026-12-04: plain condition-only re-entry lines without "(your tech confirms timing)".
// Any pre-watering drying wait ("Let it dry first" / "Hold off watering until ... and it's dry") is carried by the hold sentence.
const KEEP_OFF_LINES = Object.freeze({
  dry: "Keep people and pets off the lawn until it's dry.",
  watered_in_and_dry: "Keep people and pets off the lawn until it's watered in and dry.",
});

function cleanTechFirstName(raw) {
  const first = String(raw || '').trim().split(/\s+/)[0] || '';
  return GSM7_FIRST_NAME_RE.test(first) ? first : null;
}

function humanWhenPhrase(morningWindow, byLabel, includeOffDay, hold) {
  if (morningWindow && morningWindow.endsWith(` ${MORNING_PHRASE}`)) {
    const day = morningWindow.slice(0, -(MORNING_PHRASE.length + 1));
    // No clock time right after "dry": it reads as when people may go back on the lawn.
    if (hold && (hold.dryOnly || hold.waitsForDry)) return includeOffDay ? `${day} morning (ok on an off day)` : `${day} morning`;
    // The hold sentence has just said "until Fri 4 AM".
    if (hold && hold.until === `${day} 4 AM`) return `${hold.tight ? 'right away' : 'that morning'}${includeOffDay ? ' (ok on an off day)' : ''}`;
    return includeOffDay ? `${day} morning (start 4 AM, ok on an off day)` : `${day} morning (start 4 AM)`;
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
  // Every zone on file fits only from 4 AM sharp, not from 6 AM: the text says "right away".
  const slackMs = Date.parse(instruction.waterInBy) - Date.parse(instruction.holdUntil) - (Number(instruction.allZonesMinutes) || 0) * 60000;
  return { dryOnly: false, until, waitsForDry, tight: slackMs < TIGHT_START_MS };
}

function humanForecastLine(instruction, forecastLine) {
  if (!forecastLine || !instruction || !instruction.forecast) return null;
  const { forecast } = instruction;
  const rain = formatInches(forecast.inches);
  const amount = formatInches(instruction.waterInInches);
  const checkpoint = label(forecast.checkpointLabel);
  if (!rain || !amount || !checkpoint) return null;
  if (forecast.afterHold === true) {
    const from = label(rainFrom(instruction).label);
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
  if (state === 'hold') return [humanHoldPrefix(hold), opts.morningBest];
  const by = label(instruction.waterInByLabel);
  if (!by) return null;
  if (instruction.longWindow === true) return buildHumanLongWindowParts(instruction, hold, by);
  const when = humanWhenPhrase(opts.morningWindow, by, opts.includeOffDay, hold);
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
  return ascii([lead, keepOff, ...actionParts].filter(Boolean).join(' '));
}

const TRIM_PASSES = Object.freeze([
  { keepOffTier: 'primary', shortLead: false, includeOffDay: true, includeRain: true, preferInches: false, morningBest: MORNING_BEST, maxSegments: 1 },
  // The early-morning sentence goes first: it never costs a second segment, or the pets their names.
  { keepOffTier: 'primary', shortLead: false, includeOffDay: true, includeRain: true, preferInches: false },
  { keepOffTier: 'primary', shortLead: true, includeOffDay: true, includeRain: true, preferInches: false },
  { keepOffTier: 'countFallback', shortLead: false, includeOffDay: true, includeRain: true, preferInches: false },
  { keepOffTier: 'countFallback', shortLead: true, includeOffDay: true, includeRain: true, preferInches: false },
  { keepOffTier: 'countFallback', shortLead: true, includeOffDay: false, includeRain: true, preferInches: false },
  { keepOffTier: 'generic', shortLead: true, includeOffDay: false, includeRain: false, preferInches: false },
  { keepOffTier: 'generic', shortLead: true, includeOffDay: false, includeRain: false, preferInches: true },
]);

function genericSegmentFloor(instruction, { morningWindow, forecastLine, tech, keepOff }, maxSegments) {
  for (const pass of TRIM_PASSES) {
    const body = assembleHumanBody(instruction, { ...pass, morningWindow, forecastLine, tech, keepOff });
    if (!body) continue;
    const { encoding, segmentCount } = countSegments(body);
    if (encoding === 'GSM_7' && segmentCount <= Math.min(maxSegments, pass.maxSegments || maxSegments)) return segmentCount;
  }
  return maxSegments;
}

/**
 * Natural, deterministic tech-voice lawn watering text (GATE_LAWN_WATERING_TEXT_VOICE, owner 2026-12-04;
 * personalized pets, owner 2026-12-20; 4 AM start, owner 2026-12-30).
 * Pure: no db, no clock, no gate. Always GSM-7 ASCII within `maxSegments` (default 2) and never
 * exceeds the unpersonalized generic text's segment count ($0 extra SMS spend).
 * @returns {string|null}
 */
function humanWateringText(instruction, opts = {}) {
  if (!instruction || typeof instruction !== 'object') return null;
  if (!['none', 'hold', 'water_in', 'hold_then_water_in'].includes(instruction.state)) return null;
  const tech = cleanTechFirstName(opts.techFirstName);
  const keepOffVariants = lawnKeepOffLines(opts.reentryRule, opts.petProfile);
  const maxSegments = opts.maxSegments ?? 2;
  const budget = keepOffVariants && keepOffVariants.primary !== keepOffVariants.generic
    ? genericSegmentFloor(instruction, { morningWindow: opts.morningWindow, forecastLine: opts.forecastLine, tech, keepOff: keepOffVariants.generic }, maxSegments)
    : maxSegments;
  for (const pass of TRIM_PASSES) {
    const keepOff = keepOffVariants ? keepOffVariants[pass.keepOffTier] : null;
    const body = assembleHumanBody(instruction, {
      ...pass,
      morningWindow: opts.morningWindow,
      forecastLine: opts.forecastLine,
      tech,
      keepOff,
    });
    if (!body) continue;
    const { encoding, segmentCount } = countSegments(body);
    if (encoding === 'GSM_7' && segmentCount <= Math.min(budget, pass.maxSegments || budget)) return body;
  }
  return null;
}

// ── Weed-only visit text (GATE_LAWN_WEED_ONLY_TEXT, owner 2026-12-26) ──
// Celsius, SedgeHammer and Blindside, alone or together (a surfactant beside them changes nothing). Every one of
// their labels keeps people off until the spray has dried, so the keep-off line is ALWAYS in this text. Times come
// from the frozen instruction, the same place the report reads them.
const SEDGE_PRODUCT = /^sedge\s*hammer\b/i;
const WEED_PRODUCT = /^(?:celsius|blindside)\b/i;
const ADJUSTED_REENTRY_LINE = 'Check your report for when people and pets can go back on the lawn.';

// 'sedge' | 'weeds' | 'weeds and sedge', or null when the visit used anything else.
function weedOnlyTreated(products) {
  const names = (Array.isArray(products) ? products : [])
    .filter((p) => !(p && p.mode === 'none' && /\bsurfactant\b/i.test(p.name || '')))
    .map((p) => String((p && p.name) || '').trim());
  const sedge = names.some((name) => SEDGE_PRODUCT.test(name));
  const weeds = names.some((name) => WEED_PRODUCT.test(name));
  if (!names.every((name) => SEDGE_PRODUCT.test(name) || WEED_PRODUCT.test(name))) return null;
  return [weeds && 'weeds', sedge && 'sedge'].filter(Boolean).join(' and ') || null;
}

// The watering and mowing sentences, or null for a shape these products do not make.
function weedOnlySteps(instruction) {
  const until = instruction.holdUntil && label(instruction.holdUntilLabel);
  if (!until) return null;
  const mowUntil = label(instruction.mowHold && instruction.mowHold.untilLabel);
  const hold = `No watering until ${until}${mowUntil ? `, no mowing until ${mowUntil}` : ''}.`;
  if (instruction.state === 'hold') return hold;
  const by = label(instruction.waterInByLabel);
  const amount = formatInches(instruction.waterInInches);
  if (instruction.state !== 'hold_then_water_in' || instruction.longWindow !== true || !by || !amount) return null;
  return `${hold} Then get about ${amount} of water by ${by}. ${COUNTS}`;
}

/**
 * @param {object} instruction  frozen buildWateringInstruction result
 * @param {{techFirstName?: string|null, reentryRule?: string|null, reentryAdjusted?: boolean, petProfile?: object|null}} [opts]
 * @returns {{ body: string, steps: string }|null}  `steps` is the body without its greeting, for a template that
 *   has its own lead. null = not a weed-only visit. The keep-off line is never trimmed: only the greeting and the
 *   pets' names shorten, and only when that saves a segment.
 */
function weedOnlyText(instruction, opts = {}) {
  const treated = weedOnlyTreated(instruction && instruction.products);
  const steps = treated && weedOnlySteps(instruction);
  if (!steps) return null;
  const tech = cleanTechFirstName(opts.techFirstName);
  const keepOff = lawnKeepOffLines(opts.reentryRule || 'dry', opts.petProfile);
  const lines = opts.reentryAdjusted ? [ADJUSTED_REENTRY_LINE] : [keepOff.primary, keepOff.countFallback, keepOff.generic];
  const did = `${tech ? 'I' : 'We'} treated ${treated}${treated === 'weeds' && instruction.state === 'hold' ? ' in your lawn' : ''} today.`;
  const leads = tech ? [`Hey, it's ${tech} with Waves.`, `${tech} at Waves:`] : ["Hey, it's Waves.", 'Waves:'];
  const options = lines.flatMap((line) => leads.map((lead) => {
    const rest = ascii(`${did} ${line} ${steps}`);
    const body = `${lead} ${rest}`;
    return { body, steps: rest, segments: countSegments(body).segmentCount };
  }));
  const fewest = Math.min(...options.map((option) => option.segments));
  const { body, steps: rest } = options.find((option) => option.segments === fewest);
  return { body, steps: rest };
}

module.exports = { MORNING_BEST, shortWateringText, shortForecastSentence, morningWindowPhrase, humanWateringText, weedOnlyText, KEEP_OFF_LINES };
