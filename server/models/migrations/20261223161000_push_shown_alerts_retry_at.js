// push_shown_alerts.retry_at: Apple could not take the clear-up push just now; it is not tried again before this
// (services/shown-alerts.js).
exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('push_shown_alerts', 'retry_at'))) {
    await knex.schema.alterTable('push_shown_alerts', (t) => t.timestamp('retry_at', { useTz: true }));
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasColumn('push_shown_alerts', 'retry_at')) {
    await knex.schema.alterTable('push_shown_alerts', (t) => t.dropColumn('retry_at'));
  }
};
