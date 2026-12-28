'use strict';

/**
 * What the visits on record say about a technician's sale: when the first two visits of a plan were done and paid, and
 * when a one-time job was finished. Read only. The sales list (commission-sales-check.js), the check itself
 * (verified-commission-plan.js) and payroll (payroll-commission.js) all ask here, so they cannot disagree.
 */
const { ANNUAL_PREPAY_PREPAID_METHOD, membershipDuesCoverVisit } = require('./billing-lane');
const { findFirstApplicationInvoiceForEstimateService } = require('./estimate-first-application-invoice');
const { applyCollectedDuesPaymentFilter, applyStampedDuesInvoiceFilter } = require('./monthly-dues-evidence');
const { NON_CHARGEABLE_CLOSEOUT_OUTCOMES } = require('./visit-outcomes');
const { etDateString } = require('../utils/datetime-et');
const { STAFF_TIME_ZONE } = require('../utils/staff-time-work-date');

const day = (column, alias) => `to_char(${column}, 'YYYY-MM-DD') AS ${alias}`;

// How a completed visit was closed out, by its latest record. A visit closed as declined, inspection only or incomplete keeps
// the status 'completed' though the service was not done. A visit with no record counts as done.
const OUTCOME = `COALESCE((SELECT r.structured_notes->>'visitOutcome' FROM service_records r WHERE r.scheduled_service_id = ss.id
  ORDER BY r.created_at DESC, r.id DESC LIMIT 1), '')`;
const PERFORMED = `(ss.status = 'completed' AND ${OUTCOME} NOT IN (${NON_CHARGEABLE_CLOSEOUT_OUTCOMES.map((outcome) => `'${outcome}'`).join(', ')}))`;

// True when the records show the customer took a plan: the accepted choice, or without one a recurring visit booked from the
// quote. Anything else may be a one-time job, which never pays until the office has checked it. `e` is estimates.
const SOLD_RECURRING_SQL = `COALESCE(e.accepted_service_mode = 'recurring', EXISTS (SELECT 1 FROM scheduled_services rv
  WHERE rv.source_estimate_id = e.id AND rv.status <> 'cancelled' AND (COALESCE(rv.is_recurring, FALSE)
    OR LOWER(TRIM(COALESCE(rv.recurring_pattern, ''))) NOT IN ('', 'one_time', 'once'))))`;

// An invoice with nothing left to pay. Any other status is a bill still open.
const PAID_STATUSES = ['paid', 'prepaid'];
const CLOSED_STATUSES = [...PAID_STATUSES, 'void', 'canceled', 'cancelled', 'refunded'];
const CLOSED_INVOICE = `(${CLOSED_STATUSES.map((status) => `'${status}'`).join(', ')})`;

// A visit the plan counts, as isPlanSeriesRow (recurring-series-cancel-reseed.js) decides it: never a callback, an included
// follow-up, a booster or a one-off.
const PLAN_VISIT = `ss.is_callback IS NOT TRUE AND ss.followup_included IS NOT TRUE
  AND (ss.is_recurring OR (ss.is_recurring IS NULL AND ss.recurring_parent_id IS NOT NULL))`;

// The quote a plan visit belongs to: its own, its series', or that of the yearly term it was booked for.
const PLAN_ESTIMATE = 'COALESCE(ss.source_estimate_id, parent.source_estimate_id, term.source_estimate_id)';

const PLAN_JOINS = `LEFT JOIN scheduled_services parent ON parent.id = ss.recurring_parent_id
        LEFT JOIN annual_prepay_terms term ON term.id = COALESCE(ss.annual_prepay_term_id, parent.annual_prepay_term_id)`;

const VISIT_INVOICE = `(i.scheduled_service_id = ss.id
  OR i.id IN (SELECT k.invoice_id FROM visit_completion_packet_items k WHERE k.scheduled_service_id = ss.id)
  OR i.id IN (SELECT ldj.invoice_id FROM linked_day_jobs ldj WHERE ldj.scheduled_service_id = ss.id)
  OR i.id IN (SELECT apt.prepay_invoice_id FROM annual_prepay_terms apt
    WHERE apt.source_estimate_id = ${PLAN_ESTIMATE}))`;

