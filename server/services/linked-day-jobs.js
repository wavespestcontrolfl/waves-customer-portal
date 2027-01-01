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
 *  - The office's Link or Unlink (linked_day_choices) beats that. It saves an answer for every job that day, so a move or a
 *    later Link never brings back a job the office had left out. Which answers hold after a move: linked-visit.js.
 *  - Which jobs are one VISIT (moves, cancels, arrival) is the wider question linked-visit.js answers; the box shows both.
 *  - `ownInvoice` jobs never join: they bill the way they do today.
 *  - Once a day's group is on its way out (linked_day_groups, linked-day-release.js), the set is what went out and is
 *    locked; a job finished later that day bills on its own.
 */
const { randomUUID } = require('node:crypto');
const db = require('../models/db');
const { isCreditableInspectionProfile } = require('./inspection-credit');
const { isAlwaysFreeServiceType } = require('./no-cost-visit-types');
const logger = require('./logger');
const { RETAINED_HISTORY_STATUSES } = require('./visit-context/statuses');
const { predictCompletionBilling, siblingCoverageForSchedule, UNBILLED_MONEY_GAP_REASONS } = require('./billing-lane');
const { NON_CHARGEABLE_CLOSEOUT_OUTCOMES } = require('./visit-outcomes');
const { technicianCurrentVisitFilter } = require('./technician-visit-scope');
const { occupancyBlockFor } = require('./scheduling/window-rules');
const { parseEstimateAddress } = require('./estimate-property-linkage');
const { applyInvoiceAnswers, visitsOf, visitWith } = require('./linked-visit');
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
  const officeMade = jobs.some((j) => j.choice === true && !j.ownInvoice);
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

// Money tied to one job that only that job's own close-out settles: a plan fee in place of a price, a part payment, a setup fee, a card hold, a one-time
// card consent (given or still being given), a retention credit, an estimate deposit, a proposal billed on its own terms, or a paid inspection, whose credit is printed on its own receipt.
async function carriesOwnMoney(conn, job) {
  // A job with no price of its own would bill the customer's one plan fee: two of them on one invoice would bill it twice.
  if (jobPrice(job) > 0 && (Number(job.prepaid_amount) > 0 || job.estimated_price == null
    || isCreditableInspectionProfile(await require('./service-completion-profiles').resolveCompletionProfileForScheduledService(job, conn, { strict: true })))) return true;
  // The office asked for an invoice on a visit that is free by its kind (a callback): its own close-out bills it.
  if (job.create_invoice_on_complete && Number(job.estimated_price) > 0 && (job.is_callback || isAlwaysFreeServiceType(job.service_type))) return true;
  const { rows: [found] } = await conn.raw(`
    select exists (select 1 from scheduled_services where id = coalesce(:parent::uuid, :id::uuid) and coalesce(pending_setup_fee, 0) <> 0)
      or exists (select 1 from estimate_card_holds where scheduled_service_id = :id and status not in ('released', 'cancelled', 'failed'))
      or (:oneTime::boolean and exists (select 1 from appointment_card_requests where scheduled_service_id = :id and status not in ('released', 'cancelled', 'waived')))
      or exists (select 1 from retention_offers where customer_id = :customer and status = 'granted') as held`,
  { id: job.id, parent: job.recurring_parent_id, customer: job.customer_id, oneTime: !(job.is_recurring || job.recurring_parent_id) });
  if (found.held) return true;
  // A yearly termite plan's station setup is stamped only while its own close-out runs, so nothing above sees it yet.
  if (await require('./termite-station-setup').setupOwedAtVisit(conn, job)) return true;
  if (!job.source_estimate_id) return false;
  if (await require('./estimate-deposits').pendingDepositCredit(job.source_estimate_id, conn)) return true;
  const estimate = await conn('estimates').where({ id: job.source_estimate_id }).first('id', 'status', 'bill_by_invoice', 'estimate_data');
  if (require('./bill-by-invoice').wonAuthoredProposal(estimate)) return true;
  const fee = await require('./setup-fee-obligation').findUnmintedSetupFeeObligation({
    sourceEstimateId: job.source_estimate_id, customerId: job.customer_id, excludeScheduledServiceId: job.id, visitPlanRow: job,
  }, conn);
  return fee.owed === true;
}

