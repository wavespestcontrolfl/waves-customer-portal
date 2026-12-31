/**
 * Paper check deposit recording, private admin-only front photo storage (`check-photos/`
 * S3 prefix behind requireAdmin + 60s signed URLs), and atomic multi-invoice settlement.
 */
const crypto = require('crypto');
const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const db = require('../models/db');
const config = require('../config');
const logger = require('./logger');
const { etDateString, parseETDateTime } = require('../utils/datetime-et');
const { validDateOnly } = require('../utils/date-only');
const { guardOpenPaymentIntentForPrepaid } = require('./prepaid-pi-guard');
const { assertInvoiceDepositSettlementReady } = require('./estimate-deposits');
const { planChoicePairKey, lockPlanChoicePair, assertPlanChoiceCounterpartPayable, prepayNoteFirstInvoiceNumber } = require('./pay-plan-choice');
const { assertInvoiceCollectible, invoiceAmountDue, visitRefusesSettlement } = require('./invoice-helpers');
const {
  retireOpenPaymentIntentBeforeSettlement, settleLockedInvoiceInTransaction, runManualPaymentPostCommitEffects,
} = require('./invoice-manual-payment');
const { closeAdminAlertKeys } = require('./admin-alert-episodes');
const { validateBankDepositForManualOrphan, matchDepositByPerson, cardOffers, depositAlertKeys } = require('./check-deposit-reconciler');
const { rowIsSelfPayDue } = require('./open-balance');
const { checkNumberFromReference } = require('./check-deposit-auto');

const CHECK_PHOTO_PREFIX = 'check-photos/';
const MAX_CHECK_PHOTO_BYTES = 10 * 1024 * 1024;
const CHECK_PHOTO_URL_TTL_SECONDS = 60;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIG = Buffer.from([0xff, 0xd8, 0xff]);

const s3 = new S3Client({
  region: config.s3?.region,
  credentials: config.s3?.accessKeyId
    ? { accessKeyId: config.s3.accessKeyId, secretAccessKey: config.s3.secretAccessKey }
    : undefined,
});

