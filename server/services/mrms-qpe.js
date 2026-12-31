/**
 * MRMS gauge-corrected QPE at a property coordinate — the observed-rainfall
 * source for the rain engine (owner ruling 2026-07-30: measured radar rain
 * beats modeled estimates for per-lawn totals; MRMS primary, Open-Meteo
 * fallback).
 *
 * A closed day is read from NOAA's own files first (mrms-noaa.js, owner
 * 2026-12-31). The days NOAA cannot answer (today, the hour after midnight
 * before a file is posted, a failed download) are asked of the relay below.
 *
 * The relay is the Iowa Environmental Mesonet's IEMRE JSON: its
 * `mrms_precip_in` field is the daily rollup of the same NOAA Multi-Radar
 * Multi-Sensor gauge-corrected QPE (~1 km grid).
 *
 * Semantics callers must respect:
 * - Values are OBSERVATIONS. The current (unclosed) day is a partial
 *   "so far" accumulation, never a full-day figure.
 * - A null/absent day is a GAP, not a zero — IEM backfills late, and a gap
 *   must fall through to the next source in the ladder.
 * - Academic service, no SLA: short timeout, fail-soft to null.
 * - IEM caches each multiday response for an hour under a key of window +
 *   the ~8-mile IEMRE cell, but reads `mrms_precip_in` at the request's own
 *   ~1 km MRMS cell. Inside that hour a nearby property gets the FIRST
 *   requester's rain (2026-09-28: 22 of 31 Monday watering emails). The
 *   response names the cell it was read at (`mrms_iemre_grid_i/j`), so a
 *   response for another cell is re-requested under a window (= cache key)
 *   derived from this property's cell, and is never returned as this
 *   property's rain.
 * - The cache cell is the NEAREST 0.125 degree IEMRE point. Re-request windows
 *   spread by cell can still meet: on 2026-11-02 two neighbors held all three
 *   of one home's windows, in the same sweep order every Monday, so that home
 *   got no rain and no watering email. This process keeps a ledger of the
 *   windows it asked in each cache cell during the hour, and a property never
 *   asks a window another property already holds there.
 */

const logger = require('./logger');
const { fetchFailureReason, retryDroppedConnection } = require('../utils/fetch-failure');
const { patientFetch } = require('../utils/patient-fetch');
const { noaaRainInches } = require('./mrms-noaa');

const IEMRE_BASE = 'https://mesonet.agron.iastate.edu/iemre/multiday';
const FETCH_TIMEOUT_MS = 6000;
// With `askLater`, a dropped connection is asked once more after this wait, for
// the same window: IEM stays silent for several seconds at a time, and a second
// try 2 seconds after the first rescued 0 of 11 (2026-12-30). Only a caller
// nobody is waiting on asks later. A refusal or a timeout is never asked again.
const ASK_LATER_MS = [6000];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function round2(n) {
  return Number.isFinite(Number(n)) ? Math.round(Number(n) * 100) / 100 : null;
}

// MRMS grid on the IEM relay: 0.01 degree cells from 126W / 23N. Computed on
// the same four-decimal coordinates the URL carries, in integer ten-thousandths
// so a float quotient cannot land in the wrong cell.
const MRMS_WEST_E4 = 1260000;
const MRMS_SOUTH_E4 = 230000;
const CELL_E4 = 100;
// Earlier-start offsets for the re-request: two attempts, each spread over 29
// windows by the property's own cell, so neighbors do not meet again.
const RETRY_SPREAD_DAYS = 29;
// Requests per year segment: the window first, then up to two re-requests.
const MAX_REQUESTS = 3;
// IEM's cache cell: the nearest point of the 0.125 degree IEMRE grid from
// 126W / 23N, in the same ten-thousandths as the MRMS cell.
const IEMRE_CELL_E4 = 1250;
// IEM holds a response for an hour from the first request; a few minutes more
// covers clock drift between this process and the relay.
const CACHE_HOLD_MS = 65 * 60 * 1000;
const LEDGER_PRUNE_SIZE = 2000;
// The holder of a window that answered with a cell no property here asked
// for (another process, or a request from before a restart).
const FOREIGN = 'foreign';
// `${cacheCell}|${start}/${end}` -> { holder, at }: who first asked that window
// in that cache cell during the last hour.
const windowLedger = new Map();

function axisCells(coordE4, originE4) {
  const offset = coordE4 + originE4;
  const cell = Math.floor(offset / CELL_E4);
  // A coordinate exactly on a cell edge can fall either side in IEM's float
  // arithmetic; both cells are this property's.
  return offset % CELL_E4 === 0 ? [cell - 1, cell] : [cell];
}

