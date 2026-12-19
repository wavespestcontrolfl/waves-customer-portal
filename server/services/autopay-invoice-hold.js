'use strict';

// Shared invoice-level Auto Pay hold predicate across invoice-followups, stale-hold timeout,
// and customer-dunning (strict allowlist + affirmative card evidence + Stripe fences + smart retry).
const defaultDb = require('../models/db');
const logger = require('./logger');
const { savepointScope } = require('../utils/savepoint-read');
const { customerOnAutopay, getChargeableAutopayMethod, isBankMethodType, isPaused } = require('./autopay-eligibility');
const { MAX_RETRY_RUNGS, ATTEMPT_RECOVERY, monthlyAttemptRecovery } = require('./retry-collectibility');
const { TERMINAL_SCHEDULED_SERVICE_STATUSES } = require('./scheduled-service-statuses');
const { failedCardSmartRetryLive } = require('../config/feature-gates');
const {
  SOFT_DECLINE_CODES, HARD_DECLINE_CODES, AUDIT_ACTION_RUNG, AUDIT_ACTION_PAY_LINK,
  failedCardSmartRetryConfigFromEnv, classifyFailedCardDecline, evaluateFailedInvoiceRetryState,
} = require('./invoice-card-smart-retry');
const { isInvoiceCardChargeSkippedAtCloseout } = require('./closeout-card-skip');

const COLLECTIBLE_INVOICE_STATUSES = Object.freeze(['sent', 'viewed', 'overdue']);
const FAILED_CARD_SOURCE = 'card_on_file_failed_attempt';
const TERMINAL_DECLINE_CODES = Object.freeze([...HARD_DECLINE_CODES, ...SOFT_DECLINE_CODES]);
const OFF_GATEWAY_PAID_TENDER = "p.status = 'paid' AND p.processor IS NULL AND p.stripe_charge_id IS NULL AND p.stripe_payment_intent_id IS NULL";
const BANK_METHOD_TYPES_SQL = "'ach', 'us_bank_account', 'bank', 'bank_account'";
const BANK_METHOD_TYPES = Object.freeze(new Set(['ach', 'us_bank_account', 'bank', 'bank_account']));
const IN_FLIGHT_PAYMENT_STATUSES = Object.freeze(new Set(['processing', 'pending']));
const RECONCILIATION_FENCE_CODES = Object.freeze(new Set(['STRIPE_CHARGE_IN_PROGRESS', 'STRIPE_AMBIGUOUS_OUTCOME', 'STRIPE_CHARGED_DB_FAILED']));
const isBankType = (t) => (typeof isBankMethodType === 'function' ? isBankMethodType(t) : BANK_METHOD_TYPES.has(String(t || '').trim().toLowerCase()));
const isTempPaused = (c, now) => Boolean(c && c.autopay_enabled !== false && c.autopay_paused_until && (typeof isPaused === 'function' ? isPaused(c, now) : true));
const isScaCode = (c) => String(c || '').trim().toLowerCase() === 'authentication_required';

const parseJsonObject = (raw) => {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { const parsed = JSON.parse(raw); return parsed && typeof parsed === 'object' ? parsed : {}; } catch { return {}; }
};
const isCollectibleStatus = (invoice) => Boolean(invoice)
  && COLLECTIBLE_INVOICE_STATUSES.includes(String(invoice.status || '').trim().toLowerCase());
const allAttemptsAreKnownCardDeclines = (attempts) => Array.isArray(attempts) && attempts.length > 0 && attempts.every((att) => (
  String(att?.status || '').trim().toLowerCase() === 'failed' && classifyFailedCardDecline(att?.decline_code) !== 'unknown'
));
const paymentMetadataMethodTypes = (meta) => [meta?.payment_method_type, meta?.payment_method, meta?.stripe_decline?.payment_method_type]
  .map((v) => String(v || '').trim().toLowerCase()).filter(Boolean);
