/**
 * The Messenger inbox (Facebook page messages in Communications) is removed (owner 2026-12-22).
 * Its 3-minute job and the only code that closed its bells are deleted in the same PR, so:
 *   - the `messenger-inbox` job_health row would read as a stalled job: delete it, and
 *   - open bells (dedupeKey `messenger-thread:<id>`) would stay open and link to a tab that is gone: close them.
 *     A bell a person already marked Done becomes system-owned, so it cannot be reopened with nothing left to close
 *     it (same as 20261022020000).
 * The stored Facebook conversations and messages are kept.
 */
const JOB_NAME = 'messenger-inbox';
const BELL_KEY_LIKE = 'messenger-thread:%';
const RESOLUTION = 'Retired: the Messenger inbox was removed (owner 2026-12-22)';

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('job_health')) {
    await knex('job_health').where({ job_name: JOB_NAME }).del();
  }
  if (await knex.schema.hasTable('notifications')) {
    await knex('notifications')
      .where({ recipient_type: 'admin' })
      .whereRaw("metadata->>'dedupeKey' LIKE ?", [BELL_KEY_LIKE])
      .where((q) => q.whereNull('done_at').orWhereNot('done_by', 'system').orWhereNull('done_by'))
      .update({
        done_at: knex.raw('COALESCE(done_at, now())'),
        done_by: 'system',
        resolution: knex.raw('COALESCE(resolution, ?)', [RESOLUTION]),
        read_at: knex.raw('COALESCE(read_at, now())'),
      });
  }
};

// The job and its bells are gone; there is nothing to restore.
exports.down = async function down() {};
