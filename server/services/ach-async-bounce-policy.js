'use strict';

/**
 * Async monthly-autopay ACH bounce policy (NACHA allowlist + 2-retry cap).
 * Extracted from stripe-webhook.js so webhook handlers stay thin.
 */

const defaultDb = require('../models/db');
const logger = require('./logger');
const { isBankMethodType } = require('./autopay-eligibility');
const { isAchPaymentIntent } = require('./stripe-invoice-state');
const { parsePaymentMetadata } = require('./stripe-decline-metadata');
const { excludeNeverAttemptedHoldDeferrals } = require('./collections/collection-hold');
const {
  MAX_ACH_RETRY_RUNGS,
  extractAchFailureCodes,
  classifyAchRetryPolicy,
  computeHardDeclineGraceDate,
  buildNoRetryMetadataPatch,
} = require('./autopay-retry-policy');

const BANK_TYPES_SQL = "('ach', 'us_bank_account', 'bank', 'bank_account')";

async function isAsyncMonthlyAchBounce(paymentIntent, processingRow, db = defaultDb) {
  const errPmType = paymentIntent.last_payment_error?.payment_method?.type;
  const types = Array.isArray(paymentIntent.payment_method_types) ? paymentIntent.payment_method_types : [];
  const rowTypes = [
    errPmType,
    types.length === 1 ? types[0] : null,
    processingRow?.payment_method_type,
    processingRow?.method_type,
    parsePaymentMetadata(processingRow?.metadata).stripe_decline?.payment_method_type,
  ];
  if (isAchPaymentIntent(paymentIntent, errPmType) || rowTypes.some(isBankMethodType)) return true;
  if (!processingRow?.payment_method_id) return false;
  const pm = await db('payment_methods').where({ id: processingRow.payment_method_id }).first('method_type');
  return isBankMethodType(pm?.method_type);
}

async function countPriorAchAttempts(processingRow, obligationMonth, db = defaultDb) {
  if (!obligationMonth) return 0;
  const [obYear, obMonth] = obligationMonth.split('-').map(Number);
  const obStart = `${obligationMonth}-01`;
  const obEnd = `${obligationMonth}-${String(new Date(Date.UTC(obYear, obMonth, 0)).getUTCDate()).padStart(2, '0')}`;
  const row = await db('payments')
    .where({ customer_id: processingRow.customer_id, status: 'failed' })
    .whereNot({ id: processingRow.id })
    .modify((q) => excludeNeverAttemptedHoldDeferrals(q))
    .where(function () {
      this.whereRaw("metadata->>'billed_month' = ?", [obligationMonth])
        .orWhere(function () {
          this.whereRaw("(metadata IS NULL OR metadata->>'billed_month' IS NULL)")
            .andWhere('payment_date', '>=', obStart)
            .andWhere('payment_date', '<=', obEnd)
            .andWhere('description', 'like', '%WaveGuard Monthly%');
        });
    })
    .whereRaw(
      `(LOWER(COALESCE(payment_method_type, '')) IN ${BANK_TYPES_SQL}`
      + ` OR LOWER(COALESCE(metadata->'stripe_decline'->>'payment_method_type', '')) IN ${BANK_TYPES_SQL}`
      + ` OR EXISTS (SELECT 1 FROM payment_methods pm WHERE pm.id = payments.payment_method_id AND LOWER(COALESCE(pm.method_type, '')) IN ${BANK_TYPES_SQL}))`,
    )
    .count('* as cnt')
    .first();
  return Number(row?.cnt || 0);
}

function extractStripePmId(paymentIntent) {
  const rawPm = paymentIntent.payment_method;
  return paymentIntent.last_payment_error?.payment_method?.id || (typeof rawPm === 'string' ? rawPm : rawPm?.id) || null;
}

