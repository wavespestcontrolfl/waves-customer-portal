'use strict';

/**
 * Requests from Claude that the records already show as done (owner "Okay, go." 2026-12-30). Such a request leaves Agents,
 * Waiting for Finished with what proved it, and the owner can put it back.
 *
 * Only requests that SET something to a value are here: reminders paused or stopped, a lead's status, a staff document's
 * draft, a social post taken off, a stock count. Each must match the record in every field it asks for; a field this file
 * does not know keeps the request waiting. Adding or removing stock, texts, charges and deletes are never here, because
 * the record cannot tell one from two. Words that only say why (a reason, a note on a count) are not part of the value.
 */
const db = require('../models/db');
const logger = require('./logger');
const { describeInventoryConversion } = require('./inventory-units');
const { LEAD_STAGE } = require('./intelligence-bar/plain-card');
const VoiceWaiting = require('./intelligence-bar/voice-waiting');

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
// Shorter words than this can be in a document by chance.
const MIN_WORDS = 20;

const said = (value) => value !== undefined && value !== null && value !== '';
const idsOf = (requests, key) => [...new Set(requests.map(({ input }) => String(input[key] || '').toLowerCase()).filter((id) => UUID.test(id)))];
const byId = (rows, key = 'id') => new Map(rows.map((row) => [String(row[key]).toLowerCase(), row]));
const sameText = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

async function invoicesOf(requests, conn) {
  const numbers = requests.map(({ input }) => String(input.invoice_number || '').trim().toUpperCase()).filter(Boolean);
  const rows = await conn('invoices as bill').leftJoin('invoice_followup_sequences as seq', 'seq.invoice_id', 'bill.id')
    .where((q) => q.whereIn('bill.id', idsOf(requests, 'invoice_id')).orWhereIn('bill.invoice_number', numbers))
    .select('bill.id', 'bill.invoice_number', 'bill.status as bill_status', 'seq.status', 'seq.paused_reason', 'seq.paused_until', 'seq.paused_by_admin_id', 'seq.stopped_by_admin_id', 'seq.stopped_reason');
  // Named by both, both must be this bill.
  return ({ invoice_id: id, invoice_number: number }) => rows.find((row) => (!said(id) || row.id === String(id).toLowerCase()) && (!said(number) || row.invoice_number === String(number).trim().toUpperCase()));
}

// The portal pauses and stops reminders by itself too, with a code for a reason, and lifts that by itself. A pause with an end is another request.
const pausedByPerson = (seq) => !seq.paused_until && Boolean(seq.paused_by_admin_id || /\s/.test(String(seq.paused_reason || '').trim()));
// A paid bill gets no more reminders. One whose payment is still on its way can come back unpaid, so that request waits.
const PAID = ['paid', 'prepaid'];
const reminders = (holds, words) => ({
  fields: ['invoice_id', 'invoice_number', 'reason'],
  load: invoicesOf,
  proves: (input, find) => {
    const seq = find(input);
    if (seq && PAID.includes(seq.bill_status)) return `Bill ${seq.invoice_number} is paid, so it gets no more reminders.`;
    return seq && holds(seq) ? `Reminders on bill ${seq.invoice_number} are already ${words}.` : null;
  },
});

const newestVersions = (conn) => conn('document_template_versions as version').join('document_templates as paper', 'paper.id', 'version.template_id')
  .where('paper.audience', 'staff').distinctOn('version.template_id')
  .orderBy([{ column: 'version.template_id' }, { column: 'version.version_number', order: 'desc' }]).select('version.template_id', 'version.title', 'version.body');

/** The new words are there, and the old ones are left nowhere else. Words only taken out prove nothing. */
function editMade(body, { old_text: before, new_text: after }) {
  const words = String(after || '');
  return words.trim().length >= MIN_WORDS && body.includes(words) && !body.split(words).join('\u0000').includes(before);
}

function countMatches(input, product) {
  if (input.movement_type !== 'correction' || !said(input.set_total) || !said(input.unit) || product?.inventory_on_hand == null || !product.inventory_unit) return false;
  const asked = Number(input.set_total);
  // None is none in any unit of the same kind.
  const converted = describeInventoryConversion(asked === 0 ? 1 : asked, input.unit, product.inventory_unit);
  if (!converted.convertible || converted.amount == null) return false;
  // Rounded as the count itself is saved (inventory-operations.js).
  return Number(((asked === 0 ? 0 : converted.amount) - Number(product.inventory_on_hand)).toFixed(4)) === 0;
}