function serviceError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode, status: statusCode, isOperational: true });
}
function toDateStr(value) {
  if (!value) return null;
  if (typeof value === 'string') return validDateOnly(value.slice(0, 10)) ? value.slice(0, 10) : null;
  return (value instanceof Date && !Number.isNaN(value.getTime())) ? value.toISOString().slice(0, 10) : null;
}
function cleanOptionalText(val, maxLen) {
  const trimmed = typeof val === 'string' ? val.trim() : '';
  return trimmed ? trimmed.slice(0, maxLen) : null;
}
function normalizeCheckNumber(val) {
  if (val == null || val === '') return null;
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) throw serviceError(400, 'checkNumber must be a valid number or text');
    return String(val).slice(0, 64);
  }
  if (typeof val !== 'string') throw serviceError(400, 'checkNumber must be text or a number');
  const trimmed = val.trim();
  return trimmed ? trimmed.slice(0, 64) : null;
}
function detectedPhotoMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer.subarray(0, 3).equals(JPEG_SIG)) return 'image/jpeg';
  if (buffer.subarray(0, 8).equals(PNG_SIG)) return 'image/png';
  return (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') ? 'image/webp' : null;
}
function validateCheckPhoto(file) {
  if (!file) return null;
  if (!file.buffer || !file.size) throw serviceError(400, 'Check photo is empty');
  if (Number(file.size) > MAX_CHECK_PHOTO_BYTES) throw serviceError(400, 'Check photo must be 10 MB or smaller');
  const mime = detectedPhotoMime(file.buffer);
  if (!mime) throw serviceError(400, 'Check photo must be a JPG, PNG, or WebP image');
  return mime;
}
function safePhotoName(name = 'check-front') {
  return String(name || 'check-front').replace(/[/\\?%*:|"<>]/g, '_').replace(/[\r\n]/g, '_').trim().slice(0, 180) || 'check-front';
}

function publicCheckDeposit(row, invoices = []) {
  const customerName = [row.customer_first_name, row.customer_last_name].filter(Boolean).join(' ') || null;
  return {
    id: row.id, customer_id: row.customer_id, customer_name: customerName, check_number: row.check_number || null,
    amount_cents: Number(row.amount_cents), received_date: toDateStr(row.received_date),
    status: row.status, has_photo: Boolean(row.photo_s3_key),
    photo_file_name: row.photo_s3_key ? (row.photo_file_name || null) : null,
    deposit_txn_date: toDateStr(row.deposit_txn_date), deposited_at: row.deposited_at || null,
    receipt_gate_state: row.receipt_gate_state || null, notes: row.notes || null,
    created_at: row.created_at || null, invoices,
  };
}

async function uploadCheckPhoto(checkDepositId, file, mimeType) {
  if (!config.s3?.bucket) throw serviceError(500, 'Check photo storage is not configured');
  const key = `${CHECK_PHOTO_PREFIX}${checkDepositId}/${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  await s3.send(new PutObjectCommand({ Bucket: config.s3.bucket, Key: key, Body: file.buffer, ContentType: mimeType, ServerSideEncryption: 'AES256' }));
  return { key, mimeType, fileName: safePhotoName(file.originalname), sizeBytes: Number(file.size) };
}
async function defaultDeletePhoto(key) {
  if (!key || !config.s3?.bucket) return;
  await s3.send(new DeleteObjectCommand({ Bucket: config.s3.bucket, Key: key }));
}
function resolveCheckSettlementAt(recDate, todayEt = etDateString()) {
  return recDate === todayEt ? new Date() : parseETDateTime(`${recDate}T00:00`);
}
async function signedCheckPhotoUrl(checkDeposit) {
  if (!checkDeposit?.photo_s3_key) throw serviceError(404, 'No check photo on file');
  if (!config.s3?.bucket) throw serviceError(500, 'Check photo storage is not configured');
  return getSignedUrl(s3, new GetObjectCommand({ Bucket: config.s3.bucket, Key: checkDeposit.photo_s3_key, ResponseContentDisposition: 'inline' }), { expiresIn: CHECK_PHOTO_URL_TTL_SECONDS });
}
function validateCheckRecordInput({ invoiceIds, amountCents, receivedDate }) {
  const uniqueIds = [...new Set((Array.isArray(invoiceIds) ? invoiceIds : []).map((x) => String(x || '').trim()).filter(Boolean))];
  if (!uniqueIds.length) throw serviceError(400, 'Select at least one open invoice for this check');
  if (uniqueIds.some((id) => !UUID_RE.test(id))) throw serviceError(400, 'Every invoiceId must be a valid UUID');
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) throw serviceError(400, 'Check amount must be greater than $0.00');
  const todayEt = etDateString();
  let recDate = todayEt;
  if (receivedDate != null && receivedDate !== '') {
    if (typeof receivedDate !== 'string' || !validDateOnly(receivedDate)) throw serviceError(400, 'receivedDate must be YYYY-MM-DD');
    recDate = receivedDate;
  }
  if (recDate > todayEt) throw serviceError(400, 'Check received date cannot be in the future');
  return { uniqueIds: uniqueIds.sort(), recDate };
}

function assertTargetInvoiceRow(inv, expectedCustomerId) {
  if (String(inv.customer_id) !== expectedCustomerId) throw serviceError(400, 'All invoices on one check must belong to the same customer');
  if (inv.status === 'draft') throw serviceError(400, `Invoice ${inv.invoice_number} is still a draft and cannot take a check`);
  if (inv.payer_statement_id) throw serviceError(400, `Invoice ${inv.invoice_number} belongs to a payer statement`);
  try { assertInvoiceCollectible(inv); } catch (err) { throw serviceError(inv.status === 'processing' ? 409 : 400, err.message); }
  const dueCents = Math.round(invoiceAmountDue(inv) * 100);
  if (dueCents <= 0) throw serviceError(400, `Invoice ${inv.invoice_number} has no balance due`);
  return dueCents;
}

function validateTargetBatch(rows, uniqueIds, amountCents, expectedCustomerId = null) {
  if (rows.length !== uniqueIds.length) throw serviceError(404, 'One or more invoices were not found');
  const customerId = expectedCustomerId || String(rows[0].customer_id);
  const seenPairs = new Set();
  const selectedNums = new Set(rows.map((r) => r.invoice_number).filter(Boolean));
  let totalDueCents = 0;
  const targets = rows.map((inv) => {
    const dueCents = assertTargetInvoiceRow(inv, customerId);
    const pairKey = planChoicePairKey(inv);
    const namedFirst = prepayNoteFirstInvoiceNumber(inv.notes);
    if ((pairKey && seenPairs.has(pairKey)) || (namedFirst && namedFirst !== inv.invoice_number && selectedNums.has(namedFirst))) {
      throw serviceError(409, 'Selected invoices include mutually exclusive billing options — select only one');
    }
    if (pairKey) seenPairs.add(pairKey);
    totalDueCents += dueCents;
    return { invoice: inv, dueCents };
  });
  if (totalDueCents !== amountCents) throw serviceError(400, `Check amount ($${(amountCents / 100).toFixed(2)}) must match the selected invoices total ($${(totalDueCents / 100).toFixed(2)})`);
  return { customerId, targets };
}

async function assertLockedInvoiceGuards(trx, locked, ctx) {
  const lockedPi = locked.stripe_payment_intent_id || null;
  if (lockedPi && lockedPi !== ctx.triagedPiById.get(locked.id)) {
    throw serviceError(409, `A new payment session started for invoice ${locked.invoice_number} — retry recording the check`);
  }
  try {
    await ctx.stripeSvc.assertNoInvoiceChargeReconciliationPending(locked.id, trx);
  } catch (err) {
    if (['STRIPE_CHARGE_IN_PROGRESS', 'STRIPE_AMBIGUOUS_OUTCOME', 'STRIPE_CHARGED_DB_FAILED'].includes(err.code)) {
      throw serviceError(409, `${err.message} — resolve it before recording this check`);
    }
    throw err;
  }
  const neverRan = await visitRefusesSettlement(trx, locked.scheduled_service_id);
  if (neverRan) throw serviceError(409, `Invoice ${locked.invoice_number}'s visit is ${neverRan.replace('_', '-')} — nothing was recorded`);
  await ctx.depositReadyFn(trx, locked);
  await ctx.planChoiceGuardFn(trx, locked, { inspectStripe: true, retireConfirmable: true });
}

async function runCheckPostCommitEffects(settledItems, { checkNumber, settlementAt, recordedBy, recordedByTechId, database }) {
  for (const item of settledItems) {
    const inv = item.invoice;
    await runManualPaymentPostCommitEffects(inv, {
      method: 'check',
      settledAmount: item.amountCents / 100,
      settledPaymentId: item.paymentId,
      trimmedReference: checkNumber || '',
      recordedBy,
      recordedByTechnicianId: recordedByTechId,
      sendReceipt: false,
      queueReceipt: false,
      receiptQueued: false,
      settledAt: settlementAt || null,
      checkDepositId: item.checkDepositId,
      activityDescription: `Check payment recorded for ${inv.invoice_number} ($${(item.amountCents / 100).toFixed(2)}${checkNumber ? ` · ref ${checkNumber}` : ''}) — ${recordedBy}`,
      database,
    });
  }
}

async function lockBatchPlanChoicePairs(trx, rows, lockPlanChoiceFn) {
  const byKey = new Map();
  for (const row of rows) { const k = planChoicePairKey(row); if (k && !byKey.has(k)) byKey.set(k, row); }
  for (const k of [...byKey.keys()].sort()) await lockPlanChoiceFn(trx, byKey.get(k));
}

// Also asked before a photo of a check records a payment by itself (admin-invoices.js).
async function findDuplicateCheckWarning(conn, ctx) {
  if (!ctx.checkNumber || ctx.allowDuplicateCheck) return null;
  // "002187", "2187" and "Check #2187" are one check; a reference that is no check number is compared as written.
  const number = checkNumberFromReference(ctx.checkNumber)?.replace(/^0+(?=\d)/, '');
  const same = number ? `\\s*(check|chk|ck)?\\s*(number|no\\.?|#)?\\s*0*${number}\\s*` : ctx.checkNumber.replace(/[^\w\s]/g, '\\$&');
  const dup = await conn('check_deposits').where({ customer_id: ctx.customerId, amount_cents: ctx.amountCents, received_date: ctx.recDate }).whereIn('status', ['received', 'deposited']).whereRaw('check_number ~* ?', [`^${same}$`]).first('id')
    || await conn('invoices').where({ customer_id: ctx.customerId, payment_method: 'check' }).whereIn('status', ['paid', 'prepaid']).whereRaw('payment_reference ~* ?', [`^${same}$`]).first('id')
    || await conn('payments').where({ customer_id: ctx.customerId, status: 'paid' }).whereNull('processor').whereRaw('description ~* ?', [` — check.*\\(${same}\\)`]).first('id');
  return dup ? 'A check with that number is already recorded for this customer' : null;
}
async function assertNoDuplicateCheck(conn, ctx) {
  const warn = await findDuplicateCheckWarning(conn, ctx);
  if (warn) throw serviceError(409, `${warn} — confirm duplicate check to proceed`);
}

const OPEN_SELF_PAY_STATUSES = new Set(['sent', 'viewed', 'overdue']);
function parseJsonObj(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return {}; }
}
function isInvoiceOrphanSelfPayCandidate(inv) {
  return OPEN_SELF_PAY_STATUSES.has(String(inv.status || '').toLowerCase()) && !(Number(inv.amount_paid || 0) > 0)
    && !inv.payer_id && !inv.payer_statement_id && !/^(payer_billed|chemical_addon_review):/.test(String(inv.scheduled_send_error || ''));
}
async function assertOrphanInvoicesSelfPay(conn, invoices, selfPayFn, useSavepoint = false) {
  for (const inv of invoices) {
    if (!isInvoiceOrphanSelfPayCandidate(inv)) throw serviceError(409, `Invoice ${inv.invoice_number} is not an open whole-balance self-pay invoice — refresh the page`);
    const run = (c) => selfPayFn(inv.customer_id, inv, { database: c });
    const ok = useSavepoint && typeof conn.transaction === 'function' ? await conn.transaction(run) : await run(conn);
    if (!ok) throw serviceError(409, `Invoice ${inv.invoice_number} is payer-billed or no longer eligible for self-pay check matching — refresh the page`);
  }
}
async function assertOrphanBankResult(conn, ctx, check) {
  if (check?.ok) return;
  if (!check?.duplicateWarning) throw serviceError(409, check?.reason || 'This bank deposit changed or was already claimed — refresh the page');
  const numWarn = await findDuplicateCheckWarning(conn, ctx);
  throw serviceError(409, `${[check.duplicateWarning, numWarn].filter(Boolean).join('; ')} — confirm duplicate check to proceed`);
}
async function loadAndValidateOrphan(conn, rows, ctx, lock) {
  if (!UUID_RE.test(String(ctx.orphanId))) throw serviceError(400, 'orphanId must be a valid UUID');
  const oq = conn('check_deposit_orphans').where({ id: ctx.orphanId, status: 'open' });
  const orphan = await (lock ? oq.forUpdate() : oq).first();
  if (!orphan) throw serviceError(409, 'This unmatched bank check deposit was already resolved or dismissed');
  if (Number(orphan.amount_cents) !== ctx.amountCents) throw serviceError(400, `Selected invoices total ($${(ctx.amountCents / 100).toFixed(2)}) must match the bank deposit ($${(Number(orphan.amount_cents) / 100).toFixed(2)})`);
  const bq = orphan.bank_transaction_id ? conn('bank_transactions').where({ id: orphan.bank_transaction_id }) : null;
  const bt = bq ? await (lock ? bq.forUpdate() : bq).first() : null;
  const check = await ctx.validateOrphanBankFn(conn, orphan, bt, ctx.amountCents, { allowDuplicateCheck: ctx.allowDuplicateCheck });
  await assertOrphanBankResult(conn, ctx, check);
  const depDate = check.depDate || toDateStr(orphan.txn_date);
  if (depDate && ctx.recDate > depDate) throw serviceError(400, `Date received (${ctx.recDate}) cannot be after the Capital One deposit date (${depDate})`);
  await assertOrphanInvoicesSelfPay(conn, rows, ctx.selfPayFn, lock);
  return { orphan, bt, depDate };
}
async function claimLockedOrphanInTransaction(trx, ctx, targets) {
  if (!ctx.orphanId) return null;
  const { orphan, bt, depDate } = await loadAndValidateOrphan(trx, targets.map((t) => t.invoice), ctx, true);
  const claimed = await trx('bank_transactions').where({ id: bt.id, status: 'unmatched' }).update({
    status: 'ignored', match_method: 'check_deposit', matched_at: trx.fn.now(),
    suggestion: JSON.stringify({ ...parseJsonObj(bt.suggestion), checkDepositId: ctx.checkDepositId }), updated_at: trx.fn.now(),
  });
  if (!claimed) throw serviceError(409, 'This bank deposit was claimed concurrently — nothing was recorded');
  await trx('check_deposit_orphans').where({ id: orphan.id, status: 'open' }).update({ status: 'resolved', resolved_by_tech_id: ctx.recordedByTechId, resolved_at: trx.fn.now(), updated_at: trx.fn.now() });
  return { bankTransactionId: bt.id, plaidTransactionId: bt.plaid_transaction_id || orphan.plaid_transaction_id, depositTxnDate: depDate };
}

async function preflightBatchRefusals(database, rows, ctx) {
  if (ctx.orphanId) await loadAndValidateOrphan(database, rows, ctx, false);
  await assertNoDuplicateCheck(database, ctx);
  for (const inv of rows) {
    try { await ctx.stripeSvc.assertNoInvoiceChargeReconciliationPending(inv.id, database, { readOnly: true }); } catch (err) {
      if (['STRIPE_CHARGE_IN_PROGRESS', 'STRIPE_AMBIGUOUS_OUTCOME', 'STRIPE_CHARGED_DB_FAILED'].includes(err.code)) throw serviceError(409, `${err.message} — resolve it before recording this check`);
      throw err;
    }
    const neverRan = await visitRefusesSettlement(database, inv.scheduled_service_id);
    if (neverRan) throw serviceError(409, `Invoice ${inv.invoice_number}'s visit is ${neverRan.replace('_', '-')} — nothing was recorded`);
    await ctx.depositReadyFn(database, inv, { lock: false });
    await ctx.planChoiceGuardFn(database, inv, { inspectStripe: true, retireConfirmable: false });
  }
}

async function insertCheckDepositRow(trx, ctx, settledItems, claimedOrphan) {
  const photo = ctx.uploaded || {};
  const [checkRow] = await trx('check_deposits').insert({
    id: ctx.checkDepositId, customer_id: ctx.customerId, check_number: ctx.checkNumber,
    amount_cents: ctx.amountCents, received_date: ctx.recDate,
    status: claimedOrphan ? 'deposited' : 'received',
    bank_transaction_id: claimedOrphan?.bankTransactionId || null,
    plaid_transaction_id: claimedOrphan?.plaidTransactionId || null,
    deposit_txn_date: claimedOrphan?.depositTxnDate || null,
    deposited_at: claimedOrphan ? trx.fn.now() : null,
    receipt_gate_state: claimedOrphan ? 'manual_orphan_match' : null,
    photo_s3_key: photo.key || null, photo_mime_type: photo.mimeType || null,
    photo_file_name: photo.fileName || null, photo_size_bytes: photo.sizeBytes || null,
    recorded_by_tech_id: ctx.recordedByTechId, notes: ctx.note,
  }).returning('*');
  await trx('check_deposit_invoices').insert(settledItems.map((s) => ({ check_deposit_id: ctx.checkDepositId, invoice_id: s.invoice.id, amount_cents: s.amountCents })));
  return checkRow;
}
async function lockAndSettleCheckTransaction(database, ctx) {
  let commitIssued = false;
  try {
    return await database.transaction(async (trx) => {
      if (typeof trx.raw === 'function') await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), ?)', ['check-deposit-match', Number(ctx.amountCents)]);
      if (typeof trx.raw === 'function' && typeof ctx.payCombined.lockCombinedCustomers === 'function') {
        await ctx.payCombined.lockCombinedCustomers(trx, [ctx.customerId]);
      }
      await trx('customers').where({ id: ctx.customerId }).forUpdate().first('id', 'payer_id');
      await lockBatchPlanChoicePairs(trx, ctx.preloadedRows, ctx.lockPlanChoiceFn);
      await assertNoDuplicateCheck(trx, ctx);
      for (const inv of ctx.preloadedRows) {
        await ctx.payCombined.releaseCombinedSessionBeforeCollection(trx, inv, { context: 'recording a check deposit' });
      }
      const lockedRows = await trx('invoices').whereIn('id', ctx.uniqueIds).orderBy('id', 'asc').forUpdate();
      const { targets } = validateTargetBatch(lockedRows, ctx.uniqueIds, ctx.amountCents, ctx.expectedCustomerId || ctx.customerId);
      for (const { invoice } of targets) await assertLockedInvoiceGuards(trx, invoice, ctx);
      const claimedOrphan = await claimLockedOrphanInTransaction(trx, ctx, targets);
      const settledItems = [];
      for (const { invoice, dueCents } of targets) {
        const settled = await settleLockedInvoiceInTransaction(trx, invoice, {
          method: 'check',
          trimmedReference: ctx.checkNumber,
          appendNoteToInvoice: false,
          recordedBy: ctx.recordedBy,
          recordedByTechnicianId: ctx.recordedByTechId,
          recordCloseoutPinFn: ctx.recordCloseoutPinFn,
          paymentDate: ctx.recDate,
          paidAt: ctx.settlementAt,
          settledEventAt: ctx.settlementAt,
          checkDepositId: ctx.checkDepositId,
        });
        if (!settled) throw serviceError(409, `Invoice ${invoice.invoice_number} changed before payment could be recorded`);
        settledItems.push({ invoice: settled.invoice, paymentId: settled.paymentId, amountCents: dueCents, checkDepositId: ctx.checkDepositId });
      }
      const checkRow = await insertCheckDepositRow(trx, ctx, settledItems, claimedOrphan);
      commitIssued = true;
      return { checkRow, settledItems, orphanPlaidId: claimedOrphan?.plaidTransactionId || null };
    });
  } catch (err) {
    if (err && typeof err === 'object') err.checkTxOutcome = commitIssued ? 'unknown' : 'rolled_back';
    throw err;
  }
}

