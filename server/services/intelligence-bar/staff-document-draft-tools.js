'use strict';

/**
 * Staff document drafts (owner "Yes." 2026-12-28): the owner's login reads the newest wording of a staff document, a waiting
 * draft included, and saves a new draft of it. The draft goes in through the page's own save (staff-documents.js saveDraft).
 * Nothing here issues a document, so nobody works from the new words, or signs them, until the owner issues it on its page.
 * search_staff_documents stays the everyday reader: only documents in force, for both roles.
 */
const db = require('../../models/db');
const documents = require('../staff-documents');
const { hash } = require('../staff-document-source');
const { gateEnvValue } = require('../../config/feature-gates');
const logger = require('../logger');

const READ = 'read_staff_document';
const DRAFT = 'draft_staff_document';
const PAGE_CHARS = 20000;
const OWNER = { role: 'admin' };

const STAFF_DOCUMENT_DRAFT_TOOLS = [{
  name: READ,
  description: `Read the exact text of one staff document as it is stored, the newest version even when it is a draft nobody has issued. Without a title it lists every document. A long document comes in pages: pass next_from as from.
Use before ${DRAFT}, or for "is there a draft waiting?". For what a policy says today use search_staff_documents.`,
  input_schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      document: { type: 'string', minLength: 1, maxLength: 180, description: 'The exact title. Leave out to list them all' },
      from: { type: 'integer', minimum: 0, description: 'Where to go on reading' },
    },
  },
}, {
  name: DRAFT,
  description: `Save a new draft of one staff document with some of its words changed, behind a card. The owner reads the draft and issues it himself on the Staff documents page; this never issues it.
Read the document first with ${READ} and copy old_text exactly: it must appear once in the document. To add a paragraph, take the one before it as old_text and give it back with the new words after it.
Use for: "add this wording to the handbook", "change the holiday list in the PTO policy".`,
  input_schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      document: { type: 'string', minLength: 1, maxLength: 180, description: 'The exact title' },
      edits: { type: 'array', minItems: 1, maxItems: 5, items: { type: 'object', additionalProperties: false, required: ['old_text', 'new_text'],
        properties: {
          old_text: { type: 'string', minLength: 1, maxLength: 4000, description: 'Words in the document now, exactly' },
          new_text: { type: 'string', maxLength: 4000, description: 'What they become. Empty takes them out' },
        } } },
    },
    required: ['document', 'edits'],
  },
}];

const refusal = (error, code, extra = {}) => ({ error, code, ...extra });
const CHANGED = refusal('The document changed after the card was shown, so no draft was saved. Read it again and ask for a new card.', 'preview_changed', { failed: true, preview_changed: true });

/** Every staff document with its newest version, issued or not. */
async function library() {
  const papers = new Map((await db('document_templates').where({ audience: 'staff' }).select('id', 'staff_kind')).map((row) => [row.id, row.staff_kind]));
  const newest = await db('document_template_versions').whereIn('template_id', [...papers.keys()]).distinctOn('template_id')
    .orderBy([{ column: 'template_id' }, { column: 'version_number', order: 'desc' }])
    .select('template_id', 'id as version_id', 'version_number', 'title', 'body', 'staff_metadata', 'published_at');
  return newest.map((row) => ({ ...row, id: row.template_id, staff_kind: papers.get(row.template_id) })).sort((a, b) => a.title.localeCompare(b.title));
}

async function findDocument(title) {
  const rows = await library();
  const wanted = String(title).trim().toLowerCase();
  const found = rows.filter((row) => row.title.trim().toLowerCase() === wanted);
  if (found.length === 1) return { row: found[0] };
  return refusal(found.length ? 'Two staff documents have that title. Rename one on the Staff documents page first.' : 'No staff document has that title. These are the titles.', 'choose_document', { documents: rows.map((row) => row.title) });
}

const about = (row) => ({ document: row.title, kind: row.staff_kind, version: row.version_number, waiting_draft: !row.published_at });

