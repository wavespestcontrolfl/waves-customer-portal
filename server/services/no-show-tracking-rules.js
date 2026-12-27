'use strict';
// Timing, drive-time and arrival-history helpers for no-show-detector.js (no DB imports at module scope).
const { etDateString, etParts, parseETDateTime } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { ARRIVAL_WINDOW_MINUTES } = require('../utils/sms-time-format');

const ASSIGNED_STAGE1_MINUTES = 105; // used when the drive time is unknown: 15 min left in the 2h window
const UNASSIGNED_STAGE1_MINUTES = 45; // preserved for unassigned office escalation
// The sweep runs every 5 minutes: alert on its last run at or before the
// leave-by time (4 = any minute since the run before it), never after it.
const SWEEP_LEAD_MINUTES = 4;
// A parked truck sends no new position, so its last one stands for a day.
const TRUCK_POSITION_MAX_AGE_MS = 24 * 3600000;
// Explicit human admin reschedules (owner ruling 2026-12-20). Excludes automated
// moves (auto_dispatch, day_replan, system) and tech self-moves ('tech').
const ADMIN_RESCHEDULE_INITIATORS = Object.freeze(['admin', 'admin_ib', 'admin_bulk']);
const ACTIVE_TRACKING_STATUSES = new Set(['pending', 'confirmed', 'en_route', 'on_site']);
const instant = (v) => (v == null ? NaN : new Date(v).getTime());
// Minutes into the promised window at which stage 1 is due. With a drive time
// (owner 2026-12-23), an assigned tech's is the window's end less that drive.
function stage1MinutesFor(hasAssignableTech, driveMinutes = null) {
  if (!hasAssignableTech) return UNASSIGNED_STAGE1_MINUTES;
  if (driveMinutes == null) return ASSIGNED_STAGE1_MINUTES;
  return Math.max(0, ARRIVAL_WINDOW_MINUTES - driveMinutes - SWEEP_LEAD_MINUTES);
}

