/**
 * Lawn protocol v13, the lawn bug list (owner 2027-01-01). The recipe (server/config/lawn-protocol-v13.json) says the same; the plan, the
 * technician sheet and the treatment guide read these staged rows.
 *
 *   1. Off the plan: Tetrino, Suprado, Topchoice, Advion Insect Granule and Dylox 6.2 G. Their rows get gates.retired, the flag every reader
 *      already leaves out. Catalog rows, stock and what closed visits recorded stay.
 *   2. Arena 50 WDG is first on chinch bugs and on grubs found in the soil: same rate, still once a year for both together.
 *   3. Dylox 420 SL stands beside every Arena row, April to October: second on chinch bugs, and for large grubs. 6.9 fl oz per 1,000 sq ft
 *      in 2 gal (EPA 5481-643-101563, 2014 label under 432-1464), 25 ft from water, 7 days apart, 2 a year (the label allows 3).
 *   4. LESCO Crosscheck Plus: no longer a caterpillar product. June and July: small mole crickets from 0.5 fl oz per 1,000 sq ft in 2 gal,
 *      and fire ant mounds. Every other month: mounds only, with no rate per 1,000 sq ft, because a mound takes 1 fl oz whatever its size.
 *
 * Dylox 420 SL's catalog rate is filled with the program's where it is empty. A database built from migrations alone has no such row: it
 * gets one with production's label values. Every new row is default_in_plan false: nothing enters a plan by itself.
 *
 * Open visits read the live rows; a closed visit keeps what it recorded. A second run writes nothing. down() is all or nothing, as in
 * 20261229040000; the catalog row stays.
 */
const crypto = require('crypto');
const { isDeepStrictEqual } = require('node:util');
const { V13_VERSION } = require('./20261005120000_lawn_protocol_v13_staged');
const { anyV13ProtocolReferenced } = require('../../services/lawn-v13-rollback-guard');
const { ARENA_TRIGGER } = require('./20261229040000_lawn_v13_chinch_arena_then_tetrino');

const MIGRATION = '20270101090000_lawn_v13_liquid_bug_list';
const ACTION = 'v13_liquid_bug_list';
const ARENA = 'Arena 50 WDG';
const DYLOX = 'Dylox 420 SL T&O Insecticide';
const DYLOX_EPA = '5481-643-101563';
const CROSSCHECK = 'LESCO Crosscheck Plus';
const OFF_THE_PLAN = Object.freeze(['Tetrino Insecticide', 'Suprado Insecticide', 'Topchoice Granular Insecticide', 'Advion Insect Granule', 'Dylox 6.2 G Granular Insecticide']);
const ARENA_FIRST_TRIGGER = 'chinch_first_product_or_grubs';
const DYLOX_TRIGGER = 'chinch_second_product_or_large_grubs';
const MOUNDS_TRIGGER = 'fire_ant_mounds';
const CRICKETS_TRIGGER = 'small_mole_crickets_or_fire_ant_mounds';
const CRICKET_MONTHS = Object.freeze([6, 7]);

const SPOT = Object.freeze({ role: 'insecticide_spot', application_mode: 'spot', default_in_plan: false });
const DYLOX_ROW = Object.freeze({
  ...SPOT, product_name: DYLOX, rate_per_1000: 6.9, rate_unit: 'fl oz', carrier_gal_per_1000: 2, annual_counter: { maxApplications: 2 }, mixing: {}, report_copy: { role: SPOT.role },
  gates: { trigger: DYLOX_TRIGGER, annualMaxApps: 2, minIntervalDays: 7, minDistanceFromWaterFt: 25, postAppIrrigation: true },
});
const crosscheckUse = (month) => (CRICKET_MONTHS.includes(Number(month))
  ? { rate_per_1000: 0.5, rate_unit: 'fl oz', carrier_gal_per_1000: 2, gates: { trigger: CRICKETS_TRIGGER, minDistanceFromWaterFt: 25 } }
  : { rate_per_1000: null, rate_unit: 'label_rate', carrier_gal_per_1000: null, gates: { trigger: MOUNDS_TRIGGER, minDistanceFromWaterFt: 25, flOzPerGal: 1 } });
// Staff words that named a product now off the plan.
const TEXT = Object.freeze([
  ['optional scouted Tetrino, chinch bug, weed and dry spots', 'chinch bug, weed and dry spots'],
  ['Tetrino alone on sunny turf; chinch bug spots outside the sunny turf; weed and dry spots', 'Chinch bug, weed and dry spots'],
  ['; note mole crickets for Dylox on the next spreader visit', ''],
]);
const WORD_COLUMNS = ['goal', 'service_report_context'];

