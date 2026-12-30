/**
 * Tetrino mixes as its label allows, and Stonewall 4FL gets its EPA number (owner 2026-12-30: "if the label allows mixing, you should
 * be able to mix it", and a missing EPA number is looked up and added).
 *
 *   1. The "Apply Tetrino alone" mix rule is removed. The label (EPA 432-1591) says it "may be used with other pesticides, fertilizers,
 *      and micronutrients", so the label facts answer each pair.
 *   2. Tetrino's lawn v13 rows lose gates.applyAlone, which blocked a plan that held another spray. They gain gates.ownWater: the dose
 *      still goes down in the row's own 2 gal per 1,000 sq ft. Rate, trigger, FlowZone and the 25 ft from water stay.
 *   3. LESCO Stonewall 4FL is Barricade 4FL (EPA 100-1139) sold by LESCO: 100-1139-10404, the number on LESCO's own label and safety
 *      sheet. 10404-122 is another product, Stonewall 4L. Only a blank number is filled.
 *
 * A rule the office changed, a row without the gate and a number already on file are left as they are. down() puts back only what up()
 * changed and nobody has changed since.
 */
const { V13_VERSION } = require('./20261005120000_lawn_protocol_v13_staged');

const MIGRATION = '20261230070000_tetrino_mixes_stonewall_number';
const TETRINO = 'Tetrino Insecticide';
const ALONE = 'Apply Tetrino alone. Do not mix it with any other product.';
const STONEWALL = 'LESCO Stonewall 4FL Prodiamine 40.7% Pre-Emergent Liquid Herbicide';
const EPA = '100-1139-10404';
const TABLES = ['products_catalog', 'product_mix_rules', 'lawn_protocols', 'lawn_protocol_windows', 'lawn_protocol_products', 'audit_log'];
const ACTIONS = { rule: `migration:${MIGRATION}:rule`, rows: `migration:${MIGRATION}:rows`, epa: `migration:${MIGRATION}:epa` };

const asObject = (value) => (typeof value === 'string' ? JSON.parse(value || '{}') : value) || {};

async function ready(knex) {
  for (const table of TABLES) if (!(await knex.schema.hasTable(table))) return false;
  return true;
}

async function record(knex, step, type, id, metadata) {
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: ACTIONS[step], resource_type: type, resource_id: String(id),
    metadata: { migration: MIGRATION, ...metadata }, critical: true, trx: knex,
  });
}

async function removeRule(knex) {
  const rules = await knex('product_mix_rules').where({ group_b: 'any', verdict: 'never', reason: ALONE, active: true })
    .update({ active: false, version: knex.raw('version + 1'), updated_at: knex.fn.now() }).returning(['id', 'version']);
  for (const { id, version } of rules) await record(knex, 'rule', 'product_mix_rules', id, { version });
}

const tetrinoRows = (knex) => knex('lawn_protocol_products as p')
  .join('lawn_protocol_windows as w', 'w.id', 'p.lawn_protocol_window_id').join('lawn_protocols as l', 'l.id', 'w.lawn_protocol_id')
  .where({ 'l.version': V13_VERSION, 'p.product_name': TETRINO }).select('p.id', 'p.gates');

const setGates = (knex, id, gates) => knex('lawn_protocol_products').where({ id }).update({ gates: JSON.stringify(gates), updated_at: knex.fn.now() });

async function freeRows(knex) {
  for (const row of await tetrinoRows(knex)) {
    const { applyAlone, ...rest } = asObject(row.gates);
    if (applyAlone !== true) continue;
    await setGates(knex, row.id, { ...rest, ownWater: true });
    await record(knex, 'rows', 'lawn_protocol_products', row.id, { before: { applyAlone: true }, after: { ownWater: true } });
  }
}

async function addNumber(knex) {
  const rows = await knex('products_catalog').where({ name: STONEWALL }).whereRaw("COALESCE(TRIM(epa_reg_number), '') = ''")
    .update({ epa_reg_number: EPA, updated_at: knex.fn.now() }).returning('id');
  for (const row of rows) await record(knex, 'epa', 'products_catalog', row.id ?? row, { product: STONEWALL, epa: EPA });
}

exports.up = async function up(knex) {
  if (!(await ready(knex))) return;
  await removeRule(knex);
  await freeRows(knex);
  await addNumber(knex);
};

const logged = (knex, step) => knex('audit_log').where({ action: ACTIONS[step] }).select('id', 'resource_id', 'metadata');

exports.down = async function down(knex) {
  if (!(await ready(knex))) return;
  for (const log of await logged(knex, 'rule')) {
    await knex('product_mix_rules').where({ id: log.resource_id, active: false, version: asObject(log.metadata).version })
      .update({ active: true, version: knex.raw('version + 1'), updated_at: knex.fn.now() });
  }
  const changed = new Set((await logged(knex, 'rows')).map((log) => log.resource_id));
  for (const row of await tetrinoRows(knex)) {
    const { ownWater, ...rest } = asObject(row.gates);
    if (changed.has(String(row.id)) && ownWater === true) await setGates(knex, row.id, { ...rest, applyAlone: true });
  }
  for (const log of await logged(knex, 'epa')) {
    await knex('products_catalog').where({ id: log.resource_id, epa_reg_number: EPA }).update({ epa_reg_number: null, updated_at: knex.fn.now() });
  }
};

Object.assign(exports, { MIGRATION, TETRINO, ALONE, STONEWALL, EPA });
