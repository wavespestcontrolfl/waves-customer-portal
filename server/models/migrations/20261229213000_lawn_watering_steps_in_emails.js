'use strict';

/**
 * THE LAWN VISIT'S WATERING STEPS IN TWO EMAILS (owner 2026-12-29). Data only, no schema.
 *
 * One new yellow callout in each template, filled by the server only while GATE_LAWN_WATERING_IN_EMAILS is on. A callout
 * whose variable is blank is not rendered, so both emails read as before until then (and with code that does not send the
 * variable yet: Railway runs migrations before new code).
 *
 *   service.report_ready            {{watering_steps}}   right after the re-entry callout
 *   irrigation.weekly_rain_report   {{visit_watering}}   right after the heading, above the verdict line
 *
 * Mechanics as 20261124180000: template row locked, the anchor block matched exactly (a block an administrator changed
 * leaves the template as it is, with a warning), ONE new active version by compare-and-swap, only the replaced version
 * archived, the variable added to allowed + optional, and a sample in each preview fixture that lacks it.
 *
 * down: a no-op. To go back, republish the prior version from the template library.
 */

const MIGRATION = '20261229213000';
const MARKER = `migration:${MIGRATION}`;

const CHANGES = [
  {
    key: 'service.report_ready',
    variable: 'watering_steps',
    after: { type: 'callout', content: '{{reentry_summary}}' },
    sample: 'Watering: hold off until Sun, Dec 27 at 5 PM. Then get about ½ inch of water by Sat, Jan 2 at 4 PM. Rain and regular watering count.',
  },
  {
    key: 'irrigation.weekly_rain_report',
    variable: 'visit_watering',
    after: { type: 'heading', content: 'Your lawn’s water last week, {{first_name}}' },
    sample: 'From your lawn visit on Sat, Dec 26: get about ½ inch of water by Sat, Jan 2 at 4 PM. Rain and regular watering count.',
  },
];

// A block anchors only when it is exactly the seeded block (every key and value).
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical(value[k])]));
  }
  return value;
}
const sameBlock = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
const indexOfBlock = (blocks, seeded) => blocks.findIndex((b) => sameBlock(b, seeded));

function json(value, fallback) {
  if (value == null) return fallback;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return fallback; }
  }
  return value;
}

const unique = (list) => [...new Set(list)];

// Pure: { outcome: 'changed' | 'already' | 'skipped', blocks?, note? }.
function planVersion(prior, change) {
  const blocks = json(prior.blocks, null);
  if (!Array.isArray(blocks)) return { outcome: 'skipped', note: 'active blocks unreadable' };
  if (JSON.stringify(blocks).includes(`{{${change.variable}}}`)) return { outcome: 'already' };
  if (prior.text_body != null && String(prior.text_body).trim()) return { outcome: 'skipped', note: 'custom plain-text body present' };
  const at = indexOfBlock(blocks, change.after);
  if (at < 0) return { outcome: 'skipped', note: 'anchor block not as seeded' };
  const callout = { type: 'callout', content: `{{${change.variable}}}` };
  return { outcome: 'changed', blocks: [...blocks.slice(0, at + 1), callout, ...blocks.slice(at + 1)] };
}

// Locked: the fixture editor saves the whole payload, so an unlocked read could drop its edit.
// A fixture that already has the key keeps its value.
async function addFixtureSample(knex, templateId, change) {
  if (!(await knex.schema.hasTable('email_template_fixtures'))) return;
  const rows = await knex('email_template_fixtures').where({ template_id: templateId }).forUpdate();
  for (const f of rows) {
    const payload = json(f.payload, {});
    if (payload[change.variable] !== undefined) continue;
    await knex('email_template_fixtures').where({ id: f.id })
      .update({ payload: JSON.stringify({ ...payload, [change.variable]: change.sample }), updated_at: new Date() });
  }
}

async function publish(knex, change) {
  const { key, variable } = change;
  const template = await knex('email_templates').where({ template_key: key }).forUpdate().first();
  if (!template?.active_version_id) return 'missing';
  const prior = await knex('email_template_versions').where({ id: template.active_version_id }).first();
  if (!prior) return 'missing';

  const next = planVersion(prior, change);
  if (next.outcome !== 'changed') {
    if (next.outcome === 'skipped') console.warn(`[${MARKER}] ${key}: ${next.note}; template left as-is`);
    return next.outcome;
  }

  const required = json(template.required_variables, []);
  const allowed = unique([...json(template.allowed_variables, []), variable]);
  const optional = required.includes(variable)
    ? json(template.optional_variables, [])
    : unique([...json(template.optional_variables, []), variable]);
  const { validationFor } = require('../../services/email-template-library');
  const validation = validationFor({ ...template, allowed_variables: allowed }, { ...prior, ...next });
  if (!validation.ok) {
    console.warn(`[${MARKER}] ${key}: new version failed variable validation (${JSON.stringify(validation)}); template left as-is`);
    return 'skipped';
  }

  const now = new Date();
  const latest = await knex('email_template_versions').where({ template_id: template.id }).orderBy('version_number', 'desc').first();
  // No savepoint or 23505 catch: the admin draft editor (createDraftVersion) takes the same
  // email_templates row lock before it numbers a version, so a clash here is unexpected and must
  // fail the migration rather than mark it run without the new box.
  const [created] = await knex('email_template_versions').insert({
    template_id: template.id,
    version_number: (latest?.version_number || 0) + 1,
    status: 'active',
    subject: prior.subject,
    preview_text: prior.preview_text,
    blocks: JSON.stringify(next.blocks),
    text_body: prior.text_body ?? null,
    validation_snapshot: JSON.stringify({ ...validation, source: MARKER, supersedes_version: prior.version_number }),
    published_at: now,
  }).returning('*');
  const moved = await knex('email_templates')
    .where({ id: template.id, active_version_id: prior.id })
    .update({
      active_version_id: created.id,
      allowed_variables: JSON.stringify(allowed),
      optional_variables: JSON.stringify(optional),
      last_published_at: now,
      updated_at: now,
    });
  if (!moved) {
    await knex('email_template_versions').where({ id: created.id }).update({ status: 'archived', updated_at: now });
    return 'raced';
  }
  await knex('email_template_versions').where({ id: prior.id, status: 'active' }).update({ status: 'archived', updated_at: now });
  await addFixtureSample(knex, template.id, change);
  return 'published';
}

async function run(knex) {
  if (!(await knex.schema.hasTable('email_templates')) || !(await knex.schema.hasTable('email_template_versions'))) return;
  await knex.transaction(async (trx) => {
    const results = {};
    for (const change of CHANGES) results[change.key] = await publish(trx, change);
    console.log(`[${MARKER}] ${JSON.stringify(results)}`);
    if (await trx.schema.hasTable('audit_log')) {
      const { recordAuditEvent } = require('../../services/audit-log');
      await recordAuditEvent({
        actor_type: 'system',
        action: `${MARKER}:publish`,
        resource_type: 'email_template',
        resource_id: null,
        metadata: { results },
        critical: true,
        trx,
      });
    }
  });
}

exports.up = (knex) => run(knex);

exports.down = async function down() {
  // Intentionally no-op: a revert by content could erase an administrator's edit (see the header).
};

exports._private = { CHANGES, planVersion };
