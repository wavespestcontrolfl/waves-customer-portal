'use strict';

/**
 * One customer's jobs on one day that share one invoice (GATE_LINKED_JOBS_ONE_INVOICE, owner 2026-12-24: "after the
 * last service is closed out, the service reports and one invoice go out"; "gaps should matter, and also we should have
 * the option of joining or linking services"). This module answers WHICH jobs those are; it holds and bills nothing.
 *
 *  - Same customer_id, same Eastern day, any technician, one home or several. Never across accounts.
 *  - Back-to-back jobs link by themselves. Another customer's live job in between, or more than an hour between one
 *    job's planned end and the next one's start, keeps them apart. Arrival time leads and route_order breaks a tie, as in
 *    first-stop-run.js, because route_order is often missing on part of a day. When the order cannot be told, they stay apart.
 *  - There is one linked set per customer and day: the longest back-to-back run (the earliest when two are as long).
 *  - The office's Link or Unlink (linked_day_choices) beats that, on the day it was given for (a job
 *    that leaves that day and comes back to it has it again). It saves an answer for
 *    every job that day, so a move or a later Link never brings back a job the office had left out.
 *  - `ownInvoice` jobs never join: they bill the way they do today.
 */
const db = require('../models/db');
const { RETAINED_HISTORY_STATUSES } = require('./visit-context/statuses');
const { predictCompletionBilling, siblingCoverageForSchedule, UNBILLED_MONEY_GAP_REASONS } = require('./billing-lane');
const { NON_CHARGEABLE_CLOSEOUT_OUTCOMES } = require('./visit-outcomes');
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

// Another customer's job on the same technician's route since that technician's last job in the run.
function otherCustomerBetween(run, next, others) {
  const prev = run.findLast((j) => j.technician_id && same(j.technician_id, next.technician_id));
  if (!prev) return false;
  return others.some((o) => same(o.technician_id, prev.technician_id) && orderOf(o, prev) >= 0 && orderOf(o, next) <= 0);
}

// The back-to-back runs of two or more linkable `jobs` (one customer's day), given the day's other customers' jobs.
function backToBackRuns(jobs, others) {
  const timed = jobs.filter((j) => j.start).sort((a, b) => a.start.localeCompare(b.start) || orderOf(a, b) || String(a.id).localeCompare(String(b.id)));
  const runs = [];
  let end = null;
  timed.forEach((job, i) => {
    const joins = i > 0 && minutes(job.start) - end <= MAX_GAP_MINUTES && !otherCustomerBetween(runs.at(-1), job, others);
    if (joins) runs.at(-1).push(job); else { runs.push([job]); end = null; }
    end = Math.max(end ?? 0, minutes(job.end || job.start));
  });
  // A job on its own invoice or left out by the office still shows the technician was with this customer; it never links.
  return runs.map((run) => run.filter((j) => !j.ownInvoice && j.choice !== false)).filter((run) => run.length > 1);
}

/** Pure: the linked set after the office's own answers. A set of one is no set. */
function linkedSet(jobs, others) {
  const runs = backToBackRuns(jobs, others);
  // Beside a set the office made, a job booked later joins only when it runs back to back with one of its jobs.
  const officeMade = jobs.some((j) => j.choice === true);
  const picked = officeMade ? runs.filter((run) => run.some((j) => j.choice === true)) : runs.sort((a, b) => b.length - a.length).slice(0, 1);
  const auto = new Set(picked.flat().map((j) => String(j.id)));
  const ids = jobs.filter((j) => !j.ownInvoice && (j.choice ?? auto.has(String(j.id)))).map((j) => String(j.id));
  return new Set(ids.length > 1 ? ids : []);
}

// Why a job bills on its own, as today: the words the box shows in place of a price, or null.
function ownInvoiceReason(job, { payer, invoiced, sibling, annualCovered }) {
  if (payer) return 'Billed to someone else';
  if (invoiced || !['none', 'review'].includes(sibling)) return 'Invoiced';
  if (annualCovered || job.billing_mode === 'annual_prepay') return 'Annual prepay';
  const plain = LINKABLE_BILLING_MODES.includes(job.billing_mode) && ![job.property_type, job.home_type].some((type) => COMMERCIAL.includes(String(type || '').toLowerCase()));
  return plain && sibling === 'none' ? null : 'Own invoice';
}

