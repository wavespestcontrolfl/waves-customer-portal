'use strict';

/** A repeating Claude job's run is a check (services/claude-jobs.js, owner 2026-12-30): these say when it runs, how many
 * Claude accounts were asked to start it, and which start took it. All null on a check a chat promised. */
const COLUMNS = ['job', 'run_at', 'tries', 'asked_at', 'claimed_by', 'claimed_at'];

exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('agent_checks', 'job')) return;
  await knex.schema.alterTable('agent_checks', (t) => {
    t.string('job', 40);
    t.timestamp('run_at', { useTz: true });
    t.smallint('tries').notNullable().defaultTo(0);
    t.timestamp('asked_at', { useTz: true });
    t.string('claimed_by', 20);
    t.timestamp('claimed_at', { useTz: true });
  });
  // One run of a job at a time waits to start.
  await knex.raw('CREATE UNIQUE INDEX agent_checks_job_next ON agent_checks (job) WHERE job IS NOT NULL AND answer IS NULL AND claimed_at IS NULL');
};

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX IF EXISTS agent_checks_job_next');
  await knex.schema.alterTable('agent_checks', (t) => t.dropColumns(...COLUMNS));
};
