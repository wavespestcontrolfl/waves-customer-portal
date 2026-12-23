/**
 * Owner 2026-12-22: one product list per palm injection treatment, each holding the dose for ONE average palm (medium canopy,
 * 10-inch trunk). estimate-pricing-audit.js multiplies a list by the palms on the quote. Products are the ones on the Palm
 * Injection Application card (server/config/protocols.json); doses are from Arborjet's labels, in fl oz because an injection is
 * never measured in mL here (owner 2026-09-29).
 *   PALM-jet Mg: 10-20 mL for a medium palm. IMA-jet 10: 1-2 mL per inch of trunk, light infestation, under 12 inches.
 *   PHOSPHO-jet: 40 mL for a 13-24 ft canopy. Arbor-OTC: 2.8 g mixed for a palm with 6-15 ft of clear trunk.
 *   TREE-age G4: the LOW column, 25-35 mL for a 10-12 inch trunk.
 *
 * Cost list only: no customer price reads this table. A type that already has a row, or whose product has no single active row,
 * is left as it is and logged. down() removes a list only while it is still exactly the row written here.
 */
const TAG = 'migration:20261222190000';
const LOG = '[20261222190000]';

const LISTS = [
  ['Palm Nutrition Injection', 'Arborjet Palm-Jet Palm Nutrition', 0.5, 'fl_oz',
    'One medium palm. Small 1 to 2 tsp, large 0.7 to 1 fl oz. Lowest dose in summer, at most 3 a year'],
  ['Palm Insecticide Injection', 'Arborjet Ima-Jet 10', 0.5, 'fl_oz',
    'One palm with a 10-inch trunk, light whitefly, scale or mealybug. Royal palm bug takes 0.7 to 1.35 fl oz. Once a year'],
  ['Palm Fungal Injection', 'Arborjet PHOSPHO-Jet Systemic Fungicide', 1.35, 'fl_oz',
    'One palm with a 13 to 24 ft canopy. 4 tsp for a smaller canopy, 2 fl oz for a wider one'],
  ['Palm Lethal Bronzing Injection', 'Arborjet Arbor OTC Fungicide 5 oz', 2.8, 'g',
    'One palm with 6 to 15 ft of clear trunk, mixed in 5 tsp of water. Every 3 months'],
  ['Palm Tree-Age Injection', 'Arborjet Tree-Age G-4 Injectable Insecticide', 1, 'fl_oz',
    'One palm with a 10 to 12 inch trunk: the low rate, as the label requires for palms'],
];

async function addList(knex, [serviceType, productName, amount, unit, notes]) {
  if (await knex('service_product_usage').where({ service_type: serviceType }).first('id')) {
    console.log(`${LOG} ${serviceType}: already has a list, kept`);
    return;
  }
  const products = await knex('products_catalog').where({ name: productName, active: true }).select('id');
  if (products.length !== 1) {
    console.log(`${LOG} ${serviceType}: ${products.length} active rows for ${productName}, no list added`);
    return;
  }
  const [row] = await knex('service_product_usage').insert({
    service_type: serviceType, product_id: products[0].id, usage_amount: amount, usage_unit: unit, usage_per_1000sf: null, is_primary: true, notes,
  }).returning('*');
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `${TAG}:usage`, resource_type: 'service_product_usage', resource_id: String(row.id),
    metadata: { service_type: serviceType, before: [], after: [{ ...row, name: productName }] }, critical: true, trx: knex,
  });
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('service_product_usage'))) return;
  await knex.raw('LOCK TABLE service_product_usage IN SHARE ROW EXCLUSIVE MODE');
  for (const list of LISTS) await addList(knex, list);
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('service_product_usage'))) return;
  for (const [serviceType, productName, amount, unit, notes] of LISTS) {
    await knex('service_product_usage')
      .where({ service_type: serviceType, usage_amount: amount, usage_unit: unit, notes }).whereNull('usage_per_1000sf')
      .whereIn('product_id', knex('products_catalog').where({ name: productName }).select('id')).del();
  }
};
