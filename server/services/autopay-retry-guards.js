'use strict';

/**
 * Runtime DB/cron helpers for the monthly AutoPay dead-card grace stop and
 * NACHA ACH 2-retry cap (delegates pure classification to autopay-retry-policy).
 */

const defaultDb = require('../models/db');
const BillingRetryEmail = require('./billing-retry-email-obligation');
const { assertNoCollectionHold, isNeverAttemptedHoldDeferral } = require('./collections/collection-hold');
const { getChargeableAutopayMethod, isBankMethodType } = require('./autopay-eligibility');
const {
  MAX_CARD_RETRY_RUNGS, MAX_ACH_RETRY_RUNGS, normalizeExpiryKey,
  classifyMonthlyAutopayCardDecline, extractAchFailureCodesFromError, classifyAchRetryPolicy,
  computeHardDeclineGraceDate, buildNoRetryMetadataPatch, collectBlockedEntries,
  findMatchingBlockedMethod, countPriorAchRetries,
} = require('./autopay-retry-policy');

const RETRY_POLICY_LOOKUP_FAILED = 'RETRY_POLICY_LOOKUP_FAILED';
const RETRY_POLICY_RESCHEDULED = 'RETRY_POLICY_RESCHEDULED';

async function loadFailingMethodSnapshot(customerId, pmId, db = defaultDb) {
  if (!pmId) return null;
  try { return await db('payment_methods').where({ id: pmId, customer_id: customerId }).first('id', 'method_type', 'exp_month', 'exp_year', 'stripe_payment_method_id'); }
  catch { return null; }
}
const mergePaymentMetadata = (database, patchObj) => database.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify(patchObj)]);
const makeRetryStopError = (message, flags, payment) => Object.assign(new Error(message), flags, { paymentRecord: { id: payment.id, amount: payment.amount } });

async function buildNoRetryPatch({ kind, customer, paymentRecord, code, graceAt, capExhausted = false, existingMeta = null, db = defaultDb }) {
  const pmId = paymentRecord?.payment_method_id || customer?.autopay_payment_method_id || null;
  const snap = await loadFailingMethodSnapshot(customer.id, pmId, db);
  return buildNoRetryMetadataPatch({
    kind, code, pmId: snap?.id || pmId, stripePmId: snap?.stripe_payment_method_id || null,
    pmExp: kind === 'card' ? normalizeExpiryKey(snap) : null, graceUntil: graceAt, capExhausted, existingMeta,
  });
}

async function loadChargeableMethodStrict(customer, db) {
  try { return await getChargeableAutopayMethod(customer, db, { rethrow: true }); }
  catch (err) { throw Object.assign(new Error(`Payment-method lookup failed: ${err.message}`), { code: RETRY_POLICY_LOOKUP_FAILED, cause: err }); }
}

async function loadMethodSnapshotStrict(customerId, pmId, db = defaultDb) {
  if (!pmId) return null;
  try {
    return await db('payment_methods').where({ id: pmId, customer_id: customerId })
      .first('id', 'method_type', 'exp_month', 'exp_year', 'stripe_payment_method_id');
  } catch (err) {
    throw Object.assign(new Error(`Origin payment-method lookup failed: ${err.message}`), {
      code: RETRY_POLICY_LOOKUP_FAILED, cause: err,
    });
  }
}

function assertMethodAllowedForRetry({ payment, originalMeta, selectedPm, customerFallbackPmId, originMethodType = null }) {
  if (originalMeta.ladder_exhausted) {
    throw makeRetryStopError('Monthly retry ladder exhausted (3 retries max)', { ladderExhausted: true }, payment);
  }
  const achRetries = countPriorAchRetries(payment, originalMeta, originMethodType);
  if (selectedPm && isBankMethodType(selectedPm.method_type) && achRetries >= MAX_ACH_RETRY_RUNGS) {
    throw makeRetryStopError(`ACH retry cap reached (${MAX_ACH_RETRY_RUNGS} retries max per NACHA rules)`, { achRetryStopped: true }, payment);
  }
  const blocked = findMatchingBlockedMethod(payment, originalMeta, selectedPm, customerFallbackPmId, originMethodType);
  if (!blocked) return;
  if (blocked.kind === 'card') {
    throw makeRetryStopError(
      `Permanent card decline (${blocked.code}) — no card update during 6-day grace`,
      { hardDeclineFinalized: true, hardDeclineCode: blocked.code }, payment,
    );
  }
  if (blocked.cap_exhausted) {
    throw makeRetryStopError(`ACH retry cap reached (${MAX_ACH_RETRY_RUNGS} retries max per NACHA rules)`, { achRetryStopped: true }, payment);
  }
  throw makeRetryStopError(
    `Permanent ACH return (${blocked.code}) — no replacement payment method added during 6-day grace`,
    { achPermanentFinalized: true, hardDeclineCode: blocked.code }, payment,
  );
}

