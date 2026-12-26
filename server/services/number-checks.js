'use strict';

/**
 * Ten numbers the owner runs the business on, each held against a second record that something else wrote (owner 2026-12-26).
 * Plain code inside the 5:30 AM Morning Ops email; read-only, no email, alert or screen of its own.
 * A check answers { off, line }: `off` when the two records differ, `line` says both. One that cannot run throws, and the email
 * lists it under CHECK BROKE. Two reads of one field prove nothing, so each check names its other record in its comment.
 */
const { addETDays, etDateString } = require('../utils/datetime-et');
const { whereRecurringPlanCustomer } = require('./mrr-breakdown');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');

const TEN = (column) => `RIGHT(REGEXP_REPLACE(COALESCE(${column}, ''), '\\D', '', 'g'), 10)`;
const NAME = "TRIM(CONCAT(c.first_name, ' ', c.last_name))";
const DEAD_BILL = ['void', 'cancelled', 'canceled'];
const FEED_MAX_DAYS = 5; // a long weekend; older than this, the bank feed proves nothing

const many = (n, one, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;
const some = (names) => (names.length ? ` (${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''})` : '');
const usd = (value) => `$${Math.round(Number(value) || 0).toLocaleString('en-US')}`;
const rowsOf = async (conn, sql, bindings) => (await conn.raw(sql, bindings)).rows;
const daysBefore = (now, days) => etDateString(addETDays(now, -days));

// Payments in the portal, one by one, against Stripe's own list; Stripe's payouts, and the checks and Zelles staff typed in,
// against the deposits in the bank feed. A payment from a bank account is dated when it clears, up to 12 days after Stripe took it. A check waits up to 10 days to be deposited, so younger ones are not judged.
async function moneyIn(conn, now) {
  const [from, to] = [daysBefore(now, 31), daysBefore(now, 1)];
  const [feed] = await rowsOf(conn, "SELECT MAX(txn_date)::text AS last FROM bank_transactions WHERE source = 'plaid' AND account_type = 'bank'");
  if (!feed?.last || feed.last < daysBefore(now, FEED_MAX_DAYS)) throw Object.assign(new Error('bank feed is old'), { code: `bank feed ends ${feed?.last || 'nowhere'}` });
  const deposit = (amount, day, before, after) => `EXISTS (SELECT 1 FROM bank_transactions b WHERE b.account_type = 'bank' AND b.direction = 'credit'
    AND ABS(b.amount) = ${amount} AND b.txn_date BETWEEN ${day} - ${before} AND ${day} + ${after})`;
  const [[stripe], [payouts], typed] = await Promise.all([
    rowsOf(conn, `SELECT (SELECT SUM(p.amount) FROM payments p WHERE p.status = 'paid' AND p.payment_date BETWEEN ? AND ?) AS total,
      (SELECT COUNT(*)::int FROM payments p WHERE p.processor = 'stripe' AND p.status IN ('paid', 'refunded') AND p.payment_date BETWEEN ? AND ?
        AND NOT EXISTS (SELECT 1 FROM stripe_payout_transactions t WHERE t.type IN ('charge', 'payment') AND (t.payment_id = p.id
          OR (t.payment_id IS NULL AND t.amount = p.amount AND (t.created_at_stripe AT TIME ZONE 'America/New_York')::date BETWEEN p.payment_date - 12 AND p.payment_date + 1)))) AS not_at_stripe,
      (SELECT COUNT(*)::int FROM stripe_payout_transactions t WHERE t.type IN ('charge', 'payment') AND (t.created_at_stripe AT TIME ZONE 'America/New_York')::date BETWEEN ? AND ?
        AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.id = t.payment_id
          OR (t.payment_id IS NULL AND p.processor = 'stripe' AND p.amount = t.amount AND p.status IN ('paid', 'refunded', 'processing') AND p.payment_date BETWEEN (t.created_at_stripe AT TIME ZONE 'America/New_York')::date - 1 AND (t.created_at_stripe AT TIME ZONE 'America/New_York')::date + 12))) AS not_in_portal`, [from, to, from, to, from, to]),
    rowsOf(conn, `SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE NOT ${deposit('p.amount', 'p.arrival_date::date', 3, 4)})::int AS missing
      FROM stripe_payouts p WHERE p.status = 'paid' AND p.arrival_date::date BETWEEN ?::date AND ?::date - 2`, [from, feed.last]),
    rowsOf(conn, `SELECT ${NAME} AS name, ${deposit('p.amount', 'p.payment_date', 5, 21)} AS found FROM payments p LEFT JOIN customers c ON c.id = p.customer_id
      WHERE COALESCE(p.processor, '') <> 'stripe' AND p.status = 'paid' AND p.amount > 0 AND p.payment_date BETWEEN ? AND ? ORDER BY p.payment_date`, [from, daysBefore(now, 10)]),
  ]);
  const lost = typed.filter((row) => !row.found).map((row) => row.name);
  const wrong = [
    stripe.not_at_stripe && `${many(stripe.not_at_stripe, 'payment')} in the portal ${stripe.not_at_stripe === 1 ? 'is' : 'are'} not on Stripe's list`,
    stripe.not_in_portal && `${many(stripe.not_in_portal, 'Stripe payment')} ${stripe.not_in_portal === 1 ? 'is' : 'are'} not in the portal`,
    payouts.missing && `${payouts.missing} of ${many(payouts.n, 'Stripe payout')} not found in the bank`,
    lost.length && `${many(lost.length, 'check, Zelle or cash payment', 'check, Zelle or cash payments')} with no deposit of that amount${some(lost)}`,
  ].filter(Boolean);
  return { off: wrong.length > 0, line: `Money in, 30 days: ${usd(stripe.total)}. ${wrong.length ? wrong.join('; ') : `Every payment is on Stripe's list or in the bank, and all ${many(payouts.n, 'payout')} arrived`}.` };
}

// Bills the portal says are owed, against money received from the same customer: a payment of the same amount after the bill,
// tied to no other bill. And the books: bills credited for more than they were for (accounting/ar-integrity.js).
async function moneyOwed(conn, now) {
  const [open, books] = await Promise.all([
    rowsOf(conn, `SELECT i.invoice_number AS number, i.total - COALESCE(i.amount_paid, 0) - COALESCE(i.credit_applied, 0) AS owed, ${NAME} AS name, EXISTS (SELECT 1 FROM payments p WHERE p.customer_id = i.customer_id AND p.status = 'paid'
        AND p.amount = i.total - COALESCE(i.amount_paid, 0) - COALESCE(i.credit_applied, 0) AND p.payment_date >= i.created_at::date
        AND NOT EXISTS (SELECT 1 FROM invoices o WHERE o.id <> i.id AND o.customer_id = i.customer_id AND o.status IN ('paid', 'prepaid')
          AND (o.total = p.amount OR POSITION(o.invoice_number IN COALESCE(p.description, '')) > 0 OR o.stripe_payment_intent_id = p.stripe_payment_intent_id))) AS paid
      FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id
      WHERE i.archived_at IS NULL AND i.status IN ('sent', 'viewed', 'overdue', 'partially_paid') AND i.total > 0`),
    require('./accounting/ar-integrity').getArIntegritySummary({ asOf: etDateString(now), conn }),
  ]);
  if (books.unavailable) throw Object.assign(new Error('no receivable account'), { code: 'the books have no receivable account' });
  const paid = open.filter((row) => row.paid).map((row) => `${row.name} ${row.number}`);
  const over = books.overpaid_invoices.length;
  const wrong = [
    paid.length && `${many(paid.length, 'open bill')} may be paid already${some(paid)}`,
    over && `the books show ${many(over, 'bill')} credited for more than ${over === 1 ? 'it was' : 'they were'} for`,
  ].filter(Boolean);
  return { off: wrong.length > 0, line: `Money owed: ${usd(open.reduce((sum, row) => sum + Number(row.owed), 0))} on ${many(open.length, 'open bill')}. ${wrong.length ? wrong.join('; ') : 'None has a payment waiting'}.` };
}

// Visits still open after someone arrived, against the technician's other visits: a later arrival somewhere else says this one is over.
async function arrivedNotClosed(conn, now) {
  const rows = await rowsOf(conn, `SELECT ${NAME} AS name, EXISTS (SELECT 1 FROM scheduled_services o WHERE o.technician_id = s.technician_id AND o.customer_id <> s.customer_id
      AND o.arrived_at > s.arrived_at) AS moved_on
    FROM scheduled_services s JOIN customers c ON c.id = s.customer_id
    WHERE s.scheduled_date < ? AND (s.status = 'on_site' OR (s.arrived_at IS NOT NULL AND s.status IN ('pending', 'confirmed', 'en_route')))
    ORDER BY s.scheduled_date DESC`, [etDateString(now)]);
  const gone = rows.filter((row) => row.moved_on).length;
  return { off: rows.length > 0, line: rows.length ? `Arrived, not closed: ${many(rows.length, 'visit')}, and after ${gone} of them the technician arrived at another customer${some(rows.map((row) => row.name))}.` : 'Arrived, not closed: none.' };
}

// Finished visits against bills: the Billing recovery list, the one the office works.
async function doneNotBilled(conn, now, { leaks = (days) => require('../routes/admin-billing-recovery').listUninvoicedLeaks(days) } = {}) {
  const { leaks: rows } = await leaks(60);
  return { off: rows.length > 0, line: rows.length ? `Done, not billed, 60 days: ${many(rows.length, 'visit')}${some(rows.map((row) => row.customer))}.` : 'Done, not billed, 60 days: none.' };
}

// The dashboard's own count of customers on a plan.
const onPlan = (conn) => whereRecurringPlanCustomer(conn('customers as c'), conn, 'c');

// Customers on a plan whom we visited, against money: a bill, a payment or a prepaid year.
async function planNotBilled(conn, now) {
  const since = daysBefore(now, 120);
  const rows = await onPlan(conn)
    .whereExists(conn('scheduled_services as s').whereRaw('s.customer_id = c.id').where('s.status', 'completed').whereRaw('COALESCE(s.is_callback, false) = false AND COALESCE(s.followup_included, false) = false').whereBetween('s.scheduled_date', [since, daysBefore(now, 14)]))
    .select(conn.raw(`${NAME} AS name`), conn.raw(`(EXISTS (SELECT 1 FROM invoices i WHERE i.customer_id = c.id AND i.status <> 'draft' AND i.status <> ALL(?) AND i.created_at >= ?)
      OR EXISTS (SELECT 1 FROM payments p WHERE p.customer_id = c.id AND p.status = 'paid' AND p.payment_date >= ?)
      OR EXISTS (SELECT 1 FROM annual_prepay_terms a WHERE a.customer_id = c.id AND a.term_end >= ? AND a.status NOT IN ('cancelled', 'void'))) AS billed`, [DEAD_BILL, since, since, since]));
  const not = rows.filter((row) => !row.billed).map((row) => row.name);
  return { off: not.length > 0, line: `Plan customers billed, 4 months: ${rows.length - not.length} of the ${rows.length} we visited${not.length ? `; not billed: ${not.length}${some(not)}` : ''}.` };
}

// New leads against the phone company's record: people who called, talked to someone for a minute or more, and are neither a lead nor a customer.
async function leadsIn(conn, now) {
  const from = addETDays(now, -7);
  const [[leads], calls] = await Promise.all([
    conn('leads').whereNull('deleted_at').where('first_contact_at', '>=', from).count('* as n'),
    whereNotSandboxCall(conn('call_log as cl'), 'cl.source').where('cl.direction', 'inbound').where('cl.created_at', '>=', from).where('cl.duration_seconds', '>=', 60).where('cl.answered_by', 'human')
      .whereRaw(`LENGTH(${TEN('cl.from_phone')}) = 10`)
      .whereRaw(`NOT EXISTS (SELECT 1 FROM customers c WHERE ${TEN('c.phone')} = ${TEN('cl.from_phone')})`)
      .whereRaw(`NOT EXISTS (SELECT 1 FROM leads l WHERE ${TEN('l.phone')} = ${TEN('cl.from_phone')})`)
      .distinct('cl.from_phone'),
  ]);
  const n = Number(leads.n);
  return { off: calls.length > 0, line: `Leads in, 7 days: ${n}. ${calls.length ? `${many(calls.length, 'caller')} talked a minute or more and ${calls.length === 1 ? 'is' : 'are'} not on file${some(calls.map((row) => row.from_phone))}` : 'Every caller who talked a minute is on file'}.` };
}

// Leads staff marked as reached, against the texts, calls and emails themselves (speed-to-lead.js).
async function leadsAnswered(conn, now) {
  const { answersBetween } = require('./speed-to-lead');
  const people = await answersBetween(addETDays(now, -30), addETDays(now, -1), { conn });
  const none = people.filter((p) => p.at == null && !p.live && !p.booked && !p.unclear);
  const marked = none.filter((p) => p.leads.some((lead) => lead.status !== 'new')).length;
  return { off: marked > 0, line: `Leads answered, 30 days: ${people.length - none.length} of ${people.length}. ${marked ? `${marked} of the other ${none.length} ${marked === 1 ? 'was' : 'were'} marked contacted or closed with no answer on record` : `The other ${none.length} are still marked new`}.` };
}

// Leads marked won, against a finished visit and a payment.
async function wonNotPaid(conn, now) {
  const rows = await rowsOf(conn, `SELECT ${NAME} AS name, EXISTS (SELECT 1 FROM scheduled_services s WHERE s.customer_id = c.id AND s.status = 'completed') AS visited,
      EXISTS (SELECT 1 FROM payments p WHERE p.customer_id = c.id AND p.status = 'paid') AS paid
    FROM (SELECT DISTINCT customer_id FROM leads WHERE status = 'won' AND deleted_at IS NULL AND converted_at BETWEEN ? AND ?) l JOIN customers c ON c.id = l.customer_id`,
  [addETDays(now, -90), addETDays(now, -30)]);
  const [unseen, unpaid] = [rows.filter((row) => !row.visited), rows.filter((row) => row.visited && !row.paid)];
  const wrong = [unseen.length && `${unseen.length} never had a visit${some(unseen.map((row) => row.name))}`, unpaid.length && `${unpaid.length} had a visit and never paid${some(unpaid.map((row) => row.name))}`].filter(Boolean);
  return { off: wrong.length > 0, line: `Won 1 to 3 months ago: ${rows.length}. ${wrong.length ? wrong.join('; ') : 'All had a visit and paid'}.` };
}

// Customers marked lost, against the schedule: on a plan, no visit in 4 months and none booked.
async function customersLost(conn, now) {
  const today = etDateString(now);
  const [[lost], quiet] = await Promise.all([
    conn('customers').where('churned_at', '>=', addETDays(now, -30)).count('* as n'),
    onPlan(conn).whereRaw('COALESCE(c.member_since, c.created_at::date) < ?', [daysBefore(now, 120)])
      .whereNotExists(conn('scheduled_services as s').whereRaw('s.customer_id = c.id').where((q) => q
        .where((done) => done.where('s.status', 'completed').where('s.scheduled_date', '>=', daysBefore(now, 120)))
        .orWhere((next) => next.where('s.scheduled_date', '>=', today).whereIn('s.status', ['pending', 'confirmed', 'rescheduled']))))
      .select(conn.raw(`${NAME} AS name`)),
  ]);
  return { off: quiet.length > 0, line: `Customers lost, 30 days: ${Number(lost.n)}. ${quiet.length ? `${quiet.length} more on a plan had no visit in 4 months and none booked${some(quiet.map((row) => row.name))}` : 'Everyone else on a plan has a visit'}.` };
}

// What a visit was billed, less a plan's one-time setup fee, against the price on that visit; and the plan's price, against its lines (plan-rate-ledger-reconcile.js).
async function priceBilled(conn, now) {
  const [plans, rows] = await Promise.all([
    require('./plan-rate-ledger-reconcile')._private.divergentCustomersQuery(conn),
    rowsOf(conn, `SELECT ${NAME} AS name, i.invoice_number AS number, i.subtotal, i.discount_amount, i.line_items, s.estimated_price AS price
      FROM invoices i JOIN scheduled_services s ON s.id = i.scheduled_service_id JOIN customers c ON c.id = i.customer_id
      WHERE i.status <> ALL(?) AND s.status = 'completed' AND s.scheduled_date >= ? AND s.estimated_price > 0`, [DEAD_BILL, daysBefore(now, 30)]),
  ]);
  const cents = (value) => Math.round(Number(value || 0) * 100);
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
  return { off: parts.length > 0, line: `Price billed, 30 days: ${parts.length ? parts.join('; ') : `all ${many(rows.length, 'bill')} match the visit's price, and every plan its lines`}.` };
}

// Stock on file, against what came in less what technicians logged. A product whose unit was changed since cannot be added up.
// Nobody counted a shelf, so it is never called proven.
async function stock(conn) {
  const rows = await rowsOf(conn, `SELECT p.name, p.inventory_on_hand AS on_hand, m.start + m.net AS should, m.units > 1 OR m.unit IS DISTINCT FROM p.inventory_unit AS new_unit
    FROM products_catalog p JOIN (SELECT product_id, COALESCE((ARRAY_AGG(stock_before ORDER BY created_at, id))[1], 0) AS start,
        SUM(COALESCE(stock_after, 0) - COALESCE(stock_before, 0)) AS net, COUNT(DISTINCT unit) AS units, MAX(unit) AS unit
      FROM product_inventory_movements GROUP BY product_id) m ON m.product_id = p.id WHERE p.inventory_on_hand IS NOT NULL`);
  const apart = rows.filter((row) => Math.abs(Number(row.on_hand) - Number(row.should)) >= 0.05);
  const wrong = [...apart.filter((row) => !row.new_unit), ...rows.filter((row) => Number(row.on_hand) < 0 && !apart.includes(row))].map((row) => row.name);
  const skipped = apart.filter((row) => row.new_unit).length;
  const line = wrong.length ? `${wrong.length} of ${many(rows.length, 'product')} below zero or not equal to purchases less logged use${some(wrong)}` : `${rows.length - skipped} of ${many(rows.length, 'product')} equal purchases less logged use`;
  return { off: wrong.length > 0, line: `Stock: ${line}${skipped ? `; ${skipped} changed unit and cannot be compared` : ''}. Not proven by a shelf count.` };
}

const CHECKS = [
  ['number_money_in', 'Money in against the bank', moneyIn], ['number_money_owed', 'Money owed', moneyOwed],
  ['number_arrived', 'Arrived, not closed', arrivedNotClosed], ['number_done', 'Done, not billed', doneNotBilled],
  ['number_plans', 'Plan customers billed', planNotBilled], ['number_leads_in', 'Leads in', leadsIn],
  ['number_leads_answered', 'Leads answered', leadsAnswered], ['number_won', 'Leads won', wonNotPaid],
  ['number_lost', 'Customers lost', customersLost], ['number_price', 'Price billed', priceBilled], ['number_stock', 'Stock', stock],
];

/** Every number, each on its own: one that breaks takes no other down. */
async function runNumberChecks(conn, nowDate, runCheck) {
  const done = [];
  for (const [key, label, check] of CHECKS) done.push(await runCheck(key, label, async () => ({ meta: { number: await check(conn, nowDate) } })));
  return done;
}

/** The section for the email: each number whose two records differ, then how many agree. `need` as in agent-lines.js. */
function numberSection(checks) {
  const ran = checks.map((check) => check.meta?.number).filter(Boolean);
  if (!ran.length) return [];
  const off = ran.filter((number) => number.off);
  const same = ran.length - off.length;
  const lines = [...off.map((number) => number.line), `${same} of ${CHECKS.length} numbers agree with their second record.`];
  return [{ title: 'DO THE NUMBERS AGREE', lines, need: off.length ? 'fix' : undefined }];
}

module.exports = { CHECKS, numberSection, runNumberChecks };
