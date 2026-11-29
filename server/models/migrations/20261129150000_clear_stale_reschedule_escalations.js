'use strict';

/**
 * Clear historical reschedule_log.escalated flags created before automatic
 * escalation was scoped to 3+ auto_dispatch day moves (#8943). Keeps audit
 * rows intact while resetting noisy flags on non-qualifying moves or visits
 * with fewer than 3 auto day moves.
 */
const ESCALATION_THRESHOLD = 3;

exports.ESCALATION_THRESHOLD = ESCALATION_THRESHOLD;

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('reschedule_log'))) return;
  await knex.raw(
    `
    UPDATE reschedule_log rl
       SET escalated = false
     WHERE rl.escalated = true
       AND NOT (
         rl.initiated_by = 'auto_dispatch'
         AND rl.original_date IS DISTINCT FROM rl.new_date
         AND rl.original_window IS NOT NULL
         AND (
           SELECT count(*)
             FROM reschedule_log prior
            WHERE prior.scheduled_service_id = rl.scheduled_service_id
              AND prior.initiated_by = 'auto_dispatch'
              AND prior.original_date IS DISTINCT FROM prior.new_date
              AND prior.original_window IS NOT NULL
         ) >= ?
       )
    `,
    [ESCALATION_THRESHOLD],
  );
};

exports.down = async function down() {
  // Flag cleanup only; audit history rows remain untouched.
};
