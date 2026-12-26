'use strict';

/**
 * The office's list of technician sales and the one way to check them from the portal (owner 2026-12-23, "We're going
 * to do the ladder"). verified-commission-plan.js stays the only writer and the authority on every rule: this file
 * lists what still needs a check or a later step, previews with a rollback, and puts refusals in plain words.
 * docs/design/decisions/2026-12-23-commission-sales-check.md
 */
const db = require('../models/db');
const { readSalesPilotStart, OFFER_V11_EFFECTIVE_ON } = require('./dynamic-sales-ladder');
const { ANNUAL_PREPAY_PREPAID_METHOD, membershipDuesCoverVisit } = require('./billing-lane');
const { applyCollectedDuesPaymentFilter, applyStampedDuesInvoiceFilter } = require('./monthly-dues-evidence');
const { verifyCommissionPlan } = require('./verified-commission-plan');
const { etDateString } = require('../utils/datetime-et');
const { STAFF_TIME_ZONE } = require('../utils/staff-time-work-date');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// What each Sold by source claims. The verifier re-reads the evidence behind it and refuses a claim it cannot prove.
const ORIGIN = {
  flag: 'onsite_addition', office: 'logged_referral', print: 'field_outreach', creator: 'field_walkup', scan: 'field_walkup',
};
const CHECK_FIELDS = ['originationVerified', 'priceListVerified', 'serviceCategory', 'isRecurring', 'isAnnualPrepay', 'firstYearValueCents'];
const STEP_FIELDS = ['firstCompletedOn', 'secondPaidOn', 'day180ActiveVerifiedOn', 'cancelledOn', 'cancelReason'];

class SalesCheckError extends Error {
  constructor(message, statusCode = 409) { super(message); this.statusCode = statusCode; }
}

// The verifier's own messages, in the words the office reads. Anything not listed is a real failure (500).
const REFUSALS = new Map(Object.entries({
  'An accepted sale with a customer and seller is required': 'This sale needs an accepted estimate, a customer and a seller.',
  'Verify qualifying origination before acceptance and full list price': 'The records do not show that this technician brought in the sale before the customer accepted, at full price.',
  'Check service, recurring and prepayment terms': 'The service and plan do not match what the customer accepted.',
  'Check Day 180 active verification order': 'Day 180 comes after the second paid visit, on or after its due date, and before any cancellation.',
  'Check visit order': 'The dates are out of order.',
  'Invalid first-year plan value': 'Enter the first-year value in dollars.',
  'First-year plan value applies to recurring plans only': 'A one-time sale has no first-year value.',
  'Confirmed first-year plan value is required for recurring plans': 'Enter the first-year value.',
  'Cannot overwrite confirmed first-year plan value': 'The first-year value is already saved and cannot change.',
  'Invalid milestone date': 'Use a date from the sale date through today.',
  'Cannot overwrite confirmed milestones': 'That date is already saved and cannot change.',
  'Invalid cancellation reason': 'Choose why they cancelled.',
  'Cannot attach milestone payout to an existing invoice-ledger or legacy-prepay sale': 'This sale is already paid from its invoices.',
  'Reconcile later locks before backdating a sale': 'A newer sale for this technician is already checked, so this older one cannot be checked here.',
  'Ledger identity mismatch': 'Payroll has this sale under a different technician, customer or date.',
  'Active administrator and evidence reference required': 'Enter the proof as 3 to 96 letters, numbers, dots or dashes, with no spaces.',
  'Cannot approve your own sale': 'You cannot check your own sale.',
  'Check W-2 seller and hire date': 'The seller must be a W-2 technician hired by the sale date.',
  'This scan already counted for another sale': 'This scan already counted for another sale.',
  'Sale identity changed after verification': 'The technician, customer or date changed after this sale was checked.',
}));

const day = (column, alias) => `to_char(${column}, 'YYYY-MM-DD') AS ${alias}`;
const SALE_DAY = `(COALESCE(e.accepted_at, CASE WHEN e.source = 'quote_wizard' THEN (SELECT MIN(ss.created_at)
  FROM scheduled_services ss WHERE ss.source_estimate_id = e.id AND ss.status <> 'cancelled') END) AT TIME ZONE '${STAFF_TIME_ZONE}')::date`;

