'use strict';

/**
 * What the owner decided about one customer, visit or bill (customer_decisions, owner 2026-12-26). Agents read it before they
 * say what to do. It is context: nothing here stops a charge, a text or a visit, and the card says so.
 */
const { etDateString, etCalendarDayOf } = require('../utils/datetime-et');

const ACTIONS = {
  no_charge: 'Do not charge',
  no_reminders: 'Do not send payment reminders',
  keep_visit: 'Keep the visit',
  no_visit: 'Do not schedule or go',
  price_set: 'The price is right as it is',
  settled: 'Settled, do not raise it again',
  other: 'Decision',
};
const TARGETS = {
  invoice: { table: 'invoices', label: (row) => `invoice ${row.invoice_number}`, columns: ['id', 'invoice_number'] },
  visit: { table: 'scheduled_services', label: (row) => `${row.service_type} on ${etCalendarDayOf(row.scheduled_date)}`, columns: ['id', 'service_type', 'scheduled_date'] },
  home: { table: 'customer_properties', label: (row) => `the home at ${row.address_line1}`, columns: ['id', 'address_line1'] },
};
const MAX_WORDS = 500;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const refusal = (error, code) => ({ error, code });
const listOf = (value) => (Array.isArray(value) ? value : JSON.parse(value || '[]'));
const keyOf = (targets) => targets.map((t) => `${t.type}:${t.id}`).sort().join(',');
const day = (value) => (value ? etCalendarDayOf(value) : null);

/** Every target, with its label, only when it is this customer's own. */
async function namedTargets(conn, customerId, targets) {
  const named = [];
  for (const [type, { table, label, columns }] of Object.entries(TARGETS)) {
    const ids = [...new Set(targets.filter((t) => t.type === type).map((t) => t.id))];
    if (!ids.length) continue;
    const rows = await conn(table).where({ customer_id: customerId }).whereIn('id', ids).select(columns);
    named.push(...rows.map((row) => ({ type, id: row.id, label: label(row) })));
  }
  return named;
}

/** Checks a decision and names what it covers. Reads only. */
async function planDecision(conn, input) {
  const customer = await conn('customers').where({ id: input.customer_id }).whereNull('deleted_at').first('id', 'first_name', 'last_name');
  if (!customer) return refusal('That customer was not found.', 'not_found');
  if (!Object.hasOwn(ACTIONS, input.action)) return refusal('Say what is decided: no charge, no reminders, keep the visit, and so on.', 'no_action');
  const words = String(input.words || '').replace(/\s+/g, ' ').trim();
  if (!words || words.length > MAX_WORDS) return refusal(`Give the words of the decision, up to ${MAX_WORDS} characters.`, 'words');
  const { redactAccessCodes } = require('./context-aggregator');
  if (redactAccessCodes(words) !== words) return refusal('That sounds like it holds a code. Codes have their own fields on the customer.', 'a_code');
  const today = etDateString();
  const endsOn = input.ends_on || null;
  if (endsOn && (!DAY.test(endsOn) || endsOn < today)) return refusal('The end day must be today or later.', 'ends_on');
  const asked = [...new Map((input.targets || []).map((t) => [`${t.type}:${t.id}`, { type: t.type, id: t.id }])).values()];
  const targets = await namedTargets(conn, customer.id, asked);
  if (targets.length !== asked.length) return refusal('One of those bills, visits or homes is not this customer\'s. Nothing was saved.', 'not_theirs');
  return { customer, action: input.action, words, endsOn, decidedOn: today, targets };
}

/** Saves it. The same decision on the same things replaces the one before; both rows stay. */
async function saveDecision(conn, plan, { recordedBy = null, source = 'bar' } = {}) {
  return conn.transaction(async (trx) => {
    await trx('customers').where({ id: plan.customer.id }).forUpdate().first('id');
    const targets = plan.targets.map(({ type, id }) => ({ type, id }));
    const [row] = await trx('customer_decisions').insert({
      customer_id: plan.customer.id, action: plan.action, targets: JSON.stringify(targets), words: plan.words,
      decided_on: plan.decidedOn, ends_on: plan.endsOn, source, recorded_by: recordedBy,
    }).returning('id');
    const open = await trx('customer_decisions').where({ customer_id: plan.customer.id, action: plan.action }).whereNull('ended_at').whereNot({ id: row.id }).select('id', 'targets');
    const same = open.filter((old) => keyOf(listOf(old.targets)) === keyOf(targets)).map((old) => old.id);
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
  const named = await namedTargets(conn, customerId, rows.flatMap((row) => listOf(row.targets)));
  return rows.map((row) => {
    const targets = listOf(row.targets);
    return {
      id: row.id, action: row.action, means: ACTIONS[row.action] || ACTIONS.other, words: row.words, decided_on: day(row.decided_on), ends_on: day(row.ends_on),
      targets, about: targets.length ? targets.map((t) => named.find((n) => n.type === t.type && n.id === t.id)?.label || `a ${t.type} that is gone`) : ['the whole customer'],
    };
  });
}

module.exports = { ACTIONS, TARGETS, MAX_WORDS, planDecision, saveDecision, endDecision, listDecisions };