async function preflightOpenPis(rows, inspectPiFn) {
  for (const inv of rows) {
    if (!inv.stripe_payment_intent_id) continue;
    const v = await inspectPiFn(inv);
    if (!v?.ok) {
      throw serviceError(409, v?.reason === 'payment_in_flight'
        ? `A payment is already in flight (${v.piStatus}); wait for it to settle or refund it before recording a check deposit`
        : `Open payment session ${inv.stripe_payment_intent_id} could not be verified (${v?.detail || 'payment service unavailable'}); resolve it before recording a check deposit`);
    }
  }
}

async function retireOpenPis(rows, retirePiFn) {
  const triagedPiById = new Map();
  for (const inv of rows) {
    triagedPiById.set(inv.id, inv.stripe_payment_intent_id || null);
    const blocked = await retirePiFn(inv, { action: 'recording a check deposit' });
    if (blocked) throw serviceError(blocked.status, blocked.error);
  }
  return triagedPiById;
}

function resolveCheckRuntime(opts) {
  return {
    database: opts.database || db, uploadPhotoFn: opts.uploadPhotoFn || uploadCheckPhoto, deletePhotoFn: opts.deletePhotoFn || defaultDeletePhoto,
    inspectPiFn: opts.inspectPiFn || ((inv) => guardOpenPaymentIntentForPrepaid(inv, { inspectOnly: true })),
    retirePiFn: opts.retirePiFn || retireOpenPaymentIntentBeforeSettlement, runEffectsFn: opts.runEffectsFn || runCheckPostCommitEffects,
    depositReadyFn: opts.depositReadyFn || assertInvoiceDepositSettlementReady,
    planChoiceGuardFn: opts.planChoiceGuardFn || assertPlanChoiceCounterpartPayable,
    lockPlanChoiceFn: opts.lockPlanChoiceFn || lockPlanChoicePair,
    payCombined: opts.payCombined || require('./pay-combined'), stripeSvc: opts.stripeSvc || require('./stripe'),
    recordCloseoutPinFn: opts.recordCloseoutPinFn || require('./invoice-issued-closeout').recordApprovedPaidCloseoutTarget,
    recordedBy: opts.recordedBy || 'admin', recordedByTechId: opts.recordedByTechId || null,
  };
}

