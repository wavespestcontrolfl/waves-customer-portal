/**
 * Lawn protocol v13, cheaper spring products (owner 2027-01-01), on every grass:
 *   1. 9-visit plan, round 2 (the April step's 9-visit row): LESCO Dimension 0.21% 18-0-10 becomes LESCO Stonewall 0.37% 18-0-10, at the
 *      same 4.04 lb per 1,000 sq ft (0.73 lb N, 0.4 lb K2O). The row counts prodiamine, as October's Stonewall row does. Two bags are 1.30 of
 *      the label's 1.5 lb prodiamine per acre a calendar year; the bag's own cap row (9.3 lb per 1,000 sq ft) already adds them up.
 *   2. February and the 12-visit April: LESCO 24-0-11 becomes LESCO 24-0-10 75% PolyPlus OPTI45, at the same nitrogen and the same pounds.
 *   3. Certainty: each month's row says it waits for sedge, kyllinga or crowfootgrass (gates.trigger). Rate, limits and tank stay.
 *
 * The 24-0-10 catalog row has no analysis in production, and the plan sizes the bag from it: 24-0-10 and 75% slow release, both in its
 * name, are filled where empty. A row that holds other figures stops the migration, because the plan would be sized from them. A database
 * built from migrations alone has no such row: it gets one with production's label values.
 *
 * Only a row still exactly as expected changes; another one is left and logged. Each changed row gets one lawn_protocol_audit_log row with
 * the values before and after. A second run writes nothing. down() is a documented no-op, as in 20261228070000: visits are planned
 * and reported against these rows.
 */
const crypto = require('crypto');
const { isDeepStrictEqual } = require('node:util');
const { V13_VERSION, NAMES } = require('./20261005120000_lawn_protocol_v13_staged');
const { DIMENSION, APRIL_WINDOW } = require('./20261006150000_lawn_v13_april_9x_branch');
const { NEW_NAME: STONEWALL } = require('./20261122120000_lawn_v13_october_stonewall');

const MIGRATION = '20270101080000_lawn_v13_cheaper_spring_products';
const ACTION = 'v13_cheaper_spring_products';
const FEBRUARY_WINDOW = 'feb_v13_spreader_green_up';
const OLD_FEED = NAMES.F24;
const NEW_FEED = 'LESCO 24-0-10 75% PolyPlus OPTI45 Spar-TECH 10% Cl MOP Turfgrass Granular Fertilizer 50 lb. Bag';
const CERTAINTY_TRIGGER = 'sedge_kyllinga_or_crowfootgrass';
const COUNTER = 'prodiamine_lb_per_1000';
const TABLES = ['products_catalog', 'lawn_protocols', 'lawn_protocol_windows', 'lawn_protocol_products', 'lawn_protocol_audit_log'];

const SPRING = { fertilizerSafety: true, northPortBlocked: true, blackoutSensitive: true };
const ROUND_2_GATES = { ...SPRING, targetN: '0.73 lb N/1000', targetK2O: '0.4 lb K2O/1000', planVisitsPerYear: 9 };
const FEED_GATES = {
  [FEBRUARY_WINDOW]: { targetN: '0.5 lb N/1000', roundsTargetN: '0.75 lb N/1000', fertilizerSafety: true, blackoutSensitive: true },
  [APRIL_WINDOW]: { ...SPRING, targetN: '0.75 lb N/1000', planVisitsPerYear: 12 },
};
const FACTS = { analysis_n: 24, analysis_p: 0, analysis_k: 10, slow_release_n_pct: 75 };
// Production's row, read 2027-01-01. Report approval keeps its default: that is the owner's.
const CATALOG_ROW = {
  name: NEW_FEED, display_name: 'LESCO 24-0-10 Turf Fertilizer', category: 'fertilizer', active_ingredient: '24-0-10 10%Cl', formulation: 'granular',
  container_size: '50 lb', unit_size_oz: 800, epa_reg_number: 'N/A', default_rate_per_1000: 4.2, rate_unit: 'lb', ...FACTS, service_lines: JSON.stringify(['lawn']), active: true,
  // The label's rule, as 20261027190000 stores it for this name.
  post_application_watering: JSON.stringify({
    mode: 'water_in', water_in_inches: 0.25, water_in_by_hours: 24, source: 'owner',
    label_note: 'Label: "watered into the turf soon after application" (no amount). Owner: 0.25 inch within 24 hours (as LESCO 24-0-11 and 10-0-22).',
    verified_at: '2026-10-27T00:00:00.000Z', verified_by: 'label-check-2026-10-27',
  }),
};

