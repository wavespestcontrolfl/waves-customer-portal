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
    ? `${firstName} is behind schedule this ${period}. Open the dispatch board to check overdue stops.`
    : `A technician is behind schedule this ${period}. Open the dispatch board to check overdue stops.`;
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
module.exports = { ASSIGNED_STAGE1_MINUTES, UNASSIGNED_STAGE1_MINUTES, PUSH_FRESHNESS_MS, stage1MinutesFor, formatETClock, standingWindowFloor, hasHistoricalArrival, isFreshTrackingPush, loadArrivalHistory, loadAssignableTechIds, loadRecipientTech, isOwnerTechnician, lateStretchFor, stretchAlertBell, officeTrackingBell, reconcileStretchBells };