function resolveOrphanOpts(opts) {
  return { orphanId: opts.orphanId ? String(opts.orphanId).trim() : null, selfPayFn: opts.selfPayFn || rowIsSelfPayDue, validateOrphanBankFn: opts.validateOrphanBankFn || validateBankDepositForManualOrphan };
}
async function cleanupUploadedPhotoAfterError(rt, uploaded, err) {
  if (!uploaded?.key) return;
  if (err?.checkTxOutcome === 'rolled_back') await rt.deletePhotoFn(uploaded.key).catch((e) => logger.warn(`[check-deposits] photo cleanup failed: ${e.message}`));
  else logger.warn(`[check-deposits] Keeping photo ${uploaded.key}: commit outcome unknown`);
}
async function recordCheckDeposit(opts = {}) {
  const rt = resolveCheckRuntime(opts);
  const { uniqueIds, recDate } = validateCheckRecordInput(opts);
  const checkNumber = normalizeCheckNumber(opts.checkNumber);
  const photoMime = validateCheckPhoto(opts.photoFile || null);
  const preloadedRows = await rt.database('invoices').whereIn('id', uniqueIds).orderBy('id', 'asc');
  const expectedCustomerId = opts.customerId ? String(opts.customerId).trim() : null;
  if (expectedCustomerId && !UUID_RE.test(expectedCustomerId)) throw serviceError(400, 'customerId must be a valid UUID');
  const { customerId } = validateTargetBatch(preloadedRows, uniqueIds, opts.amountCents, expectedCustomerId);
  const allowDuplicateCheck = Boolean(opts.allowDuplicateCheck);
  const orphanOpts = resolveOrphanOpts(opts);
  await preflightBatchRefusals(rt.database, preloadedRows, { ...rt, ...orphanOpts, customerId, expectedCustomerId, checkNumber, amountCents: opts.amountCents, recDate, allowDuplicateCheck });
  await preflightOpenPis(preloadedRows, rt.inspectPiFn);
  const settlementAt = resolveCheckSettlementAt(recDate);
  const checkDepositId = crypto.randomUUID();
  const note = cleanOptionalText(opts.note, 400);
  const uploaded = opts.photoFile ? await rt.uploadPhotoFn(checkDepositId, opts.photoFile, photoMime) : null;
  let result;
  try {
    let triagedPiById;
    try { triagedPiById = await retireOpenPis(preloadedRows, rt.retirePiFn); } catch (e) { if (e && typeof e === 'object') e.checkTxOutcome = 'rolled_back'; throw e; }
    result = await lockAndSettleCheckTransaction(rt.database, { ...rt, ...orphanOpts, checkDepositId, customerId, expectedCustomerId, uniqueIds, preloadedRows, amountCents: opts.amountCents, recDate, settlementAt, checkNumber, note, allowDuplicateCheck, uploaded, triagedPiById });
  } catch (err) {
    await cleanupUploadedPhotoAfterError(rt, uploaded, err);
    throw err;
  }
  await rt.runEffectsFn(result.settledItems, { checkNumber, settlementAt, recordedBy: rt.recordedBy, recordedByTechId: rt.recordedByTechId, database: rt.database });
  if (result.orphanPlaidId) await closeAdminAlertKeys(rt.database, [`check-deposit-orphan:${result.orphanPlaidId}`, `check-deposit-ambiguous:${result.orphanPlaidId}`], 'check deposit matched', { resolution: 'Recorded from unmatched bank deposit card' }).catch((e) => logger.warn(`[check-deposits] orphan alert close failed: ${e.message}`));
  return publicCheckDeposit(result.checkRow, result.settledItems.map((s) => ({ invoiceId: s.invoice.id, invoiceNumber: s.invoice.invoice_number, amountCents: s.amountCents })));
}

