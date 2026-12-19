'use strict';

/**
 * Supersedes 20261219043000's marker-based idempotency (follows 20260926010100).
 * 20261219043000 is already pushed and frozen; this migration checks active
 * content directly so a rollback followed by reapplication always republishes
 * the Waves Assessment link, and down() reverts only its own active publication.
 */

const { validationFor } = require('../../services/email-template-library');
const { recordAuditEvent } = require('../../services/audit-log');
const base = require('./20261219043000_estimate_unopened_waves_assessment_cta');

const {
  primaryCtaAnchorIndex, alreadyHasConsultationLink, NEW_VARIABLE, TEMPLATE_KEY, LINK_LABEL,
} = base._private;
const MIGRATION = '20261219050500';

function json(value, fallback) {
  if (value == null) return fallback;
  return typeof value === 'string' ? JSON.parse(value) : value;
}

async function tablesPresent(knex) {
  return (await knex.schema.hasTable('email_templates')) && (await knex.schema.hasTable('email_template_versions'));
}

exports.up = async function up(knex) {
  if (!(await tablesPresent(knex))) return;
  await knex.transaction(async (trx) => {
    const template = await trx('email_templates').where({ template_key: TEMPLATE_KEY }).forUpdate().first();
    if (!template) return;
    if (!template.active_version_id) throw new Error(`${TEMPLATE_KEY}: has no active version`);
    const active = await trx('email_template_versions')
      .where({ id: template.active_version_id, template_id: template.id })
      .first();
    if (!active) throw new Error(`${TEMPLATE_KEY}: active version is missing`);

    const blocks = json(active.blocks, []);
    if (alreadyHasConsultationLink(blocks)) return;

    const nextBlocks = [...blocks];
    nextBlocks.splice(primaryCtaAnchorIndex(blocks) + 1, 0, {
      type: 'cta', variant: 'link', label: LINK_LABEL, url_variable: NEW_VARIABLE,
    });
    const allowed = [...new Set([...json(template.allowed_variables, []), NEW_VARIABLE])];
    const versionFields = {
      subject: active.subject,
      preview_text: active.preview_text,
      blocks: JSON.stringify(nextBlocks),
      text_body: active.text_body,
    };
    const validation = validationFor(
      { ...template, allowed_variables: allowed, required_variables: json(template.required_variables, []) },
      versionFields,
    );
    if (!validation.ok) {
      throw new Error(`${TEMPLATE_KEY}: consultation-offer version failed variable validation: ${JSON.stringify(validation)}`);
    }
    versionFields.validation_snapshot = JSON.stringify({ ...validation, migration: MIGRATION, prior_version_id: active.id });

    const latest = await trx('email_template_versions').where({ template_id: template.id }).max('version_number as max').first();
    await trx('email_template_versions')
      .where({ template_id: template.id, status: 'active' })
      .update({ status: 'archived', updated_at: new Date() });
    const [version] = await trx('email_template_versions').insert({
      ...versionFields,
      template_id: template.id,
      version_number: Number(latest?.max || 0) + 1,
      status: 'active',
      published_at: new Date(),
    }).returning('id');

    await trx('email_templates').where({ id: template.id }).update({
      allowed_variables: JSON.stringify(allowed),
      optional_variables: JSON.stringify([...new Set([...json(template.optional_variables, []), NEW_VARIABLE])]),
      active_version_id: version.id,
      last_published_at: new Date(),
      updated_at: new Date(),
    });

    if (await trx.schema.hasTable('email_template_fixtures')) {
      const fixtures = await trx('email_template_fixtures').where({ template_id: template.id });
      for (const fixture of fixtures) {
        const payload = json(fixture.payload, {});
        if (payload[NEW_VARIABLE] === undefined) payload[NEW_VARIABLE] = '';
        await trx('email_template_fixtures').where({ id: fixture.id }).update({ payload: JSON.stringify(payload), updated_at: new Date() });
      }
    }

    await recordAuditEvent({
      actor_type: 'system',
      action: `migration:${MIGRATION}:publish`,
      resource_type: 'email_template',
      resource_id: template.id,
      metadata: { template_key: TEMPLATE_KEY, prior_version_id: active.id, version_id: version.id },
      critical: true,
      trx,
    });
  });
};

exports.down = async function down(knex) {
  if (!(await tablesPresent(knex))) return;
  await knex.transaction(async (trx) => {
    const template = await trx('email_templates').where({ template_key: TEMPLATE_KEY }).forUpdate().first();
    if (!template?.active_version_id) return;
    const active = await trx('email_template_versions')
      .where({ id: template.active_version_id, template_id: template.id })
      .first();
    const snapshot = json(active?.validation_snapshot, {});
    if (snapshot.migration !== MIGRATION || !snapshot.prior_version_id) return;
    const prior = await trx('email_template_versions')
      .where({ id: snapshot.prior_version_id, template_id: template.id })
      .first('id');
    if (!prior) return;
    await trx('email_template_versions').where({ id: active.id }).update({ status: 'archived', updated_at: new Date() });
    await trx('email_template_versions').where({ id: prior.id }).update({ status: 'active', updated_at: new Date() });
    await trx('email_templates').where({ id: template.id }).update({ active_version_id: prior.id, updated_at: new Date() });
  });
};

exports._private = { MIGRATION };
