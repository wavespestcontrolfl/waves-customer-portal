/**
 * Owner 2026-12-25 ("use roration"): monthly and seasonal mosquito visits take turns between PolyZone and bifenthrin
 * (services/mosquito-rotation.js), so a plan visit gets its own list. The amounts are the average visit of a 12-visit plan, per
 * 1,000 sq ft of LOT with 20% of it sprayed: one PolyZone + Tekko Pro visit (1.1 and 1 fl oz a gallon, a gallon per 1,500 sprayed
 * sq ft), six of Crosscheck Plus (1) and five of PolyZone (0.75), a gallon per 1,000. The barrier and IGR lists stay for one-time
 * and commercial sprays.
 *
 * Cost list only: no customer price reads this table. Nothing is written when the type already has rows, or a product has no single
 * active row (logged). down() is a documented no-op: the rows are office-editable.
 */
const LOG = '[20261226090000]';
const SERVICE_TYPE = 'Mosquito Treatment - Monthly & Seasonal Plans';
const ROWS = [
  ['Suspend Polyzone', 0.0747, true, 'Average plan visit: 6 of 12 visits'],
  ['LESCO Crosscheck Plus', 0.1, false, 'Average plan visit: 6 of 12 visits'],
  ['Tekko Pro IGR', 0.0111, false, 'Average plan visit: the first visit only'],
];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('service_product_usage'))) return;
  await knex.raw('LOCK TABLE service_product_usage IN SHARE ROW EXCLUSIVE MODE');
  if (await knex('service_product_usage').where({ service_type: SERVICE_TYPE }).first('id')) return;
  const products = await knex('products_catalog').whereIn('name', ROWS.map(([name]) => name)).where({ active: true }).select('id', 'name');
  const ids = new Map(products.map((product) => [product.name, product.id]));
  if (products.length !== ROWS.length || ids.size !== ROWS.length) {
    console.log(`${LOG} not exactly one active row for each product, nothing written`);
    return;
  }
  const after = await knex('service_product_usage').insert(ROWS.map(([name, per1000, primary, notes]) => ({
    service_type: SERVICE_TYPE, product_id: ids.get(name), usage_amount: null, usage_unit: 'fl_oz', usage_per_1000sf: per1000, is_primary: primary, notes,
  }))).returning('*');
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: 'migration:20261226090000:usage', resource_type: 'service_product_usage', resource_id: String(after[0].id),
    metadata: { service_type: SERVICE_TYPE, before: [], after }, critical: true, trx: knex,
  });
};

// Documented no-op: see the header.
exports.down = async function down() {};
