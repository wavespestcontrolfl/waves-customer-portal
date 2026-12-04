/**
 * Remove retired job_health rows whose cron definitions no longer exist in the
 * codebase (system-fault bell cfc07543, 2026-12-04). Each name was verified to
 * have zero callers in server/services, server/routes, server/utils, and
 * server/index.js on origin/main.
 */
'use strict';

const RETIRED_JOBS = [
  'internal-link-candidate-sweep', // retired by #9187 (2026-12-03)
  'internal-link-gsc-targets', // retired by #9187 (2026-12-03)
  'day-agreement-shadow', // retired by #8616 (2026-11-26)
  'email-template-automation-lifecycle-sweep', // retired by #8620 (2026-11-26)
  'route-tiers-nightly', // retired by #8697 (2026-11-27)
  'wiki-kb-sync', // retired by #8996 (2026-11-29)
  'wiki-yellow-digest', // retired by #8996 (2026-11-29)
  'call-followup-autopilot', // retired by #9077 (2026-12-02)
];

exports.RETIRED_JOBS = RETIRED_JOBS;

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('job_health'))) return;
  await knex('job_health').whereIn('job_name', RETIRED_JOBS).del();
};

exports.down = async function down() {
  // Historical retired job_health rows are not reconstructed on rollback.
};
