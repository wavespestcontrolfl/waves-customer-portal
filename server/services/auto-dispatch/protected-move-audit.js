'use strict';

const { toDateStr } = require('./dates');
const { isRecurringFirstVisit, placementSql } = require('./eligibility');
const {
  SIGNUP_CONFIRMATION_TEMPLATE_KEYS,
  DELIVERED_EMAIL_STATUSES,
  signupEmailMatchesVisitSlot,
} = require('./told-visits');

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

async function loadRootSignupEmailRows(conn, visitIds) {
  if (!visitIds.length) return [];
  const rows = await conn('scheduled_services as sv')
    .join('email_messages as em', function joinPriorSignupEmail() {
      this.on(conn.raw("split_part(em.idempotency_key, ':', 2) = sv.source_estimate_id::text"));
    })
    .whereIn('sv.id', visitIds)
    .whereNull('sv.recurring_parent_id')
    .whereNotNull('sv.source_estimate_id')
    .whereIn('em.template_key', SIGNUP_CONFIRMATION_TEMPLATE_KEYS)
    .whereIn('em.status', DELIVERED_EMAIL_STATUSES)
    .whereNotNull('em.sent_at')
    .whereRaw("NULLIF(BTRIM(COALESCE(em.payload_snapshot->>'appointment_line', '')), '') IS NOT NULL")
    .select(
      'sv.id as visit_id',
      'sv.date_exception_at',
      'em.sent_at',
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
    .select('rl.scheduled_service_id as visit_id', 'rl.created_at');
  return rows || [];
}

function emailProtectedMoveAtCutoff(em, item, cutoffMs, reschedules) {
  const sentMs = toMs(em.sent_at);
  if (Number.isFinite(cutoffMs) && Number.isFinite(sentMs) && sentMs > cutoffMs) return false;
  if (em.appointment_line != null && !signupEmailMatchesVisitSlot(
    em.appointment_line,
    item.old_scheduled_date || item.service_date,
    item.old_window_start || null,
  )) return false;
  const exMs = toMs(em.date_exception_at);
  if (Number.isFinite(sentMs) && Number.isFinite(exMs) && exMs > sentMs
    && (!Number.isFinite(cutoffMs) || exMs < cutoffMs)) return false;
  return !reschedules.some((rlMs) => (
    Number.isFinite(sentMs) && rlMs > sentMs && (!Number.isFinite(cutoffMs) || rlMs < cutoffMs)
  ));
}

function groupByVisitId(rows, extract) {
  const map = new Map();
  for (const r of rows || []) {
    if (r?.visit_id == null) continue;
    const key = String(r.visit_id);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(extract(r));
  }
  return map;
}

async function loadPriorSignupEmailVisitIds(conn, rootItems, fallbackBeforeAt) {
  const visitIds = [...new Set((rootItems || []).map((r) => r.scheduled_service_id || r.id).filter(Boolean).map(String))];
  if (!visitIds.length) return new Set();
  const emailRows = await loadRootSignupEmailRows(conn, visitIds);
  if (!emailRows.length) return new Set();
  const matchedIds = [...new Set(emailRows.map((r) => String(r.visit_id)))];
  const rescheduleRows = await loadPlacementReschedules(conn, matchedIds);
  const emailsByVisit = groupByVisitId(emailRows, (r) => r);
  const reschedulesByVisit = groupByVisitId(rescheduleRows, (r) => toMs(r.created_at));

  const protectedIds = new Set();
  for (const item of rootItems || []) {
    const id = String(item.scheduled_service_id || item.id || '');
    if (!id) continue;
    const emails = emailsByVisit.get(id) || [];
    if (!emails.length) continue;
    const cutoffMs = moveCutoffMs(item, fallbackBeforeAt);
    const reschedules = (reschedulesByVisit.get(id) || []).filter(Number.isFinite);
    if (emails.some((em) => emailProtectedMoveAtCutoff(em, item, cutoffMs, reschedules))) {
      protectedIds.add(id);
    }
  }
  return protectedIds;
}

function protectedMoveEntry(r, signupVisitIds, sourceLabel) {
  const firstVisit = isRecurringFirstVisit(r);
  const id = r && (r.scheduled_service_id || r.id);
  const signupEmailed = r != null && r.recurring_parent_id == null && id != null && signupVisitIds.has(String(id));
  if (!firstVisit && !signupEmailed) return null;
  const reason = firstVisit && signupEmailed
    ? 'recurring first visit with a delivered signup confirmation email'
    : (firstVisit ? 'recurring first visit' : 'visit with a delivered signup confirmation email');
  return {
    source: sourceLabel,
    customer: customerLabel(r),
    fromDate: fmtDate(r.old_scheduled_date || r.service_date),
    toDate: fmtDate(r.new_scheduled_date || r.service_date),
    reason,
  };
}

async function detectProtectedMoves(conn, items, sourceLabel, fallbackBeforeAt) {
  const roots = (items || []).filter((r) => r && r.recurring_parent_id == null && r.source_estimate_id);
  const signupVisitIds = await loadPriorSignupEmailVisitIds(conn, roots, fallbackBeforeAt);
  return (items || []).map((r) => protectedMoveEntry(r, signupVisitIds, sourceLabel)).filter(Boolean);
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

module.exports = { detectProtectedMoves, buildProtectedMoveIssues };
