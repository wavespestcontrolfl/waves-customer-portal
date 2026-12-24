/**
 * The "lawn report is ready" text stops quoting the lawn health score (owner 2026-12-22, reports without
 * scores: delete only the score part, add no claim). Sent only for a lawn assessment with no visit behind it.
 *
 * Exact-body match, so wording an operator changed in Settings is left alone. An edited body that still has
 * {overall_score} no longer renders, and the sender then sends nothing. down() is an intentional no-op.
 */
const MIGRATION = '20261223143000_lawn_report_ready_text_without_score';
const TEMPLATE_KEY = 'lawn_health_report_ready';
const PRIOR_BODY = 'Hi {first_name}, your Waves lawn health score is {overall_score}/100{delta_line}.{tip_line}\n\nFull report: {portal_url}';
const NEXT_BODY = 'Hi {first_name}, your Waves lawn health report is ready.{tip_line}\n\nFull report: {portal_url}';
const VARIABLES = ['first_name', 'tip_line', 'portal_url'];

async function swapBody(knex, table, hasAudit) {
  const hasVariables = await knex.schema.hasColumn(table, 'variables');
  const rows = await knex(table).where({ template_key: TEMPLATE_KEY, body: PRIOR_BODY }).select('id');
  for (const { id } of rows) {
    const changed = await knex(table).where({ id, body: PRIOR_BODY }).update({
      body: NEXT_BODY, updated_at: knex.fn.now(), ...(hasVariables ? { variables: JSON.stringify(VARIABLES) } : {}),
    });
    if (!changed || !hasAudit) continue;
    const { recordAuditEvent } = require('../../services/audit-log');
    await recordAuditEvent({
      actor_type: 'system', action: 'sms_template.delivery_copy_updated',
      resource_type: table, resource_id: String(id),
      metadata: { migration: MIGRATION, template_key: TEMPLATE_KEY }, critical: true, trx: knex,
    });
  }
}

exports.up = async function up(knex) {
  const hasAudit = await knex.schema.hasTable('audit_log');
  for (const table of ['sms_templates', 'sms_template_variants']) {
    if (await knex.schema.hasTable(table)) await swapBody(knex, table, hasAudit);
  }
};

exports.down = async function down() { /* A row matching NEXT_BODY may be an operator's own saved copy. */ };

exports._copy = { TEMPLATE_KEY, PRIOR_BODY, NEXT_BODY, VARIABLES };
