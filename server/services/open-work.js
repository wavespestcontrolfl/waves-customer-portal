'use strict';

/**
 * Who and what the open-work counts hold (dashboard-alerts.js), so each count is work someone can do now and names it
 * (owner 2026-12-26). Read-only: a lead that leaves a count keeps its status.
 *   People: someone who asked and got no answer (speed-to-lead.js), while they asked or wrote in the last 7 days; then
 *   estimates written and not sent; then quiet callers. A person is in the first of the three that holds them, once.
 *   Bills: why a draft was not sent, and whether an overdue bill has reminders running.
 */
const db = require('../models/db');
const { groupByPerson } = require('./lead-quote-paths');
const { LEAD_RESPONSE_SLA_MINUTES } = require('./lead-waiting-queue');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');

const MINUTE_MS = 60 * 1000;
const WAITING_DAYS = 7;
const LAST_TEN = (column) => `RIGHT(REGEXP_REPLACE(COALESCE(${column}, ''), '\\D', '', 'g'), 10)`;
const lastTen = (phone) => String(phone || '').replace(/\D/g, '').slice(-10);
const fullName = (row) => [row?.first_name, row?.last_name].map((part) => String(part || '').trim()).filter(Boolean).join(' ');

/** "Pat Fixture: call back. Sam Fixture: call back." for a count's `detail`. */
const namesOf = (rows) => rows.map(({ name, next }) => `${name || 'No name given'}: ${next}.`).join(' ');

// The phones and emails that wrote or called us since `since`.
async function wroteSince(conn, people, since) {
  const phones = [...new Set(people.flatMap((p) => p.leads.map((lead) => lastTen(lead.phone))).filter((digits) => digits.length === 10))];
  const emails = [...new Set(people.flatMap((p) => p.leads.map((lead) => String(lead.email || '').trim().toLowerCase())).filter(Boolean))];
  const from = (query) => query.where('direction', 'inbound').where('created_at', '>=', since)
    .whereRaw(`${LAST_TEN('from_phone')} = ANY(?::text[])`, [phones]).select(conn.raw(`${LAST_TEN('from_phone')} as key`));
  const [texts, calls, mail] = await Promise.all([
    phones.length ? from(excludeUnresolvedSendReservations(conn('sms_log'))) : [], phones.length ? from(whereNotSandboxCall(conn('call_log'), 'source')) : [],
    emails.length ? conn('emails').where('received_at', '>=', since).whereRaw('LOWER(TRIM(from_address)) = ANY(?::text[])', [emails])
      .select(conn.raw('LOWER(TRIM(from_address)) as key')) : [],
  ]);
  return new Set([...texts, ...calls, ...mail].map(({ key }) => key));
}

/** Everyone who waits for a first answer now, longest first: { name, next, leads }. */
async function peopleWaiting({ conn = db, now = new Date() } = {}) {
  const { unansweredPeople } = require('./speed-to-lead');
  const since = new Date(now.getTime() - WAITING_DAYS * 24 * 60 * MINUTE_MS);
  const people = (await unansweredPeople({ conn, now })).filter((p) => now.getTime() - p.askedAt >= LEAD_RESPONSE_SLA_MINUTES * MINUTE_MS);
  const askedLately = (p) => p.leads.some((lead) => new Date(lead.first_contact_at) >= since);
  const wrote = await wroteSince(conn, people.filter((p) => !askedLately(p)), since);
  const wroteLately = (p) => p.leads.some((lead) => wrote.has(lastTen(lead.phone)) || wrote.has(String(lead.email || '').trim().toLowerCase()));
  return people.filter((p) => askedLately(p) || wroteLately(p))
    .map((p) => ({ name: p.name === 'No name given' ? p.leads.map((lead) => lead.phone).find(Boolean) : p.name, leads: p.leads, next: p.unclear ? 'check if they were answered' : 'call or text them back' }));
}

