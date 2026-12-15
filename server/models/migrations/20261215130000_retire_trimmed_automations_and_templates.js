/**
 * Retire job_health rows for crons removed by the 2026-12-15 Core Trim Pack and
 * disable the 6 orphaned legacy automation_templates that have zero callers and
 * zero enrollments ever.
 *
 * review_thank_you_sarasota and review_thank_you_venice are intentionally left
 * enabled because server/services/automation-enroll.js (REVIEW_THANKYOU_BY_LOCATION)
 * actively enrolls live Google reviewers in them.
 */
'use strict';

const RETIRED_JOBS = [
  'mail-new-home-list',
  'mail-home-price',
  'event-normalizer',
  'event-image-backfill',
  'event-auto-curation',
  'pest-insider-issue-planner',
  'csr-follow-up-verify',
];

const RETIRED_AUTOMATION_TEMPLATES = [
  'cold_lead',
  'pricing_update',
  'lawn_service',
  'new_recurring',
  'new_appointment',
  'service_renewal',
];

exports.RETIRED_JOBS = RETIRED_JOBS;
exports.RETIRED_AUTOMATION_TEMPLATES = RETIRED_AUTOMATION_TEMPLATES;

function withoutEnrollments(knex) {
  return function filterNoEnrollments() {
    this.select(knex.raw('1'))
      .from('automation_enrollments')
      .whereRaw('automation_enrollments.template_key = automation_templates.key');
  };
}

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('job_health')) {
    await knex('job_health').whereIn('job_name', RETIRED_JOBS).del();
  }

  if (
    (await knex.schema.hasTable('automation_templates'))
    && (await knex.schema.hasTable('automation_enrollments'))
  ) {
    await knex('automation_templates')
      .whereIn('key', RETIRED_AUTOMATION_TEMPLATES)
      .where({ enabled: true })
      .whereNotExists(withoutEnrollments(knex))
      .update({ enabled: false, updated_at: knex.fn.now() });
  }
};

exports.down = async function down(knex) {
  // Historical retired job_health rows are not reconstructed on rollback.
  if (
    (await knex.schema.hasTable('automation_templates'))
    && (await knex.schema.hasTable('automation_enrollments'))
  ) {
    await knex('automation_templates')
      .whereIn('key', RETIRED_AUTOMATION_TEMPLATES)
      .where({ enabled: false })
      .whereNotExists(withoutEnrollments(knex))
      .update({ enabled: true, updated_at: knex.fn.now() });
  }
};
