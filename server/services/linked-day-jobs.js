'use strict';

/**
 * One customer's jobs on one day that share one invoice (GATE_LINKED_JOBS_ONE_INVOICE, owner 2026-12-24: "after the
 * last service is closed out, the service reports and one invoice go out"; "gaps should matter, and also we should have
 * the option of joining or linking services"). This module answers WHICH jobs those are; it holds and bills nothing.
 *
 *  - Same customer_id, same Eastern day, any technician, one home or several. Never across accounts.
 *  - Back-to-back jobs link by themselves. Another customer's live job in between, or more than an hour between one
 *    job's planned end and the next one's start, keeps them apart. When the order cannot be told, they stay apart.
 *  - There is one linked set per customer and day: the longest back-to-back run (the earliest when two are as long).
 *  - The office's Link or Unlink (linked_day_choices) beats that, for the day it was given on.
 *  - `ownInvoice` jobs never join: they bill the way they do today.
 */
const db = require('../models/db');
const { RETAINED_HISTORY_STATUSES } = require('./visit-context/statuses');
const { predictCompletionBilling } = require('./billing-lane');
const { technicianCurrentVisitFilter } = require('./technician-visit-scope');
const { etDateString } = require('../utils/datetime-et');

const MAX_GAP_MINUTES = 60;
const LINKABLE_BILLING_MODES = ['per_application', 'per_visit', 'one_time'];
const COMMERCIAL = ['commercial', 'business'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const live = () => require('../config/feature-gates').linkedJobsOneInvoiceLive?.() === true;
const refuse = (status, code, message) => Object.assign(new Error(message), { status, code, isOperational: true });
const minutes = (clock) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));
const same = (a, b) => String(a) === String(b);

// Where `other` sits against `job` on one technician's route: -1 before, 1 after, 0 when it cannot be told.
function orderOf(other, job) {
  if (other.start && job.start && other.start !== job.start) return other.start < job.start ? -1 : 1;
  if (other.route_order == null || job.route_order == null) return 0;
  return Math.sign(Number(other.route_order) - Number(job.route_order));
}

function otherCustomerBetween(prev, next, others) {
  if (!prev.technician_id || !same(prev.technician_id, next.technician_id)) return false;
  return others.some((o) => same(o.technician_id, prev.technician_id) && orderOf(o, prev) >= 0 && orderOf(o, next) <= 0);
}

/** Pure: the ids of `jobs` (one customer's day) that link by themselves, given the day's other customers' jobs. */
function backToBack(jobs, others) {
  const timed = jobs.filter((j) => j.start).sort((a, b) => a.start.localeCompare(b.start) || orderOf(a, b) || String(a.id).localeCompare(String(b.id)));
  const runs = [];
  let end = null;
  timed.forEach((job, i) => {
    const joins = i > 0 && minutes(job.start) - end <= MAX_GAP_MINUTES && !otherCustomerBetween(timed[i - 1], job, others);
    if (joins) runs.at(-1).push(job); else { runs.push([job]); end = null; }
    end = Math.max(end ?? 0, minutes(job.end || job.start));
  });
  const linkable = runs.map((run) => run.filter((j) => !j.ownInvoice)).filter((run) => run.length > 1);
  const longest = linkable.sort((a, b) => b.length - a.length)[0] || [];
  return new Set(longest.map((j) => String(j.id)));
}

/** Pure: the linked set after the office's own answers. A set of one is no set. */
function linkedSet(jobs, others) {
  const auto = backToBack(jobs, others);
  const ids = jobs.filter((j) => !j.ownInvoice && (j.choice ?? auto.has(String(j.id)))).map((j) => String(j.id));
  return new Set(ids.length > 1 ? ids : []);
}

// Why a job bills on its own, as today: the words the box shows in place of a price, or null.
function ownInvoiceReason(job, invoiced, annualCovered) {
  if (job.payer) return 'Billed to someone else';
  if (invoiced) return 'Invoiced';
  if (annualCovered || job.billing_mode === 'annual_prepay') return 'Annual prepay';
  const plain = LINKABLE_BILLING_MODES.includes(job.billing_mode) && !COMMERCIAL.includes(String(job.property_type || '').toLowerCase());
  return plain ? null : 'Own invoice';
}

