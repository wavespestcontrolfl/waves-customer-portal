/**
 * Hexygon IQ gets the one-a-year limit its generic Hexamite got in 20261230180000. Label (EPA 10163-365): "Do not make more than one
 * application of Hexygon EW or any other Hexythiazox product to the same crop per year." application-limits counts the two together.
 * It tells the office and never stops a completion. A limit the office already set is left alone. down() is a no-op, as there.
 */
const TAG = 'migration:20261230190000';

exports.up = async function up(knex) {
  const product = await knex('products_catalog').where({ epa_reg_number: '10163-365' }).first('id', 'name');
  if (!product) { console.warn(`[${TAG}] Hexygon IQ is not in the catalog, no limit added`); return; }
  const key = { product_id: product.id, match_type: 'product', limit_type: 'annual_max_apps' };
  if (await knex('product_limits').where(key).first('id')) return;
  await knex('product_limits').insert({
    ...key, limit_value: 1, limit_unit: 'applications', severity: 'hard_block', description: 'Hexygon IQ: at most 1 application a calendar year, of any hexythiazox product (EPA 10163-365 label).',
  });
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `${TAG}:limit_added`, resource_type: 'products_catalog', resource_id: String(product.id),
    metadata: { product: product.name, limit: 'annual_max_apps', value: 1 }, critical: true, trx: knex,
  });
};

exports.down = async function down() {};