function needsPolicyEnforcement(payment, originalMeta) {
  if (originalMeta.ladder_exhausted || originalMeta.hard_decline_no_retry || originalMeta.ach_no_retry) return true;
  if (Array.isArray(originalMeta.blocked_methods) && originalMeta.blocked_methods.length > 0) return true;
  if (originalMeta.stripe_decline) return true;
  if (payment?.payment_method_id && !isNeverAttemptedHoldDeferral(payment)) return true;
  return Number(payment.retry_count || 0) >= MAX_ACH_RETRY_RUNGS
    || countPriorAchRetries(payment, originalMeta) >= MAX_ACH_RETRY_RUNGS;
}

async function maybeRescheduleLegacyHardDecline({ payment, customer, originalMeta, currentPm, originMethodType, db }) {
  if (originalMeta.hard_decline_grace_until || originalMeta.ladder_exhausted) return false;
  const blocked = findMatchingBlockedMethod(payment, originalMeta, currentPm, customer?.autopay_payment_method_id, originMethodType);
  if (!blocked?.from_legacy) return false;
  const graceAt = computeHardDeclineGraceDate(graceAnchorForPayment(payment, null));
  if (graceAt.getTime() <= Date.now()) return false;
  const patch = await buildNoRetryPatch({
    kind: blocked.kind, customer, paymentRecord: payment, code: blocked.code, graceAt, existingMeta: originalMeta, db,
  });
  await db('payments').where({ id: payment.id }).update({
    next_retry_at: graceAt.toISOString(),
    metadata: mergePaymentMetadata(db, patch),
  });
  throw Object.assign(new Error(`Legacy hard decline rescheduled to Day-6 grace (${graceAt.toISOString()})`), {
    code: RETRY_POLICY_RESCHEDULED,
  });
}

async function resolveOriginMethodTypeStrict(payment, customer, originalMeta, db) {
  const inlineType = payment?.payment_method_type || originalMeta?.stripe_decline?.payment_method_type;
  if (inlineType || !payment?.payment_method_id) return inlineType || null;
  const snap = await loadMethodSnapshotStrict(customer.id, payment.payment_method_id, db);
  return snap?.method_type || null;
}

async function guardPreChargeRetryPolicy({ payment, customer, originalMeta, db = defaultDb }) {
  if (!needsPolicyEnforcement(payment, originalMeta)) {
    return { attemptedMethodType: null, originMethodType: null, assertSelectedMethod: null, initialPaymentMetadata: null };
  }
  await assertNoCollectionHold(payment.customer_id, db);
  const originMethodType = await resolveOriginMethodTypeStrict(payment, customer, originalMeta, db);
  const currentPm = await loadChargeableMethodStrict(customer, db);
  await maybeRescheduleLegacyHardDecline({ payment, customer, originalMeta, currentPm, originMethodType, db });
  const fallbackPmId = customer?.autopay_payment_method_id || null;
  assertMethodAllowedForRetry({ payment, originalMeta, selectedPm: currentPm, customerFallbackPmId: fallbackPmId, originMethodType });
  const carriedBlocks = collectBlockedEntries(payment, originalMeta, originMethodType)
    .map(({ from_legacy: _unused, ...clean }) => clean);
  return {
    attemptedMethodType: currentPm?.method_type || null,
    originMethodType,
    initialPaymentMetadata: carriedBlocks.length ? { blocked_methods: carriedBlocks } : null,
    // Re-enforced inside StripeService.charge() against the EXACT selected method (closes TOCTOU race).
    assertSelectedMethod: (selectedPm) => assertMethodAllowedForRetry({
      payment, originalMeta, selectedPm, customerFallbackPmId: fallbackPmId, originMethodType,
    }),
  };
}

function extractErrorMethodType(err) {
  const recMeta = err?.paymentRecord?.metadata;
  const declinePmType = recMeta && typeof recMeta === 'object' ? recMeta.stripe_decline?.payment_method_type : null;
  return [err?.payment_method?.type, err?.raw?.payment_method?.type, err?.paymentRecord?.payment_method_type, declinePmType].find(Boolean) || null;
}

