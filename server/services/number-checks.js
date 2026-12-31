'use strict';

/**
 * Eleven numbers the owner runs the business on, each held against a second record that something else wrote, then costs and
 * margins (number-costs.js), then the numbers several screens show, held against each other (number-screens.js) (owner 2026-12-26), and on
 * Mondays the records looked at once a week, the other days yesterday's treatment rates and sales tax (number-records.js).
 * Plain code inside the 5:30 AM Morning Ops email; read-only, no email, alert or screen of its own.
 * A check answers { off, line, rows }: `off` when the two records differ, `line` says both, `rows` are the records behind an off line
 * as { kind, table, id } (number-rows.js), for the office Mac's night worker; the email prints only the line. One that cannot run
 * throws, and the email lists it under CHECK BROKE. Two reads of one field prove nothing, so each check names its other record in its comment.
 */
const { addETDays, etDateString, etParts, parseETDateTime } = require('../utils/datetime-et');
const { SPEED_TO_LEAD_FRESH_START } = require('../utils/speed-to-lead-fresh-start');
const { KNOWN_CALLER_PHONE_COLS } = require('../utils/known-caller-phone');
const { scopeToProspects } = require('./lead-statuses');
const { excludeInternalTestLeads } = require('./lead-waiting-queue');
const { whereRecurringPlanCustomer } = require('./mrr-breakdown');
const { coveredTermsAsOf } = require('./annual-prepay-renewals');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const { COST_CHECKS } = require('./number-costs');
const { SCREEN_CHECKS } = require('./number-screens');
const { DAILY_CHECKS, WEEKLY_CHECKS } = require('./number-records');
const { behind } = require('./number-rows');

const TEN = (column) => `RIGHT(REGEXP_REPLACE(COALESCE(${column}, ''), '\\D', '', 'g'), 10)`;
const NAME = "TRIM(CONCAT(c.first_name, ' ', c.last_name))";
const DEAD_BILL = ['void', 'cancelled', 'canceled'];
const OWED_BILL = ['sent', 'viewed', 'overdue', 'partially_paid'];
const NOT_A_CUSTOMER = ['vendor_logged', 'spam_discarded', 'wrong_number_closed']; // calls the phone line closed as none
const TYPED_LATE_DAYS = 14; // a Zelle is in the bank before staff type it in
const BANK_MAX_DAYS = 2; // the bank feed is read every day
const FAILED = 'payment_failure_refund';
const STRIPE_MAX_DAYS = 2; // its list is read at 8 AM and 8 PM