async function listCheckDeposits({ limit = 50, database = db } = {}) {
  const cap = Math.min(Math.max(1, Number(limit) || 50), 100);
  const [checks, orphans] = await Promise.all([
    database('check_deposits').orderBy('received_date', 'desc').orderBy('created_at', 'desc').limit(cap).select('*'),
    database('check_deposit_orphans').where({ status: 'open' }).orderBy('txn_date', 'desc').limit(cap).select('*'),
  ]);
  const customerIds = [...new Set(checks.map((c) => c.customer_id).filter(Boolean))];
  const [links, custRows] = checks.length
    ? await Promise.all([
      database('check_deposit_invoices as cdi')
        .join('invoices as i', 'i.id', 'cdi.invoice_id')
        .whereIn('cdi.check_deposit_id', checks.map((c) => c.id))
        .select('cdi.check_deposit_id', 'cdi.invoice_id', 'cdi.amount_cents', 'i.invoice_number', 'i.status'),
      customerIds.length ? database('customers').whereIn('id', customerIds).select('id', 'first_name', 'last_name') : [],
    ])
    : [[], []];
  const custById = new Map(custRows.map((cu) => [String(cu.id), cu]));
  const byCheck = new Map();
  for (const l of links) {
    if (!byCheck.has(l.check_deposit_id)) byCheck.set(l.check_deposit_id, []);
    byCheck.get(l.check_deposit_id).push({
      invoice_id: l.invoice_id, invoice_number: l.invoice_number, amount_cents: Number(l.amount_cents), status: l.status,
    });
  }
  return {
    checks: checks.map((c) => {
      const cu = custById.get(String(c.customer_id));
      return publicCheckDeposit(cu ? { ...c, customer_first_name: cu.first_name, customer_last_name: cu.last_name } : c, byCheck.get(c.id) || []);
    }),
    orphans: orphans.map((o) => ({
      id: o.id, txn_date: toDateStr(o.txn_date), amount_cents: Number(o.amount_cents),
      account_label: o.account_label || null, description: o.description || null,
      candidates: Array.isArray(o.candidates) ? o.candidates : [], created_at: o.created_at,
    })),
  };
}

