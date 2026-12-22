'use strict';

// The assessment report text (owner 2026-12-20 "go ahead and build"; dark behind GATE_ASSESSMENT_ESTIMATE_PAGE):
// Send report in /admin/lawn-assessments can text the report link as well as email it. The line "Reply STOP to
// opt out." stays on it (docs/sms-stop-line-policy.md: the recipient is often still a prospect).
// Idempotent data-only seed; down() is a documented no-op.
const MIGRATION_ID = '20261220100000_assessment_report_link_sms_template';
const REASON = 'Photo assessment report link text (owner 2026-12-20, GATE_ASSESSMENT_ESTIMATE_PAGE)';
const SMS_TEMPLATE = Object.freeze({
  template_key: 'assessment_report_link',
  name: 'Assessment Report Link',
  category: 'estimates',
  sort_order: 27,
  body: "Hi {first_name}, it's Waves. Your {assessment_label} is ready: {report_url}\n\nReply STOP to opt out.",
  description: 'Lawn assessment or pest identification report link, sent when staff tap Send report (GATE_ASSESSMENT_ESTIMATE_PAGE).',
  variables: ['first_name', 'assessment_label', 'report_url'],
});

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('sms_templates'))) return;
  await knex.transaction(async (trx) => {
    if (await trx('sms_templates').where({ template_key: SMS_TEMPLATE.template_key }).first('id')) return;
    const hasInternal = await trx.schema.hasColumn('sms_templates', 'is_internal');
    const [row] = await trx('sms_templates')
      .insert({ ...SMS_TEMPLATE, variables: JSON.stringify(SMS_TEMPLATE.variables), is_active: true, ...(hasInternal ? { is_internal: false } : {}) })
      .returning('*');
    if (!row || !(await trx.schema.hasTable('audit_log'))) return;
    const { recordAuditEvent } = require('../../services/audit-log');
    await recordAuditEvent({ actor_type: 'system', action: 'sms_template.seeded', resource_type: 'sms_template', resource_id: String(row.id), critical: true, trx, metadata: { migration: MIGRATION_ID, template_key: row.template_key, reason: REASON } });
  });
};
exports.down = async function down() { /* Data-only seed stays; unsetting GATE_ASSESSMENT_ESTIMATE_PAGE disables use. */ };
exports._copy = { SMS_TEMPLATE };