// The jobs a live invoice already bills, by any of the links an invoice has to a visit.
async function invoicedIds(conn, ids) {
  const { rows } = await conn.raw(`
    with bills as (
      select scheduled_service_id as job_id, id as invoice_id from invoices where scheduled_service_id = any(:ids::uuid[])
      union select sr.scheduled_service_id, i.id from service_records sr join invoices i on i.service_record_id = sr.id where sr.scheduled_service_id = any(:ids::uuid[])
      union select scheduled_service_id, invoice_id from visit_completion_packet_items where scheduled_service_id = any(:ids::uuid[])
      union select scheduled_service_id, invoice_id from visit_billing_dispositions where scheduled_service_id = any(:ids::uuid[])
      union select id, first_application_invoice_id from scheduled_services where id = any(:ids::uuid[]))
    select distinct b.job_id from bills b join invoices i on i.id = b.invoice_id where i.status not in ('void', 'refunded', 'canceled', 'cancelled')`, { ids });
  return new Set(rows.map((r) => String(r.job_id)));
}

function dayRows(conn, days) {
  const query = conn('scheduled_services as s')
    .join('customers as c', 'c.id', 's.customer_id')
    .leftJoin('customer_properties as p', function ownProperty() { this.on('p.id', '=', 's.property_id').andOn('p.customer_id', '=', 's.customer_id'); })
    .leftJoin('linked_day_choices as l', function sameDay() { this.on('l.scheduled_service_id', '=', 's.id').andOn('l.service_date', '=', 's.scheduled_date'); })
    .whereIn('s.scheduled_date', days)
    .whereNull('c.deleted_at')
    .where((q) => q.whereNull('s.status').orWhereNotIn('s.status', RETAINED_HISTORY_STATUSES))
    .where((q) => q.whereNull('s.reservation_expires_at').orWhereRaw('s.reservation_expires_at > NOW()'))
    .whereRaw(require('./stops-ahead').placedOrLegacySql('s'));
  require('./visit-hold').excludeHeld(query, 's');
  return query.select('s.*', 'l.linked as choice', 'c.billing_mode', 'c.per_application_fee', 'c.monthly_rate', 'c.property_type',
    conn.raw(`trim(case when s.service_address_line1 is not null then concat_ws(' ', s.service_address_line1, s.service_address_line2)
      when p.address_line1 is not null then concat_ws(' ', p.address_line1, p.address_line2)
      else concat_ws(' ', c.address_line1, c.address_line2) end) as address`),
    conn.raw('coalesce(s.payer_id, case when coalesce(s.self_pay_override, false) then null else c.payer_id end) is not null as payer'),
    conn.raw("to_char(s.window_start, 'HH24:MI') as start"), conn.raw("to_char(s.window_end, 'HH24:MI') as end"),
    conn.raw("to_char(s.scheduled_date, 'YYYY-MM-DD') as day"));
}

/** Every customer's day with two or more live jobs: [{ customerId, day, jobs, linked: Set }]. */
async function loadDays(conn, days, customerId = null) {
  const rows = await dayRows(conn, days);
  const byCustomerDay = new Map();
  for (const row of rows.filter((r) => !customerId || same(r.customer_id, customerId))) {
    const key = `${row.customer_id}|${row.day}`;
    byCustomerDay.set(key, [...(byCustomerDay.get(key) || []), row]);
  }
  const shared = [...byCustomerDay.values()].filter((jobs) => jobs.length > 1);
  if (!shared.length) return [];
  const Prepay = require('./annual-prepay-renewals');
  const invoiced = await invoicedIds(conn, shared.flat().map((j) => j.id));
  const deferredCustomerIds = await Prepay.deferredPrepayHoldCustomerIds(conn, shared.map(([j]) => j.customer_id));
  for (const job of shared.flat()) {
    const annualCovered = await Prepay.annualCoverageVerdictForPrediction(job, conn, { deferredCustomerIds });
    job.ownInvoice = ownInvoiceReason(job, invoiced.has(String(job.id)), annualCovered === true);
  }
  return shared.map((jobs) => {
    const [{ customer_id: owner, day }] = jobs;
    const others = rows.filter((r) => r.day === day && !same(r.customer_id, owner));
    return { customerId: owner, day, jobs, linked: linkedSet(jobs, others) };
  });
}

/** The ids among a schedule feed's rows that carry the small "Linked" tag. */
async function linkedVisitIds(conn, days) {
  if (!live() || !days.length) return new Set();
  const found = await loadDays(conn, [...new Set(days)]);
  return new Set(found.flatMap((d) => [...d.linked]));
}

