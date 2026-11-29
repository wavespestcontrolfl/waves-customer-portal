/**
 * Booking-time S1 block-aware slot ranking (pure, zero DB, zero API calls).
 *
 * Mirrors the S1 rule validated in day-replan/close-gaps.js:
 * on days that already have stops, within S1_DRIVE_ALLOWANCE_MIN (5 min) of
 * the least added drive on that tech-day, rank open hours by:
 *   1. Most sellable 80-minute job slots left on the day (SLOT_MIN = 80)
 *   2. Least waiting / dead gap between stops (front-loaded)
 *   3. Biggest contiguous open block left on the day
 *   4. Least added drive
 *   5. Existing tie-breakers (e.g. earlier start time)
 *
 * Hours outside the 5-minute drive allowance keep drive-first order so real
 * drive savings (> 5 min) are never sacrificed. Empty days (no existing stops)
 * are untouched.
 *
 * Metadata rides on Symbol keys so JSON payloads sent to clients never change.
 */

const { driveMin } = require('../auto-dispatch/geo');

// Room for one new job: 60-min median job + ~19-min average drive leg.
const SLOT_MIN = 80;
const S1_DRIVE_ALLOWANCE_MIN = 5;

const BLOCK_METRICS = Symbol('blockMetrics');
const BLOCK_RANK_SCORE = Symbol('blockRankScore');
const BLOCK_RANK_POS = Symbol('blockRankPos');
const DAY_STOP_CONTEXT = Symbol('dayStopContext');
const SIM_META = Symbol('simMeta');

function toMin(value) {
  if (Number.isFinite(value)) return value;
  const match = String(value || '').match(/^(\d{1,2}):(\d{2})/);
  return match ? parseInt(match[1], 10) * 60 + parseInt(match[2], 10) : null;
}

function normalizeIntervals(blocks) {
  if (!Array.isArray(blocks) || !blocks.length) return [];
  const out = [];
  for (const b of blocks) {
    if (!b) continue;
    const startMin = Number.isFinite(b.startMin) ? b.startMin : toMin(b.start_time);
    const endMin = Number.isFinite(b.endMin) ? b.endMin : toMin(b.end_time);
    if (Number.isFinite(startMin) && Number.isFinite(endMin) && endMin > startMin) {
      out.push({ startMin, endMin });
    }
  }
  return out.sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin);
}

function minusUnavailable(blocks, unavailable) {
  if (!unavailable.length) return blocks;
  let out = blocks;
  for (const u of unavailable) {
    out = out.flatMap((b) => {
      const end = b.startMin + b.min;
      if (u.endMin <= b.startMin || u.startMin >= end) return [b];
      const pieces = [];
      if (u.startMin > b.startMin) pieces.push({ ...b, min: u.startMin - b.startMin });
      if (u.endMin < end) pieces.push({ ...b, startMin: u.endMin, min: end - u.endMin });
      return pieces;
    });
  }
  return out;
}

function departAfter(freeMin, driveMin, sortedBlocks) {
  let depart = freeMin;
  for (let i = 0; i <= sortedBlocks.length; i += 1) {
    const hit = sortedBlocks.find((b) => depart < b.endMin && depart + driveMin > b.startMin);
    if (!hit) break;
    depart = hit.endMin;
  }
  return depart;
}

function summarizeBlocks(blocks) {
  let slots = 0;
  let waitMin = 0;
  let biggestMin = 0;
  for (const b of blocks) {
    slots += Math.floor(b.min / SLOT_MIN);
    if (b.kind === 'wait') waitMin += b.min;
    if (b.min > biggestMin) biggestMin = b.min;
  }
  return {
    slots,
    waitMin: Math.round(waitMin),
    biggestMin: Math.round(biggestMin),
  };
}

function pushClippedBlock(blocks, kind, rawFrom, rawTo, openMin, closeMin) {
  const from = Math.max(rawFrom, openMin);
  const to = Math.min(rawTo, closeMin);
  if (to > from) blocks.push({ kind, startMin: from, min: to - from });
}

function legDriveMinutes(prevStop, nextStop) {
  if (!prevStop || !hasCoords(prevStop) || !hasCoords(nextStop)) return 0;
  return Math.max(0, driveMin(prevStop, nextStop));
}