// Sales with no check yet that pay nothing until they get one (payroll-commission.js salesRateTermsSql), and checked
// recurring plans with a step left (stepAfterCancel drops the cancelled ones that earned nothing more). A one-time sale pays 5% unchecked until the ladder's written start date.
// A scanned sale never pays unchecked, whatever its date.
async function readOpenSales(conn, today) {
  const start = await readSalesPilotStart(conn);
  const from = start && start < OFFER_V11_EFFECTIVE_ON ? start : OFFER_V11_EFFECTIVE_ON;
  const { rows } = await conn.raw(`
    SELECT e.id AS estimate_id, e.sold_by_source, e.accepted_service_mode, e.annual_total, ${day('d.sold_on', 'sold_on')},
           t.id AS technician_id, t.name AS technician_name, c.first_name, c.last_name, c.active AS customer_active,
           c.id AS customer_id, c.billing_mode, c.monthly_rate, c.waveguard_tier, c.payer_id,
           p.id AS event_id, p.service_category, p.locked_rate_bps, p.is_annual_prepay, ${day('p.visit_1_completed_on', 'first_on')},
           ${day('p.visit_2_paid_on', 'second_on')}, ${day('p.day_180_on', 'day_180_on')}, ${day('p.cancelled_on', 'cancelled_on')},
           EXISTS (SELECT 1 FROM commission_plan_events later WHERE later.technician_id = t.id AND later.accepted_on > d.sold_on) AS newer_checked
      FROM estimates e
      JOIN technicians t ON t.id = e.sold_by_technician_id AND t.employment_type = 'w2'
      JOIN customers c ON c.id = e.customer_id
      CROSS JOIN LATERAL (SELECT ${SALE_DAY} AS sold_on) d
      LEFT JOIN commission_plan_events p ON p.estimate_id = e.id
     WHERE d.sold_on <= ?::date AND CASE WHEN p.id IS NULL
       THEN e.sold_by_source = 'scan' OR (d.sold_on >= ?::date AND (e.accepted_service_mode IS DISTINCT FROM 'one_time' OR d.sold_on >= ?::date))
       ELSE p.is_recurring
         AND (p.visit_2_paid_on IS NULL OR (p.day_180_on IS NOT NULL AND p.day_180_active_verified_on IS NULL)) END
     ORDER BY d.sold_on, e.accepted_at, e.id`, [today, from, start]);
  return rows;
}

// A visit the plan counts, as isPlanSeriesRow (recurring-series-cancel-reseed.js) decides it: never a callback, an included
// follow-up, a booster or a one-off.
const PLAN_VISIT = `ss.is_callback IS NOT TRUE AND ss.followup_included IS NOT TRUE
  AND (ss.is_recurring OR (ss.is_recurring IS NULL AND ss.recurring_parent_id IS NOT NULL))`;

const VISIT_INVOICE = `(i.scheduled_service_id = ss.id
  OR i.id IN (SELECT k.invoice_id FROM visit_completion_packet_items k WHERE k.scheduled_service_id = ss.id)
  OR i.id IN (SELECT ldj.invoice_id FROM linked_day_jobs ldj WHERE ldj.scheduled_service_id = ss.id))`;

