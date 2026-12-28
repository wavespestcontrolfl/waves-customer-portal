'use strict';

// The office's Buy list (owner 2026-12-28): what one costs, where to buy it, and `deciding` for what the owner has not said yes to.
// price_cents is for one. All three are the office's: server/services/item-asks.js never sends them to a technician.
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('item_asks')) || (await knex.schema.hasColumn('item_asks', 'deciding'))) return;
  await knex.schema.alterTable('item_asks', (t) => {
    t.integer('price_cents');
    t.text('store_url');
    t.boolean('deciding').notNullable().defaultTo(false);
  });
  await knex.raw('ALTER TABLE item_asks ADD CONSTRAINT item_asks_price_check CHECK (price_cents >= 0)');
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('item_asks')) || !(await knex.schema.hasColumn('item_asks', 'deciding'))) return;
  await knex.schema.alterTable('item_asks', (t) => {
    t.dropColumn('price_cents');
    t.dropColumn('store_url');
    t.dropColumn('deciding');
  });
};
