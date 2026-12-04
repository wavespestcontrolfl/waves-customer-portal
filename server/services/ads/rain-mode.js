/**
 * Rain-day ads record. Owner 2026-11-23 ("only run ads for specific indoor services, on days before or during a
 * rain"; "we can stop at 2pm the day before"; "ok lets build this out").
 *
 * This module RECORDS what the rain rule would do. It changes nothing: it writes nothing to Google, sets no budget,
 * sends no message and pays for no lookup. A two-week record, scored against measured radar rain, comes before any
 * rule that acts on it.
 *
 * The 2-hour ad cron runs it as its own step (recordRainMode, job_health 'ads-rain-mode'), after the budget run.
 * One run:
 *   1. picks the day the ads sell, as the budget run does (budget-manager.js adjustBudgets): Sunday = Monday; before
 *      2 PM ET = today; from 2 PM ET = tomorrow. So the switch for a rain day is decided at 2 PM the day before, and
 *      the morning runs of that day check it again.
 *   2. reads the NWS hourly forecast (never the paid backup) at each forecast area of the day board
 *      (scheduling/forecast-zones.js ZONE_COORDS) and counts the work hours (DAY_OPEN to DAY_CLOSE) at RAIN_PCT or more.
 *      An area with RAIN_HOURS or more such hours is a rain area; one whose missing hours could still make it one is
 *      open and not counted. The day is a rain day when at least half of the settled areas are rain areas. Unknown is
 *      not dry: with fewer than MIN_AREAS settled the forecast is 'unknown', and the day keeps its last settled call
 *      (none yet = nothing would change). Fewer than MIN_AREAS answered fails the tick.
 *   3. decides, for each Google campaign, what the rule would set: an 'outdoor' campaign stops (the budget run's 1%
 *      floor) on a rain day, an 'indoor' campaign runs at its base on a rain day and stops on a dry day, and any other
 *      campaign (the brand campaign) is left alone. A campaign's class is ad_campaigns.metadata.rain_class
 *      ('indoor' | 'outdoor'), set by hand and always winning; with no rain_class, a campaign marked with a route
 *      line (ads/route-fill.js routeLineOf) is outdoor.
 *   4. writes the run to system_settings 'ads.rain_mode.last' and 'ads.rain_mode.history' (last HISTORY_MAX), and the
 *      day's latest call to 'ads.rain_mode.days' (one row per sold day, kept DAYS_MAX), the record the ad results
 *      report joins on.
 *   5. scores past days: a day whose call is recorded and not yet scored reads the MEASURED RAIN IN WORK HOURS at each
 *      area (scheduling/work-hour-rain.js: IEM airport hourly gauge reads, area -> station map there), least recently
 *      tried first. An area is wet with RAIN_HOURS or more work hours of measurable rain (0.01 in); a wet day has half
 *      or more of all areas wet. A gap that could flip that waits (SCORE_GIVE_UP_DAYS, then the areas read decide,
 *      marked partial). The score is kept on the day's row (score.basis 'work_hours'): the area readings, wet_areas,
 *      wet_day, hit (the latest call) and cutoff_hit (the first settled call made before the day, from 2 PM the day
 *      before: the one the ads act on). The first grader compared a DAILY radar total (mrms-qpe.js, WET_INCHES) with a
 *      work-hours rule and scored 2026-11-25 wrong; that daily score stays on the row as score_daily, for comparison.
 *   6. keeps the forecast numbers: per area the NWS chance of each work hour of the sold day, as `cutoff_chances` (frozen
 *      with the cutoff) and `latest_chances` (an hour the feed already dropped keeps its earlier reading), so a past
 *      day can be replayed.
 *   Campaigns of google_ads, google_lsa and facebook are classified and recorded; only rain_class set by hand marks an
 *   lsa or facebook campaign (a route line is a Google Ads label). Nothing is written to any ad platform.
 */
