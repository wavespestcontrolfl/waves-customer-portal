'use strict';

/**
 * technicians.ramp_extra_minutes — Month-1 new-technician per-stop extra
 * minutes buffer (0–60, default 0). Edited in Team tab (POST/PUT
 * /admin/timetracking/technicians `rampExtraMinutes`) and read consistently
 * across find-time, slot-reservation / occupancy, arrival-route, and
 * auto-dispatch route-model so slow onboarding techs hold realistic route
 * capacity without slowing down existing techs (0 = byte-identical).
 *
 * CHECK: integer 0..60. Additive and idempotent (hasColumn guard).
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('technicians', 'ramp_extra_minutes')) return;
  await knex.raw('ALTER TABLE technicians ADD COLUMN ramp_extra_minutes integer NOT NULL DEFAULT 0');
  await knex.raw(`
    ALTER TABLE technicians
    ADD CONSTRAINT technicians_ramp_extra_minutes_check
    CHECK (ramp_extra_minutes >= 0 AND ramp_extra_minutes <= 60)
  `);
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn('technicians', 'ramp_extra_minutes'))) return;
  await knex.raw('ALTER TABLE technicians DROP CONSTRAINT IF EXISTS technicians_ramp_extra_minutes_check');
  await knex.raw('ALTER TABLE technicians DROP COLUMN ramp_extra_minutes');
};
