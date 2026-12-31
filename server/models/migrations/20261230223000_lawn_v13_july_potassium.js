/**
 * Lawn protocol v13, July: granular potassium on the 12-visit plan (owner 2026-12-30; replaces his 2026-10-08 "december only, no july
 * potash" for that plan). LESCO Elite 0-0-50 at 1.0 lb per 1,000 sq ft (0.5 lb K2O, spreader #7, both on the bag label) is July's
 * whole-lawn step, so July is a spreader visit. The recipe (server/config/lawn-protocol-v13.json) says the same. It has no nitrogen
 * or phosphorus, so the June 1 to September 30 ban allows it. The row states its own 1.0 lb: the catalog default is 2.0.
 *
 * The 9-visit plan does not change: its July 13 round runs the August step, and the recipe's July visit keeps a 9-visit variant with
 * no whole-lawn product.
 *
 * Per v13 protocol, both or neither: the July window becomes a spreader window and the 0-0-50 row is added. A window an admin edited,
 * or one that already holds an active 0-0-50 row, is left alone and logged. The July spot rows and the catalog are not touched (the
 * product's watering rule and report approval are already there).
 *
 * down() is all or nothing: it does nothing while a visit or completion references v13, or once a row or window is no longer as written.
 */
const { isDeepStrictEqual } = require('node:util');
const { V13_VERSION } = require('./20261005120000_lawn_protocol_v13_staged');
const { anyV13ProtocolReferenced } = require('../../services/lawn-v13-rollback-guard');

const MIGRATION = '20261230223000_lawn_v13_july_potassium';
const ACTION = 'v13_july_potassium';
const WINDOW_KEY = 'jul_v13_inspect_spot'; // never renamed: visits are pinned to it
const PRODUCT = 'LESCO Elite 0-0-50 AM 18% S SOP Turfgrass Granular Fertilizer';
const TABLES = ['products_catalog', 'lawn_protocols', 'lawn_protocol_windows', 'lawn_protocol_products', 'lawn_protocol_audit_log'];

const windowShape = ({ title, goal, tasks, visitType, mode }) => ({
  title, goal, visit_type: visitType, production_mode: mode, required_tasks: tasks,
  customer_note_templates: [`${title}: service completed according to the Waves lawn program and local ordinance gates.`],
  service_report_context: { title, goal, complianceSummary: true, includeProducts: true, includeScouting: true },
  assessment_bridge: { writeExpectedWindow: true, writeWatchItems: true, requiredTasks: tasks },
  wiki_refs: tasks.map((task) => `protocols/lawn/${task}`),
});
const TASKS = ['required_10_minute_inspection', 'photos_for_problem_areas'];
const OLD_WINDOW = windowShape({
  title: 'July Inspect and Spot', goal: 'No whole-lawn tool: inspect the lawn and treat spots only.', tasks: TASKS,
  visitType: 'scout_first', mode: 'scout_or_premium_route',
});
const NEW_WINDOW = windowShape({
  title: 'July Potassium Feeding (spreader)', goal: 'Inspect the whole lawn, treat spots, and follow the plan step for July.', tasks: [...TASKS, 'blackout_zero_np'],
  visitType: 'granular_production_plus_spots', mode: 'spreader_plus_spot_backpack',
});
const ROW = {
  product_name: PRODUCT, role: 'potassium_nutrition', application_mode: 'broadcast', rate_per_1000: 1, rate_unit: 'lb', carrier_gal_per_1000: null, default_in_plan: true,
  gates: { targetK2O: '0.5 lb K2O/1000', requiresZeroNP: true, fertilizerSafety: true, planVisitsPerYear: 12 },
  annual_counter: {}, mixing: {}, report_copy: { role: 'potassium_nutrition' },
};

const parsed = (value) => {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
};
// A stored row read back in the spelling it was written in (numerics as numbers, JSON parsed), over the columns `like` names.
const readAs = (row, like) => Object.fromEntries(Object.entries(like).map(([column, value]) => {
  if (typeof value === 'number') return [column, Number(row[column])];
  return [column, value && typeof value === 'object' ? parsed(row[column]) : row[column]];
}));
const matches = (row, like) => Boolean(row) && isDeepStrictEqual(readAs(row, like), like);
const stored = (spec) => Object.fromEntries(Object.entries(spec).map(([column, value]) => [column, value && typeof value === 'object' ? JSON.stringify(value) : value]));

