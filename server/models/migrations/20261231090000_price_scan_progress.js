/**
 * What today's price check has read so far, one row a product, so a run a release cut short carries on where it stopped
 * (owner 2026-12-30: every saved price, every day). Working rows only: each day's first run clears the earlier days.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('price_scan_progress')) return;
  await knex.schema.createTable('price_scan_progress', (t) => {
    t.date('day').notNullable();
    t.string('key', 64).notNullable(); // what was asked: the product, its size and the stores (progress.js)
    t.jsonb('scan').notNullable();
    t.primary(['day', 'key']);
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('price_scan_progress');
};