function attemptCardTypeFromPayments(attempt, ownPaymentRows) {
  for (const row of ownPaymentRows || []) {
    const meta = parseJsonObject(row.metadata);
    const idMatch = meta.saved_card_attempt_id && String(meta.saved_card_attempt_id) === String(attempt.id);
    const keyMatch = attempt.idempotency_key && meta.idempotency_key && String(meta.idempotency_key) === String(attempt.idempotency_key);
    if (!idMatch && !keyMatch) continue;
    const types = paymentMetadataMethodTypes(meta);
    if (types.length) return types[0];
  }
  return null;
}
async function loadPaymentMethodTypes(database, attempts, ownPaymentRows) {
  const pmIds = [...new Set([...attempts.map((a) => a.payment_method_id), ...(ownPaymentRows || []).map((p) => p.payment_method_id)].filter(Boolean))];
  if (!pmIds.length) return new Map();
  const rows = await database('payment_methods').whereIn('id', pmIds).select('id', 'method_type');
  return new Map((rows || []).map((pm) => [String(pm.id), String(pm.method_type || '').trim().toLowerCase()]));
}
function allAttemptsConfirmedCard(attempts, ownPaymentRows, pmById) {
  return attempts.every((att) => {
    const pmType = att.payment_method_id ? pmById.get(String(att.payment_method_id)) : null;
    if (pmType) return pmType === 'card' && !isBankType(pmType);
    const metaType = attemptCardTypeFromPayments(att, ownPaymentRows);
    return metaType === 'card' && !isBankType(metaType);
  });
}
async function hasReconciliationPending(database, invoiceId) {
  try { await require('./stripe').assertNoInvoiceChargeReconciliationPending(invoiceId, database, { readOnly: true }); return false; } catch (err) {
    if (RECONCILIATION_FENCE_CODES.has(err?.code)) return true;
    throw err;
  }
}
async function hasOpenVisitOrActivePlan(database, invoice) {
  const visitId = await require('./bill-by-invoice').invoiceVisitId(database, invoice);
  if (visitId) {
    const visit = await database('scheduled_services').where({ id: visitId }).first('status');
    const st = String(visit?.status || '').trim().toLowerCase();
    if (visit && (!st || !TERMINAL_SCHEDULED_SERVICE_STATUSES.includes(st))) return true;
  }
  return Boolean(await database('payment_plans').where({ invoice_id: invoice.id, status: 'active' }).first('id'));
}

function invoicePaymentMatches(payment, invoiceId, invoiceNumber) {
  const meta = parseJsonObject(payment?.metadata);
  const metaInvoiceId = meta.invoice_id || meta.waves_invoice_id || null;
  if (metaInvoiceId) return String(metaInvoiceId) === String(invoiceId);
  const num = String(invoiceNumber || '').trim().toLowerCase();
  return Boolean(num) && String(payment?.description || '').toLowerCase().includes(num);
}
const isOffGatewayPaidTender = (payment) => String(payment?.status || '').toLowerCase() === 'paid'
  && !payment?.processor && !payment?.stripe_charge_id && !payment?.stripe_payment_intent_id;
function isUnresolvedAmbiguousPayment(payment, meta) {
  const ambiguous = meta.ambiguous_outcome === true || (meta.source === FAILED_CARD_SOURCE && meta.ambiguous_outcome !== false);
  return ambiguous && (!payment?.superseded_by_payment_id || String(payment.superseded_by_payment_id) === String(payment.id));
}
function isLiveOwnPaymentRisk(payment) {
  if (String(payment?.status || '').toLowerCase() !== 'failed') return false;
  const meta = parseJsonObject(payment?.metadata);
  if (isUnresolvedAmbiguousPayment(payment, meta)) return true;
  return [meta.decline_code, meta.stripe_decline?.decline_code, meta.stripe_decline?.code].some(isScaCode);
}
function isBlockingOwnInvoicePayment(payment, opts) {
  if (opts?.liveRiskOnly) return isLiveOwnPaymentRisk(payment);
  if (String(payment?.status || '').toLowerCase() !== 'failed') return !isOffGatewayPaidTender(payment);
  return isLiveOwnPaymentRisk(payment) || paymentMetadataMethodTypes(parseJsonObject(payment?.metadata)).some((t) => isBankType(t));
}