// The jobs an invoice already bills, by the links an invoice has to a visit (a combined first-application invoice is
// siblingCoverageForSchedule's to judge). A refunded one counts: those are
// billed again by hand.
async function invoicedIds(conn, ids) {
  const { rows } = await conn.raw(`
    with bills as (
      select scheduled_service_id as job_id, id as invoice_id from invoices where scheduled_service_id = any(:ids::uuid[])
      union select sr.scheduled_service_id, i.id from service_records sr join invoices i on i.service_record_id = sr.id where sr.scheduled_service_id = any(:ids::uuid[])
      union select scheduled_service_id, invoice_id from visit_completion_packet_items where scheduled_service_id = any(:ids::uuid[])
      union select scheduled_service_id, invoice_id from visit_billing_dispositions where scheduled_service_id = any(:ids::uuid[]))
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
  const payers = await require('./payer').payerIdsForVisits(conn, ids);
  for (const job of jobs) {
    const annualCovered = await Prepay.annualCoverageVerdictForPrediction(job, conn, { deferredCustomerIds });
    const { coverage } = await siblingCoverageForSchedule({ svc: job, dbConn: conn });
    job.free = freeIds.has(String(job.id));
    job.ownInvoice = ownInvoiceReason(job, { payer: payers.get(String(job.id)), invoiced: invoiced.has(String(job.id)), sibling: coverage.state, annualCovered: annualCovered === true })
      || (await carriesOwnMoney(conn, job) ? 'Own invoice' : null);
  }
}

// Which home a visit is at, for the staff's box and the customer's list alike: its own address, else the one on its
// estimate, else the customer's. The columns need s (visit), p (its property), e (its estimate) and c (customer) joined.
const homeColumns = (conn) => [
  conn.raw(`case when s.service_address_line1 is not null then concat_ws(' ', s.service_address_line1, s.service_address_line2)
    when p.address_line1 is not null then concat_ws(' ', p.address_line1, p.address_line2) end as own_address`),
  'e.address as estimate_address', conn.raw("concat_ws(' ', c.address_line1, c.address_line2) as main_address"),
];
function homeAddress({ own_address: own, estimate_address: quoted, main_address: main }) {
  const parsed = own ? null : parseEstimateAddress(quoted);
  return (own || (parsed && [parsed.address_line1, parsed.address_line2].filter(Boolean).join(' ')) || main || '').trim();
}

function dayRows(conn, days) {
  const query = conn('scheduled_services as s')
    .leftJoin('customers as c', 'c.id', 's.customer_id') // a new caller's visit has no customer yet and is still a stop
    .leftJoin('customer_properties as p', function ownProperty() { this.on('p.id', '=', 's.property_id').andOn('p.customer_id', '=', 's.customer_id'); })
    .leftJoin('estimates as e', 'e.id', 's.source_estimate_id')
    .leftJoin('linked_day_jobs as h', 'h.scheduled_service_id', 's.id')
    .leftJoin('service_records as hr', 'hr.id', 'h.service_record_id')
    .leftJoin('stop_text_holds as t', 't.scheduled_service_id', 's.id')
    .leftJoin('linked_day_groups as g', function thatDay() { this.on('g.customer_id', '=', 's.customer_id').andOn('g.service_date', '=', 's.scheduled_date'); })
    .leftJoin('linked_day_choices as l', 'l.scheduled_service_id', 's.id')
    .whereIn('s.scheduled_date', days)
    .whereNull('c.deleted_at')
    .where((q) => q.whereNull('s.status').orWhereNotIn('s.status', RETAINED_HISTORY_STATUSES))
    .whereNull('s.reservation_expires_at') // a slot someone is still booking online is not a stop yet
    .whereRaw(require('./stops-ahead').placedOrLegacySql('s'));
  require('./visit-hold').excludeHeld(query, 's');
  return query.select('s.*', 'l.linked as said_invoice', 'l.unlinked', 'l.visit_group', 'l.chosen_by as said_by', 'l.chosen_at as said_at', conn.raw('l.service_date = s.scheduled_date as said_here'), 'h.state as hold_state', 'g.send_requested_at', 'c.first_name', 'c.last_name', 'c.autopay_enabled', 'h.amount as billed_amount', 'g.status as group_status', 'c.billing_mode', 'c.per_application_fee', 'c.monthly_rate', 'c.property_type',
    'p.property_type as home_type',
    conn.raw('(h.submission is not null or t.scheduled_service_id is not null) as unsent'), conn.raw('(t.scheduled_service_id is not null and t.send_requested_at is null and s.status = \'completed\') as text_waits'), conn.raw("h.submission #>> '{body,sendCompletionSms}' = 'true' as text_asked"), conn.raw("(hr.structured_notes::jsonb #>> '{completionPricing,amountCents}')::numeric as reviewed_cents"),
    ...homeColumns(conn),
    conn.raw("to_char(s.scheduled_date, 'YYYY-MM-DD') as day"));
}

const onSharedBill = (job) => ['releasing', 'billed', 'sent'].includes(job.hold_state);

// One customer's day. `billsAlone` is why a job bills on its own judged now; `ownInvoice` is what the box says, which
// for a job already on the shared bill is nothing.
function dayFrom(unsorted, others) {
  const jobs = [...unsorted].sort((a, b) => (a.start || '99').localeCompare(b.start || '99') || String(a.id).localeCompare(String(b.id)));
  const [{ customer_id: customerId, day, group_status: status }] = jobs;
  const locked = Boolean(status) && status !== 'open';
  for (const job of jobs) {
    job.billsAlone = job.ownInvoice;
    // Finished without being held: it already went out by itself.
    if (job.status === 'completed' && job.hold_state !== 'held') job.ownInvoice = onSharedBill(job) ? null : job.ownInvoice || 'Own invoice';
  }
  applyInvoiceAnswers(jobs);
  // With linking off, a day open only for a waiting finish text (stop-text-hold.js) links nothing new.
  const links = live() || jobs.some((job) => job.hold_state);
  const auto = links ? linkedSet(jobs, others) : new Set();
  const linked = locked ? new Set(jobs.filter(onSharedBill).map((j) => String(j.id))) : auto;
  return { customerId, day, jobs, linked, visits: links ? visitsOf(jobs, linked) : [], locked };
}

// Sharing an invoice can only add a job to a visit: with every job of the day in one already, what each bills changes nothing.
function oneVisitAlready(jobs) {
  const free = jobs.filter((job) => !job.unlinked);
  return free.length < 2 || visitsOf(free, new Set())[0]?.size === free.length;
}

/**
 * Every customer's day with two or more live jobs, or one still held: [{ customerId, day, jobs, linked: Set, visits: [Set], locked }].
 * `visitsOnly`: the caller reads `visits` and `jobs` as booked, never what a job bills (`linked`, `ownInvoice`, `free`): that is then
 * read only for a day where it can change the visits.
 */
async function loadDays(conn, days, customerId = null, { visitsOnly = false } = {}) {
  const rows = (await dayRows(conn, days)).map((row) => Object.assign(row, { start: null, end: null, address: homeAddress(row) }, occupancyBlockFor(row)));
  const byCustomerDay = new Map();
  for (const row of rows.filter((r) => r.customer_id && (!customerId || same(r.customer_id, customerId)))) {
    const key = `${row.customer_id}|${row.day}`;
    byCustomerDay.set(key, [...(byCustomerDay.get(key) || []), row]);
  }
  // One finished job can be all that is left of a group that still waits.
  const shared = [...byCustomerDay.values()].filter((jobs) => jobs.length > 1 || jobs[0].unsent);
  if (!shared.length) return [];
  const billed = visitsOnly ? shared.filter((jobs) => !oneVisitAlready(jobs)) : shared;
  if (billed.length) await markBilling(conn, billed.flat());
  return shared.map((jobs) => dayFrom(jobs, rows.filter((r) => r.day === jobs[0].day && !same(r.customer_id, jobs[0].customer_id))));
}

/** The jobs among a schedule feed's rows that carry the small "Linked" tag, today and later: id -> its visit, or null (one invoice only). */
async function linkedVisitIds(conn, days) {
  if (!live() || !days.length) return new Map();
  const found = await loadDays(conn, [...new Set(days)].filter((day) => day >= etDateString()));
  return new Map(found.flatMap((d) => [
    ...[...d.linked].map((id) => [id, null]),
    ...d.visits.flatMap((visit) => [...visit].map((id) => [id, [...visit].sort()[0]])),
  ]));
}

// What the job adds to the bill: the net amount after a recorded prepayment, 0 for a free or paid one, null with no price on file.
function jobPrice(job) {
  if (['billed', 'sent'].includes(job.hold_state)) return Number(job.billed_amount) || 0;
  if (job.free) return 0;
  const billing = predictCompletionBilling({
    lane: job.billing_mode, billingMode: job.billing_mode, estimatedPrice: job.estimated_price, primaryLinePrice: job.primary_line_price,
    monthlyRate: job.monthly_rate, perApplicationFee: job.per_application_fee, isRecurring: job.is_recurring === true,
    isCallback: job.is_callback === true, serviceType: job.service_type, prepaidAmount: job.prepaid_amount, prepaidMethod: job.prepaid_method,
  });
  if (UNBILLED_MONEY_GAP_REASONS.has(billing.reason)) return null;
  return ['invoice', 'auto_charge'].includes(billing.kind) ? Number(billing.amount) : 0;
}

// Its price was reviewed when it was closed and edited since: its own close-out decides, as for an ordinary job.
const repriced = (job) => job.reviewed_cents != null && Number(job.reviewed_cents) !== Math.round(Number(job.estimated_price) * 100);

/** What a waiting job goes out at: the price reviewed at its close wins over a later edit. Null when only its own close-out knows (a setup fee, no price). */
const sendPrice = (job) => (job.billsAlone ? null : jobPrice(repriced(job) ? { ...job, estimated_price: Number(job.reviewed_cents) / 100 } : job));

// Whether jobs of that day can still be linked or unlinked.
const canLinkOn = (day) => live() && day >= etDateString();

/** Whether Auto Pay would charge this customer now. Throws when that cannot be read. */
async function autopayOf(conn, customerId) {
  const customer = await conn('customers').where({ id: customerId }).first();
  return { customer, autopay: await require('./autopay-eligibility').customerOnAutopay(customer, { db: conn, failClosed: true }) };
}

// The opened job's day, for a caller who may read that job; null when it is not theirs or not there.
async function dayOf(req, visitId, conn) {
  if (!UUID_RE.test(String(visitId))) return null;
  const visit = await technicianCurrentVisitFilter(req, conn('scheduled_services').where({ 'scheduled_services.id': visitId }))
    .first('scheduled_services.customer_id', conn.raw("to_char(scheduled_services.scheduled_date, 'YYYY-MM-DD') as day"));
  if (!visit) return null;
  // A day that is over, or any day with the gate off, shows only while a finished job on it still waits to go out.
  const open = canLinkOn(visit.day) || await conn('linked_day_jobs as j').join('linked_day_groups as g', 'g.id', 'j.group_id')
    .where({ 'g.customer_id': visit.customer_id, 'g.service_date': visit.day }).whereNotNull('j.submission').first('g.id')
    || await conn('stop_text_holds as t').join('scheduled_services as s', 's.id', 't.scheduled_service_id')
      .where({ 's.customer_id': visit.customer_id, 's.scheduled_date': visit.day }).first('s.id');
  const found = open ? (await loadDays(conn, [visit.day], visit.customer_id))[0] : null;
  if (!found?.jobs.some((j) => same(j.id, visitId))) return { found: null };
  const { customer, autopay } = await autopayOf(conn, visit.customer_id);
  const prefs = await conn('notification_prefs').where({ customer_id: visit.customer_id }).first() || {};
  return { found: {
    ...found, autopay,
    texts: Boolean(customer.phone) && prefs.sms_enabled !== false && prefs.service_completed !== false,
  } };
}

// The linked jobs' total, or null when one is not the caller's to see or has no price yet.
function totalOf(jobs, count, priceOf = jobPrice) {
  const prices = jobs.map(priceOf);
  if (prices.length !== count || prices.includes(null)) return null;
  return Math.round(prices.reduce((sum, price) => sum + price, 0) * 100) / 100;
}

// What the office's box showed, prices and Auto Pay included: a tap on a list that has changed since is refused.
// Whether Send bills is part of it: a yes to only the finish text is never a yes to an invoice.
const stampOf = ({ day, jobs, linked, visits, autopay, texts }, bills) => [day, autopay, texts, bills, ...jobs.map((j) => `${j.id}:${j.start}:${linked.has(String(j.id))}:${[...visitWith({ visits }, j.id) || []].sort()}:${Boolean(j.ownInvoice)}:${j.hold_state === 'held'}:${j.status === 'completed'}:${jobPrice(j)}:${j.text_waits}`).sort()].join('|');

const isLocked = ({ locked, jobs }) => locked || jobs.some((j) => j.send_requested_at);
const namesOf = (jobs, homes) => jobs.map((j) => (homes > 1 ? j.address : j.service_type));

// What the office's Send would do now, in the facts its question shows; null when there is nothing to send by hand:
// no finished job waits, or every linked job is finished and they go out by themselves in a moment.
function sendOf(found, homes) {
  const { jobs, linked } = found;
  const waiting = jobs.filter((j) => j.hold_state === 'held' && j.status === 'completed');
  const left = jobs.filter((j) => linked.has(String(j.id)) && j.status !== 'completed');
  if (isLocked(found) || !waiting.length || (!left.length && found.day >= etDateString())) return null;
  // A free or prepaid job is on no invoice; one no longer linked, or repriced since its close, makes its own.
  const owes = (j) => sendPrice(j) !== 0;
  const alone = waiting.filter((j) => owes(j) && (!linked.has(String(j.id)) || repriced(j)));
  const shared = waiting.filter((j) => linked.has(String(j.id)) && !alone.includes(j));
  const bills = [...alone.map((j) => [j]), ...(shared.some(owes) ? [shared] : [])];
  return {
    jobs: namesOf(waiting, homes),
    left: namesOf(left, homes),
    invoices: bills.length,
    total: totalOf(waiting, waiting.length, sendPrice),
    to: [jobs[0].first_name, jobs[0].last_name].filter(Boolean).join(' '),
    autopay: found.autopay && bills.length > 0,
    // The invoices no text will carry: they stay drafts (linked-day-alerts.js reportUnsentInvoice). One text asked for by any job on a shared one, a free one too, is enough.
    drafts: bills.filter((bill) => !(found.texts && bill.some((j) => j.text_asked))).length,
  };
}

// Finished and gone out by itself: nothing about it can be linked any more.
const wentOut = (job) => job.status === 'completed' && job.hold_state !== 'held';
const isLinked = (found, id) => found.linked.has(String(id)) || Boolean(visitWith(found, id));

// What the opened job's own Link joins: the jobs on the day's invoice, else its first visit with an open job.
const linkedAlready = ({ jobs, locked, linked, visits }) => (linked.size && !locked ? linked
  : visits.find((visit) => jobs.some((j) => visit.has(String(j.id)) && !wentOut(j))));

// Can `job` be linked to the opened one? Not to itself, nor to one that went out.
const joinsOpened = (found, job, visitId) => !same(job.id, visitId)
  && !found.jobs.some((j) => same(j.id, visitId) && (wentOut(j) || (found.locked && found.linked.has(String(j.id)))));

// May the office link or unlink `job` in the box of `visitId`? With nothing linked yet, Link joins a job to the opened one:
// the opened one has nothing to join. Once the shared invoice is out, only the visits of the jobs that are not on it can change.
function canChange(found, job, visitId) {
  if (!canLinkOn(found.day) || wentOut(job)) return false;
  if (isLocked(found) && (!found.locked || found.linked.has(String(job.id)))) return false;
  if (isLinked(found, job.id) || joinsOpened(found, job, visitId)) return true;
  if (same(job.id, visitId)) return Boolean(linkedAlready(found));
  return !found.locked && found.linked.size > 0 && !job.ownInvoice; // onto the day's invoice, from a job that went out
}

// The opened job's visit (else the first one with a job of `mine`, those the box shows) when the invoice line does not already say it: how many jobs, and how they bill.
function visitLine(found, visitId, mine) {
  const visit = visitWith(found, visitId) || found.visits.find((one) => mine.some((j) => one.has(String(j.id))));
  if (!visit || (visit.size === found.linked.size && [...visit].every((id) => found.linked.has(id)))) return null;
  const jobs = found.jobs.filter((j) => visit.has(String(j.id)));
  const alone = jobs.every((j) => !found.linked.has(String(j.id)));
  return { count: visit.size, bills: jobs.every((j) => j.ownInvoice === 'Annual prepay') ? 'Prepaid' : (alone && 'Billed separately') || null };
}

// The finish texts that wait for another job at the stop (stop-text-hold.js), when no bill waits with them. Null while
// nothing there is open today: they go out by themselves in a moment.
function textSendOf({ jobs, day }, homes) {
  const waiting = jobs.filter((j) => j.text_waits);
  const left = jobs.filter((j) => j.status !== 'completed' && waiting.some((w) => same(w.property_id, j.property_id) && same(w.technician_id, j.technician_id)));
  if (!waiting.length || (!left.length && day >= etDateString())) return null;
  return { textOnly: true, jobs: namesOf(waiting, homes), left: namesOf(left, homes), to: [jobs[0].first_name, jobs[0].last_name].filter(Boolean).join(' ') };
}

function boxOf(req, visitId, found) {
  const { jobs, linked } = found;
  const office = req.techRole === 'admin';
  // A technician reads their own jobs only: another technician's job is counted, never shown, and hides the total.
  const mine = jobs.filter((j) => office || same(j.technician_id, req.technicianId));
  const homes = new Set(mine.map((j) => j.address)).size;
  const send = office ? sendOf(found, homes) || textSendOf(found, homes) : null;
  if (mine.length < 2 && !send) return null;
  return {
    jobs: mine.map((j) => ({
      id: j.id,
      start: j.start,
      title: homes > 1 ? j.address : j.service_type,
      sub: homes > 1 ? j.service_type : j.address,
      price: j.ownInvoice ? null : jobPrice(j),
      ownInvoice: j.ownInvoice,
      done: j.status === 'completed',
      linked: isLinked(found, j.id),
      sharesInvoice: linked.has(String(j.id)),
      canChange: office && canChange(found, j, visitId),
    })),
    count: linked.size,
    visit: visitLine(found, visitId, mine),
    total: totalOf(mine.filter((j) => linked.has(String(j.id))), linked.size),
    ...(office ? { stamp: stampOf(found, Boolean(sendOf(found, homes))), send } : {}),
  };
}

/** The "Same-day jobs" box: null when the visit is not the caller's, { box: null } when there is only one job that day and none was left behind (`behind`). */
async function readBox(req, visitId, conn = db) {
  const day = await dayOf(req, visitId, conn);
  if (!day) return null;
  const box = day.found ? boxOf(req, visitId, day.found) : null;
  const behind = await require('./linked-left-behind').behindRows(req, visitId, conn);
  return { box: behind.length ? { jobs: [], count: 0, ...box, behind } : box };
}

// The jobs that share the invoice once `jobId` is linked or unlinked, or null when that cannot be done. With nothing
// linked yet, Link joins the job to the opened one; an open one that bills on its own takes it into its visit, on no invoice.
function setAfter({ jobs, locked, linked: now }, linkable, { visitId, jobId, linked }) {
  if (locked || (linked && jobId !== visitId && jobs.some((j) => same(j.id, visitId) && j.ownInvoice && !wentOut(j)))) return null;
  const together = new Set(now.size || !linked ? now : [visitId]);
  if (linked) together.add(jobId); else together.delete(jobId);
  const possible = linkable.includes(jobId) && [...together].every((id) => linkable.includes(id));
  if (!possible || (linked && together.size < 2)) return null;
  return together.size > 1 ? together : new Set();
}

// The jobs that are one visit once `jobId` is linked: it joins the opened job's visit. Who is on the invoice does not matter:
// two homes that only share one stay two visits. The opened job's own Link, or one from a job that went out, joins the jobs
// of the invoice (`invoice`, or null when it changes no invoice), else what is linked that day.
function visitAfter(found, { visitId, jobId, invoice }) {
  const joined = [jobId, ...(joinsOpened(found, { id: jobId }, visitId) ? [visitId] : invoice || linkedAlready(found))];
  // Each one brings along what it is linked with, a finished job too: it stays in the visit, and only its group id is written.
  return new Set(joined.flatMap((id) => [...(visitWith(found, id) || [id])]));
}

// The jobs the office's tap answers for: [{ id, linked, unlinked, visit_group, billed }]. `billed`: the tap also settled its
// place on the invoice. A job the tap does not touch is not here: its saved answer, and when it was given, stay as they are.
function answersAfter(found, tap) {
  const { jobId, linked } = tap;
  const linkable = found.jobs.filter((j) => !j.ownInvoice).map((j) => String(j.id));
  // An Unlink of a job that shares no invoice changes nobody's place on one.
  const invoice = linked || found.linked.has(jobId) ? setAfter(found, linkable, tap) : null;
  const visit = linked ? visitAfter(found, { ...tap, invoice }) : new Set();
  // A hand-made visit that grows keeps its id: one of its jobs may be on another day.
  const group = found.jobs.find((job) => visit.has(String(job.id)) && job.visit_group)?.visit_group || randomUUID();
  // The office's own answer for another day, for a partner that is still there, and not about today's invoice.
  const waits = (job, id) => job.choice == null && job.said_by && job.said_invoice != null && !found.linked.has(id) && !invoice.has(id);
  return found.jobs.map((job) => {
    const id = String(job.id);
    if (id === jobId && !linked) return { id, linked: false, unlinked: true, visit_group: null, billed: true };
    const joins = visit.has(id);
    const billed = Boolean(invoice) && linkable.includes(id) && !waits(job, id);
    if (!billed && !joins) return null;
    // Linked again: an earlier Unlink is over. Off the invoice it stays, unless this tap put it there.
    return { id, linked: billed ? invoice.has(id) : (job.unlinked ? false : null), unlinked: job.unlinked === true && !joins, visit_group: joins ? group : job.visit_group, billed: billed || job.unlinked === true };
  }).filter(Boolean);
}

/** Links, unlinks and releases of one customer's day take turns. */
const lockDay = (trx, customerId, day) => trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['linked.day', `${customerId}|${day}`]);

const CHANGED = 'These jobs changed. Check the list and try again.';
const alreadySent = () => refuse(409, 'already_sent', 'These jobs were already sent.');

// One change by the office to the opened job's day: under the day's lock, on the day its box showed (`stamp`). Answers
// the box as it is after `change`, or null when the visit is not there.
const officeChange = (req, visitId, stamp, conn, change, { sending = false } = {}) => conn.transaction(async (trx) => {
  const day = await dayOf(req, visitId, trx);
  if (!day) return null;
  const before = day.found;
  if (!before) throw refuse(409, 'jobs_changed', CHANGED);
  await lockDay(trx, before.customerId, before.day);
  // A close-out saving its hold right now is on the list read below, or finds the group sent and goes out by itself (linked-day-hold.js).
  if (sending) await trx('linked_day_groups').where({ customer_id: before.customerId, service_date: before.day }).forUpdate().first('id');
  // Read again under the lock: the opened job may have moved to another day while the lock was awaited.
  const found = (await dayOf(req, visitId, trx))?.found;
  // The invoice that went out is another job's: a finish text still waiting can go.
  if (sending && found && isLocked(found) && !textSendOf(found, 1)) throw alreadySent();
  if (found?.day !== before.day || stampOf(found, Boolean(sendOf(found, 1))) !== stamp) throw !sending && found && isLocked(found) ? alreadySent() : refuse(409, 'jobs_changed', CHANGED);
  await change(trx, found);
  return readBox(req, visitId, trx);
});

/** The office links or unlinks one job of the opened job's day, given the `stamp` its box carried. Admins only. */
async function setLink(req, visitId, { jobId, linked, stamp }, conn = db) {
  if (typeof linked !== 'boolean' || typeof stamp !== 'string') throw refuse(400, 'bad_choice', 'Choose Link or Unlink.');
  return officeChange(req, visitId, stamp, conn, async (trx, found) => {
    const tap = { visitId: String(visitId).toLowerCase(), jobId: String(jobId).toLowerCase(), linked };
    const job = found.jobs.find((j) => same(j.id, tap.jobId));
    if (!job || !canChange(found, job, tap.visitId)) throw isLocked(found) ? alreadySent() : refuse(409, 'not_linkable', CHANGED);
    // One moment for the whole tap: it is how linked-visit.js knows, after a move, which answers were given together.
    const said = { service_date: found.day, chosen_by: req.technicianId || null, chosen_at: new Date() };
    const answers = answersAfter(found, tap);
    // Two hand-made visits became one: their jobs on other days come along.
    const { visit_group: group } = answers.find((one) => one.id === tap.jobId) || {};
    const merged = found.jobs.filter((one) => one.visit_group && one.visit_group !== group && answers.some((a) => a.id === String(one.id) && a.visit_group === group));
    if (group && merged.length) await trx('linked_day_choices').whereIn('visit_group', merged.map((one) => one.visit_group)).update({ visit_group: group });
    const save = (billed) => answers.filter((job) => job.billed === billed)
      .map(({ id, linked: onInvoice, unlinked, visit_group }) => ({ scheduled_service_id: id, linked: onInvoice, unlinked, visit_group, ...said }));
    const insert = (rows, columns) => rows.length && trx('linked_day_choices').insert(rows).onConflict('scheduled_service_id').merge(columns);
    await insert(save(true));
    await insert(save(false), ['unlinked', 'visit_group']);
  });
}

/**
 * The office's Send: the finished jobs go out now and a linked job still open bills later by itself. Admins only. It only
 * records the request; linked-day-release.js bills and sends within seconds, and tries again if that fails.
 */
async function requestSend(req, visitId, { stamp }, conn = db) {
  if (typeof stamp !== 'string') throw refuse(400, 'bad_request', CHANGED);
  return officeChange(req, visitId, stamp, conn, async (trx, found) => {
    const now = new Date();
    if (!sendOf(found, 1)) {
      if (!textSendOf(found, 1)) throw refuse(409, 'nothing_to_send', CHANGED);
      await trx('stop_text_holds').whereIn('scheduled_service_id', found.jobs.filter((j) => j.text_waits).map((j) => j.id))
        .update({ send_requested_at: now, send_requested_by: req.technicianId || null, next_check_at: now, updated_at: now });
      return;
    }
    // The prices and the Auto Pay answer the office said yes to: linked-day-release.js asks again when one is not the same by then.
    for (const job of found.jobs.filter((j) => j.hold_state === 'held')) {
      await trx('linked_day_jobs').where({ scheduled_service_id: job.id })
        .update({ amount: sendPrice(job), submission: trx.raw('submission || ?::jsonb', [JSON.stringify({ saidAutopay: found.autopay })]) });
    }
    await trx('linked_day_groups').where({ customer_id: found.customerId, service_date: found.day, status: 'open' })
      .update({ send_requested_at: now, send_requested_by: req.technicianId || null, next_check_at: now, updated_at: now });
  }, { sending: true });
}

/** SQL: this visit's finished job waits to go out with its linked jobs. For two days only: after that it is overdue. */
const waitingSql = (alias) => `EXISTS (SELECT 1 FROM linked_day_jobs ldj JOIN linked_day_groups ldg ON ldg.id = ldj.group_id
  WHERE ldj.scheduled_service_id = ${alias}.id AND ldj.state <> 'sent' AND ldj.submission IS NOT NULL
    AND ldg.service_date >= (now() AT TIME ZONE 'America/New_York')::date - 1)`;

/** The same for one visit, whatever its age. */
const isWaiting = async (scheduledServiceId, conn = db) => Boolean(await conn('linked_day_jobs')
  .where({ scheduled_service_id: scheduledServiceId }).whereNot({ state: 'sent' }).whereNotNull('submission').first('group_id'));

/** Under the mint lock: a job waiting for its linked jobs, or on their shared invoice until it is sent, gets no invoice of its own. */
async function assertNotHeld(trx, scheduledServiceId) {
  if (!await trx('linked_day_jobs').where({ scheduled_service_id: scheduledServiceId })
    .where((q) => q.where({ state: 'held' }).orWhere((on) => on.where({ state: 'billed' }).whereNotNull('invoice_id'))).first('group_id')) return;
  throw refuse(409, 'held_with_linked_jobs', 'This job waits for one invoice with the customer\'s other jobs that day. Unlink it to bill it alone.');
}

// Every job on a shared invoice, and whether it is still owed there: not reopened, paid ahead, made free or voided off
// it since the invoice was made. Who pays for it is assertSharedBill's to ask.
async function billedJobs(conn, invoiceId, lock = '') {
  const { rows } = await conn.raw(`
    select s.id, (s.status = 'completed' and s.customer_id = i.customer_id and s.is_callback is not true and s.prepaid_at is null
        and coalesce(s.prepaid_amount, 0) <= 0 and i.status not in ('void', 'canceled', 'cancelled')
        and (d.invoice_id is not distinct from i.id or (d.id is null and s.id = i.scheduled_service_id))) is true as owed
    from linked_day_jobs j join invoices i on i.id = j.invoice_id join scheduled_services s on s.id = j.scheduled_service_id
      left join visit_billing_dispositions d on d.scheduled_service_id = s.id
    where j.invoice_id = ? order by s.id ${lock}`, [invoiceId]);
  return rows;
}

/** Until the customer has the invoice: does one of its jobs cost less today than the invoice asks (a new price, now a free visit), or carry money of its own by now (a deposit, a card being saved)? */
async function moneyChanged(trx, dayKey, customerId, jobs) {
  const [day] = await loadDays(trx, [dayKey], customerId);
  for (const { id } of jobs) {
    const billed = day?.jobs.find((one) => same(one.id, id));
    const job = { ...billed, hold_state: null };
    if (!billed || Number(jobPrice(job)) < Number(billed.billed_amount) - 0.005 || await carriesOwnMoney(trx, job)) return true;
  }
  return false;
}

/**
 * Before any automatic charge or account credit, inside its transaction: locks every job on a shared invoice and refuses
 * when one is no longer owed on it. An ordinary invoice has no such job.
 */
async function assertSharedBill(trx, invoice) {
  const group = invoice.id && await trx('linked_day_jobs as j').join('linked_day_groups as g', 'g.id', 'j.group_id').where({ 'j.invoice_id': invoice.id })
    .first('g.status', trx.raw("to_char(g.service_date, 'YYYY-MM-DD') as day"));
  if (!group) return;
  // A deposit taken for any of the jobs is settled before money moves, as for the one job of an ordinary invoice.
  const { assertInvoiceDepositSettlementReady } = require('./estimate-deposits');
  for (const job of await billedJobs(trx, invoice.id)) await assertInvoiceDepositSettlementReady(trx, { id: invoice.id, customer_id: invoice.customer_id, scheduled_service_id: job.id });
  // The customer first, then the jobs: a payer can be set on either.
  await trx('customers').where({ id: invoice.customer_id }).forUpdate().first('id');
  const jobs = await billedJobs(trx, invoice.id, 'for update of s');
  const payers = [];
  for (const job of jobs) payers.push((await require('./payer').resolveForInvoice({ database: trx, customerId: invoice.customer_id, scheduledServiceId: job.id, throwOnError: true })).payerId);
  if (payers.some(Boolean) || jobs.some((job) => !job.owed) || (group.status !== 'sent' && await moneyChanged(trx, group.day, invoice.customer_id, jobs))) throw refuse(409, 'shared_bill_changed', 'A job on this invoice was changed after the invoice was made. Void it, and the jobs are billed again as they are now.');
  for (const job of jobs) await require('./call-billing-payer-guard').assertSelfPayVisitNotBillingHeld(trx, job.id, false, logger);
}

/**
 * What the invoice bills for the customer's other linked jobs, each at its own accepted price as frozen when the
 * invoice was made. The accepted-price cap of the job the invoice belongs to is that much higher. Nothing once a job on
 * it has changed, and never on a card saved for one appointment (`oneCardOneJob`): that consent is for its own amount.
 * `noCardRequest`: where a job whose card was asked for is never charged to the default card, none on the invoice may be one.
 */
async function ridersTotal(conn, invoice, { oneCardOneJob = false, noCardRequest = false } = {}) {
  if (oneCardOneJob || !invoice?.id || !invoice.scheduled_service_id) return 0;
  if ((await billedJobs(conn, invoice.id)).some((job) => !job.owed)) return 0;
  const riders = () => conn('linked_day_jobs').where({ invoice_id: invoice.id }).whereNot({ scheduled_service_id: invoice.scheduled_service_id });
  if (noCardRequest && await conn('appointment_card_requests').whereIn('scheduled_service_id', riders().select('scheduled_service_id')).first('id')) return 0;
  const row = await riders()
    .sum({ total: 'amount' }).first();
  return Number(row?.total) || 0;
}

module.exports = {
  homeColumns, homeAddress, assertNotHeld, assertSharedBill, ridersTotal, linkedSet, loadDays, linkedVisitIds,
  readBox, setLink, requestSend, waitingSql, isWaiting, lockDay, jobPrice, sendPrice, repriced, autopayOf, linkedJobsLive: live,
};
