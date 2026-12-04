'use strict';

/**
 * REMOVE PRICES FROM ALL OPEN-ESTIMATE EMAILS & ADD NON-PRICE SCOPE ROW
 * (owner ruling 2026-12-03: "no remove price from all" + "ok do all").
 *
 * Publishes ONE new active version each for all 8 open-estimate templates that
 * carry `{{price_summary}}` / `{{estimate_average_note}}`:
 *   Delivery (also gain optional `{ label: 'Scope', value: '{{scope_summary}}' }`):
 *     - estimate.delivery         (also "fits your home" -> "fits your property")
 *     - estimate.updated_delivery (also "fits your home" -> "fits your property")
 *     - estimate.proposal_delivery
 *   Follow-ups & notices:
 *     - estimate.unviewed_followup
 *     - estimate.viewed_followup
 *     - estimate.followup_final
 *     - estimate.expiring_notice
 *     - estimate.extension_notice
 *
 * Untouched: `estimate.deposit_abandoned` (failed-checkout recovery keeps its
 * deposit amount), `estimate.engage_*` (already carry zero prices/$), online
 * estimate page and PDF (keep monthly average & full pricing breakdown).
 *
 * Removes `price_summary` and `estimate_average_note` from allowed, optional,
 * and required variable lists so stale drafts cannot reintroduce prices.
 * Data only, no schema.
 */

const MIGRATION = '20261204033000';
const MARKER = `migration:${MIGRATION}`;
const AUDIT_PUBLISH_ACTION = `${MARKER}:publish`;
const AUDIT_REVERT_ACTION = `${MARKER}:revert`;

const REMOVED_VARIABLES = ['price_summary', 'estimate_average_note'];
const SCOPE_VARIABLE = 'scope_summary';
const SCOPE_FIXTURE_SAMPLE = 'Quarterly exterior barrier · 4 visits/yr';

const DELIVERY_KEYS = new Set([
  'estimate.delivery',
  'estimate.updated_delivery',
  'estimate.proposal_delivery',
]);
const HOME_NEUTRAL_KEYS = new Set([
  'estimate.delivery',
  'estimate.updated_delivery',
]);

const TARGET_KEYS = [
  'estimate.delivery',
  'estimate.updated_delivery',
  'estimate.proposal_delivery',
  'estimate.unviewed_followup',
  'estimate.viewed_followup',
  'estimate.followup_final',
  'estimate.expiring_notice',
  'estimate.extension_notice',
];

const PRICE_TOKEN_TEST_RE = /\{\{\s*(?:price_summary|estimate_average_note)\s*\}\}/;
const PRICE_TOKEN_REPLACE_RE = /\{\{\s*(?:price_summary|estimate_average_note)\s*\}\}/g;
const SCOPE_TOKEN_RE = /\{\{\s*scope_summary\s*\}\}/;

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

function stripPriceTokens(text) {
  return String(text || '').replace(PRICE_TOKEN_REPLACE_RE, '').replace(/\s{2,}/g, ' ').trim();
}

function transformBlocks(key, rawBlocks) {
  const addScope = DELIVERY_KEYS.has(key);
  const neutralizeHome = HOME_NEUTRAL_KEYS.has(key);
  const alreadyHasScope = SCOPE_TOKEN_RE.test(JSON.stringify(rawBlocks));
  let scopeInserted = alreadyHasScope;

  const next = [];
  for (const rawBlock of rawBlocks) {
    if (!rawBlock || typeof rawBlock !== 'object') continue;
    const block = { ...rawBlock };
    if (block.type === 'details' && Array.isArray(block.rows)) {
      let rows = block.rows
        .map((row) => ({
          label: String(row?.label || ''),
          value: String(row?.value || ''),
        }))
        .filter((row) => !PRICE_TOKEN_TEST_RE.test(row.value));
      if (addScope && !scopeInserted) {
        const hasTargetRow = rows.some((r) => /property_address|service_summary/.test(r.value));
        if (hasTargetRow) {
          const propIdx = rows.findIndex((r) => /property_address/.test(r.value));
          const insertAt = propIdx >= 0 ? propIdx + 1 : rows.length;
          rows.splice(insertAt, 0, { label: 'Scope', value: `{{${SCOPE_VARIABLE}}}` });
          scopeInserted = true;
        }
      }
      if (rows.length === 0) continue;
      block.rows = rows;
      next.push(block);
      continue;
    }

    if (typeof block.content === 'string') {
      let content = stripPriceTokens(block.content);
      if (neutralizeHome) {
        content = content.replace(/\bfits your home\b/g, 'fits your property');
      }
      if (!content) continue;
      block.content = content;
    }
    next.push(block);
  }

  return next;
}

