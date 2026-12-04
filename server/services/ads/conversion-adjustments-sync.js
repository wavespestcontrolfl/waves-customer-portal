/**
 * Daily Google Ads offline conversion adjustments sync & preview.
 *
 * Scans `google_ads_conversion_uploads` rows with status='sent' within the
 * 55-day Google Ads adjustment lookback window and checks their source records:
 * - RETRACTION:
 *   - `completed_job_revenue`: linked invoice is missing, archived, voided,
 *     cancelled, refunded (on invoice or linked payment), or has net value <= 0.
 *   - `qualified_lead`: linked lead is soft-deleted or has status in
 *     NON_ENGAGED_LEAD_STATUSES (excluding 'handled', which marks a /book
 *     request closed after the customer booked online) or 'disqualified'.
 * - RESTATEMENT (only for `completed_job_revenue` when not retracted):
 *   - Net invoice value > 0 and differs by >= $0.50 from the prior baseline
 *     (last sent RESTATEMENT adjustedValue, or initial conversion_value).
 *
 * Idempotency is tracked in `payload_summary.lastAdjustment` (no DB migration).
 * Never mutates `status = 'sent'`.
 */

const db = require('../../models/db');
const logger = require('../logger');
const { NON_ENGAGED_LEAD_STATUSES } = require('../lead-statuses');
const adjustments = require('./google-conversion-adjustments');

const LOOKBACK_DAYS = 55;
const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 2000;
const RESTATEMENT_MIN_DELTA = 0.5;
const DEFAULT_CURRENCY = 'USD';
const CONVERSION_NOT_FOUND_SETTLE_MS = 24 * 60 * 60 * 1000;
const TERMINAL_ADJUSTMENT_STATUSES = new Set(['conversion_not_found', 'already_retracted', 'expired']);
const TERMINAL_ADJUSTMENT_ERROR_CODES = new Map([
  [4, 'CONVERSION_ALREADY_RETRACTED'],
  [5, 'CONVERSION_NOT_FOUND'],
  [6, 'CONVERSION_EXPIRED'],
]);
const NON_SURCHARGE_PAYMENT_STATUSES = new Set(['failed', 'canceled', 'cancelled']);

const RETRACTED_INVOICE_STATUSES = new Set(['void', 'refunded', 'canceled', 'cancelled']);
// `handled` means a /book "Can't find a time?" lead closed itself because the
// customer booked online (owner ruling 2026-10-01) — never retract real buyers.
const JUNK_LEAD_STATUSES = new Set(
  [...NON_ENGAGED_LEAD_STATUSES, 'disqualified']
    .map((s) => String(s).toLowerCase())
    .filter((s) => s !== 'handled'),
);