// The jobs an invoice already bills, by any of the links an invoice has to a visit. A refunded one counts: those are
// billed again by hand.
async function invoicedIds(conn, ids) {
  const { rows } = await conn.raw(`
    with bills as (
      select scheduled_service_id as job_id, id as invoice_id from invoices where scheduled_service_id = any(:ids::uuid[])
      union select sr.scheduled_service_id, i.id from service_records sr join invoices i on i.service_record_id = sr.id where sr.scheduled_service_id = any(:ids::uuid[])
      union select scheduled_service_id, invoice_id from visit_completion_packet_items where scheduled_service_id = any(:ids::uuid[])
      union select scheduled_service_id, invoice_id from visit_billing_dispositions where scheduled_service_id = any(:ids::uuid[])
      union select id, first_application_invoice_id from scheduled_services where id = any(:ids::uuid[]))
    select distinct b.job_id from bills b join invoices i on i.id = b.invoice_id where i.status not in ('void', 'canceled', 'cancelled')`, { ids });
  return new Set(rows.map((r) => String(r.job_id)));
}

// Marks each job with why it bills on its own (`ownInvoice`) and whether it was closed with nothing to bill (`free`).
async function markBilling(conn, jobs) {
  const Prepay = require('./annual-prepay-renewals');
  const ids = jobs.map((j) => j.id);
  const invoiced = await invoicedIds(conn, ids);
  const deferredCustomerIds = await Prepay.deferredPrepayHoldCustomerIds(conn, jobs.map((j) => j.customer_id));
  const { rows: free } = await conn.raw(`
    select scheduled_service_id as id from visit_billing_dispositions where scheduled_service_id = any(:ids::uuid[]) and disposition = 'intentionally_free'
    union select id from (select distinct on (scheduled_service_id) scheduled_service_id as id, structured_notes::jsonb ->> 'visitOutcome' as outcome
      from service_records where scheduled_service_id = any(:ids::uuid[]) order by scheduled_service_id, created_at desc) r
    where outcome = any(:notDone)`, { ids, notDone: [...NON_CHARGEABLE_CLOSEOUT_OUTCOMES] });
  const freeIds = new Set(free.map((r) => String(r.id)));
  for (const job of jobs) {
    const annualCovered = await Prepay.annualCoverageVerdictForPrediction(job, conn, { deferredCustomerIds });
    const { coverage } = await siblingCoverageForSchedule({ svc: job, dbConn: conn });
    const { payerId } = await require('./payer').resolveForInvoice({ database: conn, customerId: job.customer_id, scheduledServiceId: job.id, throwOnError: true });
    job.ownInvoice = ownInvoiceReason(job, { payer: payerId, invoiced: invoiced.has(String(job.id)), sibling: coverage.state, annualCovered: annualCovered === true });
    job.free = freeIds.has(String(job.id));
  }
}

function dayRows(conn, days) {
  const query = conn('scheduled_services as s')
    .leftJoin('customers as c', 'c.id', 's.customer_id') // a new caller's visit has no customer yet and is still a stop
    .leftJoin('customer_properties as p', function ownProperty() { this.on('p.id', '=', 's.property_id').andOn('p.customer_id', '=', 's.customer_id'); })
    .leftJoin('estimates as e', 'e.id', 's.source_estimate_id')
    .leftJoin('linked_day_choices as l', function sameDay() { this.on('l.scheduled_service_id', '=', 's.id').andOn('l.service_date', '=', 's.scheduled_date'); })
    .whereIn('s.scheduled_date', days)
    .whereNull('c.deleted_at')
    .where((q) => q.whereNull('s.status').orWhereNotIn('s.status', RETAINED_HISTORY_STATUSES))
    .whereNull('s.reservation_expires_at') // a slot someone is still booking online is not a stop yet
    .whereRaw(require('./stops-ahead').placedOrLegacySql('s'));
  require('./visit-hold').excludeHeld(query, 's');
  return query.select('s.*', 'l.linked as choice', 'c.billing_mode', 'c.per_application_fee', 'c.monthly_rate', 'c.property_type',
    'p.property_type as home_type',
    conn.raw(`trim(case when s.service_address_line1 is not null then concat_ws(' ', s.service_address_line1, s.service_address_line2)
      when p.address_line1 is not null then concat_ws(' ', p.address_line1, p.address_line2)
      when trim(e.address) <> '' then split_part(e.address, ',', 1)
      else concat_ws(' ', c.address_line1, c.address_line2) end) as address`),
    conn.raw("to_char(s.window_start, 'HH24:MI') as start"), conn.raw("to_char(s.window_end, 'HH24:MI') as end"),
    conn.raw("to_char(s.scheduled_date, 'YYYY-MM-DD') as day"));
}

