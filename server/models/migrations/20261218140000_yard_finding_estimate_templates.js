'use strict';

// Yard-finding follow-up estimate templates (owner 2026-12-18 "ok go" -> "build web+pdf, 9am pilot";
// dark behind GATE_FIELD_FINDING_ESTIMATE_PHOTOS). Idempotent data-only seed; down() is a documented no-op.
const MIGRATION_ID = '20261218140000_yard_finding_estimate_templates';
const MARKER = 'migration:20261218140000';
const REASON = 'Complete Service yard-finding estimate follow-up templates (owner 2026-12-18, GATE_FIELD_FINDING_ESTIMATE_PHOTOS)';
const SMS_TEMPLATES = Object.freeze([
  { template_key: 'estimate_sent_yard_finding', name: 'Estimate Sent (Yard Finding, No Photo)', sort_order: 22, body: "Hi {first_name}, it's Waves. During your visit {visit_day_phrase}, we spotted {finding_phrase} and put together a quick quote: {estimate_url}\n\nReply STOP to opt out.", description: 'Yard-finding quote without an approved photo (GATE_FIELD_FINDING_ESTIMATE_PHOTOS).', variables: ['first_name', 'visit_day_phrase', 'finding_phrase', 'estimate_url'] },
  { template_key: 'estimate_sent_yard_finding_photo', name: 'Estimate Sent (Yard Finding, With Photo)', sort_order: 23, body: "Hi {first_name}, it's Waves. During your visit {visit_day_phrase}, we spotted {finding_phrase} and shared a photo and quick quote: {estimate_url}\n\nReply STOP to opt out.", description: 'Yard-finding quote with an approved photo embedded (GATE_FIELD_FINDING_ESTIMATE_PHOTOS).', variables: ['first_name', 'visit_day_phrase', 'finding_phrase', 'estimate_url'] },
]);
const EMAIL_KEY = 'estimate.yard_finding_delivery';
const EMAIL_SUBJECT = 'Follow-up quote from your Waves visit';
const EMAIL_PREVIEW = 'Review the quick quote from your recent visit and pick your next step.';
const EMAIL_BLOCKS = Object.freeze([
  { type: 'paragraph', content: 'Hi {{first_name}}, during your visit {{visit_day_phrase}}, our technician spotted {{yard_finding_summary}} and put together a quick quote for you.' },
  { type: 'paragraph', content: '{{yard_finding_photo_note}}' },
  { type: 'details', rows: [{ label: 'Service', value: '{{service_summary}}' }, { label: 'Property', value: '{{property_address}}' }] },
  { type: 'paragraph', content: '{{next_step_summary}}' },
  { type: 'cta', label: 'View estimate', url_variable: 'estimate_url' },
  { type: 'paragraph', content: '{{estimate_pdf_note}}' },
  { type: 'small_note', content: 'Questions or want to hold off for now? Reply here and our team will help.' },
]);
const TEMPLATE_COLUMNS = ['audience', 'message_priority', 'content_sensitivity', 'layout_wrapper_id', 'from_name', 'from_email', 'reply_to', 'default_cta_label', 'default_cta_url_variable'];
const EXTRA_EMAIL_VARS = ['visit_day_phrase', 'yard_finding_summary', 'yard_finding_photo_note'];
const json = (v, fb) => (v == null ? fb : (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return fb; } })() : v));

