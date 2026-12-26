'use strict';

/**
 * Owner 2026-12-26: one email where customers could get two or more that say the same thing.
 *
 *  - Auto Pay is on: autopay.enrollment_confirmation (and its bank version) also does the job of payment.autopay_enabled.
 *    The authorization prints only for a customer who signed one, word for word as before.
 *  - Auto Pay setup link: autopay.setup_invitation also does the job of payment.autopay_setup_link.
 *  - Estimate accepted: estimate.accepted_signup already has the same words as estimate.accepted_onboarding.
 *  - Google review thank-you: one sequence that names the town replaces four.
 *  - The past-due set and the estimate extension notice are retired; nothing sends them.
 *
 * A layout replaces a template only while its live version is still the wording this repo published; an email the office
 * edited keeps its text and is logged. Retired rows are archived or switched off, never deleted. A town sequence with a
 * send still waiting stays on.
 * So does a subject or preview line the office edited.
 * down() puts back each version this replaced, unless someone has published over it since, and the rows this retired.
 */
const { fingerprint } = require('./20261226030000_customer_email_plain_layouts')._copy;

const MARKER = 'migration:20261226080000';
// Marks the rows this switched off, so down() brings back those and no others.
const SWITCHED_OFF_AT = new Date('2026-12-26T08:00:00.080Z');

const p = (content) => ({ type: 'paragraph', content });
const note = (content) => ({ type: 'small_note', content });
const button = (label, url_variable) => ({ type: 'cta', label, url_variable });
const table = (...pairs) => ({ type: 'details', rows: pairs.map(([label, value]) => ({ label, value })) });
const sign = { type: 'signature', content: 'Thank you,\nThe Waves Team' };

const autopayOn = (tender, ...timing) => [
  p('Hi {{first_name}}, Auto Pay is now on.'),
  table(['Payment method', '{{payment_method_label}}'], ['Turned on', '{{autopay_enabled_date}}']),
  ...timing,
  button('Manage payment methods', 'customer_portal_url'),
  { type: 'heading', content: '{{authorization_heading}}' },
  p('{{authorization_text}}'),
  note(`You can turn Auto Pay off or remove your ${tender} anytime in the Waves app or your customer portal. If you did not turn it on, reply right away or call {{company_phone}}.`),
  sign,
];
const ON_OPTIONAL = ['payment_method_label', 'autopay_enabled_date', 'authorization_heading', 'authorization_text', 'customer_portal_url', 'company_phone', 'company_email'];
const ON_SAMPLE = { autopay_enabled_date: 'July 22, 2026', authorization_heading: 'Your authorization' };

const LAYOUTS = {
  'autopay.setup_invitation': {
    replaces: '4b82abe0cf7e',
    published: { subject: 'Set up Auto Pay for your Waves visits — nothing charged today', preview_text: 'Add your card securely — nothing is charged today.' },
    subject: 'Set up Auto Pay for your Waves service',
    preview_text: 'Your secure link. Nothing is charged today.',
    blocks: [
      p('Hi {{first_name}}, here is your secure link to set up Auto Pay. Nothing is charged today.'),
      table(['Service', '{{service_type}}'], ['Visit', '{{visit_date}}'], ['Link expires', '{{expires_on}}']),
      p('{{charge_timing_line}}'),
      button('Set up Auto Pay', 'secure_link'),
      p('{{cancel_fee_line}}'),
      note('We never take card numbers by phone or email. This link is only for your account, so please do not forward it. You can turn Auto Pay off anytime in the Waves app or your customer portal.'),
      sign,
    ],
    required: ['first_name', 'secure_link', 'charge_timing_line'],
    optional: ['service_type', 'visit_date', 'expires_on', 'date_line', 'cancel_fee_line', 'customer_portal_url', 'company_phone', 'company_email'],
    sample: { visit_date: 'Sat, Jul 25', expires_on: 'August 24, 2026' },
  },
  'autopay.enrollment_confirmation': {
    replaces: 'bcdf4e2a993e',
    published: { subject: 'Auto Pay is set up on your Waves account', preview_text: 'Your card on file, and a copy of the authorization you approved.' },
    subject: 'Auto Pay is on for your Waves account',
    preview_text: 'Your payment method and how you are charged.',
    blocks: autopayOn('card', p('{{charge_timing_line}}')),
    required: ['first_name', 'charge_timing_line'],
    optional: ['card_line', ...ON_OPTIONAL],
    sample: { ...ON_SAMPLE, payment_method_label: 'Visa ending 4242' },
  },
  'autopay.enrollment_confirmation_ach': {
    replaces: '9a15ebcccaac',
    published: { subject: 'Auto Pay is set up on your Waves account', preview_text: 'Your bank account on file, and a copy of the authorization you approved.' },
    subject: 'Auto Pay is on for your Waves account',
    preview_text: 'Your bank account and how it is debited.',
    blocks: autopayOn('bank account', p('{{debit_timing_line}}'), p('Bank payments have no card surcharge. A bank debit can take a few business days to clear after it starts.')),
    required: ['first_name', 'debit_timing_line'],
    optional: ['bank_line', ...ON_OPTIONAL],
    sample: { ...ON_SAMPLE, payment_method_label: 'Chase Bank account ending 6789' },
  },
};