const db = require('../../models/db');
const logger = require('../logger');
const weatherForecast = require('../weather-forecast');
const { getNwsHourlyRain, getNwsHourlyRainPatient } = weatherForecast;
const { fetchMrmsDailyRain } = require('../mrms-qpe');
const { ZONE_COORDS } = require('../scheduling/forecast-zones');
const workHours = require('../scheduling/work-hour-rain');
const { DAY_OPEN, DAY_CLOSE } = require('../auto-dispatch/candidate-slots');
const { movePctForDate } = require('../auto-dispatch/rain-pass');
const { etDateString, etParts, parseETDateTime } = require('../../utils/datetime-et');
// One sold-day rule for the budget run and this record; one route-line classifier with ads/route-fill.js.
const { soldDay } = require('./budget-manager');
const { routeLineOf } = require('./route-fill');

const LAST_KEY = 'ads.rain_mode.last';
const HISTORY_KEY = 'ads.rain_mode.history';
const DAYS_KEY = 'ads.rain_mode.days';
const HISTORY_MAX = 200; // 12 runs a day: about 16 days
const DAYS_MAX = 400;
// Plan v2 (owner page, 11-23): 4 or more work hours at seasonal rain threshold (60% Nov–May dry season, 70% Jun–Oct wet season).
const RAIN_PCT = 70;
const RAIN_HOURS = 4;
const MIN_AREAS = 3;
const RULE_VERSION = '2026-12-04-dry60';
// Measured radar rain that counts an area as wet that day.
// Used by the daily grader kept as score_daily.
const WET_INCHES = 0.25;
const RAIN_PLATFORMS = ['google_ads', 'google_lsa', 'facebook'];
// Past days scored in one run, oldest first; the rest wait for the next run.
const SCORE_MAX = 3;
// A day still not settled by measured rain this many days later is scored from the areas read.
const SCORE_GIVE_UP_DAYS = 7;
const HOUR = 60;

function parseJson(v, fallback) {
  if (v && typeof v === 'object') return v;
  if (typeof v !== 'string') return fallback;
  try { return JSON.parse(v) ?? fallback; } catch { return fallback; }
}


/** The campaign's rain class: 'indoor' | 'outdoor' | null (left alone). */
function rainClassOf(campaign) {
  const meta = parseJson(campaign?.metadata, {});
  if (meta && ['indoor', 'outdoor'].includes(meta.rain_class)) return meta.rain_class;
  if ((!campaign?.platform || campaign.platform === 'google_ads') && routeLineOf(campaign)) return 'outdoor';
  return null;
}

/** Work hours of `day` at seasonal threshold (movePctForDate: 60% Nov–May, 70% Jun–Oct, or thunder at >= 50%), and the hours with no reading. */
const THUNDER_WET_PCT = 50;

function resolveWorkHourState({ hours, day, idx, hourNum, threshold, priorChances, priorThunder, nowEtDay, nowEtHour, parseThunder }) {
  const key = `${day}T${String(hourNum).padStart(2, '0')}`;
  const hour = hours.find((h) => String(h?.startTime || '').slice(0, 13) === key);
  let chance = hour && Number.isFinite(hour.rainChance) ? hour.rainChance : null;
  const elapsed = Boolean(nowEtDay && (day < nowEtDay || (day === nowEtDay && hourNum < nowEtHour)));
  let isThunder = chance != null && Boolean(hour && (hour.hasThunder === true || parseThunder(hour.shortForecast)));
  if (chance == null && elapsed && Array.isArray(priorChances) && Number.isFinite(priorChances[idx])) {
    chance = priorChances[idx];
    isThunder = Boolean(Array.isArray(priorThunder) && priorThunder[idx] === true);
  }
  const isWet = chance != null && (chance >= threshold || (isThunder && chance >= THUNDER_WET_PCT));
  return { chance, isThunder: chance != null ? isThunder : null, isWet };
}

