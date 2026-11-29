'use strict';

/**
 * ESTIMATE FOLLOW-UP 2.0 — DECISIONS 2 & 3 (owner approved 2026-11-29:
 * "do these 2, 3" + "wording ok"). Data only, no schema.
 *
 * Part A (Decision 2 — non-termite residential categories):
 *   Widens `estimate_followup_rules.params->'eligibleCategories'` on the 7
 *   engagement rules from `["pest","lawn"]` to
 *   `["pest","lawn","mosquito","tree_shrub","palm_injection","rodent"]`.
 *   Guarded by exact JSONB match so any admin-customized category list stays
 *   untouched. Termite, commercial, and unknown remain excluded.
 *
 * Part B (Decision 3 — Day-3 quiet & Expiring wording + `?action=not-ready` link):
 *   Publishes ONE new active version each for `estimate.engage_gone_quiet` and
 *   `estimate.engage_expiring`, derived from the CURRENT active version in DB
 *   so every existing block (#8296 Waves app block, report-tour videos, Property
 *   detail row, consultation-offer link, PDF note, FAQ, Waves signature) survives
 *   untouched:
 *     - Updates subject + opening paragraph only when still at their seeded values.
 *     - Inserts a `variant: 'link'` CTA block pointing to `estimate_not_ready_url`
 *       directly after the primary CTA (and its immediately-following PDF note,
 *       if present). `email-template-library.js` drops a `cta` block when its
 *       `url_variable` is blank, so sends without the variable render cleanly.
 *     - Adds `estimate_not_ready_url` to `allowed_variables` + `optional_variables`
 *       (NEVER `required_variables`) and populates default preview fixtures.
 *
 * Publish mechanics match 20260926010000 / 20261124170200: row lock (`forUpdate`),
 * savepoint for version_number collisions, CAS on `active_version_id`, archive
 * only the replaced version, audit_log entry (action <= 96 chars).
 *
 * down(): cleanly reverses Part A (only rules still at NEW_CATEGORIES) and
 * Part B (only templates whose active version is STILL the one published by
 * this migration — admin edits or later migrations are never overwritten).
 */

const MIGRATION = '20261129020000';
const MARKER = `migration:${MIGRATION}`;
const AUDIT_PUBLISH_ACTION = `${MARKER}:publish`;
const AUDIT_REVERT_ACTION = `${MARKER}:revert`;

const OLD_CATEGORIES = ['pest', 'lawn'];
const NEW_CATEGORIES = ['pest', 'lawn', 'mosquito', 'tree_shrub', 'palm_injection', 'rodent'];
const RULE_KEYS = [
  'delivery_unopened_24h',
  'return_visit_hot',
  'multi_view_high_intent',
  'dark_then_return',
  'viewed_gone_quiet_72h',
  'expiring_engaged',
  'expiring_never_viewed',
];

const NEW_VARIABLE = 'estimate_not_ready_url';
const NOT_READY_FIXTURE_URL = 'https://portal.wavespestcontrol.com/estimate/example-token?action=not-ready';
const PDF_NOTE_TOKEN = '{{estimate_pdf_note}}';

const TEMPLATE_PLANS = [
  {
    key: 'estimate.engage_gone_quiet',
    subjectsBefore: [
      'One question about your Waves estimate',
      'Any questions about your Waves estimate?',
    ],
    subjectAfter: 'Quick question on your {{service_label}} quote',
    openingBefore: 'Hi {{first_name}}, just checking in on your {{service_label}} estimate — no rush at all.',
    openingAfter: 'Hi {{first_name}}, we saw you took a look at your {{service_label}} quote. Most homeowners have one quick question before picking a start day:',
    notReadyBlock: {
      type: 'cta',
      variant: 'link',
      label: 'Need a change or still deciding?',
      url_variable: NEW_VARIABLE,
    },
  },
  {
    key: 'estimate.engage_expiring',
    subjectsBefore: [
      'Heads up — your estimate expires soon',
    ],
    subjectAfter: 'Should I close out your {{service_label}} estimate, {{first_name}}?',
    openingBefore: 'Hi {{first_name}}, a quick heads up: your {{service_label}} estimate expires on {{expires_date}}. Until then, your pricing is locked in.',
    openingAfter: 'Hi {{first_name}}, your {{service_label}} quote expires on {{expires_date}}. Should we close your file out, or are you still looking to get this handled?',
    notReadyBlock: {
      type: 'cta',
      variant: 'link',
      label: 'Need more time or want a change?',
      url_variable: NEW_VARIABLE,
    },
  },
];

