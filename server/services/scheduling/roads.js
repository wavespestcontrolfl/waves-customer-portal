/**
 * The road each technician drives, for the lines on the office's Board (owner 2026-12-28).
 *
 * Google is paid past its free use ($5 per 1,000), so it is behind GATE_BOARD_ROADS and counted in road_lookups: MONTH_LIMIT a month,
 * at most $10. The count is taken before Google is called, and no count means no call. What it answered is used again until the stops
 * change or the truck leaves the road. Road that is not known is a straight line. Google does not allow its lines to be stored: they
 * are held in memory for the day's work and nowhere else.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { boardRoadsLive } = require('../../config/feature-gates');
const { etDateString } = require('../../utils/datetime-et');
const { ask, mapsKey, waypoint } = require('../gas-stations');

const MONTH_LIMIT = 2000;
const MAX_POINTS = 12; // a start, an end and 10 between: more is a dearer Google price
const OFF_ROAD_M = 200;
const ASK_AGAIN_MS = 5 * 60000;
const KEEP_MS = 12 * 60 * 60000;
const KEEP = 500;
const METERS_PER_DEGREE = 111320;

const legs = new Map(); // "from>to": { to, path, at }, the oldest first
const asked = new Map(); // "technician|from>to", where from may be the truck: when Google was last asked for that road
const turns = new Map(); // technician: the answer being worked out, so two open boards never pay twice

const nameOf = ({ lat, lng }) => `${lat.toFixed(5)},${lng.toFixed(5)}`;

function decode(line) {
  const path = [];
  const sum = [0, 0];
  let at = 0;
  const next = () => {
    let value = 0;
    let shift = 0;
    let part;
    do {
      part = line.charCodeAt(at) - 63;
      at += 1;
      value |= (part & 31) << shift;
      shift += 5;
    } while (part >= 32);
    return value & 1 ? ~(value >> 1) : value >> 1;
  };
  while (at < line.length) {
    sum[0] += next();
    sum[1] += next();
    path.push({ lat: sum[0] / 1e5, lng: sum[1] / 1e5 });
  }
  return path;
}

/** What is left of `path` from the point nearest the truck, or null when the truck is not on it. */
function onward(path, truck) {
  const wide = METERS_PER_DEGREE * Math.cos((truck.lat * Math.PI) / 180);
  const flat = path.map(({ lat, lng }) => [(lng - truck.lng) * wide, (lat - truck.lat) * METERS_PER_DEGREE]);
  let best = { far: Infinity };
  for (let i = 0; i + 1 < flat.length; i += 1) {
    const [[ax, ay], [bx, by]] = [flat[i], flat[i + 1]];
    const [dx, dy] = [bx - ax, by - ay];
    const along = Math.min(1, Math.max(0, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1)));
    const far = Math.hypot(ax + along * dx, ay + along * dy);
    if (far < best.far) best = { far, i, along };
  }
  if (best.far > OFF_ROAD_M) return null;
  const [a, b] = [path[best.i], path[best.i + 1]];
  return [{ lat: a.lat + best.along * (b.lat - a.lat), lng: a.lng + best.along * (b.lng - a.lng) }, ...path.slice(best.i + 1)];
}

// The road to a stop from any place that leads past the truck will do: after a stop, that is the road from it.
function truckLeg(truck, to) {
  if (onward([to, to], truck)) return [truck, to];
  const known = [...legs.values()].filter((leg) => leg.to === nameOf(to)).reverse();
  return known.map(({ path }) => onward(path, truck)).find(Boolean) || null;
}

const legsOf = (truck, points) => points.slice(1).map((to, i) => (
  truck && i === 0 ? truckLeg(truck, to) : legs.get(`${nameOf(points[i])}>${nameOf(to)}`)?.path || null
));

async function takeLookup(conn, now) {
  const { rows } = await conn.raw(
    `INSERT INTO road_lookups AS r (month, lookups) VALUES (?, 1)
     ON CONFLICT (month) DO UPDATE SET lookups = r.lookups + 1, updated_at = now() WHERE r.lookups < ?
     RETURNING lookups`,
    [etDateString(now).slice(0, 7), MONTH_LIMIT],
  );
  return rows.length > 0;
}

