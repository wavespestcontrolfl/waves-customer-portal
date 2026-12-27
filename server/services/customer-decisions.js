'use strict';

/**
 * What the owner decided about one customer, visit or bill (customer_decisions, owner 2026-12-26). Agents read it before they
 * say what to do. It is context: nothing here stops a charge, a text or a visit, and the card says so.
 */
const { etDateString, etCalendarDayOf } = require('../utils/datetime-et');
const { validDateOnly } = require('../utils/date-only');
const { customerCodeRedactor } = require('./customer-code-redactor');

const ACTIONS = {
  no_charge: 'Do not charge',
  no_reminders: 'Do not send payment reminders',
  keep_visit: 'Keep the visit',
  no_visit: 'Do not schedule or go',
  price_set: 'The price is right as it is',
  settled: 'Settled, do not raise it again',
  other: 'Decision',
};
const addressOf = (row) => [row.address_line1, row.address_line2, row.city].filter(Boolean).join(', ');
// Where a visit was booked: its own stamp when it has one, since a home's address can be edited later.
const bookedAt = (row) => (row.service_address_line1 ? [row.service_address_line1, row.service_address_line2, row.service_address_city].filter(Boolean).join(', ') : addressOf(row));
const HOME = ['t.service_address_line1', 't.service_address_line2', 't.service_address_city', 'p.address_line1', 'p.address_line2', 'p.city'];
const TARGETS = {
  invoice: { rows: (conn) => conn('invoices as t').select('t.id', 't.invoice_number'), label: (row) => `invoice ${row.invoice_number}` },
  visit: {
    rows: (conn) => conn('scheduled_services as t').leftJoin('customer_properties as p', { 'p.id': 't.property_id', 'p.customer_id': 't.customer_id' }).select('t.id', 't.service_type', 't.scheduled_date', 't.window_start', ...HOME),
    label: (row) => `${row.service_type} on ${etCalendarDayOf(row.scheduled_date)}${row.window_start ? ` at ${String(row.window_start).slice(0, 5)}` : ''}, ${bookedAt(row) || 'no home on record'}`,
  },
  home: { rows: (conn) => conn('customer_properties as t').select('t.id', 't.address_line1', 't.address_line2', 't.city'), label: (row) => `the home at ${addressOf(row)}` },
};
const MAX_WORDS = 500;

const refusal = (error, code) => ({ error, code });
const listOf = (value) => (Array.isArray(value) ? value : JSON.parse(value || '[]'));
const keyOf = (targets) => targets.map((t) => `${t.type}:${t.id}`).sort().join(',');
const day = (value) => (value ? etCalendarDayOf(value) : null);

/** Masks every access code in this customer's free text: every place a code is filed, for every home (customer-code-redactor.js). */
async function codeMasker(conn, customerId) {
  const mask = await customerCodeRedactor(conn, customerId);
  return (text) => mask(String(text || ''));
}

/** Every target, in the order asked, with its label, only when it is this customer's own. Two that read the same also carry their id. */
async function namedTargets(conn, customerId, targets, mask) {
  const named = [];
  for (const [type, { rows: read, label }] of Object.entries(TARGETS)) {
    const ids = [...new Set(targets.filter((t) => t.type === type).map((t) => t.id))];
    if (!ids.length) continue;
    named.push(...(await read(conn).where('t.customer_id', customerId).whereIn('t.id', ids)).map((row) => ({ type, id: row.id, label: mask(label(row)) })));
  }
  const place = (target) => targets.findIndex((t) => t.type === target.type && t.id === target.id);
  named.sort((a, b) => place(a) - place(b));
  const twice = (label) => named.filter((other) => other.label === label).length > 1;
  return named.map((target) => (twice(target.label) ? { ...target, label: `${target.label} (${target.id.slice(0, 8)})` } : target));
}

// Two answers to one question: the later one ends the earlier.
const SAME_QUESTION = [['keep_visit', 'no_visit']];
/** The open decisions a new one would end: the same action, or its opposite, on the same things. */
async function wouldReplace(conn, customerId, action, targets) {
  const open = await conn('customer_decisions').where({ customer_id: customerId }).whereIn('action', SAME_QUESTION.find((pair) => pair.includes(action)) || [action]).whereNull('ended_at').orderBy('recorded_at').select('id', 'targets', 'words');
  return open.filter((old) => keyOf(listOf(old.targets)) === keyOf(targets)).map(({ id, words }) => ({ id, words }));
}

