'use strict';

/**
 * The customer story: where one customer stands NOW, home by home, for the Intelligence Bar and internal agents (owner
 * 2026-12-26, "give all agents more context"). Code only, reads only, no model.
 *
 * INTERNAL. It holds office notes, bills and owner decisions, so it never goes to a customer, a technician or an automatic
 * writer (a draft, a reply, the phone agent). The staff Intelligence Bar reads it, as it reads staff notes already: what the
 * bar writes to a customer goes out only from a card a person read, and `note` tells it to keep these words out of it. "About this home" is never read here (home-note.js). Dated words (texts, calls, emails) stay in
 * customer-history.js; what is owed stays in the billing reader: a bill row here is its status, not a balance.
 *
 * A source that cannot be read is named in `gaps`, never shown as empty. A visit with no home says so and is never guessed.
 */
const logger = require('./logger');
const { etDateString, etCalendarDayOf, addETDays } = require('../utils/datetime-et');
const { UPCOMING_SERVICE_STATUSES: OPEN } = require('./visit-context/statuses');
const { listDecisions, codeMasker } = require('./customer-decisions');
const { visitStampMatchesHome } = require('./technician-visit-scope');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { sentAtSql, undeliveredSelfServeSql } = require('./self-serve-estimates');
const { invoiceWithdrawnFromCustomer } = require('./invoice-helpers');
const { heldColumn, rowIsHeld } = require('./visit-hold');
const { operatorReplySql, smsDeliveredSql } = require('./staff-contact');

const DAYS_BACK = 60;
const DAYS_AHEAD = 60;
const MAX_VISITS = 40;
const MAX_BILLS = 20;
const MAX_QUOTES = 3;
const NOTE_CHARS = 400;

const note = (mask, value) => {
  const text = mask(value).replace(/\s+/g, ' ').trim();
  return text.length > NOTE_CHARS ? `${text.slice(0, NOTE_CHARS - 1)}…` : text;
};
const at = (value) => (value ? new Date(value).toISOString() : null);
const compact = (row) => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null && value !== undefined && value !== ''));

async function readHomes(conn, customerId, masker) {
  const [rows, mask] = await Promise.all([homeRows(conn, customerId), masker.catch(() => () => '')]); // no masker: no label
  return rows.map((row) => ({ ...row, label: note(mask, row.label) }));
}
const homeRows = (conn, customerId) => conn('customer_properties').where({ customer_id: customerId, active: true })
  .orderBy([{ column: 'is_primary', order: 'desc' }, { column: 'created_at', order: 'asc' }]).select('id', 'label', 'address_line1', 'address_line2', 'city', 'zip', 'is_primary');

async function readVisits(conn, customerId, today, masker) {
  const [mask, rows] = await Promise.all([masker, visitRows(conn, customerId, today)]);
  return rows.map((row) => ({ ...row, service_type: note(mask, row.service_type), notes: note(mask, row.notes), internal_notes: note(mask, row.internal_notes) }));
}
const visitRows = (conn, customerId, today) => conn('scheduled_services').where({ customer_id: customerId })
  .whereBetween('scheduled_date', [etDateString(addETDays(new Date(`${today}T17:00:00Z`), -DAYS_BACK)), etDateString(addETDays(new Date(`${today}T17:00:00Z`), DAYS_AHEAD))])
  .orderBy('scheduled_date', 'desc').limit(MAX_VISITS + 1)
  .select('id', 'property_id', 'scheduled_date', 'window_start', 'service_type', 'status', 'estimated_price', 'notes', 'internal_notes', 'arrived_at', 'check_in_time', 'customer_confirmed',
    'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_zip', ...heldColumn());

// What the next reminder really is for each bill. Reminders skip a settled bill, one somebody else pays and one on hold
// (invoice-followups.js runPending). One combined schedule replaces them for every bill in its set, with or without a
// reminder of its own, and no other bill is reminded while it is open.
const REMINDER_HOLD = /^(?:payer_billed|chemical_addon_review):/;
// The next time reminders are sent: 10:16 AM ET on a sending day, and 1:16 PM when the catch-up is on (scheduler.js).
function nextReminderRun(now) {
  const { anchorTo10amNY, firstEligibleFireAt } = require('./invoice-followups');
  const hours = require('../config/feature-gates').moneyNoticeCatchupLive() ? [10, 13] : [10];
  const runs = [0, 1, 2, 3, 4, 5, 6, 7].flatMap((days) => hours.map((hour) => new Date(anchorTo10amNY(now, days, hour).getTime() + 16 * 60000)));
  return runs.find((at) => at > now && firstEligibleFireAt(at).getTime() === at.getTime());
}

