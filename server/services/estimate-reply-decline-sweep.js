'use strict';

// Narrow email-decline auto-close sweep (owner ruling 2026-12-14, $0/mo).
// Runs in the 6 AM ET job before estimate expiration behind GATE_ESTIMATE_REPLY_AUTO_CLOSE.
// Off (shadow): stamps estimate_data.replyAutoCloseShadow + logs batched ops digest; zero status edits.
// Live ('true'): atomically declines qualifying residential quotes + marks linked lead lost when no
// other active quote exists; sends zero customer messages and triggers zero refunds.

const db = require('../models/db');
const logger = require('./logger');
const { estimateReplyAutoCloseLive } = require('../config/feature-gates');
const { REPRICE_PENDING_ABSENT_SQL } = require('../utils/estimate-claim-sql');
const { isInternalEmailRecipient } = require('../utils/internal-email-recipients');
const { personSentFilter } = require('./email/email-customer-link');
const { hasAlignedAuth } = require('./email/inbox-hygiene');
const { domainFromAddress } = require('./email/spam-blocker');
const { isCommercialEstimateData } = require('./estimate-delivery-options');
const { classifyEstimateReplyDecline, isBreakupSubjectReply } = require('./estimate-reply-decline');

const BREAKUP_TEMPLATE_KEY = 'estimate.engage_expiring';
const MAX_CANDIDATES_PER_RUN = 100;
const DIGEST_KEY = 'estimate-reply-decline';
const CONTACT_EMAIL_COLS = ['email', 'service_contact_email', 'service_contact2_email', 'service_contact3_email'];
const ACTIVE_CUSTOMER_STAGES = new Set(['active_customer', 'won', 'at_risk']);
const DEPOSIT_INACTIVE = ['failed', 'cancelled', 'canceled'];
const VISIT_INACTIVE = ['cancelled', 'canceled', 'no_show'];
const EMAIL_COLS = [
  'id', 'from_address', 'subject', 'body_text', 'body_html', 'snippet',
  'classification', 'authentication_results', 'list_unsubscribe', 'received_at',
];

function parseJsonObject(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(String(raw)) || {}; } catch { return {}; }
}

function isCommercialEstimate(est) {
  return String(est?.category || '').trim().toUpperCase() === 'COMMERCIAL'
    || isCommercialEstimateData(parseJsonObject(est?.estimate_data));
}

function activeStatusClause(col, excluded) {
  return function applyStatusFilter() { this.whereNull(col).orWhereNotIn(col, excluded); };
}

function customerContactEmails(custRow, fallbackEmail) {
  const raw = [fallbackEmail, ...CONTACT_EMAIL_COLS.map((col) => custRow?.[col])];
  return [...new Set(raw.map((a) => String(a || '').trim().toLowerCase()).filter((a) => a && !isInternalEmailRecipient(a)))];
}

function isActiveCustomerRow(custRow) {
  return Boolean(custRow) && (Number(custRow.monthly_rate || 0) > 0 || ACTIVE_CUSTOMER_STAGES.has(String(custRow.pipeline_stage || '').toLowerCase()));
}

function formatYearOneValue(est) {
  const total = Math.round((Number(est?.monthly_total || 0) * 12 + Number(est?.onetime_total || 0)) * 100) / 100;
  return `$${total.toFixed(2)}`;
}

function hasStrictAuth(row) {
  return Boolean(row?.from_address && !isInternalEmailRecipient(row.from_address))
    && hasAlignedAuth(row.authentication_results, domainFromAddress(row.from_address), { strict: true });
}

function inboundCustomerEmailQuery(conn, addresses, op, cutoff) {
  return conn('emails')
    .whereRaw('LOWER(from_address) = ANY(?)', [addresses])
    .where('received_at', op, cutoff)
    .whereRaw(`NOT COALESCE((${personSentFilter('emails')}), false)`)
    .whereRaw("NOT COALESCE(jsonb_exists(emails.label_ids::jsonb, 'DRAFT'), false)")
    .whereRaw("NOT COALESCE(jsonb_exists(emails.label_ids::jsonb, 'SPAM'), false)")
    .whereRaw("NOT COALESCE(jsonb_exists(emails.label_ids::jsonb, 'TRASH'), false)");
}

