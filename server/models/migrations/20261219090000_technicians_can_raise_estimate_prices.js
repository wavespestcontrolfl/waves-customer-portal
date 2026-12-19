'use strict';

/**
 * technicians.can_raise_estimate_prices — may this technician enter upward-only
 * estimate price raises from the field tool (owner 2026-12-19: no office approval,
 * no dollar cap, upward-only, estimates only, counted toward production/commission).
 *
 * Read only behind BOTH GATE_TECH_ESTIMATES and GATE_ESTIMATE_PRICE_RAISE
 * (routes/tech-estimates.js + services/tech-estimate-price-raises.js).
 * Every existing row starts false (the column default); the owner flips a
 * technician on in the Team tab (PUT /admin/timetracking/technicians/:id,
 * `canRaiseEstimatePrices`). Additive and idempotent (hasColumn guards).
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('technicians', 'can_raise_estimate_prices')) return;
  await knex.schema.alterTable('technicians', (t) => {
    t.boolean('can_raise_estimate_prices').notNullable().defaultTo(false);
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn('technicians', 'can_raise_estimate_prices'))) return;
  await knex.schema.alterTable('technicians', (t) => {
    t.dropColumn('can_raise_estimate_prices');
  });
};