async function readBills(conn, customerId, now, masker) {
  // A collections hold stops every reminder to this customer.
  const hold = await require('./collections/collection-hold').messagingHeldByCollectionHold(customerId, conn);
  if (hold.reason === 'lookup_failed') throw hold.error;
  const { isTerminalInvoice, sequenceAnchor, liveNextTouchAt, firstEligibleFireAt, isStaleTouch, computeNextTouchAt } = require('./invoice-followups');
  const [mask, rows, combined] = await Promise.all([masker, billRows(conn, customerId), require('./customer-dunning/schedule').openScheduleFor(customerId, { database: conn })]);
  const set = combined && await require('./customer-dunning/balance-set').resolveDunnableSet(customerId, { database: conn, now });
  if (set?.reason === 'balance_incomplete') throw new Error('combined reminder set unreadable');
  // As its runner decides (customer-dunning/runner.js sendable): a set on hold, or with nothing active in it, sends nothing.
  const sends = combined?.status === 'active' && ['multi', 'single'].includes(set.kind) && set.activeCount > 0;
  const covered = new Set(sends ? set.members.map((member) => String(member.invoice_id)) : []);
  const next = async (row) => {
    if (hold.held || isTerminalInvoice(row) || row.payer_id || REMINDER_HOLD.test(row.scheduled_send_error || '')) return null;
    if (combined) return covered.has(String(row.id)) ? combined.next_touch_at : null;
    // The stored date can belong to another cadence, and a finished one can be resumed: ask for the date it will really use.
    return ['active', 'completed'].includes(row.reminder_status) ? notStale(row, await liveNextTouchAt(row.id, { ...row, status: row.reminder_status, anchor_at: sequenceAnchor(row), created_at: row.reminder_created_at }, now)) : null;
  };
  // The day shown is the first one it can go: never a day gone by, nor today once today's last run is over.
  const run = nextReminderRun(now);
  const goesOut = (due) => (due ? firstEligibleFireAt(Math.max(new Date(due), run)) : null);
  // A step too late to send is skipped for the next one, as the sender does.
  const notStale = (row, due) => {
    let [step, day] = [row.step_index, due];
    while (day && isStaleTouch(new Date(day), run)) { step += 1; day = computeNextTouchAt(sequenceAnchor(row), step); }
    return day;
  };
  return Promise.all(rows.map(async (row) => ({ ...row, title: note(mask, row.title), next_reminder: goesOut(await next(row)) })));
}
// The billed visit's own home and stamp come along: that visit can be older than the visits shown.
const billRows = (conn, customerId) => conn('invoices as i').leftJoin('invoice_followup_sequences as f', 'f.invoice_id', 'i.id')
  .leftJoin('scheduled_services as v', { 'v.id': 'i.scheduled_service_id', 'v.customer_id': 'i.customer_id' })
  .where('i.customer_id', customerId).orderBy('i.created_at', 'desc').limit(MAX_BILLS + 1)
  .select('i.id', 'i.invoice_number', 'i.title', 'i.total', 'i.status', 'i.service_date', 'i.scheduled_service_id', 'v.property_id', 'v.service_address_line1', 'v.service_address_line2', 'v.service_address_city', 'v.service_address_zip', 'i.payer_id', 'i.scheduled_send_error', 'f.status as reminder_status', 'f.next_touch_at',
    'f.step_index', 'f.anchor_at', 'f.created_at as reminder_created_at', 'i.sent_at as invoice_sent_at', 'i.sms_sent_at as invoice_sms_sent_at', 'i.created_at as invoice_created_at');

