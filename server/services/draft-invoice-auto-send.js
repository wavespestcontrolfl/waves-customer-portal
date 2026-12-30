'use strict';

/**
 * Exact-match completed-visit draft invoice auto-send (owner 2026-11-28
 * "ok go", Wave 2A).
 *
 * Ships 100% DARK behind GATE_DRAFT_INVOICE_AUTO_SEND (strict 'true') and
 * requires a strict ISO-with-zone DRAFT_INVOICE_AUTO_SEND_CREATED_AFTER cutoff.
 *
 * Safety invariants (every miss stays a draft for a person):
 *   - Completed scheduled_service AND completed service_record (reading
 *     service_records.structured_notes; never inspection_only /
 *     customer_declined / oneTimeRecapOnly / backfill / unrecorded chemical
 *     add-on / chemical_addon_review hold / a treatment add-on not done or
 *     not confirmed).
 *   - Standalone residential self-pay invoice only: positive residential
 *     property_type classification (RESIDENTIAL_PROPERTY_TYPES via
 *     normalizePropertyType), live payer.resolveForInvoice({ throwOnError: true })
 *     verified self-pay under InvoiceService's owner-fenced claim, no taxed /
 *     packet / payer-statement / annual-prepay invoice, no monthly_membership
 *     or annual_prepay billing lane (explicit or inferred), not prepaid, no
 *     partial payment or applied credit.
 *   - Exact cent match between invoice.total and scheduled_service.estimated_price.
 *   - Respects min age (default 72h) from BOTH created_at and updated_at.
 *   - Re-checks invoice version (updatedAtMs + approvedInvoiceVersionDigest),
 *     live visit/record/customer/billing-lane/payer/holds, and the serialized
 *     live 2x daily ET dollar cap (trailing 30 ET calendar days starting at
 *     Eastern midnight) INSIDE InvoiceService's transactional claim fence.
 *   - Cursor-pages past permanently ineligible drafts so older mismatches
 *     never starve newer eligible drafts.
 *   - Sends via canonical InvoiceService.sendViaSMSAndEmail in email-only mode
 *     ($0, no billing SMS per Sept 26/28 rulings) with firstDeliveryOnly:true,
 *     default-on collection-hold gating (no exemption), skipAccountCreditAutoApply:true
 *     (Sept 29/30 D9 rule), expectedTotal, expectedVersion, and refusalOnly:true.
 */

const db = require('../models/db');
const logger = require('./logger');
const { parseCreatedAfter } = require('./lead-estimate-auto-send');
const { addETDays, etDateString, parseETDateTime } = require('../utils/datetime-et');
const { resolveBillingLane } = require('./billing-lane');
const { memberHasUnrecordedChemicalAddOn, memberHasTreatmentAddOnBillingHold } = require('./visit-completion-invoice');
const {
  normalizePropertyType,
  RESIDENTIAL_PROPERTY_TYPES,
} = require('./pricing-engine/commercial-helpers');
const {
  approvedInvoiceVersionDigest,
  invoiceDepositCreditCents,
  invoiceWithdrawnFromCustomer,
  invoiceHeldForChemicalReview,
} = require('./invoice-helpers');
const { isAlwaysFreeServiceType, isConsultationServiceType } = require('./no-cost-visit-types');
const { NON_CHARGEABLE_CLOSEOUT_OUTCOMES } = require('./visit-outcomes');
const payerService = require('./payer');
const { assertScheduledInvoiceNotPacketOwned } = require('./scheduled-invoice-mint');
const { annualPrepayCoversVisit } = require('./annual-prepay-renewals');
const { messagingHeldByCollectionHold } = require('./collections/collection-hold');
const { freshInvoiceEmailAddress } = require('./invoice-email');

const DEFAULT_MIN_AGE_HOURS = 72; // 3+ days unsent
const DEFAULT_LIMIT = 20;
const DEFAULT_DAILY_CAP_MULTIPLIER = 2;
const PAGE_SIZE_FLOOR = 50;
const SIMPLE_EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
const DAILY_CAP_LOCK_KEY = 'draft_invoice_auto_send_daily_cap';

function parsePositiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseJsonObject(value) {
  if (!value) return {};
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function toCents(amount) {
  const n = Number(amount);
  return Number.isFinite(n) ? Math.round(n * 100) : NaN;
}

function draftInvoiceAutoSendConfigFromEnv(env = process.env) {
  return {
    ...parseCreatedAfter(env.DRAFT_INVOICE_AUTO_SEND_CREATED_AFTER),
    minAgeHours: parsePositiveNumber(env.DRAFT_INVOICE_AUTO_SEND_MIN_AGE_HOURS, DEFAULT_MIN_AGE_HOURS),
    limit: Math.floor(parsePositiveNumber(env.DRAFT_INVOICE_AUTO_SEND_LIMIT, DEFAULT_LIMIT)),
    // Cap at 2x ceiling: env config may tighten below 2x but never exceed the documented limit.
    dailyCapMultiplier: Math.min(
      parsePositiveNumber(env.DRAFT_INVOICE_AUTO_SEND_CAP_MULTIPLIER, DEFAULT_DAILY_CAP_MULTIPLIER),
      DEFAULT_DAILY_CAP_MULTIPLIER,
    ),
  };
}

function checkInvoiceTiming(row, config, now) {
  const createdMs = row.created_at ? new Date(row.created_at).getTime() : NaN;
  if (!Number.isFinite(createdMs)) return 'missing_created_at';
  if (!(config.createdAfter instanceof Date) || !Number.isFinite(config.createdAfter.getTime())) {
    return 'created_after_cutoff_unset';
  }
  if (createdMs <= config.createdAfter.getTime()) return 'created_before_cutoff';
  const updatedMs = row.updated_at ? new Date(row.updated_at).getTime() : NaN;
  const lastTouchedMs = Number.isFinite(updatedMs) ? Math.max(createdMs, updatedMs) : createdMs;
  const minAgeMs = Number(config.minAgeHours || DEFAULT_MIN_AGE_HOURS) * 3600 * 1000;
  return now.getTime() - lastTouchedMs < minAgeMs ? 'min_age_not_elapsed' : null;
}

function checkInvoiceRowBasics(row, config, now, { allowSendingStatus = false } = {}) {
  const validStatus = row.status === 'draft' || (allowSendingStatus && row.status === 'sending');
  const checks = [
    [!validStatus, 'not_draft'],
    [Boolean(row.sent_at || row.sms_sent_at || row.email_sent_at || row.paid_at || row.archived_at || row.scheduled_send_at), 'already_sent_paid_or_archived'],
    [Boolean(row.payer_id || row.payer_statement_id || invoiceWithdrawnFromCustomer(row)), 'payer_billed_invoice'],
    [Boolean(row.visit_completion_packet_id), 'packet_invoice_requires_review'],
    [Boolean(row.annual_prepay_term_id || row.visit_annual_prepay_term_id), 'annual_prepay_linked_invoice'],
    [invoiceHeldForChemicalReview(row), 'chemical_review_hold'],
    [Number(row.tax_amount || 0) !== 0 || Number(row.tax_rate || 0) !== 0, 'taxed_invoice_requires_review'],
    [Number(row.credit_applied || 0) !== 0 || Number(row.amount_paid || 0) !== 0, 'partial_or_credit_invoice'],
    [invoiceDepositCreditCents(row) > 0, 'deposit_credit_invoice_requires_review'],
  ];
  const hit = checks.find(([failed]) => failed);
  return hit ? hit[1] : checkInvoiceTiming(row, config, now);
}

function isBlockingVisitDisposition(dispositionRow, invoiceId) {
  if (!dispositionRow) return false;
  if (dispositionRow.disposition === 'billed' && invoiceId && String(dispositionRow.invoice_id || '') === String(invoiceId)) {
    return false;
  }
  return true;
}

function checkVisitAndRecordEligibility(row) {
  if (!row.scheduled_service_id || row.visit_status !== 'completed') return 'visit_not_completed';
  if (row.visit_is_callback === true || isAlwaysFreeServiceType(row.visit_service_type) || isConsultationServiceType(row.visit_service_type)) {
    return 'free_or_callback_visit';
  }
  if (!row.service_record_id || row.record_status !== 'completed') return 'service_record_not_completed';
  if (row.prepaid_method || Number(row.prepaid_amount || 0) > 0) return 'prepaid_visit';
  const notes = parseJsonObject(row.record_notes);
  const { readCardChargeSkippedAtCloseout, isPaidAtVisitReason } = require('./closeout-card-skip');
  const cardSkip = readCardChargeSkippedAtCloseout(notes);
  const skipBlocksAutoSend = cardSkip.skipped && (isPaidAtVisitReason(cardSkip.reason) || cardSkip.reason === 'invoice_already_sent');
  if ([notes.backfill, notes.invoiceAlreadySent, notes.oneTimeRecapOnly, notes.payLinkOmitted, skipBlocksAutoSend].some(Boolean)) {
    return 'special_completion_billing';
  }
  if (NON_CHARGEABLE_CLOSEOUT_OUTCOMES.includes(notes.visitOutcome)) return 'non_billable_visit_outcome';
  if (memberHasUnrecordedChemicalAddOn({ record_notes: notes })) return 'unrecorded_chemical_addon';
  return null;
}

function isConfirmedResidentialPropertyType(propertyType) {
  if (!propertyType) return false;
  return RESIDENTIAL_PROPERTY_TYPES.has(normalizePropertyType(propertyType));
}

function checkResidentialClassification(row) {
  // Commercial customer classification still drives tax calculation even when
  // a linked property is marked residential; hold any non-residential customer
  // account as well as any non-residential or unverified visited property.
  const hasCustomerType = Boolean(String(row.property_type || '').trim());
  if (hasCustomerType && !isConfirmedResidentialPropertyType(row.property_type)) {
    return 'residential_property_type_unverified';
  }
  if (row.visit_property_id) {
    return isConfirmedResidentialPropertyType(row.visit_property_type)
      ? null
      : 'residential_property_type_unverified';
  }
  return hasCustomerType ? null : 'residential_property_type_unverified';
}

function checkCustomerAndPriceMatch(row, { requireEmail = true } = {}) {
  if (!row.customer_id || row.customer_deleted_at) return 'customer_missing_or_deleted';
  const propErr = checkResidentialClassification(row);
  if (propErr) return propErr;
  const billingLane = resolveBillingLane({
    billing_mode: row.billing_mode,
    waveguard_tier: row.waveguard_tier,
    monthly_rate: row.monthly_rate,
  });
  if (['monthly_membership', 'annual_prepay'].includes(billingLane.mode)) return 'covered_billing_lane';
  if (requireEmail) {
    const email = String(row.resolved_billing_email || row.customer_email || '').trim();
    if (!SIMPLE_EMAIL_RE.test(email)) return 'missing_customer_email';
  }
  const invoiceCents = toCents(row.total);
  const expectedCents = row.estimated_price == null ? NaN : toCents(row.estimated_price);
  if (!Number.isSafeInteger(invoiceCents) || invoiceCents <= 0) return 'non_positive_invoice_total';
  if (!Number.isSafeInteger(expectedCents) || expectedCents <= 0) return 'missing_expected_visit_price';
  if (invoiceCents !== expectedCents) return 'price_mismatch_requires_person';
  return null;
}

function draftInvoiceAutoSendEligibility(row = {}, options = {}) {
  const config = {
    minAgeHours: DEFAULT_MIN_AGE_HOURS,
    ...options,
  };
  const now = options.now instanceof Date ? options.now : new Date();
  const reason = checkInvoiceRowBasics(row, config, now, { allowSendingStatus: Boolean(options.allowSendingStatus) })
    || checkVisitAndRecordEligibility(row)
    || (row.treatment_addon_hold ? 'treatment_addon_billing_review' : null)
    || checkCustomerAndPriceMatch(row, { requireEmail: options.requireEmail !== false });
  return reason ? { eligible: false, reason } : { eligible: true, reason: null, invoiceCents: toCents(row.total) };
}

async function computeDailyInvoiceCapState(database, now, multiplier = DEFAULT_DAILY_CAP_MULTIPLIER, { excludeInvoiceId = null } = {}) {
  const todayDay = etDateString(now);
  const todayStart = parseETDateTime(`${todayDay}T00:00:00`);
  const baselineStart = parseETDateTime(`${etDateString(addETDays(now, -30))}T00:00:00`);
  // Count every invoice delivered today regardless of current status (voiding
  // after delivery never resets the daily send ceiling), plus first-delivery
  // channel stamps (e.g. SMS accepted while email retries) and in-flight claims.
  const todayQuery = database('invoices')
    .where((qb) => {
      qb.where((sent) => sent.whereNotNull('sent_at').where('sent_at', '>=', todayStart))
        .orWhere((smsSent) => smsSent.whereNotNull('sms_sent_at').where('sms_sent_at', '>=', todayStart))
        .orWhere((emailSent) => emailSent.whereNotNull('email_sent_at').where('email_sent_at', '>=', todayStart))
        .orWhere((inFlight) => inFlight.where('status', 'sending').whereNull('sent_at').where('updated_at', '>=', todayStart));
    });
  if (excludeInvoiceId != null) todayQuery.whereNot('id', excludeInvoiceId);
  const [avgRow, todayRow] = await Promise.all([
    database('invoices')
      .whereNotIn('status', ['draft', 'void'])
      .whereNotNull('sent_at')
      .where('sent_at', '>=', baselineStart)
      .where('sent_at', '<', todayStart)
      .sum('total as sum_total')
      .first(),
    todayQuery.sum('total as sum_total').first(),
  ]);
  const baselineTotalCents = Math.round(Number(avgRow?.sum_total || 0) * 100);
  const trailing30dDailyAvgCents = Math.floor(baselineTotalCents / 30);
  const capCents = baselineTotalCents > 0 ? Math.floor((baselineTotalCents * multiplier) / 30) : 0;
  const todaySentCents = Math.round(Number(todayRow?.sum_total || 0) * 100);
  return { trailing30dDailyAvgCents, capCents, todaySentCents, baselineStart, todayStart };
}

const CANDIDATE_SELECT_COLUMNS = [
  'i.id', 'i.invoice_number', 'i.status', 'i.total', 'i.subtotal', 'i.tax_amount', 'i.tax_rate',
  'i.credit_applied', 'i.amount_paid', 'i.line_items', 'i.email_message', 'i.notes',
  'i.created_at', 'i.updated_at', 'i.sent_at', 'i.paid_at', 'i.archived_at',
  'i.scheduled_send_at', 'i.scheduled_send_error', 'i.payer_id', 'i.payer_statement_id',
  'i.visit_completion_packet_id', 'i.annual_prepay_term_id', 'i.customer_id',
  'i.scheduled_service_id', 'i.service_record_id',
  'ss.status as visit_status', 'ss.estimated_price', 'ss.prepaid_method', 'ss.prepaid_amount',
  'ss.annual_prepay_term_id as visit_annual_prepay_term_id', 'ss.service_type as visit_service_type',
  'ss.is_callback as visit_is_callback', 'ss.property_id as visit_property_id',
  'cp.property_type as visit_property_type',
  'sr.status as record_status', 'sr.structured_notes as record_notes',
  'cu.email as customer_email', 'cu.property_type', 'cu.billing_mode', 'cu.waveguard_tier',
  'cu.monthly_rate', 'cu.deleted_at as customer_deleted_at',
];

async function candidateDraftInvoices({
  database = db,
  now = new Date(),
  minAgeHours = DEFAULT_MIN_AGE_HOURS,
  limit = PAGE_SIZE_FLOOR,
  createdAfter = null,
  after = null,
} = {}) {
  if (!(createdAfter instanceof Date) || !Number.isFinite(createdAfter.getTime())) return [];
  const ageCutoff = new Date(now.getTime() - minAgeHours * 3600 * 1000);
  let query = database('invoices as i')
    .join('scheduled_services as ss', function joinVisit() {
      this.on('ss.id', '=', 'i.scheduled_service_id').andOn('ss.customer_id', '=', 'i.customer_id');
    })
    .leftJoin('customer_properties as cp', function joinVisitProp() {
      this.on('cp.id', '=', 'ss.property_id').andOn('cp.customer_id', '=', 'i.customer_id');
    })
    .leftJoin('service_records as sr', function joinRecord() {
      this.on('sr.id', '=', 'i.service_record_id')
        .andOn('sr.customer_id', '=', 'i.customer_id')
        .andOn('sr.scheduled_service_id', '=', 'ss.id');
    })
    .join('customers as cu', 'cu.id', 'i.customer_id')
    .where('i.status', 'draft')
    .whereNull('i.sent_at')
    .whereNull('i.sms_sent_at')
    .whereNull('i.email_sent_at')
    .whereNull('i.paid_at')
    .whereNull('i.archived_at')
    .whereNull('i.scheduled_send_at')
    .whereNull('i.payer_id')
    .whereNull('i.payer_statement_id')
    .whereNull('i.visit_completion_packet_id')
    .whereNull('i.annual_prepay_term_id')
    .whereNull('ss.annual_prepay_term_id')
    .whereNull('cu.deleted_at')
    .where('ss.status', 'completed')
    .where('i.created_at', '>', createdAfter)
    .where('i.created_at', '<=', ageCutoff)
    .where((qb) => qb.whereNull('i.updated_at').orWhere('i.updated_at', '<=', ageCutoff))
    .whereNotExists(function excludeDispositionedVisit() {
      this.select(database.raw('1'))
        .from('visit_billing_dispositions as vbd')
        .whereRaw('vbd.scheduled_service_id = ss.id')
        .where((disp) => disp.whereNot('vbd.disposition', 'billed').orWhereRaw('vbd.invoice_id IS DISTINCT FROM i.id'));
    });
  if (after && (after.createdAtExact || after.createdAt) && after.id != null) {
    if (after.createdAtExact) {
      query = query.whereRaw('(i.created_at, i.id) > (?::timestamptz, ?)', [after.createdAtExact, after.id]);
    } else {
      query = query.where((qb) => {
        qb.where('i.created_at', '>', after.createdAt)
          .orWhere((tie) => tie.where('i.created_at', '=', after.createdAt).where('i.id', '>', after.id));
      });
    }
  }
  return query
    .orderBy('i.created_at', 'asc')
    .orderBy('i.id', 'asc')
    .limit(limit)
    .select([...CANDIDATE_SELECT_COLUMNS, database.raw('i.created_at::text AS created_at_exact')]);
}

const CLAIM_FIELD_MAPS = [
  ['visit', [
    ['visit_status', 'status'], ['estimated_price', 'estimated_price'], ['prepaid_method', 'prepaid_method'],
    ['prepaid_amount', 'prepaid_amount'], ['visit_annual_prepay_term_id', 'annual_prepay_term_id'],
    ['visit_service_type', 'service_type'], ['visit_property_id', 'property_id'],
  ]],
  ['visitProperty', [['visit_property_type', 'property_type']]],
  ['record', [['record_status', 'status'], ['record_notes', 'structured_notes']]],
  ['customer', [
    ['customer_email', 'email'], ['property_type', 'property_type'], ['billing_mode', 'billing_mode'],
    ['waveguard_tier', 'waveguard_tier'], ['monthly_rate', 'monthly_rate'], ['customer_deleted_at', 'deleted_at'],
  ]],
];

function mergeLiveClaimFields(claimedInvoice, visit, record, customer, visitProperty = null) {
  const sources = { visit, record, customer, visitProperty };
  const merged = { ...claimedInvoice, visit_is_callback: visit?.is_callback === true };
  for (const [sourceKey, pairs] of CLAIM_FIELD_MAPS) {
    const src = sources[sourceKey];
    for (const [destKey, srcKey] of pairs) {
      merged[destKey] = src?.[srcKey] ?? null;
    }
  }
  return merged;
}

// The hold closeout puts on automatic invoicing: an extra treatment on the visit
// that was not done, or not confirmed. A failed read holds.
function heldForTreatmentAddOn(row, database) {
  return memberHasTreatmentAddOnBillingHold({ id: row.scheduled_service_id, record_notes: row.record_notes }, database);
}

async function loadLiveRowForClaim(claimedInvoice, trx, preClaimUpdatedAt = null) {
  const [visit, record, latestRecord, customer, prepayTerm, visitDisposition, resolvedBillingEmail] = await Promise.all([
    claimedInvoice.scheduled_service_id && claimedInvoice.customer_id
      ? trx('scheduled_services')
        .where({ id: claimedInvoice.scheduled_service_id, customer_id: claimedInvoice.customer_id })
        .first()
      : null,
    claimedInvoice.service_record_id && claimedInvoice.customer_id && claimedInvoice.scheduled_service_id
      ? trx('service_records')
        .where({
          id: claimedInvoice.service_record_id,
          customer_id: claimedInvoice.customer_id,
          scheduled_service_id: claimedInvoice.scheduled_service_id,
        })
        .first('id', 'status', 'structured_notes')
      : null,
    claimedInvoice.scheduled_service_id
      ? trx('service_records')
        .where({ scheduled_service_id: claimedInvoice.scheduled_service_id })
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .first('id', 'status', 'structured_notes')
      : null,
    claimedInvoice.customer_id
      ? trx('customers').where({ id: claimedInvoice.customer_id })
        .first('email', 'property_type', 'billing_mode', 'waveguard_tier', 'monthly_rate', 'deleted_at')
      : null,
    trx('annual_prepay_terms').where({ prepay_invoice_id: claimedInvoice.id }).first('id'),
    claimedInvoice.scheduled_service_id
      ? trx('visit_billing_dispositions')
        .where({ scheduled_service_id: claimedInvoice.scheduled_service_id })
        .first('disposition', 'invoice_id')
      : null,
    claimedInvoice.customer_id ? freshInvoiceEmailAddress(trx, claimedInvoice.customer_id) : null,
  ]);
  const visitProperty = visit?.property_id && claimedInvoice.customer_id
    ? await trx('customer_properties')
      .where({ id: visit.property_id, customer_id: claimedInvoice.customer_id })
      .first('property_type')
    : null;
  // claimInvoiceForSend bumps updated_at to the claim instant before calling
  // verifyOwner; use the expectedVersion-verified pre-claim timestamp for the
  // 72h wait check so valid aged drafts are not rejected by the claim itself.
  const invoiceForCheck = preClaimUpdatedAt !== undefined
    ? { ...claimedInvoice, updated_at: preClaimUpdatedAt }
    : claimedInvoice;
  const liveRow = mergeLiveClaimFields(invoiceForCheck, visit, record, customer, visitProperty);
  liveRow.resolved_billing_email = resolvedBillingEmail || null;
  liveRow.treatment_addon_hold = await heldForTreatmentAddOn(liveRow, trx);
  const supersededByNewerCloseout = Boolean(
    latestRecord && claimedInvoice.service_record_id
    && String(latestRecord.id) !== String(claimedInvoice.service_record_id),
  );
  return {
    visit,
    prepayTerm,
    visitDisposition,
    supersededByNewerCloseout,
    liveRow,
  };
}

function buildClaimOwnerVerifier({ config, now, preClaimUpdatedAt, onCapExceeded }) {
  return async (claimedInvoice, trx) => {
    if (typeof trx.raw === 'function') {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [DAILY_CAP_LOCK_KEY]);
    }
    const resolvedPayer = await payerService.resolveForInvoice({
      database: trx,
      customerId: claimedInvoice.customer_id,
      scheduledServiceId: claimedInvoice.scheduled_service_id,
      throwOnError: true,
    });
    if (resolvedPayer?.payerId) return 'Invoice resolves to a third-party payer — held for office review.';
    const { visit, prepayTerm, visitDisposition, supersededByNewerCloseout, liveRow } = await loadLiveRowForClaim(claimedInvoice, trx, preClaimUpdatedAt);
    if (prepayTerm) return 'Invoice owns an annual prepay term — held for office review.';
    if (supersededByNewerCloseout) {
      return 'Visit has a newer closeout record superseding this draft — held for office review.';
    }
    if (isBlockingVisitDisposition(visitDisposition, claimedInvoice.id)) {
      return `Visit has blocking billing disposition (${visitDisposition.disposition || 'unknown'}) — held for office review.`;
    }
    // Runs both at claim time (status 'draft') and immediately before email
    // provider dispatch in invoice-email.js (status 'sending').
    const elig = draftInvoiceAutoSendEligibility(liveRow, { ...config, now, allowSendingStatus: true });
    if (!elig.eligible) return `Invoice failed live claim recheck (${elig.reason}) — held for office review.`;
    await assertScheduledInvoiceNotPacketOwned(trx, claimedInvoice.scheduled_service_id, null);
    if (await annualPrepayCoversVisit(visit, trx, { throwOnError: true })) {
      return 'Visit is covered by an active or pending annual prepay term — held for office review.';
    }
    const msgHold = await messagingHeldByCollectionHold(claimedInvoice.customer_id, trx);
    if (msgHold?.held) return 'Customer has an active billing/messaging hold — held for office review.';
    const liveCap = await computeDailyInvoiceCapState(trx, now, config.dailyCapMultiplier, {
      excludeInvoiceId: claimedInvoice.id,
    });
    if (liveCap.capCents <= 0 || elig.invoiceCents > liveCap.capCents) {
      return 'Invoice exceeds full daily auto-send cap — held for office review.';
    }
    if (liveCap.todaySentCents + elig.invoiceCents > liveCap.capCents) {
      if (typeof onCapExceeded === 'function') onCapExceeded(liveCap);
      return 'Daily 2x invoice auto-send cap reached — paused.';
    }
    return null;
  };
}

