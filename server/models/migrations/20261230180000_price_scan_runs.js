/**
 * What each price check run got from each store (owner 2026-12-30: after each run, show the stores checked and why one gave
 * nothing). One row a run: the server's 6 AM check, and the office Mac's check of stores that refuse the server.
 * It also switches on the daily check of MyPestWarehouse, a store that was saved but never read. down() leaves that switch alone.
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('price_scan_runs'))) {
    await knex.schema.createTable('price_scan_runs', (t) => {
      t.bigIncrements('id').primary();
      t.string('source', 20).notNullable(); // 'server' or 'mac'
      t.timestamp('ran_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.jsonb('stores').notNullable(); // { "<store>": { verified: n, skipped: { "<reason>": n } } }
      t.index('ran_at');
    });
  }
  if (await knex.schema.hasColumn('vendors', 'price_scraping_enabled')) {
    await knex('vendors').where({ website: 'https://mypestwarehouse.com' }).update({ price_scraping_enabled: true });
  }
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('price_scan_runs');
};