async function readPromises(conn, customerId, now, masker) {
  const [mask, { weOwe, customerWaiting }] = await Promise.all([masker, require('./visit-loops-facts').loadCommitments({ conn, customerId, now, strict: true })]);
  const masked = (rows) => rows.map((row) => ({ ...row, description: note(mask, row.description) }));
  return { weOwe: masked(weOwe), customerWaiting: masked(customerWaiting) };
}

// Newest quotes: whether one is still open, never what it says.
async function readQuotes(conn, customerId) {
  const rows = await conn('estimates').where({ customer_id: customerId }).whereNull('archived_at').orderBy('created_at', 'desc').limit(MAX_QUOTES)
    .select('id', 'status', conn.raw(`${sentAtSql('estimates')} as sent_at`), conn.raw(`${undeliveredSelfServeSql('estimates')} as undelivered`), 'expires_at', 'accepted_at', 'declined_at');
  const on = (value) => (value ? etDateString(new Date(value)) : null);
  return rows.map((row) => compact({ id: row.id, status: row.status, made_by_customer_never_sent: row.undelivered || null, sent: on(row.sent_at), expires: on(row.expires_at), accepted: on(row.accepted_at), declined: on(row.declined_at) }));
}

async function readLastContact(conn, customerId) {
  const newest = (query) => query.where({ customer_id: customerId }).orderBy('created_at', 'desc').first('created_at');
  const [fromThem, fromStaff, call] = await Promise.all([
    newest(excludeUnresolvedSendReservations(conn('sms_log')).where({ direction: 'inbound' })),
    newest(excludeUnresolvedSendReservations(conn('sms_log')).where({ direction: 'outbound' }).whereRaw(operatorReplySql()).whereRaw(smsDeliveredSql())),
    conn('call_log').where({ customer_id: customerId }).orderBy('created_at', 'desc').first('created_at', 'direction', 'duration_seconds'),
  ]);
  return compact({
    last_text_from_them: at(fromThem?.created_at), last_text_from_staff: at(fromStaff?.created_at),
    last_call: call ? { at: at(call.created_at), direction: call.direction, seconds: call.duration_seconds } : null,
  });
}

/** Facts that disagree. Each says what is on record, never what to do. */
function findConflicts({ visits, bills, decisions, today }) {
  const covers = (decision, ids) => !decision.targets.length || decision.targets.some((t) => ids.includes(t.id));
  // Newest first, so the first match is the last word on it.
  const latest = (actions, onDay, ...ids) => decisions.find((d) => actions.includes(d.action) && (!d.ends_on || onDay <= d.ends_on) && covers(d, ids));
  const said = (action, ...rest) => latest([action], ...rest);
  const found = [];
  for (const bill of bills) {
    // A decision about the visit it bills, or that visit's home, is about the bill too.
    const ids = [bill.id, bill.visit, bill.home].filter(Boolean);
    const held = bill.reminders_start && (said('no_charge', bill.reminders_start, ...ids) || said('no_reminders', bill.reminders_start, ...ids));
    if (held) found.push(`Invoice ${bill.number}: on ${held.decided_on} the owner said "${held.words}", and its next payment reminder is scheduled for ${bill.reminders_start}.`);
  }
  for (const visit of visits) {
    if (visit.waiting_for_new_date) found.push(`${visit.service}, set for ${visit.date}: it was marked to be moved and this row has no new date. Check whether another visit replaced it.`);
    if (!visit.open || visit.on_hold) continue;
    const arrived = visit.date < today && visit.arrived;
    if (arrived) found.push(`${visit.service} on ${visit.date}: we arrived, and the visit was never closed.`);
    else if (visit.date < today) found.push(`${visit.service} on ${visit.date}: the day passed, nobody marked an arrival, and it is still open. The truck may have been there, so check before calling it missed.`);
    const stopped = visit.date >= today && latest(['no_visit', 'keep_visit'], visit.date, visit.id, visit.home);
    if (stopped?.action === 'no_visit') found.push(`${visit.service} on ${visit.date}: on ${stopped.decided_on} the owner said "${stopped.words}", and it is still booked.`);
  }
  return found;
}

/**
 * @returns {{ homes, visits_without_home, bills, quotes, decisions, open_promises, waiting_on_us, last_contact, conflicts, gaps, note }}
 */
