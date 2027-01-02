/**
 * Public Pest Pressure Forecast orchestrator.
 *
 * Resolves an inbound request (location slug / zip) to a Florida point, pulls
 * live weather signals, scores every pest for the current month, and assembles
 * the JSON payload consumed by the public route and the embeddable widget.
 *
 * computeForecast() is pure (location + signals + date in, payload out) so the
 * model is unit-testable without the network. getForecast() wraps it with the
 * live weather lookup and a per-location response cache that lasts exactly
 * as long as the weather signals it was computed from (their freshUntil).
 */

const { scorePests, MODEL_VERSION } = require('./pests');
const { resolveLocation } = require('./locations');
const { getWeatherSignals, signalsSoFar, flags } = require('./weather');
const { answerWithin } = require('../../utils/answer-within');
const { historyEnabled, compareForecasts, readPreviousForecast, readSnapshot } = require('./history');
const logger = require('../logger');

const SITE = 'https://www.wavespestcontrol.com';
const LANDING = `${SITE}/tools/pest-pressure-forecast/`;
const BRAND = 'Waves Pest Control';
const DISCLAIMER = 'A seasonal and weather-based model, not a measurement or guarantee of pest activity. Local observation accuracy has not yet been validated.';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];

const _cache = new Map(); // slug -> { forecast, freshUntil }
const _inFlight = new Map(); // cacheKey -> Promise<{ forecast, freshUntil }>
const _historyReads = new Map(); // kind:slug -> { day, reading }

// Portal runs on Eastern Time end-to-end; derive the calendar month/day there
// so the seasonal curve and the "as of" label don't shift around UTC midnight.
function etParts(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date).reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {});
  return { year: parts.year, month: Number(parts.month), dateStr: `${parts.year}-${parts.month}-${parts.day}` };
}

function joinList(items) {
  if (items.length <= 1) return items[0] || '';
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
}

function weatherLead(s, monthName) {
  if (!s.hasWeather) return `${monthName} in Florida`;
  if (s.hot && s.wet) return 'Hot and wet weather';
  if (s.warm && s.wet) return 'Warm, wet weather';
  if (s.wet) return 'A wet stretch';
  if (s.coolSnap) return 'A cool snap';
  if (s.hot) return s.dry ? 'Hot, dry weather' : 'Hot weather';
  if (s.warm) return 'Warm weather';
  if (s.dry) return 'Dry weather';
  return `${monthName} weather`;
}

function buildSummary(pests, s, monthName) {
  const lead = weatherLead(s, monthName);
  const above = pests.filter((p) => p.baseline_comparison === 'above').slice(0, 2).map((p) => p.shortName);
  if (above.length) return `${lead} puts the modeled outlook for ${joinList(above)} above the usual ${monthName} baseline.`;
  const watch = pests.filter((p) => p.level === 'high' || p.level === 'elevated').slice(0, 2).map((p) => p.shortName);
  if (watch.length) return `${lead}: the model rates ${joinList(watch)} as elevated for current conditions.`;
  return `${lead}: the model rates overall pest pressure on the lower side for current conditions.`;
}

function weatherSummary(s) {
  if (!s.hasWeather) return 'Seasonal outlook (live weather unavailable)';
  const parts = [];
  if (s.tempHighF != null) parts.push(`${s.tempHighF}°F`);
  if (s.precipChance != null) parts.push(`${s.precipChance}% chance of rain`);
  return parts.join(' · ') || 'Seasonal outlook';
}

/**
 * Pure forecast assembly. location: resolved location object; signals: from
 * weather.flags(); date: JS Date (defaults handled by caller). Deterministic.
 */