async function preflightPayerHoldsAndEmail(row, database) {
  try {
    const [msgHold, prepayTerm, visitDisposition, latestRecord, resolvedPayer, pinnedEmail, addOnHold] = await Promise.all([
      messagingHeldByCollectionHold(row.customer_id, database),
      database('annual_prepay_terms').where({ prepay_invoice_id: row.id }).first('id'),
      row.scheduled_service_id
        ? database('visit_billing_dispositions')
          .where({ scheduled_service_id: row.scheduled_service_id })
          .first('disposition', 'invoice_id')
        : null,
      row.scheduled_service_id
        ? database('service_records')
          .where({ scheduled_service_id: row.scheduled_service_id })
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .first('id')
        : null,
      payerService.resolveForInvoice({
        database,
        customerId: row.customer_id,
        scheduledServiceId: row.scheduled_service_id,
        throwOnError: true,
      }),
      freshInvoiceEmailAddress(database, row.customer_id),
      heldForTreatmentAddOn(row, database),
    ]);
    const superseded = Boolean(latestRecord && row.service_record_id && String(latestRecord.id) !== String(row.service_record_id));
    const blocked = Boolean(
      msgHold?.held
      || addOnHold
      || prepayTerm
      || superseded
      || isBlockingVisitDisposition(visitDisposition, row.id)
      || resolvedPayer?.payerId
      || !pinnedEmail
      || !SIMPLE_EMAIL_RE.test(pinnedEmail),
    );
    return { blocked, pinnedEmail };
  } catch (err) {
    logger.warn(`[draft-invoice-auto-send] preflight hold/payer check failed for invoice ${row.id} — fail closed: ${err.message}`);
    return { blocked: true, pinnedEmail: null };
  }
}

