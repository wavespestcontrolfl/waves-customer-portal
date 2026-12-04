/**
 * Add schedule-block reminder fields to tech_schedule_blocks so admins can
 * block mid-day windows (respected by auto-dispatch, day-replan, and booking)
 * and trigger a native phone push + portal bell before the block starts.
 */
exports.up = async function up(knex) {
  await knex.raw("SET LOCAL lock_timeout = '5s'");

  await knex.schema.alterTable('tech_schedule_blocks', (t) => {
    t.text('title');
    t.integer('reminder_minutes_before');
    t.timestamp('reminder_at', { useTz: true });
    t.timestamp('reminder_sent_at', { useTz: true });
  });

  await knex.raw(`
    ALTER TABLE tech_schedule_blocks
    ADD CONSTRAINT tech_schedule_blocks_reminder_minutes_check
    CHECK (reminder_minutes_before IS NULL OR (reminder_minutes_before >= 0 AND reminder_minutes_before <= 1440))
  `);

  await knex.raw(`
    CREATE INDEX tech_schedule_blocks_reminder_due_idx
    ON tech_schedule_blocks (reminder_at)
    WHERE reminder_at IS NOT NULL AND reminder_sent_at IS NULL
  `);
};

exports.down = async function down(knex) {
  await knex.raw("SET LOCAL lock_timeout = '5s'");
  await knex.raw('DROP INDEX IF EXISTS tech_schedule_blocks_reminder_due_idx');
  await knex.raw('ALTER TABLE tech_schedule_blocks DROP CONSTRAINT IF EXISTS tech_schedule_blocks_reminder_minutes_check');
  await knex.schema.alterTable('tech_schedule_blocks', (t) => {
    t.dropColumn('reminder_sent_at');
    t.dropColumn('reminder_at');
    t.dropColumn('reminder_minutes_before');
    t.dropColumn('title');
  });
};
