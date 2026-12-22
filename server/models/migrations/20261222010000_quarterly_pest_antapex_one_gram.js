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
});
const TEN_GRAMS = recipe(10, '2026-12-02 audit');
const ONE_GRAM = recipe(1, 'owner 2026-12-21');

async function changeRecipe(knex, from, to) {
  const rows = await knex('service_product_usage as spu')
    .join('products_catalog as pc', 'pc.id', 'spu.product_id')
    .where('spu.service_type', SERVICE_TYPE)
    .select('spu.id', 'spu.usage_amount', 'spu.usage_unit', 'spu.notes', 'pc.name')
    .forUpdate('spu');
  const antapex = rows.find((row) => row.name === ANTAPEX);
  const exact = rows.length === 4 && rows.every((row) => row.notes === from.note)
    && Number(antapex?.usage_amount) === from.grams && antapex.usage_unit === 'g';
  if (!exact) {
    console.log(`[quarterly-pest-antapex] recipe is not the ${from.grams} g one: nothing changed`);
    return;
  }
  await knex('service_product_usage').whereIn('id', rows.map((row) => row.id)).update({ notes: to.note, updated_at: knex.fn.now() });
  await knex('service_product_usage').where({ id: antapex.id }).update({ usage_amount: to.grams });
}

exports.up = (knex) => changeRecipe(knex, TEN_GRAMS, ONE_GRAM);
exports.down = (knex) => changeRecipe(knex, ONE_GRAM, TEN_GRAMS);