function checkPreSendDailyCap(liveCap, invoiceCents, results) {
  results.capCents = liveCap.capCents;
  results.todaySentCents = liveCap.todaySentCents;
  if (liveCap.capCents > 0 && invoiceCents > liveCap.capCents) {
    results.skipped += 1;
    return 'skip';
  }
  if (liveCap.capCents <= 0 || liveCap.todaySentCents + invoiceCents > liveCap.capCents) {
    results.pausedByDailyCap = true;
    logger.warn(`[draft-invoice-auto-send] paused by 2x daily cap (${liveCap.todaySentCents + invoiceCents}c > ${liveCap.capCents}c)`);
    return 'pause';
  }
  return 'ok';
}

function tallyDraftInvoiceSendOutcome(outcome, { row, elig, capTrippedInClaim, results }) {
  if (capTrippedInClaim) { results.pausedByDailyCap = true; return; }
  if (outcome?.code === 'INVOICE_DELIVERY_RECORD_FAILED' || (outcome?.ok === false && outcome?.email?.ok)) {
    results.failed += 1;
    results.todaySentCents += elig.invoiceCents;
    logger.error(`[draft-invoice-auto-send] invoice ${row.id} delivered but finalization failed (${outcome?.code || 'unknown'}) — reconcile manually`);
    return;
  }
  const deferred = outcome?.code === 'COLLECTION_HOLD_DEFER' || outcome?.email?.code === 'COLLECTION_HOLD_DEFER';
  if (deferred || !outcome?.email?.ok) { results.skipped += 1; return false; }
  results.sent += 1;
  results.todaySentCents += elig.invoiceCents;
  logger.info(`[draft-invoice-auto-send] auto-sent exact-match draft invoice ${row.invoice_number || row.id}`);
  return true;
}