async function resolveAttemptedMethodType(customer, err, payment, preChargeType, db = defaultDb) {
  // Prefer the actual failed attempt's method over the preliminary pre-charge read
  // so a mid-flight method switch never misclassifies the failure.
  const errDirect = extractErrorMethodType(err);
  if (errDirect) return errDirect;
  if (err?.paymentRecord?.payment_method_id) {
    const attemptSnap = await loadFailingMethodSnapshot(customer.id, err.paymentRecord.payment_method_id, db);
    if (attemptSnap?.method_type) return attemptSnap.method_type;
  }
  if (preChargeType) return preChargeType;
  const pmId = [payment?.payment_method_id, customer?.autopay_payment_method_id].find(Boolean);
  const snap = await loadFailingMethodSnapshot(customer.id, pmId, db);
  return snap?.method_type || null;
}

function graceAnchorForPayment(payment, err) {
  if (!payment || isNeverAttemptedHoldDeferral(payment)) return err?.paymentRecord?.created_at || new Date();
  return payment.created_at || err?.paymentRecord?.created_at || new Date();
}

async function classifySyncParkingDecision({ customer, paymentRecord, originalMeta, err, priorAchRetries, graceAnchor, db }) {
  if (!paymentRecord) return null;
  const methodType = await resolveAttemptedMethodType(customer, err, paymentRecord, null, db);
  const anchor = graceAnchor || paymentRecord.created_at || new Date();
  if (isBankMethodType(methodType)) {
    const achPolicy = classifyAchRetryPolicy({ ...extractAchFailureCodesFromError(err, paymentRecord), priorAttempts: priorAchRetries });
    if (achPolicy.allowRetry) return { isBank: true, parked: false };
    const capExhausted = achPolicy.reason === 'ach_retry_cap_reached';
    return {
      isBank: true, parked: true, kind: 'ach', code: achPolicy.code, capExhausted,
      retryAt: capExhausted ? new Date() : computeHardDeclineGraceDate(anchor),
      logExtra: { ach_no_retry: true, ach_return_code: achPolicy.code, ...(capExhausted ? { ach_cap_exhausted: true } : {}) },
    };
  }
  const cardDecline = classifyMonthlyAutopayCardDecline(err, paymentRecord);
  if (!cardDecline.hardDecline) return { isBank: false, parked: false, existingMeta: originalMeta };
  return {
    isBank: false, parked: true, kind: 'card', code: cardDecline.code, capExhausted: false,
    retryAt: computeHardDeclineGraceDate(anchor),
    logExtra: { hard_decline_no_retry: true, hard_decline_code: cardDecline.code },
  };
}

function buildEmailDescriptor({ customerId, paymentId, attemptPaymentId, retryDate, emailChoice, noticeKind }) {
  if (!paymentId || emailChoice === false || emailChoice === null) return null;
  return BillingRetryEmail.pendingDescriptor({
    customerId, paymentId, retryDate, preferenceState: emailChoice,
    ...(noticeKind ? { noticeKind, attemptPaymentId } : {}),
  });
}

function buildSoftRetryMetadata({ db, decision, originalMeta, completedAchRetries, emailDescriptor }) {
  const needsMerge = Boolean(decision?.isBank || originalMeta.hard_decline_no_retry || originalMeta.ach_no_retry);
  if (!needsMerge) return emailDescriptor ? { metadata: BillingRetryEmail.mergePendingDescriptor(db, emailDescriptor) } : {};
  const softPatch = {};
  if (decision?.isBank) softPatch.ach_retry_count = completedAchRetries;
  if (originalMeta.hard_decline_no_retry) softPatch.hard_decline_no_retry = false;
  if (originalMeta.ach_no_retry) softPatch.ach_no_retry = false;
  if (emailDescriptor) softPatch[BillingRetryEmail.DESCRIPTOR_FIELD || 'billing_retry_email_notice'] = emailDescriptor;
  return { metadata: mergePaymentMetadata(db, softPatch) };
}

