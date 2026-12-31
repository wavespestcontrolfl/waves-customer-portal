'use strict';

/**
 * technicians.can_buy_supplies_at — since when this technician's Order in the cart buys without an office tap, inside the
 * spending limits (owner 2026-12-26: "give matt full autorization to prucahse"). Empty = off, as every row starts; only the
 * owner login turns it on, in the Team tab (PUT /admin/timetracking/technicians/:id, `canBuySupplies`). Turned off and on
 * again it is another time, so an order from before is not bought (services/procurement/tech-auto-buy.js).
 *
 * can_buy_supplies_by — who turned it on, copied onto every approval it gives. Without it the setting counts as off.
 * Additive and idempotent.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('technicians', 'can_buy_supplies_at')) return;
  await knex.schema.alterTable('technicians', (t) => {
    t.timestamp('can_buy_supplies_at', { useTz: true }).nullable();
    t.uuid('can_buy_supplies_by').nullable().references('id').inTable('technicians').onDelete('SET NULL');
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn('technicians', 'can_buy_supplies_at'))) return;
  await knex.schema.alterTable('technicians', (t) => {
    t.dropColumn('can_buy_supplies_by');
    t.dropColumn('can_buy_supplies_at');
  });
};