async function processSingleDraftInvoice({ row, database, now, config, sender, results }) {
  // Check non-email eligibility first so customers with a billing_email override
  // (and blank customers.email) are validated via freshInvoiceEmailAddress below.
  const elig = draftInvoiceAutoSendEligibility(row, { ...config, now, requireEmail: false });
  if (!elig.eligible) { results.skipped += 1; return; }
  const preflight = await preflightPayerHoldsAndEmail(row, database);
  if (preflight.blocked) { results.skipped += 1; return; }
  const liveCap = await computeDailyInvoiceCapState(database, now, config.dailyCapMultiplier);
  if (checkPreSendDailyCap(liveCap, elig.invoiceCents, results) !== 'ok') return;

  let capTrippedInClaim = false;
  const updatedAtMs = row.updated_at ? new Date(row.updated_at).getTime() : NaN;
  const expectedVersion = {
    updatedAtMs: Number.isFinite(updatedAtMs) ? updatedAtMs : null,
    digest: approvedInvoiceVersionDigest(row),
    verifyOwner: buildClaimOwnerVerifier({
      config,
      now,
      preClaimUpdatedAt: row.updated_at ?? null,
      onCapExceeded: (cap) => {
        capTrippedInClaim = true;
        results.capCents = cap.capCents;
        results.todaySentCents = cap.todaySentCents;
      },
    }),
  };
  try {
    const outcome = await sender(row.id, {
      firstDeliveryOnly: true,
      operatorInitiated: false,
      skipAccountCreditAutoApply: true,
      adoptsQueuedInvoiceSend: false,
      channels: ['email'],
      expectedRecipients: { email: preflight.pinnedEmail },
      expectedTotal: Number(row.total),
      expectedVersion,
      refusalOnly: true,
    });
    const sent = tallyDraftInvoiceSendOutcome(outcome, { row, elig, capTrippedInClaim, results });
    if (sent) {
      await require('./agent-control/auto-run-recorder').recordAutonomousRun({
        workflowId: 'draft_invoice_auto_send',
        sourceRunId: `draft-inv:${row.id}`,
        idempotencyKey: `draft-inv:${row.id}`,
        summary: `Auto-sent draft invoice ${row.invoice_number || row.id} ($${(elig.invoiceCents / 100).toFixed(2)})`,
        link: `/admin/invoices?invoice=${row.id}`,
        disposition: 'applied',
      });
    }
  } catch (err) {
    results.failed += 1;
    logger.warn(`[draft-invoice-auto-send] invoice ${row.id} send failed (left as draft): ${err.message}`);
  }
}

