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
const { completionInvoiceAmount } = require('./billing-lane');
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
function ownInvoiceReason(row) {
  if (row.payer) return 'Billed to someone else';
  if (row.invoiced) return 'Invoiced';
  if (!LINKABLE_BILLING_MODES.includes(row.billing_mode)) return row.billing_mode === 'annual_prepay' ? 'Annual prepay' : 'Own invoice';
  return COMMERCIAL.includes(String(row.property_type || '').toLowerCase()) ? 'Own invoice' : null;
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
  return query.select('s.id', 's.customer_id', 's.technician_id', 's.route_order', 's.status', 's.service_type', 's.estimated_price',
    's.primary_line_price', 's.is_callback', 's.prepaid_method', 's.prepaid_amount', 'l.linked as choice',
    'c.billing_mode', 'c.per_application_fee', 'c.monthly_rate', 'c.property_type',
    conn.raw("coalesce(p.address_line1, c.address_line1) as address"),
    conn.raw('coalesce(s.payer_id, case when coalesce(s.self_pay_override, false) then null else c.payer_id end) is not null as payer'),
    conn.raw(`exists (select 1 from invoices i where i.scheduled_service_id = s.id and i.status not in ('void', 'refunded', 'canceled', 'cancelled')) as invoiced`),
    conn.raw("to_char(s.window_start, 'HH24:MI') as start"), conn.raw("to_char(s.window_end, 'HH24:MI') as end"),
    conn.raw("to_char(s.scheduled_date, 'YYYY-MM-DD') as day"));
}

/** Every customer's day with two or more live jobs: [{ customerId, day, jobs, linked: Set }]. */
async function loadDays(conn, days) {
  const rows = (await dayRows(conn, days)).map((row) => ({ ...row, ownInvoice: ownInvoiceReason(row) }));
  const byCustomerDay = new Map();
  for (const row of rows) {
    const key = `${row.customer_id}|${row.day}`;
    byCustomerDay.set(key, [...(byCustomerDay.get(key) || []), row]);
  }
  return [...byCustomerDay.values()].filter((jobs) => jobs.length > 1).map((jobs) => {
    const [{ customer_id: customerId, day }] = jobs;
    const others = rows.filter((r) => r.day === day && !same(r.customer_id, customerId));
    return { customerId, day, jobs, linked: linkedSet(jobs, others) };
  });
}

/** The ids among a schedule feed's rows that carry the small "Linked" tag. */
async function linkedVisitIds(conn, days) {
  if (!live() || !days.length) return new Set();
  const found = await loadDays(conn, [...new Set(days)]);
  return new Set(found.flatMap((d) => [...d.linked]));
}

function jobPrice(job) {
  if (job.prepaid_method || Number(job.prepaid_amount) > 0) return 0;
  return completionInvoiceAmount({
    estimatedPrice: job.estimated_price, isCallback: job.is_callback, perApplicationBilling: job.billing_mode === 'per_application',
    perApplicationFee: job.per_application_fee, monthlyRate: job.monthly_rate, billingMode: job.billing_mode,
    primaryLinePrice: job.primary_line_price, serviceType: job.service_type,
  });
}

// The opened job's day, for a caller who may read that job; null when it is not theirs or not there.
async function dayOf(req, visitId, conn) {
  if (!UUID_RE.test(String(visitId))) return null;
  const visit = await technicianCurrentVisitFilter(req, conn('scheduled_services').where({ 'scheduled_services.id': visitId }))
    .first('scheduled_services.customer_id', conn.raw("to_char(scheduled_services.scheduled_date, 'YYYY-MM-DD') as day"));
  if (!visit) return null;
  const open = live() && visit.day >= etDateString();
  const found = open ? (await loadDays(conn, [visit.day])).find((d) => same(d.customerId, visit.customer_id)) : null;
  return { found: found?.jobs.some((j) => same(j.id, visitId)) ? found : null };
}

function boxOf(req, visitId, { jobs, linked }) {
  // With nothing linked yet, Link joins a job to the opened one: the opened one has nothing to join.
  const opened = jobs.find((j) => same(j.id, visitId));
  const canJoin = (job) => linked.size > 0 || (job !== opened && !opened.ownInvoice);
  const homes = new Set(jobs.map((j) => j.address)).size;
  const rows = [...jobs].sort((a, b) => (a.start || '99').localeCompare(b.start || '99') || String(a.id).localeCompare(String(b.id)));
  return {
    jobs: rows.map((j) => ({
      id: j.id,
      start: j.start,
      title: homes > 1 ? j.address : j.service_type,
      sub: homes > 1 ? j.service_type : j.address,
      price: j.ownInvoice ? null : jobPrice(j),
      ownInvoice: j.ownInvoice,
      done: j.status === 'completed',
      linked: linked.has(String(j.id)),
      canChange: req.techRole === 'admin' && !j.ownInvoice && canJoin(j),
    })),
    count: linked.size,
    total: Math.round(jobs.filter((j) => linked.has(String(j.id))).reduce((sum, j) => sum + jobPrice(j), 0) * 100) / 100,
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
    if (linked && !found?.linked.size) targets.push(byId(visitId));
    if (targets.some((job) => !job || job.ownInvoice)) throw refuse(409, 'not_linkable', 'This job changed. Refresh the visit.');
    const chosenAt = new Date();
    await trx('linked_day_choices').insert([...new Set(targets)].map((job) => ({
      scheduled_service_id: job.id, service_date: found.day, linked, chosen_by: req.technicianId || null, chosen_at: chosenAt,
    }))).onConflict('scheduled_service_id').merge();
    return readBox(req, visitId, trx);
  });
}

module.exports = { backToBack, linkedSet, loadDays, linkedVisitIds, readBox, setLink };
