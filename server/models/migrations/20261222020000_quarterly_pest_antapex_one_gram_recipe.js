/**
 * Owner 2026-12-21: the Quarterly Pest Control cost recipe takes 1 g of Atticus Antapex WSG a visit, not 10 g. 10 g is a full
 * gallon of mix. The inside of an average home takes at most 30 seconds of B&G spray, and the rest of the mix goes to the next homes.
 *
 * Cost list only: no customer price reads this table. It runs only on the exact 2026-12-02 recipe (20261203054500), and down()
 * only on the exact recipe up() writes, so a recipe that staff changed is never touched.
 */
const SERVICE_TYPE = 'Quarterly Pest Control';
const ANTAPEX = 'Atticus Antapex WSG';
const recipe = (grams, source) => ({
  grams,
  note: `Regular quarterly pest COGS recipe (${source}): Taurus SC 1.6 fl oz (0.03% label rate per 4 gal) + Crosscheck 2.5 fl oz + Antapex ${grams} g + Surfactant 0.25 fl oz.`,
  // Every field the office can edit on a recipe row: product, amount, unit, amount per 1,000 sq ft, main product or not.
  rows: [
    [ANTAPEX, grams, 'g', null, true],
    ['LESCO 90/10 Nonionic Surfactant', 0.25, 'fl_oz', null, false],
    ['LESCO Crosscheck Plus', 2.5, 'fl_oz', null, true],
    ['Taurus SC', 1.6, 'fl_oz', null, true],
  ],
});
const TEN_GRAMS = recipe(10, '2026-12-02 audit');
const ONE_GRAM = recipe(1, 'owner 2026-12-21');

const num = (value) => (value == null ? null : Number(value));
const isRecipe = (rows, wanted) => rows.every((row) => row.notes === wanted.note)
  && JSON.stringify(rows.map((row) => [row.name, num(row.usage_amount), row.usage_unit, num(row.usage_per_1000sf), row.is_primary === true]).sort())
    === JSON.stringify(wanted.rows);

async function changeRecipe(knex, from, to, action) {
  if (!(await knex.schema.hasTable('service_product_usage'))) return;
  const read = () => knex('service_product_usage as spu')
    .join('products_catalog as pc', 'pc.id', 'spu.product_id')
    .where('spu.service_type', SERVICE_TYPE)
    .select('spu.id', 'spu.usage_amount', 'spu.usage_unit', 'spu.usage_per_1000sf', 'spu.is_primary', 'spu.notes', 'pc.name');
  const before = await read().forUpdate('spu');
  if (!isRecipe(before, from)) {
    console.log(`[quarterly-pest-antapex] recipe is not the ${from.grams} g one: nothing changed`);
    return;
  }
  const antapex = before.find((row) => row.name === ANTAPEX);
  await knex('service_product_usage').whereIn('id', before.map((row) => row.id)).update({ notes: to.note, updated_at: knex.fn.now() });
  await knex('service_product_usage').where({ id: antapex.id }).update({ usage_amount: to.grams });
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `migration:20261222020000:${action}`, resource_type: 'service_product_usage', resource_id: String(antapex.id),
    metadata: { service_type: SERVICE_TYPE, before, after: await read() }, critical: true, trx: knex,
  });
}

exports.up = (knex) => changeRecipe(knex, TEN_GRAMS, ONE_GRAM, 'antapex_one_gram');
exports.down = (knex) => changeRecipe(knex, ONE_GRAM, TEN_GRAMS, 'antapex_one_gram_rollback');
