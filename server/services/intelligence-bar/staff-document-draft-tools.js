'use strict';

/**
 * Staff document drafts (owner "Yes." 2026-12-28): the owner's login reads the newest wording of a staff document, a waiting
 * draft included, saves a new draft of it, and issues the draft that is waiting (owner "Yes, build the one-tap issue button"
 * 2026-12-30). Both writes go through the page's own (staff-documents.js saveDraft and publish), each behind its own card.
 * search_staff_documents stays the everyday reader: only documents in force, for both roles.
 */
const db = require('../../models/db');
const documents = require('../staff-documents');
const ClaudeDone = require('../claude-done');
const { hash, checkRelease, renderSource, parseListLine } = require('../staff-document-source');
const { gateEnvValue } = require('../../config/feature-gates');
const logger = require('../logger');

const READ = 'read_staff_document';
const DRAFT = 'draft_staff_document';
const ISSUE = 'issue_staff_document';
const PAGE_CHARS = 20000;
// More changed words than this do not fit on a card someone reads.
const CARD_CHARS = 20000;
// Line pairs one section may compare: about 1,000 changed lines against 1,000.
const MAX_COMPARED = 1000000;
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
  description: `Save a new draft of one staff document with some of its words changed, behind a card. This never issues it: ${ISSUE} does, once the draft is saved.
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
      version: { type: 'integer', minimum: 1, description: 'The version you read. No draft is saved when there is a newer one' },
    },
    required: ['document', 'edits'],
  },
}, {
  name: ISSUE,
  description: `Issue the waiting draft of ONE staff document, behind a card that shows what changes. It is in force at once and cannot be taken back, only replaced by a newer version. The draft must be saved first (${DRAFT}).