/**
 * Compute S1 open-block metrics from a route simulation's `arrivals` array
 * (`[{ arrival: 'HH:MM', departure: 'HH:MM', drive }]`).
 * `departureMin` is the simulation's actual start minute (e.g. noon on a
 * same-day route after completed morning work) so elapsed morning hours are
 * never credited as sellable capacity. `driveBlocks` are the schedule blocks
 * that delay departures; `unavailable` also includes unassigned fixed stops.
 */
function blockMetricsFromArrivals(arrivals, {
  openMin, closeMin, departureMin = openMin, unavailable = [], driveBlocks = null,
}) {
  if (!Array.isArray(arrivals) || !arrivals.length) return null;
  if (!Number.isFinite(openMin) || !Number.isFinite(closeMin) || closeMin <= openMin) return null;
  const startCursor = Number.isFinite(departureMin) ? departureMin : openMin;
  const effectiveOpen = Math.max(openMin, startCursor);
  if (closeMin <= effectiveOpen) return { slots: 0, waitMin: 0, biggestMin: 0 };
  const sortedDriveBlocks = normalizeIntervals(driveBlocks ?? unavailable);
  const sortedUnavailable = normalizeIntervals(unavailable);
  const blocks = [];
  let prevDeparture = startCursor;
  for (let i = 0; i < arrivals.length; i += 1) {
    const a = arrivals[i];
    const arrivalMin = toMin(a?.arrival);
    const departureMinStop = toMin(a?.departure);
    if (arrivalMin == null || departureMinStop == null) return null;
    const drive = Number.isFinite(a?.drive) ? Math.max(0, a.drive) : 0;
    const depart = departAfter(prevDeparture, drive, sortedDriveBlocks);
    const kind = i === 0 ? 'start' : 'wait';
    pushClippedBlock(blocks, kind, prevDeparture, depart, effectiveOpen, closeMin);
    pushClippedBlock(blocks, kind, depart + drive, arrivalMin, effectiveOpen, closeMin);
    prevDeparture = Math.max(prevDeparture, departureMinStop);
  }
  pushClippedBlock(blocks, 'tail', prevDeparture, closeMin, effectiveOpen, closeMin);
  return summarizeBlocks(minusUnavailable(blocks, sortedUnavailable));
}

function hasCoords(stop) {
  return stop != null && Number.isFinite(Number(stop.lat)) && Number.isFinite(Number(stop.lng))
    && stop.lat != null && stop.lng != null;
}

function normalizeStopIntervals(stops) {
  const out = [];
  for (const s of stops) {
    if (!s) continue;
    const startMin = Number.isFinite(s.startMin) ? s.startMin : toMin(s.start_time);
    const endMin = Number.isFinite(s.endMin) ? s.endMin : toMin(s.end_time);
    if (Number.isFinite(startMin) && Number.isFinite(endMin) && endMin > startMin) {
      out.push({ startMin, endMin, lat: s.lat ?? null, lng: s.lng ?? null });
    }
  }
  return out.sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin);
}

/**
 * Compute S1 open-block metrics for legacy gap-mode routes from a day's
 * occupied stops (schedule blocks already merged) plus one candidate window,
 * excluding required driving between consecutive stops that have coordinates.
 */
function blockMetricsFromStops(dayStops, { startMin, endMin, openMin, closeMin, newStop = null }) {
  if (!Number.isFinite(startMin) || !Number.isFinite(endMin) || endMin <= startMin) return null;
  if (!Number.isFinite(openMin) || !Number.isFinite(closeMin) || closeMin <= openMin) return null;
  const intervals = normalizeStopIntervals([
    ...(Array.isArray(dayStops) ? dayStops : []),
    { startMin, endMin, lat: newStop?.lat ?? null, lng: newStop?.lng ?? null },
  ]);
  const blocks = [];
  let cursor = openMin;
  let prevStop = null;
  for (let i = 0; i < intervals.length; i += 1) {
    const iv = intervals[i];
    const drive = legDriveMinutes(prevStop, iv);
    pushClippedBlock(blocks, i === 0 ? 'start' : 'wait', cursor + drive, iv.startMin, openMin, closeMin);
    if (iv.endMin >= cursor) {
      cursor = iv.endMin;
      prevStop = iv;
    }
  }
  pushClippedBlock(blocks, 'tail', cursor, closeMin, openMin, closeMin);
  return summarizeBlocks(blocks);
}

