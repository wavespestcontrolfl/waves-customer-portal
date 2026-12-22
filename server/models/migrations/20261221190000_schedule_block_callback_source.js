'use strict';

/**
 * Add nullable source/source_id columns and a partial unique index to
 * `tech_schedule_blocks` so automated lead callback reminders can upsert and
 * clean up idempotently under Block Time (`source = 'lead_callback'`,
 * `block_type = 'reminder'`) without blocking field-visit capacity.
 *
 * Metadata-only ADD COLUMN + small partial index under lock_timeout = '5s';
 * fully reversible on rollback.
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('tech_schedule_blocks'))) return;
  await knex.raw("SET LOCAL lock_timeout = '5s'");

  await knex.raw('ALTER TABLE tech_schedule_blocks ADD COLUMN IF NOT EXISTS source text');
  await knex.raw('ALTER TABLE tech_schedule_blocks ADD COLUMN IF NOT EXISTS source_id uuid');
  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS tech_schedule_blocks_source_uniq
    ON tech_schedule_blocks (source, source_id)
    WHERE source IS NOT NULL AND source_id IS NOT NULL
  `);
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('tech_schedule_blocks'))) return;
  await knex.raw("SET LOCAL lock_timeout = '5s'");

  await knex.raw('DROP INDEX IF EXISTS tech_schedule_blocks_source_uniq');
  await knex.raw('ALTER TABLE tech_schedule_blocks DROP COLUMN IF EXISTS source_id');
  await knex.raw('ALTER TABLE tech_schedule_blocks DROP COLUMN IF EXISTS source');
};
