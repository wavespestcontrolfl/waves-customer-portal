/**
 * Lawn protocol v13, chinch bugs: Arena 50 WDG first, Tetrino Insecticide the backup, in any month (owner 2026-12-29). The recipe
 * (server/config/lawn-protocol-v13.json) says the same; the plan, the technician sheet and the treatment guide read these staged rows.
 *
 *   1. Arena and Tetrino spot rows stand in every window from April to October (Suprado's months). Arena's new rows, July to October,
 *      copy its June row. Tetrino's new rows are 0.367 fl oz per 1,000 sq ft in 2 gal, 25 ft from water, alone, from FlowZone #2 or #3.
 *   2. May's Tetrino row becomes a spot row of the same shape (it was a whole-lawn hose row on sunny turf). It is also for grubs, so it
 *      keeps its own trigger and waits for the scouting record.
 *   3. LESCO Crosscheck Plus in July is the second caterpillar product only, the same row as October's and November's: its 1 fl oz per
 *      1,000 sq ft was the chinch bug rate, about four times the caterpillar one, so it goes too.
 * Dylox 6.2 G never had a chinch bug row. Every row stays default_in_plan false: nothing enters a plan by itself.
 *
 * A protocol with no linked template row, or a window that already holds an active row of the product, is skipped for that product.
 * Open visits read the live rows; a closed visit keeps what it recorded.
 *
 * down() is all or nothing: it does nothing while a visit or completion references v13, or once any row is no longer as written.
 */
const { isDeepStrictEqual } = require('node:util');
const { V13_VERSION } = require('./20261005120000_lawn_protocol_v13_staged');
const { anyV13ProtocolReferenced } = require('../../services/lawn-v13-rollback-guard');

const MIGRATION = '20261229040000_lawn_v13_chinch_arena_then_tetrino';
const ACTION = 'v13_chinch_arena_tetrino';
const TETRINO = 'Tetrino Insecticide';
const ARENA_TRIGGER = 'chinch_20_to_25_per_sqft';
const MAY = 'may_v13_tetrino_hose';
const JUNE = 'jun_v13_hose_blackout';
const WINDOWS = Object.freeze(['apr_v13_spreader_feeding', MAY, JUNE, 'jul_v13_inspect_spot', 'aug_v13_hose_blackout', 'sep_v13_hose_blackout', 'oct_v13_spreader_fall']);
const TETRINO_GATES = Object.freeze({ minDistanceFromWaterFt: 25, applyAlone: true, flowZone: '#2 or #3' });
const TETRINO_ROW = Object.freeze({ role: 'insecticide_spot', application_mode: 'spot', rate_per_1000: 0.367, rate_unit: 'fl oz', carrier_gal_per_1000: 2, default_in_plan: false });
const BACKUP_TRIGGER = 'chinch_second_product';
const MAY_TRIGGER = 'chinch_second_product_or_grubs';
const CROSSCHECK_OLD_TRIGGERS = Object.freeze(['chinch_second_product_or_caterpillars', 'chinch_second_product_caterpillars_or_mole_cricket_nymphs']);
const CATERPILLAR_TRIGGER = 'caterpillars_second_product';

const COLUMNS = ['product_id', 'product_name', 'role', 'application_mode', 'rate_per_1000', 'rate_unit', 'carrier_gal_per_1000', 'default_in_plan', 'gates', 'annual_counter', 'mixing', 'report_copy', 'sort_order'];
const JSON_COLUMNS = new Set(['gates', 'annual_counter', 'mixing', 'report_copy']);
const NUMBER_COLUMNS = new Set(['rate_per_1000', 'carrier_gal_per_1000', 'sort_order']);
const TABLES = ['lawn_protocols', 'lawn_protocol_windows', 'lawn_protocol_products', 'lawn_protocol_audit_log'];

function asObject(value) {
  if (typeof value !== 'string') return value && typeof value === 'object' ? value : {};
  try { return JSON.parse(value) || {}; } catch { return {}; }
}
// A stored row's own values, in one spelling (numbers as numbers, JSON parsed), so a copy and a compare agree.
function valueOf(column, value) {
  if (JSON_COLUMNS.has(column)) return asObject(value);
  return NUMBER_COLUMNS.has(column) && value != null ? Number(value) : value ?? null;
}
const snapshot = (row) => Object.fromEntries(COLUMNS.map((column) => [column, valueOf(column, row[column])]));
const stored = (spec) => Object.fromEntries(Object.entries(spec).map(([column, value]) => [column, JSON_COLUMNS.has(column) ? JSON.stringify(value) : value]));
const activeRow = (rows, matches) => (rows || []).find((row) => asObject(row.gates).retired !== true && matches(row));
const isTetrino = (row) => row.product_name === TETRINO;
const isArena = (row) => asObject(row.gates).trigger === ARENA_TRIGGER;

async function hasAll(knex) {
  for (const table of TABLES) if (!(await knex.schema.hasTable(table))) return false;
  return true;
}

// What each product's new rows carry in this protocol, read from its linked row: Arena's June row as it is, Tetrino's May row's link.
function newRowSpecs(rowsByWindow) {
  const arena = activeRow(rowsByWindow.get(JUNE), isArena);
  const tetrino = activeRow(rowsByWindow.get(MAY), isTetrino);
  return [
    arena?.product_id && snapshot(arena),
    tetrino?.product_id && {
      ...TETRINO_ROW, product_id: tetrino.product_id, product_name: TETRINO, gates: { trigger: BACKUP_TRIGGER, ...TETRINO_GATES },
      annual_counter: asObject(tetrino.annual_counter), mixing: {}, report_copy: { role: TETRINO_ROW.role },
    },
  ].filter(Boolean);
}