async function readPaymentSignals(database, invoice, opts) {
  const invId = String(invoice.id);
  const invNum = String(invoice.invoice_number || '').trim().toLowerCase();
  const rows = await database('payments')
    .where({ customer_id: invoice.customer_id })
    .where(function relevantPayments() {
      this.whereIn('status', ['processing', 'pending'])
        .orWhere(function pendingRetry() {
          this.where('status', 'failed').whereNull('superseded_by_payment_id')
            .whereRaw('COALESCE(retry_count, 0) < ?', [MAX_RETRY_RUNGS]).whereNotNull('next_retry_at');
        })
        .orWhereRaw("metadata->>'invoice_id' = ?", [invId])
        .orWhereRaw("metadata->>'waves_invoice_id' = ?", [invId]);
      if (invNum) {
        this.orWhereRaw("metadata->>'invoice_id' IS NULL AND metadata->>'waves_invoice_id' IS NULL AND POSITION(? IN LOWER(COALESCE(description, ''))) > 0", [invNum]);
      }
    })
    .select('id', 'status', 'next_retry_at', 'retry_count', 'failure_reason', 'processor', 'stripe_charge_id', 'stripe_payment_intent_id', 'description', 'metadata', 'created_at', 'superseded_by_payment_id', 'payment_method_id', 'amount', 'base_amount_cents')
    .orderBy('created_at', 'asc');
  const ownPaymentRows = [];
  const failedCardRows = [];
  for (const row of rows || []) {
    const status = String(row.status || '').toLowerCase();
    const matchesOwn = invoicePaymentMatches(row, invoice.id, invoice.invoice_number);
    if (opts?.liveRiskOnly && !matchesOwn) continue;
    if (IN_FLIGHT_PAYMENT_STATUSES.has(status) || monthlyAttemptRecovery(row) === ATTEMPT_RECOVERY.ARMED) {
      return { blocked: true, ownPaymentRows, failedCardRows };
    }
    if (!matchesOwn) continue;
    if (isBlockingOwnInvoicePayment(row, opts)) return { blocked: true, ownPaymentRows, failedCardRows };
    ownPaymentRows.push(row);
    const meta = parseJsonObject(row.metadata);
    if (status === 'failed' && !row.superseded_by_payment_id && meta.source === FAILED_CARD_SOURCE) {
      failedCardRows.push(row);
    }
  }
  return { blocked: false, ownPaymentRows, failedCardRows };
}

