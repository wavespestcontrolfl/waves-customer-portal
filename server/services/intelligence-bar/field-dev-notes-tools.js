/**
 * Intelligence Bar — Owner Capture-Only Field Dev Inbox (`save_field_dev_note`, `list_field_dev_notes`)
 * server/services/intelligence-bar/field-dev-notes-tools.js
 *
 * Security-hardened capture-only engineering inbox (Waves Vision Wave 2C):
 * - Owner fullAccess login ONLY (FULL_ACCESS_TWO_STEP_TOOL_NAMES + FULL_ACCESS_READ_TOOL_NAMES).
 * - Human confirmation tap required on save_field_dev_note (blocks two-hop untrusted prompt injection).
 * - Capture-only: saves a structured bug/idea/scope note to Postgres `field_dev_notes`.
 *   Never runs shell commands, never triggers local agents, never sends customer messages, $0/mo spend.
 * - Strict context_ids whitelist (UUIDs + integer pr_number only) so raw untrusted payloads are never stored.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { UUID_RE } = require('./task-context');

const CATEGORIES = Object.freeze(['bug', 'idea', 'scope']);
const TARGET_LANES = Object.freeze(['neon', 'fable', 'codex', 'any']);
const STATUSES = Object.freeze(['open', 'archived', 'all']);
const UUID_CONTEXT_KEYS = Object.freeze(['customer_id', 'service_id', 'invoice_id', 'estimate_id']);

function onPlatformPath() {
  return require('../../config/feature-gates').gateEnvValue('GATE_IB_PLATFORM') === true;
}

const FIELD_DEV_NOTES_TOOLS = [
  {
    name: 'save_field_dev_note',
    description: `Save ONE bug report, feature idea, or scope note into the owner's capture-only Field Dev Inbox (tagged for Neon, Fable, Codex, or any dev lane).
First run returns a PREVIEW showing the exact category, target lane, title, notes, and referenced record IDs and writes nothing; saving requires the owner's confirmation tap.
Capture-only: writes one internal inbox row, runs ZERO code or terminal agents automatically, sends nothing to any customer, and costs $0. Pull saved notes later on the Mac with field-dev-inbox. Owner login only.
Use for: "log a bug for Neon about the route screen", "save a field dev idea for Fable", "add a scope note to my dev inbox".`,
    input_schema: {
      type: 'object',
      properties: {
        category: { type: 'string', enum: ['bug', 'idea', 'scope'], description: 'Note category: bug, idea, or scope' },
        target_lane: { type: 'string', enum: ['neon', 'fable', 'codex', 'any'], description: 'Which AI dev lane should review it later (default any)' },
        title: { type: 'string', minLength: 3, maxLength: 140, description: 'Short one-line summary of the bug, idea, or scope item' },
        notes: { type: 'string', maxLength: 2000, description: 'Optional detailed notes dictated from the field' },
        context_ids: {
          type: 'object',
          additionalProperties: false,
          description: 'Optional strict IDs for later debugging (UUIDs or PR number only)',
          properties: {
            customer_id: { type: 'string', format: 'uuid' },
            service_id: { type: 'string', format: 'uuid' },
            invoice_id: { type: 'string', format: 'uuid' },
            estimate_id: { type: 'string', format: 'uuid' },
            pr_number: { type: 'integer', minimum: 1, maximum: 999999 },
          },
        },
      },
      required: ['category', 'title'],
    },
    _sideEffects: true,
  },
  {
    name: 'list_field_dev_notes',
    description: `Read recent bugs, feature ideas, and scope notes saved in the owner's Field Dev Inbox. Read-only, owner login only.
Use for: "read back my open field dev notes", "what bugs did I log for Neon today?", "list my dev inbox ideas".`,
    input_schema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['open', 'archived', 'all'], description: 'Filter by inbox status (default open)' },
        category: { type: 'string', enum: ['bug', 'idea', 'scope'], description: 'Optional category filter' },
        target_lane: { type: 'string', enum: ['neon', 'fable', 'codex', 'any'], description: 'Optional target lane filter' },
        limit: { type: 'integer', minimum: 1, maximum: 25, description: 'Max notes to return (default 10)' },
      },
    },
  },
];

const refusal = (error, code, extra = {}) => ({ error, code, ...extra });
 
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]+/g;
const truncateCodePoints = (str, max) => {
  const chars = Array.from(str);
  return chars.length > max ? { text: chars.slice(0, max).join(''), truncated: true } : { text: str, truncated: false };
};
const cleanText = (value, max) => truncateCodePoints(
  String(value == null ? '' : value).replace(CONTROL_CHAR_RE, ' ').replace(/\s+/g, ' ').trim(),
  max,
).text;

function normalizeContextIds(raw) {
  if (raw == null) return { contextIds: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: refusal('context_ids must be an object with valid record IDs.', 'invalid_input') };
  }
  const clean = {};
  for (const key of Object.keys(raw).sort()) {
    const val = raw[key];
    if (val == null || val === '') continue;
    if (UUID_CONTEXT_KEYS.includes(key)) {
      const id = String(val).trim().toLowerCase();
      if (!UUID_RE.test(id)) return { error: refusal(`context_ids.${key} must be a valid UUID.`, 'invalid_input') };
      clean[key] = id;
    } else if (key === 'pr_number') {
      const num = Number(val);
      if (!Number.isInteger(num) || num < 1 || num > 999999) {
        return { error: refusal('context_ids.pr_number must be a positive integer.', 'invalid_input') };
      }
      clean.pr_number = num;
    } else {
      return { error: refusal(`Unsupported context_ids key: ${key}`, 'invalid_input') };
    }
  }
  return { contextIds: clean };
}

function buildSavePreview(input) {
  const category = String(input.category || '').trim().toLowerCase();
  if (!CATEGORIES.includes(category)) return refusal('category must be bug, idea, or scope.', 'invalid_input');
  const targetLane = String(input.target_lane || 'any').trim().toLowerCase();
  if (!TARGET_LANES.includes(targetLane)) return refusal('target_lane must be neon, fable, codex, or any.', 'invalid_input');
  const title = cleanText(input.title, 140);
  if (title.length < 3) return refusal('title must be at least 3 characters.', 'invalid_input');
  const notes = cleanText(input.notes, 2000) || null;
  const ctxParsed = normalizeContextIds(input.context_ids);
  if (ctxParsed.error) return ctxParsed.error;
  const contextIds = ctxParsed.contextIds;
  const ctxSummary = Object.keys(contextIds).length
    ? Object.entries(contextIds).map(([k, v]) => `${k}=${v}`).join(', ')
    : 'none';

  const notePreview = notes ? truncateCodePoints(notes, 180) : null;
  const effects = [
    { kind: 'operational', text: `Saves 1 ${category} note to Field Dev Inbox (lane: ${targetLane}): "${title}".` },
    ...(notePreview ? [{ kind: 'operational', text: `Details: ${notePreview.text}${notePreview.truncated ? '...' : ''}` }] : []),
    { kind: 'operational', text: `Referenced IDs: ${ctxSummary}. Capture-only — runs zero code or agents automatically.` },
    { kind: 'comms', text: 'Sends nothing to any customer and spends $0.' },
  ];

  return {
    preview: true,
    tool: 'save_field_dev_note',
    category,
    target_lane: targetLane,
    title,
    notes,
    context_ids: contextIds,
    effects,
    sends_to_customer: false,
    executes_code: false,
    _version: {
      category,
      target_lane: targetLane,
      title,
      notes,
      context_ids: contextIds,
    },
    note: 'PREVIEW ONLY — nothing was saved. Tap Confirm to save this capture-only dev note.',
  };
}

async function commitSaveNote(input, actionContext) {
  const pinned = input._verified_field_dev_note_version;
  if (!pinned || typeof pinned !== 'object') {
    return refusal('Use the confirmation card to save a field dev note.', 'approval_required');
  }
  const preview = buildSavePreview(input);
  if (preview.error) return { ...preview, failed: true, preview_changed: true };
  if (JSON.stringify(preview._version) !== JSON.stringify(pinned)) {
    return refusal('The field dev note changed after the confirmation card was shown, so nothing was saved.', 'preview_changed', {
      failed: true,
      preview_changed: true,
    });
  }
  const createdBy = actionContext.adminUserId || actionContext.technicianId || null;
  const [row] = await db('field_dev_notes')
    .insert({
      category: preview.category,
      target_lane: preview.target_lane,
      title: preview.title,
      notes: preview.notes,
      context_ids: JSON.stringify(preview.context_ids),
      status: 'open',
      created_by: createdBy && UUID_RE.test(String(createdBy)) ? String(createdBy) : null,
    })
    .returning(['id', 'category', 'target_lane', 'title', 'status', 'created_at']);
  logger.info(`[intelligence-bar:field-dev-inbox] saved ${row.category} note ${row.id} for lane ${row.target_lane}`);
  return {
    success: true,
    id: row.id,
    category: row.category,
    target_lane: row.target_lane,
    title: row.title,
    status: row.status,
    created_at: row.created_at,
    executes_code: false,
    sent_to_customer: false,
    speak: `Saved ${row.category} note for ${row.target_lane}: ${row.title}. Nothing ran automatically; pull it on your Mac with field-dev-inbox.`,
    note: `Saved to Field Dev Inbox (${row.category}, lane: ${row.target_lane}). Nothing ran automatically.`,
  };
}

async function runListNotes(input) {
  const status = String(input.status || 'open').trim().toLowerCase();
  if (!STATUSES.includes(status)) return refusal('status must be open, archived, or all.', 'invalid_input');
  const limitRaw = Number(input.limit);
  const limit = Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 25 ? limitRaw : 10;

  let query = db('field_dev_notes')
    .select('id', 'category', 'target_lane', 'title', 'notes', 'context_ids', 'status', 'created_at')
    .orderBy('created_at', 'desc')
    .limit(limit + 1);
  if (status !== 'all') query = query.where('status', status);
  if (input.category && CATEGORIES.includes(String(input.category).toLowerCase())) {
    query = query.where('category', String(input.category).toLowerCase());
  }
  if (input.target_lane && TARGET_LANES.includes(String(input.target_lane).toLowerCase())) {
    query = query.where('target_lane', String(input.target_lane).toLowerCase());
  }
  const fetched = await query;
  const hasMore = fetched.length > limit;
  const rows = hasMore ? fetched.slice(0, limit) : fetched;
  const scopeLabel = status === 'all' ? '' : `${status} `;
  const countPhrase = hasMore
    ? `Showing the latest ${rows.length} ${scopeLabel}field dev note(s) (more in inbox).`
    : `Showing ${rows.length} ${scopeLabel}field dev note(s).`;
  const speak = rows.length
    ? `${countPhrase} Latest: ${rows[0].category} for ${rows[0].target_lane} — ${rows[0].title}.`
    : `No ${scopeLabel}field dev notes found.`;
  return { count: rows.length, has_more: hasMore, status, notes: rows, speak };
}

function pinnedDisplay(toolName, preview) {
  if (toolName !== 'save_field_dev_note' || preview?.preview !== true) return null;
  return {
    category: preview.category,
    target_lane: preview.target_lane,
    title: preview.title,
    notes: preview.notes || 'none',
    executes_code: 'no (capture-only)',
    sends_to_customer: 'nothing',
  };
}

const cardLines = (toolName, preview) => (toolName === 'save_field_dev_note' && preview?.preview === true
  ? [
    { kind: 'operational', text: `Save ${preview.category} to Field Dev Inbox (${preview.target_lane}): ${preview.title}` },
    ...(preview.effects || []).map(({ kind, text }) => ({ kind, text })),
  ]
  : []);

async function executeFieldDevNotesTool(toolName, input = {}, actionContext = {}) {
  if (toolName !== 'save_field_dev_note' && toolName !== 'list_field_dev_notes') {
    return { error: `Unknown tool: ${toolName}` };
  }
  const isConfirm = input.confirmed === true;
  const adminOk = isConfirm ? actionContext.isAdmin === true : actionContext.isAdmin !== false;
  if (actionContext.fullAccess !== true || !adminOk) {
    return refusal('Field Dev Inbox is restricted to the owner login.', 'permission_denied');
  }
  if (!onPlatformPath()) {
    return refusal('Field Dev Inbox requires the Intelligence Bar platform path (GATE_IB_PLATFORM).', 'gate_off');
  }
  try {
    if (toolName === 'list_field_dev_notes') return await runListNotes(input);
    return isConfirm ? await commitSaveNote(input, actionContext) : buildSavePreview(input);
  } catch (err) {
    logger.error(`[intelligence-bar:field-dev-inbox] ${toolName} failed (${err && err.code ? err.code : 'error'})`);
    return isConfirm
      ? { outcome_unknown: true, code: 'execution_interrupted', error: 'Saving the field dev note was interrupted — check Field Dev Inbox before retrying.' }
      : { error: 'Could not access Field Dev Inbox.' };
  }
}

module.exports = {
  FIELD_DEV_NOTES_TOOLS,
  executeFieldDevNotesTool,
  pinnedDisplay,
  cardLines,
  onPlatformPath,
};
