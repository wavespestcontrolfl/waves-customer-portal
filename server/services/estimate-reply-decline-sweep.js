'use strict';

// Narrow email-decline auto-close sweep (owner ruling 2026-12-14, $0/mo; GATE_ESTIMATE_REPLY_AUTO_CLOSE).
// Runs in the 6 AM ET job before estimate expiration. Off = shadow audit + owner bell; live = atomic
// residential decline + open-lead lost (zero customer messages, zero refunds, preserves staff dispositions).
const db = require('../models/db');
const logger = require('./logger');
const { estimateReplyAutoCloseLive } = require('../config/feature-gates');
const { REPRICE_PENDING_ABSENT_SQL } = require('../utils/estimate-claim-sql');
const { isInternalEmailRecipient } = require('../utils/internal-email-recipients');
const { personSentFilter } = require('./email/email-customer-link');
const { hasAlignedAuth } = require('./email/inbox-hygiene');
const { domainFromAddress } = require('./email/spam-blocker');
const { isCommercialEstimateData } = require('./estimate-delivery-options');
const { SYSTEM_BOOKED_ROW_SQL } = require('./estimate-disposition');
const { isMembershipTier, resolveBillingLane } = require('./billing-lane');
const { applyOpenLeadPredicate } = require('./lead-statuses');
const { applyCustomerSmsMatch } = require('./estimate-expiry-reply-guard');
const { classifyEstimateReplyDecline, isBreakupSubjectReply, normalizeReplySubject } = require('./estimate-reply-decline');

