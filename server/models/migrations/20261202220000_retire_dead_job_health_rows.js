/**
 * Remove retired job_health rows whose cron definitions no longer exist in the
 * codebase (owner 2026-12-02). Each name was verified to have zero callers in
 * server/services, server/routes, and server/utils.
 */
'use strict';

const RETIRED_JOBS = [
  'wiki-weekly-refresh',
  'visit-regroup-same-stop',
  'click-followup',
  'seasonal-reactivation',
  'pest-insider-autopilot',
  'reschedule-intent-watcher',
  'campaign-drafts-upsell',
  'shadow-backfill',
  'pest-insider-proof-retry',
  'sms-sealed-eval-autorun',
];

exports.RETIRED_JOBS = RETIRED_JOBS;

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('job_health'))) return;
  await knex('job_health').whereIn('job_name', RETIRED_JOBS).del();
};

exports.down = async function down() {
  // Historical retired job_health rows are not reconstructed on rollback.
};