/** `queues` (lists of rows with phone, email, customer_id; most urgent first) with each person only in the first that holds
 * them, once. Rows that share a contact in any queue are one person. The first queue keeps every row.
 * Each kept row gets `who`, the same for all rows of one person. */
function oncePerPerson(queues) {
  const tagged = queues.flatMap((rows, queue) => rows.map((row, i) => ({ ...row, queue, i })));
  const kept = new Map(groupByPerson(tagged).flatMap(({ leads }, who) => {
    const queue = Math.min(...leads.map((row) => row.queue));
    const theirs = leads.filter((row) => row.queue === queue).sort((a, b) => a.i - b.i);
    return (queue ? theirs.slice(0, 1) : theirs).map((row) => [`${row.queue}:${row.i}`, who]);
  }));
  return queues.map((rows, queue) => rows.map((row, i) => ({ ...row, who: kept.get(`${queue}:${i}`) })).filter((row) => row.who !== undefined));
}

const OLD_BILL_DAYS = 30;
// Why a draft bill was not sent, the first that is true. `paid` is a paid bill of the same customer for the same amount.
function draftNext(row) {
  if (row.paid_number) return `may be paid already, check ${row.paid_number}`;
  if (['cancelled', 'no_show', 'skipped'].includes(row.visit_status)) return 'the visit did not happen, cancel the bill or charge a fee';
  if (row.visit_status && row.visit_status !== 'completed') return 'close out the visit first';
  if (row.scheduled_send_error) return 'the send failed, send it again';
  if (row.days_old > OLD_BILL_DAYS) return 'old bill, make sure it was not paid another way before sending';
  return 'check it and send it';
}

const NEAR = "INTERVAL '45 days'";
/** Draft bills by id, oldest first: { name, next }. */
async function draftBills(ids, { conn = db } = {}) {
  if (!ids.length) return [];
  const rows = await conn('invoices as i').leftJoin('customers as c', 'c.id', 'i.customer_id')
    .leftJoin('scheduled_services as ss', 'ss.id', 'i.scheduled_service_id')
    .whereIn('i.id', ids).orderBy('i.created_at')
    .select('i.invoice_number', 'i.scheduled_send_error', 'ss.status as visit_status', 'c.first_name', 'c.last_name',
      conn.raw(`(SELECT p.invoice_number FROM invoices p WHERE p.customer_id = i.customer_id AND p.id <> i.id AND p.status = 'paid'
        AND p.total = i.total AND p.created_at BETWEEN i.created_at - ${NEAR} AND i.created_at + ${NEAR} ORDER BY p.created_at LIMIT 1) as paid_number`), conn.raw("EXTRACT(DAY FROM NOW() - i.created_at)::int as days_old"));
  return rows.map((row) => ({ name: [fullName(row), row.invoice_number].filter(Boolean).join(' '), next: draftNext(row) }));
}

const REMINDERS = { active: 'reminders are running', autopay_hold: 'Auto Pay will charge it', paused: 'reminders are paused, restart them or call' };
/** Overdue bills (get_outstanding_balances rows) with their reminders: { running, names: [{ name, next }] }. */
async function overdueBills(bills, { conn = db } = {}) {
  const rows = bills.length ? await conn('invoice_followup_sequences').whereIn('invoice_id', bills.map((bill) => bill.invoice_id)).select('invoice_id', 'status') : [];
  const status = new Map(rows.map((row) => [String(row.invoice_id), row.status]));
  const now = bills.map((bill) => status.get(String(bill.invoice_id)));
  return {
    running: now.filter((value) => value === 'active').length,
    names: bills.map((bill, i) => ({ name: bill.payer || bill.customer, next: REMINDERS[now[i]] || (now[i] ? 'reminders are over, call them' : 'no reminders were set up, call them') })),
  };
}

module.exports = { WAITING_DAYS, draftBills, draftNext, fullName, namesOf, oncePerPerson, overdueBills, peopleWaiting };