// Production's row, read 2027-01-01.
const CATALOG_ROW = {
  name: DYLOX, category: 'insecticide', active_ingredient: 'Trichlorfon 37.3%', moa_group: 'Group 1B', irac_group: '1B', formulation: 'SL', container_size: '2.5 gal', unit_size_oz: 320,
  epa_reg_number: DYLOX_EPA, default_rate_per_1000: 6.9, rate_unit: 'fl_oz', signal_word: 'Caution', service_lines: JSON.stringify(['lawn']), active: true,
  reentry_text: 'Keep people and pets off treated areas until sprays have dried completely.',
  target_pests: JSON.stringify(['Tropical sod webworms', 'Tawny mole crickets', 'White grubs']),
  post_application_watering: JSON.stringify({
    mode: 'water_in', source: 'owner', water_in_inches: 0.25, water_in_by_hours: 24, water_in_same_day: true,
    label_note: 'Label: "After application (on the same day), irrigate with sufficient water to thoroughly wet the remaining thatch and top layers of the soil." (no amount; the same line covers white grubs, mole crickets, chinch bugs and the surface feeders). Owner: 0.25 inch, the same day (as Dylox 6.2 G Granular).', verified_at: '2026-10-27T00:00:00.000Z', verified_by: 'label-check-2026-10-27',
  }),
};

const COLUMNS = ['product_id', 'product_name', 'role', 'application_mode', 'rate_per_1000', 'rate_unit', 'carrier_gal_per_1000', 'default_in_plan', 'gates', 'annual_counter', 'mixing', 'report_copy', 'sort_order'];
const JSON_COLUMNS = new Set(['gates', 'annual_counter', 'mixing', 'report_copy', 'service_report_context']);
const NUMBER_COLUMNS = new Set(['rate_per_1000', 'carrier_gal_per_1000', 'sort_order']);
const TABLES = ['products_catalog', 'lawn_protocols', 'lawn_protocol_windows', 'lawn_protocol_products', 'lawn_protocol_audit_log'];

function asObject(value) {
  if (typeof value !== 'string') return value && typeof value === 'object' ? value : {};
  try { return JSON.parse(value) || {}; } catch { return {}; }
}
// A stored value in one spelling (numbers as numbers, JSON parsed), so a copy and a compare agree.
function valueOf(column, value) {
  if (JSON_COLUMNS.has(column)) return asObject(value);
  return NUMBER_COLUMNS.has(column) && value != null ? Number(value) : value ?? null;
}
const snapshot = (row, columns = COLUMNS) => Object.fromEntries(columns.map((column) => [column, valueOf(column, row[column])]));
const stored = (spec) => Object.fromEntries(Object.entries(spec).map(([column, value]) => [column, JSON_COLUMNS.has(column) ? JSON.stringify(value) : value]));
const isLive = (row) => asObject(row.gates).retired !== true;

async function hasAll(knex) {
  for (const table of TABLES) if (!(await knex.schema.hasTable(table))) return false;
  return true;
}

async function dyloxId(knex) {
  const rows = await knex('products_catalog').where({ name: DYLOX }).orWhere({ epa_reg_number: DYLOX_EPA }).forUpdate().select('id', 'default_rate_per_1000', 'rate_unit');
  if (rows.length > 1) throw new Error(`[${MIGRATION}] ${rows.length} catalog rows are ${DYLOX}`);
  if (!rows.length) {
    const id = crypto.randomUUID();
    await knex('products_catalog').insert({ id, ...CATALOG_ROW });
    return id;
  }
  const [{ id, default_rate_per_1000: rate, rate_unit: unit }] = rows;
  if (rate == null && (unit || 'fl_oz') === 'fl_oz') await knex('products_catalog').where({ id }).update({ default_rate_per_1000: 6.9, rate_unit: 'fl_oz', updated_at: knex.fn.now() });
  return id;
}

// What one of a window's rows becomes, or null where it stays.
function patchOf(row, month) {
  const gates = asObject(row.gates);
  if (OFF_THE_PLAN.includes(row.product_name)) return { gates: { ...gates, retired: true } };
  if (row.product_name === ARENA && gates.trigger === ARENA_TRIGGER) return { gates: { ...gates, trigger: ARENA_FIRST_TRIGGER } };
  return row.product_name === CROSSCHECK ? crosscheckUse(month) : null;
}

// The rows a window is missing: Dylox 420 SL beside a live Arena row, and Crosscheck in every month.
function missingFrom(rows, month, ids) {
  const live = (name) => rows.some((row) => isLive(row) && row.product_name === name);
  return [
    live(ARENA) && !live(DYLOX) && { ...DYLOX_ROW, product_id: ids[DYLOX] },
    !live(CROSSCHECK) && { ...SPOT, product_name: CROSSCHECK, product_id: ids[CROSSCHECK], ...crosscheckUse(month), annual_counter: {}, mixing: {}, report_copy: { role: SPOT.role } },
  ].filter(Boolean);
}

async function updateRow(knex, table, { id }, before, patch) {
  const written = { ...before, ...patch };
  if (isDeepStrictEqual(before, written)) return null;
  await knex(table).where({ id }).update({ ...stored(patch), updated_at: knex.fn.now() });
  return { table, rowId: id, before, written };
}

