'use strict';

/**
 * Allow agreed unpaid time off (`kind = 'unpaid'`) in payroll_time_off so an
 * owner can record unpaid leave that lowers a W-2 technician's 40-hour minimum
 * paid week (owner ruling 2026-11-23 *a*) without drawing down their PTO bank
 * or paying wages.
 *
 * payroll_time_off_illness_check (`illness = false OR kind = 'pto'`) already
 * refuses illness=true on 'unpaid' rows and is left unchanged.
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('payroll_time_off'))) return;
  await knex.raw(`ALTER TABLE payroll_time_off
    DROP CONSTRAINT IF EXISTS payroll_time_off_kind_check,
    ADD CONSTRAINT payroll_time_off_kind_check CHECK (kind IN ('pto', 'holiday', 'unpaid'))`);
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('payroll_time_off'))) return;
  await knex.raw('LOCK TABLE payroll_time_off IN ACCESS EXCLUSIVE MODE');
  if (await knex('payroll_time_off').where({ kind: 'unpaid' }).first('id')) {
    throw new Error('payroll_time_off holds unpaid time-off entries. Preserve the schema and roll forward; do not drop them.');
  }
  await knex.raw(`ALTER TABLE payroll_time_off
    DROP CONSTRAINT IF EXISTS payroll_time_off_kind_check,
    ADD CONSTRAINT payroll_time_off_kind_check CHECK (kind IN ('pto', 'holiday'))`);
};
