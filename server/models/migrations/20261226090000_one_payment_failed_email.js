/**
 * One "your payment did not go through" email (owner 2026-12-26, picture approved). payment.failed now serves the pay
 * page and the Auto Pay retry: payment.retry_notice is archived, and the payment_failed automation is turned off once
 * nobody is still inside it. The code builds next_step_summary, which names the retry date when there is one. An email
 * the office edited keeps its text, and so does a subject or preview line it edited.
 */
const { fingerprint } = require('./20261226030000_customer_email_plain_layouts')._copy;

const MARKER = 'migration:20261226090000';
// Marks the rows this switched off, so down() brings back those and no others.
const SWITCHED_OFF_AT = new Date('2026-12-26T09:00:00.090Z');
const KEY = 'payment.failed';
const RETIRED = 'payment.retry_notice';
const REPLACES = 'fb5531c656fd';
const row = (label, name) => ({ label, value: `{{${name}}}` });

const PUBLISHED = { subject: 'Payment issue on your Waves account', preview_text: 'Your recent payment did not go through. You can fix it securely online.' };
const LAYOUT = {
  subject: 'Your Waves payment did not go through',
  preview_text: 'You can pay now or change your payment method.',
  blocks: [
    { type: 'paragraph', content: 'Hi {{first_name}}, your Waves payment did not go through.' },
    { type: 'details', rows: [
      row('Invoice', 'invoice_title'), row('Invoice number', 'invoice_number'), row('Amount due', 'amount_due'),
      row('Payment method', 'payment_method_label'), row('Attempted', 'failed_payment_date'),
    ] },
    { type: 'paragraph', content: '{{next_step_summary}}' },
    { type: 'cta', label: 'Pay or change method', url_variable: 'payment_url' },
    { type: 'small_note', content: 'This can happen when a card expires or the bank flags the charge. If you already paid, no action is needed.' },
    { type: 'signature', content: 'Thank you,\nThe Waves Team' },
  ],
};
const SAMPLE = { next_step_summary: 'We will try again on June 6, 2026. You can also pay now or change your payment method.' };

const parse = (value) => (typeof value === 'string' ? JSON.parse(value) : value);

async function liveTemplate(knex) {
  const template = await knex('email_templates').where({ template_key: KEY }).whereNotNull('active_version_id').forUpdate().first();
  const version = template && await knex('email_template_versions').where({ id: template.active_version_id }).first();
  return version ? { template, version } : null;
}

async function activate(knex, template, onId, offId) {
  const now = new Date();
  await knex('email_template_versions').where({ id: offId }).update({ status: 'archived', updated_at: now });
  await knex('email_template_versions').where({ id: onId }).update({ status: 'active', updated_at: now });
  await knex('email_templates').where({ id: template.id }).update({ active_version_id: onId, last_published_at: now, updated_at: now });
}

async function layOut(knex) {
  const live = await liveTemplate(knex);
  if (!live) return;
  const { template, version: prior } = live;
  await knex('email_template_fixtures').where({ template_id: template.id, is_default: true })
    .update({ payload: knex.raw("COALESCE(payload, '{}'::jsonb) || ?::jsonb", [JSON.stringify(SAMPLE)]) });
  if (prior.text_body || fingerprint(parse(prior.blocks)) !== REPLACES) {
    console.warn(`[${MARKER}] ${KEY} was edited; its text was left alone`);
    return;
  }
  const { max } = await knex('email_template_versions').where({ template_id: template.id }).max('version_number as max').first();
  const [next] = await knex('email_template_versions').insert({
    template_id: template.id,
    version_number: Number(max) + 1,
    status: 'active',
    subject: prior.subject === PUBLISHED.subject ? LAYOUT.subject : prior.subject,
    preview_text: prior.preview_text === PUBLISHED.preview_text ? LAYOUT.preview_text : prior.preview_text,
    blocks: JSON.stringify(LAYOUT.blocks),
    text_body: null,
    validation_snapshot: JSON.stringify({ source: MARKER, prior_version_id: prior.id, supersedes_version: prior.version_number }),
    published_at: new Date(),
  }).returning('*');
  await activate(knex, template, next.id, prior.id);
}

exports.up = async function up(knex) {
  await layOut(knex);
  await knex('email_templates').where({ template_key: RETIRED, status: 'active' }).update({ status: 'archived', updated_at: SWITCHED_OFF_AT });
  await knex('automation_templates').where({ key: 'payment_failed', enabled: true })
    .whereNotExists(knex('automation_enrollments').select(1).where({ status: 'active', template_key: 'payment_failed' }))
    .update({ enabled: false, updated_at: SWITCHED_OFF_AT });
};

exports.down = async function down(knex) {
  const live = await liveTemplate(knex);
  const snapshot = live && parse(live.version.validation_snapshot);
  if (snapshot?.source === MARKER) await activate(knex, live.template, snapshot.prior_version_id, live.version.id);
  await knex('email_templates').where({ template_key: RETIRED, status: 'archived', updated_at: SWITCHED_OFF_AT }).update({ status: 'active', updated_at: new Date() });
  await knex('automation_templates').where({ key: 'payment_failed', enabled: false, updated_at: SWITCHED_OFF_AT }).update({ enabled: true, updated_at: new Date() });
};
