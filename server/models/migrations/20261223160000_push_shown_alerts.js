// push_shown_alerts: each staff alert sent to a Waves Admin iPhone that can take alerts off its screen, and the bell
// rows, technician cards or staff chat messages it speaks for (services/shown-alerts.js). The row's id travels in the
// push as `alertKey`. cleared_at: the background push that takes it off the phone was sent.
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('push_shown_alerts')) return;
  await knex.schema.createTable('push_shown_alerts', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('subscription_id').notNullable().references('id').inTable('push_subscriptions').onDelete('CASCADE');
    t.string('source', 10).notNullable();
    t.specificType('source_ids', 'uuid[]').notNullable();
    t.timestamp('sent_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('cleared_at', { useTz: true });
    t.index(['subscription_id']);
    t.index(['sent_at']);
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('push_shown_alerts');
};