async function read({ document, from = 0 }) {
  if (!document) return { documents: (await library()).map(about) };
  const { row, ...none } = await findDocument(document);
  if (!row) return none;
  const end = from + PAGE_CHARS;
  return { ...about(row), text: row.body.slice(from, end), ...(row.body.length > end ? { next_from: end } : {}) };
}

/** The new body, or why an edit cannot be made. Each edit works on what the one before it left. */
function applyEdits(body, edits) {
  let next = body;
  for (const { old_text: before, new_text: after } of edits) {
    const at = next.indexOf(before);
    if (at < 0) return refusal('Those words are not in the document. Read it again and copy them exactly.', 'text_not_found', { old_text: before });
    if (next.indexOf(before, at + 1) >= 0) return refusal('Those words are in the document more than once. Copy more of the text around them.', 'text_not_unique', { old_text: before });
    next = next.slice(0, at) + after + next.slice(at + before.length);
  }
  return next === body ? refusal('Nothing would change.', 'no_change') : { body: next };
}

async function draft(input, actionContext) {
  const { row, ...none } = await findDocument(input.document);
  if (!row) return input.confirmed === true ? CHANGED : none;
  const made = applyEdits(row.body, input.edits);
  if (made.error) return input.confirmed === true ? CHANGED : made;
  const version = { document: row.id, version: row.version_id, body: hash(made.body) };
  const card = { tool: DRAFT, document: row.title, replaces_draft: !row.published_at,
    edits: input.edits.map((edit) => ({ old_text: edit.old_text, new_text: edit.new_text })) };
  if (input.confirmed !== true) return { preview: true, ...card, _version: version, note: 'PREVIEW ONLY: no draft was saved.' };
  if (hash(version) !== hash(input._verified_staff_document_version || null)) return CHANGED;
  await documents.saveDraft({ id: row.id, base_version_id: row.version_id, source: { title: row.title, body: made.body, metadata: row.staff_metadata } },
    { ...OWNER, id: actionContext.technicianId });
  return { success: true, document: row.title, note: 'The draft is saved. It is not issued: the owner reads it and issues it on the Staff documents page.' };
}

async function executeStaffDocumentDraftTool(toolName, input = {}, actionContext = {}) {
  if (toolName !== READ && toolName !== DRAFT) return { error: `Unknown tool: ${toolName}` };
  if (actionContext.fullAccess !== true) return refusal('Only the owner login can read or write staff document drafts here.', 'permission_denied');
  if (!gateEnvValue('GATE_CONTROLLED_STAFF_DOCUMENTS')) return refusal('Staff documents are turned off.', 'gate_off');
  try {
    return toolName === READ ? await read(input) : await draft(input, actionContext);
  } catch (error) {
    // The page's own save refused it: 409 is a newer version, anything else names what is wrong with the wording.
    if (error.status === 409) return CHANGED;
    if (error.status) return refusal(error.message, 'refused', { failed: true });
    logger.error(`[intelligence-bar:staff-document-draft] failed (${error.code || error.name || 'error'})`);
    return refusal('The staff documents could not be read. Try again.', 'unavailable', { failed: true });
  }
}

/** What the card says will happen (authorization-contract.js OWN_CARD_LINES). */
function cardLines(preview) {
  if (preview?.tool !== DRAFT) return [];
  return [
    `Saves a draft of ${preview.document}`,
    ...preview.edits.flatMap(({ old_text: before, new_text: after }) => [`Now: "${before}"`, after ? `Draft: "${after}"` : 'Draft: takes those words out']),
    ...(preview.replaces_draft ? ['Takes the place of the draft that is waiting'] : []),
    'Nobody works from it until you issue it',
  ].map((text) => ({ kind: 'operational', text }));
}

module.exports = { STAFF_DOCUMENT_DRAFT_TOOLS, executeStaffDocumentDraftTool, cardLines };
