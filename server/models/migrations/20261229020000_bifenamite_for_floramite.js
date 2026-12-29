/**
 * Bifenamite 2SC is an approved generic for Floramite (owner 2026-12-28: "if its cheaper and as effective than yes").
 * Cheaper: $249.35 a quart at DoMyOwn, Floramite $399.81 there and $336.35 at SiteOne. As effective, by the EPA labels
 * (42750-320 of 2019-11-29, 70506-537 of 2024-09-11): bifenazate 22.6%, 2 lb a gallon, the same ten mites, 4 to 8 fl oz per 100
 * gallons, two sprays and 32 fl oz an acre a year. Active in Florida. Both products are in the catalog already; nothing is bought.
 * down() is a no-op: pairs are admin-editable.
 */
const [BRAND, GENERIC] = ['Floramite Miticide 1 qt', 'Bifenamite 2SC'];

exports.up = async function up(knex) {
  const idOf = async (name) => (await knex('products_catalog').where({ name, active: true }).first('id'))?.id;
  await knex('approved_product_generics')
    .insert({ product_name: BRAND, product_id: await idOf(BRAND), generic_name: GENERIC, generic_product_id: await idOf(GENERIC), approved_on: '2026-12-28' })
    .onConflict(knex.raw('(LOWER(product_name), LOWER(generic_name))')).ignore();
};

exports.down = async function down() {};