// The first two plan visit days on record for each plan, and the day each was paid: its own invoice, the shared invoice of
// visits finished together, the plan's yearly invoice, or money taken ahead that covers the whole price
// (complete-scheduled-service.js prepaidCovered; a yearly prepay stamp is judged by its invoice and plan instead). The combined
// first-application invoice comes after, in addCombinedInvoice, then monthly dues, in addDuesPayments.
// A day with several services is paid once every one of them is: a service left unpaid (unless discounted to $0) or an
// invoice still open holds it back. A day with nothing to pay has no payment, and the first half comes
// after payment for both visits, so it is shown as unpaid for the office to decide. Offered to the admin, never saved alone.
async function readVisitDays(conn, estimateIds) {
  if (!estimateIds.length) return new Map();
  const { rows } = await conn.raw(`
    WITH done AS (
      SELECT ss.id, ss.customer_id, ss.source_estimate_id, ss.scheduled_date, ${PLAN_ESTIMATE} AS estimate_id,
             (COALESCE(ss.completed_at AT TIME ZONE '${STAFF_TIME_ZONE}', ss.scheduled_date))::date AS done_on,
             ss.is_recurring, ss.payer_id, COALESCE(ss.estimated_price, 0) > 0 AS priced,
             COALESCE(ss.estimated_price = 0 AND ss.primary_line_price > 0, false) AS free,
             EXISTS (SELECT 1 FROM invoices i WHERE i.status NOT IN ${CLOSED_INVOICE}
               AND ${VISIT_INVOICE}) AS owes,
             COALESCE((SELECT MAX(COALESCE(i.paid_at, i.prepaid_at) AT TIME ZONE '${STAFF_TIME_ZONE}')::date FROM invoices i
               WHERE i.status IN ('paid', 'prepaid') AND ${VISIT_INVOICE}),
               CASE WHEN COALESCE(ss.payer_id, c.payer_id) IS NULL AND ss.prepaid_method IS DISTINCT FROM ?
                 AND ss.estimated_price > 0 AND ss.prepaid_amount >= ss.estimated_price
                 THEN (ss.prepaid_at AT TIME ZONE '${STAFF_TIME_ZONE}')::date END) AS paid_on
        FROM scheduled_services ss
        JOIN customers c ON c.id = ss.customer_id
        ${PLAN_JOINS}
       WHERE ${PERFORMED} AND ${PLAN_VISIT}
         AND ${PLAN_ESTIMATE} = ANY(?::uuid[])
    ), ranked AS (SELECT done.*, DENSE_RANK() OVER (PARTITION BY estimate_id ORDER BY done_on) AS n FROM done)
    SELECT id, customer_id, source_estimate_id, scheduled_date, estimate_id, n::int AS n, ${day('done_on', 'done_on')},
           ${day('paid_on', 'paid_on')}, free, owes, is_recurring, payer_id, priced
      FROM ranked WHERE n <= 2 ORDER BY estimate_id, n, id`, [ANNUAL_PREPAY_PREPAID_METHOD, estimateIds]);
  const byEstimate = new Map();
  for (const visit of rows) {
    await addCombinedInvoice(conn, visit);
    const days = byEstimate.get(visit.estimate_id) || {};
    byEstimate.set(visit.estimate_id, { ...days, [visit.n]: [...(days[visit.n] || []), visit] });
  }
  for (const days of byEstimate.values()) for (const n of Object.keys(days)) days[n] = foldDay(days[n]);
  return byEstimate;
}

const latest = (days) => days.filter(Boolean).sort().pop() || null;

// The invoice made at acceptance for the whole first application also bills the visits beside its own.
async function addCombinedInvoice(conn, visit) {
  const { invoice, liveBeside } = await findFirstApplicationInvoiceForEstimateService(visit, conn);
  for (const bill of [invoice, liveBeside].filter(Boolean)) {
    if (!CLOSED_STATUSES.includes(bill.status)) visit.owes = true;
    const paidAt = PAID_STATUSES.includes(bill.status) && (bill.paid_at || bill.prepaid_at);
    if (paidAt) visit.paid_on = latest([visit.paid_on, etDateString(new Date(paidAt))]);
  }
}

// The visits of one day as one.
function foldDay(visits) {
  const paidOn = latest(visits.map((visit) => visit.paid_on));
  return {
    done_on: visits[0].done_on, settled_on: latest([visits[0].done_on, paidOn]),
    paid: Boolean(paidOn) && visits.every((visit) => !visit.owes && (visit.free || visit.paid_on)),
    owes: visits.some((visit) => visit.owes), is_recurring: visits.some((visit) => visit.is_recurring),
    payer_id: visits.find((visit) => visit.payer_id)?.payer_id || null, priced: visits.some((visit) => visit.priced),
  };
}