const RETIRED_EMAILS = [
  'billing_late_payment_7_day', 'billing_late_payment_14_day', 'billing_late_payment_30_day', 'billing_late_payment_60_day', 'billing_late_payment_90_day',
  'estimate.extension_notice', 'estimate.accepted_onboarding', 'payment.autopay_enabled', 'payment.autopay_setup_link',
];

const REVIEW_KEY = 'review_thank_you';
const TOWN_SEQUENCES = ['review_thank_you_lwr', 'review_thank_you_parrish', 'review_thank_you_sarasota', 'review_thank_you_venice'];
const REVIEW_LINES = [
  'Hi {{first_name}}, thank you for your Google review.',
  'Small, family-owned companies like ours depend on what neighbors in {{town}} say about us.',
  'If you ever need anything, reply to this email.',
];
const REVIEW_STEP = {
  template_key: REVIEW_KEY,
  step_order: 0,
  delay_hours: 0,
  subject: 'Thank you for your review, {{first_name}}',
  preview_text: 'From all of us at Waves.',
  html_body: [...REVIEW_LINES, 'Thank you,<br>The Waves Team'].map((line) => `<p>${line}</p>`).join('\n'),
  text_body: [...REVIEW_LINES, 'Thank you,\nThe Waves Team'].join('\n\n'),
};

const ACCEPTED_DESCRIPTION = 'Sent when a customer accepts their estimate: what happens next, plus the property and the plan for a recurring signup.';

const parse = (value) => (typeof value === 'string' ? JSON.parse(value) : value);

async function liveTemplate(knex, key) {
  const template = await knex('email_templates').where({ template_key: key }).whereNotNull('active_version_id').forUpdate().first();
  const version = template && await knex('email_template_versions').where({ id: template.active_version_id }).first();
  return version ? { template, version } : null;
}

async function activate(knex, template, onId, offId, fields = {}) {
  const now = new Date();
  await knex('email_template_versions').where({ id: offId }).update({ status: 'archived', updated_at: now });
  await knex('email_template_versions').where({ id: onId }).update({ status: 'active', updated_at: now });
  await knex('email_templates').where({ id: template.id }).update({ active_version_id: onId, last_published_at: now, updated_at: now, ...fields });
}

const variables = (required, optional, allowed) => ({
  required_variables: JSON.stringify(required), optional_variables: JSON.stringify(optional), allowed_variables: JSON.stringify(allowed),
});

