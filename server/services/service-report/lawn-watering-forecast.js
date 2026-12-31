'use strict';

// Forecast-aware water-in sentence and observed-rain close-out for the lawn
// watering banner (GATE_LAWN_WATERING_FORECAST, lawn report rebuild P30).
//
// Two pieces, both for a plain WATER-IN instruction only. A hold, and the
// hold-then-water-in mix, never get either: a forecast must not soften a
// hold, and nothing here may say that rain "counts" while a hold is on.
//
//   1. FROZEN, at completion (the write gate): when the property forecast says
//      at least the water-in amount of rain falls inside the water-in window,
//      one conditional sentence is frozen beside the instruction as
//      instruction.forecast = { line, inches, ... }. It is NEVER part of
//      instruction.lines: the PDF, the watering text, the hero task and Ask
//      Waves read `lines` and so stay exactly as written. Only the live banner
//      (banner.forecastLine) shows it, and stripLiveOnlyScheduleFields drops it
//      from every non-live render. Replays read the stored sentence verbatim.
//      The sentence points at a CHECKPOINT six hours before the deadline (so a
//      full cycle still fits if the rain did not come) and is only written when
//      the forecast TO THE CHECKPOINT reaches the label amount.
//   2. LIVE, on the web view only: radar-measured (MRMS) rain that reached the
//      water-in amount INSIDE the window adds a qualified note under the
//      instruction (banner.observedRain); the instruction itself stays.
//      Forecast never closes anything. MRMS here is a DAILY rollup, so only
//      whole Eastern days that lie inside the window (with a one-hour margin at
//      each edge for the day-boundary convention of the source) are counted; a
//      lower bound, never a guess about the hours of a partial day.
//
// GATE_LAWN_WATERING_TEXT_FORECAST (owner 2026-10-22: "account for weather
// ... we have two sources now") changes piece 1 only, at completion:
//   - the sentence is frozen only when BOTH sources agree: the Open-Meteo
//     amount reaches the label amount (as above) AND the NWS hourly forecast
//     calls rain likely in the same window (nwsAgreement);
//   - a timed hold then a short water-in gets the sentence too, for rain
//     between the hold's printed end and the checkpoint. Rain inside the hold
//     never counts; a hold that waits for drying has no clock end and gets none;
//   - the watering text carries the frozen sentence (lawn-watering-sms.js).
//     The PDF and `lines` stay as written.
//
// Copy rules: inches only, never a probability or a percent; fixed sentences
// chosen by code from facts; no model; no re-entry or "keep off" wording.

// The checkpoint label uses the same day/time formatter as waterInByLabel.
const { formatInches, _private: { formatWhen } } = require('./lawn-watering-instruction');

const HOUR_MS = 3600000;
// Whole-day MRMS totals are labelled by calendar day; an hour of slack at each
// edge keeps a day whose source boundary differs from Eastern midnight from
// leaking rain that fell outside the window into the total.
const DAY_EDGE_MARGIN_MS = HOUR_MS;
const FORECAST_TIMEOUT_MS = 3000;
const CLOSE_OUT_DEADLINE_MS = 2500;
// The forecast sentence asks the customer to look at the rain by a CHECKPOINT
// this long before the water-in deadline, so a multi-zone cycle still fits
// inside the label window if the rain did not come. It is emitted only when
// completion to checkpoint is itself at least this long.
const CHECKPOINT_HOURS_BEFORE_DEADLINE = 6;
const MIN_CHECKPOINT_WINDOW_HOURS = 6;
// The NWS "rain likely" band starts at 60% (its forecast wording: "chance" up
// to 50%, "likely" 60-70%). The second source agrees only at or above it.
const NWS_LIKELY_CHANCE = 60;

