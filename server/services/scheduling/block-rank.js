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

// Room for one new job: 60-min median job + ~19-min average drive leg.
const SLOT_MIN = 80;
const S1_DRIVE_ALLOWANCE_MIN = 5;

const BLOCK_METRICS = Symbol('blockMetrics');
const BLOCK_RANK_SCORE = Symbol('blockRankScore');
const BLOCK_RANK_POS = Symbol('blockRankPos');
const DAY_STOP_CONTEXT = Symbol('dayStopContext');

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

/**
 * Compute S1 open-block metrics from a route simulation's `arrivals` array
 * (`[{ arrival: 'HH:MM', departure: 'HH:MM', drive }]`).
 */
function blockMetricsFromArrivals(arrivals, { openMin, closeMin, unavailable = [] }) {
  if (!Array.isArray(arrivals) || !arrivals.length) return null;
  if (!Number.isFinite(openMin) || !Number.isFinite(closeMin) || closeMin <= openMin) return null;
  const sortedBlocks = normalizeIntervals(unavailable);
  const blocks = [];
  let prevDeparture = openMin;
  for (let i = 0; i < arrivals.length; i += 1) {
    const a = arrivals[i];
    const arrivalMin = toMin(a?.arrival);
    const departureMin = toMin(a?.departure);
    if (arrivalMin == null || departureMin == null) return null;
    const drive = Number.isFinite(a?.drive) ? Math.max(0, a.drive) : 0;
    const depart = departAfter(prevDeparture, drive, sortedBlocks);
    const kind = i === 0 ? 'start' : 'wait';
    const pieces = [[prevDeparture, depart], [depart + drive, arrivalMin]];
    for (const [rawFrom, rawTo] of pieces) {
      const from = Math.max(rawFrom, openMin);
      const to = Math.min(rawTo, closeMin);
      if (to > from) blocks.push({ kind, startMin: from, min: to - from });
    }
    prevDeparture = Math.max(prevDeparture, departureMin);
  }
  const tailStart = Math.max(prevDeparture, openMin);
  if (closeMin > tailStart) blocks.push({ kind: 'tail', startMin: tailStart, min: closeMin - tailStart });
  return summarizeBlocks(minusUnavailable(blocks, sortedBlocks));
}

/**
 * Compute S1 open-block metrics for legacy gap-mode routes from a day's
 * occupied stops (schedule blocks already merged) plus one candidate window.
 */
function blockMetricsFromStops(dayStops, { startMin, endMin, openMin, closeMin }) {
  if (!Number.isFinite(startMin) || !Number.isFinite(endMin) || endMin <= startMin) return null;
  if (!Number.isFinite(openMin) || !Number.isFinite(closeMin) || closeMin <= openMin) return null;
  const intervals = normalizeIntervals([
    ...(Array.isArray(dayStops) ? dayStops : []),
    { startMin, endMin },
  ]);
  const blocks = [];
  let cursor = openMin;
  for (let i = 0; i < intervals.length; i += 1) {
    const iv = intervals[i];
    const from = Math.max(cursor, openMin);
    const to = Math.min(iv.startMin, closeMin);
    if (to > from) blocks.push({ kind: i === 0 ? 'start' : 'wait', startMin: from, min: to - from });
    cursor = Math.max(cursor, iv.endMin);
  }
  const tailStart = Math.max(cursor, openMin);
  if (closeMin > tailStart) blocks.push({ kind: 'tail', startMin: tailStart, min: closeMin - tailStart });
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
  blockMetricsFromArrivals,
  blockMetricsFromStops,
  compareS1Metrics,
  rankSlotsWithBlockSteering,
};