async function logParkedAchBounce({ piId, processingRow, obligationMonth, priorAttempts, priorAchAttempts, code, capExhausted, ladderExhausted, graceAt }) {
  const { logAutopay } = require('./autopay-log');
  const details = {
    source: 'autopay_async_bounce', stripe_payment_intent_id: piId, billed_month: obligationMonth,
    retry_count: priorAttempts, ach_retry_count: priorAchAttempts, ach_no_retry: true,
    ach_return_code: code, next_retry_at: graceAt.toISOString(),
  };
  if (capExhausted) details.ach_cap_exhausted = true;
  if (ladderExhausted) details.ladder_exhausted = true;
  await logAutopay(processingRow.customer_id, 'charge_failed', {
    amountCents: Math.round(parseFloat(processingRow.amount) * 100) || null,
    paymentId: processingRow.id, details,
  }).catch(() => {});
  const reasonLabel = (capExhausted || ladderExhausted) ? 'Monthly/ACH retry limit reached' : `Permanent ACH return (${code})`;
  logger.warn(`[stripe-webhook] ${reasonLabel} on payment ${processingRow.id} (PI ${piId}) — routed to finalization at ${graceAt.toISOString()} with no bank retry`);
}

async function parkPermanentAchAsyncBounce({
  paymentIntent, processingRow, obligationMonth, priorAttempts, priorAchAttempts, code, capExhausted = false, ladderExhausted = false, db = defaultDb,
}) {
  const piId = paymentIntent.id;
  const graceAt = (capExhausted || ladderExhausted) ? new Date() : computeHardDeclineGraceDate(new Date());
  const noRetryPatch = {
    ...buildNoRetryMetadataPatch({
      kind: 'ach', code, pmId: processingRow.payment_method_id || null,
      stripePmId: extractStripePmId(paymentIntent), graceUntil: graceAt, capExhausted,
      existingMeta: parsePaymentMetadata(processingRow.metadata),
    }),
    ach_retry_count: priorAchAttempts,
    ...(ladderExhausted ? { ladder_exhausted: true } : {}),
  };
  const parked = await db('payments').where({ id: processingRow.id }).whereNull('superseded_by_payment_id').whereNull('next_retry_at').update({
    retry_count: priorAttempts, next_retry_at: graceAt.toISOString(),
    metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify(noRetryPatch)]),
  });
  if (parked > 0) {
    await logParkedAchBounce({ piId, processingRow, obligationMonth, priorAttempts, priorAchAttempts, code, capExhausted, ladderExhausted, graceAt });
  }
}

async function allowAsyncBounceRetry({ paymentIntent, processingRow, obligationMonth, priorAttempts, db = defaultDb }) {
  const piId = paymentIntent.id;
  if (!(await isAsyncMonthlyAchBounce(paymentIntent, processingRow, db))) {
    if (priorAttempts < 3) return { allow: true };
    logger.warn(`[stripe-webhook] Monthly autopay PI ${piId} bounced with ${priorAttempts} prior failed attempts for ${obligationMonth || 'unknown month'} — ladder exhausted, not re-arming`);
    return { allow: false };
  }
  const priorAchAttempts = priorAttempts > 0 ? await countPriorAchAttempts(processingRow, obligationMonth, db) : 0;
  const achPolicy = classifyAchRetryPolicy({ ...extractAchFailureCodes(paymentIntent), priorAttempts: priorAchAttempts });
  // priorAchAttempts = completed ACH retries (0 after initial bounce -> arm retry #1; 1 after retry #1 -> arm retry #2; 2 -> cap reached).
  if (achPolicy.allowRetry && priorAttempts < 3) return { allow: true, achRetryCount: priorAchAttempts };
  const ladderExhausted = priorAttempts >= 3;
  const capExhausted = achPolicy.reason === 'ach_retry_cap_reached';
  await parkPermanentAchAsyncBounce({
    paymentIntent, processingRow, obligationMonth,
    priorAttempts: Math.min(priorAttempts, 2),
    priorAchAttempts: capExhausted ? MAX_ACH_RETRY_RUNGS : priorAchAttempts,
    code: achPolicy.code, capExhausted, ladderExhausted, db,
  });
  return { allow: false };
}

module.exports = { allowAsyncBounceRetry, isAsyncMonthlyAchBounce, countPriorAchAttempts };