function countWetHoursDetailed(hours, day, { thresholdPct = movePctForDate(day), priorChances = null, priorThunder = null, now = null } = {}) {
  const parseThunder = typeof weatherForecast.parseHasThunder === 'function' ? weatherForecast.parseHasThunder : () => false;
  const threshold = Number.isFinite(thresholdPct) ? thresholdPct : RAIN_PCT;
  const nowEtDay = now ? etDateString(now) : null;
  const nowEtHour = now ? etParts(now).hour : null;
  let wet = 0;
  let missing = 0;
  const effectiveChances = [];
  const effectiveThunder = [];
  for (let m = DAY_OPEN, idx = 0; m < DAY_CLOSE; m += HOUR, idx += 1) {
    const { chance, isThunder, isWet } = resolveWorkHourState({
      hours, day, idx, hourNum: Math.floor(m / HOUR), threshold, priorChances, priorThunder, nowEtDay, nowEtHour, parseThunder,
    });
    effectiveChances.push(chance);
    effectiveThunder.push(isThunder);
    if (chance == null) missing += 1;
    else if (isWet) wet += 1;
  }
  return { wet, missing, chances: effectiveChances, thunder: effectiveThunder };
}

function countWetHours(hours, day, opts = {}) {
  const { wet, missing } = countWetHoursDetailed(hours, day, opts);
  return { wet, missing };
}

function appendUniqueEvents(target, events) {
  for (const evt of events) {
    if (!target.includes(evt.event)) target.push(evt.event);
  }
}

async function evaluateZoneForecast({ zone, day, coords, read, alertReader, overlaps, thresholdPct, priorChances, priorThunder, now }) {
  const [hours, zoneAlerts] = await Promise.all([
    getNwsHourlyRainPatient(coords.lat, coords.lng, { read }),
    alertReader ? Promise.resolve().then(() => alertReader(coords.lat, coords.lng)).catch(() => null) : Promise.resolve(null),
  ]);
  const active = (Array.isArray(zoneAlerts) ? zoneAlerts : []).filter(overlaps);
  const severe = active.filter((a) => a.moveTrigger === true);
  const adv = active.filter((a) => a.category === 'heat_advisory' || a.category === 'wind_advisory');
  const counted = Array.isArray(hours)
    ? countWetHoursDetailed(hours, day, { thresholdPct, priorChances, priorThunder, now })
    : null;
  const total = (DAY_CLOSE - DAY_OPEN) / HOUR;
  if ((!counted || counted.missing >= total) && severe.length === 0) {
    return { unread: true, severe, adv, area: null, chances: null, thunder: null };
  }
  const resolvedChances = counted ? counted.chances : (Array.isArray(hours) ? workHours.workHourChances(hours, day) : null);
  let rain = null;
  if (severe.length > 0 || (counted && counted.wet >= RAIN_HOURS)) rain = true;
  else if (counted && counted.wet + counted.missing < RAIN_HOURS) rain = false;
  return {
    unread: false,
    severe,
    adv,
    chances: resolvedChances,
    thunder: counted ? counted.thunder : null,
    area: {
      zone,
      wet: counted ? counted.wet : 0,
      missing: counted ? counted.missing : total,
      rain,
      ...(severe.length ? { storm_alerts: severe.map((a) => a.event) } : {}),
    },
  };
}

/**
 * The forecast call for `day`: { day, call: 'rain' | 'dry' | 'unknown', areas: [{ zone, wet, missing, rain }],
 * unread: [zone] }. An area NWS does not answer, or answers with no hour of the day, is unread. An area whose missing
 * hours could still make it wet (wet < RAIN_HOURS <= wet + missing: NWS drops hours already over, so on the sold day's
 * morning a wet early span can be gone) is open (`rain: null`) and is not counted either way. Active NWS Tropical Storm /
 * Hurricane / Severe Thunderstorm warnings overlapping work hours settle the area as wet (`rain: true`). Heat and wind
 * advisories are kept as informational advisories only (never trigger a rain day). The call needs MIN_AREAS settled areas.
 */
