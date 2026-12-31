'use strict';

/**
 * What Claude may do without asking, and Undo (owner "Okay, go." 2026-12-30). Two kinds, and nothing else:
 *   - a lead's status that the portal's own records prove: its quote went out or was opened, or it repeats an open lead by
 *     the nightly sweep's own rule (lead-repeat-sweep.js). A phone that only matches a customer asks: a customer can want
 *     a second service.
 *   - a new draft of a staff document, for a step-by-step procedure, when no draft waits and nothing near the words can be about pay. It is never issued here.
 * At most 10 an hour; after that, and for anything he undid once, it is a card. The write checks the proof again.
 * What undoes it is saved in the transaction that writes the change, so there is never a change here without its Undo.
 * This list is separate from the "Ask me first" switch and never reads it.
 */
const { AsyncLocalStorage } = require('node:async_hooks');
const db = require('../models/db');
const documents = require('./staff-documents');
const sweep = require('./lead-repeat-sweep');
const { applyLeadsAwaitingContactFilter } = require('./lead-waiting-queue');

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

// A database error's message holds the phone it looked for, so only its code or name goes on.
const noPhone = (err) => { throw new Error(`The lead could not be read or changed (${err.code || err.name}).`); };

/** The lead and the open one it repeats, or null. Only a lead the nightly sweep would look at, and never one with
 * a quote or one a person opened again. */
async function repeatOf(id) {
  const lead = await applyLeadsAwaitingContactFilter(db('leads'), db).where({ id }).whereNull('estimate_id').first();
  if (!lead || await wasDuplicate(id)) return null;
  const { root } = await sweep.resolveRepeatRoot(db, lead).catch(noPhone);
  return root ? { lead, root } : null;
}

async function leadProof(input) {
  if (Object.keys(input).length !== 2 || !UUID.test(String(input.lead_id))) return null;
  const quoted = Object.hasOwn(BY_QUOTE, String(input.new_status));
  const proof = quoted ? await quoteProves(input.lead_id, input.new_status) : input.new_status === 'duplicate' && await repeatOf(input.lead_id) && { repeats: true };
  return proof ? { target: input.lead_id.toLowerCase(), pins: { _proof: proof } } : null;
}