async function customerHasRetryableCard(database, customer, invoiceCustomerId, now) {
  const cust = customer || await database('customers').where({ id: invoiceCustomerId }).first();
  if (!cust || cust.autopay_enabled === false) return false;
  const unpaused = { ...cust, autopay_paused_until: null };
  if (!await customerOnAutopay(unpaused, { db: database, failClosed: true, now })) return false;
  if (typeof getChargeableAutopayMethod !== 'function') return true;
  const pm = await getChargeableAutopayMethod(unpaused, database, { rethrow: true, now });
  // Match stripe.js requireCardMethod: legacy null/blank method_type is rejected before charging.
  return Boolean(pm?.id && String(pm.method_type || '').trim().toLowerCase() === 'card');
}
function activeSmartRetryCutoff(invoice, failedCardRows) {
  if (!failedCardSmartRetryLive() || !failedCardRows.length) return null;
  if (!invoice.scheduled_service_id && invoice.service_record_id) return null;
  const { createdAfter } = failedCardSmartRetryConfigFromEnv();
  return createdAfter instanceof Date && Number.isFinite(createdAfter.getTime()) ? createdAfter : null;
}
async function isSmartRetryStillPending(database, invoice, attempts, failedCardRows, pmById, { customer = null, now = new Date() } = {}) {
  const createdAfter = activeSmartRetryCutoff(invoice, failedCardRows);
  if (!createdAfter || await require('./bill-by-invoice').billByInvoiceInvoice(database, invoice)) return false;
  const prepayTerm = await database('annual_prepay_terms').where({ prepay_invoice_id: invoice.id }).first('id');
  const audits = await database('audit_log')
    .where({ resource_type: 'invoice', resource_id: invoice.id })
    .whereIn('action', [AUDIT_ACTION_RUNG, AUDIT_ACTION_PAY_LINK])
    .orderBy('created_at', 'asc').select('id', 'action', 'created_at', 'metadata');
  const state = evaluateFailedInvoiceRetryState({
    invoice: prepayTerm ? { ...invoice, annual_prepay_term_id: prepayTerm.id } : invoice,
    failedRows: failedCardRows, auditRows: audits || [], chargeAttempts: attempts,
    chargeAttemptsById: new Map(attempts.filter((a) => a.id).map((a) => [String(a.id), a])),
    chargeAttemptsByKey: new Map(attempts.filter((a) => a.idempotency_key).map((a) => [String(a.idempotency_key), a])),
    methodTypeById: pmById, hasUnresolvedFence: false, hasDeliveredFallbackEmail: false, createdAfter, now,
  });
  const dueCents = Math.round(require('./invoice-helpers').invoiceAmountDue(invoice) * 100);
  if (Number.isInteger(state.originalBaseCents) && dueCents > state.originalBaseCents) return false;
  const pending = state.action === 'retry_charge' || (state.action === 'skip' && state.reason === 'not_due_yet');
  return pending ? customerHasRetryableCard(database, customer, invoice.customer_id, now) : false;
}
async function loadInvoiceIfNeeded(database, invoiceOrId) {
  const complete = invoiceOrId && typeof invoiceOrId === 'object'
    && invoiceOrId.id && invoiceOrId.customer_id !== undefined && invoiceOrId.status !== undefined
    && invoiceOrId.total !== undefined && invoiceOrId.invoice_number !== undefined
    && invoiceOrId.scheduled_service_id !== undefined && invoiceOrId.service_record_id !== undefined;
  if (complete) return invoiceOrId;
  const invoiceId = typeof invoiceOrId === 'string' ? invoiceOrId : invoiceOrId?.id;
  return invoiceId ? database('invoices').where({ id: invoiceId }).first() : null;
}
async function classifyInvoiceDeclineState(database, invoiceOrId, invoiceId, { customer, now }) {
  const probe = await database('stripe_invoice_charge_attempts').where({ invoice_id: invoiceId }).first('id');
  if (!probe) return 'none';
  const invoice = await loadInvoiceIfNeeded(database, invoiceOrId);
  if (!isCollectibleStatus(invoice) || await hasReconciliationPending(database, invoice.id)) return 'blocked';
  const attempts = await database('stripe_invoice_charge_attempts')
    .where({ invoice_id: invoice.id }).select('id', 'status', 'decline_code', 'payment_method_id', 'idempotency_key', 'created_at');
  if (!allAttemptsAreKnownCardDeclines(attempts) || await hasOpenVisitOrActivePlan(database, invoice)) return 'blocked';
  const { blocked, ownPaymentRows, failedCardRows } = await readPaymentSignals(database, invoice);
  if (blocked) return 'blocked';
  const pmById = await loadPaymentMethodTypes(database, attempts, ownPaymentRows);
  if (ownPaymentRows.some((p) => p.payment_method_id && isBankType(pmById.get(String(p.payment_method_id))))) return 'blocked';
  if (!allAttemptsConfirmedCard(attempts, ownPaymentRows, pmById)) return 'blocked';
  return (await isSmartRetryStillPending(database, invoice, attempts, failedCardRows, pmById, { customer, now }))
    ? 'smart_retry_pending' : 'terminal';
}
function nonCollectibleBlocker(invoice) {
  if (!invoice) return 'invoice_missing';
  if (String(invoice.status || '').trim().toLowerCase() === 'processing') return 'invoice_processing';
  return isCollectibleStatus(invoice) ? null : 'invoice_not_collectible';
}
const isUnresolvedAttempt = (a) => ['claimed', 'ambiguous'].includes(String(a?.status || '').trim().toLowerCase()) && !a.resolved_at;
async function attemptSendBlocker(database, invoice, probe, opts) {
  const attempts = probe ? await database('stripe_invoice_charge_attempts')
    .where({ invoice_id: invoice.id }).select('id', 'status', 'decline_code', 'resolved_at', 'payment_method_id', 'idempotency_key', 'created_at') : [];
  if (attempts.some(isUnresolvedAttempt)) return 'reconciliation_pending';
  if (attempts.some((a) => isScaCode(a?.decline_code))) return 'sca_pending';
  const { blocked, ownPaymentRows, failedCardRows } = await readPaymentSignals(database, invoice, { liveRiskOnly: true });
  if (blocked) return 'payment_in_flight';
  if (!attempts.length) return null;
  const pmById = await loadPaymentMethodTypes(database, attempts, ownPaymentRows);
  return (await isSmartRetryStillPending(database, invoice, attempts, failedCardRows, pmById, opts))
    ? 'smart_retry_pending' : null;
}
async function invoiceActiveSendBlocker(database, invoiceOrId, opts) {
  const invoiceId = typeof invoiceOrId === 'string' ? invoiceOrId : invoiceOrId?.id;
  if (!invoiceId) return null;
  const statusRow = invoiceOrId?.status !== undefined
    ? invoiceOrId : await database('invoices').where({ id: invoiceId }).first('status');
  const statusBlocker = nonCollectibleBlocker(statusRow);
  if (statusBlocker) return statusBlocker;
  const probe = await database('stripe_invoice_charge_attempts').where({ invoice_id: invoiceId }).first('id');
  if (!probe && !opts?.checkIndependentFences) return null;
  const invoice = await loadInvoiceIfNeeded(database, invoiceOrId);
  const refreshedBlocker = nonCollectibleBlocker(invoice);
  if (refreshedBlocker) return refreshedBlocker;
  if (await hasReconciliationPending(database, invoice.id)) return 'reconciliation_pending';
  return attemptSendBlocker(database, invoice, probe, opts);
}
async function invoiceSkippedAtCloseoutWithoutLiveBlocker(database, invoiceOrId, { failClosed = true } = {}) {
  try {
    const invoice = await loadInvoiceIfNeeded(database, invoiceOrId);
    if (!invoice || !isCollectibleStatus(invoice)) return false;
    const skip = await isInvoiceCardChargeSkippedAtCloseout(database, invoice, { failClosed: true });
    if (!skip.skipped) return false;
    if (await hasReconciliationPending(database, invoice.id)) return false;
    if (await hasOpenVisitOrActivePlan(database, invoice)) return false;
    const { blocked } = await readPaymentSignals(database, invoice);
    return !blocked;
  } catch (err) {
    if (failClosed) throw err;
    return false;
  }
}