function json(value, fallback) {
  if (value == null) return fallback;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return fallback; }
  }
  return value;
}

function unique(list) {
  return [...new Set(list)];
}

function hasNotReadyLink(blocks) {
  return blocks.some((b) => b?.type === 'cta' && b.url_variable === NEW_VARIABLE);
}

function hasOpeningParagraph(blocks, content) {
  return blocks.some((b) => b?.type === 'paragraph' && b.content === content);
}

function primaryCtaIndex(blocks) {
  return blocks.findIndex((b) => b?.type === 'cta' && b.variant !== 'link');
}

function planTemplateVersion(plan, prior) {
  const blocks = json(prior?.blocks, null);
  if (!Array.isArray(blocks)) return { outcome: 'skipped', note: 'active blocks unreadable' };
  if (prior.subject === plan.subjectAfter
    && hasOpeningParagraph(blocks, plan.openingAfter)
    && hasNotReadyLink(blocks)) {
    return { outcome: 'already' };
  }
  if (prior.text_body != null && String(prior.text_body).trim()) {
    return { outcome: 'skipped', note: 'custom plain-text body present' };
  }
  if (!plan.subjectsBefore.includes(prior.subject)) {
    return { outcome: 'skipped', note: 'subject edited since seeding' };
  }
  const openingIdx = blocks.findIndex((b) => b?.type === 'paragraph' && b.content === plan.openingBefore);
  if (openingIdx < 0) {
    return { outcome: 'skipped', note: 'opening paragraph edited since seeding' };
  }
  const ctaIdx = primaryCtaIndex(blocks);
  if (ctaIdx < 0) {
    return { outcome: 'skipped', note: 'primary CTA block not found' };
  }

  const nextBlocks = blocks.map((b) => ({ ...b }));
  nextBlocks[openingIdx] = { ...nextBlocks[openingIdx], content: plan.openingAfter };
  if (!hasNotReadyLink(nextBlocks)) {
    const hasPdfAfterCta = nextBlocks[ctaIdx + 1]?.content === PDF_NOTE_TOKEN;
    const insertAt = hasPdfAfterCta ? ctaIdx + 2 : ctaIdx + 1;
    nextBlocks.splice(insertAt, 0, { ...plan.notReadyBlock });
  }

  return { outcome: 'changed', subject: plan.subjectAfter, blocks: nextBlocks };
}

async function updateRuleCategories(knex, fromCategories, toCategories) {
  if (!(await knex.schema.hasTable('estimate_followup_rules'))) return 0;
  const fromJson = JSON.stringify(fromCategories);
  const patchJson = JSON.stringify({ eligibleCategories: toCategories });
  const updated = await knex('estimate_followup_rules')
    .whereIn('rule_key', RULE_KEYS)
    .whereRaw("params->'eligibleCategories' = ?::jsonb", [fromJson])
    .update({
      params: knex.raw('params || ?::jsonb', [patchJson]),
      updated_at: new Date(),
    });
  return Number(updated) || 0;
}

async function addFixtureVariable(knex, templateId) {
  if (!(await knex.schema.hasTable('email_template_fixtures'))) return;
  const fixtures = await knex('email_template_fixtures').where({ template_id: templateId });
  for (const fixture of fixtures) {
    const payload = json(fixture.payload, {});
    if (payload[NEW_VARIABLE] !== undefined) continue;
    const next = { ...payload, [NEW_VARIABLE]: NOT_READY_FIXTURE_URL };
    await knex('email_template_fixtures')
      .where({ id: fixture.id })
      .update({ payload: JSON.stringify(next), updated_at: new Date() });
  }
}