async function planRetrySchedule({
  customer, paymentId, paymentRecord, originalMeta = {}, err, defaultRetryAt, graceAnchor, emailChoice,
  priorAchRetries = 0, isInitialAttempt = false, db = defaultDb,
}) {
  const decision = await classifySyncParkingDecision({ customer, paymentRecord, originalMeta, err, priorAchRetries, graceAnchor, db });
  const attemptPaymentId = err?.paymentRecord?.id || paymentId;
  const completedAchRetries = isInitialAttempt ? 0 : priorAchRetries + 1;
  if (decision?.parked) {
    const patch = await buildNoRetryPatch({
      kind: decision.kind, customer, paymentRecord, code: decision.code, graceAt: decision.retryAt,
      capExhausted: decision.capExhausted, existingMeta: originalMeta, db,
    });
    if (decision.isBank) patch.ach_retry_count = completedAchRetries;
    const emailDescriptor = buildEmailDescriptor({
      customerId: customer.id, paymentId, attemptPaymentId, retryDate: decision.retryAt, emailChoice, noticeKind: 'payment_failed',
    });
    if (emailDescriptor) patch[BillingRetryEmail.DESCRIPTOR_FIELD || 'billing_retry_email_notice'] = emailDescriptor;
    return {
      retryAt: decision.retryAt, emailDescriptor, parkedNoRetry: true, attemptPaymentId,
      metadataUpdate: { metadata: mergePaymentMetadata(db, patch) }, logExtra: decision.logExtra,
    };
  }
  const emailDescriptor = buildEmailDescriptor({ customerId: customer.id, paymentId, retryDate: defaultRetryAt, emailChoice });
  const metadataUpdate = buildSoftRetryMetadata({ db, decision, originalMeta, completedAchRetries, emailDescriptor });
  return { retryAt: defaultRetryAt, emailDescriptor, parkedNoRetry: false, attemptPaymentId, metadataUpdate, logExtra: {} };
}

function isRetryHardDeclineExpired(payment, err, methodType) {
  const graceAt = computeHardDeclineGraceDate(graceAnchorForPayment(payment, err));
  if (graceAt.getTime() > Date.now()) return false;
  if (isBankMethodType(methodType)) {
    return !classifyAchRetryPolicy({ ...extractAchFailureCodesFromError(err, err.paymentRecord), priorAttempts: 0 }).allowRetry;
  }
  return classifyMonthlyAutopayCardDecline(err, err.paymentRecord).hardDecline;
}

function buildFinalLogExtra(err, hardDeclineGraceExpired, isBank) {
  const extra = {};
  if (err.hardDeclineFinalized || (hardDeclineGraceExpired && !isBank)) extra.hard_decline_finalized = true;
  if (err.achPermanentFinalized || (hardDeclineGraceExpired && isBank)) extra.ach_permanent_finalized = true;
  if (err.achRetryStopped) extra.ach_retry_stopped = true;
  return extra;
}

function isStoppedPreCharge(err) {
  return Boolean(err.hardDeclineFinalized || err.achPermanentFinalized || err.achRetryStopped || err.ladderExhausted);
}

function formatFinalFailureReason({ stoppedEarly, finalRetryCount, message }) {
  const stopped = stoppedEarly || finalRetryCount < MAX_CARD_RETRY_RUNGS;
  return stopped ? `Final retry failed (retry ladder stopped): ${message}` : `Final retry failed: ${message}`;
}

function resolveGraceExpiry({ stoppedPreCharge, achCapHit, actualAttemptRecorded, newRetryCount, payment, err, methodType }) {
  if (stoppedPreCharge || achCapHit || !actualAttemptRecorded || newRetryCount >= MAX_CARD_RETRY_RUNGS) return false;
  return isRetryHardDeclineExpired(payment, err, methodType);
}

async function evaluateRetryFailure({ payment, originalMeta = {}, customer, err, newRetryCount, attemptedMethodType, originMethodType = null, db }) {
  const methodType = await resolveAttemptedMethodType(customer, err, payment, attemptedMethodType, db || defaultDb);
  const isBank = isBankMethodType(methodType);
  const priorAchRetries = countPriorAchRetries(payment, originalMeta, originMethodType);
  const actualAttemptRecorded = Boolean(err?.paymentRecord?.id);
  const achCapHit = isBank && actualAttemptRecorded && (priorAchRetries + 1) >= MAX_ACH_RETRY_RUNGS;
  const stoppedPreCharge = isStoppedPreCharge(err);
  const hardDeclineGraceExpired = resolveGraceExpiry({ stoppedPreCharge, achCapHit, actualAttemptRecorded, newRetryCount, payment, err, methodType });
  const stoppedEarly = stoppedPreCharge || achCapHit || hardDeclineGraceExpired;
  const isFinalFailure = stoppedEarly || newRetryCount >= MAX_CARD_RETRY_RUNGS;
  const finalRetryCount = stoppedPreCharge ? payment.retry_count : newRetryCount;
  const failureReason = formatFinalFailureReason({ stoppedEarly, finalRetryCount, message: err.message });
  const finalLogExtra = buildFinalLogExtra(achCapHit ? { ...err, achRetryStopped: true } : err, hardDeclineGraceExpired, isBank);
  return { isFinalFailure, finalRetryCount, failureReason, hardDeclineGraceExpired, isBank, achCapHit, priorAchRetries, finalLogExtra };
}