const BREAKUP_TEMPLATE_KEY = 'estimate.engage_expiring';
const BREAKUP_SENT_STATUSES = ['sent', 'delivered', 'opened', 'clicked', 'unsubscribed'];
const CANDIDATE_PAGE_SIZE = 100;
const DIGEST_KEY = 'estimate-reply-decline';
const CONTACT_EMAIL_COLS = ['email', 'service_contact_email', 'service_contact2_email', 'service_contact3_email'];
const CUST_COLS = [...CONTACT_EMAIL_COLS, 'phone', 'monthly_rate', 'waveguard_tier', 'billing_mode', 'pipeline_stage'];
const ACTIVE_CUSTOMER_STAGES = new Set(['active_customer', 'won', 'at_risk']);
const DEPOSIT_INACTIVE = ['failed', 'cancelled', 'canceled'];
const VISIT_INACTIVE = ['cancelled', 'canceled', 'no_show'];
const RECURRING_INACTIVE = [...VISIT_INACTIVE, 'completed', 'skipped'];
const EMAIL_COLS = ['id', 'from_address', 'subject', 'body_text', 'body_html', 'snippet', 'classification', 'authentication_results', 'list_unsubscribe', 'received_at'];
const LINKAGE_VALID_SQL = "COALESCE(estimate_data->'estimatorEngine'->>'linkage_invalidated_at', '') = '' AND COALESCE(estimate_data->'estimatorEngine'->>'invalidation_pending_at', '') = ''";
const parseJsonObject = (raw) => (!raw ? {} : (typeof raw === 'object' ? raw : (() => { try { return JSON.parse(String(raw)) || {}; } catch { return {}; } })()));
const isCommercialEstimate = (est) => String(est?.category || '').trim().toUpperCase() === 'COMMERCIAL' || isCommercialEstimateData(parseJsonObject(est?.estimate_data));
const hasLinkageMarker = (d) => Boolean(d?.estimatorEngine?.linkage_invalidated_at || d?.estimatorEngine?.invalidation_pending_at);
const activeStatusClause = (col, excluded) => function applyStatusFilter() { this.whereNull(col).orWhereNotIn(col, excluded); };
const formatYearOneValue = (est) => `$${(Math.round((Number(est?.monthly_total || 0) * 12 + Number(est?.onetime_total || 0)) * 100) / 100).toFixed(2)}`;
const hasStrictAuth = (row) => Boolean(row?.from_address && !isInternalEmailRecipient(row.from_address)) && hasAlignedAuth(row.authentication_results, domainFromAddress(row.from_address), { strict: true });
const customerContactEmails = (custRow, fallbackEmail) => [...new Set([fallbackEmail, ...CONTACT_EMAIL_COLS.map((c) => custRow?.[c])].map((a) => String(a || '').trim().toLowerCase()).filter((a) => a && !isInternalEmailRecipient(a)))];
const isActiveOrMemberCustomer = (c) => Boolean(c) && (isMembershipTier(c.waveguard_tier) || resolveBillingLane(c)?.mode === 'monthly_membership' || Number(c.monthly_rate || 0) > 0 || ACTIVE_CUSTOMER_STAGES.has(String(c.pipeline_stage || '').toLowerCase()));
const recipientStillMatches = (locked, custRow, est, fromLower) => {
  const primary = String(custRow?.email || locked.customer_email || '').trim().toLowerCase();
  return Boolean(primary && primary === fromLower && String(est.breakup_recipient_email || '').trim().toLowerCase() === fromLower);
};
function breakupMatchesCurrentDeadline(triggerEventId, estId, expiresAt) {
  const prefix = `estimate_followup_engage_expiring_engaged:${estId}`;
  const raw = String(triggerEventId || '');
  if (raw === prefix) return !expiresAt;
  if (!raw.startsWith(`${prefix}:`) || !expiresAt) return false;
  const suffixMs = Date.parse(raw.slice(prefix.length + 1));
  const expMs = new Date(expiresAt).getTime();
  return Number.isFinite(suffixMs) && Number.isFinite(expMs) && Math.abs(suffixMs - expMs) <= 1000;
}
function inboundCustomerEmailQuery(conn, addresses, op, cutoff) {
  return conn('emails').whereRaw('LOWER(from_address) = ANY(?)', [addresses]).where('received_at', op, cutoff)
    .whereRaw(`NOT COALESCE((${personSentFilter('emails')}), false) AND NOT COALESCE(jsonb_exists(emails.label_ids::jsonb, 'DRAFT'), false) AND NOT COALESCE(jsonb_exists(emails.label_ids::jsonb, 'SPAM'), false) AND NOT COALESCE(jsonb_exists(emails.label_ids::jsonb, 'TRASH'), false)`);
}
function newerCustomerSmsQuery(conn, est, custRow, inboundReceivedAt) {
  const q = conn('messages').join('conversations', 'messages.conversation_id', 'conversations.id')
    .where('messages.direction', 'inbound').where('messages.channel', 'sms').where('messages.created_at', '>', inboundReceivedAt);
  return applyCustomerSmsMatch(q, est.customer_id, [est.customer_phone, custRow?.phone]) ? q.first('messages.id') : Promise.resolve(null);
}
function queryCoreBlockers(conn, est, custRow, inboundReceivedAt, emailLower, breakupSubject) {
  const normSubj = normalizeReplySubject(breakupSubject).toLowerCase();
  return Promise.all([
    conn('estimates').where({ customer_id: est.customer_id }).whereNull('archived_at').whereIn('status', ['sent', 'viewed']).count('id as c').first(),
    conn('estimate_deposits').where({ estimate_id: est.id }).where(activeStatusClause('status', DEPOSIT_INACTIVE)).first('id'),
    conn('scheduled_services').where({ customer_id: est.customer_id }).where(activeStatusClause('status', VISIT_INACTIVE)).whereRaw('scheduled_date >= CURRENT_DATE').first('id'),
    conn('scheduled_services').where({ customer_id: est.customer_id, is_recurring: true }).where(activeStatusClause('status', RECURRING_INACTIVE)).first('id'),
    newerCustomerSmsQuery(conn, est, custRow, inboundReceivedAt),
    conn('customers').whereNull('deleted_at').whereRaw('LOWER(email) = ? OR LOWER(service_contact_email) = ? OR LOWER(service_contact2_email) = ? OR LOWER(service_contact3_email) = ?', [emailLower, emailLower, emailLower, emailLower]).count('id as c').first(),
    conn('email_messages').where({ template_key: BREAKUP_TEMPLATE_KEY }).whereIn('status', BREAKUP_SENT_STATUSES).whereNotNull('sent_at')
      .whereRaw('LOWER(TRIM(recipient_email_snapshot)) = ?', [emailLower])
      .whereRaw("LOWER(TRIM(regexp_replace(COALESCE(subject_snapshot, ''), '\\s+', ' ', 'g'))) = ?", [normSubj])
      .whereNot({ id: est.breakup_message_id }).first('id'),
  ]);
}
async function fetchCandidatePage(conn, cursor) {
  const q = conn('estimates as e')
    .join('email_messages as em', function () { this.on('em.estimate_id', '=', 'e.id').andOnVal('em.template_key', '=', BREAKUP_TEMPLATE_KEY); })
    .whereIn('e.status', ['sent', 'viewed']).whereNull('e.archived_at').whereNull('e.accepted_at').whereNull('e.declined_at').whereNotNull('e.customer_id')
    .whereRaw(REPRICE_PENDING_ABSENT_SQL.replace(/\bestimate_data\b/g, 'e.estimate_data'))
    .whereRaw(LINKAGE_VALID_SQL.replace(/\bestimate_data\b/g, 'e.estimate_data'))
    .whereIn('em.status', BREAKUP_SENT_STATUSES).whereNotNull('em.sent_at')
    .whereRaw('(em.recipient_id IS NULL OR em.recipient_id = e.customer_id::text)')
    .whereRaw("(em.trigger_event_id = 'estimate_followup_engage_expiring_engaged:' || e.id::text OR em.trigger_event_id LIKE 'estimate_followup_engage_expiring_engaged:' || e.id::text || ':%')")
    .whereRaw(`EXISTS (SELECT 1 FROM emails e_in WHERE LOWER(e_in.from_address) = LOWER(TRIM(em.recipient_email_snapshot)) AND e_in.received_at >= em.sent_at AND NOT COALESCE((${personSentFilter('e_in')}), false) AND NOT COALESCE(jsonb_exists(e_in.label_ids::jsonb, 'DRAFT'), false) AND NOT COALESCE(jsonb_exists(e_in.label_ids::jsonb, 'SPAM'), false) AND NOT COALESCE(jsonb_exists(e_in.label_ids::jsonb, 'TRASH'), false))`)
    .orderBy('em.sent_at', 'desc').orderBy('em.id', 'desc').limit(CANDIDATE_PAGE_SIZE);
  if (cursor) q.whereRaw('(em.sent_at, em.id) < (?, ?)', [cursor.sentAt, cursor.id]);
  return q.select('e.id', 'e.estimate_slug', 'e.customer_id', 'e.customer_name', 'e.customer_email', 'e.customer_phone', 'e.status', 'e.category', 'e.expires_at', 'e.monthly_total', 'e.onetime_total', 'e.estimate_data', 'em.id as breakup_message_id', 'em.subject_snapshot as breakup_subject', 'em.recipient_email_snapshot as breakup_recipient_email', 'em.trigger_event_id as breakup_trigger_event_id', 'em.sent_at as breakup_sent_at');
}
async function fetchOpenBreakupCandidates(conn) {
  const seen = new Set();
  const out = [];
  for (let cursor = null; ; ) {
    const rows = (await fetchCandidatePage(conn, cursor)) || [];
    for (const r of rows) { if (r?.id && !seen.has(r.id)) { seen.add(r.id); out.push(r); } }
    const last = rows.length === CANDIDATE_PAGE_SIZE ? rows[rows.length - 1] : null;
    if (!last?.breakup_sent_at || !last?.breakup_message_id) return out;
    cursor = { sentAt: last.breakup_sent_at, id: last.breakup_message_id };
  }
}
async function recordShadowHit(conn, est, inbound, verdict, now) {
  if (parseJsonObject(est.estimate_data)?.replyAutoCloseShadow?.emailId === String(inbound.id)) return false;
  const stamp = JSON.stringify({ replyAutoCloseShadow: { at: now.toISOString(), emailId: String(inbound.id), disposition: verdict.disposition, declineReason: verdict.declineReason, wordCount: verdict.wordCount, digestPending: true } });
  return Number(await conn('estimates').where({ id: est.id }).whereIn('status', ['sent', 'viewed']).whereNull('archived_at').update({ estimate_data: conn.raw("COALESCE(estimate_data, '{}'::jsonb) || ?::jsonb", [stamp]) })) > 0;
}
const lockedEstimateEligible = (locked, est, d) => Boolean(locked && locked.customer_id === est.customer_id && ['sent', 'viewed'].includes(locked.status) && !locked.archived_at && !locked.accepted_at && !locked.declined_at && !isCommercialEstimate(locked) && !hasLinkageMarker(d) && breakupMatchesCurrentDeadline(est.breakup_trigger_event_id, est.id, locked.expires_at));
const blockersClearForLive = ([openRow, depRow, visitRow, recurringRow, newerSms, sharedRow, conflictBreakup], newerEmail) => !depRow && Number(openRow?.c || 0) === 1 && !visitRow && !recurringRow && !newerSms && !newerEmail && Number(sharedRow?.c || 0) === 1 && !conflictBreakup;
async function hasStaleCallLinkageUnderLock(trx, lockedData, status) {
  if (!lockedData) return false;
  if (lockedData.lead_id && ['sid', 'stamp'].includes(lockedData.lead_linkage)) await trx('leads').where({ id: String(lockedData.lead_id) }).forUpdate().first('id');
  return Boolean(await require('./admin-estimate-persistence').staleCallLinkageReason(trx, lockedData, { lockCallRow: true, estimateStatus: status }));
}
async function livePreconditionsHold(trx, est, inbound, fromLower) {
  const locked = await trx('estimates').where({ id: est.id }).forUpdate().first('id', 'status', 'archived_at', 'accepted_at', 'declined_at', 'expires_at', 'customer_id', 'customer_email', 'customer_phone', 'category', 'estimate_data');
  const lockedData = parseJsonObject(locked?.estimate_data);
  if (!lockedEstimateEligible(locked, est, lockedData) || await hasStaleCallLinkageUnderLock(trx, lockedData, locked.status)) return false;
  const custRow = await trx('customers').where({ id: locked.customer_id }).forUpdate().first(...CUST_COLS);
  if (!recipientStillMatches(locked, custRow, est, fromLower) || isActiveOrMemberCustomer(custRow)) return false;
  const [blockers, newerEmail] = await Promise.all([
    queryCoreBlockers(trx, { ...locked, breakup_message_id: est.breakup_message_id }, custRow, inbound.received_at, fromLower, est.breakup_subject),
    inboundCustomerEmailQuery(trx, customerContactEmails(custRow, locked.customer_email), '>', inbound.received_at).first('id'),
  ]);
  return blockersClearForLive(blockers, newerEmail);
}
async function commitLiveAutoClose(conn, est, inbound, verdict, now, fromLower) {
  const stamp = JSON.stringify({ replyAutoClose: { at: now.toISOString(), emailId: String(inbound.id), disposition: verdict.disposition, declineReason: verdict.declineReason, digestPending: true } });
  return conn.transaction(async (trx) => {
    if (!(await livePreconditionsHold(trx, est, inbound, fromLower))) return false;
    const updated = await trx('estimates').where({ id: est.id }).whereIn('status', ['sent', 'viewed']).whereNull('archived_at').whereRaw(REPRICE_PENDING_ABSENT_SQL).whereRaw(LINKAGE_VALID_SQL).update({
      status: 'declined', declined_at: now, updated_at: now,
      disposition: trx.raw(`CASE WHEN ${SYSTEM_BOOKED_ROW_SQL} THEN ? ELSE COALESCE(disposition, ?) END`, [verdict.disposition, verdict.disposition]),
      disposition_source: trx.raw(`CASE WHEN ${SYSTEM_BOOKED_ROW_SQL} THEN 'customer' ELSE COALESCE(disposition_source, 'customer') END`),
      disposition_at: trx.raw(`CASE WHEN ${SYSTEM_BOOKED_ROW_SQL} THEN ? ELSE COALESCE(disposition_at, ?) END`, [now, now]),
      disposition_note: trx.raw('COALESCE(disposition_note, ?)', [`Auto-closed from customer email reply (${verdict.declineReason}).`]),
      decline_reason: trx.raw('COALESCE(decline_reason, ?)', [verdict.declineReason]),
      estimate_data: trx.raw("COALESCE(estimate_data, '{}'::jsonb) || ?::jsonb", [stamp]),
    });
    if (!Number(updated)) return false;
    const otherActive = await trx('estimates').where({ customer_id: est.customer_id }).whereNot({ id: est.id }).whereNull('archived_at').whereIn('status', ['sent', 'viewed', 'accepted']).first('id');
    if (!otherActive) {
      await applyOpenLeadPredicate(trx('leads').where({ estimate_id: est.id }).whereNull('deleted_at'))
        .update({ status: 'lost', lost_reason: trx.raw('COALESCE(lost_reason, ?)', [verdict.declineReason]), updated_at: now });
    }
    return true;
  });
}
async function loadPendingDigestHits(conn, mode) {
  const field = mode === 'live' ? 'replyAutoClose' : 'replyAutoCloseShadow';
  const rows = await conn('estimates').whereNull('archived_at').whereRaw("estimate_data->? ->>'digestPending' = 'true'", [field]).limit(CANDIDATE_PAGE_SIZE).select('id', 'estimate_slug', 'customer_name', 'monthly_total', 'onetime_total', 'estimate_data');
  return (rows || []).map((r) => { const m = parseJsonObject(r.estimate_data)?.[field] || {}; return { id: r.id, slug: r.estimate_slug || r.id, customerName: r.customer_name || 'Customer', value: formatYearOneValue(r), disposition: m.disposition || null, declineReason: m.declineReason || 'Customer declined by email' }; });
}
function buildDigestPayload(mode, hits) {
  const isShadow = mode === 'shadow';
  const count = hits.length;
  const single = count === 1 ? hits[0] : null;
  const headline = isShadow ? `Estimate decline shadow — ${count} quote${count === 1 ? '' : 's'} would close` : `Estimates auto-closed — ${count} declined by email`;
  const summary = single ? `${single.customerName} (${single.slug}, ${single.value}): ${single.declineReason}.` : `${count} residential quotes matched explicit close-out replies.`;
  const lines = hits.map((h) => `• ${isShadow ? '[SHADOW would close]' : '[CLOSED]'} ${h.slug} — ${h.customerName} (${h.value}) — ${h.declineReason} · Review/reopen: /admin/estimates?estimateId=${h.id}`);
  return { key: DIGEST_KEY, subject: `${isShadow ? 'FYI' : 'ACT'}: ${headline}`, headline, summary, text: lines.join('\n'), link: single ? `/admin/estimates?estimateId=${single.id}` : '/admin/estimates', audience: 'owner', count, newCount: count, itemKeys: hits.map((h) => String(h.id)), supersedePrior: true, metadata: { mode, estimateIds: hits.map((h) => String(h.id)) }, sendEmail: async () => ({ skipped: true }) };
}
async function deliverOwnerNotification(mode, hits, payload) {
  const res = await require('./ops-digest').deliverOpsDigest(payload);
  if (res?.ok && res?.channel === 'in_app' && res?.id) return true;
  const isShadow = mode === 'shadow';
  const count = hits.length;
  const row = await require('./admin-alert-compose').raiseAdminAlert('ops_digest', {
    area: 'Estimates',
    action: isShadow ? `${count} decline shadow match${count === 1 ? '' : 'es'}` : `${count} estimate${count === 1 ? '' : 's'} auto-closed`,
    why: isShadow ? 'Breakup email replies matched shadow decline rules.' : 'Breakup email replies closed open residential quotes.',
    severity: 'needs-you', who: 'person', link: payload.link, subject: { type: 'estimate', id: String(hits[0].id) }, doneWhen: 'estimate_reviewed',
  }, { bell: true, dedupeKey: `${DIGEST_KEY}:${mode}`, refreshOnDedupe: true, detail: payload.text, metadata: { opsKey: DIGEST_KEY, ...payload.metadata } });
  return Boolean(row?.id);
}
async function flushPendingDigests(conn, mode, newHits, now) {
  const hits = [...new Map([...(await loadPendingDigestHits(conn, mode).catch(() => [])), ...newHits].map((h) => [String(h.id), h])).values()];
  if (!hits.length) return;
  try {
    if (await deliverOwnerNotification(mode, hits, buildDigestPayload(mode, hits))) {
      const field = mode === 'live' ? 'replyAutoClose' : 'replyAutoCloseShadow';
      const patch = JSON.stringify({ digestPending: false, digestSentAt: now.toISOString() });
      await conn('estimates').whereIn('id', hits.map((h) => h.id)).update({ estimate_data: conn.raw("jsonb_set(COALESCE(estimate_data, '{}'::jsonb), ARRAY[?], COALESCE(estimate_data->?, '{}'::jsonb) || ?::jsonb, true)", [field, field, patch]) });
    }
  } catch (err) { logger.warn(`[estimate-reply-decline] digest failed (${err?.code || err?.name || 'error'}); will retry`); }
}
const classifyCandidateReply = (est, inbound, custRow, [openRow, depRow, visitRow, recurringRow, , sharedRow]) => classifyEstimateReplyDecline({
  channel: 'email', bodyText: inbound.body_text, bodyHtml: inbound.body_html, subject: inbound.subject,
  classifierCategory: inbound.classification, isBreakupReply: isBreakupSubjectReply(inbound.subject, est.breakup_subject),
  authOk: hasStrictAuth(inbound), openCount: Number(openRow?.c || 0), hasDeposit: Boolean(depRow),
  isCommercial: isCommercialEstimate(est), hasActiveRecurring: Boolean(recurringRow) || isActiveOrMemberCustomer(custRow),
  sharedEmailCustCount: Number(sharedRow?.c || 0), hasFutureVisit: Boolean(visitRow),
});
async function evaluateOneCandidate(conn, est, { live, now }) {
  if (!breakupMatchesCurrentDeadline(est.breakup_trigger_event_id, est.id, est.expires_at)) return null;
  const custRow = await conn('customers').where({ id: est.customer_id }).first(...CUST_COLS);
  const addresses = customerContactEmails(custRow, est.customer_email);
  if (!addresses.length) return null;
  const inbound = await inboundCustomerEmailQuery(conn, addresses, '>=', est.breakup_sent_at).orderBy('received_at', 'desc').orderBy('id', 'desc').first(...EMAIL_COLS);
  const fromLower = String(inbound?.from_address || '').trim().toLowerCase();
  if (!inbound || inbound.list_unsubscribe || !recipientStillMatches(est, custRow, est, fromLower)) return null;
  const blockers = await queryCoreBlockers(conn, est, custRow, inbound.received_at, fromLower, est.breakup_subject);
  if (blockers[4] || blockers[6]) return null;
  const verdict = classifyCandidateReply(est, inbound, custRow, blockers);
  if (verdict.action !== 'close') return null;
  const applied = live ? await commitLiveAutoClose(conn, est, inbound, verdict, now, fromLower) : await recordShadowHit(conn, est, inbound, verdict, now);
  return applied ? { id: est.id, slug: est.estimate_slug || est.id, customerName: est.customer_name || 'Customer', value: formatYearOneValue(est), disposition: verdict.disposition, declineReason: verdict.declineReason } : null;
}
async function sweepEstimateReplyDeclines(rawOpts) {
  const opts = rawOpts || {};
  const conn = opts.conn || db;
  const now = opts.now || new Date();
  const live = estimateReplyAutoCloseLive(opts.env || process.env);
  const candidates = await fetchOpenBreakupCandidates(conn);
  const hits = [];
  for (const est of candidates) {
    try { const hit = await evaluateOneCandidate(conn, est, { live, now }); if (hit) hits.push(hit); } catch (err) { logger.warn(`[estimate-reply-decline] candidate ${est.id} failed (${err?.code || err?.name || 'error'}); continuing`); }
  }
  const mode = live ? 'live' : 'shadow';
  await flushPendingDigests(conn, 'shadow', mode === 'shadow' ? hits : [], now);
  await flushPendingDigests(conn, 'live', mode === 'live' ? hits : [], now);
  logger.info(`[estimate-reply-decline] mode=${mode} checked=${candidates.length} matched=${hits.length}`);
  return { mode, checked: candidates.length, matched: hits.length, hits };
}

module.exports = { BREAKUP_TEMPLATE_KEY, DIGEST_KEY, sweepEstimateReplyDeclines, _private: { isCommercialEstimate, isActiveOrMemberCustomer, breakupMatchesCurrentDeadline, formatYearOneValue, evaluateOneCandidate, fetchOpenBreakupCandidates } };