async function seedSmsTemplates(knex) {
  if (!(await knex.schema.hasTable('sms_templates'))) return [];
  const hasInternal = await knex.schema.hasColumn('sms_templates', 'is_internal');
  const seeded = [];
  for (const s of SMS_TEMPLATES) {
    if (await knex('sms_templates').where({ template_key: s.template_key }).first('id')) continue;
    const [row] = await knex('sms_templates').insert({ ...s, category: 'estimates', variables: JSON.stringify(s.variables), is_active: true, ...(hasInternal ? { is_internal: false } : {}) }).returning('*');
    if (row) seeded.push(row);
  }
  return seeded;
}
async function seedEmailTemplate(knex) {
  if (!(await knex.schema.hasTable('email_templates')) || !(await knex.schema.hasTable('email_template_versions'))) return null;
  if (await knex('email_templates').where({ template_key: EMAIL_KEY }).first('id')) return null;
  const source = await knex('email_templates').where({ template_key: 'estimate.delivery' }).first();
  if (!source) return null;
  const now = new Date();
  const template = { template_key: EMAIL_KEY, name: 'Yard Finding Estimate Follow-Up', status: 'active', description: 'Complete Service yard-finding follow-up quote (GATE_FIELD_FINDING_ESTIMATE_PHOTOS).', ...Object.fromEntries(TEMPLATE_COLUMNS.map((c) => [c, source[c]])), mode: 'marketing', purpose: 'marketing', legal_classification: 'commercial_marketing', send_stream: 'marketing_nurture', suppression_group_key: 'marketing_nurture' };
  const [allowed, required, optional] = [[...new Set([...json(source.allowed_variables, []), ...EXTRA_EMAIL_VARS])], json(source.required_variables, []), [...new Set([...json(source.optional_variables, []), ...EXTRA_EMAIL_VARS])]];
  const validation = require('../../services/email-template-library').validationFor({ ...template, allowed_variables: allowed, required_variables: required, optional_variables: optional }, { subject: EMAIL_SUBJECT, preview_text: EMAIL_PREVIEW, blocks: EMAIL_BLOCKS });
  if (!validation.ok) return null;
  const [inserted] = await knex('email_templates').insert({ ...template, allowed_variables: JSON.stringify(allowed), required_variables: JSON.stringify(required), optional_variables: JSON.stringify(optional), last_published_at: now }).returning('*');
  const [published] = await knex('email_template_versions').insert({ template_id: inserted.id, version_number: 1, status: 'active', subject: EMAIL_SUBJECT, preview_text: EMAIL_PREVIEW, blocks: JSON.stringify(EMAIL_BLOCKS), text_body: null, validation_snapshot: JSON.stringify({ ...validation, source: MARKER }), published_at: now }).returning('*');
  await knex('email_templates').where({ id: inserted.id }).update({ active_version_id: published.id, updated_at: now });
  if (await knex.schema.hasTable('email_template_fixtures')) {
    const fixture = await knex('email_template_fixtures').where({ template_id: source.id, is_default: true }).first();
    await knex('email_template_fixtures').insert({ template_id: inserted.id, name: fixture?.name || 'Happy path', is_default: true, payload: JSON.stringify({ ...json(fixture?.payload, {}), visit_day_phrase: 'on Tuesday', yard_finding_summary: 'lawn care needs', yard_finding_photo_note: '' }) });
  }
  return { template: inserted, version: published };
}
exports.up = async function up(knex) {
  await knex.transaction(async (trx) => {
    const [smsRows, email] = [await seedSmsTemplates(trx), await seedEmailTemplate(trx)];
    if (!(await trx.schema.hasTable('audit_log'))) return;
    const { recordAuditEvent } = require('../../services/audit-log');
    for (const row of smsRows) await recordAuditEvent({ actor_type: 'system', action: 'sms_template.seeded', resource_type: 'sms_template', resource_id: String(row.id), critical: true, trx, metadata: { migration: MIGRATION_ID, template_key: row.template_key, reason: REASON } });
    if (email?.template) await recordAuditEvent({ actor_type: 'system', action: 'email_template.seeded', resource_type: 'email_template', resource_id: String(email.template.id), critical: true, trx, metadata: { migration: MIGRATION_ID, template_key: EMAIL_KEY, reason: REASON, to_version_id: email.version.id } });
  });
};
exports.down = async function down() { /* Data-only seed stays; unsetting GATE_FIELD_FINDING_ESTIMATE_PHOTOS disables use. */ };
exports._copy = { SMS_TEMPLATES, EMAIL_KEY, EMAIL_SUBJECT, EMAIL_PREVIEW, EMAIL_BLOCKS };
