'use strict';

/**
 * Concise, percentage-free Quick Move SMS templates (owner approved 2026-12-15:
 * "ok go" + "do your picks" + "add swfl").
 *
 * Seeds four NEW rows while leaving the previous rows untouched so pre-deploy
 * migrations have zero cross-version render hazard and rollback stays instant:
 *  - rain_out_moved_v4: unified one-shape move text for all weather + extra
 *    reasons (and blank custom moves), exact catalog service casing, zero rain
 *    percentages, and one clean Change time link.
 *  - rain_out_moved_day_v2: day-only (>24.25 h out) twin using Change day link.
 *  - rain_out_moved_custom_v2: custom dispatcher-authored opening line + concise
 *    move line and Change time link.
 *  - rain_out_customer_pick_v2: customer pick-a-day hand-off putting "Waves" up
 *    front with the same concise reason clause for all preset reasons.
 *
 * Idempotent (inserts only when absent so admin copy edits are never clobbered).
 * GSM-7 only (straight apostrophes, no em-dashes or non-GSM punctuation).
 * down() is a documented no-op: rows may carry admin edits and sends.
 */

const MIGRATION_ID = '20261215090000_quick_move_concise_sms_templates';
const REASON = 'Concise Quick Move SMS copy (owner 2026-12-15)';

const SMS_TEMPLATES = [
  {
    key: 'rain_out_moved_v4',
    name: 'Quick Move - Appointment Moved (Concise)',
    baseKeys: ['rain_out_moved_v3', 'rain_out_moved_v2'],
    category: 'service',
    body: 'Hi {first_name}, Waves moved your {service_type} to {new_option}{reason_clause}.{link_clause}',
    variables: ['first_name', 'service_type', 'new_option', 'reason_clause', 'link_clause'],
  },
  {
    key: 'rain_out_moved_day_v2',
    name: 'Quick Move - Appointment Moved (Day Only, Concise)',
    baseKeys: ['rain_out_moved_day_v1', 'rain_out_moved_v3'],
    category: 'service',
    body: "Hi {first_name}, Waves moved your {service_type} to {new_option}{reason_clause}. We'll text your arrival window the day before.{link_clause}",
    variables: ['first_name', 'service_type', 'new_option', 'reason_clause', 'link_clause'],
  },
  {
    key: 'rain_out_moved_custom_v2',
    name: 'Quick Move - Custom Message (Concise)',
    baseKeys: ['rain_out_moved_custom_v1', 'rain_out_moved_v3'],
    category: 'service',
    body: 'Hi {first_name}, {custom_lead}Waves moved your {service_type} to {new_option}.{link_clause}',
    variables: ['first_name', 'custom_lead', 'service_type', 'new_option', 'link_clause'],
  },
  {
    key: 'rain_out_customer_pick_v2',
    name: 'Quick Move - Customer Picks a Day (Concise)',
    baseKeys: ['rain_out_customer_pick_v1', 'rain_out_moved_custom_v1'],
    category: 'service',
    body: "Hi {first_name}, Waves needs to move your {service_type}{reason_clause}.\n\nPick a time by {pick_by}: {pick_url}\n\nOr we'll book one and text you.",
    variables: ['first_name', 'service_type', 'reason_clause', 'pick_by', 'pick_url'],
  },
];

async function findBaseMeta(knex, baseKeys) {
  let base = null;
  let directPredecessor = null;
  for (const key of baseKeys) {
    const found = await knex('sms_templates').where({ template_key: key }).first('category', 'sort_order', 'is_active');
    if (!found) continue;
    if (!directPredecessor && key === baseKeys[0]) directPredecessor = found;
    if (!base) base = found;
    if (base && directPredecessor) break;
  }
  return { base, directPredecessor };
}

async function seedSms(knex, t) {
  if (await knex('sms_templates').where({ template_key: t.key }).first('id')) return null;
  const { base, directPredecessor } = await findBaseMeta(knex, t.baseKeys);
  // Preserve an admin's kill-switch toggle on the direct predecessor so deploy
  // never reactivates a Quick Move text the office deliberately turned off.
  const isActive = directPredecessor ? directPredecessor.is_active !== false : true;
  const sortOrder = Number.isFinite(Number(base?.sort_order)) ? Number(base.sort_order) + 1 : 99;
  const [inserted] = await knex('sms_templates').insert({
    template_key: t.key,
    name: t.name,
    category: base?.category || t.category,
    body: t.body,
    variables: JSON.stringify(t.variables),
    sort_order: sortOrder,
    is_active: isActive,
  }).returning(['id', 'body', 'is_active']);
  return inserted || null;
}

async function audit(knex, id, key, after) {
  const { recordAuditEvent } = require('../../services/audit-log');
  await recordAuditEvent({
    actor_type: 'system',
    action: 'sms_template.seeded',
    resource_type: 'sms_template',
    resource_id: String(id),
    critical: true,
    trx: knex,
    metadata: {
      migration: MIGRATION_ID,
      template_key: key,
      reason: REASON,
      changes: { created: { before: null, after } },
    },
  });
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('sms_templates'))) return;
  const hasAudit = await knex.schema.hasTable('audit_log');
  await knex.transaction(async (trx) => {
    for (const t of SMS_TEMPLATES) {
      const row = await seedSms(trx, t);
      if (row && hasAudit) {
        await audit(trx, row.id, t.key, { body: t.body, is_active: row.is_active !== false });
      }
    }
  });
};

exports.down = async function down() {
  // Documented no-op: rows may carry admin edits and sends; reverting code
  // cleanly falls back to the untouched prior template keys.
};

exports._test = { SMS_TEMPLATES, MIGRATION_ID };
