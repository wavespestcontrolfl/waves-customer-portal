/**
 * Lawn protocol v13 window metadata fixes (Codex round 3 P2 on #9330).
 * 20261208120000_lawn_v13_calendar_and_blackout_fixes.js is pushed and frozen;
 * this follow-up aligns staged window titles, required_tasks, visit_type, and
 * default_carrier_gal_per_1000 with the revised v13 calendar:
 *
 *   - January & June: retire pre-emergent wording from titles and remove the
 *     `pre_emergent_water_in_note` required task while preserving any custom tasks.
 *   - May: update title/visit_type/default_carrier_gal_per_1000 to match the
 *     spreader pre-blackout 44-0-0 feeding (no default hose carrier).
 *   - November & December: update title/visit_type to match nitrogen-free hose
 *     Nutra-TECH (20261208120000 already sets the 1 gal/1,000 sq ft carrier).
 *
 * Idempotent. Records per-window before/after snapshots in lawn_protocol_audit_log
 * (`action: 'v13_window_metadata_fixes'`). down() compares each current column
 * against the exact value written by up() so subsequent staff edits are preserved.
 */

const { isDeepStrictEqual } = require('node:util');

const V13_VERSION = '2026.10-v13';
const ACTION = 'v13_window_metadata_fixes';
const MIGRATION = '20261208120500_lawn_v13_window_metadata_fixes';
const PREEM_TASK = 'pre_emergent_water_in_note';
const TRACKED_COLS = Object.freeze(['title', 'visit_type', 'default_carrier_gal_per_1000', 'required_tasks']);

const WINDOW_UPDATES = Object.freeze({
  jan_v13_pre_m_hose: Object.freeze({
    title: 'January Nutra-TECH (hose)',
    removeTask: PREEM_TASK,
  }),
  may_v13_tetrino_hose: Object.freeze({
    title: 'May Pre-Blackout Slow-Release Feeding (spreader)',
    visit_type: 'granular_production_plus_spots',
    default_carrier_gal_per_1000: null,
  }),
  jun_v13_hose_blackout: Object.freeze({
    title: 'June Nutra-TECH (hose, blackout)',
    removeTask: PREEM_TASK,
  }),
  nov_v13_spreader_feeding: Object.freeze({
    title: 'November Nutra-TECH (hose)',
    visit_type: 'liquid_production_plus_spots',
  }),
  dec_v13_spreader_feeding: Object.freeze({
    title: 'December Nutra-TECH (hose)',
    visit_type: 'liquid_production_plus_spots',
  }),
});

const parseJson = (value, fallback) => {
  if (typeof value !== 'string') return value != null && typeof value === 'object' ? value : fallback;
  try { return JSON.parse(value) ?? fallback; } catch { return fallback; }
};

const normCarrier = (value) => (value == null || value === '' ? null : Number(value));

const normValue = (col, value) => {
  if (col === 'default_carrier_gal_per_1000') return normCarrier(value);
  if (col === 'required_tasks') return Array.isArray(value) ? value : parseJson(value, []);
  return value ?? null;
};

const sameField = (col, a, b) => isDeepStrictEqual(normValue(col, a), normValue(col, b));

const hasTables = async (knex) => (await Promise.all([
  'lawn_protocols', 'lawn_protocol_windows', 'lawn_protocol_audit_log',
].map((table) => knex.schema.hasTable(table)))).every(Boolean);

function desiredFields(row, spec) {
  const next = {};
  if ('title' in spec) next.title = spec.title;
  if ('visit_type' in spec) next.visit_type = spec.visit_type;
  if ('default_carrier_gal_per_1000' in spec) next.default_carrier_gal_per_1000 = spec.default_carrier_gal_per_1000;
  if (spec.removeTask) {
    const tasks = normValue('required_tasks', row.required_tasks);
    next.required_tasks = tasks.filter((task) => task !== spec.removeTask);
  }
  return next;
}

function diffWindow(row, spec) {
  const target = desiredFields(row, spec);
  const before = {};
  const after = {};
  const patch = {};
  for (const [col, want] of Object.entries(target)) {
    const cur = normValue(col, row[col]);
    if (sameField(col, cur, want)) continue;
    before[col] = cur;
    after[col] = want;
    patch[col] = col === 'required_tasks' ? JSON.stringify(want) : want;
  }
  return Object.keys(patch).length ? { before, after, patch } : null;
}

async function applyProtocolWindows(knex, protocolId) {
  const windows = await knex('lawn_protocol_windows')
    .where({ lawn_protocol_id: protocolId })
    .whereIn('window_key', Object.keys(WINDOW_UPDATES))
    .select('id', 'window_key', ...TRACKED_COLS);
  const before = {};
  const after = {};
  for (const row of windows) {
    const change = diffWindow(row, WINDOW_UPDATES[row.window_key]);
    if (!change) continue;
    await knex('lawn_protocol_windows').where({ id: row.id }).update({ ...change.patch, updated_at: knex.fn.now() });
    before[row.id] = change.before;
    after[row.id] = change.after;
  }
  return { before, after };
}

exports.up = async function up(knex) {
  if (!(await hasTables(knex))) return;
  const protocols = await knex('lawn_protocols').where({ version: V13_VERSION }).select('id');
  for (const { id: protocolId } of protocols) {
    const { before, after } = await applyProtocolWindows(knex, protocolId);
    if (!Object.keys(after).length) continue;
    await knex('lawn_protocol_audit_log').insert({
      lawn_protocol_id: protocolId,
      actor_name: 'migration 20261208120500',
      entity_type: 'protocol',
      entity_id: protocolId,
      action: ACTION,
      changed_fields: JSON.stringify(TRACKED_COLS),
      before_snapshot: JSON.stringify({ windows: before }),
      after_snapshot: JSON.stringify({ windows: after }),
      metadata: JSON.stringify({ migration: MIGRATION }),
    });
  }
};

function buildSafeRestore(current, beforeFields, afterFields) {
  const restore = {};
  for (const [col, written] of Object.entries(afterFields || {})) {
    if (!sameField(col, current[col], written)) continue;
    const prev = beforeFields[col];
    restore[col] = col === 'required_tasks' ? JSON.stringify(prev) : prev;
  }
  return restore;
}

exports.down = async function down(knex) {
  if (!(await hasTables(knex))) return;
  const logs = await knex('lawn_protocol_audit_log').where({ action: ACTION }).select('id', 'before_snapshot', 'after_snapshot');
  for (const log of logs) {
    const beforeWindows = parseJson(log.before_snapshot, {}).windows || {};
    const afterWindows = parseJson(log.after_snapshot, {}).windows || {};
    for (const [windowId, afterFields] of Object.entries(afterWindows)) {
      const current = await knex('lawn_protocol_windows').where({ id: windowId }).first('id', ...TRACKED_COLS);
      if (!current) continue;
      const restore = buildSafeRestore(current, beforeWindows[windowId] || {}, afterFields);
      if (Object.keys(restore).length) {
        await knex('lawn_protocol_windows').where({ id: windowId }).update({ ...restore, updated_at: knex.fn.now() });
      }
    }
    await knex('lawn_protocol_audit_log').where({ id: log.id }).del();
  }
};

exports.ACTION = ACTION;
exports.WINDOW_UPDATES = WINDOW_UPDATES;