// What closing the job would still bill: the net amount after a recorded prepayment, 0 for a free or paid one.
function jobPrice(job) {
  const billing = predictCompletionBilling({
    lane: job.billing_mode, billingMode: job.billing_mode, estimatedPrice: job.estimated_price, primaryLinePrice: job.primary_line_price,
    monthlyRate: job.monthly_rate, perApplicationFee: job.per_application_fee, isRecurring: job.is_recurring === true,
    isCallback: job.is_callback === true, serviceType: job.service_type, prepaidAmount: job.prepaid_amount, prepaidMethod: job.prepaid_method,
  });
  return ['invoice', 'auto_charge'].includes(billing.kind) ? Number(billing.amount) : 0;
}

// The opened job's day, for a caller who may read that job; null when it is not theirs or not there.
async function dayOf(req, visitId, conn) {
  if (!UUID_RE.test(String(visitId))) return null;
  const visit = await technicianCurrentVisitFilter(req, conn('scheduled_services').where({ 'scheduled_services.id': visitId }))
    .first('scheduled_services.customer_id', conn.raw("to_char(scheduled_services.scheduled_date, 'YYYY-MM-DD') as day"));
  if (!visit) return null;
  const open = live() && visit.day >= etDateString();
  const found = open ? (await loadDays(conn, [visit.day], visit.customer_id))[0] : null;
  return { found: found?.jobs.some((j) => same(j.id, visitId)) ? found : null };
}

function boxOf(req, visitId, { jobs, linked }) {
  const office = req.techRole === 'admin';
  // A technician reads their own jobs only: another technician's job is counted, never shown, and hides the total.
  const mine = jobs.filter((j) => office || same(j.technician_id, req.technicianId));
  if (mine.length < 2) return null;
  // With nothing linked yet, Link joins a job to the opened one: the opened one has nothing to join.
  const opened = jobs.find((j) => same(j.id, visitId));
  const canJoin = (job) => linked.size > 0 || (job !== opened && !opened.ownInvoice);
  const homes = new Set(mine.map((j) => j.address)).size;
  const onInvoice = mine.filter((j) => linked.has(String(j.id)));
  return {
    jobs: mine.sort((a, b) => (a.start || '99').localeCompare(b.start || '99') || String(a.id).localeCompare(String(b.id))).map((j) => ({
      id: j.id,
      start: j.start,
      title: homes > 1 ? j.address : j.service_type,
      sub: homes > 1 ? j.service_type : j.address,
      price: j.ownInvoice ? null : jobPrice(j),
      ownInvoice: j.ownInvoice,
      done: j.status === 'completed',
      linked: linked.has(String(j.id)),
      canChange: office && !j.ownInvoice && canJoin(j),
    })),
    count: linked.size,
    total: onInvoice.length === linked.size ? Math.round(onInvoice.reduce((sum, j) => sum + jobPrice(j), 0) * 100) / 100 : null,
  };
}

/** The "Same-day jobs" box: null when the visit is not the caller's, { box: null } when there is only one job that day. */
async function readBox(req, visitId, conn = db) {
  const day = await dayOf(req, visitId, conn);
  return day && { box: day.found ? boxOf(req, visitId, day.found) : null };
}

/** The office links or unlinks one job of the opened job's day. The route admits admins only. */
async function setLink(req, visitId, { jobId, linked }, conn = db) {
  if (typeof linked !== 'boolean') throw refuse(400, 'bad_choice', 'Choose Link or Unlink.');
  return conn.transaction(async (trx) => {
    const day = await dayOf(req, visitId, trx);
    if (!day) return null;
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['linked.day', `${day.found?.customerId}|${day.found?.day}`]);
    const { found } = await dayOf(req, visitId, trx);
    const byId = (id) => found?.jobs.find((j) => same(j.id, id));
    const targets = [byId(jobId)];
    const newSet = linked && !found?.linked.size;
    if (newSet) targets.push(byId(visitId));
    if (targets.some((job) => !job || job.ownInvoice)) throw refuse(409, 'not_linkable', 'This job changed. Refresh the visit.');
    // An earlier Link whose set has since ended must not pull its job into this one.
    if (newSet) await trx('linked_day_choices').whereIn('scheduled_service_id', found.jobs.map((j) => j.id)).where({ linked: true }).del();
    const chosenAt = new Date();
    await trx('linked_day_choices').insert([...new Set(targets)].map((job) => ({
      scheduled_service_id: job.id, service_date: found.day, linked, chosen_by: req.technicianId || null, chosen_at: chosenAt,
    }))).onConflict('scheduled_service_id').merge();
    return readBox(req, visitId, trx);
  });
}

module.exports = { backToBack, linkedSet, loadDays, linkedVisitIds, readBox, setLink };
