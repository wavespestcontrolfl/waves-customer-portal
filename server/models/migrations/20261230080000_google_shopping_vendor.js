/**
 * "Google Shopping" as a store, so the prices the daily check finds there can be kept (price-scan/shopping.js, owner 2026-12-30).
 * It has no website and is never scanned by the browser. A row already there keeps every value it has.
 * down() is a no-op: kept prices can point at the row by then.
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('vendors'))) return;
  const has = await knex('vendors').whereRaw("LOWER(name) = 'google shopping'").first('id');
  if (has) return;
  await knex('vendors').insert({
    name: 'Google Shopping', type: 'online', price_scraping_enabled: false, active: true,
    notes: 'Not a store. Prices the daily check finds on Google, each with its seller. Check the seller before buying.',
  });
};

exports.down = async function down() {};