async function forecastDay(day, { read = getNwsHourlyRain, readAlerts, priorChancesByZone = null, priorThunderByZone = null, now = null } = {}) {
  const zones = Object.keys(ZONE_COORDS);
  const areas = [];
  const unread = [];
  const chances = {};
  const thunder = {};
  const stormAlerts = [];
  const advisories = [];
  const thresholdPct = movePctForDate(day);
  const alertReader = readAlerts || (typeof weatherForecast.getNwsActiveAlerts === 'function'
    ? (lat, lng) => weatherForecast.getNwsActiveAlerts(lat, lng, { fetchTimeoutMs: weatherForecast.NWS_PATIENT_WAIT_MS || 10000 })
    : null);
  const startDt = parseETDateTime(`${day}T${String(Math.floor(DAY_OPEN / HOUR)).padStart(2, '0')}:00`);
  const endDt = parseETDateTime(`${day}T${String(Math.floor(DAY_CLOSE / HOUR)).padStart(2, '0')}:00`);
  const overlaps = typeof weatherForecast.alertOverlapsWindow === 'function' && startDt && endDt
    ? (a) => weatherForecast.alertOverlapsWindow(a, startDt.getTime(), endDt.getTime())
    : () => true;
  // No one waits on this cron: the patient NWS read (long wait, one retry). The first prod ticks (2026-11-24) lost 4 of
  // 6 areas to the 2.5 s default at the busy top of the hour.
  const results = await Promise.all(zones.map((zone) => evaluateZoneForecast({
    zone, day, coords: ZONE_COORDS[zone], read, alertReader, overlaps, thresholdPct,
    priorChances: priorChancesByZone?.[zone] || null, priorThunder: priorThunderByZone?.[zone] || null, now,
  })));
  results.forEach((res, idx) => {
    const zone = zones[idx];
    appendUniqueEvents(stormAlerts, res.severe);
    appendUniqueEvents(advisories, res.adv);
    if (res.unread) { unread.push(zone); return; }
    if (res.chances) chances[zone] = res.chances;
    if (res.thunder) thunder[zone] = res.thunder;
    areas.push(res.area);
  });
  areas.sort((a, b) => zones.indexOf(a.zone) - zones.indexOf(b.zone));
  unread.sort((a, b) => zones.indexOf(a) - zones.indexOf(b));
  const settled = areas.filter((a) => a.rain !== null);
  let call = 'unknown';
  if (settled.length >= MIN_AREAS) call = settled.filter((a) => a.rain).length * 2 >= settled.length ? 'rain' : 'dry';
  return {
    day,
    call,
    threshold_pct: thresholdPct,
    rule_version: RULE_VERSION,
    areas,
    unread,
    chances,
    thunder,
    ...(stormAlerts.length ? { storm_alerts: stormAlerts } : {}),
    ...(advisories.length ? { advisories } : {}),
  };
}

/** What the rule would set for a campaign of `rainClass` under `call`: 'base' | 'stop' | null (no change). */
function decideCampaign(rainClass, call) {
  if (!rainClass || call === 'unknown') return null;
  if (rainClass === 'outdoor') return call === 'rain' ? 'stop' : 'base';
  return call === 'rain' ? 'base' : 'stop';
}

/**
 * The day's measured radar rain by area: readings kept from earlier tries (`row.measured_so_far`) stand, and only the
 * areas still without a reading are read again.
 */
async function measureDailyDay(row, { fetchRain = fetchMrmsDailyRain } = {}) {
  const kept = parseJson(row.measured_so_far, {}) || {};
  const entries = await Promise.all(Object.keys(ZONE_COORDS).map(async (zone) => {
    if (Number.isFinite(kept[zone])) return [zone, kept[zone]];
    const out = await Promise.resolve()
      .then(() => fetchRain({ latitude: ZONE_COORDS[zone].lat, longitude: ZONE_COORDS[zone].lng, start: row.day, end: row.day }))
      .catch(() => null);
    const inches = out?.days?.[0]?.inches;
    return [zone, Number.isFinite(inches) ? inches : null];
  }));
  return Object.fromEntries(entries);
}

/**
 * The DAILY radar score from `measured` (kept as score_daily), or null while radar gaps could still change it. Wet day =
 * half or more of all areas measured wet. A gap counts both ways: the score waits until the areas still missing could not flip it, or, after
 * SCORE_GIVE_UP_DAYS, is taken from the areas read (marked partial; none read = a final score with no grade).
 */
