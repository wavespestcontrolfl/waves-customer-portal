'use strict';

/**
 * The self-clearing bells about something entered twice (owner 2026-12-24: "we should have admin notifications for
 * duplicates of any sort"). Entries for attention-bell-kinds.js, in its format. Each new pair rings once by name; the
 * pairs already waiting on the first run are one counted bell. Nothing here merges, bills, moves or deletes.
 *
 * A pair is always "the first record and a later one", oldest first, so its id never depends on the order it was read in.
 * Two DIFFERENT gate codes in one neighborhood are never a duplicate (owner 2026-10-03): only the same code twice is.
 * The kinds that are not about customers share one daily limit, so a bad import can not flood the bell.
 */

const db = require('../models/db');
const { fitAction, fullName } = require('./admin-alert-names');
const { customerDuplicatePairs } = require('./duplicate-pairs');
const { duplicateButtons } = require('./duplicate-alert-buttons');
const { INTERNAL_TEST_CUSTOMERS } = require('./internal-test-customers');
const { etDateString, addETDays, formatETDayDate, dateOnlyString } = require('../utils/datetime-et');

const DAILY_LIMIT = 10;
// The 5:30 AM email already lists a visit booked twice from today through this many days out (morning-ops-audit-checks.js).
const EMAIL_COVERS_DAYS = 7;
const NOT_A_BOOKING = ['cancelled', 'canceled', 'skipped', 'rescheduled', 'no_show'];
const NOT_A_BILL = ['draft', 'void', 'refunded', 'cancelled', 'canceled'];