const PROOFS = {
  pause_invoice_reminders: reminders((seq) => seq.status === 'paused' && pausedByPerson(seq), 'paused'),
  stop_invoice_reminders: reminders((seq) => seq.status === 'stopped' && Boolean(seq.stopped_by_admin_id) && !/^payment_plan_created/.test(seq.stopped_reason || ''), 'stopped'),
  update_lead_status: {
    // A note is added to the record, never set, so a request with one always waits.
    fields: ['lead_id', 'lead_name', 'new_status', 'lost_reason'],
    load: async (requests, conn) => byId(await conn('leads').whereIn('id', idsOf(requests, 'lead_id')).whereNull('deleted_at').select('id', 'first_name', 'last_name', 'status', 'lost_reason')),
    proves: (input, leads) => {
      const lead = leads.get(String(input.lead_id || '').toLowerCase());
      if (!lead || lead.status !== input.new_status) return null;
      const name = [lead.first_name, lead.last_name].filter(Boolean).join(' ');
      if ((said(input.lead_name) && !sameText(input.lead_name, name)) || (said(input.lost_reason) && input.lost_reason !== lead.lost_reason)) return null;
      return `${name || 'The lead'} is already ${LEAD_STAGE[lead.status] || lead.status}.`;
    },
  },
  draft_staff_document: {
    fields: ['document', 'document_id', 'edits', 'version'],
    load: (requests, conn) => newestVersions(conn),
    // A card knows the document it named; a title can move to another one.
    proves: ({ document, document_id: id, edits }, versions) => {
      const found = versions.filter((paper) => sameText(paper.title, document) && (!id || paper.template_id === id));
      // Each passage counts for one edit: the same words, or words that overlap, found once would prove two.
      let left = found[0]?.body || '';
      const own = (words) => { const had = left.includes(words); left = left.replace(words, () => '\u0000'); return had; };
      return found.length === 1 && edits?.length && edits.every((edit) => editMade(found[0].body, edit) && own(edit.new_text)) ? `${found[0].title} already has these words.` : null;
    },
  },
  unschedule_social_post: {
    fields: ['post', 'post_id'],
    load: async (requests, conn) => byId(await conn('social_media_posts').whereIn('id', idsOf(requests, 'post_id')).select('id', 'status', 'scheduled_for', 'published_at')),
    // Only by its id: words can fit another post. A card knows the id of the post it named.
    proves: ({ post_id: id }, posts) => {
      const row = posts.get(String(id || '').toLowerCase());
      return row && !row.scheduled_for && !row.published_at && row.status === 'draft' ? 'The post is already off the schedule.' : null;
    },
  },
  adjust_stock: {
    fields: ['product_id', 'product_name', 'movement_type', 'set_total', 'unit', 'reason', 'note'],
    load: async (requests, conn) => byId(await conn('products_catalog').whereIn('id', idsOf(requests, 'product_id')).select('id', 'name', 'inventory_on_hand', 'inventory_unit')),
    proves: (input, products) => {
      const product = products.get(String(input.product_id || '').toLowerCase());
      return countMatches(input, product) ? `${product.name} is already at ${Number(product.inventory_on_hand)} ${product.inventory_unit}.` : null;
    },
  },
};

const known = ({ tool, input }) => Object.hasOwn(PROOFS, tool) && Boolean(input) && Object.keys(input).every((key) => !said(input[key]) || PROOFS[tool].fields.includes(key));

/** What proves each request, by its id. Reads once for each kind. One that cannot be read keeps waiting. */
async function alreadyTrue(requests, conn = db) {
  const proven = new Map();
  for (const tool of Object.keys(PROOFS)) {
    const asked = requests.filter((request) => request.tool === tool && known(request));
    if (!asked.length) continue;
    try {
      const records = await PROOFS[tool].load(asked, conn);
      asked.forEach(({ id, input }) => {
        const evidence = PROOFS[tool].proves(input, records);
        if (evidence) proven.set(id, evidence);
      });
    } catch (err) { logger.warn(`[claude-already-true] ${tool} not read: ${err?.code || err?.name || 'error'}`); }
  }
  return proven;
}

/** Takes every waiting request the records already show as done off the owner's list. True when any left. */
async function clearAlreadyTrue(actorId) {
  const waiting = (await VoiceWaiting.list(actorId, { from: 'claude', limit: Infinity })).filter(({ row, note }) => !row.request?.keep_open && !note);
  // A card for a post or a document asked for by its words holds the id of the one it found.
  const asked = ({ params, contract }) => ({ ...Object.fromEntries(Object.entries(params || {}).filter(([key]) => !key.startsWith('_'))),
    ...(contract?.plain?.post_id && { post_id: contract.plain.post_id }), ...(contract?.plain?.document_id && { document_id: contract.plain.document_id }) });
  const proven = await alreadyTrue(waiting.map(({ id, tool, row }) => ({ id, tool, input: asked(row) })));
  let cleared = 0;
  for (const [id, evidence] of proven) {
    // Put back while this ran, or he wants it different: it stays.
    if (await VoiceWaiting.endCard(actorId, { id }, { already_true: evidence }, "(request->'keep_open' IS NOT NULL OR request->'note' IS NOT NULL)")) cleared += 1;
  }
  return cleared > 0;
}

module.exports = { alreadyTrue, clearAlreadyTrue };