async function hasAll(knex) {
  for (const table of TABLES) if (!(await knex.schema.hasTable(table))) return false;
  return true;
}

async function patchProtocol(knex, protocol, productId) {
  const window = await knex('lawn_protocol_windows').where({ lawn_protocol_id: protocol.id, window_key: WINDOW_KEY }).forUpdate().first();
  if (!matches(window, OLD_WINDOW)) {
    console.log(`[${MIGRATION}] protocol ${protocol.id}: the July window is not as expected, nothing written`);
    return;
  }
  const rows = await knex('lawn_protocol_products').where({ lawn_protocol_window_id: window.id }).select('product_id', 'gates', 'sort_order');
  if (rows.some((row) => String(row.product_id) === String(productId) && parsed(row.gates)?.retired !== true)) {
    console.log(`[${MIGRATION}] protocol ${protocol.id}: July already holds the 0-0-50, nothing written`);
    return;
  }
  // First in its window, like every other month's whole-lawn product.
  const written = { ...ROW, product_id: productId, sort_order: Math.min(1, ...rows.map((row) => Number(row.sort_order))) - 1 };
  await knex('lawn_protocol_windows').where({ id: window.id }).update({ ...stored(NEW_WINDOW), updated_at: knex.fn.now() });
  const [made] = await knex('lawn_protocol_products').insert({ lawn_protocol_window_id: window.id, ...stored(written) }).returning('id');
  await knex('lawn_protocol_audit_log').insert({
    lawn_protocol_id: protocol.id, actor_name: 'migration 20261230223000', entity_type: 'protocol', entity_id: protocol.id,
    action: ACTION, changed_fields: JSON.stringify(['products', 'window']),
    before_snapshot: JSON.stringify({ window: OLD_WINDOW }),
    after_snapshot: JSON.stringify({ windowId: window.id, window: NEW_WINDOW, rowId: made.id ?? made, row: written }),
    metadata: JSON.stringify({ migration: MIGRATION, gate: 'GATE_LAWN_V13' }),
  });
}

exports.up = async function up(knex) {
  if (!(await hasAll(knex))) return;
  const product = await knex('products_catalog').where({ name: PRODUCT }).first('id');
  if (!product) {
    console.warn(`[${MIGRATION}] ${PRODUCT} is not in the catalog, nothing written`);
    return;
  }
  for (const protocol of await knex('lawn_protocols').where({ version: V13_VERSION }).select('id')) await patchProtocol(knex, protocol, product.id);
};

exports.down = async function down(knex) {
  if (!(await hasAll(knex))) return;
  const logs = await knex('lawn_protocol_audit_log').where({ action: ACTION }).select('id', 'after_snapshot');
  if (!logs.length) return;
  if (await anyV13ProtocolReferenced(knex)) {
    console.log(`[${MIGRATION}] rollback did nothing: a scheduled visit or completion references ${V13_VERSION}`);
    return;
  }
  const written = logs.map((log) => parsed(log.after_snapshot));
  for (const { windowId, window, rowId, row } of written) {
    const same = matches(await knex('lawn_protocol_windows').where({ id: windowId }).first(), window)
      && matches(await knex('lawn_protocol_products').where({ id: rowId }).first(), row);
    if (same) continue;
    console.log(`[${MIGRATION}] rollback did nothing: July of window ${windowId} is no longer as written`);
    return;
  }
  await knex('lawn_protocol_products').whereIn('id', written.map(({ rowId }) => rowId)).del();
  await knex('lawn_protocol_windows').whereIn('id', written.map(({ windowId }) => windowId)).update({ ...stored(OLD_WINDOW), updated_at: knex.fn.now() });
  await knex('lawn_protocol_audit_log').whereIn('id', logs.map(({ id }) => id)).del();
};

Object.assign(exports, { MIGRATION, ACTION, WINDOW_KEY, PRODUCT, ROW, OLD_WINDOW, NEW_WINDOW });
