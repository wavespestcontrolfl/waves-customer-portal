/**
 * Migration — SiteOne orders someone said they picked up (owner 2026-12-30, Picked up on the Truck tab).
 *
 * The orders themselves are read from SiteOne's own emails each time (services/procurement/siteone-ready.js). One row per
 * order number, with its newest tap: the rest of an order can be ready, and picked up, on another day.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('siteone_pickups')) return;
  await knex.schema.createTable('siteone_pickups', (t) => {
    t.string('order_number', 20).primary(); // as the email names it, M174000000
    t.timestamp('picked_up_at', { useTz: true }).notNullable();
    t.uuid('picked_up_by').references('id').inTable('technicians').onDelete('SET NULL');
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('siteone_pickups');
};