function computeForecast(location, signals, date) {
  const { month, dateStr } = etParts(date);
  const monthName = MONTHS[month - 1];
  const ranked = scorePests(month, signals);

  return {
    model_version: MODEL_VERSION,
    evidence: { kind: 'seasonal_weather_model', observation_validation: 'not_validated' },
    location: {
      slug: location.slug,
      label: location.label,
      region: location.region,
      county: location.county || null,
    },
    as_of_date: dateStr,
    generated_at: date.toISOString(),
    month,
    month_name: monthName,
    weather: {
      available: !!signals.hasWeather,
      temp_high_f: signals.tempHighF ?? null,
      precip_chance: signals.precipChance ?? null,
      recent_rain_in: signals.recentRainIn ?? null,
      source: signals.source ?? null,
      summary: weatherSummary(signals),
    },
    summary: buildSummary(ranked, signals, monthName),
    pests: ranked.map((p) => ({
      key: p.key,
      label: p.label,
      emoji: p.emoji,
      category: p.category,
      score: p.score,
      score10: p.score10,
      baseline: p.baseline,
      baseline_comparison: p.baseline_comparison,
      level: p.level,
      trend: p.trend,
      trend_basis: 'seasonal_baseline',
      week_over_week: null,
      note: p.note,
    })),
    attribution: {
      brand: BRAND,
      text: `Florida Pest Pressure Forecast by ${BRAND}`,
      url: `${LANDING}?utm_source=embed&utm_medium=widget&utm_campaign=pest-forecast&utm_content=${encodeURIComponent(location.slug)}`,
    },
    disclaimer: DISCLAIMER,
  };
}

/**
 * Live forecast plus the epoch ms it stays fresh until — the weather signals'
 * freshUntil (3 hours; 15 minutes while a SWFL city's rain reading is
 * missing; never past ET midnight). Cached per slug for exactly that long;
 * the public route derives its HTTP cache lifetimes from it. Never throws —
 * weather failures degrade to the seasonal baseline.
 */
async function getForecastWithFreshness({ location, zip } = {}, { now } = {}) {
  const loc = resolveLocation({ location, zip });
  const withHistory = historyEnabled();
  // A kill-switch change must not keep serving a history-enriched cached row.
  const cacheKey = `${loc.slug}:${withHistory}`;
  const cached = _cache.get(cacheKey);
  if (cached && Date.now() < cached.freshUntil) return cached;

  const existing = _inFlight.get(cacheKey);
  if (existing) return existing;

  const promise = (async () => {
    const signals = await getWeatherSignals({ lat: loc.lat, lng: loc.lng, region: loc.region });
    let forecast = computeForecast(loc, signals, now || new Date());
    let previous = null;
    if (withHistory) {
      try {
        previous = await lastWeek(forecast);
        forecast = compareForecasts(forecast, previous);
      } catch (err) {
        // Missing migration / DB outage must not take the weather outlook down
        // or turn an unavailable comparison into an invented "flat" trend.
        logger.warn(`[pest-forecast] history unavailable: ${err.message}`);
      }
    }
    const entry = { forecast, previous, freshUntil: signals.freshUntil };
    _cache.set(cacheKey, entry);
    return entry;
  })().finally(() => {
    if (_inFlight.get(cacheKey) === promise) _inFlight.delete(cacheKey);
  });

  _inFlight.set(cacheKey, promise);
  return promise;
}

// One read for everyone who asks while it runs, and for the rest of the day when `keep`. A failed read is tried again.
function readOnce(kind, { location, as_of_date: day }, read, { keep = false } = {}) {
  const key = `${kind}:${location.slug}`;
  const held = _historyReads.get(key);
  if (held?.day === day) return held.reading;
  const entry = { day, reading: read() };
  const forget = () => { if (_historyReads.get(key) === entry) _historyReads.delete(key); };
  _historyReads.set(key, entry);
  entry.reading.then(keep ? () => {} : forget, forget);
  return entry.reading;
}
// Last week's forecast does not change today, so the saved and the live forecast are compared with the same one read.
const lastWeek = (forecast) => readOnce('lastWeek', forecast, () => readPreviousForecast(forecast), { keep: true });
const savedSnapshot = (today) => readOnce('saved', today, () => readSnapshot(today, today.as_of_date));

