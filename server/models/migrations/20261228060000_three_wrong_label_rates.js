/**
 * Three catalog rates that did not match their labels (owner 2026-12-28, "fix the wrong rates"), per 1,000 sq ft:
 *   - Primo Maxx (EPA 100-937): 0.35 fl oz became the label's St. Augustine rate, 0.10 (to 0.15). The high end of the range on file
 *     stays: it is one column for every grass, and common bermuda's label rate is 0.75.
 *   - Chelated Iron Plus 12-0-0 (LESCO label 510979): 3 fl oz became the lawn rate, 6 to 9.
 *   - Dimension 0.21% 18-0-10 (EPA 10404-87): 2.78 lb became the Florida rate, 4.04 to 5.46.
 *
 * No program row changes: round 2 of the 9-visit lawn plan is sized from its own 0.5 lb N, not from this rate.
 *
 * A name the catalog does not have is skipped (each product has two names across environments). What each row held is logged. A second
 * run writes nothing. down() is a documented no-op: it would put the wrong rates back.
 */
const LOG = '[three-wrong-label-rates]';
const DIMENSION = 'LESCO Dimension 0.21% 18-0-10 50% PolyPlus OPTI45 MOP Pre-Emergent Plus Fertilizer';
const RATES = Object.freeze([
  { names: ['Primo Maxx', 'Primo Maxx Plant Growth Regulator for Turf'], unit: 'floz', rates: { default_rate_per_1000: 0.1, min_label_rate_per_1000: 0.1 } },
  { names: ['LESCO Chelated Iron Plus', 'LESCO 12-0-0 Chelated Iron Plus'], unit: 'floz', rates: { default_rate_per_1000: 6, min_label_rate_per_1000: 6, max_label_rate_per_1000: 9 } },
  { names: [DIMENSION], unit: 'lb', rates: { default_rate_per_1000: 4.04, min_label_rate_per_1000: 4.04, max_label_rate_per_1000: 5.46 } },
]);

const unitOf = (raw) => String(raw || '').toLowerCase().replace(/[^a-z]/g, '').replace(/^lbs$/, 'lb');

async function correct(knex, { unit, rates }, row) {
  const held = Object.fromEntries(Object.keys(rates).map((column) => [column, row[column]]));
  if (unitOf(row.rate_unit) !== unit) return console.log(`${LOG} ${row.name}: rate is in ${row.rate_unit}, kept ${JSON.stringify(held)}`);
  const wrong = Object.keys(rates).some((column) => Number(row[column]) !== rates[column]);
  if (!wrong && row.label_verified_at) return undefined;
  await knex('products_catalog').where({ id: row.id }).update({ ...rates, label_verified_at: row.label_verified_at || knex.fn.now(), updated_at: knex.fn.now() });
  return console.log(`${LOG} ${row.name}: ${JSON.stringify(held)} became ${JSON.stringify(rates)}`);
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('products_catalog'))) return;
  for (const product of RATES) {
    const rows = await knex('products_catalog').whereIn('name', product.names).orderBy('name').forUpdate();
    for (const row of rows) await correct(knex, product, row);
  }
};

exports.down = async function down() {};

exports.RATES = RATES;
