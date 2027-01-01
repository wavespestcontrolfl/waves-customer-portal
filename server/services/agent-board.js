'use strict';

/**
 * For the owner in Agents, Waiting (owner "Yes" 2026-12-30), beside the suggested fixes (ai-incidents/suggested-fixes.js):
 *   questions - something the AI saved from a call that may be a mix-up. He taps Right or Wrong. The tap changes no
 *               record: it goes to the correction loop (ai-incidents/people-corrections.js). Never asks how a call was routed (owner 2026-12-28).
 *   calls     - call review cards that are his to decide (call-cards-waiting.js).
 *   audits    - checks on the agents that found a problem. One that passed is never here.
 *
 * Worked out from the records at each read, so nothing polls and no model runs. A question goes away by itself after two
 * weeks, or when the record is put right. No list has a limit (owner "don't cap the daily questions"). An address heard one way and saved another is not asked here: the call review
 * cards already ask it.
 */
const crypto = require('crypto');
const db = require('../models/db');
const { fullName } = require('./admin-alert-names');
const { missedAgents } = require('./morning-ops-agent-audit');
const { savedLines } = require('./agent-lines');
const { displayPhone } = require('./tech-line');
const SuggestedFixes = require('./ai-incidents/suggested-fixes');
const CallCards = require('./call-cards-waiting');
const { recordOwnerAnswer } = require('./ai-incidents/people-corrections');
const { whereNotSandboxCall, VOICE_RELAY_SANDBOX_SOURCE, TECH_VOICE_SOURCE } = require('./voice-agent/relay-protocol');
const { etDateString } = require('../utils/datetime-et');

const SHOWS_MS = 14 * 86400 * 1000;
const ANSWERS = { questions: ['right', 'wrong'], audits: ['done'] };
// The caller speaks for someone else's home. A spouse, a tenant or a buyer is the customer.
const OUTSIDERS = ['employee', 'real_estate_agent', 'lender', 'other'];
const CALLERS = { employee: 'An employee', real_estate_agent: 'A real estate agent', lender: 'A lender', other: 'Not the customer' };
const HOUSEHOLD = ['spouse_partner', 'family_member'];

const nameOf = (row) => fullName(row) || 'No name';
const last10 = (column) => `right(regexp_replace(coalesce(${column}, ''), '\\D', '', 'g'), 10)`;
const houseNumber = (column) => `substring(${column} from '^\\s*(\\d+)')`;
const digest = (value) => crypto.createHash('md5').update(value).digest('hex');

/** The home on the record is the one the call was about, but the phone on it is the caller's, who does not live there. */
async function mixedUpCallers(conn, since) {
  const x = 'cl.ai_extraction_enriched';
  const { rows } = await conn.raw(`
    SELECT DISTINCT ON (c.id) c.id AS customer_id, c.first_name, c.last_name, c.address_line1, c.phone, cl.id AS call_id, cl.created_at AS at,
      ${x}->'caller'->>'relationship_to_property' AS relationship
    FROM call_log cl JOIN customers c ON c.id = cl.customer_id
    WHERE cl.created_at >= ? AND cl.direction = 'inbound' AND coalesce(cl.source, '') <> ALL(?) AND c.deleted_at IS NULL AND c.created_at >= cl.created_at - interval '30 days'
      AND ${last10('c.phone')} = ${last10('cl.from_phone')} AND ${last10('c.phone')} <> ''
      AND ${houseNumber('c.address_line1')} = ${houseNumber(`(${x}->'property'->'service_address'->>'street_line_1')`)}
      AND (${x}->'caller'->>'relationship_to_property' = ANY(?)
        OR (coalesce(${x}->'caller'->>'relationship_to_property', 'unknown') = 'unknown'
          AND ${last10(`${x}->'secondary_contact'->>'phone_e164'`)} NOT IN ('', ${last10('c.phone')})
          AND NOT coalesce(${x}->'secondary_contact'->>'role', 'unknown') = ANY(?)))
    ORDER BY c.id, cl.created_at DESC`, [since, [VOICE_RELAY_SANDBOX_SOURCE, TECH_VOICE_SOURCE], OUTSIDERS, HOUSEHOLD]);
  return rows.map((row) => ({
    key: `caller:${row.customer_id}`, kind: 'mixed_up_caller', title: `Right phone for ${nameOf(row)}?`, fact: displayPhone(row.phone), place: row.address_line1,
    rows: [{ label: 'Saved phone', value: displayPhone(row.phone) }, { label: 'Caller', value: CALLERS[row.relationship] || 'Did not say' }], customer_id: row.customer_id, at: row.at, refs: { customer_id: row.customer_id, call_id: row.call_id },
  }));
}

