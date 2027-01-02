'use strict';

// Cross-community Bouncie GPS gate & inside-track miner (owner ruling 2026-12-19).
// Uses trip-level public-road specificity filtering so arterial traffic lights are
// stripped out. Never overwrites office/tech curated gates or office tracks.
// Off GATE_ENTRANCE_AUTO_SCAN it writes only status='observed' candidates. On it
// (owner 2026-12-31, "an entry should go live after one clean entry"), in a
// neighborhood known to be gated: an entrance a van came in through and then
// reached the home goes live at once, and a spot where the van stopped, turned
// around and then came in somewhere else is saved as a resident gate. Each such
// change leaves a gate_observations row. A spot with both stays for the office.
const { entranceAutoScanLive, entranceAutoScanDry } = require('../config/feature-gates');
const { addDateOnlyDays, dateOnlyString } = require('../utils/date-only');
const { etDateString } = require('../utils/datetime-et');
const { extractImei, firstPresent, pointFromSource } = require('./bouncie-payload');
const { stampedLine2Sql } = require('./stamped-address');
const {
  haversineMeters, loadCanonicalFamilies, resolveVisitHomes, simplifyTrack, validCoordPair,
} = require('./community-gates');

const CELL_DEG = 0.0006; // ~65m cell
const MERGE_RADIUS_M = 75;
const TRACK_GATE_MATCH_M = 50;
const MAX_ARRIVAL_HOME_M = 200;
const MINE_LOCK_A = 19283746;
const MINE_LOCK_B = 56473829;
const PROTECTED_STATUSES = new Set(['verified', 'restricted', 'temp_closed', 'disputed']);

const cellKey = (lat, lng) => `${Math.round(lat / CELL_DEG)}:${Math.round(lng / CELL_DEG)}`;
const round6 = (n) => Math.round(n * 1e6) / 1e6;