// What monthly dues say about a member's visit, which has no invoice of its own: { paidOn } once they are settled, { owes }
// while the month's dues invoice is open. Coverage is the billing lane's own decision; an active card or money still
// processing is not a payment here.
async function readDues(conn, row, visit) {
  const covered = membershipDuesCoverVisit({
    visitIsPayerBilled: Boolean(visit.payer_id || row.payer_id), perApplicationBilling: row.billing_mode === 'per_application',
    annualPrepayBilling: row.billing_mode === 'annual_prepay' || row.is_annual_prepay, customerAutopayActive: false,
    duesCollectedThisMonth: true, hasVisitPrice: visit.priced, isRecurring: visit.is_recurring === true,
    waveguardTier: row.waveguard_tier, monthlyRate: row.monthly_rate, billingMode: row.billing_mode,
  });
  if (!covered) return {};
  const month = visit.done_on.slice(0, 7);
  const billed = (options) => applyStampedDuesInvoiceFilter(conn('invoices').where({ customer_id: row.customer_id }), month, options);
  if (await billed({ openInvoiceCovers: true }).whereRaw(`invoices.status NOT IN ${CLOSED_INVOICE}`).first('id')) return { owes: true };
  const payment = await applyCollectedDuesPaymentFilter(conn('payments').where({ customer_id: row.customer_id }), month, { statuses: ['paid'] })
    .orderBy('payment_date').first(conn.raw(day('payment_date', 'paid_on')));
  const invoice = await billed({ openInvoiceCovers: false, settledOnly: true })
    .first(conn.raw(day(`COALESCE(paid_at, prepaid_at) AT TIME ZONE '${STAFF_TIME_ZONE}'`, 'paid_on')));
  return { paidOn: latest([payment?.paid_on, invoice?.paid_on]) };
}

async function addDuesPayments(conn, rows, visits) {
  for (const row of rows) {
    for (const visit of Object.values(visits.get(row.estimate_id) || {})) {
      if (row.second_on || visit.owes) continue;
      const { paidOn, owes } = await readDues(conn, row, visit);
      if (owes) visit.owes = true;
      if (paidOn) Object.assign(visit, { paid: true, settled_on: paidOn > visit.settled_on ? paidOn : visit.settled_on });
    }
  }
}

/** The first two plan visits of each sale, { 1, 2 }, with the day each was done and paid. Rows as readOpenSales gives them. */
async function readPlanVisits(conn, rows) {
  const visits = await readVisitDays(conn, rows.map((row) => row.estimate_id));
  await addDuesPayments(conn, rows, visits);
  return visits;
}

// A yearly prepaid plan pays no visit on its own, so a visit with no open bill counts from the day it was done.
// Whether a visit still booked, one of the first `count` days to come, has an open bill.
async function owesOnBookedVisits(conn, estimateId, count) {
  const { rows } = await conn.raw(`
    SELECT * FROM (
      SELECT ss.id, ss.customer_id, ss.source_estimate_id, ss.scheduled_date, DENSE_RANK() OVER (ORDER BY ss.scheduled_date) AS n,
             EXISTS (SELECT 1 FROM invoices i WHERE i.status NOT IN ${CLOSED_INVOICE} AND ${VISIT_INVOICE}) AS owes
        FROM scheduled_services ss
        ${PLAN_JOINS}
       WHERE ss.status NOT IN ('completed', 'cancelled', 'skipped', 'no_show', 'rescheduled') AND ${PLAN_VISIT} AND ${PLAN_ESTIMATE} = ?
    ) booked WHERE n <= ?`, [estimateId, count]);
  for (const visit of rows) await addCombinedInvoice(conn, visit);
  return rows.some((visit) => visit.owes);
}

/** Whether either of the first two visits has an open bill. With fewer than two done, the next ones booked count. */
async function owesOnFirstTwo(conn, estimateId, visits) {
  if (visits.some((visit) => visit.owes)) return true;
  return visits.length < 2 && owesOnBookedVisits(conn, estimateId, 2 - visits.length);
}

const isSettled = (row, visit) => Boolean(visit && !visit.owes && (visit.paid || row.is_annual_prepay));

/** The day both of the first two visits were done and paid, or null: the day the first half is earned. */
function bothSettledOn(row, visits) {
  if (!isSettled(row, visits?.[1]) || !isSettled(row, visits?.[2])) return null;
  return visits[1].settled_on > visits[2].settled_on ? visits[1].settled_on : visits[2].settled_on;
}

// `f` is a later visit of the same job as `visit`. A callback is not.
const FOLLOWUP_OF = (visit) => `(f.followup_source_service_id = ${visit}.id OR (f.parent_service_id = ${visit}.id AND f.followup_included))
  AND f.is_callback IS NOT TRUE`;

const MOVE_REQUESTED = `EXISTS (SELECT 1 FROM service_requests q WHERE q.customer_id = ss.customer_id AND q.category = 'schedule_change'
  AND q.status NOT IN ('resolved', 'closed', 'cancelled') AND q.description LIKE 'Appointment ' || ss.id || ':%')`;

/** The ids of the visits that follow these in the same job, however many in a row. */
async function readFollowUps(conn, visitIds) {
  const { rows } = await conn.raw(`
    WITH RECURSIVE job AS (SELECT unnest(?::uuid[]) AS id UNION SELECT f.id FROM job JOIN scheduled_services f ON ${FOLLOWUP_OF('job')})
    SELECT id FROM job WHERE id <> ALL(?::uuid[])`, [visitIds, visitIds]);
  return rows.map((row) => row.id);
}