// Only the checks the person saw are ruled out: the hourly pass may have added one since the page loaded.
async function dismissOrphanDeposit(orphanId, { techId = null, shownCheckIds, database = db } = {}) {
  const [row] = await database('check_deposit_orphans')
    .where({ id: orphanId, status: 'open' })
    .update({
      status: 'dismissed', resolved_by_tech_id: techId, resolved_at: database.fn.now(), updated_at: database.fn.now(),
      not_these_check_ids: database.raw("not_these_check_ids || (SELECT COALESCE(jsonb_agg(id), '[]') FROM jsonb_path_query(candidates, '$[*].check_deposit_ids[*]') AS id WHERE ?::jsonb @> id)", [JSON.stringify(Array.isArray(shownCheckIds) ? shownCheckIds : [])]),
    })
    .returning('*');
  if (!row) throw serviceError(404, 'Open check deposit review card not found');
  await closeAdminAlertKeys(database, depositAlertKeys(row.plaid_transaction_id), 'check deposit dismissed', {
    resolution: 'Dismissed on the Invoices page',
  }).catch((err) => logger.warn(`[check-deposits] dismiss alert close failed: ${err.message}`));
  return { ok: true, id: row.id };
}

// The office answered "which check is this?": only an answer the card offers, re-checked under the matcher's own locks.
async function matchOrphanDeposit(orphanId, { checkDepositIds, techId = null, database = db, ...opts } = {}) {
  const picked = [...new Set((Array.isArray(checkDepositIds) ? checkDepositIds : []).map(String))].sort();
  const orphan = await database('check_deposit_orphans').where({ id: orphanId, status: 'open' }).first();
  if (!orphan) throw serviceError(404, 'Open check deposit review card not found');
  if (!cardOffers(orphan, picked.join('+'))) throw serviceError(400, 'Choose one of the checks listed for this deposit');
  const deposit = orphan.bank_transaction_id ? await database('bank_transactions').where({ id: orphan.bank_transaction_id }).first() : null;
  const matched = deposit && await matchDepositByPerson({ deposit, checkIds: picked, techId, database, ...opts });
  if (!matched) throw serviceError(409, 'This deposit or check changed, so nothing was matched. Refresh the page.');
  return { ok: true, id: orphan.id };
}

module.exports = {
  CHECK_PHOTO_PREFIX, MAX_CHECK_PHOTO_BYTES, CHECK_PHOTO_URL_TTL_SECONDS, toDateStr, normalizeCheckNumber,
  detectedPhotoMime, validateCheckPhoto, signedCheckPhotoUrl, resolveCheckSettlementAt,
  recordCheckDeposit, listCheckDeposits, dismissOrphanDeposit, matchOrphanDeposit, findDuplicateCheckWarning,
};
