/**
 * Seed the referred friend's referral credit email (referral.referee_credit_earned):
 * sent at the next 9:00 AM ET after a referred friend's welcome account credit posts
 * on their first completed recurring plan visit (owner 2026-11-29 "ok do all your rec",
 * dark behind GATE_REFERRAL_CREDIT_NOTICES).
 *
 * Mirrors referral.reward_earned (service mode, referral purpose, service_operational
 * stream, account sensitivity) and uses the insert-only pattern of
 * 20261124130000_card_on_file_reminder_email_template: a template row is inserted only
 * when its key is absent and its version only when it has no active version, so a re-run
 * never overwrites an operator's edits. down() is a documented NO-OP because the template
 * is admin-editable once seeded and inert while the gate is off.
 *
 * Payload contract (services/referral-engine.js sendRefereeCreditEmail): first_name and
 * credit_line are required; customer_portal_url points at /?tab=billing. credit_line is
 * composed from the live posted credit amount (referral-step2.js friendCreditNoticeLine)
 * and appends the automatic-credit instruction only when the customer's switch is off.
 */

const SERVICE_FROM = 'contact@wavespestcontrol.com';

const EMAIL_TEMPLATES = [
  {
    key: 'referral.referee_credit_earned',
    name: 'Referral Friend Credit Earned',
    description: 'Sent at 9:00 AM ET after a referred friend\'s welcome referral credit posts on their first recurring plan visit. The credit line comes from the sender with the live posted dollar amount.',
    required: ['first_name', 'credit_line'],
    optional: ['customer_portal_url'],
    subject: 'Your Waves referral credit is ready',
    preview: '{{credit_line}}',
    blocks: [
      { type: 'paragraph', content: 'Hi {{first_name}},' },
      { type: 'paragraph', content: '{{credit_line}}' },
      { type: 'cta', label: 'View my account credit', url_variable: 'customer_portal_url' },
      { type: 'signature', content: 'Thank you for choosing Waves. — The Waves Team' },
    ],
  },
];

const SHARED_EMAIL_VARIABLES = [
  'first_name',
  'customer_name',
  'customer_portal_url',
  'company_phone',
  'company_email',
];

// Synthetic values only (no real customer, address, or date).
const PREVIEW_PAYLOAD = {
  first_name: 'Jordan',
  customer_name: 'Jordan Example',
  credit_line: 'Your $25 referral credit is in your Waves account. To use it, turn on "Apply my credit to invoices automatically" in the Waves app Billing tab.',
  customer_portal_url: 'https://portal.wavespestcontrol.com/?tab=billing',
  company_phone: '(941) 297-5749',
  company_email: SERVICE_FROM,
};

function emailTemplateRow(t) {
  const allowed = [...new Set([...SHARED_EMAIL_VARIABLES, ...t.required, ...t.optional])];
  const required = [...new Set(t.required)];
  const optional = allowed.filter((key) => !required.includes(key));
  return {
    template_key: t.key,
    name: t.name,
    description: t.description,
    mode: 'service',
    purpose: 'referral',
    legal_classification: 'transactional_relationship',
    audience: 'customer',
    message_priority: 'normal',
    content_sensitivity: 'account',
    send_stream: 'service_operational',
    suppression_group_key: 'service_operational',
    layout_wrapper_id: 'service_default_v1',
    from_name: 'Waves Pest Control',
    from_email: SERVICE_FROM,
    reply_to: SERVICE_FROM,
    default_cta_label: null,
    default_cta_url_variable: null,
    allowed_variables: JSON.stringify(allowed),
    required_variables: JSON.stringify(required),
    optional_variables: JSON.stringify(optional),
    status: 'active',
    updated_at: new Date(),
  };
}

const MIGRATION = '20261129220000_seed_referral_friend_credit_email';

async function ensureServiceOperationalGroup(knex) {
  if (!(await knex.schema.hasTable('email_preference_groups'))) return;
  const existing = await knex('email_preference_groups').where({ key: 'service_operational' }).first();
  if (existing) return;
  await knex('email_preference_groups').insert({
    key: 'service_operational',
    name: 'Service & account updates',
    description: 'Visit recaps, referral credits, and account updates for active customers.',
    send_stream: 'service_operational',
    user_can_unsubscribe: true,
    sort_order: 20,
    created_at: new Date(),
    updated_at: new Date(),
  });
}

async function seedEmailTemplate(knex, definition) {
  let template = await knex('email_templates').where({ template_key: definition.key }).first();
  if (!template) {
    [template] = await knex('email_templates').insert({ ...emailTemplateRow(definition), created_at: new Date() }).returning('*');
  }
  if (template.active_version_id) return; // seeded already: never overwrite operator edits
  const latest = await knex('email_template_versions').where({ template_id: template.id }).max('version_number as max').first();
  const [version] = await knex('email_template_versions').insert({
    template_id: template.id,
    version_number: Number(latest?.max || 0) + 1,
    status: 'active',
    subject: definition.subject,
    preview_text: definition.preview || null,
    blocks: JSON.stringify(definition.blocks),
    text_body: null,
    published_at: new Date(),
    created_at: new Date(),
    updated_at: new Date(),
  }).returning('*');
  await knex('email_templates').where({ id: template.id }).update({
    active_version_id: version.id,
    last_published_at: new Date(),
    updated_at: new Date(),
  });
  if (await knex.schema.hasTable('email_template_fixtures')) {
    const hasFixture = await knex('email_template_fixtures').where({ template_id: template.id }).first('id');
    if (!hasFixture) {
      await knex('email_template_fixtures').insert({
        template_id: template.id,
        name: 'Happy path',
        is_default: true,
        payload: JSON.stringify(PREVIEW_PAYLOAD),
        created_at: new Date(),
        updated_at: new Date(),
      });
    }
  }
  if (await knex.schema.hasTable('audit_log')) {
    await require('../../services/audit-log').recordAuditEvent({
      actor_type: 'system',
      action: 'email_template.seeded',
      resource_type: 'email_template',
      resource_id: template.id,
      metadata: { templateKey: definition.key, versionId: version.id, migration: MIGRATION },
      trx: knex,
      critical: true,
    });
  }
}

exports.up = async function up(knex) {
  for (const table of ['email_templates', 'email_template_versions']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  await ensureServiceOperationalGroup(knex);
  for (const definition of EMAIL_TEMPLATES) {
    await seedEmailTemplate(knex, definition);
  }
};

// Documented no-op: see the header.
exports.down = async function down() {};

exports.__private = {
  EMAIL_TEMPLATES,
  PREVIEW_PAYLOAD,
};