function planTemplateVersion(key, prior) {
  const blocks = json(prior?.blocks, null);
  if (!Array.isArray(blocks)) return { outcome: 'skipped', note: 'active blocks unreadable' };
  if (prior.text_body != null && String(prior.text_body).trim()) {
    return { outcome: 'skipped', note: 'custom plain-text body present' };
  }

  const nextBlocks = transformBlocks(key, blocks);
  const blockSerialized = JSON.stringify(nextBlocks);
  if (PRICE_TOKEN_TEST_RE.test(blockSerialized)) {
    return { outcome: 'skipped', note: 'price token remained after transform' };
  }

  const subject = stripPriceTokens(prior.subject || '');
  const previewText = stripPriceTokens(prior.preview_text || '');
  const unchanged = JSON.stringify(blocks) === blockSerialized
    && subject === String(prior.subject || '')
    && previewText === String(prior.preview_text || '');

  if (unchanged) return { outcome: 'already' };
  return { outcome: 'changed', subject, previewText, blocks: nextBlocks };
}

async function planFixtureUpdates(knex, templateId, key) {
  if (!(await knex.schema.hasTable('email_template_fixtures'))) return { changes: [], updates: [] };
  const fixtures = await knex('email_template_fixtures')
    .where({ template_id: templateId })
    .orderBy('id', 'asc')
    .forUpdate();
  const changes = [];
  const updates = [];
  for (const fixture of fixtures) {
    const payload = json(fixture.payload, {});
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) continue;
    const next = { ...payload };
    const removed = {};
    let changed = false;
    for (const keyName of REMOVED_VARIABLES) {
      if (Object.hasOwn(next, keyName)) {
        removed[keyName] = next[keyName];
        delete next[keyName];
        changed = true;
      }
    }
    let addedScope = false;
    if (DELIVERY_KEYS.has(key) && next[SCOPE_VARIABLE] === undefined) {
      next[SCOPE_VARIABLE] = SCOPE_FIXTURE_SAMPLE;
      addedScope = true;
      changed = true;
    }
    if (changed) {
      changes.push({ id: fixture.id, removed, added_scope: addedScope });
      updates.push({ id: fixture.id, payload: next });
    }
  }
  return { changes, updates };
}

async function applyFixtureUpdates(knex, updates) {
  if (!updates?.length || !(await knex.schema.hasTable('email_template_fixtures'))) return;
  const now = new Date();
  for (const entry of updates) {
    await knex('email_template_fixtures')
      .where({ id: entry.id })
      .update({ payload: JSON.stringify(entry.payload), updated_at: now });
  }
}