async function applyTerminalDeclineHoldRule(trx, invoice, customer, onAutopay, adoption) {
  const run = (fn) => (adoption ? fn(trx) : savepointScope(trx, fn));
  try {
    if (onAutopay) {
      if (await run((k) => invoiceSkippedAtCloseoutWithoutLiveBlocker(k, invoice, { failClosed: true }))) return false;
      return !await run((k) => invoiceHasTerminalSavedCardDecline(k, invoice, { customer, failClosed: true }));
    }
    if (isTempPaused(customer)) {
      if (await run((k) => require('./bill-by-invoice').billByInvoiceInvoice(k, invoice))) return false;
      return await run((k) => invoiceHeldUnderTemporaryPause(k, invoice, { customer, failClosed: true }));
    }
    return false;
  } catch (err) {
    if (adoption) throw err;
    logger.warn(`[invoice-followups] terminal card-decline check failed for invoice ${invoice.id} — keeping Auto Pay hold: ${err.message}`);
    return true;
  }
}
function followupPaymentSendHooks({ invoiceId, channel = 'sms', operatorInitiated = false, mdPending = false, defaultDatabase = defaultDb }) {
  if (operatorInitiated || mdPending) return {};
  const preSendCheck = ({ database } = {}) => activeSendBlockerAtDispatch(invoiceId, database || defaultDatabase);
  return {
    preSendCheck,
    ...(channel === 'sms' ? { providerPreSendCheck: ({ dbi } = {}) => preSendCheck({ database: dbi?.isTransaction ? dbi : undefined }) } : {}),
  };
}
async function activeSendBlockerAtDispatch(invoiceId, database = defaultDb, { now = new Date() } = {}) {
  try {
    const blocker = await invoiceActiveSendBlocker(database, invoiceId, { now, checkIndependentFences: true });
    if (!blocker) return { ok: true };
    if (blocker === 'invoice_not_collectible' || blocker === 'invoice_missing') {
      return { ok: false, code: 'INVOICE_NOT_COLLECTIBLE', reason: `Invoice is not collectible (${blocker})`, retryable: false };
    }
    return { ok: false, code: 'INVOICE_PAYMENT_BLOCKED', reason: `Invoice payment blocker active (${blocker})`, retryable: true };
  } catch (err) {
    return { ok: false, code: 'INVOICE_PAYMENT_CHECK_FAILED', reason: err.message, retryable: true };
  }
}
async function guardReleasedDeclineBeforeClaim(trx, liveSeq, invoice, claimStamp, helpers) {
  const blocker = await invoiceActiveSendBlocker(trx, invoice, { now: claimStamp });
  if (!blocker) return true;
  if (!liveSeq || blocker === 'invoice_not_collectible' || blocker === 'invoice_missing') return false;
  const floor = helpers.heldTouchFloor(claimStamp);
  const anchorAt = liveSeq.anchor_at || invoice.sent_at || invoice.sms_sent_at || invoice.created_at;
  const nextStepAt = helpers.computeNextTouchAt(anchorAt, liveSeq.step_index + 1);
  const ownStepAt = helpers.computeNextTouchAt(anchorAt, liveSeq.step_index);
  const retryDay = helpers.etDateString(helpers.firstEligibleFireAt(floor));
  const within = nextStepAt
    ? retryDay < helpers.etDateString(helpers.firstEligibleFireAt(nextStepAt))
    : !!ownStepAt && retryDay <= helpers.etDateString(new Date(ownStepAt.getTime() + helpers.finalStepHoldMaxMs));
  if (!within) return false;
  const q = trx('invoice_followup_sequences').where({ id: liveSeq.id, status: 'active', step_index: liveSeq.step_index })
    .where(function unclaimed() { this.whereNull('touch_claimed_at').orWhere('touch_claimed_at', '<', new Date(claimStamp.getTime() - helpers.touchClaimTtlMs)); });
  if (liveSeq.next_touch_at) q.whereRaw("date_trunc('milliseconds', next_touch_at) = ?", [new Date(liveSeq.next_touch_at)]);
  await q.update({ next_touch_at: floor, updated_at: trx.fn.now() });
  return false;
}
async function checkDeclineState(database, invoiceOrId, predicate, { customer = null, now = new Date(), failClosed = true } = {}) {
  const invoiceId = typeof invoiceOrId === 'string' ? invoiceOrId : invoiceOrId?.id;
  if (!invoiceId) return false;
  try { return predicate(await classifyInvoiceDeclineState(database, invoiceOrId, invoiceId, { customer, now })); } catch (err) {
    if (failClosed) throw err;
    return false;
  }
}
const invoiceHasTerminalSavedCardDecline = (database, invoiceOrId, opts) => checkDeclineState(database, invoiceOrId, (s) => s === 'terminal', opts);
const invoiceHeldUnderTemporaryPause = (database, invoiceOrId, opts) => checkDeclineState(database, invoiceOrId, (s) => s === 'smart_retry_pending' || s === 'blocked', opts);
async function autopayHoldsInvoice(database, invoice, customer, { failClosed = true, now = new Date() } = {}) {
  if (await customerOnAutopay(customer, { db: database, failClosed, now })) {
    if (await invoiceSkippedAtCloseoutWithoutLiveBlocker(database, invoice, { failClosed })) return false;
    return !await invoiceHasTerminalSavedCardDecline(database, invoice, { customer, now, failClosed });
  }
  return isTempPaused(customer, now) ? invoiceHeldUnderTemporaryPause(database, invoice, { customer, now, failClosed }) : false;
}
async function autopayHoldsInvoiceSet(customer, invoiceIds, { database = defaultDb, now = new Date(), failClosed = true } = {}) {
  const onAutopay = await customerOnAutopay(customer, { failClosed, now, db: database });
  const ids = Array.isArray(invoiceIds) ? invoiceIds : [];
  if (!ids.length) return onAutopay;
  if (!onAutopay && !isTempPaused(customer, now)) return false;
  for (const invoiceId of ids) {
    if (onAutopay) {
      if (await invoiceSkippedAtCloseoutWithoutLiveBlocker(database, invoiceId, { failClosed })) continue;
      if (!await invoiceHasTerminalSavedCardDecline(database, invoiceId, { customer, now, failClosed })) return true;
    } else if (await invoiceHeldUnderTemporaryPause(database, invoiceId, { customer, now, failClosed })) {
      return true;
    }
  }
  return false;
}