function finitePositive(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function toMs(value) {
  if (value == null || value === '') return NaN;
  const t = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(t) ? t : NaN;
}

// The fixed sentences. Every number is in inches; none is a probability.
function forecastSentence({ forecastInches, waterInInches, checkpointLabel, holdEndLabel = null }) {
  const forecast = formatInches(forecastInches);
  const amount = formatInches(waterInInches);
  if (!forecast || !amount || !checkpointLabel) return null;
  // After a timed hold only rain from the hold's end counts, so the window
  // names both ends (GATE_LAWN_WATERING_TEXT_FORECAST).
  if (holdEndLabel) {
    return `About ${forecast} of rain is forecast between ${holdEndLabel} and ${checkpointLabel}. If at least ${amount} falls in that time, it counts as watering in today’s treatment. If it does not, run the watering above right away.`;
  }
  return `About ${forecast} of rain is forecast by ${checkpointLabel}. If at least ${amount} has fallen by then, it counts as watering in today’s treatment. If it has not, run the watering above right away.`;
}

// Qualified like the existing rain-since-visit copy (email-division
// payload-builders.js: "of rain near your address since the visit; local
// totals may vary"): a ~1 km radar cell is not the customer's lawn, so the
// note never replaces the instruction and tells the customer what to do if
// their own lawn stayed dry.
function closeOutSentence({ measuredInches }) {
  const measured = formatInches(measuredInches);
  if (!measured) return null;
  return `Radar measured about ${measured} of rain near your address since your visit. If your lawn got that rain, it counts as watering in today’s treatment. Local totals may vary, so run the watering above if your lawn stayed dry.`;
}

// Copy that must never reach a customer from this module.
const BANNED_COPY = /%|\bpercent\b|\bchance\b|\bprobabilit|\blikelihood\b|\bodds\b|\bkeep\s+off\b|\bstay\s+off\b|\bre-?entry\b/i;
function copyIsClean(text) {
  return typeof text === 'string' && text.trim().length > 0 && !BANNED_COPY.test(text);
}

// Only a plain water-in instruction can carry either piece. A long-window
// water-in already says rain counts and asks for no run, so neither sentence
// ("run the watering above") applies to it.
function isPlainWaterIn(instruction) {
  return !!instruction && typeof instruction === 'object' && instruction.state === 'water_in'
    && !instruction.holdUntil && !instruction.holdUntilLabel && instruction.longWindow !== true;
}

// A timed hold, then a short water-in (GATE_LAWN_WATERING_TEXT_FORECAST). The
// hold must end by the clock: a hold that waits for drying leaves expiresAt
// null. A long window, or a short water-in beside a long one, gets nothing.
function isAfterHoldWaterIn(instruction) {
  return !!instruction && typeof instruction === 'object' && instruction.state === 'hold_then_water_in'
    && !!instruction.holdUntil && !!instruction.expiresAt && instruction.longWindow !== true && !instruction.later;
}

// Where rain starts to count after a hold: the hold's own end when the printed one was moved to
// 4 AM, because rain that night waters the treatment in too.
function rainFrom(instruction) {
  const { holdEndsAt, holdUntil, holdUntilLabel, completedAt } = instruction;
  return holdEndsAt
    ? { at: holdEndsAt, label: formatWhen(new Date(holdEndsAt), new Date(completedAt)) }
    : { at: holdUntil, label: holdUntilLabel };
}

// ── 1. Frozen at completion ─────────────────────────────────────────────

// The forecast window [from, checkpoint] and its labels, or null. From the
// completion for a plain water-in; from the hold's printed end after a timed
// hold (afterHold). Labels are relative to the completion, like the lines.
function forecastWindow(instruction, { afterHold = false } = {}) {
  const held = afterHold && isAfterHoldWaterIn(instruction);
  if (!held && !isPlainWaterIn(instruction)) return null;
  const amount = finitePositive(instruction.waterInInches);
  const completedMs = toMs(instruction.completedAt);
  const from = held ? rainFrom(instruction) : { at: instruction.completedAt, label: null };
  const fromMs = toMs(from.at);
  const deadlineMs = toMs(instruction.waterInBy);
  if (amount == null || !Number.isFinite(completedMs) || !Number.isFinite(fromMs) || !Number.isFinite(deadlineMs) || deadlineMs <= fromMs) return null;
  // The customer is asked to look at the rain by the checkpoint, not the
  // deadline: no sentence unless there are at least 6 hours to the checkpoint.
  // Never before the printed hold ends: "it has not rained, run it" must not come while the lawn is on hold.
  // Every zone on file still has to finish between the checkpoint and the deadline.
  const runMs = Math.max(CHECKPOINT_HOURS_BEFORE_DEADLINE * HOUR_MS, finitePositive(instruction.allZonesMinutes) * 60000);
  const checkpointMs = Math.max(deadlineMs - runMs, held ? toMs(instruction.holdUntil) : 0);
  if (checkpointMs - fromMs < MIN_CHECKPOINT_WINDOW_HOURS * HOUR_MS) return null;
  const checkpointLabel = formatWhen(new Date(checkpointMs), new Date(completedMs));
  if (typeof checkpointLabel !== 'string' || !checkpointLabel) return null;
  const holdEndLabel = from.label;
  if (held && (typeof holdEndLabel !== 'string' || !holdEndLabel)) return null;
  return { amount, fromMs, checkpointMs, checkpointLabel, holdEndLabel };
}

// The second source: the NWS hourly forecast (weather-forecast.js
// getHourlyRainOutlook) calls rain likely in at least one hour that overlaps
// the window. A backup answer is Open-Meteo again (its hours carry
// `source: 'open-meteo'`), so it never agrees. Returns what agreed, or null.
function nwsAgreement(hours, windowFromMs, windowToMs) {
  if (!Array.isArray(hours) || !hours.length || hours.some((h) => h && h.source === 'open-meteo')) return null;
  let peakChance = null;
  let inside = 0;
  for (const hour of hours) {
    const start = toMs(hour && hour.startTime);
    if (!Number.isFinite(start) || start + HOUR_MS <= windowFromMs || start >= windowToMs) continue;
    inside += 1;
    const chance = hour.rainChance;
    if (typeof chance === 'number' && Number.isFinite(chance) && (peakChance == null || chance > peakChance)) peakChance = chance;
  }
  if (!inside || peakChance == null || peakChance < NWS_LIKELY_CHANCE) return null;
  return { source: 'nws', peakChance, hours: inside };
}

/**
 * The forecast block to freeze beside a water-in instruction, or null (the
 * caller then writes exactly today's instruction). Fail-open: any miss, an
 * incomplete hourly series, a forecast below the water-in amount, or a thrown
 * fetch returns null.
 *
 * @param {object} input
 * @param {object} input.instruction  buildWateringInstruction result
 * @param {number|string|null} input.latitude
 * @param {number|string|null} input.longitude
 * @param {Function} input.fetchForecast  fetchPropertyForecast
 * @param {Function} [input.fetchNwsHourly]  getHourlyRainOutlook; given, the NWS
 *   hourly forecast must agree (GATE_LAWN_WATERING_TEXT_FORECAST)
 * @param {boolean} [input.afterHold]  also read a timed hold then a water-in
 *   (GATE_LAWN_WATERING_TEXT_FORECAST)
 */
async function resolveWaterInForecast({ instruction, latitude, longitude, fetchForecast, fetchNwsHourly, afterHold } = {}) {
  try {
    if (typeof fetchForecast !== 'function') return null;
    const window = forecastWindow(instruction, { afterHold });
    if (!window) return null;
    const { amount, fromMs, checkpointMs, checkpointLabel, holdEndLabel } = window;
    const needsNws = typeof fetchNwsHourly === 'function';
    // Both reads at once: the second source adds no wait beyond the slower read.
    const [result, agreement] = await Promise.all([
      fetchForecast({
        latitude, longitude, from: new Date(fromMs), to: new Date(checkpointMs), timeoutMs: FORECAST_TIMEOUT_MS,
      }),
      needsNws
        ? Promise.resolve()
          .then(() => fetchNwsHourly(latitude, longitude, { budgetMs: FORECAST_TIMEOUT_MS, nwsBudgetMs: FORECAST_TIMEOUT_MS }))
          .then((hours) => nwsAgreement(hours, fromMs, checkpointMs))
          .catch(() => null)
        : null,
    ]);
    if (!result || result.status !== 'ok') return null;
    const total = result.precipitationInTotal;
    // null = a needed hour had no reading (or no whole hour in the window):
    // never read as zero, never as rain.
    if (typeof total !== 'number' || !Number.isFinite(total)) return null;
    // The sentence only exists when the forecast TO THE CHECKPOINT reaches the
    // label amount; rain forecast only after it would leave the customer waiting.
    if (total < amount) return null;
    if (needsNws && !agreement) return null;
    const line = forecastSentence({ forecastInches: total, waterInInches: amount, checkpointLabel, holdEndLabel });
    if (!copyIsClean(line)) return null;
    return {
      line,
      inches: Math.round(total * 100) / 100,
      source: 'open_meteo',
      ...(agreement ? { agreement } : {}),
      ...(holdEndLabel ? { afterHold: true } : {}),
      fetchedAt: typeof result.fetchedAt === 'string' ? result.fetchedAt : null,
      windowFrom: new Date(fromMs).toISOString(),
      windowTo: new Date(checkpointMs).toISOString(),
      checkpointAt: new Date(checkpointMs).toISOString(),
      checkpointLabel,
    };
  } catch {
    return null;
  }
}

// The frozen sentence, shape-checked, for the banner and the watering text.
// Anything unexpected is ignored (today's banner), never repaired. A sentence
// frozen after a hold is read only beside the hold it was written for.
function frozenForecastLine(instruction) {
  const forecast = instruction && instruction.forecast;
  if (!forecast || typeof forecast !== 'object' || Array.isArray(forecast)) return null;
  if (!(forecast.afterHold === true ? isAfterHoldWaterIn(instruction) : isPlainWaterIn(instruction))) return null;
  if (!Number.isFinite(Number(forecast.inches)) || Number(forecast.inches) <= 0) return null;
  return copyIsClean(forecast.line) ? forecast.line : null;
}

// The sentence the watering text may carry (GATE_LAWN_WATERING_TEXT_FORECAST):
// only one frozen with the NWS agreement. A visit frozen while only Open-Meteo
// was read keeps its sentence on the live banner, never in a text.
function textForecastLine(instruction) {
  // A short water-in beside a long one (instruction.later) gets no sentence:
  // rain that covers today's short amount does not cover the later one.
  if (instruction && instruction.later) return null;
  const agreement = instruction && instruction.forecast && instruction.forecast.agreement;
  if (!agreement || agreement.source !== 'nws' || !(Number(agreement.peakChance) >= NWS_LIKELY_CHANCE)) return null;
  return frozenForecastLine(instruction);
}

// ── 2. Live close-out ───────────────────────────────────────────────────

/**
 * The Eastern calendar days that lie wholly inside [completedAt, waterInBy]
 * (one-hour margin at each edge) and have already ended. Pure.
 *
 * @param {object} instruction
 * @param {Date} now
 * @param {Function} etDayWindow  application-conditions etDayWindow(ymd) -> {from,to}
 * @param {Function} etDateString utils/datetime-et etDateString(date) -> ymd
 * @returns {string[]} YYYY-MM-DD
 */
function wholeDaysInsideWindow(instruction, now, { etDayWindow, etDateString }) {
  const startMs = toMs(instruction?.completedAt);
  const endMs = toMs(instruction?.waterInBy);
  const nowMs = now instanceof Date ? now.getTime() : toMs(now);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs || !Number.isFinite(nowMs)) return [];
  const days = [];
  let cursor = new Date(startMs);
  // At most 8 days (the rule's longest window is 168 h); the loop bound keeps
  // a malformed window from spinning.
  for (let i = 0; i < 9; i += 1) {
    const ymd = etDateString(cursor);
    const win = etDayWindow(ymd);
    if (win) {
      const from = win.from.getTime();
      const to = win.to.getTime();
      if (from - DAY_EDGE_MARGIN_MS >= startMs && to + DAY_EDGE_MARGIN_MS <= endMs && to <= nowMs && !days.includes(ymd)) days.push(ymd);
      if (from > endMs) break;
      cursor = new Date(to + 60000);
    } else {
      cursor = new Date(cursor.getTime() + 24 * HOUR_MS);
    }
  }
  return days;
}