/** Today's forecast as it was last read, or after a release as the daily history saved it. Null when there is none. */
async function savedToday(loc, cached, now) {
  const today = { as_of_date: etParts(now).dateStr, location: { slug: loc.slug }, model_version: MODEL_VERSION };
  if (cached?.forecast.as_of_date === today.as_of_date && cached.forecast.weather.available) return cached.forecast;
  if (!historyEnabled()) return null;
  try {
    const [saved, previous] = await Promise.all([
      savedSnapshot(today), lastWeek(today).catch(() => null),
    ]);
    return saved && compareForecasts(saved, previous);
  } catch (err) {
    logger.warn(`[pest-forecast] saved forecast unavailable: ${err.message}`);
    return null;
  }
}

/**
 * getForecastWithFreshness for a page that is waiting: today's saved forecast is shown at once while the next is read.
 * With none saved, after 2.5 seconds it answers from what is known by then. That is
 * today's latest reading of each part of the weather, and last week's forecast when one was read for an earlier answer.
 * Both are already past their freshness (0), so nothing keeps them, and the full forecast still fills the cache for the next ask.
 */
async function getForecastForPage({ location, zip } = {}) {
  const loc = resolveLocation({ location, zip });
  const cached = _cache.get(`${loc.slug}:${historyEnabled()}`);
  const reading = getForecastWithFreshness({ location, zip });
  if (cached && Date.now() < cached.freshUntil) return reading;
  const saved = savedToday(loc, cached, new Date()).then((forecast) => (forecast ? { forecast, freshUntil: 0 } : reading));
  return answerWithin(Promise.race([saved, reading]), () => {
    const now = new Date();
    const previous = _cache.get(`${loc.slug}:${historyEnabled()}`)?.previous;
    return { forecast: compareForecasts(computeForecast(loc, signalsSoFar(loc, now), now), previous), freshUntil: 0 };
  });
}

/** The live forecast payload alone (see getForecastWithFreshness). */
async function getForecast(request, options) {
  return (await getForecastWithFreshness(request, options)).forecast;
}

/**
 * Non-blocking forecast lookup for service-report reads: returns fresh cache or
 * same-day stale cache immediately (triggering a background refresh), and caps
 * cold weather fetches to `timeoutMs` before falling back to the deterministic
 * seasonal baseline while the background fetch continues warming the cache.
 */
async function getForecastFast({ location, zip } = {}, { timeoutMs = 350, now } = {}) {
  const refDate = now || new Date();
  const loc = resolveLocation({ location, zip });
  const withHistory = historyEnabled();
  const cacheKey = `${loc.slug}:${withHistory}`;
  const cached = _cache.get(cacheKey);
  if (cached && Date.now() < cached.freshUntil) return cached.forecast;

  const refresh = getForecastWithFreshness({ location, zip }, { now }).catch(() => null);
  const { dateStr } = etParts(refDate);
  if (cached && cached.forecast?.as_of_date === dateStr) {
    return cached.forecast;
  }

  let timerId = null;
  const timedOut = Symbol('timeout');
  const timer = new Promise((resolve) => {
    timerId = setTimeout(() => resolve(timedOut), timeoutMs);
    if (timerId.unref) timerId.unref();
  });
  try {
    const winner = await Promise.race([refresh.then((entry) => entry?.forecast || null), timer]);
    if (winner && winner !== timedOut) return winner;
    return computeForecast(loc, flags({ hasWeather: false }), refDate);
  } finally {
    if (timerId !== null) clearTimeout(timerId);
  }
}

function _clearCache() {
  _cache.clear();
  _inFlight.clear();
  _historyReads.clear();
} // test hook

module.exports = { getForecast, getForecastWithFreshness, getForecastForPage, getForecastFast, computeForecast, _clearCache, LANDING, BRAND };