async function processDraftInvoiceAutoSendBatch({
  database = db,
  now = new Date(),
  config = draftInvoiceAutoSendConfigFromEnv(),
  sendInvoice,
} = {}) {
  const hasCutoff = config.createdAfter instanceof Date && Number.isFinite(config.createdAfter.getTime());
  const results = {
    cutoffProblem: hasCutoff ? null : (config.createdAfterProblem || 'unset'),
    scanned: 0,
    sent: 0,
    skipped: 0,
    failed: 0,
    pausedByDailyCap: false,
    capCents: 0,
    todaySentCents: 0,
  };
  if (!hasCutoff) return results;

  const initialCap = await computeDailyInvoiceCapState(database, now, config.dailyCapMultiplier);
  results.capCents = initialCap.capCents;
  results.todaySentCents = initialCap.todaySentCents;
  if (initialCap.capCents <= 0) {
    results.pausedByDailyCap = true;
    logger.warn('[draft-invoice-auto-send] trailing 30-day daily average is $0 — failing closed (paused)');
    return results;
  }

  const maxSendCount = Math.max(1, Number(config.limit || DEFAULT_LIMIT));
  const pageSize = Math.max(maxSendCount * 3, PAGE_SIZE_FLOOR);
  const sender = sendInvoice || ((id, opts) => require('./invoice').sendViaSMSAndEmail(id, opts));
  let cursor = null;

  while (results.sent < maxSendCount && !results.pausedByDailyCap) {
    const page = await candidateDraftInvoices({
      database, now, minAgeHours: config.minAgeHours, limit: pageSize,
      createdAfter: config.createdAfter, after: cursor,
    });
    if (!page.length) break;
    for (const row of page) {
      if (results.sent >= maxSendCount || results.pausedByDailyCap) break;
      results.scanned += 1;
      cursor = { createdAtExact: row.created_at_exact || null, createdAt: row.created_at, id: row.id };
      await processSingleDraftInvoice({ row, database, now, config, sender, results });
    }
    if (page.length < pageSize) break;
  }
  return results;
}

module.exports = {
  DEFAULT_MIN_AGE_HOURS,
  DEFAULT_LIMIT,
  DEFAULT_DAILY_CAP_MULTIPLIER,
  draftInvoiceAutoSendConfigFromEnv,
  draftInvoiceAutoSendEligibility,
  computeDailyInvoiceCapState,
  candidateDraftInvoices,
  buildClaimOwnerVerifier,
  processDraftInvoiceAutoSendBatch,
};
