'use strict';

/**
 * Non-blocking Calendar Reminders & Drive-Bys (V1, owner 2026-12-02 "ok do yourn picks").
 *
 * Separate from `scheduled_services` so reminders never consume truck time or
 * block online booking slots, and never trigger customer texts or emails.
 * Tech self-reminders start `active`; tech-to-teammate requests start
 * `pending_approval` and ring the admin bell until reviewed.
 *
 * down() refuses when any reminder row exists so rollback cannot silently drop
 * recorded team reminders or pending approvals.
 */

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('calendar_reminders')) return;

  await knex.schema.createTable('calendar_reminders', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    table.text('kind').notNullable();
    table.text('title').notNullable();
    table.text('notes');
    table.date('reminder_date').notNullable();
    table.text('reminder_time');
    table.text('address');
    table.uuid('assigned_to_id').notNullable().references('id').inTable('technicians').onDelete('CASCADE');
    table.uuid('created_by_id').notNullable().references('id').inTable('technicians').onDelete('CASCADE');
    table.text('status').notNullable().defaultTo('active');
    table.uuid('approved_by_id').references('id').inTable('technicians').onDelete('SET NULL');
    table.timestamp('approved_at', { useTz: true });
    table.timestamp('completed_at', { useTz: true });
    table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });

  await knex.raw(`
    ALTER TABLE calendar_reminders
      ADD CONSTRAINT calendar_reminders_kind_check CHECK (kind IN ('reminder', 'drive_by')),
      ADD CONSTRAINT calendar_reminders_status_check CHECK (status IN ('pending_approval', 'active', 'completed', 'dismissed')),
      ADD CONSTRAINT calendar_reminders_time_check CHECK (reminder_time IS NULL OR reminder_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$')
  `);

  await knex.raw(`
    CREATE INDEX idx_calendar_reminders_date_assigned
      ON calendar_reminders (reminder_date, assigned_to_id);
    CREATE INDEX idx_calendar_reminders_pending
      ON calendar_reminders (status, reminder_date)
      WHERE status = 'pending_approval';
    CREATE INDEX idx_calendar_reminders_created_by
      ON calendar_reminders (created_by_id, reminder_date);
  `);
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('calendar_reminders'))) return;
  const [{ count }] = await knex('calendar_reminders').count('id as count');
  if (Number(count) > 0) {
    throw new Error('Refusing to drop calendar_reminders while reminder rows exist');
  }
  await knex.schema.dropTable('calendar_reminders');
};