/** Every customer's day with two or more live jobs: [{ customerId, day, jobs, linked: Set }]. */
async function loadDays(conn, days, customerId = null) {
  const rows = await dayRows(conn, days);
  const byCustomerDay = new Map();
  for (const row of rows.filter((r) => r.customer_id && (!customerId || same(r.customer_id, customerId)))) {
    const key = `${row.customer_id}|${row.day}`;
    byCustomerDay.set(key, [...(byCustomerDay.get(key) || []), row]);
  }
  const shared = [...byCustomerDay.values()].filter((jobs) => jobs.length > 1);
  if (!shared.length) return [];
  await markBilling(conn, shared.flat());
  return shared.map((jobs) => {
    const [{ customer_id: owner, day }] = jobs;
    const others = rows.filter((r) => r.day === day && !same(r.customer_id, owner));
    return { customerId: owner, day, jobs, linked: linkedSet(jobs, others) };
  });
}

/** The ids among a schedule feed's rows that carry the small "Linked" tag, today and later. */
async function linkedVisitIds(conn, days) {
  if (!live() || !days.length) return new Set();
  const found = await loadDays(conn, [...new Set(days)].filter((day) => day >= etDateString()));
  return new Set(found.flatMap((d) => [...d.linked]));
}

// What the job adds to the bill: the net amount after a recorded prepayment, 0 for a free or paid one, null with no price on file.
function jobPrice(job) {
  if (job.free) return 0;
  const billing = predictCompletionBilling({
    lane: job.billing_mode, billingMode: job.billing_mode, estimatedPrice: job.estimated_price, primaryLinePrice: job.primary_line_price,
    monthlyRate: job.monthly_rate, perApplicationFee: job.per_application_fee, isRecurring: job.is_recurring === true,
    isCallback: job.is_callback === true, serviceType: job.service_type, prepaidAmount: job.prepaid_amount, prepaidMethod: job.prepaid_method,
  });
  if (UNBILLED_MONEY_GAP_REASONS.has(billing.reason)) return null;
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

// The linked jobs' total, or null when one is not the caller's to see or has no price yet.
function totalOf(jobs, count) {
  const prices = jobs.map(jobPrice);
  if (prices.length !== count || prices.includes(null)) return null;
  return Math.round(prices.reduce((sum, price) => sum + price, 0) * 100) / 100;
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
    total: totalOf(mine.filter((j) => linked.has(String(j.id))), linked.size),
  };
}

/** The "Same-day jobs" box: null when the visit is not the caller's, { box: null } when there is only one job that day. */
async function readBox(req, visitId, conn = db) {
  const day = await dayOf(req, visitId, conn);
  return day && { box: day.found ? boxOf(req, visitId, day.found) : null };
}

// The jobs that share the invoice once `jobId` is linked or unlinked, or null when that cannot be done. With nothing
// linked yet, Link joins the job to the opened one.
function setAfter({ linked: now }, linkable, { visitId, jobId, linked }) {
  const together = new Set(now.size || !linked ? now : [visitId]);
  if (linked) together.add(jobId); else together.delete(jobId);
  const possible = linkable.includes(jobId) && [...together].every((id) => linkable.includes(id));
  if (!possible || (linked && together.size < 2)) return null;
  return together.size > 1 ? together : new Set();
}

/** The office links or unlinks one job of the opened job's day, given the linked ids its box showed (`seen`). Admins only. */
async function setLink(req, visitId, { jobId, linked, seen }, conn = db) {
  if (typeof linked !== 'boolean' || !Array.isArray(seen)) throw refuse(400, 'bad_choice', 'Choose Link or Unlink.');
  return conn.transaction(async (trx) => {
    const day = await dayOf(req, visitId, trx);
    if (!day) return null;
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['linked.day', `${day.found?.customerId}|${day.found?.day}`]);
    // Read again under the lock: the opened job may have moved to another day while the lock was awaited.
    const found = (await dayOf(req, visitId, trx))?.found;
    const linkable = (found?.jobs || []).filter((j) => !j.ownInvoice).map((j) => String(j.id));
    const asSeen = found?.day === day.found?.day && found?.linked.size === seen.length && seen.every((id) => found.linked.has(String(id)));
    const together = asSeen
      ? setAfter(found, linkable, { visitId: String(visitId).toLowerCase(), jobId: String(jobId).toLowerCase(), linked })
      : null;
    if (!together) throw refuse(409, 'not_linkable', 'These jobs changed. Check the list and try again.');
    const chosenAt = new Date();
    await trx('linked_day_choices').insert(linkable.map((id) => ({
      scheduled_service_id: id, service_date: found.day, linked: together.has(id), chosen_by: req.technicianId || null, chosen_at: chosenAt,
    }))).onConflict('scheduled_service_id').merge();
    return readBox(req, visitId, trx);
  });
}

module.exports = { linkedSet, loadDays, linkedVisitIds, readBox, setLink };