const possessive = (who) => `${who}${/s$/i.test(who) ? "'" : "'s"}`;
const money = (value) => `$${Number(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const isTest = (name) => INTERNAL_TEST_CUSTOMERS.includes(name.toLowerCase());
const customerLink = (id) => `/admin/customers?customerId=${id}`;

function item({ id, area, name, templates, why, link, subject, doneWhen, refs, buttons }) {
  const spec = { area, severity: 'needs-you', who: 'person', action: fitAction(area, name, templates), why, link, subject, doneWhen, ...(buttons ? { buttons } : {}) };
  return { id, spec, metadata: refs };
}

/* Customers */

const WHY = {
  phone: () => 'Two records share one phone number.',
  same_address: ({ evidence }) => (evidence?.phones_differ ? 'Same address, different phone numbers.' : 'Two records share one address.'),
  same_name: () => 'Same name, but the phone and address are different.',
};

// The merge refuses two payment profiles, even an empty one, so the alert says it before anyone taps Merge.
const whyOf = (pair) => (pair.winner.has_stripe && pair.loser.has_stripe
  ? 'Both have a Stripe profile: two different ones cannot be merged until one is removed.' : WHY[pair.kind](pair));

function customerItem(pair) {
  const names = [pair.winner, pair.loser].map((row) => fullName(row) || 'a customer with no name');
  const sameName = names[0].toLowerCase() === names[1].toLowerCase();
  return item({
    id: pair.id, area: 'Customers', name: names[0],
    templates: [...(sameName ? [] : [(who) => `${who} and ${names[1]} may be one customer`]), (who) => `${who} may be in twice`],
    why: whyOf(pair), link: '/admin/customers/duplicates', subject: { type: 'customer', id: String(pair.winner.id) },
    doneWhen: 'pair_answered', refs: { duplicateCustomerIds: pair.id.split(':') }, buttons: duplicateButtons(pair),
  });
}

async function loadCustomers() {
  const pairs = await customerDuplicatePairs(db, { hideUndone: true });
  return pairs.filter(({ winner, loser }) => !isTest(fullName(winner)) && !isTest(fullName(loser))).map(customerItem);
}

/* Neighborhoods: the Gate Codes page's own suggestions. A person merges them (owner 2026-10-25). */

async function loadNeighborhoods() {
  const suggestions = await require('./neighborhood-merge').suggestMerges(db);
  return suggestions.map(({ source, target }) => item({
    id: [source.id, target.id].sort().join(':'), area: 'Customers', name: source.name,
    templates: [(name) => `${name} and ${target.name} may be one place`, (name) => `${name} may be listed twice`],
    why: `The other neighborhood is ${target.name}.`, link: '/admin/dispatch?tab=gate-codes&view=review',
    subject: { type: 'check', id: `neighborhood:${source.id}` }, doneWhen: 'pair_answered', refs: { neighborhoodIds: [source.id, target.id].sort() },
  }));
}

/* The quiet kinds: none exist today. Each row is a later record, with the first one it repeats. */

// `same` = the expressions that make two rows one thing; `keep` narrows the rows; `extra` = more columns to show.
async function repeats({ table, same, keep, extra = [] }) {
  const { rows } = await db.raw(`SELECT r.*, c.first_name, c.last_name FROM (
      SELECT t.id, t.customer_id, ${extra.map((column) => `t.${column}, first_value(t.${column}) OVER same AS first_${column},`).join(' ')}
             first_value(t.id) OVER same AS first_id, row_number() OVER same AS copy
      FROM ${table} t WHERE ${keep.sql}
      WINDOW same AS (PARTITION BY ${same.join(', ')} ORDER BY t.created_at, t.id)
    ) r JOIN customers c ON c.id = r.customer_id WHERE r.copy > 1 ORDER BY r.id`, keep.bindings || []);
  return rows.map((row) => ({ ...row, pairId: `${row.first_id}:${row.id}`, name: fullName(row) || 'A customer' })).filter(({ name }) => !isTest(name));
}

async function loadBilledTwice() {
  const rows = await repeats({
    table: 'invoices', same: ['t.scheduled_service_id'], extra: ['total'],
    keep: { sql: 't.scheduled_service_id IS NOT NULL AND t.archived_at IS NULL AND t.status <> ALL(?::text[])', bindings: [NOT_A_BILL] },
  });
  return rows.map((row) => item({
    id: row.pairId, area: 'Billing', name: row.name, templates: [(who) => `${who} may be billed twice for one visit`, (who) => `${who} may be billed twice`],
    why: `One visit has two bills, ${money(row.first_total)} and ${money(row.total)}.`, link: `/admin/invoices?invoice=${row.id}`,
    subject: { type: 'invoice', id: String(row.id) }, doneWhen: 'one_bill_left', refs: { customerId: row.customer_id, invoiceId: row.id },
  }));
}

async function loadBookedTwice() {
  const rows = await repeats({
    table: 'scheduled_services', extra: ['scheduled_date', 'service_type'],
    same: ['t.customer_id', "COALESCE(t.property_id::text, lower(COALESCE(t.service_address_line1, '')))", 't.scheduled_date', "lower(COALESCE(t.service_type, ''))"],
    keep: {
      sql: "t.scheduled_date > ?::date AND COALESCE(t.status, 'pending') <> ALL(?::text[])",
      bindings: [etDateString(addETDays(new Date(), EMAIL_COVERS_DAYS)), NOT_A_BOOKING],
    },
  });
  return rows.map((row) => {
    const day = dateOnlyString(row.scheduled_date);
    return item({
      id: row.pairId, area: 'Schedule', name: row.name, templates: [(who) => `${who} may be booked twice on ${formatETDayDate(new Date(`${day}T12:00:00Z`))}`, (who) => `${who} may be booked twice`],
      why: `${row.service_type || 'The same service'} is on the calendar twice that day.`, link: `/admin/schedule?date=${day}&appointment=${row.id}`,
      subject: { type: 'visit', id: String(row.id) }, doneWhen: 'one_visit_left', refs: { customerId: row.customer_id, scheduledServiceId: row.id },
    });
  });
}

async function loadHomeTwice() {
  const rows = await repeats({
    table: 'customer_properties', same: ['t.customer_id', 't.address_key'],
    keep: { sql: "t.active AND COALESCE(t.address_key, '') <> ''" },
  });
  return rows.map((row) => item({
    id: row.pairId, area: 'Customers', name: row.name, templates: [(who) => `${possessive(who)} home is saved twice`],
    why: 'One customer has the same address on two properties.', link: customerLink(row.customer_id),
    subject: { type: 'customer', id: String(row.customer_id) }, doneWhen: 'one_home_left', refs: { customerId: row.customer_id },
  }));
}

// Never names the code. A one-visit code is left out: two visits may use the same one, and it ends by itself.
async function loadCodeTwice() {
  const rows = await repeats({
    table: 'customer_access_codes', same: ['t.customer_id', 't.property_id', 't.kind', "lower(regexp_replace(t.code, '\\s', '', 'g'))"],
    keep: { sql: "t.status = 'active' AND t.life = 'standing' AND COALESCE(btrim(t.code), '') <> ''" },
  });
  return rows.map((row) => item({
    id: row.pairId, area: 'Customers', name: row.name, templates: [(who) => `${possessive(who)} access code is saved twice`],
    why: 'The same code is on their record two times.', link: customerLink(row.customer_id),
    subject: { type: 'customer', id: String(row.customer_id) }, doneWhen: 'one_code_left', refs: { customerId: row.customer_id },
  }));
}

const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;
const group = (area, one, many, link) => ({ area, action: (n) => plural(n, one, many), link });

const LIMITED = [
  { prefix: 'neighborhood-duplicate:', category: 'customer', load: loadNeighborhoods, done: 'Merged, or marked as different places',
    group: group('Customers', 'neighborhood may be listed twice', 'neighborhoods may be listed twice', '/admin/dispatch?tab=gate-codes&view=review') },
  { prefix: 'visit-billed-twice:', category: 'billing', load: loadBilledTwice, done: 'Only one bill is left for the visit',
    group: group('Billing', 'more visit may be billed twice', 'more visits may be billed twice', '/admin/invoices') },
  { prefix: 'visit-booked-twice:', category: 'schedule', load: loadBookedTwice, done: 'Only one is booked, or it is now in the morning email',
    group: group('Schedule', 'more visit may be booked twice', 'more visits may be booked twice', '/admin/schedule') },
  { prefix: 'home-saved-twice:', category: 'customer', load: loadHomeTwice, done: 'The home is saved once',
    group: group('Customers', 'more home is saved twice', 'more homes are saved twice', '/admin/customers') },
  { prefix: 'code-saved-twice:', category: 'customer', load: loadCodeTwice, done: 'The code is saved once',
    group: group('Customers', 'more access code is saved twice', 'more access codes are saved twice', '/admin/customers') },
];
const dailyLimit = { rings: DAILY_LIMIT, prefixes: LIMITED.map(({ prefix }) => prefix) };

const DUPLICATE_KINDS = [
  { prefix: 'customer-duplicate:', category: 'customer', load: loadCustomers, backlog: true, done: 'Merged, tied to one home, or marked as not a duplicate',
    group: group('Customers', 'possible duplicate to review', 'possible duplicates to review', '/admin/customers/duplicates') },
  ...LIMITED.map((kind) => ({ ...kind, backlog: true, dailyLimit })),
];

module.exports = { DUPLICATE_KINDS };
