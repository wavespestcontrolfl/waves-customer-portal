'use strict';

/**
 * Rain-After-Treatment Proof Evaluator.
 *
 * Joins a visit's completion time, frozen product rainfast intervals (via
 * canonical `lawn-rainfast-watch.js`), and observed past Open-Meteo rainfall
 * (via canonical `application-conditions.js`, $0 extra API cost) to report
 * factual timing when a customer asks whether rain washed off their treatment.
 *
 * Owner ruling (`sms-company-facts.js:88-90`):
 * - Rain washing off a treatment before it dries earns NO automatic free
 *   return visit. This evaluator ALWAYS returns `promiseFreeRetreat: false`,
 *   flags `needsOfficeReview: true` on breach or unknown weather/labels, and
 *   uses the pinned `RAINFAST_WATCH_LINE` wording when rain hit before cure.
 */

const {
  BREACH_INCHES,
  RAINFAST_WATCH_LINE,
  rainfastWindows,
  judgeRainfastBreach,
} = require('./service-report/lawn-rainfast-watch');

const HOUR_MS = 3600000;
const QUARTER_HOUR_BELOW_MINUTES = 120;
const SETTLE_MS = HOUR_MS;

function toValidMs(value) {
  if (value == null || value === '') return NaN;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : NaN;
}

function unknownResult(reason) {
  return {
    status: 'unknown',
    reason,
    needsOfficeReview: true,
    promiseFreeRetreat: false,
    customerNote: null,
    breaches: [],
  };
}

async function verifyWindowsDry({ windows, fromMs, nowMs, latitude, longitude, fetchForecast, fetchQuarterHours }) {
  for (const w of windows) {
    const toMs = fromMs + w.minutes * 60000;
    const isShort = w.minutes < QUARTER_HOUR_BELOW_MINUTES;
    const slotMs = isShort ? 15 * 60000 : HOUR_MS;
    // Align to enclosing full slot boundaries so [encFrom, encTo] is a superset
    // of [fromMs, toMs]: only when the full enclosing upper bound is < 0.25 in
    // can we honestly confirm the window stayed dry without missing edge minutes.
    const encFrom = Math.floor(fromMs / slotMs) * slotMs;
    const encTo = Math.ceil(toMs / slotMs) * slotMs;
    const args = { latitude, longitude, from: new Date(encFrom), to: new Date(encTo), timeoutMs: 2500 };
    const result = isShort
      ? (typeof fetchQuarterHours === 'function' ? await fetchQuarterHours(args).catch(() => null) : null)
      : await fetchForecast({ ...args, now: new Date(nowMs), exactTotal: true }).catch(() => null);
    if (!result || result.status !== 'ok') return false;
    const total = result.precipitationInTotalExact;
    if (typeof total !== 'number' || !Number.isFinite(total)) return false;
    if (total + 1e-9 >= BREACH_INCHES) return false;
  }
  return true;
}

function hasValidCoords(latitude, longitude) {
  if (latitude == null || longitude == null || latitude === '' || longitude === '') return false;
  const lat = Number(latitude);
  const lng = Number(longitude);
  return Number.isFinite(lat) && Number.isFinite(lng) && !(lat === 0 && lng === 0);
}

function resolveWeatherFetchers(fetchForecast, fetchQuarterHours) {
  if (fetchForecast && fetchQuarterHours) return { forecastFn: fetchForecast, quarterFn: fetchQuarterHours };
  const appCond = require('./service-report/application-conditions');
  return {
    forecastFn: fetchForecast || appCond.fetchPropertyForecast,
    quarterFn: fetchQuarterHours || appCond.fetchPropertyRainQuarterHours,
  };
}

async function evaluateRainAfterTreatment({
  products,
  frozenFacts,
  completedAt,
  latitude,
  longitude,
  now = new Date(),
  fetchForecast = null,
  fetchQuarterHours = null,
} = {}) {
  const fromMs = toValidMs(completedAt);
  const nowMs = toValidMs(now);
  if (!Number.isFinite(fromMs) || !Number.isFinite(nowMs)) return unknownResult('missing_timestamp');
  if (!hasValidCoords(latitude, longitude)) return unknownResult('missing_coordinates');

  const windows = rainfastWindows(products, frozenFacts);
  if (windows === null) return unknownResult('unknown_product_rainfast');
  if (!windows.length) {
    return {
      status: 'no_rainfast_window',
      reason: null,
      needsOfficeReview: false,
      promiseFreeRetreat: false,
      customerNote: null,
      breaches: [],
    };
  }

  const maxMinutes = Math.max(...windows.map((w) => w.minutes));
  if (nowMs < fromMs + maxMinutes * 60000 + SETTLE_MS) return unknownResult('window_not_settled');

  const { forecastFn, quarterFn } = resolveWeatherFetchers(fetchForecast, fetchQuarterHours);

  const breachItem = await judgeRainfastBreach({
    products,
    frozenFacts,
    completedAt: new Date(fromMs),
    now: new Date(nowMs),
    latitude,
    longitude,
    fetchForecast: forecastFn,
    fetchQuarterHours: quarterFn,
  });
  if (breachItem) {
    return {
      status: 'rain_before_cure',
      reason: 'rainfast_breached',
      needsOfficeReview: true,
      promiseFreeRetreat: false,
      customerNote: RAINFAST_WATCH_LINE,
      breaches: breachItem.breaches,
    };
  }

  const confirmedDry = await verifyWindowsDry({
    windows,
    fromMs,
    nowMs,
    latitude,
    longitude,
    fetchForecast: forecastFn,
    fetchQuarterHours: quarterFn,
  });
  if (!confirmedDry) return unknownResult('weather_unreadable');

  return {
    status: 'cured_before_rain',
    reason: null,
    needsOfficeReview: false,
    promiseFreeRetreat: false,
    customerNote: 'Our weather data does not show heavy rain during the rainfast window after your visit.',
    breaches: [],
  };
}

module.exports = {
  evaluateRainAfterTreatment,
};
