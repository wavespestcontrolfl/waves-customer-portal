/**
 * Owner 2026-12-22: a fungal palm quote that picked Propizol is costed as Propizol, from its own list, never as PHOSPHO-jet.
 * The dose is for ONE palm with a 10-inch trunk, the midpoint of 6-10 mL per inch in Arborjet's 2(ee) recommendation (EPA
 * 74578-8, 2019-01-18), whose only palm use is Fusarium wilt of Canary Island date palms. In fl oz: an injection is never
 * measured in mL here (owner 2026-09-29).
 *
 * Cost list only: no customer price reads this table. An existing list, or a product without a single active row, is left as
 * it is and logged. down() removes the list only while it is still exactly the row written here.
 */
const TAG = 'migration:20261222200000';
const PRODUCT = 'Arborjet Propizol Injectable Fungicide';
const ROW = {
  service_type: 'Palm Fusarium Wilt Injection', usage_amount: 2.7, usage_unit: 'fl_oz', usage_per_1000sf: null,
  notes: 'One Canary Island date palm with a 10-inch trunk, mixed in water. Label range 2 to 3.4 fl oz. Fusarium wilt only',
};

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('service_product_usage'))) return;
  await knex.raw('LOCK TABLE service_product_usage IN SHARE ROW EXCLUSIVE MODE');
  const existing = await knex('service_product_usage').where({ service_type: ROW.service_type }).first('id');
  const products = await knex('products_catalog').where({ name: PRODUCT, active: true }).select('id');
  if (existing || products.length !== 1) {
    console.log(`[20261222200000] no list added: ${existing ? 'one already exists' : `${products.length} active rows for ${PRODUCT}`}`);
    return;
  }
  const [row] = await knex('service_product_usage').insert({ ...ROW, product_id: products[0].id, is_primary: true }).returning('*');
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `${TAG}:usage`, resource_type: 'service_product_usage', resource_id: String(row.id),
    metadata: { service_type: ROW.service_type, before: [], after: [{ ...row, name: PRODUCT }] }, critical: true, trx: knex,
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('service_product_usage'))) return;
  await knex('service_product_usage').where(ROW)
    .whereIn('product_id', knex('products_catalog').where({ name: PRODUCT }).select('id')).del();
};
