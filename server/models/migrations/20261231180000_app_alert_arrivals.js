/**
 * Backup texts for app alerts (GATE_APP_BACKUP_TEXTS, owner 2026-12-31 "Yes": build them, switched off).
 *
 * push_subscriptions.alert_receipts_at: when this phone last told the server that an alert showed up. Null = an app
 * version that cannot say so, which keeps the 72-hour rule (push-channel-routing.js heartbeatCutoff).
 *
 * app_alert_arrivals: one row per alert, keyed by its bell. A phone's receipt sets arrived_at; a visit alert that waits
 * for one also holds the text to send and when it is due. `message` is cleared once the row is settled.
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('push_subscriptions', 'alert_receipts_at'))) {
    await knex.schema.alterTable('push_subscriptions', (t) => t.timestamp('alert_receipts_at'));
  }
  if (await knex.schema.hasTable('app_alert_arrivals')) return;
  await knex.schema.createTable('app_alert_arrivals', (t) => {
    t.uuid('notification_id').primary().references('id').inTable('notifications').onDelete('CASCADE');
    t.uuid('customer_id').notNullable().references('id').inTable('customers').onDelete('CASCADE');
    t.timestamp('arrived_at');
    t.uuid('scheduled_service_id').references('id').inTable('scheduled_services').onDelete('SET NULL');
    t.jsonb('visit_state');
    t.jsonb('message');
    t.timestamp('due_at');
    t.timestamp('claimed_at');
    t.timestamp('settled_at');
    t.string('outcome', 40);
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    t.index('customer_id');
  });
  await knex.raw(`CREATE INDEX app_alert_arrivals_due_idx ON app_alert_arrivals (due_at)
    WHERE due_at IS NOT NULL AND settled_at IS NULL AND claimed_at IS NULL`);
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('app_alert_arrivals');
  if (await knex.schema.hasColumn('push_subscriptions', 'alert_receipts_at')) {
    await knex.schema.alterTable('push_subscriptions', (t) => t.dropColumn('alert_receipts_at'));
  }
};