/** Checks a decision, names what it covers and what it replaces. Reads only. */
async function planDecision(conn, input) {
  const customer = await conn('customers').where({ id: input.customer_id }).whereNull('deleted_at').first('id', 'first_name', 'last_name');
  if (!customer) return refusal('That customer was not found.', 'not_found');
  if (!Object.hasOwn(ACTIONS, input.action)) return refusal('Say what is decided: no charge, no reminders, keep the visit, and so on.', 'no_action');
  const words = String(input.words || '').replace(/\s+/g, ' ').trim();
  if (!words || words.length > MAX_WORDS) return refusal(`Give the words of the decision, up to ${MAX_WORDS} characters.`, 'words');
  const mask = await codeMasker(conn, customer.id);
  if (mask(words) !== words) return refusal('That sounds like it holds a code. Codes have their own fields on the customer.', 'a_code');
  const today = etDateString();
  const endsOn = input.ends_on || null;
  if (endsOn && (!validDateOnly(endsOn) || endsOn < today)) return refusal('The end day must be today or later.', 'ends_on');
  const asked = [...new Map((input.targets || []).map((t) => [`${t.type}:${t.id}`, { type: t.type, id: t.id }])).values()];
  const targets = await namedTargets(conn, customer.id, asked, mask);
  if (targets.length !== asked.length) return refusal('One of those bills, visits or homes is not this customer\'s. Nothing was saved.', 'not_theirs');
  // An older decision can hold a code that was filed after it was saved.
  const replaces = (await wouldReplace(conn, customer.id, input.action, targets)).map((old) => ({ id: old.id, words: mask(old.words) }));
  return { customer, action: input.action, words, endsOn, decidedOn: today, targets, replaces };
}

/**
 * Saves it and ends the ones the plan said it replaces; every row stays. Null, and nothing saved, when anything the plan
 * showed has changed: the customer is gone, a target is no longer theirs or reads differently, or other decisions would end.
 * A merge takes this same customer lock before it moves records, so the targets are read under it and never locked themselves.
 */
async function saveDecision(conn, plan, { recordedBy = null, source = 'bar' } = {}) {
  return conn.transaction(async (trx) => {
    if (!await trx('customers').where({ id: plan.customer.id }).whereNull('deleted_at').forUpdate().first('id')) return null;
    const targets = plan.targets.map(({ type, id }) => ({ type, id }));
    if (JSON.stringify(await namedTargets(trx, plan.customer.id, targets, await codeMasker(trx, plan.customer.id))) !== JSON.stringify(plan.targets)) return null;
    const same = (await wouldReplace(trx, plan.customer.id, plan.action, targets)).map((old) => old.id);
    if (same.join() !== plan.replaces.map((old) => old.id).join()) return null;
    const [row] = await trx('customer_decisions').insert({
      customer_id: plan.customer.id, action: plan.action, targets: JSON.stringify(targets), words: plan.words,
      decided_on: plan.decidedOn, ends_on: plan.endsOn, source, recorded_by: recordedBy,
    }).returning('id');
    if (same.length) await trx('customer_decisions').whereIn('id', same).update({ ended_at: trx.fn.now(), replaced_by: row.id });
    return { id: row.id, replaced: same.length };
  });
}

/** Ends one of this customer's open decisions. */
const endDecision = (conn, customerId, id) => conn('customer_decisions').where({ id, customer_id: customerId }).whereNull('ended_at').update({ ended_at: conn.fn.now() });

/** The decisions in force now, newest first; with `asOf`, the ones in force then, as the portal knew them then. */
async function listDecisions(conn, customerId, { asOf = null } = {}) {
  const known = (query) => (asOf ? query.where('recorded_at', '<=', asOf).where((open) => open.whereNull('ended_at').orWhere('ended_at', '>', asOf)) : query.whereNull('ended_at'));
  const rows = await conn('customer_decisions').where({ customer_id: customerId }).modify(known)
    .where((open) => open.whereNull('ends_on').orWhere('ends_on', '>=', etDateString(asOf || new Date())))
    .orderBy([{ column: 'decided_on', order: 'desc' }, { column: 'recorded_at', order: 'desc' }]);
  if (!rows.length) return [];
  const mask = await codeMasker(conn, customerId);
  const named = await namedTargets(conn, customerId, rows.flatMap((row) => listOf(row.targets)), mask);
  return rows.map((row) => {
    const targets = listOf(row.targets);
    return {
      id: row.id, action: row.action, means: ACTIONS[row.action] || ACTIONS.other, words: mask(row.words), decided_on: day(row.decided_on), ends_on: day(row.ends_on),
      targets, about: targets.length ? targets.map((t) => named.find((n) => n.type === t.type && n.id === t.id)?.label || `a ${t.type} that is gone`) : ['the whole customer'],
    };
  });
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const plainDay = (ymd) => `${MONTHS[Number(ymd.slice(5, 7)) - 1]} ${Number(ymd.slice(8, 10))}`;
/** One line a person or a model reads beside an alert. */
const sayDecision = (d) => `${plainDay(d.decided_on)}, owner said about ${d.about.join('; ')}: "${d.words}" (${d.means.toLowerCase()}${d.ends_on ? ` through ${plainDay(d.ends_on)}` : ''})`;

/** Map of customer id to the lines in force now. Customers with none are left out. */
async function decisionLines(conn, customerIds) {
  const ids = [...new Set(customerIds.filter(Boolean).map(String))];
  if (!ids.length) return new Map();
  const having = await conn('customer_decisions').whereIn('customer_id', ids).whereNull('ended_at')
    .where((open) => open.whereNull('ends_on').orWhere('ends_on', '>=', etDateString())).distinct('customer_id').pluck('customer_id');
  // One customer at a time: a long list must not take the whole connection pool. Few customers have a decision.
  const lines = new Map();
  for (const id of having) lines.set(String(id), (await listDecisions(conn, id)).map(sayDecision));
  return lines;
}

module.exports = { ACTIONS, TARGETS, MAX_WORDS, planDecision, saveDecision, endDecision, listDecisions, decisionLines, codeMasker };