async function askGoogle(points) {
  const data = await ask('https://routes.googleapis.com/directions/v2:computeRoutes', 'routes.legs.polyline.encodedPolyline', {
    origin: waypoint(points[0]), destination: waypoint(points.at(-1)), intermediates: points.slice(1, -1).map(waypoint),
    travelMode: 'DRIVE', routingPreference: 'TRAFFIC_UNAWARE',
  });
  const paths = (data.routes?.[0]?.legs || []).map((leg) => decode(leg.polyline?.encodedPolyline || ''));
  if (paths.length !== points.length - 1) throw new Error('Google gave no road for each stop');
  return paths;
}

function forget(now) {
  for (const [key, { at }] of legs) if (legs.size > KEEP || now - at > KEEP_MS) legs.delete(key);
  for (const [key, at] of asked) if (now - at > ASK_AGAIN_MS) asked.delete(key);
}

// One request, from the road that is missing at `first`. False when there is no use in asking for more now.
async function learn({ names, points, first, conn, now }) {
  const wanted = points.slice(first, first + MAX_POINTS);
  names.slice(first, first + wanted.length - 1).forEach((name) => asked.set(name, now.getTime()));
  try {
    if (!await takeLookup(conn, now)) return false;
    const paths = await askGoogle(wanted);
    paths.forEach((path, i) => {
      const to = nameOf(wanted[i + 1]);
      const name = `${nameOf(wanted[i])}>${to}`;
      legs.delete(name);
      if (path.length > 1) legs.set(name, { to, path, at: now.getTime() });
    });
    return true;
  } catch (err) {
    logger.warn(`[roads] no road from Google: ${err.message}`);
    return false;
  }
}

async function roadOf({ id, from, stops }, { conn, now }) {
  const points = [from, ...stops].filter(Boolean).filter((point, i, all) => !i || nameOf(point) !== nameOf(all[i - 1]));
  if (points.length < 2) return null;
  forget(now.getTime());
  const names = points.slice(1).map((to, i) => `${id}|${from && i === 0 ? 'truck' : nameOf(points[i])}>${nameOf(to)}`);
  // A day with more stops than one request takes is asked in parts.
  const missing = () => legsOf(from, points).findIndex((path, i) => !path && !asked.has(names[i]));
  for (let first = missing(); first >= 0; first = missing()) {
    if (!await learn({ names, points, first, conn, now })) break;
  }
  return legsOf(from, points).flatMap((path, i) => path || [points[i], points[i + 1]]);
}

/** `routes`: [{ id, from, stops }], where `from` is the truck or null. { [id]: [{ lat, lng }] }; {} while the gate is off. */
async function loadRoads(routes, { conn = db, now = new Date() } = {}) {
  if (!boardRoadsLive() || !mapsKey()) return {};
  const answers = await Promise.all(routes.map(async (route) => {
    const answer = (turns.get(route.id) || Promise.resolve()).then(() => roadOf(route, { conn, now }));
    turns.set(route.id, answer.catch(() => null));
    return [route.id, await answer];
  }));
  return Object.fromEntries(answers.filter(([, path]) => path));
}

const point = (value) => {
  const at = { lat: Number(value?.lat), lng: Number(value?.lng) };
  return value?.lat != null && value?.lng != null && Math.abs(at.lat) <= 90 && Math.abs(at.lng) <= 180 ? at : null;
};

/** What Board sent, or null when it is not that. */
function readRoutes(body) {
  const routes = body?.routes;
  if (!Array.isArray(routes) || routes.length > 30) return null;
  const read = routes.map((route) => ({
    id: route?.id, from: route?.from ? point(route.from) : null, stops: Array.isArray(route?.stops) && route.stops.length <= 60 ? route.stops.map(point) : [null],
  }));
  return read.every(({ id, stops }, i) => typeof id === 'string' && !stops.includes(null) && !(routes[i].from && !read[i].from)) ? read : null;
}

module.exports = { MONTH_LIMIT, loadRoads, readRoutes };
