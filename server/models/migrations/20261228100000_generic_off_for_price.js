/**
 * approved_product_generics.off_for_price: this pair is switched off only because the generic does not cost less than its brand
 * (owner 2026-12-28: "genrics should only be used or inventoried if they are cheaper than its counterpart"). The weekly price
 * check keeps pricing such a pair, so the day it is cheaper the owner hears of it. A pair switched off for its label is not marked.
 * Additive; down drops the column.
 */
const TABLE = 'approved_product_generics';

exports.up = async function up(knex) {
  if (await knex.schema.hasColumn(TABLE, 'off_for_price')) return;
  await knex.schema.alterTable(TABLE, (t) => { t.boolean('off_for_price').notNullable().defaultTo(false); });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn(TABLE, 'off_for_price'))) return;
  await knex.schema.alterTable(TABLE, (t) => { t.dropColumn('off_for_price'); });
};
