'use strict';

/**
 * Shared invoice-level Auto Pay hold predicate.
 *
 * Answers one question across sequence creation (`invoice-followups.js`),
 * stale-hold timeout (`releaseStaleAutopayHolds`), and customer-level dunning
 * (`customer-dunning/runner.js` + `boundary.js`):
 *   "Has this invoice already had a confirmed terminal saved-card decline with
 *    no automatic retry or in-flight payment remaining?"
 *
 * Strict allowlist posture:
 *   - Every `stripe_invoice_charge_attempts` row for the invoice must be
 *     `status = 'failed'` with a known customer `decline_code` in
 *     `HARD_DECLINE_CODES ∪ SOFT_DECLINE_CODES` (never `claimed`, `ambiguous`,
 *     `succeeded`, `NULL`, `authentication_required`, or unknown codes).
 *   - Zero bank/ACH attempts on the invoice, zero active payment plans, zero
 *     open linked visits, zero non-failed gateway payments on this invoice,
 *     zero ambiguous failed payments on this invoice, zero in-flight
 *     (`processing` / `pending`) payments for the customer, and zero active
 *     billing-cron retries (`next_retry_at IS NOT NULL`) for the customer.
 *   - When `GATE_FAILED_CARD_SMART_RETRY=true` is live and a soft-declined
 *     episode is still eligible for Day +2 / +5 / +9 retries, the invoice is
 *     NOT terminal yet (stays held until retries exhaust, hit a hard decline,
 *     send the pay-link fallback, or the customer leaves Auto Pay).
 *
 * Every DB read honors the caller's `database` handle so provider-boundary
 * checks running inside a transaction never acquire a second pooled connection.
 */

const defaultDb = require('../models/db');
const { customerOnAutopay, getChargeableAutopayMethod, isBankMethodType } = require('./autopay-eligibility');
const { TERMINAL_SCHEDULED_SERVICE_STATUSES } = require('./scheduled-service-statuses');
const { failedCardSmartRetryLive } = require('../config/feature-gates');
const {
  SOFT_DECLINE_CODES,
  HARD_DECLINE_CODES,
  SMART_RETRY_OFFSETS_DAYS,
  AUDIT_ACTION_RUNG,
  AUDIT_ACTION_PAY_LINK,
  failedCardSmartRetryConfigFromEnv,
  classifyFailedCardDecline,
  isInvoiceEligibleForSmartRetry,
} = require('./invoice-card-smart-retry');

const COLLECTIBLE_INVOICE_STATUSES = Object.freeze(['sent', 'viewed', 'overdue']);
const FAILED_CARD_SOURCE = 'card_on_file_failed_attempt';
const TERMINAL_DECLINE_CODES = Object.freeze([...HARD_DECLINE_CODES, ...SOFT_DECLINE_CODES]);
const OFF_GATEWAY_PAID_TENDER = "p.status = 'paid' AND p.processor IS NULL AND p.stripe_charge_id IS NULL AND p.stripe_payment_intent_id IS NULL";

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

function isCollectibleStatus(invoice) {
  return Boolean(invoice) && COLLECTIBLE_INVOICE_STATUSES.includes(String(invoice.status || '').trim().toLowerCase());
}

function allAttemptsAreKnownCardDeclines(attempts) {
  if (!Array.isArray(attempts) || !attempts.length) return false;
  return attempts.every((att) => (
    String(att?.status || '').trim().toLowerCase() === 'failed'
    && classifyFailedCardDecline(att?.decline_code) !== 'unknown'
  ));
}

async function anyAttemptUsesBankMethod(database, attempts) {
  const pmIds = [...new Set(attempts.map((a) => a.payment_method_id).filter(Boolean))];
  if (!pmIds.length) return false;
  const rows = await database('payment_methods').whereIn('id', pmIds).select('id', 'method_type');
  return (rows || []).some((pm) => isBankMethodType(pm.method_type));
}

async function hasOpenVisitOrActivePlan(database, invoice) {
  if (invoice.scheduled_service_id) {
    const visit = await database('scheduled_services').where({ id: invoice.scheduled_service_id }).first('status');
    const st = String(visit?.status || '').trim().toLowerCase();
    if (visit && (!st || !TERMINAL_SCHEDULED_SERVICE_STATUSES.includes(st))) return true;
  }
  const plan = await database('payment_plans').where({ invoice_id: invoice.id, status: 'active' }).first('id');
  return Boolean(plan);
}

