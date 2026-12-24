/**
 * What SiteOne charges us, item by item, over time (owner 2026-12-23: "check sitone orders for prices that have gone up,
 * based on why we wwere intially paying").
 *   source 'account': our signed-in price on siteone.com, read weekly.
 *   source 'quote':   a line of a price bid from the SiteOne rep, good until expires_on.
 * Readings only: nothing here is a catalog price, a cost or a customer price.
 */
const TABLE = 'siteone_price_readings';

exports.up = async function up(knex) {
  if (await knex.schema.hasTable(TABLE)) return;
  await knex.schema.createTable(TABLE, (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.string('source', 10).notNullable();
    t.string('item_number', 60).notNullable();
    t.string('title', 300).nullable();
    t.decimal('price', 12, 3).nullable();
    t.string('uom', 10).nullable(); // as an invoice prints it: EA, BG, CS, PK, BX
    t.string('status', 20).notNullable(); // priced | by_request | not_sold | no_price
    t.date('read_on').notNullable();
    t.string('quote_number', 20).nullable();
    t.integer('line_no').nullable();
    t.date('expires_on').nullable();
    t.text('note').nullable();
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });
  await knex.raw(`CREATE UNIQUE INDEX siteone_price_readings_once_uq ON ${TABLE}
    (source, item_number, read_on, COALESCE(quote_number, ''), COALESCE(line_no, 0))`);
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE);
};
