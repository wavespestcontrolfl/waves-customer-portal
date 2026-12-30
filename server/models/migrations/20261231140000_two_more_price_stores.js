/**
 * Two more stores for the daily price check (owner 2026-12-30: "if not add more vendors"). Both are Shopify stores our reader
 * opens; codes are in .claude/vendor-codes.md. A row already there keeps every value it has.
 * down() is a no-op: kept prices can point at the rows by then.
 */
const STORES = [
  { name: 'A to Z Lawn Supply', code: 31, website: 'https://www.atozlawnsupply.com', notes: 'Free standard shipping to the 48 states.' },
  { name: 'Pest Control Superstore', code: 32, website: 'https://pestcontrolsuperstore.com', notes: 'Free shipping over $500.' },
];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('vendors'))) return;
  await knex('vendors')
    .insert(STORES.map((store) => ({ ...store, type: 'online', price_scraping_enabled: true, active: true })))
    .onConflict('name').ignore();
};

exports.down = async function down() {};