// The first two plan visit days on record for each plan, and the day each was paid: its own invoice, the shared invoice of
// visits finished together, or money taken ahead that covers the whole price (complete-scheduled-service.js
// prepaidCovered; a yearly prepay stamp is judged by its plan instead). Monthly dues come after, in addDuesPayments.
// A day with several services is paid once every one of them is: a service left unpaid (unless discounted to $0) or an
// invoice still open holds it back. A day with nothing to pay has no payment, and technicians are told the half comes
// after payment for the second visit (Scoreboard, Sales), so it is shown as unpaid for the office to decide.
// Offered to the admin, never saved alone. A combined first-application invoice is for the first visit, whose payment
// is not a milestone, so it is not read.
async function readVisitDays(conn, estimateIds) {
  if (!estimateIds.length) return new Map();
  const { rows } = await conn.raw(`
    WITH done AS (
      SELECT COALESCE(ss.source_estimate_id, parent.source_estimate_id) AS estimate_id,
             (COALESCE(ss.completed_at AT TIME ZONE '${STAFF_TIME_ZONE}', ss.scheduled_date))::date AS done_on,
             ss.is_recurring, ss.payer_id, COALESCE(ss.estimated_price, 0) > 0 AS priced,
             COALESCE(ss.estimated_price = 0 AND ss.primary_line_price > 0, false) AS free,
             EXISTS (SELECT 1 FROM invoices i WHERE i.status NOT IN ('paid', 'prepaid', 'void', 'canceled', 'cancelled', 'refunded')
               AND ${VISIT_INVOICE}) AS owes,
             COALESCE((SELECT MIN(COALESCE(i.paid_at, i.prepaid_at) AT TIME ZONE '${STAFF_TIME_ZONE}')::date FROM invoices i
               WHERE i.status IN ('paid', 'prepaid') AND ${VISIT_INVOICE}),
               CASE WHEN COALESCE(ss.payer_id, c.payer_id) IS NULL AND ss.prepaid_method IS DISTINCT FROM ?
                 AND ss.estimated_price > 0 AND ss.prepaid_amount >= ss.estimated_price
                 THEN (ss.prepaid_at AT TIME ZONE '${STAFF_TIME_ZONE}')::date END) AS paid_on
        FROM scheduled_services ss
        JOIN customers c ON c.id = ss.customer_id
        LEFT JOIN scheduled_services parent ON parent.id = ss.recurring_parent_id
       WHERE ss.status = 'completed' AND ${PLAN_VISIT}
         AND COALESCE(ss.source_estimate_id, parent.source_estimate_id) = ANY(?::uuid[])
    ), days AS (
      SELECT estimate_id, done_on, CASE WHEN BOOL_AND(NOT owes AND (free OR paid_on IS NOT NULL)) THEN MAX(paid_on) END AS paid_on,
             BOOL_OR(owes) AS owes, BOOL_OR(is_recurring) AS is_recurring,
             MAX(payer_id) AS payer_id, BOOL_OR(priced) AS priced, ROW_NUMBER() OVER (PARTITION BY estimate_id ORDER BY done_on) AS n
        FROM done GROUP BY estimate_id, done_on
    )
    SELECT estimate_id, n::int AS n, ${day('done_on', 'done_on')}, ${day('GREATEST(done_on, paid_on)', 'settled_on')},
           paid_on IS NOT NULL AS paid, owes, is_recurring, payer_id, priced
      FROM days WHERE n <= 2`, [ANNUAL_PREPAY_PREPAID_METHOD, estimateIds]);
  const byEstimate = new Map();
  for (const row of rows) byEstimate.set(row.estimate_id, { ...byEstimate.get(row.estimate_id), [row.n]: row });
  return byEstimate;
}

// The day settled monthly dues paid for a member's visit, which has no invoice of its own. Coverage is the billing
// lane's own decision; an active card or money still processing is not a payment here.
async function readDuesPaidOn(conn, row, visit) {
  const covered = membershipDuesCoverVisit({
    visitIsPayerBilled: Boolean(visit.payer_id || row.payer_id), perApplicationBilling: row.billing_mode === 'per_application',
    annualPrepayBilling: row.billing_mode === 'annual_prepay' || row.is_annual_prepay, customerAutopayActive: false,
    duesCollectedThisMonth: true, hasVisitPrice: visit.priced, isRecurring: visit.is_recurring === true,
    waveguardTier: row.waveguard_tier, monthlyRate: row.monthly_rate, billingMode: row.billing_mode,
  });
  if (!covered) return null;
  const month = visit.done_on.slice(0, 7);
  const payment = await applyCollectedDuesPaymentFilter(conn('payments').where({ customer_id: row.customer_id }), month, { statuses: ['paid'] })
    .orderBy('payment_date').first(conn.raw(day('payment_date', 'paid_on')));
  if (payment) return payment.paid_on;
  const invoice = await applyStampedDuesInvoiceFilter(conn('invoices').where({ customer_id: row.customer_id }), month, { openInvoiceCovers: false, settledOnly: true })
    .first(conn.raw(day(`COALESCE(paid_at, prepaid_at) AT TIME ZONE '${STAFF_TIME_ZONE}'`, 'paid_on')));
  return invoice?.paid_on || null;
}

async function addDuesPayments(conn, rows, visits) {
  for (const row of rows) {
    const second = visits.get(row.estimate_id)?.[2];
    if (row.second_on || !second || second.paid || second.owes) continue;
    const paidOn = await readDuesPaidOn(conn, row, second);
    if (paidOn) Object.assign(second, { paid: true, settled_on: paidOn > second.done_on ? paidOn : second.done_on });
  }
}

const settledSecond = (row, visits) => (visits?.[2] && (visits[2].paid || row.is_annual_prepay) ? visits[2].settled_on : null);