async function removeFixtureVariable(knex, templateId) {
  if (!(await knex.schema.hasTable('email_template_fixtures'))) return;
  const fixtures = await knex('email_template_fixtures').where({ template_id: templateId });
  for (const fixture of fixtures) {
    const payload = json(fixture.payload, {});
    if (payload[NEW_VARIABLE] !== NOT_READY_FIXTURE_URL) continue;
    const next = { ...payload };
    delete next[NEW_VARIABLE];
    await knex('email_template_fixtures')
      .where({ id: fixture.id })
      .update({ payload: JSON.stringify(next), updated_at: new Date() });
  }
}

async function insertVersionWithSavepoint(knex, row) {
  try {
    return await knex.transaction(async (sp) => {
      const [created] = await sp('email_template_versions').insert(row).returning('*');
      return created;
    });
  } catch (err) {
    if (err?.code === '23505') return null;
    throw err;
  }
}

async function publishTemplatePlan(knex, plan) {
  const template = await knex('email_templates').where({ template_key: plan.key }).forUpdate().first();
  if (!template?.active_version_id) return 'missing';
  const prior = await knex('email_template_versions').where({ id: template.active_version_id }).first();
  if (!prior) return 'missing';

  const next = planTemplateVersion(plan, prior);
  if (next.outcome === 'already') return 'already';
  if (next.outcome === 'skipped') {
    console.warn(`[${MARKER}] ${plan.key}: ${next.note}; template left as-is`);
    return 'skipped';
  }

  const prevAllowed = json(template.allowed_variables, []);
  const prevRequired = json(template.required_variables, []);
  const prevOptional = json(template.optional_variables, []);
  const allowed = prevAllowed.length ? unique([...prevAllowed, NEW_VARIABLE]) : [];
  const optional = unique([...prevOptional, NEW_VARIABLE]).filter((v) => !prevRequired.includes(v));

  const { validationFor } = require('../../services/email-template-library');
  const validation = validationFor(
    { ...template, allowed_variables: allowed, required_variables: prevRequired },
    { ...prior, subject: next.subject, blocks: next.blocks },
  );
  if (!validation.ok) {
    console.warn(`[${MARKER}] ${plan.key}: new version failed variable validation (${JSON.stringify(validation)}); template left as-is`);
    return 'skipped';
  }

  const now = new Date();
  const latest = await knex('email_template_versions')
    .where({ template_id: template.id })
    .orderBy('version_number', 'desc')
    .first();

  const created = await insertVersionWithSavepoint(knex, {
    template_id: template.id,
    version_number: Number(latest?.version_number || 0) + 1,
    status: 'active',
    subject: next.subject,
    preview_text: prior.preview_text,
    blocks: JSON.stringify(next.blocks),
    text_body: null,
    validation_snapshot: JSON.stringify({
      ...validation,
      source: MARKER,
      migration: MIGRATION,
      prior_version_id: prior.id,
      supersedes_version: prior.version_number,
      added_allowed: prevAllowed.length > 0 && !prevAllowed.includes(NEW_VARIABLE),
      added_optional: !prevOptional.includes(NEW_VARIABLE) && !prevRequired.includes(NEW_VARIABLE),
    }),
    published_at: now,
  });
  if (!created) {
    console.warn(`[${MARKER}] ${plan.key}: version number taken by a concurrent draft; template left as-is`);
    return 'raced';
  }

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

  await knex('email_template_versions')
    .where({ id: prior.id, status: 'active' })
    .update({ status: 'archived', updated_at: now });
  await addFixtureVariable(knex, template.id);
  return 'published';
}

async function otherDraftReferencesVariable(knex, templateId, excludeVersionId) {
  const drafts = await knex('email_template_versions')
    .where({ template_id: templateId, status: 'draft' });
  return drafts.some((d) => d.id !== excludeVersionId
    && JSON.stringify([d.subject, d.preview_text, d.blocks, d.text_body]).includes(NEW_VARIABLE));
}