async function loadCustomerStory(conn, customerId, { now = new Date() } = {}) {
  const today = etDateString(now);
  const gaps = [];
  const read = async (what, load, empty) => {
    try { return await load(); } catch (err) {
      logger.warn(`[customer-story] could not read ${what} (${err.code || err.name || 'error'})`);
      gaps.push(`Could not read ${what}. Say it is unknown.`);
      return empty;
    }
  };
  // Read once for every free text here. When it cannot be read, those sources are gaps: no text is shown unmasked.
  const masker = codeMasker(conn, customerId);
  masker.catch(() => {});
  const [homes, visitsRead, billsRead, decisions, promises, lastContact, quotes] = await Promise.all([
    read('homes', () => readHomes(conn, customerId, masker), []),
    read('visits', () => readVisits(conn, customerId, today, masker), []),
    read('bills', () => readBills(conn, customerId, now, masker), []),
    read('owner decisions', () => listDecisions(conn, customerId), []),
    read('open promises', () => readPromises(conn, customerId, now, masker), { weOwe: [], customerWaiting: [] }),
    read('last contact', () => readLastContact(conn, customerId), {}),
    read('quotes', () => readQuotes(conn, customerId), []),
  ]);
  if (visitsRead.length > MAX_VISITS) gaps.push(`Only the ${MAX_VISITS} latest visits are here.`);
  if (billsRead.length > MAX_BILLS) gaps.push(`Only the ${MAX_BILLS} newest bills are here.`);
  // A home's address can be edited after a visit was booked: a visit stamped with another address is not at this home.
  const homeOf = (row) => { const home = homes.find((one) => one.id === row.property_id); return home && visitStampMatchesHome(row, home) ? home.id : null; };
  const visits = visitsRead.slice(0, MAX_VISITS).map((row) => ({
    id: row.id, home: homeOf(row), booked_at: homeOf(row) ? null : [row.service_address_line1, row.service_address_line2, row.service_address_city].filter(Boolean).join(', '), date: etCalendarDayOf(row.scheduled_date), time: row.window_start ? String(row.window_start).slice(0, 5) : null, service: row.service_type, status: row.status,
    open: OPEN.includes(row.status), waiting_for_new_date: row.status === 'rescheduled' || null, on_hold: (OPEN.includes(row.status) && rowIsHeld(row)) || null, price: row.estimated_price, arrived: at(row.arrived_at || row.check_in_time), customer_confirmed: OPEN.includes(row.status) ? Boolean(row.customer_confirmed) : null,
    visit_note: row.notes, office_note: row.internal_notes,
  }));
  const bills = billsRead.slice(0, MAX_BILLS).map((row) => ({
    id: row.id, visit: row.scheduled_service_id, home: homeOf(row), number: row.invoice_number, title: row.title, total: row.total, status: row.status, service_date: row.service_date ? etCalendarDayOf(row.service_date) : null,
    billed_to_someone_else: row.payer_id || invoiceWithdrawnFromCustomer(row) ? true : null,
    reminders_start: row.next_reminder ? etDateString(new Date(row.next_reminder)) : null,
  }));
  const shown = ({ home: _home, ...visit }) => compact(visit);
  return {
    homes: homes.map((home) => ({
      id: home.id, address: [home.address_line1, home.address_line2, home.city].filter(Boolean).join(', '), ...(home.label ? { label: home.label } : {}), main: Boolean(home.is_primary),
      visits: visits.filter((visit) => visit.home === home.id).map(shown),
    })),
    visits_without_home: visits.filter((visit) => !visit.home).map(shown),
    bills: bills.map(compact), quotes, decisions, last_contact: lastContact,
    open_promises: promises.weOwe.map(({ description, since, source }) => ({ description, since, source })),
    waiting_on_us: promises.customerWaiting.map(({ description, since }) => ({ description, since })),
    conflicts: findConflicts({ visits, bills, decisions, today }), gaps,
    note: `Where things stand on ${today}, visits from ${DAYS_BACK} days back to ${DAYS_AHEAD} ahead. Keep each home apart: a fact about one home is not about another. An owner decision beats an older alert. A missing record is not proof that a thing did not happen. A bill row is its status, not what is owed. Staff only: never put an office note, an owner decision or its reason into words for a customer.`,
  };
}

module.exports = { loadCustomerStory, findConflicts };
