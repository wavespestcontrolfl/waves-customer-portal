'use strict';

/**
 * Exact-match completed-visit draft invoice auto-send (owner 2026-11-28
 * "ok go", Wave 2A).
 *
 * Ships 100% DARK behind GATE_DRAFT_INVOICE_AUTO_SEND (strict 'true') and
 * requires a strict ISO-with-zone DRAFT_INVOICE_AUTO_SEND_CREATED_AFTER cutoff.
 *
 * Safety invariants (every miss stays a draft for a person):
 *   - Completed scheduled_service AND completed service_record (not
 *     inspection_only / customer_declined / oneTimeRecapOnly / backfill).
 *   - No unrecorded chemical add-on hold or canonical invoice hold
 *     (invoiceHeldForChemicalReview / invoiceWithdrawnFromCustomer).
 *   - Standalone residential self-pay invoice only (no commercial/taxed
 *     invoice, no third-party payer / payer statement / packet invoice /
 *     annual-prepay term link, no monthly_membership / annual_prepay billing
 *     lane including inferred membership via waveguard_tier + monthly_rate,
 *     not prepaid, no partial payment or applied credit).
 *   - Exact cent match between invoice.total and scheduled_service.estimated_price.
 *   - Respects min age (default 72h) from BOTH created_at and updated_at so a
 *     recent staff edit resets the wait window.
 *   - No active collection or messaging/dispute hold (fail-closed check).
 *   - Daily anomaly circuit breaker: pauses immediately if adding this invoice
 *     would push today's ET sent invoice total past 2x the trailing 30-day
 *     daily average (and fails closed if trailing average is zero).
 *   - Sends via canonical InvoiceService.sendViaSMSAndEmail in email-only mode
 *     ($0, no billing SMS per Sept 26/28 rulings) with firstDeliveryOnly:true,
 *     holdExempt:null, skipAccountCreditAutoApply:true (Sept 29/30 D9 rule),
 *     expectedTotal, and refusalOnly:true.
 */

const db = require('../models/db');
const logger = require('./logger');
const { parseCreatedAfter } = require('./lead-estimate-auto-send');
const { etDateString, parseETDateTime } = require('../utils/datetime-et');
const { resolveBillingLane } = require('./billing-lane');
const { memberHasUnrecordedChemicalAddOn } = require('./visit-completion-invoice');
const {
  invoiceWithdrawnFromCustomer,
  invoiceHeldForChemicalReview,
} = require('./invoice-helpers');
const {
  customerHasActiveCollectionHoldChecked,
  customerHasActiveMessagingHoldChecked,
} = require('./collections/collection-hold');

const DEFAULT_MIN_AGE_HOURS = 72; // 3+ days unsent
const DEFAULT_LIMIT = 20;
const DEFAULT_DAILY_CAP_MULTIPLIER = 2;
const SIMPLE_EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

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
    dailyCapMultiplier: parsePositiveNumber(env.DRAFT_INVOICE_AUTO_SEND_CAP_MULTIPLIER, DEFAULT_DAILY_CAP_MULTIPLIER),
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

function checkInvoiceRowBasics(row, config, now) {
  const checks = [
    [row.status !== 'draft', 'not_draft'],
    [Boolean(row.sent_at || row.paid_at || row.archived_at || row.scheduled_send_at), 'already_sent_paid_or_archived'],
    [Boolean(row.payer_id || row.payer_statement_id || invoiceWithdrawnFromCustomer(row)), 'payer_billed_invoice'],
    [Boolean(row.visit_completion_packet_id), 'packet_invoice_requires_review'],
    [Boolean(row.annual_prepay_term_id || row.visit_annual_prepay_term_id), 'annual_prepay_linked_invoice'],
    [invoiceHeldForChemicalReview(row), 'chemical_review_hold'],
    [Number(row.tax_amount || 0) !== 0 || Number(row.tax_rate || 0) !== 0, 'taxed_invoice_requires_review'],
    [Number(row.credit_applied || 0) !== 0 || Number(row.amount_paid || 0) !== 0, 'partial_or_credit_invoice'],
  ];
  const hit = checks.find(([failed]) => failed);
  return hit ? hit[1] : checkInvoiceTiming(row, config, now);
}