const reword = (text) => TEXT.reduce((words, [from, to]) => words.replace(from, () => to), text);
function wordsPatch(window) {
  const context = asObject(window.service_report_context);
  return { goal: window.goal && reword(window.goal), service_report_context: context.goal ? { ...context, goal: reword(context.goal) } : context };
}

async function patchWindow(knex, window, ids) {
  const rows = await knex('lawn_protocol_products').where({ lawn_protocol_window_id: window.id }).orderBy('sort_order').forUpdate().select('*');
  const updated = [await updateRow(knex, 'lawn_protocol_windows', window, snapshot(window, WORD_COLUMNS), wordsPatch(window))];
  for (const row of rows.filter(isLive)) {
    const patch = patchOf(row, window.month);
    if (patch) updated.push(await updateRow(knex, 'lawn_protocol_products', row, snapshot(row), patch));
  }
  const inserted = [];
  let place = rows.reduce((max, row) => Math.max(max, Number(row.sort_order)), 0);
  for (const spec of missingFrom(rows, window.month, ids)) {
    place += 1;
    const written = { ...spec, sort_order: place };
    const [made] = await knex('lawn_protocol_products').insert({ lawn_protocol_window_id: window.id, ...stored(written) }).returning('id');
    inserted.push({ rowId: made.id ?? made, written: snapshot(written) });
  }
  return { inserted, updated: updated.filter(Boolean) };
}

exports.up = async function up(knex) {
  if (!(await hasAll(knex))) return;
  const protocols = await knex('lawn_protocols').where({ version: V13_VERSION }).select('id');
  const crosscheck = await knex('products_catalog').where({ name: CROSSCHECK }).first('id');
  if (!protocols.length || !crosscheck) return;
  const ids = { [DYLOX]: await dyloxId(knex), [CROSSCHECK]: crosscheck.id };
  for (const protocol of protocols) {
    const done = { inserted: [], updated: [] };
    for (const window of await knex('lawn_protocol_windows').where({ lawn_protocol_id: protocol.id }).orderBy('month').select('id', 'month', ...WORD_COLUMNS)) {
      const { inserted, updated } = await patchWindow(knex, window, ids);
      done.inserted.push(...inserted);
      done.updated.push(...updated);
    }
    if (!done.inserted.length && !done.updated.length) continue;
    await knex('lawn_protocol_audit_log').insert({
      lawn_protocol_id: protocol.id, actor_name: 'migration 20270101090000', entity_type: 'protocol', entity_id: protocol.id,
      action: ACTION, changed_fields: JSON.stringify(['products', 'goal']),
      before_snapshot: JSON.stringify({ updated: done.updated.map(({ table, rowId, before }) => ({ table, rowId, before })) }),
      after_snapshot: JSON.stringify({ inserted: done.inserted, updated: done.updated.map(({ table, rowId, written }) => ({ table, rowId, written })) }),
      metadata: JSON.stringify({ migration: MIGRATION, gate: 'GATE_LAWN_V13' }),
    });
  }
};

// The first row that no longer reads as this migration wrote it, or undefined.
async function changedSince(knex, writes) {
  for (const { table = 'lawn_protocol_products', rowId, written } of writes) {
    const row = await knex(table).where({ id: rowId }).first();
    if (!row || !isDeepStrictEqual(snapshot(row, Object.keys(written)), written)) return rowId;
  }
  return undefined;
}

exports.down = async function down(knex) {
  if (!(await hasAll(knex))) return;
  const logs = await knex('lawn_protocol_audit_log').where({ action: ACTION }).select('id', 'before_snapshot', 'after_snapshot');
  if (!logs.length) return;
  const after = logs.map((log) => asObject(log.after_snapshot));
  const inserted = after.flatMap((log) => log.inserted || []);
  const inUse = await anyV13ProtocolReferenced(knex);
  const changed = inUse ? undefined : await changedSince(knex, [...inserted, ...after.flatMap((log) => log.updated || [])]);
  if (inUse || changed) {
    console.log(`[${MIGRATION}] rollback did nothing: ${inUse ? `a scheduled visit or completion references ${V13_VERSION}` : `row ${changed} is no longer as written`}`);
    return;
  }
  await knex('lawn_protocol_products').whereIn('id', inserted.map(({ rowId }) => rowId)).del();
  for (const { table, rowId, before } of logs.flatMap((log) => asObject(log.before_snapshot).updated || [])) await knex(table).where({ id: rowId }).update({ ...stored(before), updated_at: knex.fn.now() });
  await knex('lawn_protocol_audit_log').whereIn('id', logs.map(({ id }) => id)).del();
};

Object.assign(exports, { MIGRATION, ACTION, DYLOX, CROSSCHECK, ARENA, OFF_THE_PLAN, ARENA_FIRST_TRIGGER, DYLOX_TRIGGER, MOUNDS_TRIGGER, CRICKETS_TRIGGER });