const many = (n, one, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;
const some = (names) => (names.length ? ` (${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''})` : '');
const usd = (value) => `$${Math.round(Number(value) || 0).toLocaleString('en-US')}`;
const rowsOf = async (conn, sql, bindings) => (await conn.raw(sql, bindings)).rows;
const daysBefore = (now, days) => etDateString(addETDays(now, -days));
const midnight = (now, days) => parseETDateTime(`${daysBefore(now, days)}T00:00:00`);

const ET_DAY = (column) => `(${column} AT TIME ZONE 'America/New_York')::date`;
const cents = (value) => Math.round(Number(value || 0) * 100);
const dayAfter = (day, days) => etDateString(addETDays(new Date(`${day}T17:00:00Z`), days));
const within = (day, from, before, after) => day >= dayAfter(from, -before) && day <= dayAfter(from, after);

/** Takes the first row that fits out of `pool`, so that no record can vouch for two others. */
function take(pool, fits) {
  const at = pool.findIndex(fits);
  return at < 0 ? null : pool.splice(at, 1)[0];
}

// One charge can pay several bills, a payment row each: the charge is what Stripe lists.
function chargesOf(payments) {
  const charges = new Map();
  for (const p of payments) {
    const charge = charges.get(p.charge) || { ids: [], source: p.source, cents: 0, day: p.day, status: p.status };
    charge.ids.push(p.id);
    charge.cents += cents(p.amount);
    charges.set(p.charge, charge);
  }
  return [...charges.values()];
}

// By the link first, then by amount and date. A payment from a bank account is dated when it clears, up to 12 days after Stripe took it.
function againstStripe(payments, lines) {
  const pool = lines.filter((t) => t.type !== FAILED);
  // Settled ones first: one still on its way must not use up the line of one that arrived.
  const charges = chargesOf(payments).sort((a, b) => (a.status === 'processing') - (b.status === 'processing'));
  const differ = [];
  const unlinked = charges.filter((charge) => {
    const line = take(pool, (t) => charge.ids.includes(t.payment_id));
    if (line && cents(line.amount) !== charge.cents) differ.push(charge);
    return !line;
  });
  const missing = unlinked.filter((charge) => !take(pool, (t) => !t.payment_id && cents(t.amount) === charge.cents && within(t.day, charge.day, 12, 1)));
  // A bank payment that failed later: Stripe lists it, then takes it back. After the payments that did arrive took their own lines.
  for (const back of lines.filter((t) => t.type === FAILED)) take(pool, (t) => cents(t.amount) === Math.abs(cents(back.amount)) && within(t.day, back.day, 12, 0));
  return { differ, missing: missing.filter((charge) => charge.status !== 'processing'), extra: pool };
}

// Stripe's payouts, then the checks staff recorded, then other payments typed in: each takes its own deposit out of the bank feed.
function againstBank(payouts, checks, typed, deposits) {
  const pool = [...deposits];
  // A deposit linked to the row is its only witness, right amount or not.
  const arrived = (row, isLinked, before, after) => {
    const own = take(pool, isLinked);
    if (own || row.bank_transaction_id) return !!own && cents(own.amount) === cents(row.amount);
    return !!take(pool, (d) => !d.payout_id && !d.of_check && cents(d.amount) === cents(row.amount) && within(d.day, row.day, before, after));
  };
  return {
    noPayout: payouts.filter((row) => !arrived(row, (d) => d.payout_id === row.id, 3, 4)),
    noDeposit: [...checks.filter((row) => !arrived(row, (d) => !!row.bank_transaction_id && d.id === row.bank_transaction_id, 5, 21)), ...typed.filter((row) => !arrived(row, () => false, TYPED_LATE_DAYS, 21))],
  };
}

// The last day each outside list is complete to. A list that stopped proves nothing, so an old one breaks the check: the bank feed
// by when the account furthest behind was last read, for a quiet account is not an old one.
async function lastDays(conn, now) {
  const [row] = await rowsOf(conn, `SELECT (SELECT MIN(${ET_DAY('i.last_synced_at')})::text FROM plaid_accounts a JOIN plaid_items i ON i.id = a.plaid_item_id WHERE a.enabled AND a.account_type = 'bank') AS bank_read,
    (SELECT MAX(txn_date)::text FROM bank_transactions WHERE source = 'plaid' AND account_type = 'bank') AS bank,
    (SELECT (${ET_DAY('last_sync_at')} - 1)::text FROM stripe_sync_state WHERE sync_type = 'balance_transactions') AS stripe`);
  for (const [day, days, name] of [[row.bank_read, BANK_MAX_DAYS, 'the bank feed'], [row.stripe, STRIPE_MAX_DAYS + 1, "Stripe's list"]]) {
    if (!day || day < daysBefore(now, days)) throw Object.assign(new Error('old list'), { code: `${name} ends ${day || 'nowhere'}` });
  }
  return row;
}

// Payments in the portal, one by one, against Stripe's own list; Stripe's payouts, and the checks and Zelles staff typed in,
// against the deposits in the bank feed. Stripe's list is judged up to the last day it was read to the end. A check waits up to 10
// days to be deposited, so younger ones are not judged.
async function moneyIn(conn, now) {
  const [from, to] = [daysBefore(now, 30), daysBefore(now, 1)];
  const feeds = await lastDays(conn, now);
  const [[{ total }], payments, listed, payouts, checks, typed, deposits] = await Promise.all([
    rowsOf(conn, "SELECT SUM(amount) AS total FROM payments WHERE status = 'paid' AND payment_date BETWEEN ? AND ?", [from, to]),
    rowsOf(conn, `SELECT id, 'payments' AS source, amount, status, payment_date::text AS day, COALESCE(stripe_payment_intent_id, stripe_charge_id, id::text) AS charge FROM payments
      WHERE processor = 'stripe' AND status IN ('paid', 'refunded', 'disputed', 'processing') AND payment_date BETWEEN ? AND ?
      UNION ALL SELECT d.id, 'estimate_deposits', d.amount + d.card_surcharge, d.status, ${ET_DAY('d.received_at')}::text, d.stripe_payment_intent_id FROM estimate_deposits d
        WHERE d.status IN ('received', 'credited', 'refunded') AND d.stripe_payment_intent_id IS NOT NULL AND ${ET_DAY('d.received_at')} BETWEEN ? AND ?
          AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.stripe_payment_intent_id = d.stripe_payment_intent_id)
      ORDER BY day, id`, [daysBefore(now, 44), etDateString(now), daysBefore(now, 44), etDateString(now)]),
    rowsOf(conn, `SELECT id, payment_id, amount, type, ${ET_DAY('created_at_stripe')}::text AS day FROM stripe_payout_transactions
      WHERE type IN ('charge', 'payment', '${FAILED}') AND ${ET_DAY('created_at_stripe')} BETWEEN ? AND ? ORDER BY created_at_stripe, id`, [daysBefore(now, 57), to]),
    rowsOf(conn, "SELECT id, amount, arrival_date::date::text AS day FROM stripe_payouts WHERE status = 'paid' AND arrival_date::date BETWEEN ?::date AND ?::date - 2 ORDER BY arrival_date, id", [from, feeds.bank]),
    rowsOf(conn, `SELECT d.id, 'check_deposits' AS source, d.bank_transaction_id, d.amount_cents / 100.0 AS amount, d.received_date::text AS day, ${NAME} AS name,
        (SELECT SUM(p.amount) FROM payments p WHERE p.status IN ('paid', 'refunded', 'disputed') AND p.metadata::jsonb ->> 'check_deposit_id' = d.id::text) AS paid
      FROM check_deposits d LEFT JOIN customers c ON c.id = d.customer_id WHERE d.status <> 'voided' AND d.received_date BETWEEN ? AND ? ORDER BY d.received_date, d.id`, [from, daysBefore(now, 10)]),
    rowsOf(conn, `SELECT p.id, 'payments' AS source, p.amount, p.payment_date::text AS day, ${NAME} AS name FROM payments p LEFT JOIN customers c ON c.id = p.customer_id
      WHERE COALESCE(p.processor, '') <> 'stripe' AND p.status = 'paid' AND p.amount > 0 AND p.metadata::jsonb ->> 'check_deposit_id' IS NULL AND p.payment_date BETWEEN ? AND ? ORDER BY p.payment_date, p.id`, [from, daysBefore(now, 10)]),
    rowsOf(conn, `SELECT b.id, ABS(b.amount) AS amount, b.txn_date::text AS day, b.matched_payout_id AS payout_id, EXISTS (SELECT 1 FROM check_deposits d WHERE d.bank_transaction_id = b.id) AS of_check
      FROM bank_transactions b WHERE b.account_type = 'bank' AND b.direction = 'credit' AND b.status <> 'refund_applied' AND b.txn_date >= ?
        AND ${['plaidRemoved', 'plaidModified', 'plaidDismissed', 'personal'].map((key) => `b.suggestion -> '${key}' IS NULL`).join(' AND ')} ORDER BY b.txn_date, b.id`, [daysBefore(now, 40)]),
  ]);
  const judged = ({ day }) => day >= from && day <= to && day <= feeds.stripe;
  const stripe = againstStripe(payments, listed);
  const [missing, extra, differ] = [stripe.missing, stripe.extra, stripe.differ].map((rows) => rows.filter(judged));
  const split = checks.filter((row) => cents(row.paid) !== cents(row.amount));
  const { noPayout, noDeposit } = againstBank(payouts, checks, typed, deposits);
  const wrong = [
    missing.length && `${many(missing.length, 'payment')} in the portal ${missing.length === 1 ? 'is' : 'are'} not on Stripe's list`,
    extra.length && `${many(extra.length, 'Stripe payment')} ${extra.length === 1 ? 'is' : 'are'} not in the portal`,
    differ.length && `${many(differ.length, 'payment')} ${differ.length === 1 ? 'has' : 'have'} another amount at Stripe`,
    split.length && `${many(split.length, 'check')} not equal to the bills paid with ${split.length === 1 ? 'it' : 'them'}${some(split.map((row) => row.name))}`,
    noPayout.length && `${noPayout.length} of ${many(payouts.length, 'Stripe payout')} not found in the bank`,
    noDeposit.length && `${many(noDeposit.length, 'check, Zelle or cash payment', 'check, Zelle or cash payments')} with no deposit of that amount${some(noDeposit.map((row) => row.name))}`,
  ].filter(Boolean);
  const rows = [
    ...[...missing, ...differ].flatMap((charge) => behind(differ.includes(charge) ? 'other_amount' : 'not_at_stripe', charge.source, charge.ids)),
    ...behind('not_in_portal', 'stripe_payout_transactions', extra), ...behind('check_not_bills', 'check_deposits', split), ...behind('no_payout', 'stripe_payouts', noPayout),
    ...noDeposit.flatMap((row) => behind('no_deposit', row.source, [row])),
  ];
  return { off: wrong.length > 0, rows, line: `Money in, 30 days: ${usd(total)}. ${wrong.length ? wrong.join('; ') : `Every payment is on Stripe's list or in the bank, and all ${many(payouts.length, 'payout')} arrived`}.` };
}

// Bills the portal says are owed, against money received from the same customer: a payment of the amount owed since the bill,
// which names this bill (a part payment is already taken off) or names none and fits no other bill paid around that day. And the books: bills credited for more than they were for (accounting/ar-integrity.js).
async function moneyOwed(conn, now) {
  const [open, books] = await Promise.all([
    rowsOf(conn, `SELECT i.id, i.invoice_number AS number, i.total - COALESCE(i.amount_paid, 0) - COALESCE(i.credit_applied, 0) AS owed, ${NAME} AS name, EXISTS (SELECT 1 FROM payments p WHERE p.customer_id = i.customer_id AND p.status = 'paid'
        AND COALESCE(p.base_amount_cents / 100.0, p.amount) = i.total - COALESCE(i.amount_paid, 0) - COALESCE(i.credit_applied, 0) AND p.payment_date >= ${ET_DAY('i.created_at')}
        AND p.metadata::jsonb ->> 'partial_payment' IS DISTINCT FROM 'true' AND COALESCE(p.metadata::jsonb ->> 'invoice_id', i.id::text) = i.id::text
        AND (p.metadata::jsonb ->> 'invoice_id' IS NOT NULL OR NOT EXISTS (SELECT 1 FROM invoices o WHERE o.id <> i.id AND o.customer_id = i.customer_id AND o.status IN ('paid', 'prepaid')
          AND ((o.total = COALESCE(p.base_amount_cents / 100.0, p.amount) AND (o.paid_at IS NULL OR ${ET_DAY('o.paid_at')} BETWEEN p.payment_date - 3 AND p.payment_date + 3)) OR POSITION(o.invoice_number IN COALESCE(p.description, '')) > 0 OR o.stripe_payment_intent_id = p.stripe_payment_intent_id)))) AS paid
      FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id
      WHERE i.archived_at IS NULL AND i.status = ANY(?) AND i.total > 0`, [OWED_BILL]),
    require('./accounting/ar-integrity').getArIntegritySummary({ asOf: etDateString(now), conn }),
  ]);
  if (books.unavailable) throw Object.assign(new Error('no receivable account'), { code: 'the books have no receivable account' });
  const paid = open.filter((row) => row.paid).map((row) => `${row.name} ${row.number}`);
  const over = books.overpaid_invoices.length;
  const wrong = [
    paid.length && `${many(paid.length, 'open bill')} may be paid already${some(paid)}`,
    over && `the books show ${many(over, 'bill')} credited for more than ${over === 1 ? 'it was' : 'they were'} for`,
  ].filter(Boolean);
  return { off: wrong.length > 0, rows: [...behind('paid_already', 'invoices', open.filter((row) => row.paid)), ...behind('credited_over', 'invoices', books.overpaid_invoices.map((row) => row.invoice_ref))], line: `Money owed: ${usd(open.reduce((sum, row) => sum + Number(row.owed), 0))} on ${many(open.length, 'open bill')}. ${wrong.length ? wrong.join('; ') : 'None has a payment waiting'}.` };
}

// Visits still open after someone arrived, against the technician's other visits: a later arrival somewhere else says this one is over.
async function arrivedNotClosed(conn, now) {
  const rows = await rowsOf(conn, `SELECT s.id, ${NAME} AS name, EXISTS (SELECT 1 FROM scheduled_services o WHERE o.technician_id = s.technician_id AND o.customer_id <> s.customer_id
      AND o.arrived_at > s.arrived_at) AS moved_on
    FROM scheduled_services s JOIN customers c ON c.id = s.customer_id
    WHERE s.scheduled_date < ? AND (s.status = 'on_site' OR (s.arrived_at IS NOT NULL AND s.status IN ('pending', 'confirmed', 'en_route')))
    ORDER BY s.scheduled_date DESC`, [etDateString(now)]);
  const gone = rows.filter((row) => row.moved_on).length;
  return { off: rows.length > 0, rows: behind('open_visit', 'scheduled_services', rows), line: rows.length ? `Arrived, not closed: ${many(rows.length, 'visit')}, and after ${gone} of them the technician arrived at another customer${some(rows.map((row) => row.name))}.` : 'Arrived, not closed: none.' };
}

// Finished visits against bills: the Billing recovery list, the one the office works.
async function doneNotBilled(conn, now, { leaks = (days) => require('../routes/admin-billing-recovery').listUninvoicedLeaks(days) } = {}) {
  const { leaks: rows } = await leaks(60);
  return { off: rows.length > 0, rows: behind('no_bill', 'scheduled_services', rows.map((row) => row.scheduled_service_id)), line: rows.length ? `Done, not billed, 60 days: ${many(rows.length, 'visit')}${some(rows.map((row) => row.customer))}.` : 'Done, not billed, 60 days: none.' };
}

// The dashboard's own count of customers on a plan.
const onPlan = (conn) => whereRecurringPlanCustomer(conn('customers as c'), conn, 'c');

// Customers on a plan whom we visited, against money: a bill, a payment or a paid year that covers a visit. It finds a customer
// who was never billed; one visit without a bill is the line above. A free look is not a visit to bill.
async function planNotBilled(conn, now) {
  const since = daysBefore(now, 120);
  const visits = () => conn('scheduled_services as s').whereRaw('s.customer_id = c.id').where('s.status', 'completed')
    .whereRaw("COALESCE(s.is_callback, false) = false AND COALESCE(s.followup_included, false) = false AND s.service_type !~* 'assessment'").whereBetween('s.scheduled_date', [since, daysBefore(now, 14)]);
  const paidYear = coveredTermsAsOf(conn).whereRaw('t.customer_id = c.id').whereExists(visits().whereRaw('s.scheduled_date BETWEEN t.term_start AND t.term_end')).select('t.id');
  const rows = await onPlan(conn).whereExists(visits())
    .select('c.id', conn.raw(`${NAME} AS name`), conn.raw(`(EXISTS (SELECT 1 FROM invoices i WHERE i.customer_id = c.id AND i.status <> 'draft' AND i.status <> ALL(?) AND i.created_at >= ?)
      OR EXISTS (SELECT 1 FROM payments p WHERE p.customer_id = c.id AND p.status = 'paid' AND p.payment_date >= ?) OR EXISTS (?)) AS billed`, [DEAD_BILL, since, since, paidYear]));
  const unpaid = rows.filter((row) => !row.billed);
  const not = unpaid.map((row) => row.name);
  return { off: not.length > 0, rows: behind('never_billed', 'customers', unpaid), line: `Plan customers billed, 4 months: ${rows.length - not.length} of the ${rows.length} we visited${not.length ? `; not billed: ${not.length}${some(not)}` : ''}.` };
}

// New leads against the phone company's record: people who called, talked to someone for a minute or more, and are neither a lead nor a customer. A call closed as a seller, spam or a wrong number is no lead.
async function leadsIn(conn, now) {
  const from = midnight(now, 7);
  const [[leads], calls] = await Promise.all([
    excludeInternalTestLeads(conn('leads').whereNull('deleted_at').modify(scopeToProspects), conn).where('first_contact_at', '>=', from).count('* as n'),
    whereNotSandboxCall(conn('call_log as cl'), 'cl.source').where('cl.direction', 'inbound').where('cl.created_at', '>=', from).where('cl.duration_seconds', '>=', 60).where('cl.answered_by', 'human')
      .whereRaw('COALESCE(cl.disposition, \'\') <> ALL(?)', [NOT_A_CUSTOMER])
      .whereRaw(`LENGTH(${TEN('cl.from_phone')}) = 10`)
      .whereRaw(`NOT EXISTS (SELECT 1 FROM customers c WHERE c.deleted_at IS NULL AND ${TEN('cl.from_phone')} IN (${KNOWN_CALLER_PHONE_COLS.map((column) => TEN(`c.${column}`)).join(', ')}))`)
      .whereRaw(`NOT EXISTS (SELECT 1 FROM leads l WHERE l.deleted_at IS NULL AND ${TEN('l.phone')} = ${TEN('cl.from_phone')})`)
      .groupBy('cl.from_phone').select('cl.from_phone', conn.raw('(ARRAY_AGG(cl.id ORDER BY cl.created_at DESC))[1] AS id')),
  ]);
  const n = Number(leads.n);
  return { off: calls.length > 0, rows: behind('caller', 'call_log', calls), line: `Leads in, 7 days: ${n}. ${calls.length ? `${many(calls.length, 'caller')} talked a minute or more and ${calls.length === 1 ? 'is' : 'are'} not on file${some(calls.map((row) => row.from_phone))}` : 'Every caller who talked a minute is on file'}.` };
}

// Leads staff marked as reached, against the texts, calls and emails themselves (speed-to-lead.js).
async function leadsAnswered(conn, now) {
  const { answersBetween } = require('./speed-to-lead');
  const from = midnight(now, 30);
  const people = await answersBetween(from, midnight(now, 0), { conn });
  // The count may have been started again since.
  const period = SPEED_TO_LEAD_FRESH_START > from ? `since ${etDateString(SPEED_TO_LEAD_FRESH_START)}` : '30 days';
  const none = people.filter((p) => p.at == null && !p.booked && !p.unclear);
  const closed = none.filter((p) => p.leads.some((lead) => lead.status !== 'new'));
  const marked = closed.length;
  const other = [[people.filter((p) => p.booked).length, 'booked with no answer on record'], [people.filter((p) => p.unclear && !p.booked).length, 'not clear']].filter(([n]) => n).map(([n, words]) => `${n} ${words}`);
  return { off: marked > 0, rows: behind('marked_answered', 'leads', closed.map((p) => p.leads.find((lead) => lead.status !== 'new'))), line: `Leads answered, ${period}: ${people.filter((p) => p.at != null).length} of ${people.length}${other.length ? ` (${other.join(', ')})` : ''}. ${marked ? `${marked} of the ${none.length} not answered ${marked === 1 ? 'was' : 'were'} marked contacted or closed` : none.length ? `The ${none.length} not answered ${none.length === 1 ? 'is' : 'are'} still marked new` : 'Nobody is without an answer'}.` };
}

// Leads marked won, each against a finished visit and a payment since that person asked. One who cancelled before a first visit was won and lost
// again, so it is only counted; a bill that was sent waits in Money owed.
async function wonNotPaid(conn, now) {
  const leads = excludeInternalTestLeads(conn('leads').where('status', 'won').whereNull('deleted_at').modify(scopeToProspects), conn)
    .whereBetween('converted_at', [midnight(now, 90), midnight(now, 30)]).select('id');
  const rows = await rowsOf(conn, `SELECT l.id, l.customer_id, COALESCE(NULLIF(${NAME}, ''), NULLIF(TRIM(CONCAT(l.first_name, ' ', l.last_name)), ''), 'no name') AS name,
      EXISTS (SELECT 1 FROM scheduled_services s WHERE s.customer_id = l.customer_id AND s.status = 'completed' AND s.service_type !~* 'assessment' AND s.scheduled_date >= ${ET_DAY('l.first_contact_at')}) AS visited,
      (SELECT COUNT(*) > 0 AND BOOL_AND(s.status = 'cancelled') FROM scheduled_services s WHERE s.customer_id = l.customer_id AND s.service_type !~* 'assessment' AND s.scheduled_date >= ${ET_DAY('l.first_contact_at')}) AS cancelled,
      EXISTS (SELECT 1 FROM invoices i WHERE i.customer_id = l.customer_id AND i.archived_at IS NULL AND i.status = ANY(?) AND ${ET_DAY('i.created_at')} >= ${ET_DAY('l.first_contact_at')}) AS owes,
      EXISTS (SELECT 1 FROM payments p WHERE p.customer_id = l.customer_id AND p.status = 'paid' AND p.payment_date >= ${ET_DAY('l.first_contact_at')})
        OR EXISTS (SELECT 1 FROM estimate_deposits d JOIN estimates e ON e.id = d.estimate_id WHERE l.customer_id IN (d.customer_id, e.customer_id) AND d.status IN ('received', 'credited') AND ${ET_DAY('d.received_at')} >= ${ET_DAY('l.first_contact_at')}) AS paid
    FROM leads l LEFT JOIN customers c ON c.id = l.customer_id WHERE l.id IN (?) ORDER BY l.converted_at`,
  [OWED_BILL, leads]);
  const left = rows.filter((row) => row.customer_id && !row.visited && row.cancelled).length;
  const kinds = [
    ['not tied to a customer', rows.filter((row) => !row.customer_id), 'no_customer'],
    ['had no visit since', rows.filter((row) => row.customer_id && !row.visited && !row.cancelled), 'no_visit'],
    ['had a visit and no payment since', rows.filter((row) => row.visited && !row.paid && !row.owes), 'no_payment'],
  ].filter(([, found]) => found.length);
  return { off: kinds.length > 0, rows: kinds.flatMap(([, found, kind]) => behind(kind, 'leads', found)), line: `Leads won 1 to 3 months ago: ${rows.length}${left ? `, ${left} cancelled before a first visit` : ''}. ${kinds.length ? kinds.map(([words, found]) => `${found.length} ${words}${some(found.map((row) => row.name))}`).join('; ') : `${left ? 'The others' : 'All'} had a visit and paid or were billed`}.` };
}

// Customers marked lost, against the schedule: on a plan, no visit in 4 months and none booked.
async function customersLost(conn, now) {
  const today = etDateString(now);
  const [[lost], quiet] = await Promise.all([
    conn('customers').where('churned_at', '>=', midnight(now, 30)).count('* as n'),
    onPlan(conn).whereRaw('COALESCE(c.member_since, c.created_at::date) < ?', [daysBefore(now, 120)])
      .whereNotExists(conn('scheduled_services as s').whereRaw('s.customer_id = c.id').where((q) => q
        .where((done) => done.where('s.status', 'completed').where('s.scheduled_date', '>=', daysBefore(now, 120)))
        .orWhere((next) => next.where('s.scheduled_date', '>=', today).whereIn('s.status', ['pending', 'confirmed', 'rescheduled']))))
      .select('c.id', conn.raw(`${NAME} AS name`)),
  ]);
  return { off: quiet.length > 0, rows: behind('no_visit_booked', 'customers', quiet), line: `Customers lost, 30 days: ${Number(lost.n)}. ${quiet.length ? `${quiet.length} more on a plan had no visit in 4 months and none booked${some(quiet.map((row) => row.name))}` : 'Everyone else on a plan has a visit'}.` };
}

// What a visit was billed, less a plan's one-time setup fee, against the price on that visit (all of them, for one bill of several visits: closed together, or named on its lines); and the plan's price, against its lines (plan-rate-ledger-reconcile.js).
async function priceBilled(conn, now) {
  const [plans, rows] = await Promise.all([
    require('./plan-rate-ledger-reconcile')._private.divergentCustomersQuery(conn),
    rowsOf(conn, `SELECT i.id, ${NAME} AS name, i.invoice_number AS number, i.subtotal, i.discount_amount, i.line_items,
        COALESCE((SELECT SUM(m.estimated_price) FROM visit_completion_packet_items k JOIN scheduled_services m ON m.id = k.scheduled_service_id WHERE k.invoice_id = i.id),
          (SELECT SUM(m.estimated_price) FROM scheduled_services m WHERE m.customer_id = i.customer_id AND POSITION('"scheduled_' || m.id IN i.line_items::text) > 0), s.estimated_price) AS price
      FROM invoices i JOIN scheduled_services s ON s.id = i.scheduled_service_id JOIN customers c ON c.id = i.customer_id
      WHERE i.status <> ALL(?) AND s.status = 'completed' AND s.scheduled_date >= ? AND s.estimated_price > 0`, [DEAD_BILL, daysBefore(now, 30)]),
  ]);
  const setupFee = (row) => (typeof row.line_items === 'string' ? JSON.parse(row.line_items) : row.line_items || [])
    .filter((item) => /setup fee/i.test(item.description || '')).reduce((sum, item) => sum + cents(item.amount), 0);
  const wrong = rows.filter((row) => {
    const visit = cents(row.subtotal) - setupFee(row);
    return ![visit, visit - cents(row.discount_amount)].includes(cents(row.price));
  });
  const parts = [
    wrong.length && `${wrong.length} of ${many(rows.length, 'bill')} differ from the visit's price${some(wrong.map((row) => `${row.name} ${row.number}`))}`,
    plans.length && `${many(plans.length, 'plan')} with a price its lines do not add up to`,
  ].filter(Boolean);
  return { off: parts.length > 0, rows: [...behind('other_price', 'invoices', wrong), ...behind('plan_lines', 'customers', plans)], line: `Price billed, 30 days: ${parts.length ? parts.join('; ') : `all ${many(rows.length, 'bill')} match the visit's price, and every plan its lines`}.` };
}

// Stock on file, against what came in less what technicians logged. A product whose unit was changed since cannot be added up.
// Nobody counted a shelf, so it is never called proven.
async function stock(conn) {
  const rows = await rowsOf(conn, `SELECT p.id, p.name, p.inventory_on_hand AS on_hand, m.start + m.net AS should, m.units > 1 OR m.unit IS DISTINCT FROM p.inventory_unit AS new_unit
    FROM products_catalog p LEFT JOIN (SELECT product_id, COALESCE((ARRAY_AGG(stock_before ORDER BY created_at, id))[1], 0) AS start,
        SUM(COALESCE(stock_after, 0) - COALESCE(stock_before, 0)) AS net, COUNT(DISTINCT unit) AS units, MAX(unit) AS unit
      FROM product_inventory_movements GROUP BY product_id) m ON m.product_id = p.id WHERE p.inventory_on_hand < 0 OR (p.inventory_on_hand IS NOT NULL AND m.product_id IS NOT NULL)`);
  const below = rows.filter((row) => Number(row.on_hand) < 0);
  const apart = rows.filter((row) => !below.includes(row) && Math.abs(Number(row.on_hand) - Number(row.should)) >= 0.05);
  const [skipped, differ] = [apart.filter((row) => row.new_unit).length, apart.filter((row) => !row.new_unit)];
  const wrong = [below.length && `${below.length} below zero${some(below.map((row) => row.name))}`, differ.length && `${differ.length} not equal to purchases less logged use${some(differ.map((row) => row.name))}`].filter(Boolean);
  const line = wrong.length ? `of ${many(rows.length, 'product')}, ${wrong.join('; ')}` : `${rows.length - skipped} of ${many(rows.length, 'product')} equal purchases less logged use`;
  return { off: wrong.length > 0, rows: [...behind('below_zero', 'products_catalog', below), ...behind('not_the_book', 'products_catalog', differ)], line: `Stock: ${line}${skipped ? `; ${skipped} changed unit and cannot be compared` : ''}. Not proven by a shelf count.` };
}

const CHECKS = [
  ['number_money_in', 'Money in against the bank', moneyIn], ['number_money_owed', 'Money owed', moneyOwed],
  ['number_arrived', 'Arrived, not closed', arrivedNotClosed], ['number_done', 'Done, not billed', doneNotBilled],
  ['number_plans', 'Plan customers billed', planNotBilled], ['number_leads_in', 'Leads in', leadsIn],
  ['number_leads_answered', 'Leads answered', leadsAnswered], ['number_won', 'Leads won', wonNotPaid],
  ['number_lost', 'Customers lost', customersLost], ['number_price', 'Price billed', priceBilled], ['number_stock', 'Stock', stock],
  ...COST_CHECKS,
  ...SCREEN_CHECKS,
];

const checksOf = (now) => [...CHECKS, ...(etParts(now).dayOfWeek === 1 ? WEEKLY_CHECKS : DAILY_CHECKS)];

/** Every number of the day, each on its own: one that breaks takes no other down. */
async function runNumberChecks(conn, nowDate, runCheck) {
  const done = [];
  for (const [key, label, check] of checksOf(nowDate)) done.push(await runCheck(key, label, async () => ({ meta: { number: await check(conn, nowDate) } })));
  return done;
}

/** The section for the email: each number that is off, then how many agree. `need` as in agent-lines.js. */
function numberSection(checks) {
  const ran = checks.map((check) => check.meta?.number).filter(Boolean);
  if (!ran.length) return [];
  const off = ran.filter((number) => number.off);
  const same = ran.length - off.length;
  const records = checks.filter((check) => WEEKLY_CHECKS.some(([key]) => key === check.key)).length;
  const lines = [...off.map((number) => number.line), `${same} of ${CHECKS.length + records} numbers agree.`];
  return [{ title: 'DO THE NUMBERS AGREE', lines, need: off.length ? 'fix' : undefined }];
}

module.exports = { CHECKS, numberSection, runNumberChecks };
