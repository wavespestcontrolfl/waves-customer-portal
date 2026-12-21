/**
 * Communications -> Voicemail tab (owner 2026-12-21): "show the count and then
 * mark done". Adds the 1-tap Done stamp + actor to `call_log`. A voicemail with
 * voicemail_done_at set is no longer open and leaves the tab's count. Undo
 * clears both columns. Nothing is ever sent to a customer.
 */
exports.up = async function up(knex) {
  const hasDoneAt = await knex.schema.hasColumn('call_log', 'voicemail_done_at');
  const hasDoneBy = await knex.schema.hasColumn('call_log', 'voicemail_done_by');
  await knex.schema.alterTable('call_log', (t) => {
    if (!hasDoneAt) t.timestamp('voicemail_done_at', { useTz: true }).nullable();
    if (!hasDoneBy) t.uuid('voicemail_done_by').nullable();
  });
};

exports.down = async function down(knex) {
  const hasDoneAt = await knex.schema.hasColumn('call_log', 'voicemail_done_at');
  const hasDoneBy = await knex.schema.hasColumn('call_log', 'voicemail_done_by');
  await knex.schema.alterTable('call_log', (t) => {
    if (hasDoneBy) t.dropColumn('voicemail_done_by');
    if (hasDoneAt) t.dropColumn('voicemail_done_at');
  });
};
