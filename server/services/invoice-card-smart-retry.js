'use strict';

/**
 * Wave 2B — Invoice Failed-Card Smart Retry + Free Email Pay-Link Fallback.
 *
 * Owner directives:
 *   - 2026-11-28 ("ok go", Wave 2B): Day +2 / +5 / +9 smart retries for
 *     soft-declined invoice saved-card failures, falling back to ONE free
 *     email pay-link ($0, no billing SMS) on exhaustion or hard decline.
 *   - 2026-09-29 / 2026-09-30 (D9): NEVER auto-apply account credits
 *     (`skipAccountCreditAutoApply: true` on both saved-card retry and email send).
 *   - 2026-09-26 / 2026-09-28: Billing SMS stays off — strictly email-only ($0).
 *   - 2026-09-30: Collections holds gate both charging (enforced inside
 *     StripeService.chargeInvoiceWithSavedCard) and messaging (default-on
 *     collection-hold gating on InvoiceService.sendViaSMSAndEmail +
 *     messagingHeldByCollectionHold; COLLECTION_HOLD_DEFER is a wait, never a failure).
 *
 * Safety fences:
 *   - Any SCA (`authentication_required`) attempt anywhere in the episode parks
 *     the invoice for a person (never retried and never emailed a competing pay link).
 *   - Retries enforce BOTH the originally attempted pre-surcharge base ceiling
 *     (`maxAuthorizedChargeCents`) and surcharge-inclusive total ceiling
 *     (`maxAuthorizedTotalCents`) independently.
 *   - Excludes commercial Net-terms (`billByInvoiceInvoice`) from BOTH charging and
 *     email fallback, and excludes annual-prepay / termite-renewal invoices.
 *   - Enforces locked visit binding (`requireInvoiceScheduledServiceBinding: true`)
 *     on visit-linked invoices and holds service-record-only invoices lacking a
 *     direct `scheduled_service_id` for office review.
 *   - Reuses the full canonical Stripe reconciliation fence (orphan charges, open
 *     claimed/ambiguous attempts, and unresolved/self-superseded ambiguous payment rows).
 *   - Counts retries from BOTH audit_log and failed payments rows (crash-safe cap);
 *     dedupes pay-link fallback via BOTH audit_log and email_messages real columns
 *     (`template_key`, `trigger_event_id`) without blocking soft-decline retries.
 *   - Cursor-pages past skipped invoices so permanently skipped rows never starve newer ones.
 *
 * Dark behind GATE_FAILED_CARD_SMART_RETRY=true + strict ISO-with-zone
 * FAILED_CARD_SMART_RETRY_CREATED_AFTER. Off = zero DB queries, zero charges, zero sends.
 */

const db = require('../models/db');
const logger = require('./logger');
const { parseCreatedAfter } = require('./lead-estimate-auto-send');
const {
  invoiceAmountDue,
  invoiceWithdrawnFromCustomer,
  invoiceHeldForChemicalReview,
  approvedInvoiceVersionDigest,
} = require('./invoice-helpers');
const {
  customerOnAutopay,
  getChargeableAutopayMethod,
  isBankMethodType,
} = require('./autopay-eligibility');
const { billByInvoiceInvoice } = require('./bill-by-invoice');
const { annualPrepayCoversVisit } = require('./annual-prepay-renewals');
const { resolveBillingLane } = require('./billing-lane');
const { messagingHeldByCollectionHold } = require('./collections/collection-hold');
const { invoiceRecipientFor } = require('./invoice-email');
const payerService = require('./payer');
const { ringPromoChargeBlocked } = require('./promo-charge-bell');
const { etDateString } = require('../utils/datetime-et');

const SMART_RETRY_OFFSETS_DAYS = Object.freeze([2, 5, 9]);
const MIN_RETRY_GAP_HOURS = 20;
const DEFAULT_LIMIT = 15;
const MAX_LIMIT = 50;
const PAGE_SIZE_FLOOR = 50;
const FAILED_CARD_SOURCE = 'card_on_file_failed_attempt';
const AUDIT_ACTION_RUNG = 'invoice_card_smart_retry_rung';
const AUDIT_ACTION_PAY_LINK = 'invoice_card_smart_retry_pay_link';
const RETRYABLE_INVOICE_STATUSES = Object.freeze(['sent', 'viewed', 'overdue']);
// Only provider-accepted statuses count as delivered; 'queued' can fail pre-SendGrid.
const SENT_EMAIL_STATUSES = Object.freeze(['sent', 'delivered', 'opened', 'clicked']);
const SIMPLE_EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

const SOFT_DECLINE_CODES = Object.freeze(new Set([
  'insufficient_funds',
  'generic_decline',
  'try_again_later',
  'processing_error',
  'do_not_honor',
]));

// Deliberately excludes `authentication_required`: an off-session SCA failure can
// leave a requires_action PaymentIntent alive, so any episode containing one stays parked.
const HARD_DECLINE_CODES = Object.freeze(new Set([
  'card_not_supported',
  'card_velocity_exceeded',
  'currency_not_supported',
  'do_not_try_again',
  'expired_card',
  'fraudulent',
  'incorrect_cvc',
  'incorrect_number',
  'incorrect_zip',
  'invalid_account',
  'invalid_cvc',
  'invalid_number',
  'lost_card',
  'new_account_information_available',
  'pickup_card',
  'restricted_card',
  'revocation_of_all_authorizations',
  'revocation_of_authorization',
  'security_violation',
  'service_not_allowed',
  'stolen_card',
  'stop_payment_order',
  'transaction_not_allowed',
  'withdrawal_count_limit_exceeded',
]));