function expectedMrmsCell(lat, lon) {
  const latE4 = Math.round(Number(lat.toFixed(4)) * 10000);
  const lonE4 = Math.round(Number(lon.toFixed(4)) * 10000);
  const iCells = axisCells(lonE4, MRMS_WEST_E4);
  const jCells = axisCells(latE4, -MRMS_SOUTH_E4);
  return { i: iCells[iCells.length - 1], j: jCells[jCells.length - 1], iCells, jCells };
}

// A coordinate exactly halfway between two IEMRE points belongs to both.
function nearestAxisPoints(offsetE4) {
  const below = Math.floor(offsetE4 / IEMRE_CELL_E4);
  const twice = 2 * (offsetE4 - below * IEMRE_CELL_E4);
  if (twice === IEMRE_CELL_E4) return [below, below + 1];
  return [twice < IEMRE_CELL_E4 ? below : below + 1];
}

// Every cache cell the relay may file this coordinate under.
function iemreCacheCells(lat, lon) {
  const latE4 = Math.round(Number(lat.toFixed(4)) * 10000);
  const lonE4 = Math.round(Number(lon.toFixed(4)) * 10000);
  const jPoints = nearestAxisPoints(latE4 - MRMS_SOUTH_E4);
  return nearestAxisPoints(lonE4 + MRMS_WEST_E4).flatMap((i) => jPoints.map((j) => `${i}:${j}`));
}

function heldByOther(cacheCells, key, holder, now) {
  return cacheCells.some((cacheCell) => {
    const entry = windowLedger.get(`${cacheCell}|${key}`);
    return entry != null && now - entry.at < CACHE_HOLD_MS && entry.holder !== holder;
  });
}

// The first request in a cache cell sets what IEM serves there for the hour,
// so a holder's own repeat keeps the original time.
function holdWindow(cacheCells, key, holder, now) {
  if (windowLedger.size > LEDGER_PRUNE_SIZE) {
    for (const [ledgerKey, entry] of windowLedger) if (now - entry.at >= CACHE_HOLD_MS) windowLedger.delete(ledgerKey);
  }
  for (const cacheCell of cacheCells) {
    const ledgerKey = `${cacheCell}|${key}`;
    const entry = windowLedger.get(ledgerKey);
    if (holder === FOREIGN || entry == null || now - entry.at >= CACHE_HOLD_MS) windowLedger.set(ledgerKey, { holder, at: now });
  }
}

// true = the response was read at this property's cell; false = it is another
// property's cached response; null = the relay did not name a cell (nothing to
// judge by, so the response is taken as before).
function responseCellMatches(payload, cell) {
  const i = payload?.mrms_iemre_grid_i;
  const j = payload?.mrms_iemre_grid_j;
  if (!Number.isInteger(i) || !Number.isInteger(j)) return null;
  return cell.iCells.includes(i) && cell.jCells.includes(j);
}

function shiftYmd(ymd, days) {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
}

// The relay leaves MRMS null for a window that spans two calendar years, so
// every request stays inside one year: a window is asked for one year at a
// time, and a re-request moves its start earlier only as far as January 1.
function yearSegments(start, end) {
  const segments = [];
  for (let year = Number(start.slice(0, 4)); year <= Number(end.slice(0, 4)); year += 1) {
    segments.push({
      start: year === Number(start.slice(0, 4)) ? start : `${year}-01-01`,
      end: year === Number(end.slice(0, 4)) ? end : `${year}-12-31`,
    });
  }
  return segments;
}

function daysBetween(fromYmd, toYmd) {
  return Math.round((Date.parse(`${toYmd}T00:00:00Z`) - Date.parse(`${fromYmd}T00:00:00Z`)) / 86400000);
}

// Other windows (= cache keys) that still cover [start, end] inside its year:
// an earlier start, or for a window that starts on January 1 a later end (the
// relay answers a window that runs past today with the days it has). The
// first two are the cell's spread re-requests; the rest walk on from the
// first, one day at a time, until the year has no other day left.
function* retryWindows({ start, end }, cell) {
  const year = start.slice(0, 4);
  const back = daysBetween(`${year}-01-01`, start);
  const forward = daysBetween(end, `${year}-12-31`);
  const room = back > 0 ? back : forward;
  if (!(room > 0)) return;
  const first = (cell.i * 131 + cell.j) % RETRY_SPREAD_DAYS;
  const second = RETRY_SPREAD_DAYS + (cell.i * 17 + cell.j * 7) % RETRY_SPREAD_DAYS;
  const offsets = [first, second];
  for (let step = 1; step < room; step += 1) offsets.push(first + step);
  for (const offset of offsets) {
    const shift = 1 + (offset % room);
    yield back > 0 ? { start: shiftYmd(start, -shift), end } : { start, end: shiftYmd(end, shift) };
  }
}

// One request under its own timeout: a slow request ends only itself, never
// another year's request in flight. `signal` is the caller's cancellation.
// Returns the reply, or null when the relay refused.
async function requestWindow(url, signal) {
  const controller = new AbortController();
  const onCallerAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await patientFetch(url, { signal: controller.signal });
    return response.ok ? await response.json() : null;
  } finally {
    clearTimeout(timeout);
    if (signal) signal.removeEventListener('abort', onCallerAbort);
  }
}

