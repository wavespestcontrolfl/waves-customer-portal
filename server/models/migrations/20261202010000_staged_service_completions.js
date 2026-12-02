// Creates staged_service_completions for GATE_FAST_COMPLETE_UNDO_SEND:
// Holds fast-complete submissions server-side for 60s before committing
// reports, customer comms, invoices, and Stripe auto-charges so technicians
// can Undo / Edit or Flush ("Send now") without side effects escaping.

const TABLE = 'staged_service_completions';
const STATUS_CHK = 'staged_service_completions_status_chk';
const ACTIVE_UNIQ = 'staged_service_completions_active_uniq';
const DUE_IDX = 'staged_service_completions_due_idx';

exports.up = async (knex) => {
  if (!(await knex.schema.hasTable(TABLE))) {
    await knex.schema.createTable(TABLE, (t) => {
      t.uuid('id').primary().defaultTo(knex.fn.uuid());
      t.uuid('scheduled_service_id')
        .notNullable()
        .references('id')
        .inTable('scheduled_services')
        .onDelete('CASCADE');
      t.uuid('technician_id')
        .references('id')
        .inTable('technicians')
        .onDelete('SET NULL');
      t.uuid('created_by_technician_id')
        .references('id')
        .inTable('technicians')
        .onDelete('SET NULL');
      t.string('service_line', 32).notNullable();
      t.string('status', 24).notNullable().defaultTo('pending');
      t.string('idempotency_key', 160);
      t.jsonb('payload_json').notNullable();
      t.timestamp('captured_completed_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.timestamp('send_after', { useTz: true }).notNullable();
      t.timestamp('committing_started_at', { useTz: true });
      t.uuid('lease_token');
      t.timestamp('cancelled_at', { useTz: true });
      t.timestamp('committed_at', { useTz: true });
      t.timestamp('failed_at', { useTz: true });
      t.text('last_error');
      t.uuid('service_record_id');
      t.integer('result_status');
      t.jsonb('result_json');
      t.timestamps(true, true);
    });

    await knex.raw(`
      ALTER TABLE ${TABLE}
        ADD CONSTRAINT ${STATUS_CHK}
        CHECK (status IN ('pending', 'cancelled', 'committing', 'committed', 'failed'))
    `);
    await knex.raw(`
      CREATE UNIQUE INDEX IF NOT EXISTS ${ACTIVE_UNIQ}
        ON ${TABLE} (scheduled_service_id)
        WHERE status IN ('pending', 'committing')
    `);
    await knex.raw(`
      CREATE INDEX IF NOT EXISTS ${DUE_IDX}
        ON ${TABLE} (send_after)
        WHERE status = 'pending'
    `);
  }
};

exports.down = async (knex) => {
  await knex.raw(`DROP INDEX IF EXISTS ${DUE_IDX}`);
  await knex.raw(`DROP INDEX IF EXISTS ${ACTIVE_UNIQ}`);
  await knex.schema.dropTableIfExists(TABLE);
};