const unsized = (row) => row.rate_per_1000 == null && row.rate_unit === 'lb_n';
// What a row becomes, or null where there is nothing of ours to change. `kept`: one of ours that is not as expected.
function nextOf(row, ids) {
  const { gates } = row;
  if (gates.retired) return null;
  if (row.product_name === NAMES.CER) {
    if (gates.trigger === CERTAINTY_TRIGGER) return null;
    return gates.tankMixWith === NAMES.CEL && !gates.trigger ? { gates: { ...gates, trigger: CERTAINTY_TRIGGER } } : 'kept';
  }
  if (row.window_key === APRIL_WINDOW && row.product_name === DIMENSION) {
    const asExpected = Number(row.rate_per_1000) === 4.04 && row.rate_unit === 'lb' && isDeepStrictEqual(gates, ROUND_2_GATES);
    return asExpected ? { product_name: STONEWALL, product_id: ids[STONEWALL], gates: { ...gates, annualCounter: COUNTER }, annual_counter: { counter: COUNTER } } : 'kept';
  }
  if (row.product_name !== OLD_FEED) return null;
  return unsized(row) && isDeepStrictEqual(gates, FEED_GATES[row.window_key]) ? { product_name: NEW_FEED, product_id: ids[NEW_FEED] } : 'kept';
}

const stored = (values) => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value && typeof value === 'object' ? JSON.stringify(value) : value]));

async function write(knex, row, next) {
  await knex('lawn_protocol_products').where({ id: row.id }).update({ ...stored(next), updated_at: knex.fn.now() });
  const before = Object.fromEntries(Object.keys(next).map((key) => [key, row[key]]));
  await knex('lawn_protocol_audit_log').insert({
    lawn_protocol_id: row.protocol_id, actor_name: 'migration 20270101080000', entity_type: 'protocol', entity_id: row.protocol_id, action: ACTION,
    changed_fields: JSON.stringify(Object.keys(next)), before_snapshot: JSON.stringify({ rowId: row.id, ...before }),
    after_snapshot: JSON.stringify({ rowId: row.id, ...next }), metadata: JSON.stringify({ migration: MIGRATION }),
  });
}

async function onlyRow(knex, name) {
  const rows = await knex('products_catalog').where({ name }).forUpdate().select('id', ...Object.keys(FACTS));
  if (rows.length > 1) throw new Error(`[${MIGRATION}] ${rows.length} catalog rows are named ${name}`);
  return rows[0] || null;
}

async function feedId(knex) {
  const row = await onlyRow(knex, NEW_FEED);
  if (!row) {
    const id = crypto.randomUUID();
    await knex('products_catalog').insert({ id, ...CATALOG_ROW });
    return id;
  }
  const other = Object.keys(FACTS).filter((key) => row[key] != null && Number(row[key]) !== FACTS[key]);
  if (other.length) throw new Error(`[${MIGRATION}] ${NEW_FEED} holds another ${other.join(', ')} than its name`);
  const empty = Object.fromEntries(Object.entries(FACTS).filter(([key]) => row[key] == null));
  if (Object.keys(empty).length) await knex('products_catalog').where({ id: row.id }).update({ ...empty, updated_at: knex.fn.now() });
  return row.id;
}

exports.up = async function up(knex) {
  for (const table of TABLES) if (!(await knex.schema.hasTable(table))) return;
  const rows = await knex('lawn_protocol_products as p')
    .join('lawn_protocol_windows as w', 'p.lawn_protocol_window_id', 'w.id')
    .join('lawn_protocols as l', 'w.lawn_protocol_id', 'l.id')
    .where({ 'l.version': V13_VERSION }).whereIn('p.product_name', [NAMES.CER, DIMENSION, OLD_FEED])
    .orderBy('p.id').forUpdate('p').select('p.*', 'w.window_key', 'l.id as protocol_id');
  if (!rows.length) return;
  const stonewall = await onlyRow(knex, STONEWALL);
  if (!stonewall) throw new Error(`[${MIGRATION}] ${STONEWALL} is not in the catalog`);
  const ids = { [STONEWALL]: stonewall.id, [NEW_FEED]: await feedId(knex) };
  let changed = 0;
  for (const row of rows) {
    const next = nextOf(row, ids);
    if (next === 'kept') console.log(`[${MIGRATION}] kept ${row.window_key} ${row.product_name} (${row.id}): not as expected`);
    else if (next) { await write(knex, row, next); changed += 1; }
  }
  console.log(`[${MIGRATION}] ${changed} rows changed`);
};

exports.down = async function down() {};

Object.assign(exports, { ACTION, STONEWALL, NEW_FEED, OLD_FEED, FEBRUARY_WINDOW, CERTAINTY_TRIGGER });
