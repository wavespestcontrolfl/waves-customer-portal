// emails.no_reply_dismissed_at: staff put away the "No reply yet" reminder on this sent email. NULL otherwise.
exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('emails', 'no_reply_dismissed_at'))) {
    await knex.schema.alterTable('emails', (t) => t.timestamp('no_reply_dismissed_at', { useTz: true }));
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasColumn('emails', 'no_reply_dismissed_at')) {
    await knex.schema.alterTable('emails', (t) => t.dropColumn('no_reply_dismissed_at'));
  }
};