function compareS1Metrics(a, b) {
  return (b.slots - a.slots)
    || (a.waitMin - b.waitMin)
    || (b.biggestMin - a.biggestMin);
}

function compareNum(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function stampGroupS1(group, { scoreOf, detourOf, tieBreak }) {
  let minDetour = Infinity;
  let eligibleCount = 0;
  for (const slot of group) {
    const detour = detourOf(slot);
    if (Number.isFinite(detour) && detour < minDetour) minDetour = detour;
    if ((slot.stops_that_day || 0) > 0 && slot[BLOCK_METRICS] && Number.isFinite(detour)) {
      eligibleCount += 1;
    }
  }
  if (eligibleCount < 2 || !Number.isFinite(minDetour)) {
    for (const slot of group) {
      slot[BLOCK_RANK_SCORE] = scoreOf(slot);
      slot[BLOCK_RANK_POS] = 0;
    }
    return;
  }
  const cutoff = minDetour + S1_DRIVE_ALLOWANCE_MIN;
  const inBand = [];
  const outOfBand = [];
  for (const slot of group) {
    const detour = detourOf(slot);
    if ((slot.stops_that_day || 0) > 0 && slot[BLOCK_METRICS] && Number.isFinite(detour) && detour <= cutoff) {
      inBand.push(slot);
    } else {
      outOfBand.push(slot);
    }
  }
  if (inBand.length >= 2) {
    const sortedScores = inBand.map(scoreOf).sort(compareNum);
    inBand.sort((a, b) => compareS1Metrics(a[BLOCK_METRICS], b[BLOCK_METRICS])
      || compareNum(detourOf(a), detourOf(b))
      || tieBreak(a, b)
      || String(a.start_time || '').localeCompare(String(b.start_time || '')));
    inBand.forEach((slot, idx) => {
      slot[BLOCK_RANK_SCORE] = sortedScores[idx];
      slot[BLOCK_RANK_POS] = idx;
    });
  } else {
    for (const slot of inBand) {
      slot[BLOCK_RANK_SCORE] = scoreOf(slot);
      slot[BLOCK_RANK_POS] = 0;
    }
  }
  for (const slot of outOfBand) {
    slot[BLOCK_RANK_SCORE] = scoreOf(slot);
    slot[BLOCK_RANK_POS] = inBand.length;
  }
}

/**
 * Rank slots with S1 block-aware steering per group (default: date + tech).
 * Returns a new sorted array; does not mutate public `score` or `detour_minutes`.
 */
function rankSlotsWithBlockSteering(slots, {
  scoreOf = (s) => (Number.isFinite(s.score) ? s.score : Infinity),
  detourOf = (s) => (Number.isFinite(s.detour_minutes) ? s.detour_minutes : Infinity),
  groupKey = (s) => `${s.date}|${s.technician?.id ?? ''}`,
  tieBreak = (a, b) => String(a.start_time || '').localeCompare(String(b.start_time || '')),
} = {}) {
  const list = [...slots];
  if (list.length <= 1) return list;
  const groups = new Map();
  for (const slot of list) {
    const key = groupKey(slot);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(slot);
  }
  for (const group of groups.values()) {
    stampGroupS1(group, { scoreOf, detourOf, tieBreak });
  }
  return list.sort((a, b) => compareNum(a[BLOCK_RANK_SCORE], b[BLOCK_RANK_SCORE])
    || compareNum(a[BLOCK_RANK_POS], b[BLOCK_RANK_POS])
    || tieBreak(a, b));
}

module.exports = {
  SLOT_MIN,
  S1_DRIVE_ALLOWANCE_MIN,
  BLOCK_METRICS,
  BLOCK_RANK_SCORE,
  BLOCK_RANK_POS,
  DAY_STOP_CONTEXT,
  SIM_META,
  blockMetricsFromArrivals,
  blockMetricsFromStops,
  compareS1Metrics,
  rankSlotsWithBlockSteering,
};
