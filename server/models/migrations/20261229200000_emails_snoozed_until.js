// emails.snoozed_until: the email stays out of the inbox until this time, then stands on top of it from this time on.
// NULL when it was never snoozed, or the snooze was taken back.
exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('emails', 'snoozed_until'))) {
    await knex.schema.alterTable('emails', (t) => t.timestamp('snoozed_until', { useTz: true }));
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasColumn('emails', 'snoozed_until')) {
    await knex.schema.alterTable('emails', (t) => t.dropColumn('snoozed_until'));
  }
};
