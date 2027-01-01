/**
 * reschedule_log.occurrence_technician_id: who had the visit when it was moved, frozen beside the service and home
 * (20261002140000). "Bring here" offers a job back only to one it was a visit with, and a move may hand the job to
 * another technician: the live row cannot say who had it before. Nullable: older rows do not know. No FK: a snapshot
 * outlives the row.
 */
exports.up = async function (knex) {
  await knex.schema.alterTable('reschedule_log', (t) => {
    t.uuid('occurrence_technician_id');
  });
};

exports.down = async function (knex) {
  await knex.schema.alterTable('reschedule_log', (t) => {
    t.dropColumn('occurrence_technician_id');
  });
};
