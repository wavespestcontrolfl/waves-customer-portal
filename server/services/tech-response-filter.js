'use strict';

/**
 * Centralized technician-role response sanitizer (Pack 2 — Tech #2 Privacy Lock).
 *
 * Every helper in this module is a strict no-op for admin requests so owner
 * views stay untouched while technician-role responses strip owner-only
 * financials, permanent public bearer tokens, catalog pricing, and expired or
 * future access codes.
 */
const { etDateString } = require('../utils/datetime-et');
const { dateOnly } = require('./visit-groups');
const { invoiceAmountDue } = require('./invoice-helpers');
const {
  isTechnicianRequest,
  technicianMayReadVisitAccessCodes,
  redactFreeTextAccessCodes,
} = require('./technician-visit-scope');

// Revenue and revenue-ranked score fields (owner ruling D2 A 2026-11-04).
const OWNER_ONLY_DISPATCH_JOB_KEYS = [
  'estimated_revenue', 'job_score', 'score', 'score_breakdown', 'breakdown',
  'priority', 'upsell_flags', 'protect_slot', 'is_high_value',
];

const TECH_SAFE_INVOICE_KEYS = [
  'id', 'customer_id', 'scheduled_service_id', 'invoice_number', 'title', 'status',
  'service_date', 'due_date', 'paid_at', 'created_at', 'updated_at', 'payment_method',
];

const TECH_SAFE_CUSTOMER_KEYS = [
  'first_name', 'last_name', 'phone', 'email',
];

const TECH_SAFE_VISIT_CUSTOMER_KEYS = [
  ...TECH_SAFE_CUSTOMER_KEYS, 'address_line1', 'city', 'state', 'zip',
];

function pickAllowedFields(source, keys) {
  const out = {};
  for (const key of keys) {
    if (key in source) out[key] = source[key];
  }
  return out;
}

function sanitizeTechDispatchJob(req, job, row, knownCodes = null, { failClosedNotes = false } = {}) {
  if (!isTechnicianRequest(req)) return job;
  const rest = { ...job };
  for (const key of OWNER_ONLY_DISPATCH_JOB_KEYS) delete rest[key];
  if (!technicianMayReadVisitAccessCodes(req, row)) {
    rest.notes = failClosedNotes ? '' : (redactFreeTextAccessCodes(rest.notes, knownCodes) || '');
  }
  return rest;
}

function sanitizeTechServiceDropdownGroups(req, groups) {
  if (!isTechnicianRequest(req) || !Array.isArray(groups)) return groups;
  return groups.map((group) => ({
    ...group,
    items: (group.items || []).map((item) => {
      const rest = { ...item };
      delete rest.priceMin;
      delete rest.priceMax;
      delete rest.base_price;
      return rest;
    }),
  }));
}

function stripTokenFields(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const copy = { ...obj };
  delete copy.invoiceToken;
  delete copy.token;
  return copy;
}

function sanitizeTechCompletionPayload(req, payload) {
  if (!isTechnicianRequest(req) || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return payload;
  }
  const copy = stripTokenFields(payload);
  for (const nestedKey of ['result', 'response']) {
    if (copy[nestedKey] && typeof copy[nestedKey] === 'object') {
      copy[nestedKey] = stripTokenFields(copy[nestedKey]);
    }
  }
  if (copy.staged && typeof copy.staged === 'object') {
    const stagedCopy = { ...copy.staged };
    if (stagedCopy.result && typeof stagedCopy.result === 'object') {
      stagedCopy.result = stripTokenFields(stagedCopy.result);
    }
    copy.staged = stagedCopy;
  }
  return copy;
}

function completionInvoiceTokenForActor(invoice, actor) {
  if (!invoice || invoice.payer_id) return null;
  if (actor?.techRole === 'technician' || actor?.role === 'technician') return null;
  return invoice.token || null;
}