async function insertMissing(knex, window, rows, specs) {
  const inserted = [];
  let place = rows.reduce((max, row) => Math.max(max, Number(row.sort_order)), 0);
  for (const spec of specs) {
    if (activeRow(rows, (row) => row.product_name === spec.product_name || String(row.product_id) === String(spec.product_id))) continue;
    place += 1;
    const written = { ...spec, sort_order: place };
    const [made] = await knex('lawn_protocol_products').insert({ lawn_protocol_window_id: window.id, ...stored(written) }).returning('id');
    inserted.push({ rowId: made.id ?? made, written });
  }
  return inserted;
}

async function updateRow(knex, row, patch) {
  const before = snapshot(row);
  const written = { ...before, ...patch };
  if (isDeepStrictEqual(before, written)) return null;
  await knex('lawn_protocol_products').where({ id: row.id }).update({ ...stored(patch), updated_at: knex.fn.now() });
  return { rowId: row.id, before, written };
}

async function patchProtocol(knex, protocol) {
  const windows = await knex('lawn_protocol_windows').where({ lawn_protocol_id: protocol.id }).whereIn('window_key', WINDOWS).select('id', 'window_key');
  const rowsByWindow = new Map();
  for (const window of windows) rowsByWindow.set(window.window_key, await knex('lawn_protocol_products').where({ lawn_protocol_window_id: window.id }).forUpdate().select('*'));
  const specs = newRowSpecs(rowsByWindow);
  const inserted = [];
  for (const window of windows) inserted.push(...await insertMissing(knex, window, rowsByWindow.get(window.window_key), specs));
  const updated = [];
  const may = activeRow(rowsByWindow.get(MAY), isTetrino);
  if (may) updated.push(await updateRow(knex, may, { ...TETRINO_ROW, gates: { trigger: MAY_TRIGGER, ...TETRINO_GATES }, report_copy: { role: TETRINO_ROW.role } }));
  for (const row of [...rowsByWindow.values()].flat()) {
    const gates = asObject(row.gates);
    if (CROSSCHECK_OLD_TRIGGERS.includes(gates.trigger)) updated.push(await updateRow(knex, row, { rate_per_1000: null, rate_unit: 'label_rate', gates: { ...gates, trigger: CATERPILLAR_TRIGGER } }));
  }
  return { inserted, updated: updated.filter(Boolean) };
}

exports.up = async function up(knex) {
  if (!(await hasAll(knex))) return;
  for (const protocol of await knex('lawn_protocols').where({ version: V13_VERSION }).select('id')) {
    const { inserted, updated } = await patchProtocol(knex, protocol);
    if (!inserted.length && !updated.length) continue;
    await knex('lawn_protocol_audit_log').insert({
      lawn_protocol_id: protocol.id, actor_name: 'migration 20261229040000', entity_type: 'protocol', entity_id: protocol.id,
      action: ACTION, changed_fields: JSON.stringify(['products']),
      before_snapshot: JSON.stringify({ updated: updated.map(({ rowId, before }) => ({ rowId, before })) }),
      after_snapshot: JSON.stringify({ inserted, updated: updated.map(({ rowId, written }) => ({ rowId, written })) }),
      metadata: JSON.stringify({ migration: MIGRATION, gate: 'GATE_LAWN_V13' }),
    });
  }
};

exports.down = async function down(knex) {
  if (!(await hasAll(knex))) return;
  const logs = await knex('lawn_protocol_audit_log').where({ action: ACTION }).select('id', 'before_snapshot', 'after_snapshot');
  if (!logs.length) return;
  if (await anyV13ProtocolReferenced(knex)) {
    console.log(`[${MIGRATION}] rollback did nothing: a scheduled visit or completion references ${V13_VERSION}`);
    return;
  }
  const inserted = logs.flatMap((log) => asObject(log.after_snapshot).inserted || []);
  const updated = logs.flatMap((log) => asObject(log.after_snapshot).updated || []);
  for (const { rowId, written } of [...inserted, ...updated]) {
    const row = await knex('lawn_protocol_products').where({ id: rowId }).first();
    if (row && isDeepStrictEqual(snapshot(row), written)) continue;
    console.log(`[${MIGRATION}] rollback did nothing: row ${rowId} is no longer as written`);
    return;
  }
  await knex('lawn_protocol_products').whereIn('id', inserted.map(({ rowId }) => rowId)).del();
  for (const { rowId, before } of logs.flatMap((log) => asObject(log.before_snapshot).updated || [])) {
    await knex('lawn_protocol_products').where({ id: rowId }).update({ ...stored(before), updated_at: knex.fn.now() });
  }
  await knex('lawn_protocol_audit_log').whereIn('id', logs.map(({ id }) => id)).del();
};

Object.assign(exports, { MIGRATION, ACTION, WINDOWS, ARENA_TRIGGER, BACKUP_TRIGGER, MAY_TRIGGER, CATERPILLAR_TRIGGER, CROSSCHECK_OLD_TRIGGERS, TETRINO_GATES });