function queryCoreBlockers(conn, est, inboundReceivedAt) {
  return Promise.all([
    conn('estimates').where({ customer_id: est.customer_id }).whereNull('archived_at').whereIn('status', ['sent', 'viewed']).count('id as c').first(),
    conn('estimate_deposits').where({ estimate_id: est.id }).where(activeStatusClause('status', DEPOSIT_INACTIVE)).first('id'),
    conn('scheduled_services').where({ customer_id: est.customer_id }).where(activeStatusClause('status', VISIT_INACTIVE)).whereRaw('scheduled_date >= CURRENT_DATE').first('id'),
    conn('scheduled_services').where({ customer_id: est.customer_id, is_recurring: true }).where(activeStatusClause('status', VISIT_INACTIVE)).first('id'),
    conn('messages')
      .join('conversations', 'messages.conversation_id', 'conversations.id')
      .where('conversations.customer_id', est.customer_id)
      .where('messages.direction', 'inbound')
      .where('messages.channel', 'sms')
      .where('messages.created_at', '>', inboundReceivedAt)
      .first('messages.id'),
  ]);
}

async function fetchOpenBreakupCandidates(conn) {
  const rows = await conn('estimates as e')
    .join('email_messages as em', function () {
      this.on('em.recipient_id', '=', 'e.customer_id').andOnVal('em.template_key', '=', BREAKUP_TEMPLATE_KEY);
    })
    .whereIn('e.status', ['sent', 'viewed'])
    .whereNull('e.archived_at').whereNull('e.accepted_at').whereNull('e.declined_at')
    .whereNotNull('e.customer_id')
    .whereRaw(REPRICE_PENDING_ABSENT_SQL.replace(/\bestimate_data\b/g, 'e.estimate_data'))
    .whereNotIn('em.status', ['failed', 'pending', 'suppressed', 'bounced'])
    .whereRaw("(em.trigger_event_id = 'estimate_followup_engage_expiring_engaged:' || e.id::text OR em.trigger_event_id LIKE 'estimate_followup_engage_expiring_engaged:' || e.id::text || ':%')")
    .orderBy('em.created_at', 'desc')
    .limit(MAX_CANDIDATES_PER_RUN)
    .select(
      'e.id', 'e.estimate_slug', 'e.customer_id', 'e.customer_name', 'e.customer_email',
      'e.customer_phone', 'e.status', 'e.category', 'e.monthly_total', 'e.onetime_total',
      'e.estimate_data', 'em.id as breakup_message_id', 'em.subject_snapshot as breakup_subject', 'em.created_at as breakup_sent_at',
    );
  const seen = new Set();
  return (rows || []).filter((r) => r?.id && !seen.has(r.id) && seen.add(r.id));
}

async function loadSafetyContext(conn, est, inbound, custRow) {
  const emailLower = String(inbound.from_address || '').trim().toLowerCase();
  const [[openRow, depRow, visitRow, recurringRow, newerSms], sharedRow] = await Promise.all([
    queryCoreBlockers(conn, est, inbound.received_at),
    conn('customers')
      .whereNull('deleted_at')
      .whereRaw('LOWER(email) = ? OR LOWER(service_contact_email) = ? OR LOWER(service_contact2_email) = ? OR LOWER(service_contact3_email) = ?', [emailLower, emailLower, emailLower, emailLower])
      .count('id as c').first(),
  ]);
  return {
    openCount: Number(openRow?.c || 0),
    hasDeposit: Boolean(depRow),
    hasFutureVisit: Boolean(visitRow),
    hasActiveRecurring: Boolean(recurringRow) || isActiveCustomerRow(custRow),
    sharedEmailCustCount: Number(sharedRow?.c || 0),
    hasNewerSms: Boolean(newerSms),
    primaryEmail: String(custRow?.email || est.customer_email || '').trim().toLowerCase(),
  };
}

