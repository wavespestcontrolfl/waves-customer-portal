'use strict';

/**
 * Follow-up to 20261208000500_upgrade_irrigation_weekly_templates:
 * - Clears default_cta_label / default_cta_url_variable on the two setup
 *   templates so EmailTemplateLibrary does not re-append a portal-login CTA.
 * - Includes {{verdict_callout}} in any nonempty staff-authored text_body on
 *   unscheduled weekly templates so plain-text recipients get the verdict too.
 */

const MIGRATION_ID = '20261208001000_finalize_irrigation_weekly_templates';
const MIGRATION_MARKER = 'migration:20261208001000';
const AUDIT_ACTION = 'email_template.publish';

const SETUP_KEYS = new Set([
  'irrigation.weekly_setup_schedule',
  'irrigation.weekly_setup_system',
]);
const VERDICT_KEYS = [
  'irrigation.weekly_rain_report',
  'irrigation.weekly_setup_schedule',
  'irrigation.weekly_setup_system',
];
const VERDICT_VAR = 'verdict_callout';
const json = (v) => JSON.stringify(v);

function withTextBody(text) {
  if (typeof text !== 'string' || !text.trim()) return text;
  if (text.includes(`{{${VERDICT_VAR}}}`)) return text;
  return `{{${VERDICT_VAR}}}\n\n${text}`;
}

async function finalizeTemplate(knex, key) {
  return knex.transaction(async (trx) => {
    const template = await trx('email_templates').where({ template_key: key }).forUpdate().first();
    const prior = template && await trx('email_template_versions').where({ id: template.active_version_id }).first();
    if (!prior) return 'missing';

    const clearCta = SETUP_KEYS.has(key) && (template.default_cta_label != null || template.default_cta_url_variable != null);
    const nextText = withTextBody(prior.text_body);
    const textChanged = nextText !== prior.text_body;
    if (!clearCta && !textChanged) return 'already';

    const now = new Date();
    let newVersionId = template.active_version_id;
    let newVersionNumber = prior.version_number;
    if (textChanged) {
      const latest = await trx('email_template_versions').where({ template_id: template.id }).orderBy('version_number', 'desc').first();
      const [created] = await trx('email_template_versions').insert({
        template_id: template.id,
        version_number: latest.version_number + 1,
        status: 'active',
        subject: prior.subject,
        preview_text: prior.preview_text,
        blocks: typeof prior.blocks === 'string' ? prior.blocks : json(prior.blocks),
        text_body: nextText,
        validation_snapshot: json({ ok: true, source: MIGRATION_MARKER, supersedes_version: prior.version_number }),
        published_at: now,
      }).returning('*');
      newVersionId = created.id;
      newVersionNumber = created.version_number;
      await trx('email_template_versions').where({ id: prior.id, status: 'active' }).update({ status: 'archived', updated_at: now });
    }

    await trx('email_templates').where({ id: template.id }).update({
      active_version_id: newVersionId,
      ...(clearCta ? { default_cta_label: null, default_cta_url_variable: null } : {}),
      last_published_at: now,
      updated_at: now,
    });

    const { recordAuditEvent } = require('../../services/audit-log');
    await recordAuditEvent({
      actor_type: 'system:migration',
      action: AUDIT_ACTION,
      resource_type: 'email_template',
      resource_id: template.id,
      critical: true,
      trx,
      metadata: { via: MIGRATION_MARKER, migration: MIGRATION_ID, template_key: key, cleared_default_cta: clearCta, updated_text_body: textChanged, to_version_number: newVersionNumber },
    });
    return 'published';
  });
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('email_templates'))) return;
  for (const key of VERDICT_KEYS) await finalizeTemplate(knex, key);
};

exports.down = async function down() {};
exports.__private = { VERDICT_KEYS, withTextBody, finalizeTemplate };