async function revertTemplatePlan(knex, plan) {
  const template = await knex('email_templates').where({ template_key: plan.key }).forUpdate().first();
  if (!template?.active_version_id) return 'missing';
  const current = await knex('email_template_versions')
    .where({ id: template.active_version_id, template_id: template.id })
    .first();
  if (!current) return 'missing';

  const snap = json(current.validation_snapshot, {});
  if (snap?.source !== MARKER || !snap.prior_version_id) return 'skipped';

  const prior = await knex('email_template_versions')
    .where({ id: snap.prior_version_id, template_id: template.id })
    .first();
  if (!prior) return 'skipped';

  const keepVar = await otherDraftReferencesVariable(knex, template.id, current.id);
  const patch = { active_version_id: prior.id, updated_at: new Date() };
  if (snap.added_allowed && !keepVar) {
    patch.allowed_variables = JSON.stringify(json(template.allowed_variables, []).filter((v) => v !== NEW_VARIABLE));
  }
  if (snap.added_optional && !keepVar) {
    patch.optional_variables = JSON.stringify(json(template.optional_variables, []).filter((v) => v !== NEW_VARIABLE));
  }

  const moved = await knex('email_templates')
    .where({ id: template.id, active_version_id: current.id })
    .update(patch);
  if (!moved) return 'raced';

  const now = new Date();
  await knex('email_template_versions').where({ id: prior.id }).update({ status: 'active', updated_at: now });
  await knex('email_template_versions').where({ id: current.id, status: 'active' }).update({ status: 'archived', updated_at: now });
  if (!keepVar) await removeFixtureVariable(knex, template.id);
  return 'reverted';
}

async function maybeRecordAudit(trx, action, metadata) {
  if (!(await trx.schema.hasTable('audit_log'))) return;
  const { recordAuditEvent } = require('../../services/audit-log');
  await recordAuditEvent({
    actor_type: 'system',
    action,
    resource_type: 'email_template',
    resource_id: null,
    metadata,
    critical: true,
    trx,
  });
}

exports.up = async function up(knex) {
  await knex.transaction(async (trx) => {
    const rulesUpdated = await updateRuleCategories(trx, OLD_CATEGORIES, NEW_CATEGORIES);
    const templates = {};
    if ((await trx.schema.hasTable('email_templates')) && (await trx.schema.hasTable('email_template_versions'))) {
      for (const plan of TEMPLATE_PLANS) {
        templates[plan.key] = await publishTemplatePlan(trx, plan);
      }
    }
    console.log(`[${MARKER}] rules_updated=${rulesUpdated}; templates=${JSON.stringify(templates)}`);
    await maybeRecordAudit(trx, AUDIT_PUBLISH_ACTION, { rulesUpdated, templates });
  });
};

exports.down = async function down(knex) {
  await knex.transaction(async (trx) => {
    const rulesReverted = await updateRuleCategories(trx, NEW_CATEGORIES, OLD_CATEGORIES);
    const templates = {};
    if ((await trx.schema.hasTable('email_templates')) && (await trx.schema.hasTable('email_template_versions'))) {
      for (const plan of TEMPLATE_PLANS) {
        templates[plan.key] = await revertTemplatePlan(trx, plan);
      }
    }
    console.log(`[${MARKER}] down: rules_reverted=${rulesReverted}; templates=${JSON.stringify(templates)}`);
    await maybeRecordAudit(trx, AUDIT_REVERT_ACTION, { rulesReverted, templates });
  });
};

exports._private = {
  MIGRATION,
  MARKER,
  AUDIT_PUBLISH_ACTION,
  AUDIT_REVERT_ACTION,
  OLD_CATEGORIES,
  NEW_CATEGORIES,
  RULE_KEYS,
  NEW_VARIABLE,
  NOT_READY_FIXTURE_URL,
  TEMPLATE_PLANS,
  planTemplateVersion,
  updateRuleCategories,
  publishTemplatePlan,
  revertTemplatePlan,
};