/**
 * The close-out for a water-in instruction given MRMS daily totals for the
 * days inside its window, or null. Pure. Measured rain only; the sum of the
 * known days is a lower bound (a gap day is unknown, never zero-filled and
 * never guessed), and it must reach the water-in amount.
 *
 * @param {object} instruction
 * @param {Array<{date: string, inches: number|null}>} mrmsDays
 * @param {string[]} insideDays  wholeDaysInsideWindow result
 */
function observedCloseOut(instruction, mrmsDays, insideDays) {
  if (!isPlainWaterIn(instruction) || !Array.isArray(mrmsDays) || !Array.isArray(insideDays) || !insideDays.length) return null;
  const amount = finitePositive(instruction.waterInInches);
  if (amount == null) return null;
  let total = 0;
  const used = [];
  for (const day of mrmsDays) {
    if (!day || !insideDays.includes(day.date)) continue;
    if (typeof day.inches !== 'number' || !Number.isFinite(day.inches) || day.inches < 0) continue;
    total += day.inches;
    used.push(day.date);
  }
  total = Math.round(total * 100) / 100;
  if (total < amount) return null;
  const line = closeOutSentence({ measuredInches: total });
  if (!copyIsClean(line)) return null;
  return { inches: total, line, source: 'mrms', days: used };
}

