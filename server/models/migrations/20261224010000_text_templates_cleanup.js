/**
 * Text template cleanup (owner 2026-12-24, "let's go ahead and do this").
 *
 * 1. Removes 30 templates that no code sends. A missing row reads as ACTIVE
 *    in isTemplateActive, so each key was checked for a render call AND for
 *    a message type that consults it; none has either. The rows that are
 *    kill switches (waveguard_upsell, health_retention_offer,
 *    billing_reminder, missed_call, seasonal_reactivation, ...) stay.
 * 2. Folds 20 categories into 8 groups. 'custom' (the only deletable
 *    category) and 'system' are left alone.
 *
 * Each removed row, as the office last saved it, and its variants are kept in
 * audit_log; down() puts them back from there. updated_at is not touched by
 * the regroup: GET /admin/sms-templates/issues reads it as "edited since".
 */
const MIGRATION = '20261224010000_text_templates_cleanup';

const REMOVED_KEYS = [
  // The retired cancellation save sequence.
  'cancellation_save_step1_price', 'cancellation_save_step1_moving',
  'cancellation_save_step1_quality', 'cancellation_save_step1_default',
  'cancellation_save_step2_price', 'cancellation_save_step2_moving',
  'cancellation_save_step2_quality', 'cancellation_save_step2_default',
  'cancellation_save_step3', 'cancellation_save_accepted_offer',
  'cancellation_save_callback_requested', 'cancellation_save_cancelled',
  // Owned by the invoice follow-up ladder and the pre-visit balance reminder.
  'late_payment_7d', 'late_payment_14d', 'late_payment_30d', 'late_payment_60d', 'late_payment_90d',
  'balance_reminder_gentle', 'balance_reminder_firm', 'balance_reminder_urgent',
  // Replaced by the concise Quick Move texts (v2 / v4).
  'rain_out_moved_v3', 'rain_out_moved_custom_v1', 'rain_out_customer_pick_v1', 'rain_out_moved_day_v1',
  // Feature removed or text replaced.
  'auto_new_appointment', 'auto_service_renewal', 'dropped_call_address_request',
  'estimate_followup_deposit', 'plan_hold_resume_reminder', 'service_complete_annual_prepay_first_charge',
];

const GROUP_BY_CATEGORY = {
  appointment: 'appointments', requests: 'appointments', notifications: 'appointments',
  'service-reports': 'visits', onboarding: 'visits',
  invoices: 'billing', autopay: 'billing', 'late-payments': 'billing',
  cancellations: 'plans', automations: 'plans', retention: 'plans',
  referrals: 'marketing', reviews: 'marketing',
  recruiting: 'hiring',
};
// Keys whose old category does not say where they belong ('service' held a bit of everything).
const GROUP_BY_KEY = [
  [/^(missed_call|outbound_voicemail)_/, 'leads'],
  [/^(appointment|reminder|rain_out)_/, 'appointments'],
  [/^(lawn_watering|service_complete)_/, 'visits'],
  [/^auto_new_recurring$/, 'plans'],
  [/^(upsell_|seasonal_reactivation$)/, 'marketing'],
];

function groupFor({ template_key: key, category }) {
  if (category === 'custom' || category === 'system') return category;
  const byKey = GROUP_BY_KEY.find(([pattern]) => pattern.test(key));
  return byKey ? byKey[1] : GROUP_BY_CATEGORY[category] || category;
}

function record(trx, action, resourceId, metadata) {
  const { recordAuditEvent } = require('../../services/audit-log');
  return recordAuditEvent({
    actor_type: 'system', action, resource_type: 'sms_templates', resource_id: resourceId,
    metadata: { migration: MIGRATION, ...metadata }, critical: true, trx,
  });
}

async function removeUnused(knex, hasVariants) {
  const rows = await knex('sms_templates').whereIn('template_key', REMOVED_KEYS);
  for (const row of rows) {
    const variants = hasVariants ? await knex('sms_template_variants').where({ template_key: row.template_key }) : [];
    await record(knex, 'sms_template.removed', String(row.id), { template_key: row.template_key, row, variants });
  }
  if (hasVariants) await knex('sms_template_variants').whereIn('template_key', REMOVED_KEYS).del();
  await knex('sms_templates').whereIn('template_key', REMOVED_KEYS).del();
}

async function regroup(knex) {
  const rows = await knex('sms_templates').select('id', 'template_key', 'category');
  const moved = rows.filter((row) => groupFor(row) !== row.category);
  if (!moved.length) return;
  for (const row of moved) await knex('sms_templates').where({ id: row.id }).update({ category: groupFor(row) });
  await record(knex, 'sms_template.regrouped', null, {
    before: Object.fromEntries(moved.map((row) => [row.template_key, row.category])),
  });
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('sms_templates')) || !(await knex.schema.hasTable('audit_log'))) return;
  await removeUnused(knex, await knex.schema.hasTable('sms_template_variants'));
  await regroup(knex);
};

const toColumns = (row) => Object.fromEntries(Object.entries(row)
  .map(([key, value]) => [key, value && typeof value === 'object' ? JSON.stringify(value) : value]));

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('sms_templates')) || !(await knex.schema.hasTable('audit_log'))) return;
  const saved = (action) => knex('audit_log').where({ action })
    .whereRaw("metadata->>'migration' = ?", [MIGRATION]).orderBy('created_at', 'desc').select('metadata');
  for (const { metadata } of await saved('sms_template.removed')) {
    if (await knex('sms_templates').where({ template_key: metadata.template_key }).first('id')) continue;
    await knex('sms_templates').insert(toColumns(metadata.row));
    for (const variant of metadata.variants) await knex('sms_template_variants').insert(toColumns(variant));
  }
  const [regrouped] = await saved('sms_template.regrouped');
  for (const [key, category] of Object.entries(regrouped?.metadata.before || {})) {
    await knex('sms_templates').where({ template_key: key }).update({ category });
  }
  await record(knex, 'sms_template.cleanup_rolled_back', null, {});
};

exports._test = { REMOVED_KEYS, groupFor };