/** A call saved a home that a customer on another account already had. */
async function sharedAddresses(conn, since) {
  const { rows } = await conn.raw(`
    SELECT DISTINCT ON (p.id) p.id AS property_id, p.address_line1, p.created_at AS at, c.id AS customer_id, c.first_name, c.last_name,
      oc.id AS other_id, oc.first_name AS other_first, oc.last_name AS other_last
    FROM customer_properties p JOIN customers c ON c.id = p.customer_id
      JOIN customer_properties o ON o.address_key = p.address_key AND o.customer_id <> p.customer_id AND o.active AND o.created_at < p.created_at
      JOIN customers oc ON oc.id = o.customer_id
    WHERE p.source = 'call_pipeline' AND p.active AND p.created_at >= ? AND c.deleted_at IS NULL AND oc.deleted_at IS NULL
      AND (c.account_id = oc.account_id) IS NOT TRUE
    ORDER BY p.id, o.created_at`, [since]);
  return rows.map((row) => ({
    key: `address:${row.property_id}`, kind: 'shared_address', title: `Right address for ${nameOf(row)}?`, fact: row.address_line1,
    rows: [{ label: 'Saved address', value: row.address_line1 }, { label: 'Also saved for', value: nameOf({ first_name: row.other_first, last_name: row.other_last }) }], customer_id: row.customer_id, at: row.at,
    refs: { customer_id: row.customer_id, other_customer_id: row.other_id, property_id: row.property_id },
  }));
}

/** Calls from one number made more than one lead, and nobody has marked the extra ones Duplicate. */
async function repeatedLeads(conn, since) {
  const { rows } = await conn.raw(`
    SELECT array_agg(id ORDER BY created_at, id) AS ids, max(phone) AS phone, max(customer_id::text) AS customer_id, max(created_at) AS at,
      json_agg(json_build_object('first_name', first_name, 'last_name', last_name) ORDER BY created_at, id) AS people
    FROM leads WHERE first_contact_channel = 'call' AND created_at >= ? AND deleted_at IS NULL AND status IS DISTINCT FROM 'duplicate' AND ${last10('phone')} <> ''
    GROUP BY ${last10('phone')} HAVING count(*) > 1 ORDER BY max(created_at) DESC`, [since]);
  return rows.map(({ ids, phone, customer_id: customerId, at, people }) => {
    const names = [...new Set(people.map(nameOf))].join(', ');
    return {
      key: `leads:${digest(ids.join())}`, kind: 'repeated_leads', title: `Right to make ${ids.length} leads for one phone number?`, fact: names,
      rows: [{ label: 'Phone', value: displayPhone(phone) }, { label: 'Leads', value: names }], customer_id: customerId, at, refs: { lead_ids: ids },
    };
  });
}

const CALL_MISTAKES = {
  is_lead_false_positive: 'A call was saved as a lead, but was not one',
  is_lead_missed: 'A lead called and was not saved as one',
  is_spam_false_positive: 'A real caller was marked as spam',
  is_spam_missed: 'A spam call was not marked as spam',
  is_voicemail_false_positive: 'A real conversation was marked as voicemail',
  is_voicemail_missed: 'A voicemail was not marked as voicemail',
  appointment_agreed_false_positive: 'A visit was marked as agreed, but was not',
  appointment_agreed_missed: 'A visit agreed on a call was not saved',
  quote_promised_false_positive: 'A quote was marked as promised, but was not',
  quote_promised_missed: 'A quote promised on a call was not saved',
};