/**
 * The day each one-time job was finished: Map estimate id -> day, without the jobs still under way. A day payroll
 * already counted money by stays. Then the day the office recorded wins (visit_1_completed_on of a one-time sale). Otherwise every visit planned for the job is over, at least one
 * was done, and the day is the last one done. The job is the visits booked from the quote, the visits its add-ons are on, and
 * their follow-ups. A treatment sold as two owes its second even before it is booked. Callbacks are not part of it, and
 * a job finished after the sale was recorded as cancelled earns nothing.
 */
async function readJobDoneDays(conn, estimateIds) {
  if (!estimateIds.length) return new Map();
  const { rows } = await conn.raw(`
    WITH RECURSIVE sold AS (SELECT unnest(?::uuid[]) AS estimate_id),
    own AS (
      SELECT sold.estimate_id, ss.id FROM sold JOIN scheduled_services ss
        ON ss.source_estimate_id = sold.estimate_id OR ss.area_addon_scope->>'sourceEstimateId' = sold.estimate_id::text
      UNION SELECT sold.estimate_id, a.scheduled_service_id FROM sold JOIN scheduled_service_addons a
        ON a.area_addon_scope->>'sourceEstimateId' = sold.estimate_id::text
    ), job AS (
      SELECT estimate_id, id FROM own
      UNION SELECT job.estimate_id, f.id FROM job JOIN scheduled_services f ON ${FOLLOWUP_OF('job')}
    ), done AS (
      SELECT job.estimate_id, MAX((COALESCE(ss.completed_at AT TIME ZONE '${STAFF_TIME_ZONE}', ss.scheduled_date))::date)
               FILTER (WHERE ${PERFORMED}) AS done_on,
             ARRAY_AGG(ss.id) FILTER (WHERE ${PERFORMED} AND ss.followup_included IS NOT TRUE AND ss.followup_source_service_id IS NULL
               AND NOT EXISTS (SELECT 1 FROM scheduled_services f WHERE ${FOLLOWUP_OF('ss')}
                 AND f.status NOT IN ('cancelled', 'skipped', 'no_show'))) AS without_followup
        FROM job JOIN scheduled_services ss ON ss.id = job.id
       WHERE ss.is_callback IS NOT TRUE
       GROUP BY job.estimate_id
      HAVING BOOL_AND(ss.status IN ('cancelled', 'skipped', 'no_show') OR (ss.status = 'rescheduled' AND NOT ${MOVE_REQUESTED}) OR (ss.status = 'completed' AND ${OUTCOME} <> 'incomplete'))
         -- A visit moved by booking a new one stays behind as 'rescheduled' on its old day. Later than the last visit done, or
         -- while the customer's request to move it is open (routes/schedule.js), it is still to come.
         AND COALESCE(MAX(ss.scheduled_date) FILTER (WHERE ss.status = 'rescheduled') <= MAX(ss.scheduled_date) FILTER (WHERE ${PERFORMED}), TRUE)
    )
    SELECT sold.estimate_id, ${day('COALESCE(counted.done_on, p.visit_1_completed_on, done.done_on)', 'done_on')},
           CASE WHEN COALESCE(counted.done_on, p.visit_1_completed_on) IS NULL THEN done.without_followup END AS without_followup
      FROM sold LEFT JOIN commission_plan_events p USING (estimate_id)
      LEFT JOIN done ON done.estimate_id = sold.estimate_id AND (p.cancelled_on IS NULL OR done.done_on <= p.cancelled_on)
      LEFT JOIN LATERAL (SELECT MIN(n.job_done_on) AS done_on FROM commission_entries n JOIN commission_sales s ON s.id = n.sale_id
        WHERE s.estimate_id = sold.estimate_id) counted ON TRUE
     WHERE COALESCE(counted.done_on, p.visit_1_completed_on, done.done_on) IS NOT NULL`, [estimateIds]);
  const days = new Map();
  for (const row of rows) if (!(await owesSecondTreatment(conn, row.without_followup))) days.set(row.estimate_id, row.done_on);
  return days;
}

// The booking code decides what was sold as two treatments (a German roach cleanout only when its estimate says so).
async function owesSecondTreatment(conn, visitIds) {
  if (!visitIds) return false;
  const { resolvePackageCatalogRow } = require('./package-followup-booking');
  for (const visit of await conn('scheduled_services').whereIn('id', visitIds)) {
    if (await resolvePackageCatalogRow(conn, visit)) return true;
  }
  return false;
}

module.exports = { SOLD_RECURRING_SQL, readPlanVisits, isSettled, bothSettledOn, owesOnFirstTwo, readFollowUps, readJobDoneDays };