async function revertFixtureChanges(knex, changes) {
  if (!Array.isArray(changes) || !changes.length || !(await knex.schema.hasTable('email_template_fixtures'))) return;
  const ordered = [...changes]
    .filter((entry) => entry && entry.id != null)
    .sort((a, b) => Number(a.id) - Number(b.id));
  const ids = [...new Set(ordered.map((entry) => entry.id))];
  if (!ids.length) return;
  const rows = await knex('email_template_fixtures')
    .whereIn('id', ids)
    .orderBy('id', 'asc')
    .forUpdate();
  const byId = new Map(rows.map((row) => [row.id, row]));
  const now = new Date();
  for (const entry of ordered) {
    const row = byId.get(entry.id);
    if (!row) continue;
    const current = json(row.payload, null);
    if (!current || typeof current !== 'object' || Array.isArray(current)) continue;
    const reverted = { ...current };
    let modified = false;
    if (entry.added_scope === true && reverted[SCOPE_VARIABLE] === SCOPE_FIXTURE_SAMPLE) {
      delete reverted[SCOPE_VARIABLE];
      modified = true;
    }
    for (const [keyName, val] of Object.entries(entry.removed || {})) {
      if (!Object.hasOwn(reverted, keyName)) {
        reverted[keyName] = val;
        modified = true;
      }
    }
    if (modified) {
      await knex('email_template_fixtures')
        .where({ id: entry.id })
        .update({ payload: JSON.stringify(reverted), updated_at: now });
    }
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

async function publishTemplate(knex, key) {
  const template = await knex('email_templates').where({ template_key: key }).forUpdate().first();
  if (!template?.active_version_id) return 'missing';
  const prior = await knex('email_template_versions').where({ id: template.active_version_id }).first();
  if (!prior) return 'missing';

  const prevAllowed = json(template.allowed_variables, []);
  const prevRequired = json(template.required_variables, []);
  const prevOptional = json(template.optional_variables, []);

  const removedSet = new Set(REMOVED_VARIABLES);
  let allowed = prevAllowed.filter((v) => !removedSet.has(v));
  let required = prevRequired.filter((v) => !removedSet.has(v));
  let optional = prevOptional.filter((v) => !removedSet.has(v));

  if (DELIVERY_KEYS.has(key)) {
    if (allowed.length) allowed = unique([...allowed, SCOPE_VARIABLE]);
    optional = unique([...optional, SCOPE_VARIABLE]).filter((v) => !required.includes(v));
  }

  const varsChanged = JSON.stringify(prevAllowed) !== JSON.stringify(allowed)
    || JSON.stringify(prevRequired) !== JSON.stringify(required)
    || JSON.stringify(prevOptional) !== JSON.stringify(optional);

  const next = planTemplateVersion(key, prior);
  if (next.outcome === 'skipped') {
    console.warn(`[${MARKER}] ${key}: ${next.note}; template left as-is`);
    return 'skipped';
  }
  const fixturePlan = await planFixtureUpdates(knex, template.id, key);
  if (next.outcome === 'already' && !varsChanged && fixturePlan.updates.length === 0) {
    return 'already';
  }

  const targetSubject = next.outcome === 'changed' ? next.subject : prior.subject;
  const targetPreviewText = next.outcome === 'changed' ? next.previewText : prior.preview_text;
  const targetBlocks = next.outcome === 'changed' ? next.blocks : json(prior.blocks, []);
  const targetTextBody = next.outcome === 'changed' ? null : prior.text_body;

  const { validationFor } = require('../../services/email-template-library');
  const validation = validationFor(
    { ...template, allowed_variables: allowed, required_variables: required },
    { ...prior, subject: targetSubject, preview_text: targetPreviewText, blocks: targetBlocks, text_body: targetTextBody },
  );
  if (!validation.ok) {
    console.warn(`[${MARKER}] ${key}: new version failed variable validation (${JSON.stringify(validation)}); template left as-is`);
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
    subject: targetSubject,
    preview_text: targetPreviewText,
    blocks: JSON.stringify(targetBlocks),
    text_body: targetTextBody,
    validation_snapshot: JSON.stringify({
      ...validation,
      source: MARKER,
      migration: MIGRATION,
      prior_version_id: prior.id,
      supersedes_version: prior.version_number,
      prior_allowed: prevAllowed,
      prior_required: prevRequired,
      prior_optional: prevOptional,
      fixture_changes: fixturePlan.changes,
    }),
    published_at: now,
  });
  if (!created) {
    console.warn(`[${MARKER}] ${key}: version number taken by concurrent draft; template left as-is`);
    return 'raced';
  }

  const moved = await knex('email_templates')
    .where({ id: template.id, active_version_id: prior.id })
    .update({
      active_version_id: created.id,
      allowed_variables: JSON.stringify(allowed),
      required_variables: JSON.stringify(required),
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
  await applyFixtureUpdates(knex, fixturePlan.updates);
  return 'published';
}

async function revertTemplate(knex, key) {
  const template = await knex('email_templates').where({ template_key: key }).forUpdate().first();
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

  const now = new Date();
  const patch = { active_version_id: prior.id, updated_at: now };
  if (Array.isArray(snap.prior_allowed)) patch.allowed_variables = JSON.stringify(snap.prior_allowed);
  if (Array.isArray(snap.prior_required)) patch.required_variables = JSON.stringify(snap.prior_required);
  if (Array.isArray(snap.prior_optional)) patch.optional_variables = JSON.stringify(snap.prior_optional);

  const moved = await knex('email_templates')
    .where({ id: template.id, active_version_id: current.id })
    .update(patch);
  if (!moved) return 'raced';

  await knex('email_template_versions').where({ id: prior.id }).update({ status: 'active', updated_at: now });
  await knex('email_template_versions').where({ id: current.id, status: 'active' }).update({ status: 'archived', updated_at: now });
  await revertFixtureChanges(knex, snap.fixture_changes);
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
    const templates = {};
    if ((await trx.schema.hasTable('email_templates')) && (await trx.schema.hasTable('email_template_versions'))) {
      for (const key of TARGET_KEYS) {
        templates[key] = await publishTemplate(trx, key);
      }
    }
    console.log(`[${MARKER}] templates=${JSON.stringify(templates)}`);
    await maybeRecordAudit(trx, AUDIT_PUBLISH_ACTION, { templates });
  });
};

exports.down = async function down(knex) {
  await knex.transaction(async (trx) => {
    const templates = {};
    if ((await trx.schema.hasTable('email_templates')) && (await trx.schema.hasTable('email_template_versions'))) {
      for (const key of TARGET_KEYS) {
        templates[key] = await revertTemplate(trx, key);
      }
    }
    console.log(`[${MARKER}] down: templates=${JSON.stringify(templates)}`);
    await maybeRecordAudit(trx, AUDIT_REVERT_ACTION, { templates });
  });
};

exports._private = {
  MIGRATION,
  MARKER,
  AUDIT_PUBLISH_ACTION,
  AUDIT_REVERT_ACTION,
  TARGET_KEYS,
  DELIVERY_KEYS,
  REMOVED_VARIABLES,
  SCOPE_VARIABLE,
  SCOPE_FIXTURE_SAMPLE,
  transformBlocks,
  planTemplateVersion,
  planFixtureUpdates,
  revertFixtureChanges,
  publishTemplate,
  revertTemplate,
};