// The next thing the office records for this sale. `suggestedOn` set means the records say it has happened.
function nextStep(row, visits, today) {
  if (!row.event_id) return { step: 'check', due: true, suggestedOn: null };
  const doneOn = visits?.[2]?.done_on || null;
  if (!row.first_on) return { step: 'first', due: Boolean(visits?.[1]), suggestedOn: visits?.[1]?.done_on || null, doneOn };
  if (!row.second_on) {
    const settled = settledSecond(row, visits);
    return { step: 'second', due: Boolean(settled), suggestedOn: settled, doneOn };
  }
  const ready = today >= row.day_180_on;
  return { step: 'day180', due: ready, suggestedOn: ready ? today : null, dueOn: row.day_180_on };
}

// A cancelled plan stays listed only while a half it earned before the cancellation is still unrecorded: the second visit
// was paid by that day, or day 180 had passed. Otherwise null.
function stepAfterCancel(row, visits, today) {
  const next = nextStep(row, visits, today);
  if (!row.cancelled_on) return next;
  if (next.step === 'day180') {
    const earnedOn = row.day_180_on > row.second_on ? row.day_180_on : row.second_on;
    return earnedOn < row.cancelled_on ? { ...next, due: true, suggestedOn: earnedOn } : null;
  }
  const settled = settledSecond(row, visits);
  return settled && settled <= row.cancelled_on ? next : null;
}

function toItem(row, visits, today) {
  const annual = Math.round(Number(row.annual_total || 0) * 100);
  return {
    estimateId: row.estimate_id, technicianId: row.technician_id, technicianName: row.technician_name,
    customerName: [row.first_name, row.last_name].filter(Boolean).join(' ') || 'Customer',
    customerActive: row.customer_active !== false, soldOn: row.sold_on, source: row.sold_by_source,
    mode: row.accepted_service_mode, estimateAnnualCents: annual > 0 ? annual : null,
    serviceCategory: row.service_category, rateBps: row.locked_rate_bps,
    tooLate: !row.event_id && row.newer_checked, cancelledOn: row.cancelled_on, ...stepAfterCancel(row, visits, today),
  };
}

async function listSales({ now = new Date() } = {}, conn = db) {
  const today = etDateString(now);
  const rows = await readOpenSales(conn, today);
  const visits = await readVisitDays(conn, rows.filter((row) => row.event_id).map((row) => row.estimate_id));
  await addDuesPayments(conn, rows, visits);
  const items = rows.map((row) => toItem(row, visits.get(row.estimate_id), today)).filter((item) => item.step);
  return { asOf: today, dueCount: items.filter((item) => item.due).length, items: [...items.filter((i) => i.due), ...items.filter((i) => !i.due)] };
}

const pick = (body, fields) => Object.fromEntries(fields.filter((key) => body[key] !== undefined).map((key) => [key, body[key]]));

// A first check carries the terms, a later step carries only dates. Refunds are not taken here: payroll reads those
// from the payments itself.
async function buildInput(trx, estimateId, body, actorId) {
  const sale = await trx('estimates').where({ id: estimateId }).first('sold_by_source');
  if (!sale) throw new SalesCheckError('Sale not found.', 404);
  const checked = await trx('commission_plan_events').where({ estimate_id: estimateId }).first('id');
  if (Boolean(checked) !== (body.kind === 'step')) throw new SalesCheckError('This sale changed. Reload the page.');
  const base = { estimateId, actorId, evidenceRef: body.evidenceRef };
  if (checked) return { ...base, ...pick(body, STEP_FIELDS) };
  return { ...base, origin: ORIGIN[sale.sold_by_source], ...pick(body, CHECK_FIELDS) };
}

// `apply` false works everything out and rolls back. `expectedRateBps` is the rate the admin was shown: the lock is
// permanent, so a rate that moved since then is refused instead of saved.
async function checkSale(estimateId, body, { actorId, apply = false }, conn = db) {
  if (!UUID_RE.test(String(estimateId))) throw new SalesCheckError('Sale not found.', 404);
  const trx = await conn.transaction();
  try {
    const result = await verifyCommissionPlan(trx, await buildInput(trx, estimateId, body, actorId));
    if (!result.recorded) throw new SalesCheckError('Nothing new to save.');
    if (apply && result.rateBps !== body.expectedRateBps) throw new SalesCheckError('The rate changed. Review it again.');
    if (apply) await trx.commit();
    return { ...result, applied: apply };
  } catch (err) {
    const refusal = REFUSALS.get(err.message);
    throw refusal ? new SalesCheckError(refusal) : err;
  } finally {
    if (!trx.isCompleted()) await trx.rollback();
  }
}

module.exports = { listSales, checkSale, REFUSALS, SalesCheckError };
