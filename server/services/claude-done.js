'use strict';

/**
 * What Claude may do without asking, and Undo (owner "Okay, go." 2026-12-30). Two kinds, and nothing else:
 *   - a lead's status that the portal's own records prove: its quote went out or was opened, or it repeats an open lead by
 *     the nightly sweep's own rule (lead-repeat-sweep.js). A phone that only matches a customer asks: a customer can want
 *     a second service.
 *   - a new draft of a staff document, when no draft waits and nothing in it can be about pay. It is never issued here.
 * At most 10 an hour; after that, and for anything he undid once, it is a card. The write checks the proof again.
 * This list is separate from the "Ask me first" switch and never reads it.
 */
const db = require('../models/db');
const documents = require('./staff-documents');
const { resolveRepeatRoot } = require('./lead-repeat-sweep');

const MAX_AN_HOUR = 10;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

// A lead moved only forward, to a stage its own quote shows it reached. Anything else asks: another stage, words added to the
// record, a lead found by name, or a quote that is not this lead's.
const BY_QUOTE = {
  estimate_sent: { from: ['new', 'contacted'], stamps: ['sent_at'] },
  estimate_viewed: { from: ['new', 'contacted', 'estimate_sent'], stamps: ['sent_at', 'viewed_at'] },
};

async function quoteProves(id, status) {
  const { from, stamps } = BY_QUOTE[status];
  return db('leads as lead').join('estimates as quote', 'quote.id', 'lead.estimate_id')
    .where('lead.id', id).whereNull('lead.deleted_at').whereIn('lead.status', from)
    .where((q) => { stamps.forEach((stamp) => q.whereNotNull(`quote.${stamp}`)); }).first('lead.status', 'lead.estimate_id');
}

// Closed as a duplicate before and open now: a person opened it again.
const wasDuplicate = (id) => db('lead_activities').where({ lead_id: id }).whereRaw("(description ILIKE '%duplicate%' OR metadata->>'status' = 'duplicate')").first('id');

/** Never a lead with a quote, and never one a person opened again. */
async function repeatProves(id) {
  const lead = await db('leads').where({ id }).whereIn('status', ['new', 'contacted']).whereNull('deleted_at').whereNull('estimate_id').first();
  if (!lead || await wasDuplicate(id) || !(await resolveRepeatRoot(db, lead)).root) return null;
  return Object.fromEntries(['status', 'estimate_id', 'phone', 'customer_id', 'first_name', 'last_name'].map((key) => [key, lead[key]]));
}

async function leadProof(input) {
  if (Object.keys(input).length !== 2 || !UUID.test(String(input.lead_id))) return null;
  const quoted = Object.hasOwn(BY_QUOTE, String(input.new_status));
  const proof = quoted ? await quoteProves(input.lead_id, input.new_status) : input.new_status === 'duplicate' && await repeatProves(input.lead_id);
  return proof ? { target: input.lead_id.toLowerCase(), pins: { _proof: proof } } : null;
}