// `signal` is the caller's cancellation and ends every attempt. Returns the
// rows read at this property's cell, or null (unreachable, or another cell
// every time).
async function fetchOwnCellRows({ lat, lon, segment, cell, signal, askLater }) {
  const cacheCells = iemreCacheCells(lat, lon);
  const holder = `${cell.i}:${cell.j}`;
  const seen = new Set();
  let requests = 0;
  for (const window of [segment, ...retryWindows(segment, cell)]) {
    if (requests >= MAX_REQUESTS) break;
    const key = `${window.start}/${window.end}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // Another property's rain is what IEM serves under this window here.
    if (heldByOther(cacheCells, key, holder, Date.now())) continue;
    holdWindow(cacheCells, key, holder, Date.now());
    requests += 1;
    const url = `${IEMRE_BASE}/${key}/${lat.toFixed(4)}/${lon.toFixed(4)}/json`;
    const payload = await retryDroppedConnection(() => requestWindow(url, signal), {
      delays: askLater ? ASK_LATER_MS : [],
      sleep,
      signal,
      onRetry: (err) => logger.info(`[mrms-qpe] connection dropped, asking again: ${fetchFailureReason(err)}`),
    });
    if (!payload) return null;
    if (responseCellMatches(payload, cell) !== false) return Array.isArray(payload.data) ? payload.data : null;
    holdWindow(cacheCells, key, FOREIGN, Date.now());
  }
  logger.warn(requests
    ? `[mrms-qpe] relay answered with another cell on all ${requests} request(s); no MRMS value`
    : '[mrms-qpe] other properties hold every window in this cache cell this hour; no MRMS value');
  return null;
}

// The relay's daily inches by date for [start, end]; empty when it is
// unreachable, unusable, or kept answering with another property's cell.
async function relayRainByDate({ lat, lon, start, end, signal, askLater }) {
  const cell = expectedMrmsCell(lat, lon);
  // A year whose request fails leaves its days as gaps; the other year's
  // observations still stand.
  const perYear = await Promise.all(yearSegments(start, end).map((segment) => fetchOwnCellRows({ lat, lon, segment, cell, signal, askLater })
    .catch((err) => { logger.warn(`[mrms-qpe] fetch failed: ${fetchFailureReason(err)}`); return null; })));
  const byDate = new Map();
  for (const row of perYear.flatMap((part) => part || [])) {
    if (!row || typeof row.date !== 'string') continue;
    // null/'' is a GAP, not a zero — Number(null) === 0 would stamp a
    // missing observation as a measured dry day and silently undercount
    // the week (codex P2 #3096).
    const raw = row.mrms_precip_in;
    const n = raw == null || raw === '' ? NaN : Number(raw);
    byDate.set(row.date, Number.isFinite(n) && n >= 0 ? round2(n) : null);
  }
  return byDate;
}

/**
 * Daily MRMS precipitation (inches) for [start, end] (YYYY-MM-DD, inclusive)
 * at a lat/lng. Returns { days: [{ date, inches|null }], complete } or null
 * when neither source has a row for the window. `complete` is true only when
 * every requested day carries a finite value. `askLater`: see ASK_LATER_MS.
 */
async function fetchMrmsDailyRain({ latitude, longitude, start, end, signal, askLater } = {}) {
  const lat = Number(latitude);
  const lon = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !start || !end) return null;
  try {
    // The exact requested window, so a short payload reads as gaps (and the
    // extra leading days of a re-request are dropped).
    const length = daysBetween(start, end) + 1;
    if (!(length > 0)) return null;
    const days = await Promise.all(Array.from({ length }, async (_, i) => {
      const date = shiftYmd(start, i);
      return { date, inches: round2(await noaaRainInches({ latitude: lat, longitude: lon, day: date }) ?? NaN) };
    }));
    if (signal?.aborted) return null;
    const gaps = days.filter((d) => d.inches == null);
    if (gaps.length) {
      const relay = await relayRainByDate({ lat, lon, start: gaps[0].date, end: gaps[gaps.length - 1].date, signal, askLater });
      if (!relay.size && gaps.length === days.length) return null;
      for (const gap of gaps) gap.inches = relay.get(gap.date) ?? null;
    }
    return { days, complete: days.every((d) => d.inches != null) };
  } catch (err) {
    logger.warn(`[mrms-qpe] fetch failed: ${fetchFailureReason(err)}`);
    return null;
  }
}

module.exports = {
  fetchMrmsDailyRain,
  _test: { round2, expectedMrmsCell, iemreCacheCells, retryWindows, yearSegments, clearWindowLedger: () => windowLedger.clear() },
};
