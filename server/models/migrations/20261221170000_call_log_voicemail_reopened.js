/**
 * Communications -> Voicemail tab (owner 2026-12-21): a call back or text back
 * that reached the caller counts the voicemail as done (derived in
 * services/voicemail-inbox.js, never stamped). Reopen sets
 * voicemail_reopened_at, so only a return after it counts again.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('call_log', 'voicemail_reopened_at')) return;
  await knex.schema.alterTable('call_log', (t) => {
    t.timestamp('voicemail_reopened_at', { useTz: true }).nullable();
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn('call_log', 'voicemail_reopened_at'))) return;
  await knex.schema.alterTable('call_log', (t) => {
    t.dropColumn('voicemail_reopened_at');
  });
};