function scoreDailyFrom(row, measured, now) {
  const all = Object.entries(measured);
  const read = all.filter(([, inches]) => inches != null);
  const wetAreas = read.filter(([, inches]) => inches >= WET_INCHES).map(([zone]) => zone);
  const missing = all.length - read.length;
  let wetDay = null;
  if (wetAreas.length * 2 >= all.length) wetDay = true;
  else if ((wetAreas.length + missing) * 2 < all.length) wetDay = false;
  const partial = wetDay === null;
  if (partial) {
    if (ageDaysOf(row, now) < SCORE_GIVE_UP_DAYS) return null;
    // Past the give-up days with no reading at all: a final, ungraded score, so the day stops taking a retry slot.
    wetDay = read.length ? wetAreas.length * 2 >= read.length : null;
  }
  return {
    partial,
    scored_at: new Date().toISOString(),
    measured,
    wet_areas: wetAreas,
    wet_day: wetDay,
    hit: row.call === 'unknown' || wetDay === null ? null : (row.call === 'rain') === wetDay,
    cutoff_hit: ['rain', 'dry'].includes(row.cutoff_call) && wetDay !== null ? (row.cutoff_call === 'rain') === wetDay : null,
  };
}

const ageDaysOf = (row, now) => (Date.parse(`${etDateString(now)}T00:00:00Z`) - Date.parse(`${row.day}T00:00:00Z`)) / 86400000;

/**
 * The score from the measured rain in the work hours (work-hour-rain.js), or null while it could still change: an hour the
 * gauges did not report, or a read that failed (never a give-up). After SCORE_GIVE_UP_DAYS, on a successful read, the areas
 * settled decide (wetDayFrom final), marked partial; none settled = a final score with no grade, so the day stops taking a
 * retry slot.
 */
async function scoreDay(row, { fetchObs = workHours.fetchHourlyObs, now = new Date() } = {}) {
  const obs = await Promise.resolve().then(() => fetchObs(row.day)).catch(() => null);
  // A read that failed (IEM refused, timed out) is "not read this run": never a score, never a give-up.
  if (!obs) return null;
  const measured = workHours.measureAreas(obs, Object.keys(ZONE_COORDS), RAIN_HOURS);
  const aged = ageDaysOf(row, now) >= SCORE_GIVE_UP_DAYS;
  const { wet_areas: wetAreas, wet_day: wetDay, partial } = workHours.wetDayFrom(measured, { final: aged });
  if (partial && !aged) return null;
  return {
    basis: 'work_hours',
    partial,
    scored_at: new Date().toISOString(),
    measured,
    wet_areas: wetAreas,
    wet_day: wetDay,
    hit: row.call === 'unknown' || wetDay === null ? null : (row.call === 'rain') === wetDay,
    cutoff_hit: ['rain', 'dry'].includes(row.cutoff_call) && wetDay !== null ? (row.cutoff_call === 'rain') === wetDay : null,
  };
}

async function loadDays(conn) {
  const row = await conn('system_settings').where({ key: DAYS_KEY }).first();
  const days = parseJson(row?.value, {});
  return days && typeof days === 'object' && !Array.isArray(days) ? days : {};
}

async function saveRun(conn, run, days, now) {
  await conn.transaction(async (trx) => {
    const prior = await trx('system_settings').where({ key: HISTORY_KEY }).first();
    const history = parseJson(prior?.value, []);
    // One entry per cron tick (ET date and hour): a retry or a second deploy instance replaces it, never adds one.
    const entry = { at: run.at, tick: run.tick, day: run.day, call: run.call, campaigns: run.campaigns.map((c) => [c.campaign_id, c.would]) };
    const others = (Array.isArray(history) ? history : []).filter((e) => !e || e.tick !== run.tick);
    const kept = [...others, entry].slice(-HISTORY_MAX);
    const keptDays = Object.fromEntries(Object.entries(days).sort(([a], [b]) => a.localeCompare(b)).slice(-DAYS_MAX));
    const upsert = (key, value, description) => trx('system_settings')
      .insert({ key, value, category: 'ads', description })
      .onConflict('key')
      .merge({ value, updated_at: now });
    await upsert(LAST_KEY, JSON.stringify(run), 'Latest rain-day ads record run');
    await upsert(HISTORY_KEY, JSON.stringify(kept), `Recent rain-day ads record runs (last ${HISTORY_MAX})`);
    await upsert(DAYS_KEY, JSON.stringify(keptDays), 'Rain-day ads call and measured score, one row per sold day');
  });
}

