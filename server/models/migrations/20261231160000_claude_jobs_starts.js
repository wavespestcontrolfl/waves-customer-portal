'use strict';

/** Follows 20261230200000: a job's run also lists the starts sent for it (only one of those can take it), and each time a
 * job is due is planned once, so a retry never collides with the next planned run. */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('agent_checks', 'starts'))) await knex.schema.alterTable('agent_checks', (t) => t.text('starts'));
  await knex.raw('DROP INDEX IF EXISTS agent_checks_job_next');
  await knex.raw('CREATE UNIQUE INDEX agent_checks_job_next ON agent_checks (job, run_at) WHERE job IS NOT NULL');
};

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX IF EXISTS agent_checks_job_next');
  await knex.raw('CREATE UNIQUE INDEX agent_checks_job_next ON agent_checks (job) WHERE job IS NOT NULL AND answer IS NULL AND claimed_at IS NULL');
  await knex.schema.alterTable('agent_checks', (t) => t.dropColumn('starts'));
};
