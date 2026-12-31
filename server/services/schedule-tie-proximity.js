/**
 * Schedule tie-proximity ordering (owner ruling 2026-09-26)
 *
 * In a technician's day list, two appointments that start at the same time
 * (or close to it) should show in whichever order keeps the truck moving —
 * the one closer to the previous stop shows first, never the one that
 * happened to get booked first. This module is DISPLAY ONLY: it returns an
 * order index for each stop; nothing here writes route_order or anything
 * else to the database, and it sends no customer communication.
 *
 * Rules (owner-approved defaults):
 *   - A "tie" is any stop whose window start is within TIE_WINDOW_MINUTES of
 *     the EARLIEST remaining stop's start (the "anchor"), recomputed on every
 *     pick — never a fixed bucket. A stop is never pulled ahead of one whose
 *     start is more than TIE_WINDOW_MINUTES earlier, because it can only ever
 *     become a candidate once it IS the earliest remaining (or within the
 *     window of whatever is).
 *   - When the previous stop has coordinates, geocoded candidates are ranked
 *     by drive time from it (shortest first, ties broken by their original
 *     relative order — a stable sort); ungeocoded candidates sort after them.
 *     When the previous stop is ungeocoded, proximity is unknowable and the
 *     candidates keep their existing relative order until a point is known.
 *   - "Previous stop" is the stop just placed in the OUTPUT order (planned,
 *     not actual completion). The first pick of the day measures from
 *     `origin` (HQ by default).
 *   - Stops with no window start at all stay at the end, in their original
 *     relative order — same fallback the client's own windowStart sort uses
 *     today.
 *
 * Uses the ONE shared in-house drive-time estimator (route-optimizer.js's
 * haversine + milesToDriveMinutes) — no new Google API calls, no new estimator.
 */
const { haversine, milesToDriveMinutes, HQ } = require('./route-optimizer');

// Owner ruling 2026-09-26: a tie is a start within 30 minutes of the anchor.
const TIE_WINDOW_MINUTES = 30;
// Non-route statuses never anchor the next stop's "previous stop" coordinates.
const NON_ROUTE_STATUSES = new Set(['cancelled', 'skipped', 'no_show', 'rescheduled']);

/**
 * Parse a stop's window start into minutes-of-day. Accepts the same shapes
 * the client's own parser does — a Postgres `time` string ("08:00:00"),
 * "H:MM", or a bare "8:00" — and returns null for anything else (no window
 * start at all, or unparseable). Mirrors
 * client/src/components/schedule/MobileDispatchList.jsx's parseHHMM so the
 * server and client agree on what counts as timed.
 */
function parseWindowStartMinutes(windowStart) {
  if (windowStart == null) return null;
  const m = String(windowStart).match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const hh = parseInt(m[1], 10);
  const mm = parseInt(m[2], 10);
  if (Number.isNaN(hh) || Number.isNaN(mm)) return null;
  return hh * 60 + mm;
}

/** True when a stop carries a usable lat/lng pair (not null, not 0/0). */
function hasCoords(stop) {
  const lat = Number(stop?.lat);
  const lng = Number(stop?.lng);
  return Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0;
}

/** Drive minutes between two {lat,lng} points under the shared estimator. */
function driveMinutesBetween(from, to) {
  return milesToDriveMinutes(haversine(from.lat, from.lng, to.lat, to.lng));
}