// Policies and forms, where pay terms are kept, always ask. In a procedure any number or word that can be about pay asks too.
// Too many cards is the safe mistake.
const MAYBE_PAY = /\d|[$%]|\b(?:\w*pa(?:y|id)\w*|stipends?|allowances?|per diem|gratuit\w*|spiffs?|severance|garnish\w*|retirement|401k?|insurance|wages?|salar\w*|commission\w*|bonus\w*|hour\w*|overtime|offer\w*|compensat\w*|rates?|tips?|reimburs\w*|mileage|pto|vacation|holidays?|leave|sick|benefits?|raises?|incentives?|rewards?|deduct\w*|earn\w*|money|dollars?|cash|split|share\w*|deposit\w*|half|double|percent\w*|receive\w*|sales?|sold|target\w*|quota\w*|loans?|advance\w*|fines?|charg\w*|cost\w*|fees?|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\w+teen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|triple|premium\w*|tax\w*|withh\w*|days? off|time off|comp|profit\w*|accru\w*|equity|stock options?|one|per|amounts?|differential\w*|flat|gets?|given|owed?|draws?|1099|w-?2)\b/i;
const LEVEL = /^(#+) /;
/** Every heading over a place in the document: they can say what its words do not. */
function headingsOver(body, at) {
  const over = [];
  for (const line of body.slice(0, at).split('\n')) {
    const level = LEVEL.exec(line)?.[1].length;
    if (level) over.splice(0, over.length, ...over.filter((one) => one.level < level), { level, line });
  }
  return over.map(({ line }) => line);
}
/** What says what an edit is about: the headings over it, the paragraph before, and its own paragraph, list or table. */
function around(body, at, length) {
  const start = body.lastIndexOf('\n\n', Math.max(0, body.lastIndexOf('\n\n', at) - 1));
  const end = body.indexOf('\n\n', at + length);
  const near = body.slice(Math.max(0, start), end < 0 ? undefined : end).split('\n');
  // The number a heading starts with is not pay. 401(k) and W-2 are.
  return [...headingsOver(body, at), ...near].map((line) => (LEVEL.test(line) ? line.replace(/^#+ \d+[.)] /, '') : line)).join('\n');
}

async function draftProof({ document, edits, version: read }) {
  const papers = await db('document_templates as paper').where('paper.audience', 'staff').where('paper.staff_kind', 'procedure')
    .join('document_template_versions as version', 'version.template_id', 'paper.id').distinctOn('paper.id')
    .orderBy([{ column: 'paper.id' }, { column: 'version.version_number', order: 'desc' }])
    .select('paper.id', 'version.id as version_id', 'version.version_number', 'version.title', 'version.body', 'version.published_at');
  const [paper, ...more] = papers.filter(({ title }) => title.trim().toLowerCase() === String(document).trim().toLowerCase());
  if (!paper || more.length || !paper.published_at || (read && read !== paper.version_number)) return null;
  // A year in the title is not pay.
  const words = [paper.title.replace(/\b20\d\d\b/g, '')];
  let body = paper.body;
  // Each edit is read where it lands, after the ones before it, as the save makes them.
  for (const { old_text: from, new_text: to } of edits) {
    const at = body.indexOf(from);
    if (at < 0) return null;
    words.push(from, to, around(body, at, from.length));
    body = body.slice(0, at) + to + body.slice(at + from.length);
    words.push(around(body, at, to.length));
  }
  return words.some((text) => MAYBE_PAY.test(String(text).replace(/_/g, ' '))) ? null : { target: paper.id, version: paper.version_id, pins: { version: paper.version_number } };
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

const running = new AsyncLocalStorage();
/** Makes the change with its place, so the write itself keeps what undoes it. */
const during = (place, { version }, work) => running.run({ place, version }, work);
/** The document version that was looked at, while Claude saves a draft without asking. */
const version = () => running.getStore()?.version;
/** Called inside the write's transaction. Does nothing for a change he tapped. */
async function keep(trx, actionId, undo) {
  const { place } = running.getStore() || {};
  if (!place) return;
  const [row] = await trx('claude_done').where({ id: place }).update({ action_id: actionId, undo: JSON.stringify(undo) }).returning(['change', 'target', 'technician_id']);
  // Undone while this waited for the record: his no counts, and nothing of this is kept.
  if (await trx('claude_done').where({ change: row.change, target: row.target }).whereNotNull('undone_at').first('id')) throw new Error('The owner undid this same change. Nothing was changed. Ask again and he gets a card.');
  // So does what he said to a card like it in the meantime.
  if (await require('./intelligence-bar/voice-waiting').heSaid(row.technician_id, row.change, trx)) throw new Error('The owner just wrote on a request like this one. Nothing was changed. Ask again and he gets a card.');
}

/** Files the repeat with the nightly sweep's own locked write, if it is still one. The sweep never files that lead again. */
async function fileRepeat(leadId, actionId) {
  const repeat = await repeatOf(leadId);
  if (!repeat) return { filed: false };
  const { filed, bridged } = await sweep.fileRepeat(db, { ...repeat, by: 'Intelligence Bar', also: (trx, move) => keep(trx, actionId, { was: 'new', now: 'duplicate', move, quote: null, root: String(repeat.root.id) }) }).catch(noPhone);
  return { filed, bridged, lead: repeat.lead };
}

const lastMove = (conn, leadId) => conn('lead_activities').where({ lead_id: leadId, activity_type: 'status_change' }).max('id as id').first();

/** Each says whether the record still held what Claude wrote, and so was put back. */
const UNDO = {
  update_lead_status: async (trx, { target, undo }) => {
    // Another quote since is another story.
    const lead = await trx('leads').where({ id: target, status: undo.now, estimate_id: undo.quote }).whereNull('deleted_at').forUpdate().first('id', 'extracted_data');
    if (!lead || (await lastMove(trx, target)).id !== undo.move) return false;
    // Tied to another lead since.
    if (undo.root && lead.extracted_data?.duplicate_of_lead_id !== undo.root) return false;
    await trx('leads').where({ id: target }).update({ status: undo.was, ...(undo.root && { extracted_data: trx.raw("extracted_data - 'duplicate_of_lead_id'") }), updated_at: trx.fn.now() });
    await trx('lead_activities').insert({ lead_id: target, activity_type: 'status_change', description: `Status: ${undo.now} → ${undo.was}`, performed_by: 'Owner', metadata: JSON.stringify({ undo: true }) });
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

module.exports = { MAYBE_PAY, MAX_AN_HOUR, provenBy, reserve, release, during, version, keep, fileRepeat, undoIt };