/** The nightly second read of calls, where two models agreed that the first got it wrong (call-incidents.js). */
async function callMistakes(conn, since) {
  const rows = await whereNotSandboxCall(conn('ai_incidents as i').joinRaw('JOIN call_log cl ON cl.id::text = i.incident_key'), 'cl.source').leftJoin('customers as c', 'c.id', 'cl.customer_id')
    .where({ 'i.area': 'calls', 'i.disposition': 'confirmed_mistake' }).where('i.adjudicated_at', '>=', since).whereIn('i.failure_mode', Object.keys(CALL_MISTAKES))
    .orderBy('i.adjudicated_at', 'desc')
    .select('i.id', 'i.failure_mode', 'cl.id as call_id', 'cl.created_at as at', 'c.id as customer_id', 'c.first_name', 'c.last_name');
  return rows.map((row) => ({
    key: `call:${row.id}`, kind: 'call_mistake', title: CALL_MISTAKES[row.failure_mode], fact: row.customer_id ? nameOf(row) : null,
    customer_id: row.customer_id, at: row.at, refs: { incident_id: row.id, call_id: row.call_id },
  }));
}

// The last good run is in the key: put away, it stays away until the agent has run and missed again.
async function missedRuns(conn, now) {
  return (await missedAgents(conn, now)).map(({ job, name, last }) => ({
    key: `missed:${job}:${last ? new Date(last).toISOString() : 'never'}`, kind: 'missed_run', title: `${name} did not run`,
    fact: last ? 'Last good run' : 'No good run on record', at: last || null, refs: { job },
  }));
}

// The day is in the key: a problem put away today shows again tomorrow if it is still there.
async function officeMacProblems(conn, now) {
  return (await savedLines(conn, now)).filter(({ need }) => need).map(({ title, lines }) => ({
    key: `lines:${etDateString(now)}:${digest(title)}`, kind: 'agent_lines', title: title.charAt(0) + title.slice(1).toLowerCase(), fact: lines.join(' '), at: null, refs: { title },
  }));
}

/** Everything the owner has not answered, newest first, `refs` included. A source that cannot be read fails the whole read: a
 * list that hides a broken check would look clean. */
async function open(technicianId, now, conn) {
  const since = new Date(now.getTime() - SHOWS_MS);
  const [answered, callers, addresses, leads, missed, lines, calls] = await Promise.all([
    conn('agent_board_answers').where({ technician_id: technicianId }).pluck('item_key'),
    mixedUpCallers(conn, since), sharedAddresses(conn, since), repeatedLeads(conn, since),
    missedRuns(conn, now), officeMacProblems(conn, now), callMistakes(conn, since),
  ]);
  const seen = new Set(answered);
  const left = (items) => items.filter(({ key }) => !seen.has(key)).sort((a, b) => new Date(b.at || now) - new Date(a.at || now));
  return { questions: left([...callers, ...addresses, ...leads]), audits: left([...missed, ...lines, ...calls]) };
}

async function list(technicianId, { now = new Date(), conn = db } = {}) {
  const shown = ({ refs, ...item }) => item;
  const [{ questions, audits }, fixes, calls] = await Promise.all([open(technicianId, now, conn), SuggestedFixes.waiting(conn), CallCards.waiting(conn)]);
  return { fixes, calls, questions: questions.map(shown), audits: audits.map(shown) };
}

/** Saves one tap. False when that item is not open, or the answer is not one it takes. */
async function answer(technicianId, { key, answer: said } = {}, { now = new Date(), conn = db, closeCard } = {}) {
  if (String(key).startsWith('card:')) return CallCards.answer(technicianId, { key, answer: said }, { closeCard, conn });
  if (String(key).startsWith('fix:')) return SuggestedFixes.answer(technicianId, { key, answer: said }, conn);
  const board = await open(technicianId, now, conn);
  const part = Object.keys(ANSWERS).find((name) => board[name].some((item) => item.key === key));
  if (!part || !ANSWERS[part].includes(said)) return false;
  const { kind, refs, at } = board[part].find((item) => item.key === key);
  await conn.transaction(async (trx) => {
    const [saved] = await trx('agent_board_answers').insert({ technician_id: technicianId, item_key: key, kind, answer: said, refs: JSON.stringify(refs) })
      .onConflict(['technician_id', 'item_key']).ignore().returning('id');
    if (saved) await recordOwnerAnswer(trx, { key, kind, refs, at, answer: said, by: technicianId });
  });
  return true;
}

module.exports = { list, answer };