/** Per area and work hour, the new chance where there is one, else the earlier one (the feed drops hours already over). */
function mergeChances(prior, next) {
  const out = { ...(prior || {}) };
  for (const [zone, hours] of Object.entries(next || {})) {
    out[zone] = hours.map((v, i) => (v ?? out[zone]?.[i] ?? null));
  }
  return out;
}

/**
 * The day's row after a run, or null when there is still nothing to keep. The latest call moves only when the
 * forecast settles. The cutoff is taken once, at the first run from 2 PM the day before (`cutoffRun`; a Sunday run
 * sells Monday all day, only its 2 PM and later runs count) that has a settled call in force, kept or new. A run with no
 * settled call freezes nothing: a later run before the day starts may still take it (2026-11-26: the first post-2 PM run
 * that failed to settle used to freeze 'unknown'). cutoff_at marks it taken, so a later call never replaces it.
 * `chances`: the forecast numbers. latest_chances merges every run (an hour the feed dropped keeps its reading); call_chances
 * holds the unmerged readings of the run that supplied the call, and cutoff_chances copies those with the cutoff, so the
 * numbers match the call that was graded.
 */
function nextDayRow(prior, { day, forecast, call, cutoffRun, at }) {
  const next = { ...(prior || {}), day };
  if (forecast.threshold_pct != null) next.threshold_pct = forecast.threshold_pct;
  if (forecast.rule_version) next.rule_version = forecast.rule_version;
  if (forecast.call !== 'unknown') {
    Object.assign(next, { call: forecast.call, at, areas: forecast.areas.filter((a) => a.rain).map((a) => a.zone) });
  }
  // The readings behind the call in force, unmerged: the run that settled it (this one, or an earlier one carried forward).
  if (forecast.call !== 'unknown' && forecast.chances) next.call_chances = forecast.chances;
  if (forecast.chances && Object.keys(forecast.chances).length) next.latest_chances = mergeChances(next.latest_chances, forecast.chances);
  if (forecast.thunder && Object.keys(forecast.thunder).length) next.latest_thunder = mergeChances(next.latest_thunder, forecast.thunder);
  // A settled cutoff is never replaced; one written as 'unknown' by the earlier code may be, by a settled call before the day.
  if ((!next.cutoff_at || next.cutoff_call === 'unknown') && cutoffRun && call !== 'unknown') {
    Object.assign(next, { cutoff_call: call, cutoff_at: at, cutoff_chances: next.call_chances || null });
  }
  return next.call || next.cutoff_at || next.latest_chances ? next : null;
}

/**
 * Scores up to SCORE_MAX past days (in place) that have a call and no work-hour score, least recently tried first, so a
 * day waiting on gauge gaps never blocks the days after it. A day scored by the first, daily-radar grader is graded
 * again here and keeps that score as score_daily. Returns the days scored.
 */
async function scorePastDays(days, now, opts) {
  const today = etDateString(now);
  const tried = (d) => days[d].score_tried_at || '';
  const due = Object.keys(days)
    .filter((d) => d < today && days[d].score?.basis !== 'work_hours' && days[d].call)
    .sort((a, b) => tried(a).localeCompare(tried(b)) || a.localeCompare(b))
    .slice(0, SCORE_MAX);
  const scored = [];
  for (const day of due) {
    const score = await scoreDay(days[day], { ...opts, now });
    if (score) {
      const { measured_so_far: _kept, score: old, ...row } = days[day];
      const daily = old?.basis ? null : old;
      // A day first graded here also gets the daily radar score, best effort, for comparison.
      const scoreDaily = daily || row.score_daily || await measureDailyDay(days[day], opts).then((m) => scoreDailyFrom(days[day], m, now)).catch(() => null);
      days[day] = { ...row, score, score_daily: scoreDaily || null };
      scored.push(day);
    } else {
      days[day] = { ...days[day], score_tried_at: now.toISOString() };
    }
  }
  return scored;
}

/**
 * One run. Returns { day, call, campaigns, scored, problems }. Problems: an unknown call, a failed save.
 */
