'use strict';

const { toDateStr } = require('./dates');
const { isRecurringFirstVisit } = require('./eligibility');
const { SIGNUP_CONFIRMATION_TEMPLATE_KEYS, DELIVERED_EMAIL_STATUSES } = require('./told-visits');

function fmtDate(val) {
  return toDateStr(val) || '?';
}

function customerLabel(row) {
  const name = [row?.first_name, row?.last_name].filter(Boolean).join(' ').trim() || 'Unknown customer';
  return row?.city ? `${name} (${row.city})` : name;
}

async function loadPriorSignupEmailVisitIds(conn, rootItems, beforeAt) {
  const visitIds = [...new Set((rootItems || []).map((r) => r.scheduled_service_id || r.id).filter(Boolean).map(String))];
  if (!visitIds.length) return new Set();
  const query = conn('scheduled_services as sv')
    .join('email_messages as em', function joinPriorSignupEmail() {
      this.on(conn.raw("split_part(em.idempotency_key, ':', 2) = sv.source_estimate_id::text"));
    })
    .whereIn('sv.id', visitIds)
    .whereNull('sv.recurring_parent_id')
    .whereNotNull('sv.source_estimate_id')
    .whereIn('em.template_key', SIGNUP_CONFIRMATION_TEMPLATE_KEYS)
    .whereIn('em.status', DELIVERED_EMAIL_STATUSES)
    .whereNotNull('em.sent_at')
    .whereRaw("NULLIF(BTRIM(COALESCE(em.payload_snapshot->>'appointment_line', '')), '') IS NOT NULL");
  if (beforeAt) {
    query
      .where('em.sent_at', '<=', beforeAt)
      .whereRaw('(sv.date_exception_at IS NULL OR sv.date_exception_at <= em.sent_at OR sv.date_exception_at >= ?)', [beforeAt])
      .whereRaw(`NOT EXISTS (
        SELECT 1 FROM reschedule_log rl
        WHERE rl.scheduled_service_id = sv.id
          AND rl.new_date IS NOT NULL
          AND rl.created_at > em.sent_at
          AND rl.created_at < ?
          AND (rl.original_date IS DISTINCT FROM rl.new_date OR rl.original_window IS DISTINCT FROM rl.new_window)
      )`, [beforeAt]);
  }
  const rows = await query.select('sv.id as visit_id');
  return new Set((rows || []).map((r) => String(r.visit_id)).filter(Boolean));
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

async function detectProtectedMoves(conn, items, sourceLabel, beforeAt) {
  const roots = (items || []).filter((r) => r && r.recurring_parent_id == null && r.source_estimate_id);
  const signupVisitIds = await loadPriorSignupEmailVisitIds(conn, roots, beforeAt);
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