function buildFinalFailureCopy({ err, hardDeclineGraceExpired, isBank, achCapHit, amount, pauseLine, pauseSummary, customer }) {
  const name = `${customer.first_name} ${customer.last_name}`;
  if (err.hardDeclineFinalized || (hardDeclineGraceExpired && !isBank)) {
    return {
      why: `$${amount} card declined permanently and ${pauseLine}.`,
      ownerText: (who) => `Autopay stopped: ${who} — $${amount} hard card decline after 6-day grace; ${pauseLine}. Last error: ${err.message}`,
      alertTitle: `Payment failed on permanently declined card — $${amount}`,
      alertDescription: `Monthly payment for ${name} hit a permanent card decline with no card update during the 6-day grace period. ${pauseSummary} Last error: ${err.message}`,
    };
  }
  if (err.achPermanentFinalized || (hardDeclineGraceExpired && isBank)) {
    return {
      why: `$${amount} bank account rejected permanently and ${pauseLine}.`,
      ownerText: (who) => `Autopay stopped: ${who} — $${amount} permanent ACH bank return after 6-day grace; ${pauseLine}. Last error: ${err.message}`,
      alertTitle: `ACH payment failed on rejected bank account — $${amount}`,
      alertDescription: `Monthly ACH payment for ${name} hit a permanent bank return with no replacement method added during the 6-day grace period. ${pauseSummary} Last error: ${err.message}`,
    };
  }
  if (err.achRetryStopped || achCapHit) {
    return {
      why: `$${amount} bank debit stopped and ${pauseLine}.`,
      ownerText: (who) => `Autopay stopped: ${who} — $${amount} ACH retry limit reached; ${pauseLine}. Last error: ${err.message}`,
      alertTitle: `ACH payment stopped after retry limit — $${amount}`,
      alertDescription: `Monthly ACH payment for ${name} reached the NACHA retry limit. ${pauseSummary} Last error: ${err.message}`,
    };
  }
  return {
    why: `$${amount} failed 3 times and ${pauseLine}.`,
    ownerText: (who) => `Autopay exhausted: ${who} — $${amount} failed 3x; ${pauseLine}. Last error: ${err.message}`,
    alertTitle: `Payment failed after 3 retries — $${amount}`,
    alertDescription: `Monthly payment for ${name} failed 3 times. ${pauseSummary} Last error: ${err.message}`,
  };
}

function buildChargeCallOpts(preCharge) {
  const opts = {};
  if (preCharge?.assertSelectedMethod) opts.assertSelectedMethod = preCharge.assertSelectedMethod;
  if (preCharge?.initialPaymentMetadata) opts.initialPaymentMetadata = preCharge.initialPaymentMetadata;
  return Object.keys(opts).length ? opts : null;
}

// Errors that say something about the customer's payment. A decline carries `paymentRecord` (null when the failed row could not
// be saved), and so does a stopped ladder; the two codes are money taken but not recorded, and no card or bank to charge.
const PAYMENT_OUTCOME_CODES = ['STRIPE_CHARGED_DB_FAILED', 'NO_AUTOPAY_METHOD'];
const isPaymentOutcome = (err) => Object.prototype.hasOwnProperty.call(err, 'paymentRecord') || PAYMENT_OUTCOME_CODES.includes(err.code);

/**
 * The retry leaves its row exactly as it was, for the next sweep: no try spent, no notice, no pause. That is a policy lookup
 * that failed or moved the retry, and any error of ours that is not a payment outcome (a database timeout, a Stripe customer
 * read). Every one of those is thrown before Stripe is asked for money, so trying again tomorrow cannot charge twice.
 */
function leavesRetryArmed(err) {
  return err.code === RETRY_POLICY_LOOKUP_FAILED || err.code === RETRY_POLICY_RESCHEDULED || !isPaymentOutcome(err);
}

module.exports = {
  RETRY_POLICY_LOOKUP_FAILED, RETRY_POLICY_RESCHEDULED, guardPreChargeRetryPolicy,
  buildChargeCallOpts, leavesRetryArmed,
  graceAnchorForPayment, planRetrySchedule, evaluateRetryFailure, buildFinalFailureCopy,
};
