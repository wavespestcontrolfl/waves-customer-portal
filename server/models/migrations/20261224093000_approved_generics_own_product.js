/**
 * approved_product_generics.generic_product_id: the generic's own catalog product, when it has one under a longer name.
 * A product with exactly the generic's name needs no link. Linked by hand here and never by a name that only begins the
 * same: "X Plus" is another formulation.
 */
const TABLE = 'approved_product_generics';
const LINKS = [['Surf-AC 910', 'Surf-AC 910 Nonionic Surfactant'], ['SuffOil-X', 'SuffOil-X Spray Oil Emulsion']];

exports.up = async function up(knex) {
  if (await knex.schema.hasColumn(TABLE, 'generic_product_id')) return;
  await knex.schema.alterTable(TABLE, (t) => {
    t.uuid('generic_product_id').nullable().references('id').inTable('products_catalog').onDelete('SET NULL');
  });
  for (const [generic, product] of LINKS) {
    const hits = await knex('products_catalog').where({ name: product, active: true }).pluck('id');
    if (hits.length === 1) await knex(TABLE).where({ generic_name: generic }).update({ generic_product_id: hits[0] });
  }
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn(TABLE, 'generic_product_id'))) return;
  await knex.schema.alterTable(TABLE, (t) => { t.dropColumn('generic_product_id'); });
};