/** Positive integer route_order when stamped, else null. */
function parseRouteOrder(stop) {
  const raw = stop?.routeOrder ?? stop?.route_order;
  if (raw == null || raw === '' || typeof raw === 'boolean') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Honor saved route_order (days 1-14 planned/shared-window routes) ahead of
 * greedy distance-from-previous so Day Grid, Route List, Drive Legs, and
 * Mobile Schedule match Dispatch drawers and Tech Today. Fall back to full
 * proximity tiebreaking when route_order is absent or tied.
 */
function pickTiePool(candidates) {
  const ordered = candidates.filter((e) => e.routeOrder != null);
  if (!ordered.length) return candidates;
  let minOrder = ordered[0].routeOrder;
  for (const e of ordered) if (e.routeOrder < minOrder) minOrder = e.routeOrder;
  return ordered.filter((e) => e.routeOrder === minOrder);
}

/**
 * Order ONE technician's day by tie-proximity. `stops` is that tech's
 * services for a single day; each item needs at least `id`, `windowStart`,
 * `lat`, `lng` (and optional `routeOrder` / `route_order`). Returns a NEW
 * array of shallow copies in display order, each carrying a 0-based
 * `displayOrder`. Input objects are never mutated.
 *
 * `origin` is the point the FIRST pick's drive time is measured from — HQ by
 * default (owner ruling: "first stop of the day measures from HQ/office").
 */
function orderStopsByTieProximity(stops, { origin = HQ } = {}) {
  const entries = (Array.isArray(stops) ? stops : []).map((stop, idx) => ({
    stop,
    idx,
    startMin: parseWindowStartMinutes(stop?.windowStart),
    routeOrder: parseRouteOrder(stop),
    coords: hasCoords(stop) ? { lat: Number(stop.lat), lng: Number(stop.lng) } : null,
  }));

  const timed = entries.filter((e) => e.startMin != null);
  // Stable: Array#filter preserves relative order, matching the client's
  // "no window start stays at the end, in incoming order" fallback.
  const untimed = entries.filter((e) => e.startMin == null);

  const remaining = [...timed];
  const picked = [];
  let previous = origin;

  while (remaining.length > 0) {
    let anchor = remaining[0].startMin;
    for (const e of remaining) if (e.startMin < anchor) anchor = e.startMin;

    const candidates = remaining.filter((e) => e.startMin <= anchor + TIE_WINDOW_MINUTES);
    const pool = pickTiePool(candidates);
    const geocodedCandidates = pool.filter((e) => e.coords);

    let next;
    if (pool.length === 1) {
      next = pool[0];
    } else if (previous && geocodedCandidates.length > 0) {
      next = geocodedCandidates.reduce((best, e) => {
        const drive = driveMinutesBetween(previous, e.coords);
        const bestDrive = driveMinutesBetween(previous, best.coords);
        // Strict less-than keeps the earlier (stable) candidate on a tie.
        return drive < bestDrive ? e : best;
      }, geocodedCandidates[0]);
    } else {
      // The immediately previous stop has no usable point, so proximity is
      // unknowable. Preserve the candidates' existing order rather than
      // ranking from an older stop (or reusing HQ after the first pick).
      next = pool[0];
    }

    remaining.splice(remaining.indexOf(next), 1);
    picked.push(next);
    if (!NON_ROUTE_STATUSES.has(next.stop?.status)) previous = next.coords;
  }

  return [...picked, ...untimed].map((e, i) => ({ ...e.stop, displayOrder: i }));
}

// The linked jobs of one visit show together, at the earliest one's place (owner 2026-12-30): `linkedBeside` on each later one
// is that first job's id. Display only, like the order itself: each keeps its own window. Returns { first job id: later ones }.
// Only while one arrival marks them all (linked-day-arrival.js needs the same switch).
function stampLinkedBeside(payloads) {
  const firstAtHome = new Map();
  const beside = new Map();
  if (!require('../config/feature-gates').firstStopRunTextLive?.()) return beside;
  const timed = payloads.filter((p) => p.linkedJobs && p.propertyId && !p.visitId && parseWindowStartMinutes(p.windowStart) != null);
  timed.sort((a, b) => parseWindowStartMinutes(a.windowStart) - parseWindowStartMinutes(b.windowStart));
  for (const p of timed) {
    const home = `${p.customerId}|${p.propertyId}|${p.linkedVisit || ''}`;
    const first = firstAtHome.get(home);
    if (!first) { firstAtHome.set(home, p.id); continue; }
    p.linkedBeside = first;
    beside.set(first, [...(beside.get(first) || []), p]);
  }
  return beside;
}

// Stamps a per-technician `displayOrder` (schedule-tie-proximity) onto each
// payload in place. `rows` optionally supplies coordinates and route_order by
// id (the week feed's raw rows) when the payloads don't carry them.
function stampTieProximityDisplayOrder(payloads, rows = null) {
  const rowById = rows ? new Map(rows.map((r) => [r.id, r])) : null;
  const byTech = new Map();
  payloads.forEach((p) => {
    if (!p.technicianId) return;
    if (!byTech.has(p.technicianId)) byTech.set(p.technicianId, []);
    const row = rowById && rowById.get(p.id);
    byTech.get(p.technicianId).push(row
      ? {
        id: p.id,
        windowStart: p.windowStart,
        lat: row.visit_lat,
        lng: row.visit_lng,
        routeOrder: p.routeOrder ?? row.route_order ?? null,
      }
      : p);
  });
  const orderById = new Map();
  byTech.forEach((stops, technicianId) => {
    const beside = stampLinkedBeside(payloads.filter((p) => p.technicianId === technicianId));
    const later = new Set([...beside.values()].flat().map((p) => p.id));
    orderStopsByTieProximity(stops.filter((s) => !later.has(s.id)))
      .flatMap((s) => [s, ...(beside.get(s.id) || [])])
      .forEach((s, i) => orderById.set(s.id, i));
  });
  payloads.forEach((p) => {
    if (orderById.has(p.id)) p.displayOrder = orderById.get(p.id);
  });
}

module.exports = {
  orderStopsByTieProximity,
  stampTieProximityDisplayOrder,
  parseWindowStartMinutes,
  TIE_WINDOW_MINUTES,
};
