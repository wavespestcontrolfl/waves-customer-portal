/**
 * The low mark the office typed for one product on one technician's truck (owner 2026-12-30). No row: the mark is worked out
 * from that technician's booked visits (truck-limits.js). The company's own mark stays on products_catalog.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('truck_stock_limits')) return;
  await knex.schema.createTable('truck_stock_limits', (t) => {
    t.uuid('technician_id').notNullable().references('id').inTable('technicians').onDelete('CASCADE');
    t.uuid('product_id').notNullable().references('id').inTable('products_catalog').onDelete('CASCADE');
    t.decimal('low_at', 12, 4).notNullable();
    t.string('unit', 20).notNullable(); // the product's stock unit when it was typed
    t.uuid('set_by').references('id').inTable('technicians').onDelete('SET NULL');
    t.timestamps(true, true);
    t.primary(['technician_id', 'product_id']);
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('truck_stock_limits');
};
