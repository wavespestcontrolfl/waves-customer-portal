'use strict';

/**
 * Completes policy-neutral email templates after 20261221073000 (owner ruling
 * 2026-12-21):
 * - Covers all 7 non-plan weekly irrigation templates (weekly_add_water,
 *   weekly_confirm_schedule, weekly_cut_back, weekly_on_track,
 *   weekly_rain_report, weekly_setup_schedule, weekly_setup_system): removes
 *   hardcoded county/restriction sentences and adds optional
 *   {{restriction_footer_note}} so restricted policies still show the county
 *   reminder while unrestricted mode omits it cleanly.
 * - Replaces prep.sprinkler_timer's static timing paragraph with purely
 *   policy-neutral schedule copy so timing guidance lives exclusively inside
 *   policy-aware {{watering_block}} (safe under zero-day bans too).
 */

const MIGRATION_ID = '20261221074500_irrigation_templates_complete';
const MIGRATION_MARKER = 'migration:20261221074500';
const AUDIT_ACTION = 'email_template.publish';
const FOOTER_VAR = 'restriction_footer_note';

const CONDITIONAL_FOOTER_KEYS = [
  'irrigation.weekly_add_water',
  'irrigation.weekly_confirm_schedule',
  'irrigation.weekly_cut_back',
  'irrigation.weekly_on_track',
  'irrigation.weekly_rain_report',
  'irrigation.weekly_setup_schedule',
  'irrigation.weekly_setup_system',
];

const TEMPLATE_KEYS = [...CONDITIONAL_FOOTER_KEYS, 'prep.sprinkler_timer'];
const CONDITIONAL_FOOTER_SET = new Set(CONDITIONAL_FOOTER_KEYS);

const SPRINKLER_SCHEDULE_NOTE = 'Prefer not to start runs by hand each time? Each guide has a short section at the end on setting up a simple schedule on your timer.';

const SPRINKLER_OLD_PARAGRAPHS = [
  'For early morning starts between 4 and 6 AM, it is often easier to set up a simple schedule on the timer instead of starting it by hand; each guide has a short section on that at the end.',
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
  if (CONDITIONAL_FOOTER_SET.has(key)) {
    out = out.replace(' Local watering restrictions still apply — check your county\'s assigned days.', '');
    if (key === 'irrigation.weekly_add_water') {
      out = out.replace('on your allowed watering days.', 'on your watering days.');
    }
  } else if (key === 'prep.sprinkler_timer') {
    for (const oldPara of SPRINKLER_OLD_PARAGRAPHS) {
      out = out.replace(oldPara, SPRINKLER_SCHEDULE_NOTE);
    }
  }
  return out;
}

function withConditionalFooterBlock(blocks) {
  const placeholder = `{{${FOOTER_VAR}}}`;
  if (blocks.some((b) => String(b?.content || '').includes(placeholder))) return blocks;
  const noteIdx = blocks.findIndex((b) => b?.type === 'small_note');
  const insertAt = noteIdx >= 0 ? noteIdx : blocks.length;
  return [
    ...blocks.slice(0, insertAt),
    { type: 'small_note', content: placeholder },
    ...blocks.slice(insertAt),
  ];
}

function withBlocks(key, blocks) {
  const mapped = blocks.map((block) => {
    if (!block || typeof block !== 'object' || typeof block.content !== 'string') return block;
    const content = transformText(key, block.content);
    return content === block.content ? block : { ...block, content };
  });
  return CONDITIONAL_FOOTER_SET.has(key) ? withConditionalFooterBlock(mapped) : mapped;
}

function withTextBody(key, text) {
  if (typeof text !== 'string' || !text.trim()) return text;
  let out = transformText(key, text);
  const placeholder = `{{${FOOTER_VAR}}}`;
  if (CONDITIONAL_FOOTER_SET.has(key) && !out.includes(placeholder)) {
    out = `${out}\n\n${placeholder}`;
  }
  return out;
}

async function syncFixtures(trx, templateId) {
  const fixtures = await trx('email_template_fixtures').where({ template_id: templateId }).select('id', 'payload');
  for (const f of fixtures) {
    const base = typeof f.payload === 'string' ? JSON.parse(f.payload) : (f.payload || {});
    await trx('email_template_fixtures')
      .where({ id: f.id })
      .update({ payload: json({ [FOOTER_VAR]: '', ...base }) });
  }
}

async function publishCopy(knex, key) {
  return knex.transaction(async (trx) => {
    const template = await trx('email_templates').where({ template_key: key }).forUpdate().first();
    const prior = template && await trx('email_template_versions').where({ id: template.active_version_id }).first();
    if (!prior) return 'missing';

    const beforeBlocks = parseList(prior.blocks);
    const afterBlocks = withBlocks(key, beforeBlocks);
    const afterText = withTextBody(key, prior.text_body);
    if (json(beforeBlocks) === json(afterBlocks) && prior.text_body === afterText) return 'already';

    const vars = CONDITIONAL_FOOTER_SET.has(key) ? [FOOTER_VAR] : [];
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
      preview_text: prior.preview_text,
      blocks: json(afterBlocks),
      text_body: afterText,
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
      ...(vars.length ? {
        allowed_variables: json(allowed.length ? [...new Set([...allowed, ...vars])] : allowed),
        optional_variables: json([...new Set([...parseList(template.optional_variables), ...vars])]),
      } : {}),
      last_published_at: now,
      updated_at: now,
    });
    await trx('email_template_versions')
      .where({ id: prior.id, status: 'active' })
      .update({ status: 'archived', updated_at: now });

    if (vars.length) await syncFixtures(trx, template.id);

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
        added_variables: vars,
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
  CONDITIONAL_FOOTER_KEYS,
  transformText,
  withBlocks,
  withTextBody,
  publishCopy,
};