function invoicePaymentMatches(payment, invoiceId, invoiceNumber) {
  const meta = parseJsonObject(payment?.metadata);
  const metaInvoiceId = meta.invoice_id || meta.waves_invoice_id || null;
  if (metaInvoiceId) return String(metaInvoiceId) === String(invoiceId);
  const num = String(invoiceNumber || '').trim().toLowerCase();
  if (!num) return false;
  return String(payment?.description || '').toLowerCase().includes(num);
}

function isOffGatewayPaidTender(payment) {
  return String(payment?.status || '').toLowerCase() === 'paid'
    && !payment?.processor
    && !payment?.stripe_charge_id
    && !payment?.stripe_payment_intent_id;
}

function isBlockingOwnInvoicePayment(payment) {
  const status = String(payment?.status || '').toLowerCase();
  if (status !== 'failed') return !isOffGatewayPaidTender(payment);
  const meta = parseJsonObject(payment?.metadata);
  if (meta.ambiguous_outcome === true) return true;
  if (meta.source === FAILED_CARD_SOURCE && meta.ambiguous_outcome !== false) return true;
  return isBankMethodType(meta.payment_method_type);
}

const BANK_METHOD_TYPES_SQL = "'ach', 'us_bank_account', 'bank', 'bank_account'";

async function readPaymentSignals(database, invoice) {
  const invId = String(invoice.id);
  const invNum = String(invoice.invoice_number || '').trim().toLowerCase();
  const rows = await database('payments')
    .where({ customer_id: invoice.customer_id })
    .where(function relevantPayments() {
      this.whereIn('status', ['processing', 'pending'])
        .orWhere(function pendingRetry() {
          this.where('status', 'failed').whereNotNull('next_retry_at');
        })
        .orWhereRaw("metadata->>'invoice_id' = ?", [invId])
        .orWhereRaw("metadata->>'waves_invoice_id' = ?", [invId]);
      if (invNum) {
        this.orWhereRaw(
          "metadata->>'invoice_id' IS NULL AND metadata->>'waves_invoice_id' IS NULL AND POSITION(? IN LOWER(COALESCE(description, ''))) > 0",
          [invNum],
        );
      }
    })
    .select('id', 'status', 'next_retry_at', 'processor', 'stripe_charge_id', 'stripe_payment_intent_id', 'description', 'metadata', 'created_at', 'superseded_by_payment_id')
    .orderBy('created_at', 'asc');
  const failedCardRows = [];
  for (const row of rows || []) {
    const status = String(row.status || '').toLowerCase();
    if (status === 'processing' || status === 'pending') return { blocked: true, failedCardRows };
    if (status === 'failed' && row.next_retry_at) return { blocked: true, failedCardRows };
    if (!invoicePaymentMatches(row, invoice.id, invoice.invoice_number)) continue;
    if (isBlockingOwnInvoicePayment(row)) return { blocked: true, failedCardRows };
    const meta = parseJsonObject(row.metadata);
    if (status === 'failed' && !row.superseded_by_payment_id && meta.source === FAILED_CARD_SOURCE) {
      failedCardRows.push(row);
    }
  }
  return { blocked: false, failedCardRows };
}

function smartRetryEpisodeStart(invoice, attempts, failedCardRows) {
  if (attempts.some((a) => classifyFailedCardDecline(a.decline_code) === 'hard')) return null;
  if (!failedCardSmartRetryLive()) return null;
  const cfg = failedCardSmartRetryConfigFromEnv();
  if (!(cfg.createdAfter instanceof Date) || !Number.isFinite(cfg.createdAfter.getTime())) return null;
  if (!failedCardRows.length || !isInvoiceEligibleForSmartRetry(invoice)) return null;
  if (!invoice.scheduled_service_id && invoice.service_record_id) return null;
  const firstAt = new Date(failedCardRows[0].created_at);
  if (!Number.isFinite(firstAt.getTime()) || firstAt.getTime() <= cfg.createdAfter.getTime()) return null;
  return firstAt;
}

async function customerHasRetryableCard(database, customer, invoiceCustomerId, now) {
  const cust = customer || await database('customers').where({ id: invoiceCustomerId }).first();
  if (!cust || !await customerOnAutopay(cust, { db: database, failClosed: true, now })) return false;
  if (typeof getChargeableAutopayMethod !== 'function') return true;
  const pm = await getChargeableAutopayMethod(cust, database, { rethrow: true, now });
  return Boolean(pm?.id && !isBankMethodType(pm.method_type));
}