function checkVisitAndRecordEligibility(row) {
  if (!row.scheduled_service_id || row.visit_status !== 'completed') return 'visit_not_completed';
  if (!row.service_record_id || row.record_status !== 'completed') return 'service_record_not_completed';
  if (row.prepaid_method || Number(row.prepaid_amount || 0) > 0) return 'prepaid_visit';
  const notes = parseJsonObject(row.record_notes);
  if (notes.backfill || notes.invoiceAlreadySent || notes.oneTimeRecapOnly) return 'special_completion_billing';
  if (['inspection_only', 'customer_declined'].includes(notes.visitOutcome)) return 'non_billable_visit_outcome';
  if (memberHasUnrecordedChemicalAddOn({ record_notes: notes })) return 'unrecorded_chemical_addon';
  return null;
}

function checkCustomerAndPriceMatch(row) {
  if (!row.customer_id || row.customer_deleted_at) return 'customer_missing_or_deleted';
  if (['commercial', 'business'].includes(String(row.property_type || '').toLowerCase())) return 'commercial_customer_hold';
  const billingLane = resolveBillingLane({
    billing_mode: row.billing_mode,
    waveguard_tier: row.waveguard_tier,
    monthly_rate: row.monthly_rate,
  });
  if (['monthly_membership', 'annual_prepay'].includes(billingLane.mode)) return 'covered_billing_lane';
  const email = String(row.customer_email || '').trim();
  if (!SIMPLE_EMAIL_RE.test(email)) return 'missing_customer_email';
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
  const reason = checkInvoiceRowBasics(row, config, now)
    || checkVisitAndRecordEligibility(row)
    || checkCustomerAndPriceMatch(row);
  return reason ? { eligible: false, reason } : { eligible: true, reason: null, invoiceCents: toCents(row.total) };
}

async function computeDailyInvoiceCapState(database, now, multiplier = DEFAULT_DAILY_CAP_MULTIPLIER) {
  const since30d = new Date(now.getTime() - 30 * 24 * 3600 * 1000);
  const todayStart = parseETDateTime(`${etDateString(now)}T00:00:00`);
  const [avgRow, todayRow] = await Promise.all([
    database('invoices')
      .whereNotIn('status', ['draft', 'void'])
      .whereNotNull('sent_at')
      .where('sent_at', '>=', since30d)
      .where('sent_at', '<', todayStart)
      .sum('total as sum_total')
      .first(),
    database('invoices')
      .whereNotIn('status', ['draft', 'void'])
      .whereNotNull('sent_at')
      .where('sent_at', '>=', todayStart)
      .sum('total as sum_total')
      .first(),
  ]);
  const trailing30dDailyAvgCents = Math.round((Number(avgRow?.sum_total || 0) / 30) * 100);
  const capCents = trailing30dDailyAvgCents > 0 ? Math.round(trailing30dDailyAvgCents * multiplier) : 0;
  const todaySentCents = Math.round(Number(todayRow?.sum_total || 0) * 100);
  return { trailing30dDailyAvgCents, capCents, todaySentCents };
}