async function recordShadowHit(conn, est, inbound, verdict, now) {
  if (parseJsonObject(est.estimate_data)?.replyAutoCloseShadow?.emailId === String(inbound.id)) return false;
  const stamp = JSON.stringify({
    replyAutoCloseShadow: { at: now.toISOString(), emailId: String(inbound.id), disposition: verdict.disposition, declineReason: verdict.declineReason, wordCount: verdict.wordCount },
  });
  const updated = await conn('estimates')
    .where({ id: est.id }).whereIn('status', ['sent', 'viewed']).whereNull('archived_at')
    .update({ estimate_data: conn.raw("COALESCE(estimate_data, '{}'::jsonb) || ?::jsonb", [stamp]) });
  return Number(updated) > 0;
}

async function livePreconditionsHold(trx, est, inbound, addresses) {
  const locked = await trx('estimates').where({ id: est.id }).forUpdate().first('id', 'status', 'archived_at', 'customer_id');
  if (!locked || !['sent', 'viewed'].includes(locked.status) || locked.archived_at) return false;
  const [[openRow, depRow, visitRow, recurringRow, newerSms], custRow, newerEmail] = await Promise.all([
    queryCoreBlockers(trx, est, inbound.received_at),
    trx('customers').where({ id: est.customer_id }).first('monthly_rate', 'pipeline_stage'),
    inboundCustomerEmailQuery(trx, addresses, '>', inbound.received_at).first('id'),
  ]);
  return !depRow && Number(openRow?.c || 0) === 1 && !visitRow && !recurringRow && !isActiveCustomerRow(custRow) && !newerSms && !newerEmail;
}

async function commitLiveAutoClose(conn, est, inbound, verdict, now, addresses) {
  const stamp = JSON.stringify({
    replyAutoClose: { at: now.toISOString(), emailId: String(inbound.id), disposition: verdict.disposition, declineReason: verdict.declineReason },
  });
  return conn.transaction(async (trx) => {
    if (!(await livePreconditionsHold(trx, est, inbound, addresses))) return false;
    const updated = await trx('estimates')
      .where({ id: est.id }).whereIn('status', ['sent', 'viewed']).whereNull('archived_at').whereRaw(REPRICE_PENDING_ABSENT_SQL)
      .update({
        status: 'declined', declined_at: now, updated_at: now,
        disposition: verdict.disposition, disposition_source: 'customer', disposition_at: now,
        disposition_note: `Auto-closed from customer email reply (${verdict.declineReason}).`,
        decline_reason: verdict.declineReason,
        estimate_data: trx.raw("COALESCE(estimate_data, '{}'::jsonb) || ?::jsonb", [stamp]),
      });
    if (!Number(updated)) return false;

    const otherActive = await trx('estimates')
      .where({ customer_id: est.customer_id }).whereNot({ id: est.id }).whereNull('archived_at')
      .whereIn('status', ['sent', 'viewed', 'accepted']).first('id');
    if (!otherActive) {
      await trx('leads')
        .where({ estimate_id: est.id }).whereNotIn('status', ['converted', 'lost', 'disqualified'])
        .update({ status: 'lost', lost_reason: trx.raw('COALESCE(lost_reason, ?)', [verdict.declineReason]), updated_at: now });
    }
    return true;
  });
}

async function emitDigest(mode, hits) {
  if (!hits.length) return;
  const { deliverOpsDigest } = require('./ops-digest');
  const isShadow = mode === 'shadow';
  const count = hits.length;
  const single = count === 1 ? hits[0] : null;
  const headline = isShadow
    ? `Estimate decline shadow — ${count} quote${count === 1 ? '' : 's'} would close`
    : `Estimates auto-closed — ${count} declined by email`;
  const summary = single
    ? `${single.customerName} (${single.slug}, ${single.value}): ${single.declineReason}.`
    : `${count} residential quotes matched explicit close-out replies.`;
  const lines = hits.map((h) => `• ${isShadow ? '[SHADOW would close]' : '[CLOSED]'} ${h.slug} — ${h.customerName} (${h.value}) — ${h.declineReason} · Review/reopen: /admin/estimates?estimateId=${h.id}`);
  await deliverOpsDigest({
    key: DIGEST_KEY, subject: `${isShadow ? 'FYI' : 'ACT'}: ${headline}`, headline, summary, text: lines.join('\n'),
    link: single ? `/admin/estimates?estimateId=${single.id}` : '/admin/estimates',
    audience: 'owner', count, newCount: count, itemKeys: hits.map((h) => String(h.id)), supersedePrior: true,
    metadata: { mode, estimateIds: hits.map((h) => String(h.id)) }, sendEmail: async () => ({ skipped: true }),
  });
}