function parseJsonObject(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function clampLimit(raw) {
  const n = parseInt(String(raw ?? DEFAULT_LIMIT), 10);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_LIMIT;
  return Math.min(n, MAX_LIMIT);
}

function failedCardSmartRetryConfigFromEnv(env = process.env) {
  return {
    ...parseCreatedAfter(env.FAILED_CARD_SMART_RETRY_CREATED_AFTER),
    limit: clampLimit(env.FAILED_CARD_SMART_RETRY_LIMIT),
  };
}

function normalizeDeclineCode(code) {
  const normalized = String(code || '').trim().toLowerCase();
  return normalized || null;
}

function classifyFailedCardDecline(code) {
  const normalized = normalizeDeclineCode(code);
  if (!normalized) return 'unknown';
  if (SOFT_DECLINE_CODES.has(normalized)) return 'soft';
  if (HARD_DECLINE_CODES.has(normalized)) return 'hard';
  return 'unknown';
}

function isInvoiceEligibleForSmartRetry(invoice, { allowSendingStatus = false } = {}) {
  if (!invoice || !invoice.id || !invoice.customer_id) return false;
  const status = String(invoice.status || '').toLowerCase();
  const allowed = allowSendingStatus
    ? [...RETRYABLE_INVOICE_STATUSES, 'sending']
    : RETRYABLE_INVOICE_STATUSES;
  if (!allowed.includes(status)) return false;
  if (invoice.paid_at || invoice.archived_at) return false;
  if (invoice.payer_id || invoice.payer_statement_id || invoice.annual_prepay_term_id || invoice.visit_completion_packet_id) return false;
  if (invoiceWithdrawnFromCustomer(invoice) || invoiceHeldForChemicalReview(invoice)) return false;
  return invoiceAmountDue(invoice) > 0;
}

function resolveAttemptDeclineCode(attemptRow, chargeAttemptsById, chargeAttemptsByKey) {
  const meta = parseJsonObject(attemptRow?.metadata);
  const direct = normalizeDeclineCode(meta.decline_code);
  if (direct) return direct;
  if (meta.saved_card_attempt_id && chargeAttemptsById?.has(String(meta.saved_card_attempt_id))) {
    return normalizeDeclineCode(chargeAttemptsById.get(String(meta.saved_card_attempt_id))?.decline_code);
  }
  if (meta.idempotency_key && chargeAttemptsByKey?.has(String(meta.idempotency_key))) {
    return normalizeDeclineCode(chargeAttemptsByKey.get(String(meta.idempotency_key))?.decline_code);
  }
  return null;
}

function hasAmbiguousAttemptRow(failedRows) {
  return failedRows.some((row) => parseJsonObject(row?.metadata).ambiguous_outcome !== false);
}

function hasScaAttemptInEpisode(failedRows, chargeAttemptsById, chargeAttemptsByKey, chargeAttempts = []) {
  if (chargeAttempts.some((att) => normalizeDeclineCode(att?.decline_code) === 'authentication_required')) {
    return true;
  }
  return failedRows.some((row) => (
    resolveAttemptDeclineCode(row, chargeAttemptsById, chargeAttemptsByKey) === 'authentication_required'
  ));
}

function resolveAttemptMethodType(row, methodTypeById) {
  const metaType = parseJsonObject(row?.metadata).payment_method_type;
  if (metaType) return String(metaType).trim().toLowerCase();
  if (row?.payment_method_id && methodTypeById?.has(String(row.payment_method_id))) {
    return String(methodTypeById.get(String(row.payment_method_id)) || '').trim().toLowerCase();
  }
  return null;
}

function allFailedAttemptsAreCard(failedRows, methodTypeById) {
  return failedRows.every((row) => {
    const methodType = resolveAttemptMethodType(row, methodTypeById);
    return methodType === 'card' && !isBankMethodType(methodType);
  });
}

function resolveOriginalBaseCents(firstRow) {
  const col = firstRow?.base_amount_cents;
  if (col != null && Number.isSafeInteger(Number(col)) && Number(col) > 0) return Number(col);
  const metaVal = parseJsonObject(firstRow?.metadata).base_amount_cents;
  if (metaVal != null && Number.isSafeInteger(Number(metaVal)) && Number(metaVal) > 0) return Number(metaVal);
  return null;
}

function resolveEpisodeWindow(failedRows, createdAfter) {
  if (!(createdAfter instanceof Date) || !Number.isFinite(createdAfter.getTime())) return { error: 'cutoff_missing' };
  const sorted = [...failedRows].sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
  const firstRow = sorted[0];
  const latestRow = sorted[sorted.length - 1];
  const firstAt = new Date(firstRow.created_at);
  const latestAt = new Date(latestRow.created_at);
  if (!Number.isFinite(firstAt.getTime()) || !Number.isFinite(latestAt.getTime())) return { error: 'invalid_attempt_timestamp' };
  if (firstAt.getTime() <= createdAfter.getTime()) return { error: 'predates_cutoff' };
  return {
    firstRow,
    latestRow,
    firstAt,
    latestAt,
    originalAttemptTotalCents: Math.round(Number(firstRow.amount) * 100),
    originalBaseCents: resolveOriginalBaseCents(firstRow),
  };
}

function etCalendarDayNumber(date) {
  const [year, month, day] = etDateString(date).split('-').map(Number);
  return Math.floor(Date.UTC(year, month - 1, day) / 86400000);
}

function evaluateRetryDue({ win, retriesDone, declineCode, invoice, now, hasDeliveredFallbackEmail }) {
  if (retriesDone >= SMART_RETRY_OFFSETS_DAYS.length) {
    if (hasDeliveredFallbackEmail) return { action: 'skip', reason: 'pay_link_already_sent' };
    return { action: 'send_pay_link', reason: 'retries_exhausted', declineCode, retriesDone, latestAt: win.latestAt };
  }
  if (!Number.isSafeInteger(win.originalAttemptTotalCents) || win.originalAttemptTotalCents <= 0) {
    return { action: 'skip', reason: 'missing_original_attempt_amount' };
  }
  if (!Number.isSafeInteger(win.originalBaseCents) || win.originalBaseCents <= 0) {
    return { action: 'skip', reason: 'missing_original_base_amount' };
  }
  const etDaysElapsed = etCalendarDayNumber(now) - etCalendarDayNumber(win.firstAt);
  const minGapMs = win.latestAt.getTime() + MIN_RETRY_GAP_HOURS * 3600 * 1000;
  if (etDaysElapsed < SMART_RETRY_OFFSETS_DAYS[retriesDone] || now.getTime() < minGapMs) {
    return { action: 'skip', reason: 'not_due_yet' };
  }
  return {
    action: 'retry_charge',
    rung: retriesDone + 1,
    declineCode,
    dueCents: Math.round(invoiceAmountDue(invoice) * 100),
    originalBaseCents: win.originalBaseCents,
    originalAttemptTotalCents: win.originalAttemptTotalCents,
  };
}

function checkEpisodePreconditions({ invoice, failedRows, chargeAttempts, chargeAttemptsById, chargeAttemptsByKey, methodTypeById, hasUnresolvedFence }) {
  if (!isInvoiceEligibleForSmartRetry(invoice)) return 'invoice_not_collectible';
  if (!failedRows.length) return 'no_failed_attempts';
  if (hasUnresolvedFence || hasAmbiguousAttemptRow(failedRows)) return 'unresolved_stripe_fence';
  if (hasScaAttemptInEpisode(failedRows, chargeAttemptsById, chargeAttemptsByKey, chargeAttempts)) return 'sca_intent_present';
  if (!allFailedAttemptsAreCard(failedRows, methodTypeById)) return 'non_card_payment_attempt';
  return null;
}

function evaluateFailedInvoiceRetryState({
  invoice,
  failedRows = [],
  auditRows = [],
  chargeAttempts = [],
  chargeAttemptsById = new Map(),
  chargeAttemptsByKey = new Map(),
  methodTypeById = new Map(),
  hasUnresolvedFence = false,
  hasDeliveredFallbackEmail = false,
  createdAfter = null,
  now = new Date(),
}) {
  const preErr = checkEpisodePreconditions({
    invoice, failedRows, chargeAttempts, chargeAttemptsById, chargeAttemptsByKey, methodTypeById, hasUnresolvedFence,
  });
  if (preErr) return { action: 'skip', reason: preErr };

  const win = resolveEpisodeWindow(failedRows, createdAfter);
  if (win.error) return { action: 'skip', reason: win.error };

  const episodeAudits = auditRows.filter((row) => new Date(row.created_at).getTime() >= win.firstAt.getTime());
  if (episodeAudits.some((row) => row.action === AUDIT_ACTION_PAY_LINK)) {
    return { action: 'skip', reason: 'pay_link_already_sent' };
  }
  const durableHard = chargeAttempts.find((att) => classifyFailedCardDecline(normalizeDeclineCode(att?.decline_code)) === 'hard');
  const declineCode = durableHard
    ? normalizeDeclineCode(durableHard.decline_code)
    : resolveAttemptDeclineCode(win.latestRow, chargeAttemptsById, chargeAttemptsByKey);
  const declineKind = classifyFailedCardDecline(declineCode);
  if (declineKind === 'unknown') return { action: 'skip', reason: 'unknown_decline_code' };
  if (declineKind === 'hard') {
    if (hasDeliveredFallbackEmail) return { action: 'skip', reason: 'pay_link_already_sent' };
    return { action: 'send_pay_link', reason: 'hard_decline', declineCode, latestAt: win.latestAt };
  }

  // Count from BOTH audit rows and subsequent failed payment rows so a crash
  // after Stripe declines but before audit insert can never exceed 3 retries.
  const auditRungs = episodeAudits.filter((row) => row.action === AUDIT_ACTION_RUNG).length;
  const retriesDone = Math.max(auditRungs, Math.max(0, failedRows.length - 1));
  return evaluateRetryDue({ win, retriesDone, declineCode, invoice, now, hasDeliveredFallbackEmail });
}

/**
 * Supersede unsuperseded, non-ambiguous card_on_file_failed_attempt rows for a
 * specific invoice once a settled 'paid' payment row exists for it.
 */
async function supersedePaidInvoiceFailedCardAttempts({
  database = db,
  invoiceId,
  customerId = null,
  paidPaymentId,
} = {}) {
  if (!invoiceId || !paidPaymentId) return 0;
  let query = database('payments')
    .where({ status: 'failed' })
    .whereNull('superseded_by_payment_id')
    .whereRaw("metadata->>'invoice_id' = ?", [String(invoiceId)])
    .whereRaw("metadata->>'source' = ?", [FAILED_CARD_SOURCE])
    .whereRaw("COALESCE((metadata->>'ambiguous_outcome')::boolean, false) = false");
  if (customerId) query = query.where({ customer_id: customerId });
  return query.update({ superseded_by_payment_id: paidPaymentId });
}

/**
 * Safe zero-comms, zero-Stripe cleanup: supersede unsuperseded failed card-on-file
 * rows whose invoice is already 'paid' and has a real settled 'paid' payment row.
 */
async function reconcilePaidInvoiceFailedCardAttempts(database = db) {
  const paidRows = await database('payments as fp')
    .join('invoices as i', function joinInv() {
      this.on(database.raw("fp.metadata->>'invoice_id' = i.id::text"));
    })
    .where('fp.status', 'failed')
    .whereNull('fp.superseded_by_payment_id')
    .whereRaw("fp.metadata->>'source' = ?", [FAILED_CARD_SOURCE])
    .whereRaw("COALESCE((fp.metadata->>'ambiguous_outcome')::boolean, false) = false")
    .where('i.status', 'paid')
    .select('fp.id as failed_payment_id', 'i.id as invoice_id', 'i.customer_id');

  let superseded = 0;
  const paidByInvoice = new Map();
  for (const row of paidRows) {
    const key = String(row.invoice_id);
    if (!paidByInvoice.has(key)) {
      const settled = await database('payments')
        .where({ customer_id: row.customer_id, status: 'paid' })
        .whereRaw("(metadata->>'invoice_id' = ? OR metadata->>'waves_invoice_id' = ?)", [key, key])
        .orderBy('created_at', 'desc')
        .first('id');
      paidByInvoice.set(key, settled?.id || null);
    }
    const paidPaymentId = paidByInvoice.get(key);
    if (!paidPaymentId) continue;
    const updated = await database('payments')
      .where({ id: row.failed_payment_id, status: 'failed' })
      .whereNull('superseded_by_payment_id')
      .update({ superseded_by_payment_id: paidPaymentId });
    superseded += Number(updated || 0);
  }
  return { scanned: paidRows.length, superseded };
}

async function recordSmartRetryAudit(database, { action, invoiceId, metadata }) {
  await database('audit_log').insert({
    actor_type: 'system',
    action,
    resource_type: 'invoice',
    resource_id: invoiceId,
    metadata: JSON.stringify(metadata || {}),
  });
}

// Reuses stripe.js's canonical reconciliation fence so preflight (readOnly:false)
// safely releases stale pre-submit claims via releaseStalePreSubmitSavedCardClaim
// instead of stranding the invoice forever, while provider-boundary checks stay
// strictly read-only (readOnly:true).
async function hasUnresolvedInvoiceFence(database, invoiceId, { readOnly = false } = {}) {
  try {
    await require('./stripe').assertNoInvoiceChargeReconciliationPending(invoiceId, database, { readOnly });
    return false;
  } catch {
    return true;
  }
}

// Real email_messages columns only (no metadata column exists on email_messages).
// Checked ONLY for pay-link fallback dedupe since latestAt, so ordinary earlier
// invoice emails never cancel Day +2/+5/+9 soft-decline retries.
async function hasInvoiceEmailDeliveredSince(database, invoiceId, sinceDate) {
  if (!invoiceId || !(sinceDate instanceof Date) || !Number.isFinite(sinceDate.getTime())) return false;
  const hit = await database('email_messages')
    .where({ template_key: 'invoice.sent', trigger_event_id: `invoice_sent:${invoiceId}` })
    .whereIn('status', SENT_EMAIL_STATUSES)
    .where('created_at', '>=', sinceDate)
    .first('id');
  return Boolean(hit);
}

async function loadInvoiceEpisodeContext(database, invoiceId, { checkFence = true } = {}) {
  const unresolvedFence = checkFence
    ? await hasUnresolvedInvoiceFence(database, invoiceId, { readOnly: false })
    : false;
  const [invoice, failedRows, auditRows, chargeAttempts, prepayTerm] = await Promise.all([
    database('invoices').where({ id: invoiceId }).first(),
    database('payments')
      .where({ status: 'failed' })
      .whereNull('superseded_by_payment_id')
      .whereRaw("metadata->>'invoice_id' = ?", [String(invoiceId)])
      .whereRaw("metadata->>'source' = ?", [FAILED_CARD_SOURCE])
      .orderBy('created_at', 'asc')
      .select('id', 'customer_id', 'payment_method_id', 'amount', 'base_amount_cents', 'created_at', 'metadata'),
    database('audit_log')
      .where({ resource_type: 'invoice', resource_id: invoiceId })
      .whereIn('action', [AUDIT_ACTION_RUNG, AUDIT_ACTION_PAY_LINK])
      .orderBy('created_at', 'asc')
      .select('id', 'action', 'created_at', 'metadata'),
    database('stripe_invoice_charge_attempts')
      .where({ invoice_id: invoiceId })
      .select('id', 'idempotency_key', 'decline_code', 'status', 'resolved_at'),
    database('annual_prepay_terms').where({ prepay_invoice_id: invoiceId }).first('id'),
  ]);
  const chargeAttemptsById = new Map();
  const chargeAttemptsByKey = new Map();
  for (const att of chargeAttempts || []) {
    if (att.id) chargeAttemptsById.set(String(att.id), att);
    if (att.idempotency_key) chargeAttemptsByKey.set(String(att.idempotency_key), att);
  }
  const pmIds = [...new Set(failedRows.map((r) => r.payment_method_id).filter(Boolean))];
  const pmRows = pmIds.length
    ? await database('payment_methods').whereIn('id', pmIds).select('id', 'method_type')
    : [];
  const methodTypeById = new Map((pmRows || []).map((pm) => [String(pm.id), pm.method_type]));
  const latestAt = failedRows.length ? new Date(failedRows[failedRows.length - 1].created_at) : null;
  const hasDeliveredFallbackEmail = latestAt && Number.isFinite(latestAt.getTime())
    ? await hasInvoiceEmailDeliveredSince(database, invoiceId, latestAt)
    : false;
  return {
    invoice: prepayTerm ? { ...invoice, annual_prepay_term_id: prepayTerm.id } : invoice,
    failedRows,
    auditRows,
    chargeAttempts: chargeAttempts || [],
    chargeAttemptsById,
    chargeAttemptsByKey,
    methodTypeById,
    unresolvedFence,
    hasDeliveredFallbackEmail,
  };
}

async function hasActivePlanOrStoppedDunning(database, invoiceId) {
  const [plan, seq] = await Promise.all([
    database('payment_plans').where({ invoice_id: invoiceId, status: 'active' }).first('id'),
    database('invoice_followup_sequences').where({ invoice_id: invoiceId, status: 'stopped' }).first('id'),
  ]);
  return Boolean(plan || seq);
}

async function loadChargeableSavedCardForInvoice(database, invoice) {
  const customer = await database('customers')
    .where({ id: invoice.customer_id })
    .whereNull('deleted_at')
    .first('id', 'autopay_enabled', 'autopay_paused_until', 'autopay_payment_method_id', 'ach_status', 'billing_mode', 'monthly_rate', 'waveguard_tier', 'deleted_at');
  if (!customer || !(await customerOnAutopay(customer, { db: database }))) return null;
  const pm = await getChargeableAutopayMethod(customer, database);
  if (!pm?.id || isBankMethodType(pm.method_type)) return null;
  if (await hasActivePlanOrStoppedDunning(database, invoice.id)) return null;
  if (await billByInvoiceInvoice(database, invoice)) return null;
  return pm;
}

function resolveChargeVisitScope(invoice) {
  // Service-record-only invoices lacking a direct scheduled_service_id cannot
  // assert requireInvoiceScheduledServiceBinding under lock; hold for a person.
  if (!invoice.scheduled_service_id && invoice.service_record_id) return { blocked: true };
  if (!invoice.scheduled_service_id) {
    return { blocked: false, opts: { requireSelfPayCustomerId: invoice.customer_id } };
  }
  return {
    blocked: false,
    opts: {
      requireSelfPayScheduledServiceId: invoice.scheduled_service_id,
      requireInvoiceScheduledServiceBinding: true,
      requireCompletedVisit: true,
      requirePerformedVisit: true,
      allowIssuedInvoiceCloseoutFor: invoice.id,
      requireNoUnappliedVisitPrepayment: true,
    },
  };
}

async function assertVisitBillingTermsUnchanged(trx, liveInv) {
  if (!liveInv?.scheduled_service_id) return;
  const visit = await trx('scheduled_services')
    .where({ id: liveInv.scheduled_service_id, customer_id: liveInv.customer_id })
    .first();
  const customer = await trx('customers')
    .where({ id: liveInv.customer_id })
    .first('billing_mode', 'waveguard_tier', 'monthly_rate');
  if (visit && await annualPrepayCoversVisit(visit, trx, { throwOnError: true })) {
    throw Object.assign(
      new Error('Visit is now covered by an annual prepay term under lock; skipping charge.'),
      { code: 'SMART_RETRY_STATE_DRIFT' },
    );
  }
  const lane = customer ? resolveBillingLane(customer) : null;
  if (lane && ['monthly_membership', 'annual_prepay'].includes(lane.mode)) {
    throw Object.assign(
      new Error(`Customer billing lane (${lane.mode}) covers routine visits under lock; skipping charge.`),
      { code: 'SMART_RETRY_STATE_DRIFT' },
    );
  }
}

async function hasEpisodeScaEvidence(database, invoiceId) {
  const [scaAttempt, scaPayment] = await Promise.all([
    database('stripe_invoice_charge_attempts')
      .where({ invoice_id: invoiceId })
      .whereRaw("LOWER(COALESCE(decline_code, '')) = 'authentication_required'")
      .first('id'),
    database('payments')
      .where({ status: 'failed' })
      .whereRaw("metadata->>'invoice_id' = ?", [String(invoiceId)])
      .whereRaw("LOWER(COALESCE(metadata->>'decline_code', '')) = 'authentication_required'")
      .first('id'),
  ]);
  return Boolean(scaAttempt || scaPayment);
}

function buildLockedRetryStateVerifier({
  invoiceId,
  expectedRung,
  expectedScheduledServiceId = null,
  expectedServiceRecordId = null,
  createdAfter,
  now,
}) {
  return async (trx) => {
    if (!trx) return;
    const liveCtx = await loadInvoiceEpisodeContext(trx, invoiceId, { checkFence: false });
    const liveInv = liveCtx.invoice;
    const liveVisitId = liveInv?.scheduled_service_id || null;
    const liveRecordId = liveInv?.service_record_id || null;
    if (!expectedScheduledServiceId && (liveVisitId || liveRecordId)) {
      throw Object.assign(
        new Error('Visit or service record was attached to account-only invoice under lock; skipping charge.'),
        { code: 'SMART_RETRY_STATE_DRIFT' },
      );
    }
    if (expectedScheduledServiceId && (
      String(liveVisitId || '') !== String(expectedScheduledServiceId)
      || String(liveRecordId || '') !== String(expectedServiceRecordId || '')
    )) {
      throw Object.assign(
        new Error('Invoice visit linkage changed under lock; skipping charge.'),
        { code: 'SMART_RETRY_STATE_DRIFT' },
      );
    }
    if (liveInv && await billByInvoiceInvoice(trx, liveInv)) {
      throw Object.assign(
        new Error('Invoice resolves to commercial Net terms under lock; skipping charge.'),
        { code: 'SMART_RETRY_STATE_DRIFT' },
      );
    }
    await assertVisitBillingTermsUnchanged(trx, liveInv);
    const liveState = evaluateFailedInvoiceRetryState({
      ...liveCtx,
      hasUnresolvedFence: false, // Stripe holds this attempt's own durable claim inside trx
      createdAfter,
      now,
    });
    if (liveState.action !== 'retry_charge' || liveState.rung !== expectedRung) {
      throw Object.assign(
        new Error(`Retry eligibility changed under lock (${liveState.reason || liveState.action}); skipping charge.`),
        { code: 'SMART_RETRY_STATE_DRIFT' },
      );
    }
  };
}

function buildSmartRetryChargeOptions(invoice, state, visitScopeOpts, { createdAfter, now } = {}) {
  return {
    customerInitiated: false,
    skipAccountCreditAutoApply: true,
    requireCardMethod: true,
    maxAuthorizedChargeCents: Math.min(state.dueCents, state.originalBaseCents),
    maxAuthorizedTotalCents: state.originalAttemptTotalCents,
    requireAutopayForCustomerId: invoice.customer_id,
    ...visitScopeOpts,
    refuseWhenDunningStopped: true,
    refuseWhenActivePaymentPlan: true,
    refuseWhenAutopayOptedOut: true,
    assertBeforeMoneyMoves: buildLockedRetryStateVerifier({
      invoiceId: invoice.id,
      expectedRung: state.rung,
      expectedScheduledServiceId: invoice.scheduled_service_id || null,
      expectedServiceRecordId: invoice.service_record_id || null,
      createdAfter,
      now,
    }),
  };
}

function didChargeAttemptReachStripe(err) {
  return Boolean(
    err?.wavesCardDecline
    || err?.code === 'STRIPE_AMBIGUOUS_OUTCOME'
    || err?.code === 'STRIPE_CHARGED_DB_FAILED',
  );
}

async function executeSmartCardRetry({ database, invoice, state, createdAfter, now, chargeSavedCard, results }) {
  const visitScope = resolveChargeVisitScope(invoice);
  if (visitScope.blocked) { results.skipped += 1; return false; }
  const pm = await loadChargeableSavedCardForInvoice(database, invoice);
  if (!pm) { results.skipped += 1; return false; }
  try {
    const paid = await chargeSavedCard(
      invoice.id,
      pm.id,
      buildSmartRetryChargeOptions(invoice, state, visitScope.opts, { createdAfter, now }),
    );
    await recordSmartRetryAudit(database, {
      action: AUDIT_ACTION_RUNG,
      invoiceId: invoice.id,
      metadata: { rung: state.rung, outcome: paid?.status || 'paid', payment_id: paid?.paymentId || null },
    });
    results.retried += 1;
    results.succeeded += 1;
    await require('./agent-control/auto-run-recorder').recordAutonomousRun({
      workflowId: 'failed_card_smart_retry',
      sourceRunId: `smart-retry:${invoice.id}:${state.rung}`,
      idempotencyKey: `smart-retry:${invoice.id}:${state.rung}`,
      summary: `Smart-retried failed card on invoice ${invoice.invoice_number || invoice.id} (rung ${state.rung})`,
      link: `/admin/invoices?invoice=${invoice.id}`,
      disposition: 'applied',
    });
    return true;
  } catch (err) {
    if (!didChargeAttemptReachStripe(err)) {
      results.skipped += 1;
      logger.info(`[invoice-card-smart-retry] pre-charge guard skipped invoice ${invoice.id}: ${err.message}`);
      await ringPromoChargeBlocked(err, invoice.id);
      return false;
    }
    await recordSmartRetryAudit(database, {
      action: AUDIT_ACTION_RUNG,
      invoiceId: invoice.id,
      metadata: {
        rung: state.rung,
        outcome: err?.code || 'declined',
        decline_code: err?.wavesCardDecline?.declineCode || null,
      },
    });
    results.retried += 1;
    results.declined += 1;
    return true;
  }
}

function buildPayLinkOwnerVerifier(latestAt) {
  return async (claimedInvoice, trx) => {
    if (!isInvoiceEligibleForSmartRetry(claimedInvoice, { allowSendingStatus: true })) {
      return 'Invoice is no longer collectible — pay-link email cancelled.';
    }
    if (!claimedInvoice.scheduled_service_id && claimedInvoice.service_record_id) {
      return 'Service-record-only invoice requires office review — pay-link email cancelled.';
    }
    if (await hasUnresolvedInvoiceFence(trx, claimedInvoice.id, { readOnly: true })) {
      return 'Invoice has an unresolved Stripe attempt — pay-link email cancelled.';
    }
    if (await hasEpisodeScaEvidence(trx, claimedInvoice.id)) {
      return 'Invoice requires cardholder authentication (SCA) — pay-link email cancelled.';
    }
    if (await hasActivePlanOrStoppedDunning(trx, claimedInvoice.id)) {
      return 'Invoice has an active payment plan or stopped dunning — pay-link email cancelled.';
    }
    if (await billByInvoiceInvoice(trx, claimedInvoice)) {
      return 'Commercial Net-terms invoice stays on its agreement terms — pay-link email cancelled.';
    }
    const payer = await payerService.resolveForInvoice({
      database: trx,
      customerId: claimedInvoice.customer_id,
      scheduledServiceId: claimedInvoice.scheduled_service_id || null,
      throwOnError: true,
    });
    if (payer?.payerId) return 'Invoice resolves to a third-party payer — pay-link email cancelled.';
    const hold = await messagingHeldByCollectionHold(claimedInvoice.customer_id, trx);
    if (hold?.held) return 'Customer has an active collections/messaging hold — pay-link email deferred.';
    const [priorLink, priorEmail] = await Promise.all([
      trx('audit_log')
        .where({ resource_type: 'invoice', resource_id: claimedInvoice.id, action: AUDIT_ACTION_PAY_LINK })
        .first('id'),
      hasInvoiceEmailDeliveredSince(trx, claimedInvoice.id, latestAt),
    ]);
    if (priorLink || priorEmail) return 'Pay-link fallback email was already sent for this invoice.';
    return null;
  };
}

async function preflightPayLinkEmail(database, invoice) {
  try {
    if (!invoice.scheduled_service_id && invoice.service_record_id) return { ok: false, email: null };
    const [hold, blocked, netTerms, payer, customer, prefs] = await Promise.all([
      messagingHeldByCollectionHold(invoice.customer_id, database),
      hasActivePlanOrStoppedDunning(database, invoice.id),
      billByInvoiceInvoice(database, invoice),
      payerService.resolveForInvoice({
        database,
        customerId: invoice.customer_id,
        scheduledServiceId: invoice.scheduled_service_id || null,
        throwOnError: true,
      }),
      database('customers').where({ id: invoice.customer_id }).whereNull('deleted_at').first(),
      database('notification_prefs').where({ customer_id: invoice.customer_id }).first(),
    ]);
    if (hold?.held || blocked || netTerms || payer?.payerId || !customer) return { ok: false, email: null };
    const { recipient } = invoiceRecipientFor(customer, prefs || {}, null);
    const email = String(recipient?.email || '').trim().toLowerCase();
    return SIMPLE_EMAIL_RE.test(email) ? { ok: true, email } : { ok: false, email: null };
  } catch (err) {
    logger.warn(`[invoice-card-smart-retry] pay-link preflight failed for invoice ${invoice.id} — fail closed: ${err.message}`);
    return { ok: false, email: null };
  }
}

async function executePayLinkEmailFallback({ database, invoice, state, sendInvoice, results }) {
  const preflight = await preflightPayLinkEmail(database, invoice);
  if (!preflight.ok) {
    results.skipped += 1;
    return false;
  }
  const updatedAtMs = invoice.updated_at ? new Date(invoice.updated_at).getTime() : NaN;
  try {
    const outcome = await sendInvoice(invoice.id, {
      channels: ['email'],
      operatorInitiated: false,
      skipAccountCreditAutoApply: true,
      adoptsQueuedInvoiceSend: false,
      expectedRecipients: { email: preflight.email },
      expectedTotal: Number(invoice.total),
      expectedVersion: {
        updatedAtMs: Number.isFinite(updatedAtMs) ? updatedAtMs : null,
        digest: approvedInvoiceVersionDigest(invoice),
        verifyOwner: buildPayLinkOwnerVerifier(state.latestAt),
      },
      refusalOnly: true,
    });
    if (outcome?.code === 'COLLECTION_HOLD_DEFER' || outcome?.email?.code === 'COLLECTION_HOLD_DEFER') {
      results.skipped += 1;
      return false;
    }
    if (outcome?.email?.deliveryOutcome === 'uncertain') {
      // Provider handoff may have succeeded; record durable marker so we never send a duplicate.
      await recordSmartRetryAudit(database, {
        action: AUDIT_ACTION_PAY_LINK,
        invoiceId: invoice.id,
        metadata: { reason: state.reason, decline_code: state.declineCode || null, outcome: 'uncertain' },
      });
      results.skipped += 1;
      return false;
    }
    if (!outcome?.email?.ok) {
      results.skipped += 1;
      return false;
    }
    await recordSmartRetryAudit(database, {
      action: AUDIT_ACTION_PAY_LINK,
      invoiceId: invoice.id,
      metadata: { reason: state.reason, decline_code: state.declineCode || null },
    });
    results.payLinksSent += 1;
    await require('./agent-control/auto-run-recorder').recordAutonomousRun({
      workflowId: 'failed_card_smart_retry',
      sourceRunId: `smart-retry-paylink:${invoice.id}`,
      idempotencyKey: `smart-retry-paylink:${invoice.id}`,
      summary: `Sent failed-card pay link for invoice ${invoice.invoice_number || invoice.id}`,
      link: `/admin/invoices?invoice=${invoice.id}`,
      disposition: 'applied',
    });
    return true;
  } catch (err) {
    results.failed += 1;
    logger.warn(`[invoice-card-smart-retry] pay-link email failed for invoice ${invoice.id}: ${err.message}`);
    return false;
  }
}

async function candidateFailedCardInvoicePage(database, createdAfter, limit, after = null) {
  let query = database('payments as p')
    .join('invoices as i', function joinInv() {
      this.on(database.raw("p.metadata->>'invoice_id' = i.id::text"));
    })
    .where('p.status', 'failed')
    .whereNull('p.superseded_by_payment_id')
    .whereRaw("p.metadata->>'source' = ?", [FAILED_CARD_SOURCE])
    .whereRaw("COALESCE((p.metadata->>'ambiguous_outcome')::boolean, false) = false")
    .whereIn('i.status', RETRYABLE_INVOICE_STATUSES)
    .whereNull('i.paid_at')
    .whereNull('i.archived_at')
    .whereNull('i.payer_id')
    .whereNull('i.payer_statement_id')
    .whereNull('i.annual_prepay_term_id')
    .whereNull('i.visit_completion_packet_id')
    .whereNotExists(function noPriorPayLink() {
      this.select(database.raw('1'))
        .from('audit_log as al')
        .whereRaw('al.resource_id = i.id')
        .where('al.resource_type', 'invoice')
        .where('al.action', AUDIT_ACTION_PAY_LINK);
    })
    .groupBy('i.id')
    .havingRaw('MIN(p.created_at) > ?', [createdAfter]);

  if (after && after.firstFailedAtExact && after.invoiceId != null) {
    query = query.havingRaw('(MIN(p.created_at), i.id) > (?::timestamptz, ?)', [after.firstFailedAtExact, after.invoiceId]);
  }
  return query
    .orderByRaw('MIN(p.created_at) ASC, i.id ASC')
    .limit(limit)
    .select('i.id as invoice_id', database.raw('MIN(p.created_at)::text AS first_failed_at_exact'));
}

async function processOneFailedCardInvoice({ database, invoiceId, createdAfter, now, charger, sender, results }) {
  results.scanned += 1;
  try {
    const ctx = await loadInvoiceEpisodeContext(database, invoiceId);
    const state = evaluateFailedInvoiceRetryState({
      ...ctx,
      hasUnresolvedFence: ctx.unresolvedFence,
      createdAfter,
      now,
    });
    if (state.action === 'retry_charge') {
      return await executeSmartCardRetry({ database, invoice: ctx.invoice, state, createdAfter, now, chargeSavedCard: charger, results });
    }
    if (state.action === 'send_pay_link') {
      return await executePayLinkEmailFallback({ database, invoice: ctx.invoice, state, sendInvoice: sender, results });
    }
    results.skipped += 1;
    return false;
  } catch (err) {
    results.failed += 1;
    logger.warn(`[invoice-card-smart-retry] failed processing invoice ${invoiceId} — continuing batch: ${err.message}`);
    return false;
  }
}

async function processFailedCardSmartRetryBatch({
  database = db,
  now = new Date(),
  config = failedCardSmartRetryConfigFromEnv(),
  chargeSavedCard,
  sendInvoice,
} = {}) {
  const hasCutoff = config.createdAfter instanceof Date && Number.isFinite(config.createdAfter.getTime());
  const results = {
    cutoffProblem: hasCutoff ? null : (config.createdAfterProblem || 'unset'),
    reconciled: 0,
    scanned: 0,
    retried: 0,
    succeeded: 0,
    declined: 0,
    payLinksSent: 0,
    skipped: 0,
    failed: 0,
  };
  if (!hasCutoff) return results;

  const recon = await reconcilePaidInvoiceFailedCardAttempts(database);
  results.reconciled = recon.superseded;

  const maxActions = Math.max(1, Number(config.limit || DEFAULT_LIMIT));
  const pageSize = Math.max(maxActions * 3, PAGE_SIZE_FLOOR);
  const charger = chargeSavedCard || ((id, pmId, opts) => require('./stripe').chargeInvoiceWithSavedCard(id, pmId, opts));
  const sender = sendInvoice || ((id, opts) => require('./invoice').sendViaSMSAndEmail(id, opts));
  let actionsTaken = 0;
  let cursor = null;

  while (actionsTaken < maxActions) {
    const page = await candidateFailedCardInvoicePage(database, config.createdAfter, pageSize, cursor);
    if (!page.length) break;
    for (const entry of page) {
      if (actionsTaken >= maxActions) break;
      cursor = { firstFailedAtExact: entry.first_failed_at_exact || null, invoiceId: entry.invoice_id };
      if (await processOneFailedCardInvoice({
        database, invoiceId: entry.invoice_id, createdAfter: config.createdAfter, now, charger, sender, results,
      })) {
        actionsTaken += 1;
      }
    }
    if (page.length < pageSize) break;
  }
  return results;
}

module.exports = {
  SMART_RETRY_OFFSETS_DAYS,
  MIN_RETRY_GAP_HOURS,
  SOFT_DECLINE_CODES,
  HARD_DECLINE_CODES,
  AUDIT_ACTION_RUNG,
  AUDIT_ACTION_PAY_LINK,
  failedCardSmartRetryConfigFromEnv,
  classifyFailedCardDecline,
  isInvoiceEligibleForSmartRetry,
  evaluateFailedInvoiceRetryState,
  supersedePaidInvoiceFailedCardAttempts,
  reconcilePaidInvoiceFailedCardAttempts,
  buildPayLinkOwnerVerifier,
  processFailedCardSmartRetryBatch,
};