function terminalCardDeclineHoldSql(query) {
  const placeholders = TERMINAL_DECLINE_CODES.map(() => '?').join(', ');
  return query
    .whereExists(function hasTerminalCardDecline() {
      this.select(defaultDb.raw('1')).from('stripe_invoice_charge_attempts as a')
        .whereRaw('a.invoice_id = s.invoice_id').where('a.status', 'failed')
        .whereRaw(`LOWER(BTRIM(COALESCE(a.decline_code, ''))) IN (${placeholders})`, TERMINAL_DECLINE_CODES);
    })
    .whereNotExists(function noNonTerminalAttempt() {
      this.select(defaultDb.raw('1')).from('stripe_invoice_charge_attempts as a')
        .whereRaw('a.invoice_id = s.invoice_id')
        .whereRaw(`(a.status IS DISTINCT FROM 'failed' OR a.decline_code IS NULL OR LOWER(BTRIM(a.decline_code)) NOT IN (${placeholders}))`, TERMINAL_DECLINE_CODES);
    })
    .whereNotExists(function noUnresolvedOrphanCharge() {
      this.select(defaultDb.raw('1')).from('stripe_orphan_charges as o')
        .whereRaw('o.invoice_id = s.invoice_id').where('o.resolved', false);
    })
    .whereNotExists(function noOwnBlockingPayment() {
      this.select(defaultDb.raw('1')).from('payments as p')
        .join('invoices as ci', 'ci.id', 's.invoice_id').whereRaw('p.customer_id = s.customer_id')
        .whereRaw(`(p.metadata->>'invoice_id' = s.invoice_id::text OR p.metadata->>'waves_invoice_id' = s.invoice_id::text OR (p.metadata->>'invoice_id' IS NULL AND p.metadata->>'waves_invoice_id' IS NULL AND NULLIF(BTRIM(ci.invoice_number), '') IS NOT NULL AND POSITION(LOWER(BTRIM(ci.invoice_number)) IN LOWER(COALESCE(p.description, ''))) > 0))`)
        .whereRaw(`((p.status IS DISTINCT FROM 'failed' AND NOT (${OFF_GATEWAY_PAID_TENDER})) OR (p.status = 'failed' AND (((p.superseded_by_payment_id IS NULL OR p.superseded_by_payment_id = p.id) AND (COALESCE((p.metadata->>'ambiguous_outcome')::boolean, false) = true OR (p.metadata->>'source' = '${FAILED_CARD_SOURCE}' AND p.metadata->>'ambiguous_outcome' IS DISTINCT FROM 'false'))) OR LOWER(COALESCE(p.metadata->>'decline_code', '')) = 'authentication_required' OR LOWER(COALESCE(p.metadata->'stripe_decline'->>'decline_code', '')) = 'authentication_required' OR LOWER(COALESCE(p.metadata->'stripe_decline'->>'code', '')) = 'authentication_required' OR LOWER(COALESCE(p.metadata->>'payment_method_type', '')) IN (${BANK_METHOD_TYPES_SQL}) OR LOWER(COALESCE(p.metadata->>'payment_method', '')) IN (${BANK_METHOD_TYPES_SQL}) OR LOWER(COALESCE(p.metadata->'stripe_decline'->>'payment_method_type', '')) IN (${BANK_METHOD_TYPES_SQL}))))`);
    })
    .whereNotExists(function noCustomerInFlightPayment() {
      this.select(defaultDb.raw('1')).from('payments as p')
        .whereRaw('p.customer_id = s.customer_id').whereIn('p.status', ['processing', 'pending']);
    });
}

module.exports = {
  TERMINAL_DECLINE_CODES, autopayHoldsInvoice, applyTerminalDeclineHoldRule, guardReleasedDeclineBeforeClaim, activeSendBlockerAtDispatch, followupPaymentSendHooks,
  invoiceActiveSendBlocker, invoiceHasTerminalSavedCardDecline, invoiceHeldUnderTemporaryPause, autopayHoldsInvoiceSet, terminalCardDeclineHoldSql,
  _test: { allAttemptsAreKnownCardDeclines, invoicePaymentMatches, isBlockingOwnInvoicePayment },
};