async function layOut(knex, key, layout) {
  const live = await liveTemplate(knex, key);
  if (!live) return;
  const { template, version: prior } = live;
  // An edited email stays, but it must still accept what the combined senders pass.
  await knex('email_templates').where({ id: template.id })
    .update(variables(layout.required, layout.optional, [...new Set([...parse(template.allowed_variables), ...layout.required, ...layout.optional])]));
  await knex('email_template_fixtures').where({ template_id: template.id, is_default: true })
    .update({ payload: knex.raw("COALESCE(payload, '{}'::jsonb) || ?::jsonb", [JSON.stringify(layout.sample)]) });
  if (prior.text_body || fingerprint(parse(prior.blocks)) !== layout.replaces) {
    console.warn(`[${MARKER}] ${key} was edited; its text was left alone`);
    return;
  }
  const { max } = await knex('email_template_versions').where({ template_id: template.id }).max('version_number as max').first();
  const [next] = await knex('email_template_versions').insert({
    template_id: template.id,
    version_number: Number(max) + 1,
    status: 'active',
    subject: prior.subject === layout.published.subject ? layout.subject : prior.subject,
    preview_text: prior.preview_text === layout.published.preview_text ? layout.preview_text : prior.preview_text,
    blocks: JSON.stringify(layout.blocks),
    text_body: null,
    validation_snapshot: JSON.stringify({
      source: MARKER, prior_version_id: prior.id, supersedes_version: prior.version_number,
      prior_variables: [template.required_variables, template.optional_variables, template.allowed_variables].map(parse),
    }),
    published_at: new Date(),
  }).returning('*');
  await activate(knex, template, next.id, prior.id);
}

async function combineReviewThankYou(knex) {
  // On only when the emails it replaces were on.
  const enabled = (await knex('automation_templates').whereIn('key', TOWN_SEQUENCES).pluck('enabled')).includes(true);
  await knex('automation_templates').insert({
    key: REVIEW_KEY,
    name: 'Review Thank You',
    description: 'For customers who have given us a Google review. Names their town.',
    tags: JSON.stringify(['reviewed']),
    enabled,
  }).onConflict('key').merge({ enabled });
  await knex('automation_steps').insert(REVIEW_STEP).onConflict(['template_key', 'step_order']).ignore();
  await knex('automation_templates').whereIn('key', TOWN_SEQUENCES)
    .whereNotExists(knex('automation_enrollments').select(1).where('status', 'active').whereRaw('automation_enrollments.template_key = automation_templates.key'))
    .where({ enabled: true }).update({ enabled: false, updated_at: SWITCHED_OFF_AT });
}

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('email_template_versions')) {
    for (const [key, layout] of Object.entries(LAYOUTS)) await layOut(knex, key, layout);
    await knex('email_templates').whereIn('template_key', RETIRED_EMAILS).where({ status: 'active' }).update({ status: 'archived', updated_at: SWITCHED_OFF_AT });
    await knex('email_templates').where({ template_key: 'estimate.accepted_signup' }).update({ description: ACCEPTED_DESCRIPTION });
  }
  if (await knex.schema.hasTable('automation_steps')) await combineReviewThankYou(knex);
};

exports.down = async function down(knex) {
  for (const key of Object.keys(LAYOUTS)) {
    const live = await liveTemplate(knex, key);
    const snapshot = live && parse(live.version.validation_snapshot);
    if (snapshot?.source !== MARKER) continue;
    await activate(knex, live.template, snapshot.prior_version_id, live.version.id, variables(...snapshot.prior_variables));
  }
  await knex('email_templates').whereIn('template_key', RETIRED_EMAILS).where({ status: 'archived', updated_at: SWITCHED_OFF_AT }).update({ status: 'active', updated_at: new Date() });
  await knex('automation_templates').whereIn('key', TOWN_SEQUENCES).where({ enabled: false, updated_at: SWITCHED_OFF_AT }).update({ enabled: true, updated_at: new Date() });
  await knex('automation_templates').where({ key: REVIEW_KEY }).update({ enabled: false, updated_at: new Date() });
};

exports._copy = { MARKER, LAYOUTS, RETIRED_EMAILS, REVIEW_KEY, TOWN_SEQUENCES, REVIEW_STEP };