async function evaluateOneCandidate(conn, est, { live, now }) {
  const custRow = await conn('customers').where({ id: est.customer_id }).first(...CONTACT_EMAIL_COLS, 'monthly_rate', 'pipeline_stage');
  const addresses = customerContactEmails(custRow, est.customer_email);
  if (!addresses.length) return null;
  const inbound = await inboundCustomerEmailQuery(conn, addresses, '>=', est.breakup_sent_at).orderBy('received_at', 'desc').orderBy('id', 'desc').first(...EMAIL_COLS);
  if (!inbound || inbound.list_unsubscribe) return null;
  const ctx = await loadSafetyContext(conn, est, inbound, custRow);
  const fromLower = String(inbound.from_address || '').trim().toLowerCase();
  if (ctx.hasNewerSms || !ctx.primaryEmail || ctx.primaryEmail !== fromLower) return null;

  const verdict = classifyEstimateReplyDecline({
    channel: 'email', bodyText: inbound.body_text, bodyHtml: inbound.body_html, subject: inbound.subject,
    classifierCategory: inbound.classification, isBreakupReply: isBreakupSubjectReply(inbound.subject, est.breakup_subject),
    authOk: hasStrictAuth(inbound), openCount: ctx.openCount, hasDeposit: ctx.hasDeposit, isCommercial: isCommercialEstimate(est),
    hasActiveRecurring: ctx.hasActiveRecurring, sharedEmailCustCount: ctx.sharedEmailCustCount, hasFutureVisit: ctx.hasFutureVisit,
  });
  if (verdict.action !== 'close') return null;

  const applied = live ? await commitLiveAutoClose(conn, est, inbound, verdict, now, addresses) : await recordShadowHit(conn, est, inbound, verdict, now);
  if (!applied) return null;
  return { id: est.id, slug: est.estimate_slug || est.id, customerName: est.customer_name || 'Customer', value: formatYearOneValue(est), disposition: verdict.disposition, declineReason: verdict.declineReason };
}

async function safeEvaluateCandidate(conn, est, opts) {
  try { return await evaluateOneCandidate(conn, est, opts); } catch (err) {
    logger.warn(`[estimate-reply-decline] candidate ${est.id} failed (${err?.code || err?.name || 'error'}); continuing`);
    return null;
  }
}

async function sweepEstimateReplyDeclines(rawOpts) {
  const opts = rawOpts || {};
  const conn = opts.conn || db;
  const now = opts.now || new Date();
  const live = estimateReplyAutoCloseLive(opts.env || process.env);
  const candidates = await fetchOpenBreakupCandidates(conn);
  const hits = [];
  for (const est of candidates) {
    const hit = await safeEvaluateCandidate(conn, est, { live, now });
    if (hit) hits.push(hit);
  }
  const mode = live ? 'live' : 'shadow';
  if (hits.length) {
    try { await emitDigest(mode, hits); } catch (err) {
      logger.warn(`[estimate-reply-decline] digest failed (${err?.code || err?.name || 'error'})`);
    }
  }
  logger.info(`[estimate-reply-decline] mode=${mode} checked=${candidates.length} matched=${hits.length}`);
  return { mode, checked: candidates.length, matched: hits.length, hits };
}

module.exports = { BREAKUP_TEMPLATE_KEY, DIGEST_KEY, sweepEstimateReplyDeclines, _private: { isCommercialEstimate, formatYearOneValue, evaluateOneCandidate } };