async function candidateDraftInvoices({ database = db, now = new Date(), minAgeHours = DEFAULT_MIN_AGE_HOURS, limit = DEFAULT_LIMIT, createdAfter = null } = {}) {
  if (!(createdAfter instanceof Date) || !Number.isFinite(createdAfter.getTime())) return [];
  const ageCutoff = new Date(now.getTime() - minAgeHours * 3600 * 1000);
  return database('invoices as i')
    .join('scheduled_services as ss', 'ss.id', 'i.scheduled_service_id')
    .leftJoin('service_records as sr', 'sr.id', 'i.service_record_id')
    .join('customers as cu', 'cu.id', 'i.customer_id')
    .where('i.status', 'draft')
    .whereNull('i.sent_at')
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
    .orderBy('i.created_at', 'asc')
    .limit(limit)
    .select(
      'i.id', 'i.invoice_number', 'i.status', 'i.total', 'i.subtotal', 'i.tax_amount', 'i.tax_rate',
      'i.credit_applied', 'i.amount_paid', 'i.created_at', 'i.updated_at', 'i.sent_at', 'i.paid_at',
      'i.archived_at', 'i.scheduled_send_at', 'i.scheduled_send_error', 'i.payer_id', 'i.payer_statement_id',
      'i.visit_completion_packet_id', 'i.annual_prepay_term_id', 'i.customer_id',
      'i.scheduled_service_id', 'i.service_record_id',
      'ss.status as visit_status', 'ss.estimated_price', 'ss.prepaid_method', 'ss.prepaid_amount',
      'ss.annual_prepay_term_id as visit_annual_prepay_term_id',
      'sr.status as record_status', 'sr.notes as record_notes',
      'cu.email as customer_email', 'cu.property_type', 'cu.billing_mode', 'cu.waveguard_tier',
      'cu.monthly_rate', 'cu.deleted_at as customer_deleted_at',
    );
}

async function invoiceOrCustomerHoldsBlockSend(row, database) {
  try {
    const [colHold, msgHold, prepayTerm] = await Promise.all([
      customerHasActiveCollectionHoldChecked(row.customer_id, database),
      customerHasActiveMessagingHoldChecked(row.customer_id, database),
      database('annual_prepay_terms').where({ prepay_invoice_id: row.id }).first('id'),
    ]);
    return Boolean(colHold || msgHold || prepayTerm);
  } catch (err) {
    logger.warn(`[draft-invoice-auto-send] hold check failed for invoice ${row.id} — fail closed: ${err.message}`);
    return true;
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

  const capState = await computeDailyInvoiceCapState(database, now, config.dailyCapMultiplier);
  results.capCents = capState.capCents;
  results.todaySentCents = capState.todaySentCents;
  if (capState.capCents <= 0) {
    results.pausedByDailyCap = true;
    logger.warn('[draft-invoice-auto-send] trailing 30-day daily average is $0 — failing closed (paused)');
    return results;
  }

  const candidates = await candidateDraftInvoices({
    database, now, minAgeHours: config.minAgeHours, limit: config.limit, createdAfter: config.createdAfter,
  });
  results.scanned = candidates.length;

  let runningSentCents = capState.todaySentCents;
  const sender = sendInvoice || ((id, opts) => require('./invoice').sendViaSMSAndEmail(id, opts));
  for (const row of candidates) {
    const elig = draftInvoiceAutoSendEligibility(row, { ...config, now });
    if (!elig.eligible) { results.skipped += 1; continue; }
    if (runningSentCents + elig.invoiceCents > capState.capCents) {
      results.pausedByDailyCap = true;
      logger.warn(`[draft-invoice-auto-send] paused by 2x daily cap (${runningSentCents + elig.invoiceCents}c > ${capState.capCents}c)`);
      break;
    }
    if (await invoiceOrCustomerHoldsBlockSend(row, database)) {
      results.skipped += 1;
      continue;
    }
    try {
      const outcome = await sender(row.id, {
        firstDeliveryOnly: true,
        operatorInitiated: false,
        holdExempt: null,
        skipAccountCreditAutoApply: true,
        channels: ['email'],
        expectedTotal: Number(row.total),
        refusalOnly: true,
      });
      if (outcome?.email?.ok) {
        runningSentCents += elig.invoiceCents;
        results.sent += 1;
        logger.info(`[draft-invoice-auto-send] auto-sent exact-match draft invoice ${row.invoice_number || row.id}`);
      } else {
        results.skipped += 1;
      }
    } catch (err) {
      results.failed += 1;
      logger.warn(`[draft-invoice-auto-send] invoice ${row.id} send failed (left as draft): ${err.message}`);
    }
  }
  results.todaySentCents = runningSentCents;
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
  processDraftInvoiceAutoSendBatch,
};
