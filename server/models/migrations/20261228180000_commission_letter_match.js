'use strict';

/**
 * Commission pay as the offer letter words it (owner 2026-12-28).
 *
 *   commission_entries.job_done_on      The day a one-time job was finished, fixed when a payment for it is first
 *                                       counted. payment_on is then the later of the two days, the day it was earned.
 *   commission_plan_events.flat_value_cents
 *                                       The part of first_year_value_cents that is lawn or tree & shrub inside a quote
 *                                       that also holds a ladder service. That part pays 5%, the rest locked_rate_bps.
 *   commission_plan_events.day_180_on   Now counts from visit 1, not acceptance. Rows with no visit 1 have none yet. A
 *                                       row already confirmed for day 180 keeps its date.
 *
 * Additive only; pushed migrations are frozen.
 */
exports.up = async function up(knex) {
  await knex.raw('ALTER TABLE commission_entries ADD COLUMN IF NOT EXISTS job_done_on date');
  await knex.raw('ALTER TABLE commission_plan_events ADD COLUMN IF NOT EXISTS flat_value_cents bigint NOT NULL DEFAULT 0');
  await knex.raw(`ALTER TABLE commission_plan_events
    ADD CONSTRAINT commission_plan_events_flat_value_check
      CHECK (flat_value_cents = 0 OR (flat_value_cents > 0 AND flat_value_cents < first_year_value_cents))`);
  await knex.raw(`UPDATE commission_plan_events SET day_180_on = visit_1_completed_on + 180, updated_at = now()
    WHERE first_year_value_cents > 0 AND day_180_active_verified_on IS NULL
      AND day_180_on IS DISTINCT FROM visit_1_completed_on + 180`);
};

exports.down = async function down(knex) {
  if (await knex('commission_entries').whereNotNull('job_done_on').first('id')
    || await knex('commission_plan_events').where('flat_value_cents', '>', 0).first('id')) {
    throw new Error('Commission records use the letter terms. Preserve the schema and roll forward.');
  }
  await knex.raw('ALTER TABLE commission_plan_events DROP CONSTRAINT IF EXISTS commission_plan_events_flat_value_check');
  await knex.raw('ALTER TABLE commission_plan_events DROP COLUMN IF EXISTS flat_value_cents');
  await knex.raw('ALTER TABLE commission_entries DROP COLUMN IF EXISTS job_done_on');
};