/**
 * Attach the live close-out to the payload's banner (LIVE web view only; the
 * caller guards the mode). Fail-open: any miss leaves the banner as it was.
 * Never runs for a hold or hold-then-water-in, for an already-expired banner,
 * or when no whole day lies inside the window (no network call then).
 *
 * @param {object} data      the /data payload (mutated: reportV2.banner.observedRain)
 * @param {object} deps      { instruction (the FROZEN one), latitude, longitude, now,
 *                             fetchMrmsDailyRain, etDayWindow, etDateString }
 */
async function attachLiveCloseOut(data, deps = {}) {
  try {
    const banner = data?.reportV2?.banner;
    const instruction = deps.instruction;
    if (!banner || banner.state !== 'water_in' || !isPlainWaterIn(instruction)) return data;
    const now = deps.now instanceof Date ? deps.now : new Date();
    const expiresMs = toMs(banner.expiresAt);
    // The banner already ended: the "ended" note stands, no lookup.
    if (Number.isFinite(expiresMs) && now.getTime() > expiresMs) return data;
    const inside = wholeDaysInsideWindow(instruction, now, deps);
    if (!inside.length) return data;
    if (deps.latitude == null || deps.longitude == null || deps.latitude === '' || deps.longitude === '') return data;
    const lat = Number(deps.latitude);
    const lon = Number(deps.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || (lat === 0 && lon === 0)) return data;
    // The deadline wins the race AND cancels the radar request, so a slow
    // lookup does not keep running after the page has moved on.
    const controller = new AbortController();
    let timer;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => { controller.abort(); resolve(null); }, deps.deadlineMs ?? CLOSE_OUT_DEADLINE_MS);
    });
    const mrms = await Promise.race([
      Promise.resolve(deps.fetchMrmsDailyRain({
        latitude: lat, longitude: lon, start: inside[0], end: inside[inside.length - 1], signal: controller.signal,
      })).catch(() => null),
      deadline,
    ]).finally(() => clearTimeout(timer));
    const closeOut = observedCloseOut(instruction, mrms?.days, inside);
    if (closeOut) banner.observedRain = closeOut;
  } catch {
    /* fail open: the banner stays as it was */
  }
  return data;
}

module.exports = {
  rainFrom,
  formatInches,
  forecastSentence,
  closeOutSentence,
  copyIsClean,
  isPlainWaterIn,
  isAfterHoldWaterIn,
  nwsAgreement,
  resolveWaterInForecast,
  frozenForecastLine,
  textForecastLine,
  wholeDaysInsideWindow,
  observedCloseOut,
  attachLiveCloseOut,
};