function bearingDeg(lat1, lng1, lat2, lng2) {
  const r1 = (lat1 * Math.PI) / 180; const r2 = (lat2 * Math.PI) / 180; const dL = ((lng2 - lng1) * Math.PI) / 180;
  const y = Math.sin(dL) * Math.cos(r2);
  const x = Math.cos(r1) * Math.sin(r2) - Math.sin(r1) * Math.cos(r2) * Math.cos(dL);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function angleDiff(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

function medianInt(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return Math.round(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2);
}

function meanBearing(bearings) {
  if (!bearings.length) return null;
  const sx = bearings.reduce((s, b) => s + Math.cos((b * Math.PI) / 180), 0);
  const sy = bearings.reduce((s, b) => s + Math.sin((b * Math.PI) / 180), 0);
  return Math.round(((Math.atan2(sy, sx) * 180) / Math.PI + 360) % 360) % 360;
}

function derivedSpeedMph(pts, idx) {
  if (pts[idx].speedMph != null) return pts[idx].speedMph;
  if (idx <= 0) return null;
  const dt = (pts[idx].ms - pts[idx - 1].ms) / 1000;
  if (dt <= 0 || dt > 30) return null;
  return (haversineMeters(pts[idx - 1].lat, pts[idx - 1].lng, pts[idx].lat, pts[idx].lng) / dt) * 2.23694;
}

function nearbyBearing(pts, startIdx, step, lat, lng, invert) {
  for (let j = startIdx + step; j >= 0 && j < pts.length && Math.abs(j - startIdx) <= 20; j += step) {
    const d = haversineMeters(pts[j].lat, pts[j].lng, lat, lng);
    if (d >= 25 && d <= 200) return invert ? bearingDeg(lat, lng, pts[j].lat, pts[j].lng) : bearingDeg(pts[j].lat, pts[j].lng, lat, lng);
  }
  return null;
}

function finalizeDwell(cur, pts, homeLat, homeLng) {
  const durSec = (cur.endMs - cur.startMs) / 1000;
  if (durSec < 10 || durSec > 480) return null;
  const lat = round6(cur.latSum / cur.count); const lng = round6(cur.lngSum / cur.count);
  const inB = nearbyBearing(pts, cur.startIdx, -1, lat, lng, false);
  const outB = nearbyBearing(pts, cur.endIdx, 1, lat, lng, true);
  const turn = inB != null && outB != null ? angleDiff(inB, outB) : null;
  return {
    lat, lng, dwellSec: Math.round(durSec), distHomeM: Math.round(haversineMeters(lat, lng, homeLat, homeLng)),
    bearing: inB != null ? Math.round(inB) % 360 : null, isUTurn: turn != null && turn >= 140,
    idx: Math.round((cur.startIdx + cur.endIdx) / 2),
  };
}

function findExclusiveDwells(pts, homeLat, homeLng, isPublic) {
  const dwells = []; let cur = null;
  const flush = () => { if (!cur) return; const d = finalizeDwell(cur, pts, homeLat, homeLng); if (d) dwells.push(d); cur = null; };
  for (let i = 0; i < pts.length; i += 1) {
    const p = pts[i]; const distHome = haversineMeters(p.lat, p.lng, homeLat, homeLng);
    const mph = derivedSpeedMph(pts, i);
    const isSlow = mph != null && mph <= 4.5 && distHome >= 100 && distHome <= 3000 && !isPublic(p.lat, p.lng);
    if (!isSlow) { flush(); continue; }
    if (cur && haversineMeters(cur.anchorLat, cur.anchorLng, p.lat, p.lng) <= 50 && (p.ms - cur.endMs) / 1000 <= 35) {
      cur.endIdx = i; cur.endMs = p.ms; cur.latSum += p.lat; cur.lngSum += p.lng; cur.count += 1;
    } else {
      flush();
      cur = { startIdx: i, endIdx: i, startMs: p.ms, endMs: p.ms, latSum: p.lat, lngSum: p.lng, count: 1, anchorLat: p.lat, anchorLng: p.lng };
    }
  }
  flush();
  return dwells;
}

// Walks outward from the home (backward for entry, forward for exit) to find the last
// community-exclusive sample right before 2 consecutive public-road samples.
function findPrivateBoundary(pts, homeLat, homeLng, isPublic, backward) {
  let pubRun = 0; let lastPrivateIdx = -1;
  const start = backward ? pts.length - 1 : 0; const end = backward ? -1 : pts.length; const step = backward ? -1 : 1;
  for (let i = start; i !== end; i += step) {
    const dist = haversineMeters(pts[i].lat, pts[i].lng, homeLat, homeLng);
    if (isPublic(pts[i].lat, pts[i].lng)) {
      pubRun += 1;
      if (pubRun >= 2) return { idx: lastPrivateIdx, hitPublic: true };
    } else {
      pubRun = 0;
      if (dist >= 100 && dist <= 3000) lastPrivateIdx = i;
    }
  }
  return { idx: -1, hitPublic: false };
}

function pickCorridorEvent(pts, homeLat, homeLng, isPublic, direction) {
  if (pts.length < 4) return null;
  const isEntry = direction === 'entry';
  const { idx: boundaryIdx, hitPublic } = findPrivateBoundary(pts, homeLat, homeLng, isPublic, isEntry);
  // Two public samples before any private sample means this corridor is blocked by a public road.
  if (hitPublic && boundaryIdx < 0) return null;
  const sliceStart = isEntry && boundaryIdx >= 0 ? boundaryIdx : 0;
  const sliceEnd = !isEntry && boundaryIdx >= 0 ? boundaryIdx + 1 : pts.length;
  const corridorPts = pts.slice(sliceStart, sliceEnd);
  const dwells = findExclusiveDwells(corridorPts, homeLat, homeLng, isPublic).filter((d) => !d.isUTurn && d.distHomeM >= 120);
  if (dwells.length) {
    const outer = [...dwells].sort((a, b) => b.distHomeM - a.distHomeM)[0];
    return { ...outer, sliceIdx: sliceStart + outer.idx };
  }
  if (boundaryIdx < 0) return null;
  const p = pts[boundaryIdx]; const pair = validCoordPair(p.lat, p.lng);
  if (!pair) return null;
  const dist = haversineMeters(pair.lat, pair.lng, homeLat, homeLng);
  if (dist < 100 || dist > 3000 || isPublic(pair.lat, pair.lng)) return null;
  const b = nearbyBearing(pts, boundaryIdx, -1, pair.lat, pair.lng, false);
  return { lat: pair.lat, lng: pair.lng, dwellSec: null, bearing: b != null ? Math.round(b) % 360 : null, sliceIdx: boundaryIdx };
}

function buildPublicRoadClassifier(allTrips, legWindows) {
  const cellTrips = new Map(); const cellFast = new Map(); const cellRoots = new Map(); const rootVisits = new Map();
  for (const tr of allTrips) {
    const seen = new Set(); const fast = new Set();
    for (const p of tr.pts) {
      const k = cellKey(p.lat, p.lng);
      if (!seen.has(k)) { seen.add(k); cellTrips.set(k, (cellTrips.get(k) || 0) + 1); }
      if (p.speedMph != null && p.speedMph >= 32 && !fast.has(k)) { fast.add(k); cellFast.set(k, (cellFast.get(k) || 0) + 1); }
    }
  }
  for (const { leg, inPts, outPts } of legWindows) {
    rootVisits.set(leg.rootId, (rootVisits.get(leg.rootId) || 0) + 1);
    for (const p of [...inPts, ...outPts]) {
      const k = cellKey(p.lat, p.lng);
      let set = cellRoots.get(k);
      if (!set) { set = new Set(); cellRoots.set(k, set); }
      set.add(leg.rootId);
    }
  }
  return (rootId) => {
    const tripThreshold = (rootVisits.get(rootId) || 1) * 2.5 + 10;
    return (lat, lng) => {
      const k = cellKey(lat, lng);
      return (cellRoots.get(k)?.size || 0) >= 3 || (cellFast.get(k) || 0) >= 4 || (cellTrips.get(k) || 0) > tripThreshold;
    };
  };
}

function clusterGateEvents(events, radiusM = MERGE_RADIUS_M) {
  const clusters = [];
  for (const ev of events) {
    let best = null; let bestDist = Infinity;
    for (const cl of clusters) {
      const d = haversineMeters(cl.lat, cl.lng, ev.lat, ev.lng);
      if (d <= radiusM && d < bestDist) { best = cl; bestDist = d; }
    }
    if (best) {
      best.items.push(ev);
      best.lat = best.items.reduce((s, x) => s + x.lat, 0) / best.items.length;
      best.lng = best.items.reduce((s, x) => s + x.lng, 0) / best.items.length;
    } else clusters.push({ lat: ev.lat, lng: ev.lng, items: [ev] });
  }
  return clusters.map((cl) => {
    const pair = validCoordPair(cl.lat, cl.lng);
    if (!pair) return null;
    const days = new Set(cl.items.map((x) => x.serviceDate).filter(Boolean));
    const durs = cl.items.map((x) => x.dwellSec).filter((x) => x != null && x > 0);
    const bearings = cl.items.map((x) => x.bearing).filter((x) => x != null);
    const lastMs = Math.max(...cl.items.map((x) => x.ms));
    const cleanMs = cl.items.filter((x) => x.clean).map((x) => x.ms);
    return {
      cleanEntries: cleanMs.length, lastCleanAt: cleanMs.length ? new Date(Math.max(...cleanMs)) : null,
      lat: pair.lat, lng: pair.lng, days, observedDays: days.size, medianDwellSec: medianInt(durs),
      approachBearing: meanBearing(bearings), lastMs, lastObservedAt: new Date(lastMs), count: cl.items.length,
    };
  }).filter(Boolean).sort((a, b) => b.observedDays - a.observedDays || b.count - a.count);
}

function buildEntryCandidate(ent, ex) {
  const mergedDays = new Set([...(ent.days || []), ...(ex?.days || [])]);
  const isGuard = (ent.medianDwellSec || 0) >= 20;
  return {
    label: isGuard ? 'Observed guardhouse' : 'Observed visitor gate',
    entryOk: true, exitOk: Boolean(ex), accessKind: isGuard ? 'guardhouse' : 'unknown',
    cleanEntries: ent.cleanEntries || 0, lastCleanAt: ent.lastCleanAt || null,
    lat: ent.lat, lng: ent.lng, approachBearing: ent.approachBearing,
    observedDays: mergedDays.size || Math.max(ent.observedDays, ex?.observedDays || 0),
    medianDwellSec: ent.medianDwellSec, lastObservedAt: new Date(Math.max(ent.lastMs || 0, ex?.lastMs || 0)),
  };
}

function mergeEntryExitClusters(entryClusters, exitClusters) {
  const candidates = []; const usedExits = new Set();
  for (const ent of entryClusters) {
    let matchedIdx = -1; let bestDist = Infinity;
    exitClusters.forEach((ex, idx) => {
      if (usedExits.has(idx)) return;
      const d = haversineMeters(ent.lat, ent.lng, ex.lat, ex.lng);
      if (d <= MERGE_RADIUS_M && d < bestDist) { matchedIdx = idx; bestDist = d; }
    });
    if (matchedIdx >= 0) usedExits.add(matchedIdx);
    candidates.push(buildEntryCandidate(ent, matchedIdx >= 0 ? exitClusters[matchedIdx] : null));
  }
  exitClusters.forEach((ex, idx) => {
    if (usedExits.has(idx)) return;
    candidates.push({
      label: 'Observed exit gate', entryOk: false, exitOk: true, accessKind: 'open_exit',
      lat: ex.lat, lng: ex.lng, approachBearing: ex.approachBearing,
      observedDays: ex.observedDays, medianDwellSec: ex.medianDwellSec, lastObservedAt: ex.lastObservedAt,
    });
  });
  return candidates;
}

function toAnchoredLeg(r, homes, coordByProp, rootByNb, hoodByRoot) {
  const home = homes.get(r.id);
  const rootId = home?.neighborhoodId ? rootByNb.get(home.neighborhoodId) : null;
  const coord = home?.propertyId ? coordByProp.get(home.propertyId) : null;
  const imei = String(r.vehicle_imei || '').trim();
  if (!rootId || !coord || !imei) return null;
  return {
    visitId: r.id, propertyId: home.propertyId, addressKey: home.addressKey, rootId,
    hasAddressEvidence: Boolean(r.service_address_line1 || r.source_estimate_id),
    rootName: hoodByRoot.get(rootId)?.name || '', serviceDate: dateOnlyString(r.service_date),
    arrMs: new Date(r.gps_arrived_at).getTime(), depMs: r.gps_departed_at ? new Date(r.gps_departed_at).getTime() : null,
    imei, techId: r.technician_id || null, homeLat: coord.lat, homeLng: coord.lng,
  };
}

async function loadAnchoredLegs(conn, minServiceDate) {
  const rows = await conn('visit_gps_legs as vgl')
    .join('scheduled_services as ss', 'ss.id', 'vgl.scheduled_service_id')
    .join('customers as c', 'c.id', 'ss.customer_id')
    .where('vgl.status', 'matched').whereNotNull('vgl.gps_arrived_at')
    .whereNotNull('vgl.vehicle_imei').andWhere('vgl.vehicle_imei', '<>', '')
    .where('vgl.service_date', '>=', minServiceDate)
    .select(
      'ss.id', 'ss.customer_id', 'ss.property_id', 'ss.source_estimate_id',
      'ss.service_address_line1', 'ss.service_address_line2', 'ss.service_address_city', 'ss.service_address_zip',
      conn.raw('COALESCE(ss.service_address_line1, c.address_line1) as address_line1'),
      conn.raw(`${stampedLine2Sql('ss', 'c')} as address_line2`),
      conn.raw('COALESCE(ss.service_address_city, c.city) as city'),
      conn.raw('COALESCE(ss.service_address_zip, c.zip) as zip'),
      'vgl.service_date', 'vgl.gps_arrived_at', 'vgl.gps_departed_at', 'vgl.vehicle_imei', 'vgl.technician_id',
    ).orderBy('vgl.gps_arrived_at', 'asc');
  const homes = await resolveVisitHomes(conn, rows);
  const propIds = [...new Set([...homes.values()].map((h) => h.propertyId).filter(Boolean))];
  const propCoords = propIds.length
    ? await conn('customer_properties').whereIn('id', propIds).select('id', 'latitude', 'longitude') : [];
  const coordByProp = new Map(propCoords.map((p) => [p.id, validCoordPair(p.latitude, p.longitude)]));
  const nbIds = [...new Set([...homes.values()].map((h) => h.neighborhoodId).filter(Boolean))];
  const { rootByNb, hoodByRoot } = await loadCanonicalFamilies(conn, nbIds);
  return rows.map((r) => toAnchoredLeg(r, homes, coordByProp, rootByNb, hoodByRoot)).filter(Boolean);
}

function addSampleToTrip(sample, ptMap) {
  const pt = pointFromSource(sample);
  const ms = pt ? Date.parse(pt.reported_at) : NaN;
  if (pt && Number.isFinite(ms) && !ptMap.has(ms)) ptMap.set(ms, { ms, lat: pt.lat, lng: pt.lng, speedMph: pt.speed_mph });
}

function ingestTripWebhookRow(row, tripsByKey) {
  const p = row.payload;
  const tripId = p && firstPresent(p.transactionId, p.transaction_id, p.tripId, p.trip_id);
  const samples = Array.isArray(p?.data) ? p.data : (Array.isArray(p?.samples) ? p.samples : null);
  const imei = String(row.vehicle_imei || extractImei(p) || '').trim();
  if (!tripId || !samples || !imei) return;
  const key = `${imei}|${tripId}`;
  let entry = tripsByKey.get(key);
  if (!entry) { entry = { imei, ptMap: new Map() }; tripsByKey.set(key, entry); }
  for (const s of samples) addSampleToTrip(s, entry.ptMap);
}

async function loadDedupedTrips(conn, minMs, maxMs) {
  const tripsByKey = new Map(); let lastId = 0;
  for (;;) {
    const batch = await conn('bouncie_webhook_log')
      .where({ event_type: 'trip-data' })
      .where('received_at', '>=', new Date(minMs)).where('received_at', '<=', new Date(maxMs))
      .where('id', '>', lastId).orderBy('id', 'asc').limit(2000).select('id', 'vehicle_imei', 'payload');
    if (!batch.length) break;
    for (const row of batch) ingestTripWebhookRow(row, tripsByKey);
    lastId = batch[batch.length - 1].id;
    if (batch.length < 2000) break;
  }
  const trips = [];
  for (const { imei, ptMap } of tripsByKey.values()) {
    const pts = [...ptMap.values()].sort((a, b) => a.ms - b.ms);
    if (pts.length >= 2) trips.push({ imei, startMs: pts[0].ms, endMs: pts[pts.length - 1].ms, pts });
  }
  return trips.sort((a, b) => a.startMs - b.startMs);
}

function pointsInWindow(allTrips, imei, fromMs, toMs) {
  const out = [];
  if (!imei) return out;
  for (const tr of allTrips) {
    if (tr.endMs < fromMs) continue;
    if (tr.startMs > toMs) break;
    if (tr.imei !== imei) continue;
    for (const p of tr.pts) if (p.ms >= fromMs && p.ms <= toMs) out.push(p);
  }
  return out.sort((a, b) => a.ms - b.ms);
}

function windowForLeg(group, idx, allTrips) {
  const leg = group[idx];
  const prev = idx > 0 ? group[idx - 1] : null;
  const next = idx + 1 < group.length ? group[idx + 1] : null;
  const shortFromPrev = Boolean(prev && prev.rootId === leg.rootId && prev.depMs && leg.arrMs - prev.depMs <= 15 * 60000);
  const shortToNext = Boolean(next && next.rootId === leg.rootId && leg.depMs && next.arrMs - leg.depMs <= 15 * 60000);
  const inStart = Math.max(prev?.depMs || leg.arrMs - 15 * 60000, leg.arrMs - 15 * 60000);
  const inPts = pointsInWindow(allTrips, leg.imei, inStart, leg.arrMs);
  const outEnd = next ? Math.min(next.arrMs, (leg.depMs || leg.arrMs) + 15 * 60000) : (leg.depMs || leg.arrMs) + 15 * 60000;
  const outPts = leg.depMs ? pointsInWindow(allTrips, leg.imei, leg.depMs, outEnd) : [];
  return { leg, inPts, outPts, shortFromPrev, shortToNext };
}

function buildLegWindows(legs, allTrips) {
  const byActorDay = new Map();
  for (const leg of legs) {
    const key = `${leg.imei}|${leg.serviceDate}`;
    byActorDay.set(key, [...(byActorDay.get(key) || []), leg]);
  }
  const windows = [];
  for (const group of byActorDay.values()) {
    for (let i = 0; i < group.length; i += 1) windows.push(windowForLeg(group, i, allTrips));
  }
  return windows;
}

function recordInboundTrack(agg, leg, inPts, ent) {
  // Require explicit historical address evidence (stamp or source estimate) + arrival near home.
  if (!leg.addressKey || !leg.hasAddressEvidence || !inPts.length) return;
  const last = inPts[inPts.length - 1];
  if (haversineMeters(last.lat, last.lng, leg.homeLat, leg.homeLng) > MAX_ARRIVAL_HOME_M) return;
  const pts = simplifyTrack(inPts.slice(ent.sliceIdx).map((p) => [p.lat, p.lng]), 40);
  const prevTrack = agg.tracksByProp.get(leg.propertyId);
  if (pts.length >= 2 && (!prevTrack || leg.arrMs > prevTrack.ms)) {
    agg.tracksByProp.set(leg.propertyId, { propertyId: leg.propertyId, addressKey: leg.addressKey, entryLat: ent.lat, entryLng: ent.lng, pts, ms: leg.arrMs });
  }
}

const arrivedHome = (inPts, leg) => inPts.length > 0
  && haversineMeters(inPts[inPts.length - 1].lat, inPts[inPts.length - 1].lng, leg.homeLat, leg.homeLng) <= MAX_ARRIVAL_HOME_M;

// The last place the van stopped and turned around on a private road before it came in
// somewhere else: a gate that would not open for it.
function pickTurnBack(inPts, leg, isPublic, ent) {
  const turns = findExclusiveDwells(inPts, leg.homeLat, leg.homeLng, isPublic).filter((d) => d.isUTurn && d.distHomeM >= 120
    && d.idx < ent.sliceIdx && haversineMeters(d.lat, d.lng, ent.lat, ent.lng) > 2 * MERGE_RADIUS_M);
  return turns.length ? turns[turns.length - 1] : null;
}

function analyzeCommunities(legWindows, classifierFor, targetRootId) {
  const byRoot = new Map();
  for (const { leg, inPts, outPts, shortFromPrev, shortToNext } of legWindows) {
    if (targetRootId && leg.rootId !== targetRootId) continue;
    const isPublic = classifierFor(leg.rootId);
    let agg = byRoot.get(leg.rootId);
    if (!agg) { agg = { rootId: leg.rootId, name: leg.rootName, entryEvents: [], exitEvents: [], turnBacks: [], tracksByProp: new Map() }; byRoot.set(leg.rootId, agg); }
    // Suppress only when the van stayed inside the same community (<=15m gap and no public road crossed).
    const stayedIn = shortFromPrev && !inPts.some((p) => isPublic(p.lat, p.lng));
    const ent = stayedIn ? null : pickCorridorEvent(inPts, leg.homeLat, leg.homeLng, isPublic, 'entry');
    if (ent) {
      const clean = arrivedHome(inPts, leg);
      agg.entryEvents.push({ ...ent, serviceDate: leg.serviceDate, ms: leg.arrMs, clean });
      recordInboundTrack(agg, leg, inPts, ent);
      const turn = clean ? pickTurnBack(inPts, leg, isPublic, ent) : null;
      if (turn) agg.turnBacks.push({ ...turn, serviceDate: leg.serviceDate, ms: leg.arrMs });
    }
    const staysIn = shortToNext && !outPts.some((p) => isPublic(p.lat, p.lng));
    const ex = staysIn ? null : pickCorridorEvent(outPts, leg.homeLat, leg.homeLng, isPublic, 'exit');
    if (ex) agg.exitEvents.push({ ...ex, serviceDate: leg.serviceDate, ms: leg.depMs || leg.arrMs });
  }
  return [...byRoot.values()].map((agg) => ({
    rootId: agg.rootId, name: agg.name,
    candidates: mergeEntryExitClusters(clusterGateEvents(agg.entryEvents), clusterGateEvents(agg.exitEvents)),
    turnBacks: clusterGateEvents(agg.turnBacks), tracks: [...agg.tracksByProp.values()],
  }));
}

async function persistCommunityTracks(trx, memberIds, existingGates, tracks, stats) {
  const usableEntries = existingGates.filter((g) => g.entry_ok && g.access_kind !== 'resident_only');
  for (const tr of tracks) {
    // Match the 50m gate-move invalidation threshold so moved gates cannot re-attach obsolete tracks.
    const gate = usableEntries.find((g) => haversineMeters(Number(g.lat), Number(g.lng), tr.entryLat, tr.entryLng) <= TRACK_GATE_MATCH_M);
    if (!gate) continue;
    const prop = await trx('customer_properties').where({ id: tr.propertyId, active: true }).forShare()
      .first('id', 'address_key', 'neighborhood_id');
    if (!prop || prop.address_key !== tr.addressKey || !memberIds.includes(prop.neighborhood_id)) continue;
    const existing = await trx('property_gate_tracks').where({ property_id: tr.propertyId }).forUpdate().first('*');
    const sameAddr = Boolean(existing && existing.address_key === prop.address_key);
    if (sameAddr && existing.track_source !== 'bouncie') continue;
    const payload = {
      property_id: tr.propertyId, address_key: prop.address_key, entry_gate_id: gate.id,
      exit_gate_id: sameAddr ? existing.exit_gate_id : null,
      inside_track: JSON.stringify(tr.pts), track_source: 'bouncie', recorded_at: new Date(tr.ms), updated_at: trx.fn.now(),
    };
    if (existing) await trx('property_gate_tracks').where({ id: existing.id }).update(payload);
    else await trx('property_gate_tracks').insert(payload);
    stats.tracksSaved += 1;
  }
}

const near = (a, b) => haversineMeters(Number(a.lat), Number(a.lng), Number(b.lat), Number(b.lng)) <= MERGE_RADIUS_M;

// What proves a neighborhood is gated, or null: a code or confirmed entry on file (never a customer's unreviewed note), or an
// entrance a person saved or answered. A van's stop is no proof: it can be traffic or a phone call (owner 2027-01-02).
async function gatedProof(trx, memberIds, existingGates) {
  if (existingGates.some((g) => g.source !== 'bouncie' || g.verified_by)) return 'saved entrance';
  const access = await trx('neighborhood_access').whereIn('neighborhood_id', memberIds).whereNot('status', 'retired').whereNot('access_type', 'open')
    .where((q) => q.where('status', 'active').orWhereNotNull('code')).first('id');
  return access ? 'code or entry on file' : null;
}

const scanNote = (trx, hoodId, gate, outcome, note, at) => trx('gate_observations').insert({
  community_gate_id: gate.id, neighborhood_id: hoodId, direction: 'entry', outcome, dwell_sec: gate.median_dwell_sec,
  lat: gate.lat, lng: gate.lng, note, observed_at: at || trx.fn.now(),
});

// Live by the scan alone: no person verified it.
const scanLive = (g) => g.status === 'verified' && g.source === 'bouncie' && !g.verified_by;

async function upsertCandidate(trx, ctx, c) {
  const { hood, existingGates, stats } = ctx;
  const live = ctx.auto && c.entryOk && c.cleanEntries >= 1 && !ctx.turnBacks.some((t) => near(t, c));
  const verified = live ? { status: 'verified', verified_at: trx.fn.now() } : {};
  const seen = { observed_days: c.observedDays, median_dwell_sec: c.medianDwellSec, last_observed_at: c.lastObservedAt };
  const shape = { lat: c.lat, lng: c.lng, entry_ok: c.entryOk, exit_ok: c.exitOk, access_kind: c.accessKind, approach_bearing: c.approachBearing };
  const match = existingGates.find((g) => near(g, c));
  if (!match) {
    const [ins] = await trx('community_gates').insert({ neighborhood_id: hood.id, label: c.label, status: 'observed', source: 'bouncie', ...shape, ...seen, ...verified }).returning('*');
    existingGates.push(ins); stats.gatesInserted += 1;
    if (live) { await scanNote(trx, hood.id, ins, 'crossed', 'Scan: live after a clean entry', c.lastCleanAt); stats.gatesVerified += 1; }
    return;
  }
  const protectedGate = PROTECTED_STATUSES.has(match.status) || match.source !== 'bouncie';
  const days = Math.max(Number(match.observed_days || 0), c.observedDays);
  const patch = protectedGate
    ? { observed_days: days, median_dwell_sec: match.median_dwell_sec ?? c.medianDwellSec, last_observed_at: c.lastObservedAt, updated_at: trx.fn.now() }
    : { ...shape, ...seen, ...verified, observed_days: days, updated_at: trx.fn.now() };
  const [upd] = await trx('community_gates').where({ id: match.id }).update(patch).returning('*');
  if (!protectedGate && haversineMeters(Number(match.lat), Number(match.lng), Number(upd.lat), Number(upd.lng)) > TRACK_GATE_MATCH_M) {
    await trx('property_gate_tracks').where({ entry_gate_id: match.id }).update({ entry_gate_id: null, updated_at: trx.fn.now() });
    await trx('property_gate_tracks').where({ exit_gate_id: match.id }).update({ exit_gate_id: null, updated_at: trx.fn.now() });
  }
  Object.assign(match, upd); stats.gatesUpdated += 1;
  if (live && !protectedGate) { await scanNote(trx, hood.id, upd, 'crossed', 'Scan: live after a clean entry', c.lastCleanAt); stats.gatesVerified += 1; }
}

// An entrance the scan itself put live keeps learning that vans also leave through it.
async function learnExits(trx, existingGates, candidates) {
  for (const c of candidates.filter((x) => x.exitOk)) {
    const gate = existingGates.find((g) => near(g, c) && scanLive(g) && !g.exit_ok);
    if (gate) Object.assign(gate, (await trx('community_gates').where({ id: gate.id }).update({ exit_ok: true, updated_at: trx.fn.now() }).returning('*'))[0]);
  }
}

// A turn-back with no entrance on file within reach becomes a resident gate nobody is sent to. At an entrance
// the scan itself put live (no person verified it), it pauses that entrance for the office.
async function persistTurnBacks(trx, { hood, existingGates, stats, turnBacks }) {
  for (const t of turnBacks) {
    const hit = existingGates.find((g) => near(g, t));
    if (hit && scanLive(hit)) {
      const [paused] = await trx('community_gates').where({ id: hit.id }).update({ status: 'disputed', verified_at: null, updated_at: trx.fn.now() }).returning('*');
      Object.assign(hit, paused); stats.gatesPaused += 1;
      await scanNote(trx, hood.id, hit, 'other', 'Scan: the van turned back here after it went live', t.lastObservedAt);
    }
    if (hit) continue;
    const [ins] = await trx('community_gates').insert({
      neighborhood_id: hood.id, label: 'Resident gate', entry_ok: false, exit_ok: false, status: 'restricted', access_kind: 'resident_only',
      lat: t.lat, lng: t.lng, approach_bearing: t.approachBearing, source: 'bouncie', observed_days: t.observedDays, last_observed_at: t.lastObservedAt,
    }).returning('*');
    existingGates.push(ins); stats.gatesBlocked += 1;
    await scanNote(trx, hood.id, ins, 'resident_only', 'Scan: the van turned back here', t.lastObservedAt);
  }
}

async function persistCommunityPlan(trx, plan, stats) {
  const hood = await trx('neighborhoods').where({ id: plan.rootId, active: true }).whereNull('merged_into_id').forUpdate().first('id');
  if (!hood) return;
  const { memberIds } = await loadCanonicalFamilies(trx, [hood.id]);
  const existingGates = await trx('community_gates').whereIn('neighborhood_id', memberIds).forUpdate().select('*');
  const auto = (stats.dry || entranceAutoScanLive()) && await gatedProof(trx, memberIds, existingGates);
  const ctx = { hood, existingGates, stats, auto, turnBacks: auto ? plan.turnBacks : [] };
  for (const c of plan.candidates) await upsertCandidate(trx, ctx, c);
  await learnExits(trx, existingGates, plan.candidates);
  await persistTurnBacks(trx, ctx);
  await persistCommunityTracks(trx, memberIds, existingGates, plan.tracks, stats);
  return auto;
}

// One neighborhood's share of the scan's counts, for the dry run's log line.
async function persistCounted(trx, plan, stats) {
  const before = [stats.gatesVerified, stats.gatesBlocked, stats.gatesPaused];
  const proof = await persistCommunityPlan(trx, plan, stats);
  const [live, resident, paused] = [stats.gatesVerified, stats.gatesBlocked, stats.gatesPaused].map((n, i) => n - before[i]);
  if (live + resident + paused > 0) stats.would.push({ name: plan.name, live, resident, paused, proof });
}

const DRY_RUN_OVER = new Error('dry run over');

// `dry`: run with the rules on inside a transaction that is rolled back, so nothing is saved and `would` says what it would do.
async function mineCommunityGates(conn, { lookbackDays = 210, dryRun = true, neighborhoodId = null, dry = false } = {}) {
  const days = Math.max(7, Math.min(365, Number.isFinite(Number(lookbackDays)) ? Math.trunc(Number(lookbackDays)) : 210));
  const minDate = addDateOnlyDays(etDateString(), -days);
  let targetRootId = null;
  if (neighborhoodId) {
    const { rootByNb } = await loadCanonicalFamilies(conn, [neighborhoodId]);
    targetRootId = rootByNb.get(neighborhoodId) || neighborhoodId;
  }
  const legs = await loadAnchoredLegs(conn, minDate);
  if (!legs.length) return { dryRun, lookbackDays: days, busy: false, tripsScanned: 0, legsScanned: 0, communitiesAnalyzed: 0, gatesInserted: 0, gatesUpdated: 0, gatesVerified: 0, gatesBlocked: 0, gatesPaused: 0, tracksSaved: 0, would: [], candidates: [] };
  const minMs = legs[0].arrMs - 4 * 3600000;
  const maxMs = Math.max(...legs.map((l) => l.depMs || l.arrMs)) + 12 * 3600000;
  const allTrips = await loadDedupedTrips(conn, minMs, maxMs);
  const legWindows = buildLegWindows(legs, allTrips);
  const plans = analyzeCommunities(legWindows, buildPublicRoadClassifier(allTrips, legWindows), targetRootId);
  const stats = { gatesInserted: 0, gatesUpdated: 0, gatesVerified: 0, gatesBlocked: 0, gatesPaused: 0, tracksSaved: 0, busy: false, dry, would: [] };
  if ((dry || !dryRun) && plans.length) {
    await conn.transaction(async (trx) => {
      await trx.raw("SET LOCAL lock_timeout = '500ms'");
      const lock = await trx.raw('SELECT pg_try_advisory_xact_lock(?, ?) AS ok', [MINE_LOCK_A, MINE_LOCK_B]);
      if (!lock.rows?.[0]?.ok) { stats.busy = true; return; }
      for (const plan of plans) await persistCounted(trx, plan, stats);
      if (dry) throw DRY_RUN_OVER;
    }).catch((err) => { if (err !== DRY_RUN_OVER) throw err; });
  }
  return {
    dryRun, lookbackDays: days, busy: stats.busy, tripsScanned: allTrips.length, legsScanned: legs.length,
    communitiesAnalyzed: plans.length, gatesInserted: stats.gatesInserted, gatesUpdated: stats.gatesUpdated,
    gatesVerified: stats.gatesVerified, gatesBlocked: stats.gatesBlocked, gatesPaused: stats.gatesPaused, tracksSaved: stats.tracksSaved,
    would: stats.would,
    candidates: plans.map((p) => ({ neighborhoodId: p.rootId, name: p.name, gateCount: p.candidates.length, trackCount: p.tracks.length })),
  };
}

// Called at the end of the 1:40 AM trip link (trip-link.js), right after the night's legs are written. Never throws.
async function runNightlyGateScan(conn, log) {
  const dry = entranceAutoScanDry();
  if (!dry && !entranceAutoScanLive()) return null;
  try {
    const out = await mineCommunityGates(conn, { dryRun: dry, dry });
    if (dry) log.info(`[gate-scan] dry run, nothing saved: ${out.would.map((w) => `${w.name} ${w.live} live ${w.resident} resident ${w.paused} paused (${w.proof})`).join('; ') || 'no change'}`);
    log.info(`[gate-scan] ${out.communitiesAnalyzed} neighborhood(s): ${out.gatesVerified} live, ${out.gatesBlocked} resident, ${out.gatesPaused} paused, ${out.gatesInserted} new`);
    return out;
  } catch (err) {
    log.error(`[gate-scan] nightly scan failed (${err.code || err.name || 'error'})`);
    return null;
  }
}

module.exports = {
  mineCommunityGates, runNightlyGateScan, pickTurnBack, buildPublicRoadClassifier, clusterGateEvents, mergeEntryExitClusters, findExclusiveDwells, pickCorridorEvent,
};
