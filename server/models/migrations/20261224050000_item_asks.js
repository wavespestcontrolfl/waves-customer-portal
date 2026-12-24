'use strict';

// "Not listed? Ask for it" (owner 2026-12-23): a technician asks for something that is not in Inventory or Equipment.
// Kept apart from product_restock_requests on purpose: every reader of that table (receipts, carts, automatic ordering,
// counts) needs a catalog product, and an ask has none.
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('item_asks')) return;
  await knex.schema.createTable('item_asks', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('technician_id').notNullable(); // who asked
    t.text('technician_name');
    t.uuid('client_id').notNullable().unique(); // one per ask, so a resend never writes it twice
    t.text('kind').notNullable(); // product | equipment
    t.text('name').notNullable();
    t.integer('quantity').notNullable();
    t.text('reason');
    t.jsonb('photos').notNullable().defaultTo(knex.raw("'[]'::jsonb")); // [{ key, mimeType }]
    t.text('status').notNullable().defaultTo('open'); // open | bought | declined
    // What the office added for it. Adding does not close the ask: the item still has to be bought.
    t.uuid('product_id').references('id').inTable('products_catalog').onDelete('SET NULL');
    t.uuid('equipment_id').references('id').inTable('equipment').onDelete('SET NULL');
    t.uuid('closed_by');
    t.timestamp('closed_at', { useTz: true });
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index(['technician_id', 'created_at']);
    t.index(['status', 'created_at']);
  });
  await knex.raw("ALTER TABLE item_asks ADD CONSTRAINT item_asks_kind_check CHECK (kind IN ('product', 'equipment'))");
  await knex.raw("ALTER TABLE item_asks ADD CONSTRAINT item_asks_status_check CHECK (status IN ('open', 'bought', 'declined'))");
  await knex.raw('ALTER TABLE item_asks ADD CONSTRAINT item_asks_quantity_check CHECK (quantity > 0)');
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('item_asks');
};
