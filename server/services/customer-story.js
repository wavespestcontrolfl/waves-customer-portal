'use strict';

/**
 * The customer story: where one customer stands NOW, home by home, for the Intelligence Bar and internal agents (owner
 * 2026-12-26, "give all agents more context"). Code only, reads only, no model.
 *
 * INTERNAL. It holds office notes, bills and owner decisions, so it never goes to a customer, a technician or a prompt whose
 * words can reach a customer. "About this home" is never read here (home-note.js). Dated words (texts, calls, emails) stay in
 * customer-history.js; what is owed stays in the billing reader: a bill row here is its status, not a balance.
 *
 * A source that cannot be read is named in `gaps`, never shown as empty. A visit with no home says so and is never guessed.
 */
const logger = require('./logger');
const { etDateString, etCalendarDayOf, addETDays } = require('../utils/datetime-et');
const { listDecisions, codeMasker } = require('./customer-decisions');
const { heldColumn, rowIsHeld } = require('./visit-hold');
const { openScheduleFor } = require('./customer-dunning/schedule');
const { operatorReplySql, smsDeliveredSql } = require('./staff-contact');

const DAYS_BACK = 60;
const DAYS_AHEAD = 60;
const MAX_VISITS = 40;
const MAX_BILLS = 20;
const NOTE_CHARS = 400;
const OPEN = ['pending', 'confirmed', 'en_route', 'on_site'];
const CLOSED_BILLS = ['paid', 'prepaid', 'void', 'refunded', 'canceled', 'cancelled'];

const note = (mask, value) => {
  const text = mask(value).replace(/\s+/g, ' ').trim();
  return text.length > NOTE_CHARS ? `${text.slice(0, NOTE_CHARS - 1)}…` : text;
};
const at = (value) => (value ? new Date(value).toISOString() : null);
const compact = (row) => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null && value !== undefined && value !== ''));

const readHomes = (conn, customerId) => conn('customer_properties').where({ customer_id: customerId, active: true })
  .orderBy([{ column: 'is_primary', order: 'desc' }, { column: 'created_at', order: 'asc' }]).select('id', 'label', 'address_line1', 'address_line2', 'city', 'is_primary');

async function readVisits(conn, customerId, today) {
  const [mask, rows] = await Promise.all([codeMasker(conn, customerId), visitRows(conn, customerId, today)]);
  return rows.map((row) => ({ ...row, notes: note(mask, row.notes), internal_notes: note(mask, row.internal_notes) }));
}
const visitRows = (conn, customerId, today) => conn('scheduled_services').where({ customer_id: customerId })
  .whereBetween('scheduled_date', [etDateString(addETDays(new Date(`${today}T17:00:00Z`), -DAYS_BACK)), etDateString(addETDays(new Date(`${today}T17:00:00Z`), DAYS_AHEAD))])
  .orderBy('scheduled_date', 'desc').limit(MAX_VISITS + 1)
  .select('id', 'property_id', 'scheduled_date', 'window_start', 'service_type', 'status', 'estimated_price', 'notes', 'internal_notes', 'arrived_at', 'check_in_time', 'customer_confirmed', ...heldColumn());

// One combined schedule can stand in for the reminders of each bill: then its own date and state are the true ones.
async function readBills(conn, customerId) {
  const [rows, combined] = await Promise.all([billRows(conn, customerId), openScheduleFor(customerId, { database: conn })]);
  return combined ? rows.map((row) => ({ ...row, reminder_status: row.reminder_status === 'active' ? combined.status : row.reminder_status, next_touch_at: combined.next_touch_at })) : rows;
}
const billRows = (conn, customerId) => conn('invoices as i').leftJoin('invoice_followup_sequences as f', 'f.invoice_id', 'i.id')
  .where('i.customer_id', customerId).orderBy('i.created_at', 'desc').limit(MAX_BILLS + 1)
  .select('i.id', 'i.invoice_number', 'i.title', 'i.total', 'i.status', 'i.service_date', 'i.payer_id', 'f.status as reminder_status', 'f.next_touch_at');

const readPromises = (conn, customerId, now) => require('./visit-loops-facts').loadCommitments({ conn, customerId, now, strict: true });