// Any number or word that can be about pay sends the draft to him. Too many cards is the safe mistake.
const MAYBE_PAY = /\d|[$%]|\b(?:pay|paid|pays|payroll|unpaid|wages?|salar\w*|commission\w*|bonus\w*|hour\w*|overtime|offer\w*|compensat\w*|rates?|tips?|reimburs\w*|mileage|pto|vacation|holidays?|leave|sick|benefits?|raises?|incentives?|rewards?|deduct\w*|earn\w*|money|dollars?|cash|split|share\w*|draws?|1099|w-?2)\b/i;
/** The heading an edit stands under can say what its words do not. */
const headingOver = (body, words) => (body.slice(0, body.indexOf(words)).match(/^#+ .*$/gm) || []).pop() || '';

async function draftProof({ document, edits, version: read }) {
  const papers = await db('document_templates as paper').where('paper.audience', 'staff').whereIn('paper.staff_kind', ['policy', 'procedure', 'form'])
    .join('document_template_versions as version', 'version.template_id', 'paper.id').distinctOn('paper.id')
    .orderBy([{ column: 'paper.id' }, { column: 'version.version_number', order: 'desc' }])
    .select('paper.id', 'version.version_number', 'version.title', 'version.body', 'version.published_at');
  const [paper, ...more] = papers.filter(({ title }) => title.trim().toLowerCase() === String(document).trim().toLowerCase());
  if (!paper || more.length || !paper.published_at || (read && read !== paper.version_number) || edits.some((edit) => !paper.body.includes(edit.old_text))) return null;
  // A year in the title or a numbered heading is not pay.
  const names = [paper.title, ...edits.map((edit) => headingOver(paper.body, edit.old_text))].map((name) => name.replace(/\d/g, ''));
  const words = [...names, ...edits.flatMap((edit) => [edit.old_text, edit.new_text])];
  return words.some((text) => MAYBE_PAY.test(String(text).replace(/_/g, ' '))) ? null : { target: paper.id, pins: { version: paper.version_number } };
}

const PROOFS = { update_lead_status: leadProof, draft_staff_document: draftProof };

/** Which record this change is on and what the write must still find there (`pins`), or null: then he is asked. */
const provenBy = async ({ change, input }) => (Object.hasOwn(PROOFS, change) ? PROOFS[change](input) : null);

/** Takes one of this hour's places, or null. One chat at a time counts. */
async function reserve(technicianId, change, target) {
  return db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`claude-done:${technicianId}`]);
    if (await trx('claude_done').where({ change, target }).whereNotNull('undone_at').first('id')) return null;
    const { count } = await trx('claude_done').where({ technician_id: technicianId }).where('created_at', '>', trx.raw("now() - interval '1 hour'")).count().first();
    return Number(count) >= MAX_AN_HOUR ? null : (await trx('claude_done').insert({ technician_id: technicianId, change, target }).returning('id'))[0].id;
  });
}

/** Nothing happened, so its place is free again. */
const release = (id) => db('claude_done').where({ id }).del();

const lastMove = (conn, leadId) => conn('lead_activities').where({ lead_id: leadId, activity_type: 'status_change' }).max('id as id').first();

const KEEPS = {
  update_lead_status: async (target, result) => ({ was: result.old_status, now: result.new_status, move: (await lastMove(db, target)).id }),
  draft_staff_document: async (_target, result) => ({ version_id: result.version_id }),
};
/** The change is made: what puts it back is kept with it. */
async function made(id, { change, target }, actionId, result) {
  await db('claude_done').where({ id }).update({ action_id: actionId, undo: JSON.stringify(await KEEPS[change](target, result)) });
}

/** Each says whether the record still held what Claude wrote, and so was put back. */
const UNDO = {
  update_lead_status: async (trx, { target, undo }) => {
    const lead = await trx('leads').where({ id: target, status: undo.now }).whereNull('deleted_at').forUpdate().first('id');
    if (!lead || (await lastMove(trx, target)).id !== undo.move) return false;
    await trx('leads').where({ id: target }).update({ status: undo.was, updated_at: trx.fn.now() });
    await trx('lead_activities').insert({ lead_id: target, activity_type: 'status_change', description: `Status: ${undo.now} → ${undo.was} (undone by the owner)`, performed_by: 'Owner' });
    return true;
  },
  draft_staff_document: (trx, { target, undo, technician_id: id }) => documents.withdrawDraft(trx, target, undo.version_id, { role: 'admin', id }),
};

/** 'undone', 'changed' when the record moved on since, or null when there is nothing of his to undo. */
async function undoIt(technicianId, id) {
  if (!UUID.test(String(id))) return null;
  return db.transaction(async (trx) => {
    const row = await trx('claude_done').where({ id, technician_id: technicianId }).whereNull('undone_at').whereNotNull('undo').forUpdate().first();
    if (!row) return null;
    if (!await UNDO[row.change](trx, row)) return 'changed';
    await trx('claude_done').where({ id }).update({ undone_at: trx.fn.now() });
    return 'undone';
  });
}

module.exports = { MAX_AN_HOUR, provenBy, reserve, release, made, undoIt };
