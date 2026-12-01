'use strict';

/**
 * PROPOSAL DELIVERY EMAIL SUBJECT (owner approved 2026-11-30, "wording ok").
 * Data only, no schema.
 *
 * Publishes ONE new active version of `estimate.proposal_delivery` whose subject
 * moves from the pest-only wording ("Your pest control proposal from Waves",
 * published by 20261024140000) to the service-neutral wording:
 *
 *   subject  Your service proposal from Waves
 *
 * Formal proposals can cover commercial lawn, tree & shrub, mosquito, rodent,
 * or mixed services in addition to pest control, so the subject must not assume
 * pest control.
 *
 * Read-modify-write of the live template (same safety pattern as 20261024140000):
 * the template row is locked first, the new version is published by compare-and-
 * swap on the active version, only the replaced version is archived, and an
 * audit_log row records the result. Only a subject that still equals OLD_SUBJECT
 * is replaced; an admin-edited subject is left untouched and logged, and a
 * template already at NEW_SUBJECT is a clean no-op. Existing preview_text,
 * blocks, and text_body are carried forward verbatim. `down` is a documented
 * no-op so rollback never erases later admin edits.
 */

const MIGRATION = '20261201020000';
const MARKER = `migration:${MIGRATION}`;
const KEY = 'estimate.proposal_delivery';
const OLD_SUBJECT = 'Your pest control proposal from Waves';
const NEW_SUBJECT = 'Your service proposal from Waves';

function json(value, fallback) {
  if (value == null) return fallback;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return fallback; }
  }
  return value;
}

async function publish(knex) {
  const template = await knex('email_templates').where({ template_key: KEY }).forUpdate().first();
  if (!template?.active_version_id) return 'missing';
  const prior = await knex('email_template_versions').where({ id: template.active_version_id }).first();
  if (!prior) return 'missing';

  if (prior.subject === NEW_SUBJECT) return 'already';
  if (prior.subject !== OLD_SUBJECT) {
    console.warn(`[${MARKER}] ${KEY}: active subject was edited by an admin; template left as-is`);
    return 'admin_edited';
  }

  const blocks = json(prior.blocks, null);
  if (!Array.isArray(blocks)) {
    console.warn(`[${MARKER}] ${KEY}: active blocks unreadable; template left as-is`);
    return 'skipped';
  }

  const { validationFor } = require('../../services/email-template-library');
  const validation = validationFor(template, { ...prior, subject: NEW_SUBJECT, blocks });
  if (!validation.ok) {
    console.warn(`[${MARKER}] ${KEY}: new version failed variable validation; template left as-is`);
    return 'skipped';
  }

  const now = new Date();
  const latest = await knex('email_template_versions').where({ template_id: template.id }).orderBy('version_number', 'desc').first();
  let created;
  try {
    created = await knex.transaction(async (sp) => {
      const [row] = await sp('email_template_versions').insert({
        template_id: template.id,
        version_number: (latest?.version_number || 0) + 1,
        status: 'active',
        subject: NEW_SUBJECT,
        preview_text: prior.preview_text,
        blocks: JSON.stringify(blocks),
        text_body: prior.text_body,
        validation_snapshot: JSON.stringify({ ...validation, source: MARKER, supersedes_version: prior.version_number }),
        published_at: now,
      }).returning('*');
      return row;
    });
  } catch (err) {
    if (err?.code !== '23505') throw err;
    console.warn(`[${MARKER}] ${KEY}: version number taken by a concurrent draft; template left as-is`);
    return 'raced';
  }

  const moved = await knex('email_templates')
    .where({ id: template.id, active_version_id: prior.id })
    .update({
      active_version_id: created.id,
      last_published_at: now,
      updated_at: now,
    });
  if (!moved) {
    await knex('email_template_versions').where({ id: created.id }).update({ status: 'archived', updated_at: now });
    return 'raced';
  }
  await knex('email_template_versions').where({ id: prior.id, status: 'active' }).update({ status: 'archived', updated_at: now });
  return 'published';
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('email_templates')) || !(await knex.schema.hasTable('email_template_versions'))) return;
  await knex.transaction(async (trx) => {
    const result = await publish(trx);
    console.log(`[${MARKER}] ${KEY}: ${result}`);
    if (await trx.schema.hasTable('audit_log')) {
      const { recordAuditEvent } = require('../../services/audit-log');
      await recordAuditEvent({
        actor_type: 'system',
        action: `${MARKER}:publish`,
        resource_type: 'email_template',
        resource_id: null,
        metadata: { results: { [KEY]: result } },
        critical: true,
        trx,
      });
    }
  });
};

exports.down = async function down() {
  // Data-only publish: a blanket revert would erase admin edits made after it.
  // Staff can republish the prior version from the template library.
};

exports._private = { KEY, MARKER, OLD_SUBJECT, NEW_SUBJECT };