const TECH_STRIP_SCHEDULE_KEYS = [
  'monthlyRate', 'leadScore', 'primaryLinePrice',
  'prepaidAmount', 'prepaidMethod', 'prepaidAt',
  'payerId', 'poNumber', 'selfPayOverride',
];

function sanitizeTechScheduleRow(row, today, stripNonTodayEstimatedPrice) {
  const isToday = dateOnly(row.scheduledDate) === today;
  const prepaid = Math.max(0, Number(row.prepaidAmount) || 0);
  if (isToday && prepaid > 0) row.checkoutPrepaidCredit = Math.round(prepaid * 100) / 100;
  else delete row.checkoutPrepaidCredit;

  if (Number(row.primaryLinePrice) > 0) row.hasAuthoritativePrimaryPrice = true;
  if (stripNonTodayEstimatedPrice && !isToday) delete row.estimatedPrice;
  for (const key of TECH_STRIP_SCHEDULE_KEYS) delete row[key];

  if (row.billingLane) {
    delete row.billingLane.monthlyRate;
    if (row.billingLane.prediction && !isToday) {
      row.billingLane = {
        ...row.billingLane,
        prediction: { ...row.billingLane.prediction, amount: null, grossAmount: null },
      };
    }
  }
}

function sanitizeTechScheduleRows(req, rows, { stripNonTodayEstimatedPrice = false } = {}) {
  if (!isTechnicianRequest(req) || !Array.isArray(rows)) return;
  const today = etDateString();
  for (const row of rows) sanitizeTechScheduleRow(row, today, stripNonTodayEstimatedPrice);
}

const SETTLED_INVOICE_STATUSES = new Set(['paid', 'prepaid', 'void', 'refunded', 'canceled', 'cancelled']);

function techBalanceDue(invoice) {
  const status = String(invoice?.status || '').trim().toLowerCase();
  if (SETTLED_INVOICE_STATUSES.has(status)) return 0;
  return invoiceAmountDue(invoice);
}

// Balance-due-only field checkout allowlist for technician single-invoice reads:
// drops permanent public bearer tokens, itemized subtotal/tax/total/amount_paid,
// discounts, credits, third-party AP details, and office notes.
function sanitizeTechInvoicePayload(invoice) {
  const safe = pickAllowedFields(invoice, TECH_SAFE_INVOICE_KEYS);
  const balanceDue = techBalanceDue(invoice);
  safe.balance_due = balanceDue;
  safe.total = balanceDue;
  safe.tech_card_on_file = invoice.tech_card_on_file === true;
  const c = invoice.customer;
  const customerKeys = invoice.scheduled_service_id ? TECH_SAFE_VISIT_CUSTOMER_KEYS : TECH_SAFE_CUSTOMER_KEYS;
  safe.customer = (c && typeof c === 'object') ? pickAllowedFields(c, customerKeys) : null;
  return safe;
}

function sanitizeTechVisitCloseoutInvoice(req, invoice) {
  if (!invoice) return null;
  if (!isTechnicianRequest(req)) {
    return { id: invoice.id, status: invoice.status, total: Number(invoice.total) };
  }
  const balanceDue = techBalanceDue(invoice);
  const status = String(invoice.status || '').trim().toLowerCase();
  return {
    id: invoice.id,
    status: invoice.status,
    balance_due: balanceDue,
    total: status === 'paid' || status === 'prepaid' ? Number(invoice.total) : balanceDue,
  };
}

module.exports = {
  OWNER_ONLY_DISPATCH_JOB_KEYS,
  TECH_SAFE_INVOICE_KEYS,
  TECH_SAFE_CUSTOMER_KEYS,
  TECH_SAFE_VISIT_CUSTOMER_KEYS,
  sanitizeTechDispatchJob,
  sanitizeTechServiceDropdownGroups,
  sanitizeTechCompletionPayload,
  completionInvoiceTokenForActor,
  sanitizeTechScheduleRows,
  sanitizeTechInvoicePayload,
  sanitizeTechVisitCloseoutInvoice,
};
