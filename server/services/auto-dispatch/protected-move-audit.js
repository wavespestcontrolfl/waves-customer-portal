'use strict';

const { toDateStr } = require('./dates');
const { isRecurringFirstVisit, placementSql } = require('./eligibility');
const {
  SIGNUP_CONFIRMATION_TEMPLATE_KEYS,
  DELIVERED_EMAIL_STATUSES,
  signupEmailMatchesVisitSlot,
  resolveSignupEmailEffectiveMs,
} = require('./told-visits');

const OWN_RESCHEDULE_SLACK_BEFORE_MS = 60 * 1000;
const OWN_RESCHEDULE_SLACK_AFTER_MS = 5 * 1000;

function fmtDate(val) {
  return toDateStr(val) || '?';
}

function customerLabel(row) {
  const name = [row?.first_name, row?.last_name].filter(Boolean).join(' ').trim() || 'Unknown customer';
  return row?.city ? `${name} (${row.city})` : name;
}

function toMs(value) {
  if (value == null) return NaN;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : NaN;
}

function moveCutoffMs(item, fallbackBeforeAt) {
  const own = toMs(item?.pre_move_at);
  if (Number.isFinite(own)) return own;
  return toMs(fallbackBeforeAt);
}

function normStart(windowVal) {
  const raw = String(windowVal || '').split('-')[0].trim();
  return raw ? raw.slice(0, 5) : null;
}

function matchesMoveSource(rl, moveSource) {
  if (!moveSource) return true;
  if (moveSource === 'auto_dispatch') return rl.reason_code === 'auto_dispatch';
  if (moveSource === 'auto_dispatch_repack') return rl.reason_code === 'auto_dispatch_repack';
  if (moveSource === 'day_replan') return rl.initiated_by === 'day_replan' || rl.reason_code === 'day_replan';
  return false;
}

function isOwnMoveReschedule(rl, item, cutoffMs) {
  if (item.reschedule_log_id != null) return String(rl.id) === String(item.reschedule_log_id);
  const rlMs = toMs(rl.created_at);
  if (!(rlMs <= cutoffMs + OWN_RESCHEDULE_SLACK_AFTER_MS && cutoffMs - rlMs <= OWN_RESCHEDULE_SLACK_BEFORE_MS)) {
    return false;
  }
  if (!matchesMoveSource(rl, item.move_source)) return false;
  if (toDateStr(rl.original_date) !== toDateStr(item.old_scheduled_date)) return false;
  if (toDateStr(rl.new_date) !== toDateStr(item.new_scheduled_date)) return false;
  const itemStart = normStart(item.old_window_start);
  const rlStart = normStart(rl.original_window);
  return !itemStart || !rlStart || itemStart === rlStart;
}

async function loadRootSignupEmailRows(conn, visitIds) {
  if (!visitIds.length) return [];
  const rows = await conn('scheduled_services as sv')
    .join('email_messages as em', function joinPriorSignupEmail() {
      this.on(conn.raw("split_part(em.idempotency_key, ':', 2) = sv.source_estimate_id::text"));
    })
    .leftJoin('email_messages as rec', function joinRecoveryEmail() {
      this.on(conn.raw("rec.idempotency_key = 'bounce_recovery:' || em.id::text"));
    })
    .whereIn('sv.id', visitIds)
    .whereNull('sv.recurring_parent_id')
    .whereNotNull('sv.source_estimate_id')
    .whereIn('em.template_key', SIGNUP_CONFIRMATION_TEMPLATE_KEYS)
    .where(function origOrRecovered() {
      this.where(function origDelivered() {
        this.whereIn('em.status', DELIVERED_EMAIL_STATUSES).whereRaw('COALESCE(em.sent_at, em.delivered_at) IS NOT NULL');
      }).orWhere(function recDelivered() {
        this.whereIn('rec.status', DELIVERED_EMAIL_STATUSES).whereRaw('COALESCE(rec.sent_at, rec.delivered_at) IS NOT NULL');
      });
    })
    .whereRaw("NULLIF(BTRIM(COALESCE(em.payload_snapshot->>'appointment_line', '')), '') IS NOT NULL")
    .select(
      'sv.id as visit_id',
      'sv.date_exception_at',
      'em.status',
      'em.sent_at',
      'em.delivered_at',
      'rec.status as recovery_status',
      'rec.sent_at as recovery_sent_at',
      'rec.delivered_at as recovery_delivered_at',
      conn.raw("em.payload_snapshot->>'appointment_line' as appointment_line"),
    );
  return rows || [];
}

async function loadPlacementReschedules(conn, visitIds) {
  if (!visitIds.length) return [];
  const rows = await conn('reschedule_log as rl')
    .whereIn('rl.scheduled_service_id', visitIds)
    .whereNotNull('rl.new_date')
    .whereRaw(placementSql('rl.'))
    .select(
      'rl.id',
      'rl.scheduled_service_id as visit_id',
      'rl.created_at',
      'rl.original_date',
      'rl.new_date',
      'rl.original_window',
      'rl.reason_code',
      'rl.initiated_by',
    );
  return rows || [];
}