async function isSmartRetryStillPending(database, invoice, attempts, failedCardRows, { customer = null, now = new Date() } = {}) {
  const firstAt = smartRetryEpisodeStart(invoice, attempts, failedCardRows);
  if (!firstAt) return false;
  const prepayTerm = await database('annual_prepay_terms').where({ prepay_invoice_id: invoice.id }).first('id');
  if (prepayTerm) return false;
  const audits = await database('audit_log')
    .where({ resource_type: 'invoice', resource_id: invoice.id })
    .whereIn('action', [AUDIT_ACTION_RUNG, AUDIT_ACTION_PAY_LINK])
    .where('created_at', '>=', firstAt)
    .select('action');
  if ((audits || []).some((r) => r.action === AUDIT_ACTION_PAY_LINK)) return false;
  const auditRungs = (audits || []).filter((r) => r.action === AUDIT_ACTION_RUNG).length;
  const retriesDone = Math.max(auditRungs, Math.max(0, failedCardRows.length - 1));
  if (retriesDone >= SMART_RETRY_OFFSETS_DAYS.length) return false;
  return customerHasRetryableCard(database, customer, invoice.customer_id, now);
}

async function loadInvoiceIfNeeded(database, invoiceOrId) {
  const hasRequiredCols = invoiceOrId && typeof invoiceOrId === 'object'
    && invoiceOrId.id
    && invoiceOrId.customer_id !== undefined
    && invoiceOrId.status !== undefined
    && invoiceOrId.total !== undefined
    && invoiceOrId.invoice_number !== undefined
    && invoiceOrId.scheduled_service_id !== undefined;
  if (hasRequiredCols) return invoiceOrId;
  const invoiceId = typeof invoiceOrId === 'string' ? invoiceOrId : invoiceOrId?.id;
  return invoiceId ? database('invoices').where({ id: invoiceId }).first() : null;
}

async function evaluateTerminalDeclineForInvoice(database, invoiceOrId, invoiceId, { customer, now }) {
  // Fast exit: 99% of invoices have zero charge attempts; also stays compatible
  // with minimal unit-test DB fakes that only expose `.where().first()`.
  const probe = await database('stripe_invoice_charge_attempts').where({ invoice_id: invoiceId }).first('id');
  if (!probe) return false;

  const invoice = await loadInvoiceIfNeeded(database, invoiceOrId);
  if (!isCollectibleStatus(invoice)) return false;

  const attempts = await database('stripe_invoice_charge_attempts')
    .where({ invoice_id: invoice.id })
    .select('id', 'status', 'decline_code', 'payment_method_id', 'created_at');
  if (!allAttemptsAreKnownCardDeclines(attempts)) return false;
  if (await anyAttemptUsesBankMethod(database, attempts)) return false;
  if (await hasOpenVisitOrActivePlan(database, invoice)) return false;

  const { blocked, failedCardRows } = await readPaymentSignals(database, invoice);
  if (blocked) return false;

  return !(await isSmartRetryStillPending(database, invoice, attempts, failedCardRows, { customer, now }));
}

/**
 * True ONLY when every recorded saved-card charge attempt on this invoice is a
 * confirmed customer card decline (never SCA / ambiguous / open / guard refusal
 * / bank), no payment or retry is in flight, and smart retry is not still going
 * to retry it automatically.
 */
async function invoiceHasTerminalSavedCardDecline(database, invoiceOrId, { customer = null, now = new Date(), failClosed = true } = {}) {
  const invoiceId = typeof invoiceOrId === 'string' ? invoiceOrId : invoiceOrId?.id;
  if (!invoiceId) return false;
  try {
    return await evaluateTerminalDeclineForInvoice(database, invoiceOrId, invoiceId, { customer, now });
  } catch (err) {
    if (failClosed) throw err;
    return false;
  }
}

/**
 * Customer-dunning Auto Pay guard (runner.js + boundary.js):
 * True when Auto Pay still owns collection for this customer's dunnable set.
 * Returns false when the customer is off Auto Pay, OR when every member invoice
 * in a non-empty set already has a confirmed terminal saved-card decline.
 * Any unreadable state throws when `failClosed: true` (matching customerOnAutopay).
 */
