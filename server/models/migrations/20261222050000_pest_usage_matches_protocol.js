/**
 * Owner 2026-12-22: the Product usage page must match the current pest protocol.
 *   Bi-Monthly and Monthly Pest Control: LESCO Crosscheck Plus 2.5 fl oz + LESCO 90/10 surfactant 0.25 fl oz + Atticus Antapex
 *     WSG 1 g, the visit the pricing engine already costs (service-pricing.js). No Taurus SC: its label allows 4 a year at 0.03%.
 *   General Pest Perimeter: removed. It repeated the pest visit and only stood in when Quarterly had no rows.
 *   Quarterly Pest Control already holds its recipe (20261222020000) and is not touched.
 *
 * Cost list only: no customer price reads this table. A service type changes only while its rows are exactly ones a migration
 * wrote, or it has none (Monthly), so an office edit stays; a list that is kept is logged.
 * down() is a documented no-op: the rows are office-editable. The audit_log events hold every row from before.
 */
const TAG = 'migration:20261222050000';
const LOG = '[20261222050000]';
const CROSSCHECK = 'LESCO Crosscheck Plus';
const SURFACTANT = 'LESCO 90/10 Nonionic Surfactant';
const ANTAPEX = 'Atticus Antapex WSG';
const DEMAND = 'Demand CS';
const NOTE = 'Regular pest visit (owner 2026-12-22): Crosscheck 2.5 fl oz + Surfactant 0.25 fl oz + Antapex 1 g. Taurus SC is on Quarterly only.';

// [product, amount, unit, amount per 1,000 sq ft, main product], by product name.
const VISIT = [[ANTAPEX, 1, 'g', null, true], [SURFACTANT, 0.25, 'fl_oz', null, false], [CROSSCHECK, 2.5, 'fl_oz', null, true]];
const TANK_ONLY = [[SURFACTANT, 0.25, 'fl_oz', null, false], [CROSSCHECK, 2.5, 'fl_oz', null, true]]; // 20261119120000 + 20261126220000
const SEEDED_PERIMETER = [[DEMAND, 1.6, 'oz', 0.4, true]];
const SEEDED_BIMONTHLY = [[ANTAPEX, 0.5, 'packets', null, true], [DEMAND, 1.6, 'oz', 0.4, true]];
const CHANGES = [
  { serviceType: 'Bi-Monthly Pest Control', from: [TANK_ONLY, SEEDED_BIMONTHLY], to: VISIT },
  { serviceType: 'Monthly Pest Control', from: [[]], to: VISIT },
  { serviceType: 'General Pest Perimeter', from: [TANK_ONLY, SEEDED_PERIMETER], to: [] },
];

const num = (value) => (value == null ? null : Number(value));
const key = (list) => JSON.stringify(list.map((row) => JSON.stringify(row)).sort());
const shape = (rows) => rows.map((r) => [r.name, num(r.usage_amount), r.usage_unit, num(r.usage_per_1000sf), r.is_primary === true]);

const read = (knex, serviceType) => knex('service_product_usage as spu')
  .join('products_catalog as pc', 'pc.id', 'spu.product_id')
  .where('spu.service_type', serviceType)
  .select('spu.*', 'pc.name');

async function activeProducts(knex) {
  const names = VISIT.map(([name]) => name);
  const rows = await knex('products_catalog').whereIn('name', names).where({ active: true }).select('id', 'name');
  if (rows.length !== names.length || new Set(rows.map((r) => r.name)).size !== names.length) return null;
  return new Map(rows.map((r) => [r.name, r.id]));
}

async function change(knex, { serviceType, from, to }, products) {
  const before = await read(knex, serviceType);
  if (!from.some((rows) => key(rows) === key(shape(before)))) {
    console.log(`${LOG} ${serviceType}: not a list a migration wrote, kept`);
    return;
  }
  if (before.length) await knex('service_product_usage').whereIn('id', before.map((r) => r.id)).del();
  const rows = to.map(([name, amount, unit, per1000, primary]) => ({
    service_type: serviceType, product_id: products.get(name), usage_amount: amount, usage_unit: unit,
    usage_per_1000sf: per1000, is_primary: primary, notes: NOTE,
  }));
  if (rows.length) await knex('service_product_usage').insert(rows);
  const after = await read(knex, serviceType);
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `${TAG}:usage`, resource_type: 'service_product_usage', resource_id: String([...before, ...after][0].id),
    metadata: { service_type: serviceType, before, after }, critical: true, trx: knex,
  });
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('service_product_usage'))) return;
  await knex.raw('LOCK TABLE service_product_usage IN SHARE ROW EXCLUSIVE MODE');
  const products = await activeProducts(knex);
  if (!products) {
    console.log(`${LOG} not exactly one active row for each product: nothing changed`);
    return;
  }
  for (const item of CHANGES) await change(knex, item, products);
};

// Documented no-op: see the header.
exports.down = async function down() {};
