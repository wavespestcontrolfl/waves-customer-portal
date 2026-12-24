/**
 * approved_product_generics.buy_ok: may a price finding say "buy the generic"? Off unless its jobs are recorded and
 * counted right: the generic is its own catalog product, and any yearly label limit counts it together with the brand.
 * Navigator SC is off: it has no product row, and the yearly Taurus count (taurus-yearly-count.js) sees only Taurus.
 * Off means the finding says "ask Mark to match".
 *
 * On today: Atticus Sertay (yearly-chemical-sum-warnings.js adds it to Certainty) and Surf-AC 910 (a surfactant, no
 * yearly limit). Both are catalog products.
 */
const TABLE = 'approved_product_generics';
const BUY_OK = ['Atticus Sertay', 'Surf-AC 910'];

exports.up = async function up(knex) {
  if (await knex.schema.hasColumn(TABLE, 'buy_ok')) return;
  await knex.schema.alterTable(TABLE, (t) => { t.boolean('buy_ok').notNullable().defaultTo(false); });
  await knex(TABLE).whereIn('generic_name', BUY_OK).update({ buy_ok: true });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn(TABLE, 'buy_ok'))) return;
  await knex.schema.alterTable(TABLE, (t) => { t.dropColumn('buy_ok'); });
};