async function recordRun({ now = new Date(), conn = db, read, readAlerts, fetchRain, fetchObs } = {}) {
  const problems = [];
  const day = soldDay(now);
  const days = await loadDays(conn);
  const savedDay = days[day] || {};
  const forecast = await forecastDay(day, { read, readAlerts, priorChancesByZone: savedDay.latest_chances || null, priorThunderByZone: savedDay.latest_thunder || null, now });
  // An unknown forecast never replaces the day's last settled call (made at 2 PM the day before, or later).
  const call = forecast.call === 'unknown' ? (savedDay.call || 'unknown') : forecast.call;
  // Record only: LSA and Facebook campaigns are classified too (rain_class set by hand), and nothing is written to a platform.
  const rows = await conn('ad_campaigns').where((q) => q.whereIn('platform', RAIN_PLATFORMS));
  const campaigns = rows
    .filter((c) => ['active', 'paused'].includes(c.status))
    .map((c) => {
      const rainClass = rainClassOf(c);
      return {
        campaign_id: c.id,
        campaign_name: c.campaign_name,
        platform: c.platform || 'google_ads',
        status: c.status,
        rain_class: rainClass,
        would: decideCampaign(rainClass, call),
      };
    });
  // No call in force (none settled now, none kept from earlier) is a failed tick: every campaign would get nothing.
  // A sold-day morning whose early hours left the feed keeps its earlier settled call and is not a fault.
  // NWS down (too few areas answered) fails the tick too, even while an earlier call is kept for the campaigns.
  if (call === 'unknown' || forecast.areas.length < MIN_AREAS) {
    problems.push(`forecast unsettled for ${day}: ${forecast.areas.filter((a) => a.rain !== null).length} settled, `
      + `${forecast.areas.length} of ${Object.keys(ZONE_COORDS).length} areas read`);
  }
  if (!campaigns.some((c) => c.rain_class === 'indoor')) logger.info('[ads-rain-mode] no indoor campaign is marked yet');

  // mode: this module only records ("shadow"), so later live runs can be told apart.
  const tick = `${etDateString(now)}T${String(etParts(now).hour).padStart(2, '0')}`;
  const run = { at: now.toISOString(), tick, mode: 'shadow', ...forecast, call, forecast_call: forecast.call, campaigns };
  let scored = [];
  try {
    // The day's latest settled call stands. A call already scored is never rewritten.
    if (!days[day]?.score) {
      const next = nextDayRow(days[day], { day, forecast, call, cutoffRun: day > etDateString(now) && etParts(now).hour >= 14, at: run.at });
      if (next) days[day] = next;
    }
    scored = await scorePastDays(days, now, { fetchRain, fetchObs });
    await saveRun(conn, run, days, now);
  } catch (err) {
    problems.push(`the run was not saved: ${err.message}`);
  }
  logger.info(`[ads-rain-mode] ${day}: ${call}${forecast.call === call ? '' : ' (kept)'} (${forecast.areas.filter((a) => a.rain).length}/${forecast.areas.length} areas wet`
    + `${forecast.unread.length ? `, unread ${forecast.unread.join(', ')}` : ''}); scored ${scored.length}`);
  return { day, call, forecast_call: forecast.call, campaigns, scored, problems };
}

/** The cron's step: throws when the run had a problem, so job_health shows the failed tick with its cause. */
async function recordRainMode(opts) {
  const run = await recordRun(opts);
  for (const problem of run.problems) logger.error(`[ads-rain-mode] ${run.day}: ${problem}`);
  if (run.problems.length) throw new Error(`rain mode record: ${run.problems[0]}`);
  return run;
}

module.exports = {
  LAST_KEY,
  HISTORY_KEY,
  DAYS_KEY,
  RAIN_PCT,
  RAIN_HOURS,
  WET_INCHES,
  RAIN_PLATFORMS,
  SCORE_MAX,
  SCORE_GIVE_UP_DAYS,
  rainClassOf,
  countWetHours,
  forecastDay,
  decideCampaign,
  scoreDay,
  nextDayRow,
  mergeChances,
  recordRun,
  recordRainMode,
};