function formatETClock(ms) {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return null;
  const { hour, minute } = etParts(d);
  return `${hour % 12 || 12}${minute > 0 ? `:${String(minute).padStart(2, '0')}` : ''} ${hour < 12 ? 'AM' : 'PM'}`;
}
function earliestSameWindowMs(promise, promiseEvents, start, communicatedMs, nowMs) {
  if (!Array.isArray(promiseEvents) || !promiseEvents.length || !Number.isFinite(communicatedMs)) return communicatedMs;
  const relevant = promise?.grouped ? promiseEvents : promiseEvents.filter((ev) => ev?.grouped || String(ev?.visit_id || '') === String(promise?.visit_id || ''));
  const byTime = new Map();
  for (const ev of relevant) {
    const at = instant(ev?.communicated_at);
    if (!Number.isFinite(at) || at > communicatedMs || at > nowMs) continue;
    if (!byTime.has(at)) byTime.set(at, []);
    byTime.get(at).push(ev);
  }
  let standingMs = communicatedMs;
  for (const at of [...byTime.keys()].sort((a, b) => b - a)) {
    if (!byTime.get(at).some((ev) => instant(ev.start_at) === start && ev.withdrawn !== true)) break;
    standingMs = at;
  }
  return standingMs;
}
function standingWindowFloor({ promise, promiseEvents = [], start, nowMs }) {
  const dayStart = parseETDateTime(`${etDateString(new Date(start))}T00:00`).getTime();
  const standingMs = earliestSameWindowMs(promise, promiseEvents, start, instant(promise?.communicated_at), nowMs);
  return Number.isFinite(standingMs) ? Math.max(dayStart, standingMs) : dayStart;
}
function hasHistoricalArrival({ arrivalTimestamps = [], floorMs, nowMs }) {
  return arrivalTimestamps.some((stamp) => { const at = instant(stamp); return Number.isFinite(at) && at >= floorMs && at <= nowMs; });
}
// Drive minutes from each visit's assigned truck, where it is now, to the
// visit: the schedule's own straight-line estimate, no paid routing call. A
// visit without a recent truck position or a pin is left out (unknown).
async function loadDriveMinutes(conn, visitIds, { now = new Date(), maxAgeMs = TRUCK_POSITION_MAX_AGE_MS } = {}) {
  const map = new Map();
  if (!visitIds.length) return map;
  const { resolveLiveEtaDestination } = require('./live-eta-destination');
  const { driveMin } = require('./auto-dispatch/geo');
  const rows = await conn('scheduled_services as s')
    .join('customers as c', 'c.id', 's.customer_id')
    .join('technicians as t', 't.id', 's.technician_id')
    .join('tech_status as ts', 'ts.tech_id', 't.id')
    .whereIn('s.id', visitIds)
    .whereBetween('ts.location_updated_at', [new Date(now.getTime() - maxAgeMs), now])
    // A position from before the tech's tracker was changed is another truck's.
    .whereRaw('(t.bouncie_imei_changed_at IS NULL OR ts.location_updated_at >= t.bouncie_imei_changed_at)')
    .select('s.id', 's.lat as service_lat', 's.lng as service_lng', 's.service_address_line1', 's.service_address_city', 's.service_address_zip',
      'c.address_line1', 'c.city', 'c.zip', 'c.latitude', 'c.longitude', 'ts.lat as truck_lat', 'ts.lng as truck_lng');
  for (const row of rows) {
    const stop = resolveLiveEtaDestination(row, row);
    // A null or 0/0 pin is no place.
    const located = [stop.lat, stop.lng, row.truck_lat, row.truck_lng].every((v) => Number(v));
    if (located) map.set(String(row.id), driveMin({ lat: row.truck_lat, lng: row.truck_lng }, stop));
  }
  return map;
}
async function loadArrivalHistory(conn, visitIds, { now = new Date() } = {}) {
  if (!visitIds.length) return new Map();
  const rows = await conn('job_status_history').whereIn('job_id', visitIds).where('to_status', 'on_site').where('transitioned_at', '<=', now).select('job_id', 'transitioned_at');
  const map = new Map();
  for (const row of rows) {
    const key = String(row.job_id);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(row.transitioned_at);
  }
  return map;
}
async function loadAdminReschedules(conn, visitIds, { now = new Date() } = {}) {
  const ids = [...new Set((visitIds || []).filter(Boolean).map(String))];
  if (!ids.length) return new Map();
  const rows = await conn('reschedule_log')
    .whereIn('scheduled_service_id', ids)
    .whereIn('initiated_by', ADMIN_RESCHEDULE_INITIATORS)
    .whereNotNull('new_date')
    .whereRaw('(new_date IS DISTINCT FROM original_date OR new_window IS DISTINCT FROM original_window)')
    .where('created_at', '<=', now)
    .orderBy('created_at', 'desc')
    .select('id', 'scheduled_service_id', 'created_at', 'original_date', 'new_date', 'original_window', 'new_window');
  const latest = new Map();
  for (const row of rows) {
    const key = String(row.scheduled_service_id);
    if (!latest.has(key)) latest.set(key, row);
  }
  return latest;
}
function parseWindowStartHm(value) {
  const startPart = String(value || '').trim().split('-')[0].trim().slice(0, 5);
  return /^\d{2}:\d{2}$/.test(startPart) ? startPart : null;
}
function scheduledSlotStartMs(visit) {
  const day = dateOnlyString(visit?.scheduled_date);
  const hm = parseWindowStartHm(visit?.window_start);
  if (!day || !hm) return null;
  const parsed = parseETDateTime(`${day}T${hm}`);
  return parsed instanceof Date && Number.isFinite(parsed.getTime()) ? parsed.getTime() : null;
}
// Anchor to the admin move's own recorded slot (new_date + new_window) so a
// later silent non-admin move (e.g. a technician self-move via RainOut.commit
// with notifyCustomer: false) cannot hijack the admin move to push tracking
// into the future. When an admin move logged a date change without new_window,
// fall back to the visit's window only while the visit still sits on new_date.
function adminMoveAnchorMs(move, member) {
  const day = dateOnlyString(move?.new_date);
  if (!day) return null;
  const moveHm = parseWindowStartHm(move?.new_window);
  if (moveHm) {
    const parsed = parseETDateTime(`${day}T${moveHm}`);
    return parsed instanceof Date && Number.isFinite(parsed.getTime()) ? parsed.getTime() : null;
  }
  if (dateOnlyString(member?.scheduled_date) !== day) return undefined;
  return scheduledSlotStartMs(member);
}
function latestAdminMoveAfter(member, adminReschedules, promiseAt, nowMs) {
  const move = adminReschedules.get(String(member?.id || ''));
  const moveAt = instant(move?.created_at);
  if (!Number.isFinite(moveAt) || moveAt > nowMs) return null;
  if (Number.isFinite(promiseAt) && moveAt <= promiseAt) return null;
  return move;
}
function findSupersedingAdminMove(liveMembers, adminReschedules, promiseAt, promisedStart, nowMs) {
  let latestMove = null;
  const anchorStarts = [];
  for (const member of liveMembers) {
    const move = latestAdminMoveAfter(member, adminReschedules, promiseAt, nowMs);
    if (move) {
      const anchor = adminMoveAnchorMs(move, member);
      if (anchor === undefined) return null;
      if (Number.isFinite(anchor)) anchorStarts.push(anchor);
      if (!latestMove || instant(move.created_at) > instant(latestMove.created_at)) latestMove = move;
    } else if (Number.isFinite(promisedStart) && scheduledSlotStartMs(member) === promisedStart) {
      return null;
    }
  }
  return latestMove ? { move: latestMove, anchorStart: anchorStarts.length ? Math.min(...anchorStarts) : null } : null;
}
function reanchorSinglePromise(member, cand, adminReschedules, nowMs) {
  const move = latestAdminMoveAfter(member, adminReschedules, instant(cand?.communicated_at), nowMs);
  if (!move) return cand;
  const anchor = adminMoveAnchorMs(move, member);
  const promisedStart = instant(cand?.start_at);
  if (anchor === undefined || (anchor !== null && anchor === promisedStart)) return cand;
  return {
    ...cand,
    start_at: anchor != null ? new Date(anchor).toISOString() : null,
    communicated_at: move.created_at,
    source: 'admin_reschedule',
    source_id: move.id || cand.source_id,
  };
}
function pickEarliestEffective(candidates, liveMembers, adminReschedules, nowMs) {
  const byId = new Map(liveMembers.map((m) => [String(m.id), m]));
  const resolved = candidates.map((cand) => {
    const member = byId.get(String(cand?.visit_id || ''));
    return member ? reanchorSinglePromise(member, cand, adminReschedules, nowMs) : cand;
  });
  const withStart = resolved.filter((c) => Number.isFinite(instant(c?.start_at)));
  if (withStart.length) return withStart.reduce((a, b) => (instant(a.start_at) <= instant(b.start_at) ? a : b));
  return resolved.reduce((a, b) => (instant(a?.communicated_at) >= instant(b?.communicated_at) ? a : b));
}
// Re-anchor arrival tracking to the admin move's recorded slot after an
// explicit human admin reschedule (owner 2026-12-20). Keeps told-visits /
// auto-dispatch promise reads untouched, blocks tech self-moves from hijacking
// an earlier admin move, preserves unmoved grouped siblings (including
// separately confirmed windows), and restores the original promise if moved back.
function isMultiCandidateStop(candidates, promise) {
  return Array.isArray(candidates) && candidates.length > 1 && !promise.grouped && promise.start_at != null;
}
function reanchorPromiseFromMatch(promise, match, promisedStart) {
  if (!match || (match.anchorStart !== null && match.anchorStart === promisedStart)) return promise;
  return {
    ...promise,
    start_at: match.anchorStart != null ? new Date(match.anchorStart).toISOString() : null,
    communicated_at: match.move.created_at,
    source: 'admin_reschedule',
    source_id: match.move.id || promise.source_id,
  };
}
function effectiveTrackingPromise(opts) {
  const { members, visit, promise, candidates, adminReschedules, now } = opts || {};
  if (!promise || !(adminReschedules instanceof Map) || !adminReschedules.size) return promise;
  const sourceMembers = Array.isArray(members) && members.length ? members : (visit ? [visit] : []);
  const liveMembers = sourceMembers.filter((m) => ACTIVE_TRACKING_STATUSES.has(m?.status));
  if (!liveMembers.length) return promise;
  const nowMs = instant(now || new Date());
  if (isMultiCandidateStop(candidates, promise)) {
    return pickEarliestEffective(candidates, liveMembers, adminReschedules, nowMs);
  }
  const promisedStart = instant(promise.start_at);
  const match = findSupersedingAdminMove(liveMembers, adminReschedules, instant(promise.communicated_at), promisedStart, nowMs);
  return reanchorPromiseFromMatch(promise, match, promisedStart);
}
async function loadAssignableTechIds(conn, techIds) {
  const ids = [...new Set((techIds || []).filter(Boolean).map(String))];
  if (!ids.length) return new Set();
  const rows = await conn('technicians').whereIn('id', ids).where({ employment_status: 'active', field_dispatchable: true }).select('id');
  return new Set(rows.map((r) => String(r.id)));
}
async function loadRecipientTech(trx, technicianId, assignableTechIds = null) {
  if (!technicianId) return null;
  if (assignableTechIds) {
    const ok = assignableTechIds.has(String(technicianId));
    return { id: technicianId, employment_status: ok ? 'active' : 'inactive', field_dispatchable: ok };
  }
  return trx('technicians').where({ id: technicianId }).first('id', 'name', 'email', 'role', 'employment_status', 'field_dispatchable');
}
// Matches ibFullAccess() (owner account only; any second dispatchable admin added
// to IB_FULL_ACCESS_EMAILS is intentionally muted too). Fail-open to false so
// missing role/email rings the office bell rather than silently muting Tech #2.
function isOwnerTechnician(tech) {
  if (!tech || tech.role !== 'admin') return false;
  return require('./intelligence-bar/ib-access').isFullAccessEmail(tech.email);
}
// Keyed by ET fire time (not promised_window.start_at) so stale backlogs or
// 11 AM-1 PM windows firing after noon never split into extra rings or wrong
// half-day labels. Returns null on missing techId/bad clock so callers fall back
// to the per-stop bell rather than muting a tech permanently.
function lateStretchFor(techId, now = new Date()) {
  if (!techId) return null;
  const d = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(d.getTime())) return null;
  const dateStr = etDateString(d);
  const { hour } = etParts(d);
  const session = hour < 12 ? 'am' : 'pm';
  return {
    key: `tech-late-stretch:${techId}:${dateStr}:${session}`,
    dateStr,
    session,
    label: session === 'am' ? 'morning' : 'afternoon',
  };
}
function stretchAlertBell(recipientTech, stretch) {
  const { fitAction } = require('./admin-alert-names');
  const firstName = String(recipientTech?.name || '').trim().split(/\s+/)[0] || '';
  const period = stretch?.label === 'afternoon' ? 'afternoon' : 'morning';
  const title = firstName
    ? `Schedule — ${fitAction('Schedule', firstName, [
      (n) => `${n} running late (${period})`,
      (n) => `${n} running late`,
    ])}`
    : `Schedule — tech running late (${period})`;
  const body = firstName
    ? `${firstName} is behind schedule this ${period}. Open the schedule to check overdue stops.`
    : `A technician is behind schedule this ${period}. Open the schedule to check overdue stops.`;
  const link = stretch?.dateStr
    ? `/admin/dispatch?tab=schedule&date=${encodeURIComponent(stretch.dateStr)}`
    : '/admin/dispatch';
  return { title, body, link };
}
function officeTrackingBell({ type, card, visit, live, recipient, recipientTech, alertId, stretch, trx, officeAlertBell }) {
  if (type === 'tech_late' && isOwnerTechnician(recipientTech)) return null;
  if (type === 'tech_late' && stretch) {
    const { title, body, link } = stretchAlertBell(recipientTech, stretch);
    return {
      title,
      body,
      opts: {
        dedupeKey: stretch.key,
        refreshOnDedupe: false,
        ringOnRefresh: () => false,
        trx,
        link,
        bell: true,
        metadata: { late_stretch_key: stretch.key, technician_id: recipient },
      },
    };
  }
  const { title, link } = officeAlertBell(card, visit);
  return {
    title,
    body: live.message,
    opts: {
      dedupeKey: `dispatch-alert:${alertId}`,
      trx,
      link,
      bell: true,
      metadata: {
        dispatch_alert_id: alertId,
        scheduled_service_id: card.id,
        stage: live.stage,
        ...(card.customer_id ? { customerId: card.customer_id } : {}),
      },
    },
  };
}
// Reconcile stretch bells against live unresolved no_show_detector tech_late alerts:
// close open stretch bells when 0 unresolved alerts carry their key (heals write skew
// without editing dispatch-alerts.js), and quietly reopen dispatch-auto-closed stretch
// bells (never human Done or quiet-72h) without a second ring if a later stop in the
// same half-day goes overdue. Updates notifications only; locks no visit/alert rows.
async function reconcileStretchBells(conn, { allowReopen = true } = {}) {
  const priv = require('./notification-service')?._private;
  const now = new Date();
  const resolution = 'All late stops in this stretch were resolved';
  const donePatch = priv?.doneColumns
    ? priv.doneColumns({ by: 'dispatch', resolution, keepExisting: true, at: now, conn })
    : { done_at: conn.raw('COALESCE(done_at, ?::timestamptz)', [now]), done_by: 'dispatch', resolution };
  const matchOpenAlert = (qb) => qb.select(conn.raw('1'))
    .from('dispatch_alerts as da')
    .where('da.type', 'tech_late')
    .whereNull('da.resolved_at')
    .whereRaw("da.payload->>'source' = 'no_show_detector'")
    .whereRaw("da.payload->>'late_stretch_key' = notifications.metadata->>'late_stretch_key'");
  const closed = await conn('notifications')
    .where({ recipient_type: 'admin' })
    .whereNull('done_at')
    .whereRaw("metadata->>'late_stretch_key' IS NOT NULL")
    .whereNotExists(function noOpenStretchAlert() { matchOpenAlert(this); })
    .update(donePatch);
  if (!allowReopen) return { closed: Number(closed) || 0, reopened: 0 };
  const DONE_CLEARED = priv?.DONE_CLEARED || { done_at: null, done_by: null, resolution: null };
  const reopened = await conn('notifications')
    .where({ recipient_type: 'admin', done_by: 'dispatch' })
    .whereNotNull('done_at')
    .whereRaw("metadata->>'late_stretch_key' IS NOT NULL")
    .whereExists(function hasOpenStretchAlert() { matchOpenAlert(this); })
    .update({ ...DONE_CLEARED, read_at: conn.raw('COALESCE(read_at, NOW())') });
  return { closed: Number(closed) || 0, reopened: Number(reopened) || 0 };
}
module.exports = { ASSIGNED_STAGE1_MINUTES, UNASSIGNED_STAGE1_MINUTES, ADMIN_RESCHEDULE_INITIATORS, stage1MinutesFor, formatETClock, standingWindowFloor, hasHistoricalArrival, loadDriveMinutes, loadArrivalHistory, loadAdminReschedules, scheduledSlotStartMs, effectiveTrackingPromise, loadAssignableTechIds, loadRecipientTech, isOwnerTechnician, lateStretchFor, stretchAlertBell, officeTrackingBell, reconcileStretchBells };
