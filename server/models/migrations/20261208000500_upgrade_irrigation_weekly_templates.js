'use strict';

/**
 * Monday rainfall email upgrade (owner ruling 2026-12-07):
 * - Places optional {{verdict_callout}} at the top of unscheduled weekly emails
 *   so all lawn customers get a 5-second watering verdict.
 * - Trims the 5-link generic blog dump down to 1 universal guide
 *   (Overwatering vs. underwatering) across all 4 active weekly templates.
 * - Removes the 0%-click portal-login CTA button from setup variants while
 *   keeping the short email-reply / portal note.
 *
 * Follows the exact locked-row publishCopy pattern of 20261026230000.
 */

const MIGRATION_ID = '20261208000500_upgrade_irrigation_weekly_templates';
const MIGRATION_MARKER = 'migration:20261208000500';
const AUDIT_ACTION = 'email_template.publish';

const TEMPLATE_KEYS = [
  'irrigation.weekly_plan',
  'irrigation.weekly_rain_report',
  'irrigation.weekly_setup_schedule',
  'irrigation.weekly_setup_system',
];
const VERDICT_KEYS = new Set([
  'irrigation.weekly_rain_report',
  'irrigation.weekly_setup_schedule',
  'irrigation.weekly_setup_system',
]);
const SETUP_KEYS = new Set([
  'irrigation.weekly_setup_schedule',
  'irrigation.weekly_setup_system',
]);
const VERDICT_VAR = 'verdict_callout';
const DROP_BLOG_PATTERNS = [
  '/sprinkler-timers/',
  '/rain-bird-sprinkler-timer-guide/',
  '/mowing-height-by-grass-type/',
  '/note-for-your-mowing-crew/',
];

const json = (v) => JSON.stringify(v);
const parseList = (v) => {
  if (Array.isArray(v)) return v;
  try { const p = JSON.parse(v); return Array.isArray(p) ? p : []; } catch { return []; }
};

function isDroppedBlogBlock(b) {
  return b?.type === 'paragraph' && typeof b.content === 'string'
    && DROP_BLOG_PATTERNS.some((p) => b.content.includes(p));
}

function isDroppedSetupCta(key, b) {
  return SETUP_KEYS.has(key) && b?.type === 'cta' && String(b.label || '').toLowerCase() === 'update my watering details';
}

function withBlocks(key, blocks) {
  const filtered = blocks.filter((b) => !isDroppedBlogBlock(b) && !isDroppedSetupCta(key, b));
  const hasVerdict = filtered.some((b) => b?.type === 'callout' && String(b.content || '').includes(`{{${VERDICT_VAR}}}`));
  if (!VERDICT_KEYS.has(key) || hasVerdict) return filtered;
  const headingIdx = filtered.findIndex((b) => b?.type === 'heading');
  const insertAt = headingIdx >= 0 ? headingIdx + 1 : 0;
  return [
    ...filtered.slice(0, insertAt),
    { type: 'callout', content: `{{${VERDICT_VAR}}}` },
    ...filtered.slice(insertAt),
  ];
}

async function publishCopy(knex, key) {
  return knex.transaction(async (trx) => {
    const template = await trx('email_templates').where({ template_key: key }).forUpdate().first();
    const prior = template && await trx('email_template_versions').where({ id: template.active_version_id }).first();
    if (!prior) return 'missing';
    const beforeBlocks = parseList(prior.blocks);
    const afterBlocks = withBlocks(key, beforeBlocks);
    if (json(beforeBlocks) === json(afterBlocks)) return 'already';

    const vars = json(afterBlocks).includes(`{{${VERDICT_VAR}}}`) ? [VERDICT_VAR] : [];
    const latest = await trx('email_template_versions').where({ template_id: template.id }).orderBy('version_number', 'desc').first();
    const now = new Date();
    const [created] = await trx('email_template_versions').insert({
      template_id: template.id,
      version_number: latest.version_number + 1,
      status: 'active',
      subject: prior.subject,
      preview_text: prior.preview_text,
      blocks: json(afterBlocks),
      text_body: prior.text_body,
      validation_snapshot: json({
        ok: true,
        source: MIGRATION_MARKER,
        supersedes_version: prior.version_number,
        referenced_variables: vars,
        disallowed_variables: [],
        missing_required_in_template: [],
      }),
      published_at: now,
    }).returning('*');

    const allowed = parseList(template.allowed_variables);
    await trx('email_templates').where({ id: template.id }).update({
      active_version_id: created.id,
      allowed_variables: json(allowed.length ? [...new Set([...allowed, ...vars])] : allowed),
      optional_variables: json([...new Set([...parseList(template.optional_variables), ...vars])]),
      last_published_at: now,
      updated_at: now,
    });
    await trx('email_template_versions').where({ id: prior.id, status: 'active' }).update({ status: 'archived', updated_at: now });

    if (vars.length) {
      const sample = { [VERDICT_VAR]: 'This week: skip your turf watering. Last week\'s rain already covered what your lawn needs.' };
      const fixtures = await trx('email_template_fixtures').where({ template_id: template.id }).select('id', 'payload');
      for (const f of fixtures) {
        await trx('email_template_fixtures').where({ id: f.id }).update({ payload: json({ ...sample, ...f.payload }) });
      }
    }

    const { recordAuditEvent } = require('../../services/audit-log');
    await recordAuditEvent({
      actor_type: 'system:migration',
      action: AUDIT_ACTION,
      resource_type: 'email_template',
      resource_id: template.id,
      critical: true,
      trx,
      metadata: { via: MIGRATION_MARKER, migration: MIGRATION_ID, template_key: key, from_version_number: prior.version_number, to_version_number: created.version_number, added_variables: vars },
    });
    return 'published';
  });
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('email_templates'))) return;
  for (const key of TEMPLATE_KEYS) await publishCopy(knex, key);
};

exports.down = async function down() {};
exports.__private = { TEMPLATE_KEYS, withBlocks, publishCopy };