async function autopayHoldsInvoiceSet(customer, invoiceIds, { database = defaultDb, now = new Date(), failClosed = true } = {}) {
  const onAutopay = await customerOnAutopay(customer, { failClosed, now, db: database });
  if (!onAutopay) return false;
  if (!Array.isArray(invoiceIds) || !invoiceIds.length) return true;
  for (const invoiceId of invoiceIds) {
    const terminal = await invoiceHasTerminalSavedCardDecline(database, invoiceId, { customer, now, failClosed });
    if (!terminal) return true;
  }
  return false;
}

/**
 * SQL clause for `staleAutopayHoldClause` (default 'true' / 'shadow' modes) on
 * `invoice_followup_sequences as s`: matches holds whose invoice has ONLY
 * confirmed known card-decline attempts (no open/ambiguous/succeeded/SCA/null
 * attempt, no non-failed gateway or ambiguous payment on this invoice, and no
 * in-flight payment for the customer). The release path re-verifies full smart
 * retry and bank-method eligibility under the invoice row lock.
 */
function terminalCardDeclineHoldSql(query) {
  const placeholders = TERMINAL_DECLINE_CODES.map(() => '?').join(', ');
  return query
    .whereExists(function hasTerminalCardDecline() {
      this.select(defaultDb.raw('1')).from('stripe_invoice_charge_attempts as a')
        .whereRaw('a.invoice_id = s.invoice_id')
        .where('a.status', 'failed')
        .whereRaw(`LOWER(BTRIM(COALESCE(a.decline_code, ''))) IN (${placeholders})`, TERMINAL_DECLINE_CODES);
    })
    .whereNotExists(function noNonTerminalAttempt() {
      this.select(defaultDb.raw('1')).from('stripe_invoice_charge_attempts as a')
        .whereRaw('a.invoice_id = s.invoice_id')
        .whereRaw(
          `(a.status IS DISTINCT FROM 'failed' OR a.decline_code IS NULL OR LOWER(BTRIM(a.decline_code)) NOT IN (${placeholders}))`,
          TERMINAL_DECLINE_CODES,
        );
    })
    .whereNotExists(function noOwnBlockingPayment() {
      this.select(defaultDb.raw('1')).from('payments as p')
        .join('invoices as ci', function joinOwnInvoice() {
          this.on('ci.id', '=', 's.invoice_id');
        })
        .whereRaw('p.customer_id = s.customer_id')
        .whereRaw(`(
          p.metadata->>'invoice_id' = s.invoice_id::text
          OR p.metadata->>'waves_invoice_id' = s.invoice_id::text
          OR (
            p.metadata->>'invoice_id' IS NULL
            AND p.metadata->>'waves_invoice_id' IS NULL
            AND NULLIF(BTRIM(ci.invoice_number), '') IS NOT NULL
            AND POSITION(LOWER(BTRIM(ci.invoice_number)) IN LOWER(COALESCE(p.description, ''))) > 0
          )
        )`)
        .whereRaw(`(
          (p.status IS DISTINCT FROM 'failed' AND NOT (${OFF_GATEWAY_PAID_TENDER}))
          OR (p.status = 'failed' AND (
            COALESCE((p.metadata->>'ambiguous_outcome')::boolean, false) = true
            OR (p.metadata->>'source' = '${FAILED_CARD_SOURCE}' AND p.metadata->>'ambiguous_outcome' IS DISTINCT FROM 'false')
            OR LOWER(COALESCE(p.metadata->>'payment_method_type', '')) IN (${BANK_METHOD_TYPES_SQL})
          ))
        )`);
    })
    .whereNotExists(function noCustomerInFlightPayment() {
      this.select(defaultDb.raw('1')).from('payments as p')
        .whereRaw('p.customer_id = s.customer_id')
        .whereIn('p.status', ['processing', 'pending']);
    });
}

async function autopayHoldsInvoice(database, invoice, customer, { failClosed = true } = {}) {
  if (!await customerOnAutopay(customer, { db: database, failClosed })) return false;
  return !await invoiceHasTerminalSavedCardDecline(database, invoice, { customer, failClosed });
}

module.exports = {
  TERMINAL_DECLINE_CODES,
  autopayHoldsInvoice,
  invoiceHasTerminalSavedCardDecline,
  autopayHoldsInvoiceSet,
  terminalCardDeclineHoldSql,
  _test: {
    allAttemptsAreKnownCardDeclines,
    invoicePaymentMatches,
    isBlockingOwnInvoicePayment,
  },
};
