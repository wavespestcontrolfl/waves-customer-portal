/**
 * price_match_list: one row per SiteOne listing, no longer one per product. A decision about the quart must not replace
 * the one about the pint, which has the same catalog product. `size` is the size of the listing as our invoices tell it
 * apart, for items whose SiteOne number is not known.
 */
const TABLE = 'price_match_list';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn(TABLE, 'size'))) await knex.schema.alterTable(TABLE, (t) => { t.string('size', 300).nullable(); });
  await knex.raw('DROP INDEX IF EXISTS price_match_list_item_uq');
  await knex.raw(`CREATE UNIQUE INDEX IF NOT EXISTS price_match_list_listing_uq ON ${TABLE} (item_key, COALESCE(item_number, ''), COALESCE(size, ''))`);
};

// Stops, and drops nothing, when two sizes of one product have a decision each: the old index allows one.
exports.down = async function down(knex) {
  await knex.raw(`CREATE UNIQUE INDEX IF NOT EXISTS price_match_list_item_uq ON ${TABLE} (item_key)`);
  await knex.raw('DROP INDEX IF EXISTS price_match_list_listing_uq');
  if (await knex.schema.hasColumn(TABLE, 'size')) await knex.schema.alterTable(TABLE, (t) => { t.dropColumn('size'); });
};