async function readLastContact(conn, customerId) {
  const newest = (query) => query.where({ customer_id: customerId }).orderBy('created_at', 'desc').first('created_at');
  const [fromThem, fromStaff, call] = await Promise.all([
    newest(conn('sms_log').where({ direction: 'inbound' })),
    newest(conn('sms_log').where({ direction: 'outbound' }).whereRaw(operatorReplySql()).whereRaw(smsDeliveredSql())),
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
  const said = (action, onDay, ...ids) => decisions.find((d) => d.action === action && (!d.ends_on || onDay <= d.ends_on) && covers(d, ids));
  const found = [];
  for (const bill of bills) {
    const held = bill.reminders_start && (said('no_charge', bill.reminders_start, bill.id) || said('no_reminders', bill.reminders_start, bill.id));
    if (held) found.push(`Invoice ${bill.number}: on ${held.decided_on} the owner said "${held.words}", and its next payment reminder is scheduled for ${bill.reminders_start}.`);
  }
  for (const visit of visits) {
    if (!visit.open || visit.on_hold) continue;
    const arrived = visit.date < today && visit.arrived;
    if (arrived) found.push(`${visit.service} on ${visit.date}: we arrived, and the visit was never closed.`);
    else if (visit.date < today) found.push(`${visit.service} on ${visit.date}: the day passed, nobody marked an arrival, and it is still open. The truck may have been there, so check before calling it missed.`);
    const stopped = visit.date >= today && said('no_visit', visit.date, visit.id, visit.home);
    if (stopped) found.push(`${visit.service} on ${visit.date}: on ${stopped.decided_on} the owner said "${stopped.words}", and it is still booked.`);
  }
  return found;
}

/**
 * @returns {{ homes, visits_without_home, bills, decisions, open_promises, waiting_on_us, last_contact, conflicts, gaps, note }}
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
  const [homes, visitsRead, billsRead, decisions, promises, lastContact] = await Promise.all([
    read('homes', () => readHomes(conn, customerId), []),
    read('visits', () => readVisits(conn, customerId, today), []),
    read('bills', () => readBills(conn, customerId), []),
    read('owner decisions', () => listDecisions(conn, customerId), []),
    read('open promises', () => readPromises(conn, customerId, now), { weOwe: [], customerWaiting: [] }),
    read('last contact', () => readLastContact(conn, customerId), {}),
  ]);
  if (visitsRead.length > MAX_VISITS) gaps.push(`Only the ${MAX_VISITS} latest visits are here.`);
  if (billsRead.length > MAX_BILLS) gaps.push(`Only the ${MAX_BILLS} newest bills are here.`);
  const visits = visitsRead.slice(0, MAX_VISITS).map((row) => ({
    id: row.id, home: row.property_id, date: etCalendarDayOf(row.scheduled_date), time: row.window_start ? String(row.window_start).slice(0, 5) : null, service: row.service_type, status: row.status,
    open: OPEN.includes(row.status), on_hold: rowIsHeld(row) || null, price: row.estimated_price, arrived: at(row.arrived_at || row.check_in_time), customer_confirmed: OPEN.includes(row.status) ? Boolean(row.customer_confirmed) : null,
    visit_note: row.notes, office_note: row.internal_notes,
  }));
  const bills = billsRead.slice(0, MAX_BILLS).map((row) => ({
    id: row.id, number: row.invoice_number, title: row.title, total: row.total, status: row.status, service_date: row.service_date ? etCalendarDayOf(row.service_date) : null,
    billed_to_someone_else: row.payer_id ? true : null,
    reminders_start: !CLOSED_BILLS.includes(row.status) && row.reminder_status === 'active' && row.next_touch_at ? etDateString(new Date(row.next_touch_at)) : null,
  }));
  const known = new Set(homes.map((home) => home.id));
  const shown = ({ home: _home, ...visit }) => compact(visit);
  return {
    homes: homes.map((home) => ({
      id: home.id, address: [home.address_line1, home.address_line2, home.city].filter(Boolean).join(', '), ...(home.label ? { label: home.label } : {}), main: Boolean(home.is_primary),
      visits: visits.filter((visit) => visit.home === home.id).map(shown),
    })),
    visits_without_home: visits.filter((visit) => !known.has(visit.home)).map(shown),
    bills: bills.map(compact), decisions, last_contact: lastContact,
    open_promises: promises.weOwe.map(({ description, since, source }) => ({ description, since, source })),
    waiting_on_us: promises.customerWaiting.map(({ description, since }) => ({ description, since })),
    conflicts: findConflicts({ visits, bills, decisions, today }), gaps,
    note: `Where things stand on ${today}, visits from ${DAYS_BACK} days back to ${DAYS_AHEAD} ahead. Keep each home apart: a fact about one home is not about another. An owner decision beats an older alert. A missing record is not proof that a thing did not happen. A bill row is its status, not what is owed.`,
  };
}

module.exports = { loadCustomerStory, findConflicts };