function parseJsonObject(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function normalizeLimit(limit) {
  const parsed = parseInt(limit, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_LIMIT;
  return Math.min(parsed, MAX_LIMIT);
}

function resolveNow(now) {
  const d = now instanceof Date ? now : (now ? new Date(now) : new Date());
  if (Number.isNaN(d.getTime())) {
    throw new Error(`Invalid reference timestamp: "${now}"`);
  }
  return d;
}

function formatAdjustmentTimestamp(ts, fallbackNow) {
  if (ts) {
    const parsed = ts instanceof Date ? ts : new Date(ts);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return fallbackNow.toISOString();
}

function conversionActionIdForType(conversionType) {
  if (conversionType === 'qualified_lead') {
    return (
      process.env.GOOGLE_ADS_DM_QUALIFIED_LEAD_CONVERSION_ACTION_ID
      || process.env.GOOGLE_ADS_DATA_MANAGER_QUALIFIED_LEAD_CONVERSION_ACTION_ID
      || null
    );
  }
  if (conversionType === 'completed_job_revenue') {
    return (
      process.env.GOOGLE_ADS_DM_COMPLETED_JOB_CONVERSION_ACTION_ID
      || process.env.GOOGLE_ADS_DATA_MANAGER_COMPLETED_JOB_CONVERSION_ACTION_ID
      || process.env.GOOGLE_ADS_CONVERSION_ACTION_ID
      || null
    );
  }
  return null;
}

function parseFiniteNumber(value) {
  if (value == null || value === '') return NaN;
  const n = Number(value);
  return Number.isFinite(n) ? n : NaN;
}

async function loadLinkedInvoices(knex, invoiceIds) {
  const uniqueIds = [...new Set(invoiceIds.filter(Boolean).map(String))];
  if (!uniqueIds.length) return new Map();
  const rows = await knex('invoices')
    .whereIn('id', uniqueIds)
    .select(
      'id',
      'status',
      'total',
      'archived_at',
      'stripe_payment_intent_id',
      'stripe_charge_id',
      'updated_at',
    );
  return new Map(rows.map((r) => [String(r.id), r]));
}

function indexPaymentsByLink(paymentRows) {
  const byCharge = new Map();
  const byPi = new Map();
  const pushMap = (map, key, val) => {
    if (!key) return;
    const arr = map.get(key) || [];
    arr.push(val);
    map.set(key, arr);
  };
  for (const p of paymentRows) {
    pushMap(byCharge, p.stripe_charge_id, p);
    pushMap(byPi, p.stripe_payment_intent_id, p);
  }
  return { byCharge, byPi };
}

function collectMatchedPayments(inv, byCharge, byPi) {
  const matched = [];
  const seen = new Set();
  for (const list of [byCharge.get(inv.stripe_charge_id), byPi.get(inv.stripe_payment_intent_id)]) {
    for (const p of list || []) {
      const key = p.id != null ? String(p.id) : `${p.stripe_charge_id || ''}:${p.stripe_payment_intent_id || ''}`;
      if (!seen.has(key)) {
        seen.add(key);
        matched.push(p);
      }
    }
  }
  return matched;
}

function paymentSurchargeAmount(payment, pStatus) {
  if (NON_SURCHARGE_PAYMENT_STATUSES.has(pStatus)) return 0;
  const surPaidCents = parseFiniteNumber(payment.surcharge_amount_cents);
  return Number.isFinite(surPaidCents) && surPaidCents > 0 ? surPaidCents / 100 : 0;
}

function summarizePaymentRefunds(matched) {
  let fullyRefunded = false;
  let partialRefundAmount = 0;
  let surchargeAmount = 0;
  let refundedAt = null;
  for (const p of matched) {
    const pStatus = String(p.status || '').trim().toLowerCase();
    const rStatus = String(p.refund_status || '').trim().toLowerCase();
    const isFull = pStatus === 'refunded' || rStatus === 'full';
    const rAmt = parseFiniteNumber(p.refund_amount);
    const rawRefund = Number.isFinite(rAmt) && rAmt > 0 ? rAmt : 0;
    const surCents = parseFiniteNumber(p.refunded_surcharge_cents);
    const surchargeRefund = Number.isFinite(surCents) && surCents > 0 ? surCents / 100 : 0;
    // Partial refunds include prorated card surcharge in refund_amount while invoices.total
    // excludes surcharge — subtract refunded_surcharge_cents so net matches base revenue.
    const baseRefund = Math.max(rawRefund - surchargeRefund, 0);
    if (isFull) fullyRefunded = true;
    else if (baseRefund > 0) partialRefundAmount += baseRefund;

    surchargeAmount += paymentSurchargeAmount(p, pStatus);

    const ts = (isFull || rawRefund > 0) ? (p.refunded_at || p.updated_at || null) : null;
    if (ts && (!refundedAt || new Date(ts) > new Date(refundedAt))) {
      refundedAt = ts;
    }
  }
  return {
    fullyRefunded,
    partialRefundAmount,
    surchargeAmount: Math.round(surchargeAmount * 100) / 100,
    refundedAt,
  };
}

async function loadRefundSignalsForInvoices(knex, invoicesById) {
  const signals = new Map();
  const invoices = [...invoicesById.values()];
  const chargeIds = [...new Set(invoices.map((i) => i.stripe_charge_id).filter(Boolean))];
  const piIds = [...new Set(invoices.map((i) => i.stripe_payment_intent_id).filter(Boolean))];
  if (!chargeIds.length && !piIds.length) return signals;

  const paymentRows = await knex('payments')
    .where((q) => {
      if (chargeIds.length) q.whereIn('stripe_charge_id', chargeIds);
      if (piIds.length) {
        if (chargeIds.length) q.orWhereIn('stripe_payment_intent_id', piIds);
        else q.whereIn('stripe_payment_intent_id', piIds);
      }
    })
    .select(
      'id',
      'status',
      'refund_status',
      'refund_amount',
      'surcharge_amount_cents',
      'refunded_surcharge_cents',
      'stripe_charge_id',
      'stripe_payment_intent_id',
      'refunded_at',
      'updated_at',
    );

  if (!Array.isArray(paymentRows) || !paymentRows.length) return signals;
  const { byCharge, byPi } = indexPaymentsByLink(paymentRows);
  for (const inv of invoices) {
    const matched = collectMatchedPayments(inv, byCharge, byPi);
    if (matched.length) signals.set(String(inv.id), summarizePaymentRefunds(matched));
  }
  return signals;
}

async function loadLinkedLeads(knex, leadIds) {
  const uniqueIds = [...new Set(leadIds.filter(Boolean).map(String))];
  if (!uniqueIds.length) return new Map();
  const rows = await knex('leads')
    .whereIn('id', uniqueIds)
    .select('id', 'status', 'deleted_at', 'updated_at');
  return new Map(rows.map((r) => [String(r.id), r]));
}

function buildRetractionCandidate(row, { payloadSummary, adjustmentDateTime, reason }) {
  const prev = parseFiniteNumber(row.conversion_value);
  return {
    uploadId: row.id,
    transactionId: row.transaction_id,
    orderId: row.transaction_id,
    conversionType: row.conversion_type,
    adjustmentType: adjustments.ADJUSTMENT_TYPES.RETRACTION,
    adjustedValue: null,
    previousValue: Number.isFinite(prev) ? prev : null,
    currencyCode: row.currency || DEFAULT_CURRENCY,
    conversionActionId: conversionActionIdForType(row.conversion_type),
    adjustmentDateTime,
    invoiceId: row.invoice_id || null,
    leadId: row.lead_id || null,
    reason,
    payloadSummary,
    sentAt: row.sent_at || null,
    eventTimestamp: row.event_timestamp || null,
  };
}

function completedJobRetractionReason(invoice, refundSignal) {
  if (!invoice) return 'invoice_missing';
  if (invoice.archived_at != null) return 'invoice_archived';
  const invoiceStatus = String(invoice.status || '').trim().toLowerCase();
  if (RETRACTED_INVOICE_STATUSES.has(invoiceStatus)) return `invoice_${invoiceStatus}`;
  if (refundSignal?.fullyRefunded) return 'payment_refunded';
  return null;
}

function completedJobNetValue(invoice, refundSignal) {
  const rawTotal = parseFiniteNumber(invoice.total);
  const partialRefund = refundSignal?.partialRefundAmount || 0;
  const netValue = Number.isFinite(rawTotal) ? Math.max(0, rawTotal - partialRefund) : 0;
  return Math.round(netValue * 100) / 100;
}

function restatementBaseline(row, lastAdjustment) {
  const isPriorRestatement = (
    lastAdjustment?.adjustmentType === adjustments.ADJUSTMENT_TYPES.RESTATEMENT
    && lastAdjustment?.status === 'sent'
  );
  return parseFiniteNumber(isPriorRestatement ? lastAdjustment.adjustedValue : row.conversion_value);
}

function isSurchargeOnlyDelta(currentValue, baselineValue, refundSignal) {
  const surchargeAmount = refundSignal?.surchargeAmount || 0;
  const partialRefund = refundSignal?.partialRefundAmount || 0;
  if (partialRefund !== 0 || !(surchargeAmount > 0)) return false;
  const baseWithoutSurcharge = Math.round((currentValue - surchargeAmount) * 100) / 100;
  return Math.abs(baseWithoutSurcharge - baselineValue) < RESTATEMENT_MIN_DELTA;
}

function evaluateCompletedJobRow(row, payloadSummary, lastAdjustment, { invoicesById, refundSignalsByInvoiceId, nowDate }) {
  if (!row.invoice_id) return null;
  const invId = String(row.invoice_id);
  const invoice = invoicesById.get(invId);
  const refundSignal = refundSignalsByInvoiceId.get(invId);
  const adjustmentDateTime = formatAdjustmentTimestamp(
    refundSignal?.refundedAt || invoice?.updated_at || row.updated_at,
    nowDate,
  );

  const retractReason = completedJobRetractionReason(invoice, refundSignal);
  if (retractReason) {
    return buildRetractionCandidate(row, { payloadSummary, adjustmentDateTime, reason: retractReason });
  }

  const currentValue = completedJobNetValue(invoice, refundSignal);
  if (!(currentValue > 0)) {
    return buildRetractionCandidate(row, { payloadSummary, adjustmentDateTime, reason: 'invoice_zero_or_negative' });
  }

  // Year-1 ACV uploads reflect recurring contract value rather than the single
  // invoice total; never restate them down to an invoice-level amount.
  if (payloadSummary?.valueSource === 'recurring_year1_acv') {
    return null;
  }

  const baselineValue = restatementBaseline(row, lastAdjustment);
  if (!Number.isFinite(baselineValue) || Math.abs(currentValue - baselineValue) < RESTATEMENT_MIN_DELTA) {
    return null;
  }

  // Stripe card surcharge pass-through writes the 2.9% fee into invoices.total
  // after payment; when the initial upload ran before payment, skip restatement
  // if removing the surcharge matches the uploaded baseline.
  if (isSurchargeOnlyDelta(currentValue, baselineValue, refundSignal)) {
    return null;
  }

  return {
    uploadId: row.id,
    transactionId: row.transaction_id,
    orderId: row.transaction_id,
    conversionType: row.conversion_type,
    adjustmentType: adjustments.ADJUSTMENT_TYPES.RESTATEMENT,
    adjustedValue: Number(currentValue.toFixed(2)),
    previousValue: baselineValue,
    currencyCode: row.currency || DEFAULT_CURRENCY,
    conversionActionId: conversionActionIdForType(row.conversion_type),
    adjustmentDateTime,
    invoiceId: row.invoice_id,
    leadId: row.lead_id || null,
    reason: 'invoice_value_changed',
    payloadSummary,
    sentAt: row.sent_at || null,
    eventTimestamp: row.event_timestamp || null,
  };
}

function evaluateQualifiedLeadRow(row, payloadSummary, { leadsById, nowDate }) {
  if (!row.lead_id) return null;
  const lead = leadsById.get(String(row.lead_id));
  if (!lead) return null;

  const leadStatus = String(lead.status || '').trim().toLowerCase();
  const isDeleted = lead.deleted_at != null;
  if (!isDeleted && !JUNK_LEAD_STATUSES.has(leadStatus)) {
    return null;
  }

  return buildRetractionCandidate(row, {
    payloadSummary,
    adjustmentDateTime: formatAdjustmentTimestamp(lead.updated_at || row.updated_at, nowDate),
    reason: isDeleted ? 'lead_deleted' : `lead_${leadStatus}`,
  });
}

function evaluateSentUploadRow(row, context) {
  if (!row || !row.transaction_id) return null;
  const payloadSummary = parseJsonObject(row.payload_summary);
  const lastAdjustment = payloadSummary.lastAdjustment || null;

  if (TERMINAL_ADJUSTMENT_STATUSES.has(lastAdjustment?.status)) {
    return null;
  }

  if (
    lastAdjustment?.adjustmentType === adjustments.ADJUSTMENT_TYPES.RETRACTION
    && lastAdjustment?.status === 'sent'
  ) {
    return null;
  }

  if (row.conversion_type === 'completed_job_revenue') {
    return evaluateCompletedJobRow(row, payloadSummary, lastAdjustment, context);
  }
  if (row.conversion_type === 'qualified_lead') {
    return evaluateQualifiedLeadRow(row, payloadSummary, context);
  }
  return null;
}

const SCAN_PAGE_SIZE = 500;
const MAX_SCAN_PAGES = 100;
const SENT_UPLOAD_SELECT_COLUMNS = [
  'id',
  'conversion_type',
  'transaction_id',
  'event_timestamp',
  'conversion_value',
  'currency',
  'lead_id',
  'invoice_id',
  'service_record_id',
  'payload_summary',
  'sent_at',
  'updated_at',
  'created_at',
];

async function loadSentUploadsPage(knex, { cutoffIso, cursor, scanPageSize }) {
  let query = knex('google_ads_conversion_uploads')
    .where('status', 'sent')
    .where('event_timestamp', '>=', cutoffIso)
    .select(...SENT_UPLOAD_SELECT_COLUMNS)
    .orderBy('event_timestamp', 'desc')
    .orderBy('id', 'desc')
    .limit(scanPageSize);

  if (cursor) {
    query = query.where((q) => {
      q.where('event_timestamp', '<', cursor.eventTimestamp)
        .orWhere((q2) => {
          q2.where('event_timestamp', '=', cursor.eventTimestamp)
            .where('id', '<', cursor.id);
        });
    });
  }

  const rows = await query;
  return Array.isArray(rows) ? rows : [];
}

async function evaluateSentUploadsPage(knex, sentRows, nowDate) {
  const invoiceIds = sentRows
    .filter((r) => r.conversion_type === 'completed_job_revenue' && r.invoice_id)
    .map((r) => r.invoice_id);
  const leadIds = sentRows
    .filter((r) => r.conversion_type === 'qualified_lead' && r.lead_id)
    .map((r) => r.lead_id);

  const [invoicesById, leadsById] = await Promise.all([
    loadLinkedInvoices(knex, invoiceIds),
    loadLinkedLeads(knex, leadIds),
  ]);
  const refundSignalsByInvoiceId = await loadRefundSignalsForInvoices(knex, invoicesById);

  const context = { invoicesById, refundSignalsByInvoiceId, leadsById, nowDate };
  return sentRows.map((row) => evaluateSentUploadRow(row, context)).filter(Boolean);
}

/**
 * Find sent conversion uploads within the 55-day lookback window that need
 * a RETRACTION or RESTATEMENT adjustment. Paginates through all eligible
 * sent uploads in pages so unchanged rows never crowd out older adjustments,
 * applying `limit` to the resulting adjustment candidates.
 */
async function findConversionAdjustmentCandidates({ limit, now, pageSize, knex = db } = {}) {
  const nowDate = resolveNow(now);
  const cutoffIso = new Date(nowDate.getTime() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const cappedLimit = normalizeLimit(limit);
  const scanPageSize = Math.max(1, Math.min(parseInt(pageSize, 10) || SCAN_PAGE_SIZE, SCAN_PAGE_SIZE));

  const candidates = [];
  const seenIds = new Set();
  let cursor = null;

  for (let page = 0; page < MAX_SCAN_PAGES && candidates.length < cappedLimit; page += 1) {
    const sentRows = await loadSentUploadsPage(knex, { cutoffIso, cursor, scanPageSize });
    if (!sentRows.length) break;

    const freshRows = sentRows.filter((r) => !seenIds.has(String(r.id)));
    for (const r of freshRows) seenIds.add(String(r.id));
    if (!freshRows.length) break;

    const pageCandidates = await evaluateSentUploadsPage(knex, freshRows, nowDate);
    for (const c of pageCandidates) {
      candidates.push(c);
      if (candidates.length >= cappedLimit) break;
    }

    if (sentRows.length < scanPageSize) break;
    const lastRow = sentRows[sentRows.length - 1];
    if (!lastRow?.event_timestamp || lastRow?.id == null) break;
    cursor = {
      eventTimestamp: lastRow.event_timestamp instanceof Date
        ? lastRow.event_timestamp.toISOString()
        : String(lastRow.event_timestamp),
      id: lastRow.id,
    };
  }

  return candidates;
}

function summarizeCounts(candidates) {
  return {
    total: candidates.length,
    retractions: candidates.filter((c) => c.adjustmentType === adjustments.ADJUSTMENT_TYPES.RETRACTION).length,
    restatements: candidates.filter((c) => c.adjustmentType === adjustments.ADJUSTMENT_TYPES.RESTATEMENT).length,
    completedJobRevenue: candidates.filter((c) => c.conversionType === 'completed_job_revenue').length,
    qualifiedLead: candidates.filter((c) => c.conversionType === 'qualified_lead').length,
  };
}

function toPublicCandidate(candidate) {
  const { payloadSummary: _ignored, sentAt: _sentAt, eventTimestamp: _eventTimestamp, ...publicFields } = candidate;
  return publicFields;
}

/**
 * Read-only preview of pending conversion adjustments without touching Google Ads.
 */
async function previewConversionAdjustments({ limit, now, knex = db } = {}) {
  const candidates = await findConversionAdjustmentCandidates({ limit, now, knex });
  return {
    gateLive: adjustments.isLive(),
    configured: adjustments.isConfigured(),
    counts: summarizeCounts(candidates),
    candidates: candidates.map(toPublicCandidate),
  };
}

function decodeDetailErrors(detail) {
  if (Array.isArray(detail?.errors)) return detail.errors;
  const rawBytes = detail?.value;
  if (!rawBytes || !(Buffer.isBuffer(rawBytes) || rawBytes instanceof Uint8Array)) return [];
  try {
    const { errors: googleAdsErrors } = require('google-ads-api');
    const decoded = googleAdsErrors?.GoogleAdsFailure?.decode(rawBytes);
    return Array.isArray(decoded?.errors) ? decoded.errors : [];
  } catch {
    return [];
  }
}

function extractPartialErrors(partialFailureError) {
  if (!partialFailureError) return [];
  if (Array.isArray(partialFailureError.errors)) return partialFailureError.errors;
  if (Array.isArray(partialFailureError.details)) {
    return partialFailureError.details.flatMap(decodeDetailErrors);
  }
  return [];
}

function extractAdjustmentIndexes(err) {
  const indexes = [];
  const elements = err?.location?.field_path_elements || err?.location?.fieldPathElements || [];
  for (const el of elements) {
    if ((el?.field_name === 'conversion_adjustments' || el?.fieldName === 'conversion_adjustments') && el?.index != null) {
      indexes.push(Number(el.index));
    }
  }
  return indexes;
}

function extractFailedIndexes(partialFailureError) {
  const failedIndexes = new Set();
  for (const err of extractPartialErrors(partialFailureError)) {
    for (const idx of extractAdjustmentIndexes(err)) {
      failedIndexes.add(idx);
    }
  }
  return failedIndexes;
}

function resolveAdjustmentErrorCode(err) {
  const raw = err?.error_code?.conversion_adjustment_upload_error
    ?? err?.errorCode?.conversionAdjustmentUploadError;
  if (raw == null) return null;
  if (typeof raw === 'string') return raw.trim().toUpperCase() || null;
  if (typeof raw === 'number') {
    try {
      const { errors: googleAdsErrors } = require('google-ads-api');
      const enumMap = googleAdsErrors?.ConversionAdjustmentUploadErrorEnum?.ConversionAdjustmentUploadError;
      if (enumMap && enumMap[raw]) return String(enumMap[raw]);
    } catch {
      // Fall back to static map if google-ads-api fails to load.
    }
    return TERMINAL_ADJUSTMENT_ERROR_CODES.get(raw) || null;
  }
  return null;
}

function extractPerIndexErrorCodes(partialFailureError) {
  const byIndex = new Map();
  for (const err of extractPartialErrors(partialFailureError)) {
    const code = resolveAdjustmentErrorCode(err);
    if (!code) continue;
    for (const idx of extractAdjustmentIndexes(err)) {
      if (!byIndex.has(idx)) byIndex.set(idx, new Set());
      byIndex.get(idx).add(code);
    }
  }
  return byIndex;
}

function terminalOutcomeForErrorCodes(errorCodes, candidate, nowDate) {
  if (!errorCodes || !errorCodes.size) return null;
  if (errorCodes.has('CONVERSION_ALREADY_RETRACTED')) {
    return { status: 'already_retracted', errorCode: 'CONVERSION_ALREADY_RETRACTED' };
  }
  if (errorCodes.has('CONVERSION_EXPIRED')) {
    return { status: 'expired', errorCode: 'CONVERSION_EXPIRED' };
  }
  if (errorCodes.has('CONVERSION_NOT_FOUND')) {
    const refTs = candidate.sentAt || candidate.eventTimestamp;
    const refMs = refTs ? new Date(refTs).getTime() : NaN;
    if (Number.isFinite(refMs) && (nowDate.getTime() - refMs) >= CONVERSION_NOT_FOUND_SETTLE_MS) {
      return { status: 'conversion_not_found', errorCode: 'CONVERSION_NOT_FOUND' };
    }
  }
  return null;
}

function selectTerminalErrorCandidates(uploadableCandidates, uploadResult, nowDate) {
  if (!uploadResult || uploadResult.dryRun || uploadResult.skipped || uploadResult.reason === 'not_configured') {
    return [];
  }
  if (!uploadResult.partialFailureError) return [];
  const perIndex = extractPerIndexErrorCodes(uploadResult.partialFailureError);
  if (!perIndex.size) return [];

  const terminal = [];
  uploadableCandidates.forEach((candidate, idx) => {
    const outcome = terminalOutcomeForErrorCodes(perIndex.get(idx), candidate, nowDate);
    if (outcome) terminal.push({ candidate, ...outcome });
  });
  return terminal;
}

function isConfirmedResultRow(resRow, candidate) {
  if (!resRow || typeof resRow !== 'object') return false;
  if (resRow.order_id && String(resRow.order_id) === String(candidate.orderId)) return true;
  if (resRow.conversion_action && !resRow.order_id) return true;
  return false;
}

function selectConfirmedCandidates(uploadableCandidates, uploadResult) {
  if (!uploadResult || uploadResult.dryRun || uploadResult.skipped || uploadResult.reason === 'not_configured') {
    return [];
  }
  if (!uploadResult.uploaded) return [];

  if (!uploadResult.partialFailureError && (uploadResult.failedCount || 0) === 0) {
    return uploadableCandidates;
  }

  // Fail closed when partialFailureError lacks per-index failure locations:
  // never stamp rows whose outcome in the batch is ambiguous.
  const failedIndexes = extractFailedIndexes(uploadResult.partialFailureError);
  if (failedIndexes.size === 0) return [];

  const results = Array.isArray(uploadResult.results) ? uploadResult.results : [];
  return uploadableCandidates.filter((candidate, idx) => (
    !failedIndexes.has(idx) && isConfirmedResultRow(results[idx], candidate)
  ));
}

async function stampLastAdjustments(knex, confirmedCandidates, sentAtIso) {
  let stamped = 0;
  for (const candidate of confirmedCandidates) {
    const lastAdjustment = {
      adjustmentType: candidate.adjustmentType,
      ...(candidate.adjustmentType === adjustments.ADJUSTMENT_TYPES.RESTATEMENT
        ? { adjustedValue: candidate.adjustedValue }
        : {}),
      adjustmentDateTime: candidate.adjustmentDateTime,
      status: 'sent',
      sentAt: sentAtIso,
    };
    const nextSummary = {
      ...candidate.payloadSummary,
      lastAdjustment,
    };
    await knex('google_ads_conversion_uploads')
      .where({ id: candidate.uploadId, status: 'sent' })
      .update({
        payload_summary: JSON.stringify(nextSummary),
        updated_at: knex.fn.now(),
      });
    stamped += 1;
  }
  return stamped;
}

async function stampTerminalAdjustments(knex, terminalEntries, recordedAtIso) {
  let stamped = 0;
  for (const { candidate, status, errorCode } of terminalEntries) {
    const lastAdjustment = {
      adjustmentType: candidate.adjustmentType,
      ...(candidate.adjustmentType === adjustments.ADJUSTMENT_TYPES.RESTATEMENT
        ? { adjustedValue: candidate.adjustedValue }
        : {}),
      adjustmentDateTime: candidate.adjustmentDateTime,
      status,
      errorCode,
      recordedAt: recordedAtIso,
    };
    const nextSummary = {
      ...candidate.payloadSummary,
      lastAdjustment,
    };
    await knex('google_ads_conversion_uploads')
      .where({ id: candidate.uploadId, status: 'sent' })
      .update({
        payload_summary: JSON.stringify(nextSummary),
        updated_at: knex.fn.now(),
      });
    stamped += 1;
  }
  return stamped;
}

function toUploadItem(candidate) {
  const item = {
    adjustmentType: candidate.adjustmentType,
    orderId: candidate.orderId,
    adjustmentDateTime: candidate.adjustmentDateTime,
    conversionActionId: candidate.conversionActionId,
  };
  if (candidate.adjustmentType === adjustments.ADJUSTMENT_TYPES.RESTATEMENT) {
    item.adjustedValue = candidate.adjustedValue;
    item.currencyCode = candidate.currencyCode;
  }
  return item;
}

function partitionUploadableCandidates(candidates) {
  const uploadableCandidates = [];
  const skippedItems = [];
  for (const c of candidates) {
    if (c.conversionActionId) uploadableCandidates.push(c);
    else skippedItems.push({ transactionId: c.transactionId, reason: 'missing_conversion_action_id' });
  }
  if (skippedItems.length) {
    logger.warn(`[conversion-adjustments-sync] Skipped ${skippedItems.length} candidate(s) missing conversionActionId`);
  }
  return { uploadableCandidates, skippedItems };
}

function resolveSyncSkipReason({ gateLive, uploadableCandidates, hasCustomerId }) {
  if (!gateLive) return 'gate_off';
  if (!uploadableCandidates.length) return 'missing_conversion_action_id';
  if (!hasCustomerId) return 'not_configured';
  return null;
}

function emptySyncResponse({ gateLive, configured, dryRun, skipped, reason, counts, candidates, skippedItems }) {
  return {
    gateLive,
    configured,
    dryRun,
    skipped,
    reason,
    uploaded: false,
    count: candidates.length,
    appliedCount: 0,
    failedCount: 0,
    stampedCount: 0,
    terminalStampedCount: 0,
    counts,
    candidates,
    skippedItems,
    uploadResult: null,
  };
}

/**
 * Find pending conversion adjustments and upload them (or preview when dryRun
 * is requested or GATE_GOOGLE_ADS_CONVERSION_ADJUSTMENTS is off).
 */
async function runDailyConversionAdjustmentsSync({
  dryRun,
  limit,
  now,
  knex = db,
  customerId,
  customer,
} = {}) {
  const nowDate = resolveNow(now);
  const gateLive = adjustments.isLive();
  const configured = Boolean(customer) || adjustments.isConfigured();
  const effectiveDryRun = dryRun !== undefined ? Boolean(dryRun) : !gateLive;

  const candidates = await findConversionAdjustmentCandidates({ limit, now: nowDate, knex });
  const counts = summarizeCounts(candidates);
  const publicCandidates = candidates.map(toPublicCandidate);

  if (!candidates.length) {
    return emptySyncResponse({
      gateLive,
      configured,
      dryRun: effectiveDryRun || !gateLive,
      skipped: false,
      reason: 'no_candidates',
      counts,
      candidates: [],
      skippedItems: [],
    });
  }

  const { uploadableCandidates, skippedItems } = partitionUploadableCandidates(candidates);
  const hasCustomerId = Boolean(
    customerId || customer || process.env.GOOGLE_ADS_DATA_MANAGER_CUSTOMER_ID || process.env.GOOGLE_ADS_CUSTOMER_ID,
  );
  if (!uploadableCandidates.length || !hasCustomerId) {
    return emptySyncResponse({
      gateLive,
      configured,
      dryRun: effectiveDryRun || !gateLive,
      skipped: true,
      reason: resolveSyncSkipReason({ gateLive, uploadableCandidates, hasCustomerId }),
      counts,
      candidates: publicCandidates,
      skippedItems,
    });
  }

  const uploadResult = await adjustments.uploadConversionAdjustments(uploadableCandidates.map(toUploadItem), {
    dryRun: effectiveDryRun,
    customerId,
    customer,
  });

  const confirmed = selectConfirmedCandidates(uploadableCandidates, uploadResult);
  const nowIso = nowDate.toISOString();
  const stampedCount = confirmed.length
    ? await stampLastAdjustments(knex, confirmed, nowIso)
    : 0;
  const terminalEntries = selectTerminalErrorCandidates(uploadableCandidates, uploadResult, nowDate);
  const terminalStampedCount = terminalEntries.length
    ? await stampTerminalAdjustments(knex, terminalEntries, nowIso)
    : 0;

  return {
    gateLive,
    configured: uploadResult.configured,
    dryRun: Boolean(uploadResult.dryRun),
    skipped: Boolean(uploadResult.dryRun || uploadResult.reason === 'not_configured'),
    reason: uploadResult.reason || null,
    uploaded: Boolean(uploadResult.uploaded),
    count: uploadResult.count,
    appliedCount: uploadResult.appliedCount || 0,
    failedCount: uploadResult.failedCount || 0,
    stampedCount,
    terminalStampedCount,
    counts,
    candidates: publicCandidates,
    skippedItems,
    uploadResult,
  };
}

module.exports = {
  findConversionAdjustmentCandidates,
  previewConversionAdjustments,
  runDailyConversionAdjustmentsSync,
  _private: {
    LOOKBACK_DAYS,
    RESTATEMENT_MIN_DELTA,
    CONVERSION_NOT_FOUND_SETTLE_MS,
    TERMINAL_ADJUSTMENT_STATUSES,
    RETRACTED_INVOICE_STATUSES,
    JUNK_LEAD_STATUSES,
    conversionActionIdForType,
    evaluateSentUploadRow,
    extractFailedIndexes,
    extractPerIndexErrorCodes,
    resolveAdjustmentErrorCode,
    selectConfirmedCandidates,
    selectTerminalErrorCandidates,
  },
};
