'use strict';

/**
 * What people correct about the records calls make teaches the correction loop (owner 2026-12-30: "Virginia's correction should
 * count as teaching for AI"). Each one is an ai_incidents row in area 'calls', beside the ones two models agree on
 * (call-incidents.js), so the Sunday proposer counts it. A person decided, so no model is asked.
 *
 *   recordOwnerAnswer    - Right or Wrong in Agents, Waiting (agent-board.js).
 *   recordCustomerFix    - staff changed the phone, name or address of a customer that a call created.
 *   recordRepeatedLead   - staff marked a call's lead Duplicate while another call from that number has one.
 *
 * Rows hold ids and closed words only: no name, number or address. Filling in a blank is not a mistake.
 */
const logger = require('../logger');

const AREA = 'calls';
const SURFACE = 'call_records';
const SCHEMA_VERSION = 'ai-incidents.v1';
const COUNTS_FOR_MS = 30 * 86400 * 1000;
const SUMMARIES = {
  wrong_phone: 'A call saved the wrong phone number on a customer.',
  wrong_name: 'A call saved the wrong name on a customer.',
  wrong_address: 'A call saved the wrong address on a customer.',
  shared_address: 'A call saved an address that belongs to another customer.',
  repeated_leads: 'A call made another lead for a number that already had one.',
};

const digits = (value) => String(value || '').replace(/\D/g, '').slice(-10);
const words = (value) => String(value || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const FIELDS = [['wrong_phone', 'phone', digits], ['wrong_name', 'first_name', words], ['wrong_name', 'last_name', words], ['wrong_address', 'address_line1', words]];
const changedModes = (before, after) => [...new Set(FIELDS
  .filter(([, field, same]) => same(before[field]) && same(after[field]) && same(before[field]) !== same(after[field]))
  .map(([mode]) => mode))];

// The table's own keys keep one mistake from counting twice, whoever reports it first.
const save = (conn, rows) => conn('ai_incidents').insert(rows.map(({ mode, key, evidenceId, evidenceType, by, at, right }) => ({
  area: AREA, surface: SURFACE, failure_mode: mode, incident_key: key, evidence_type: evidenceType, evidence_id: evidenceId,
  disposition: right ? 'not_a_mistake' : 'confirmed_mistake', prompt_version: null, produced_at: at || null,
  summary: right ? null : SUMMARIES[mode], adjudication: JSON.stringify({ rule: evidenceType, staff_user_id: by || null }), schema_version: SCHEMA_VERSION,
}))).onConflict().ignore();

const creatingCall = (conn, customerId) => conn('call_log').where({ customer_id: customerId })
  .whereRaw("metadata->>'created_customer_id' = ?", [String(customerId)]).first('id', 'created_at');

// What each question is about, as [failure mode, incident keys].
const ABOUT = {
  mixed_up_caller: ({ call_id: call }) => ['wrong_phone', [String(call)]],
  shared_address: ({ property_id: property }) => ['shared_address', [`property:${property}`]],
  repeated_leads: ({ lead_ids: leads }) => ['repeated_leads', leads.slice(1).map((id) => `lead:${id}`)],
};

/** In the caller's transaction: the tap and what it teaches are saved together. A wrong phone belongs to the call that made the
 * customer, as in recordCustomerFix, even when a later call raised the question. */
async function recordOwnerAnswer(conn, { key, kind, refs, at, answer, by }) {
  if (!ABOUT[kind]) return;
  const maker = kind === 'mixed_up_caller' && await creatingCall(conn, refs.customer_id);
  const [mode, keys] = ABOUT[kind](maker ? { call_id: maker.id } : refs);
  await save(conn, keys.map((incident, i) => ({ mode, key: incident, evidenceType: 'owner_answer', evidenceId: `${key}:${i}`, by, at, right: answer === 'right' })));
}

// A failure here never undoes or blocks the save staff just made.
async function quietly(what, work) {
  try { return await work(); } catch (err) {
    logger.warn(`[people-corrections] ${what} not recorded: ${err.code || err.name}`);
    return undefined;
  }
}

const recordCustomerFix = ({ before, after, by, now = new Date(), conn = require('../../models/db') }) => quietly('customer fix', async () => {
  const modes = changedModes(before, after);
  if (!modes.length || now - new Date(before.created_at) > COUNTS_FOR_MS) return;
  const call = await creatingCall(conn, before.id);
  if (!call) return;
  await save(conn, modes.map((mode) => ({ mode, key: String(call.id), evidenceType: 'staff_customer_fix', evidenceId: `${call.id}:${mode}`, by, at: call.created_at })));
});

const recordRepeatedLead = ({ lead, by, now = new Date(), conn = require('../../models/db') }) => quietly('repeated lead', async () => {
  if (lead.status !== 'duplicate' || lead.first_contact_channel !== 'call' || digits(lead.phone).length < 10 || now - new Date(lead.created_at) > COUNTS_FOR_MS) return;
  const other = await conn('leads').where({ first_contact_channel: 'call' }).whereNot({ id: lead.id }).whereNull('deleted_at')
    .where('created_at', '>=', new Date(now - COUNTS_FOR_MS)).whereRaw("right(regexp_replace(coalesce(phone, ''), '\\D', '', 'g'), 10) = ?", [digits(lead.phone)]).first('id');
  if (!other) return;
  await save(conn, [{ mode: 'repeated_leads', key: `lead:${lead.id}`, evidenceType: 'staff_lead_duplicate', evidenceId: String(lead.id), by, at: lead.created_at }]);
});

module.exports = { SURFACE, recordOwnerAnswer, recordCustomerFix, recordRepeatedLead };
