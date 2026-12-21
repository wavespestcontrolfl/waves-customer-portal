'use strict';

/**
 * Policy-neutral static shells for Monday irrigation emails and the sprinkler
 * timer guide (owner ruling 2026-12-21: disregard watering restrictions when
 * IRRIGATION_RESTRICTION_POLICY=none).
 *
 * Dynamic placeholders ({{restriction_note}}, {{verdict_callout}},
 * {{watering_block}}) still render the full restriction rule whenever a
 * restricted policy is active, and emit only 4-6 AM turf-science guidance when
 * unrestricted mode is active. Removing hardcoded county/water-district/
 * once-a-week claims from the static template shell keeps both modes accurate.
 *
 * Follows the exact locked-row publishCopy pattern of 20261208000500.
 */

const MIGRATION_ID = '20261221073000_irrigation_templates_policy_neutral';
const MIGRATION_MARKER = 'migration:20261221073000';
const AUDIT_ACTION = 'email_template.publish';

const TEMPLATE_KEYS = [
  'irrigation.weekly_plan',
  'irrigation.weekly_rain_report',
  'irrigation.weekly_setup_schedule',
  'irrigation.weekly_setup_system',
  'prep.sprinkler_timer',
];

const UNSCHEDULED_KEYS = new Set([
  'irrigation.weekly_rain_report',
  'irrigation.weekly_setup_schedule',
  'irrigation.weekly_setup_system',
]);

const SPRINKLER_RULE_PARAGRAPH_NEW = 'For early morning starts between 4 and 6 AM, it is often easier to set up a simple schedule on the timer instead of starting it by hand; each guide has a short section on that at the end.';

const SPRINKLER_RULE_PARAGRAPHS_OLD = [
  'One rule that matters: a hand run counts the same as a scheduled one. Press it only on your assigned day and inside your county\'s allowed hours. The one exception: when your lawn service report says water in today. Where the hours are overnight, it is easier to set it up as a schedule instead; each guide has a short section on that at the end.',
  'One rule that matters: a hand run counts the same as a scheduled one. Press it only on your assigned day and inside your county\'s allowed hours. Where the hours are overnight, it is easier to set it up as a schedule instead; each guide has a short section on that at the end.',
];

const json = (v) => JSON.stringify(v);
const parseList = (v) => {
  if (Array.isArray(v)) return v;
  try { const p = JSON.parse(v); return Array.isArray(p) ? p : []; } catch { return []; }
};

function transformText(key, text) {
  if (typeof text !== 'string') return text;
  let out = text;
  if (key === 'irrigation.weekly_plan') {
    out = out.replace(
      'and your area\'s watering rules.',
      'and University of Florida turf guidance.',
    );
    out = out.replace(
      ', your area\'s current watering restrictions, and University of Florida turf guidance.',
      ', and University of Florida turf guidance.',
    );
  } else if (UNSCHEDULED_KEYS.has(key)) {
    out = out.replace(
      ' Local watering restrictions still apply — check your county\'s assigned days.',
      '',
    );
  } else if (key === 'prep.sprinkler_timer') {
    out = out.replace(' Your water district and your address set the day.', '');
    out = out.replace(' Your county sets the day.', '');
    out = out.replace(
      'run them by hand, once a week, straight from the plan.',
      'run them by hand, straight from the plan.',
    );
    out = out.replace(
      'Each week: start a run of all zones with the minutes from Monday\'s email',
      'On each watering day in Monday\'s email: start a run of all zones with those minutes',
    );
    for (const oldPara of SPRINKLER_RULE_PARAGRAPHS_OLD) {
      out = out.replace(oldPara, SPRINKLER_RULE_PARAGRAPH_NEW);
    }
  }
  return out;
}

function withBlocks(key, blocks) {
  return blocks.map((block) => {
    if (!block || typeof block !== 'object') return block;
    let next = block;
    if (typeof block.content === 'string') {
      const content = transformText(key, block.content);
      if (content !== block.content) next = { ...next, content };
    }
    if (Array.isArray(block.items)) {
      const items = block.items.map((item) => (typeof item === 'string' ? transformText(key, item) : item));
      if (json(items) !== json(block.items)) next = { ...next, items };
    }
    return next;
  });
}

async function publishCopy(knex, key) {
  return knex.transaction(async (trx) => {
    const template = await trx('email_templates').where({ template_key: key }).forUpdate().first();
    const prior = template && await trx('email_template_versions').where({ id: template.active_version_id }).first();
    if (!prior) return 'missing';

    const beforePreview = prior.preview_text;
    const afterPreview = transformText(key, beforePreview);
    const beforeBlocks = parseList(prior.blocks);
    const afterBlocks = withBlocks(key, beforeBlocks);
    const beforeText = prior.text_body;
    const afterText = transformText(key, beforeText);

    if (
      beforePreview === afterPreview
      && json(beforeBlocks) === json(afterBlocks)
      && beforeText === afterText
    ) {
      return 'already';
    }

    const latest = await trx('email_template_versions')
      .where({ template_id: template.id })
      .orderBy('version_number', 'desc')
      .first();
    const now = new Date();
    const [created] = await trx('email_template_versions').insert({
      template_id: template.id,
      version_number: latest.version_number + 1,
      status: 'active',
      subject: prior.subject,
      preview_text: afterPreview,
      blocks: json(afterBlocks),
      text_body: afterText,
      validation_snapshot: json({
        ok: true,
        source: MIGRATION_MARKER,
        supersedes_version: prior.version_number,
        referenced_variables: [],
        disallowed_variables: [],
        missing_required_in_template: [],
      }),
      published_at: now,
    }).returning('*');

    await trx('email_templates').where({ id: template.id }).update({
      active_version_id: created.id,
      last_published_at: now,
      updated_at: now,
    });
    await trx('email_template_versions')
      .where({ id: prior.id, status: 'active' })
      .update({ status: 'archived', updated_at: now });

    const { recordAuditEvent } = require('../../services/audit-log');
    await recordAuditEvent({
      actor_type: 'system:migration',
      action: AUDIT_ACTION,
      resource_type: 'email_template',
      resource_id: template.id,
      critical: true,
      trx,
      metadata: {
        via: MIGRATION_MARKER,
        migration: MIGRATION_ID,
        template_key: key,
        from_version_number: prior.version_number,
        to_version_number: created.version_number,
      },
    });
    return 'published';
  });
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('email_templates'))) return;
  for (const key of TEMPLATE_KEYS) await publishCopy(knex, key);
};

exports.down = async function down() {};
exports.__private = {
  MIGRATION_ID,
  AUDIT_ACTION,
  TEMPLATE_KEYS,
  transformText,
  withBlocks,
  publishCopy,
};