Use for: "issue the handbook", "make the new PTO policy live".`,
  input_schema: {
    type: 'object',
    additionalProperties: false,
    properties: { document: { type: 'string', minLength: 1, maxLength: 180, description: 'The exact title' } },
    required: ['document'],
  },
}];

const refusal = (error, code, extra = {}) => ({ error, code, ...extra });
const CHANGED = refusal('The document changed after the card was shown, so no draft was saved. Read it again and ask for a new card.', 'preview_changed', { failed: true, preview_changed: true });

const ISSUE_CHANGED = refusal('The document changed after the card was shown, so nothing was issued. Read it again and ask for a new card.', 'preview_changed', { failed: true, preview_changed: true });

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
  if (input.version && input.version !== row.version_number) return CHANGED;
  // Saved with no tap (claude-done.js), it goes only to the very version that was looked at: a title can move to another document.
  if (ClaudeDone.version() && ClaudeDone.version() !== row.version_id) return CHANGED;
  const made = applyEdits(row.body, input.edits);
  if (made.error) return input.confirmed === true ? CHANGED : made;
  const version = { document: row.id, version: row.version_id, body: hash(made.body) };
  const card = { tool: DRAFT, document: row.title, replaces_draft: !row.published_at,
    edits: input.edits.map((edit) => ({ old_text: edit.old_text, new_text: edit.new_text })) };
  if (input.confirmed !== true) return { preview: true, ...card, _version: version, note: 'PREVIEW ONLY: no draft was saved.' };
  if (hash(version) !== hash(input._verified_staff_document_version || null)) return CHANGED;
  const saved = await documents.saveDraft({ id: row.id, base_version_id: row.version_id, source: { title: row.title, body: made.body, metadata: row.staff_metadata } },
    { ...OWNER, id: actionContext.technicianId }, (trx, version) => ClaudeDone.keep(trx, actionContext.operationId, { version_id: version.id }));
  return { success: true, document: row.title, version_id: saved.version.id, note: 'The draft is saved. It is not issued: the owner reads it and issues it on the Staff documents page.' };
}

const TOO_LONG = refusal('Too much changed to read on a card. The owner can issue it on the Staff documents page.', 'too_long');

/** A section's lines as they are read. A nested item carries the item it is under, because moving it out changes what it covers. */
function linesOf(text) {
  let parent = null;
  return String(text || '').split('\n').map((raw) => {
    const line = raw.trim();
    const item = parseListLine(raw);
    if (item?.nested && parent) return `${parent} > ${line.replace(/^[-*]\s+/, '')}`;
    parent = item ? line : null;
    return line;
  }).filter(Boolean);
}

/** Both versions without the lines they start and end with alike. */
function differingPart(was, now) {
  let [start, end] = [0, 0];
  while (start < was.length && start < now.length && was[start] === now[start]) start += 1;
  while (end < was.length - start && end < now.length - start && was[was.length - 1 - end] === now[now.length - 1 - end]) end += 1;
  return [was, now].map((lines) => lines.slice(start, lines.length - end));
}

/** The lines taken out and put in, in order: a line that moved or is there once more counts, however often the words repeat. */
function lineChanges(was, now) {
  const [before, after] = differingPart(was, now);
  if (before.length * after.length > MAX_COMPARED) throw Object.assign(new Error(TOO_LONG.error), { status: 422 });
  const same = Array.from({ length: before.length + 1 }, () => new Array(after.length + 1).fill(0));
  for (let i = before.length - 1; i >= 0; i -= 1) {
    for (let j = after.length - 1; j >= 0; j -= 1) same[i][j] = before[i] === after[j] ? same[i + 1][j + 1] + 1 : Math.max(same[i + 1][j], same[i][j + 1]);
  }
  const [removed, added] = [[], []];
  let [i, j] = [0, 0];
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && before[i] === after[j]) { i += 1; j += 1; }
    else if (j === after.length || (i < before.length && same[i + 1][j] >= same[i][j + 1])) { removed.push(before[i]); i += 1; }
    else { added.push(after[j]); j += 1; }
  }
  return { removed, added };
}

/** What changes for someone who reads the document, section by section: the words in force now against the words the tap puts in force. */
function changesFrom(old, rendered) {
  const was = new Map((old?.sections || []).map((section) => [section.id, section]));
  const now = new Map(rendered.sections.map((section) => [section.id, section]));
  const lines = (section) => (section ? [section.title, ...linesOf(section.text)] : []);
  const changes = [...new Set([...now.keys(), ...was.keys()])]
    .map((id) => ({ section: (now.get(id) || was.get(id)).title, ...lineChanges(lines(was.get(id)), lines(now.get(id))) }))
    .filter(({ removed, added }) => removed.length || added.length);
  const kept = (from, other) => [...from.keys()].filter((id) => other.has(id)).join();
  const reordered = kept(was, now) !== kept(now, was);
  return {
    first: !old, changes, reordered,
    spacing: Boolean(old) && !changes.length && !reordered && old.body !== rendered.body,
    old_title: old && old.title !== rendered.title ? old.title : null,
    details: Boolean(old) && hash(old.metadata) !== hash(rendered.metadata),
  };
}

async function issue(input, actionContext) {
  const { row, ...none } = await findDocument(input.document);
  const confirmed = input.confirmed === true;
  if (!row) return confirmed ? ISSUE_CHANGED : none;
  if (row.published_at) return confirmed ? ISSUE_CHANGED : refusal('No draft of that document is waiting. Save one first.', 'no_draft');
  const actor = { ...OWNER, id: actionContext.technicianId };
  const now = new Date();
  const { rendered, preview_hash: wording } = await documents.preview(row.id, row.version_id, now, actor);
  const version = { document: row.id, version: row.version_id, wording };
  if (confirmed) {
    if (hash(version) !== hash(input._verified_staff_document_issue || null)) return ISSUE_CHANGED;
    await documents.publish(row.id, row.version_id, now, wording, actor);
    return { success: true, document: row.title, version: row.version_number, note: 'It is issued and in force now.' };
  }
  checkRelease({ metadata: row.staff_metadata }, rendered, now);
  const issued = await db('document_template_versions').where({ template_id: row.id }).whereNotNull('published_at')
    .orderBy('version_number', 'desc').first('title', 'body', 'staff_metadata', 'content_snapshot');
  // The snapshot is what staff read: the shared policy values are already filled in.
  const old = issued && (issued.content_snapshot || renderSource({ title: issued.title, body: issued.body, metadata: issued.staff_metadata }));
  const changes = changesFrom(old, rendered);
  if (JSON.stringify(changes.changes).length > CARD_CHARS) return TOO_LONG;
  return { preview: true, tool: ISSUE, document: rendered.title, version: row.version_number, signed: row.staff_kind === 'policy' && !changes.first, ...changes,
    _version: version, note: 'PREVIEW ONLY: nothing was issued.' };
}

const RUN = { [READ]: read, [DRAFT]: draft, [ISSUE]: issue };

async function executeStaffDocumentDraftTool(toolName, input = {}, actionContext = {}) {
  if (!Object.hasOwn(RUN, toolName)) return { error: `Unknown tool: ${toolName}` };
  if (actionContext.fullAccess !== true) return refusal('Only the owner login can read or write staff document drafts here.', 'permission_denied');
  if (!gateEnvValue('GATE_CONTROLLED_STAFF_DOCUMENTS')) return refusal('Staff documents are turned off.', 'gate_off');
  try {
    return await RUN[toolName](input, actionContext);
  } catch (error) {
    // The page's own save refused it: 409 is a newer version, anything else names what is wrong with the wording.
    if (error.status === 409 && toolName === DRAFT) return CHANGED;
    if (error.status) return refusal(error.message, 'refused', { failed: true });
    logger.error(`[intelligence-bar:staff-document-draft] failed (${error.code || error.name || 'error'})`);
    return refusal('The staff documents could not be read. Try again.', 'unavailable', { failed: true });
  }
}

/** What else the owner should know before he issues it. Both forms of the card say it. */
function issueNotes(preview) {
  return [
    preview.first && 'It has never been issued before.',
    preview.reordered && 'Its sections are in a different order.',
    preview.spacing && 'Only the spacing changed.',
    preview.details && 'Its review date, citations or form fields changed too.',
    preview.signed && 'Anyone who signed the old version has not signed this one.',
    'It is in force at once. It cannot be taken back, only replaced.',
  ].filter(Boolean);
}

/** Each section's changes, for both forms of the card. */
function changeRows(preview) {
  return preview.changes.flatMap(({ section, removed, added }) => [{ label: `Taken out of ${section}`, lines: removed }, { label: `New in ${section}`, lines: added }])
    .filter(({ lines }) => lines.length);
}

function issueLines(preview) {
  return [
    `Issues version ${preview.version} of ${preview.document}`,
    ...(preview.old_title ? [`Old title: "${preview.old_title}"`] : []),
    ...changeRows(preview).map(({ label, lines }) => `${label}: "${lines.join('\n')}"`),
    ...issueNotes(preview),
  ].map((text) => ({ kind: 'operational', text }));
}

/** What the card says will happen (authorization-contract.js OWN_CARD_LINES). */
function cardLines(preview) {
  if (preview?.tool === ISSUE) return issueLines(preview);
  if (preview?.tool !== DRAFT) return [];
  return [
    `Saves a draft of ${preview.document}`,
    ...preview.edits.flatMap(({ old_text: before, new_text: after }) => [`Now: "${before}"`, after ? `Draft: "${after}"` : 'Draft: takes those words out']),
    ...(preview.replaces_draft ? ['Takes the place of the draft that is waiting'] : []),
    'Nobody works from it until you issue it',
  ].map((text) => ({ kind: 'operational', text }));
}

module.exports = { STAFF_DOCUMENT_DRAFT_TOOLS, executeStaffDocumentDraftTool, cardLines, issueNotes, changeRows };