async function loadRepackNeighborMoves(conn, earliestStart, dayEnd = null) {
  if (!earliestStart) return [];
  const q = conn('reschedule_log as rl')
    .leftJoin('scheduled_services as ss', 'ss.id', 'rl.scheduled_service_id')
    .leftJoin('customers as c', 'c.id', 'rl.customer_id')
    .where('rl.created_at', '>=', earliestStart)
    .where('rl.reason_code', 'auto_dispatch_repack');
  if (dayEnd) q.where('rl.created_at', '<', dayEnd);
  const rows = await q.select(
    'rl.id as reschedule_log_id',
    'rl.scheduled_service_id',
    'rl.original_date as old_scheduled_date',
    'rl.new_date as new_scheduled_date',
    'rl.original_window',
    'rl.created_at as pre_move_at',
    'ss.is_recurring',
    'ss.recurring_parent_id',
    'ss.source_estimate_id',
    'c.first_name',
    'c.last_name',
    'c.city',
  );
  return (rows || []).map((r) => ({
    ...r,
    old_window_start: normStart(r.original_window),
    move_source: 'auto_dispatch_repack',
    source_label: 'Auto-dispatch repack',
  }));
}

function emailProtectedMoveAtCutoff(em, item, cutoffMs, reschedules) {
  const cutoffDate = Number.isFinite(cutoffMs) ? new Date(cutoffMs) : new Date(8.64e15);
  const sentMs = resolveSignupEmailEffectiveMs(em, cutoffDate, { includeInFlight: false });
  if (!Number.isFinite(sentMs)) return false;
  if (em.appointment_line != null && !signupEmailMatchesVisitSlot(
    em.appointment_line,
    item.old_scheduled_date || item.service_date,
    item.old_window_start || null,
  )) return false;
  const exMs = toMs(em.date_exception_at);
  if (Number.isFinite(exMs) && exMs > sentMs && (!Number.isFinite(cutoffMs) || exMs <= cutoffMs)) return false;
  return !reschedules.some((rl) => {
    if (isOwnMoveReschedule(rl, item, cutoffMs)) return false;
    const rlMs = toMs(rl.created_at);
    return Number.isFinite(rlMs) && rlMs > sentMs && (!Number.isFinite(cutoffMs) || rlMs <= cutoffMs);
  });
}

function groupByVisitId(rows) {
  const map = new Map();
  for (const r of rows || []) {
    if (r?.visit_id == null) continue;
    const key = String(r.visit_id);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(r);
  }
  return map;
}

async function loadPriorSignupEmailProtectedItems(conn, rootItems, fallbackBeforeAt) {
  const visitIds = [...new Set((rootItems || []).map((r) => r.scheduled_service_id || r.id).filter(Boolean).map(String))];
  if (!visitIds.length) return new Set();
  const emailRows = await loadRootSignupEmailRows(conn, visitIds);
  if (!emailRows.length) return new Set();
  const matchedIds = [...new Set(emailRows.map((r) => String(r.visit_id)))];
  const rescheduleRows = await loadPlacementReschedules(conn, matchedIds);
  const emailsByVisit = groupByVisitId(emailRows);
  const reschedulesByVisit = groupByVisitId(rescheduleRows);

  const protectedItems = new Set();
  for (const item of rootItems || []) {
    const id = String(item.scheduled_service_id || item.id || '');
    if (!id) continue;
    const emails = emailsByVisit.get(id) || [];
    if (!emails.length) continue;
    const cutoffMs = moveCutoffMs(item, fallbackBeforeAt);
    const reschedules = reschedulesByVisit.get(id) || [];
    if (emails.some((em) => emailProtectedMoveAtCutoff(em, item, cutoffMs, reschedules))) {
      protectedItems.add(item);
    }
  }
  return protectedItems;
}

function protectedMoveEntry(r, protectedItems, sourceLabel) {
  const firstVisit = isRecurringFirstVisit(r);
  const signupEmailed = r != null && r.recurring_parent_id == null && protectedItems.has(r);
  if (!firstVisit && !signupEmailed) return null;
  const reason = firstVisit && signupEmailed
    ? 'recurring first visit with a delivered signup confirmation email'
    : (firstVisit ? 'recurring first visit' : 'visit with a delivered signup confirmation email');
  return {
    source: r.source_label || sourceLabel,
    customer: customerLabel(r),
    fromDate: fmtDate(r.old_scheduled_date || r.service_date),
    toDate: fmtDate(r.new_scheduled_date || r.service_date),
    reason,
  };
}

async function detectProtectedMoves(conn, items, sourceLabel, fallbackBeforeAt) {
  const roots = (items || []).filter((r) => r && r.recurring_parent_id == null && r.source_estimate_id);
  const protectedItems = await loadPriorSignupEmailProtectedItems(conn, roots, fallbackBeforeAt);
  return (items || []).map((r) => protectedMoveEntry(r, protectedItems, sourceLabel)).filter(Boolean);
}

function buildProtectedMoveIssues(protectedMoves = []) {
  return (protectedMoves || []).map((pm) => {
    const span = pm.fromDate && pm.toDate && pm.fromDate !== pm.toDate
      ? `${pm.fromDate} → ${pm.toDate}`
      : (pm.fromDate || pm.toDate || '?');
    return {
      severity: 'high',
      text: `${pm.source || 'Auto-dispatch'} moved a protected ${pm.reason} for ${pm.customer} (${span}).`,
    };
  });
}

module.exports = { detectProtectedMoves, buildProtectedMoveIssues, loadRepackNeighborMoves };
