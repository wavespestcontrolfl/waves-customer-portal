/**
 * 20261226090000 gave both mosquito plans one list, the average visit of a 12-visit year. A 9-visit year averages differently, so
 * that list becomes the monthly plan's and the seasonal plan gets its own: per 1,000 sq ft of LOT with 20% of it sprayed, one
 * PolyZone + Tekko Pro visit, then four each of Crosscheck Plus and PolyZone (amounts per gallon in 20261226090000).
 *
 * Cost list only: no customer price reads this table. Nothing is written when either plan already has its list, or the shared list
 * is not there with one active row for each product (logged). down() is a documented no-op: the rows are office-editable.
 */
const LOG = '[20261226110000]';
const SHARED = 'Mosquito Treatment - Monthly & Seasonal Plans';
const MONTHLY = 'Mosquito Treatment - Monthly Plan';
const SEASONAL = 'Mosquito Treatment - Seasonal Plan';
const SEASONAL_ROWS = [
  ['Suspend Polyzone', 0.083, true, 'Average plan visit: 5 of 9 visits'],
  ['LESCO Crosscheck Plus', 0.0889, false, 'Average plan visit: 4 of 9 visits'],
  ['Tekko Pro IGR', 0.0148, false, 'Average plan visit: the first visit only'],
];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('service_product_usage'))) return;
  await knex.raw('LOCK TABLE service_product_usage IN SHARE ROW EXCLUSIVE MODE');
  if (await knex('service_product_usage').whereIn('service_type', [MONTHLY, SEASONAL]).first('id')) return;
  const before = await knex('service_product_usage').where({ service_type: SHARED });
  const products = await knex('products_catalog').whereIn('id', before.map((row) => row.product_id)).where({ active: true }).select('id', 'name');
  const ids = new Map(products.map((product) => [product.name, product.id]));
  if (before.length !== SEASONAL_ROWS.length || !SEASONAL_ROWS.every(([name]) => ids.has(name))) {
    console.log(`${LOG} the shared plan list does not hold the three products, nothing written`);
    return;
  }
  const monthly = await knex('service_product_usage').where({ service_type: SHARED }).update({ service_type: MONTHLY }).returning('*');
  const seasonal = await knex('service_product_usage').insert(SEASONAL_ROWS.map(([name, per1000, primary, notes]) => ({
    service_type: SEASONAL, product_id: ids.get(name), usage_amount: null, usage_unit: 'fl_oz', usage_per_1000sf: per1000, is_primary: primary, notes,
  }))).returning('*');
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: 'migration:20261226110000:usage', resource_type: 'service_product_usage', resource_id: String(monthly[0].id),
    metadata: { service_types: [MONTHLY, SEASONAL], before, after: [...monthly, ...seasonal] }, critical: true, trx: knex,
  });
};

// Documented no-op: see the header.
exports.down = async function down() {};
