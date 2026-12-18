'use strict';
// Pure timing, arrival-history, and push-freshness helpers for no-show-detector.js (no DB imports at module scope).
const { etDateString, etParts, parseETDateTime } = require('../utils/datetime-et');

const ASSIGNED_STAGE1_MINUTES = 105; // 15 min left in 2h window (owner 2026-12-18)
const UNASSIGNED_STAGE1_MINUTES = 45; // preserved for unassigned office escalation
const PUSH_FRESHNESS_MS = 60 * 60000;
const instant = (v) => (v == null ? NaN : new Date(v).getTime());
const stage1MinutesFor = (hasAssignableTech) => (hasAssignableTech ? ASSIGNED_STAGE1_MINUTES : UNASSIGNED_STAGE1_MINUTES);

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
function isFreshTrackingPush(live, now = new Date()) {
  const nowMs = instant(now); const dueMs = instant(live?.due_at);
  if (!live || !Number.isFinite(nowMs) || !Number.isFinite(dueMs)) return false;
  const age = nowMs - dueMs;
  if (age < 0 || age >= PUSH_FRESHNESS_MS) return false;
  if (live.stage !== 1) return true;
  const endMs = instant(live.promised_window?.end_at);
  return Number.isFinite(endMs) && nowMs < endMs;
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
  return trx('technicians').where({ id: technicianId }).first('id', 'name', 'employment_status', 'field_dispatchable');
}
module.exports = { ASSIGNED_STAGE1_MINUTES, UNASSIGNED_STAGE1_MINUTES, PUSH_FRESHNESS_MS, stage1MinutesFor, formatETClock, standingWindowFloor, hasHistoricalArrival, isFreshTrackingPush, loadArrivalHistory, loadAssignableTechIds, loadRecipientTech };
