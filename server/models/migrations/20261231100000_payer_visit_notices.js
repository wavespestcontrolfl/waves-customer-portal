/**
 * "Email and text payer" on New Appointment (owner 2026-12-30, dark behind GATE_PAYER_VISIT_NOTICE).
 *
 * payer_visit_notices: one row for each way (email, text) the payer of a booking is told, on its first visit. due_at is when it
 * should be out (the booking, or the morning for a text held at night), sent_at when the provider accepted it. notice_key: what was said and to whom, so the same
 * notice never goes twice (server/services/payer-visit-notice.js).
 *
 * The email's words are the owner's approved ones. Insert-only: an office edit is never overwritten, and down() leaves the
 * template (the same choice as 20261124130000_card_on_file_reminder_email_template).
 */
const TABLE = 'payer_visit_notices';
const FROM = 'contact@wavespestcontrol.com';
const REQUIRED = ['street', 'service_name', 'property'];
const OPTIONAL = ['first_visit', 'visit_date', 'arrival'];

const VERSION = {
  subject: 'Visit booked at {{street}}',
  preview_text: '{{service_name}} is booked at a property you pay for.',
  blocks: [
    { type: 'heading', content: 'Visit booked at {{street}}' },
    { type: 'paragraph', content: 'Hello,' },
    { type: 'paragraph', content: '{{service_name}} is booked at a property you pay for.' },
    // A row with no value is left out: a series has a first visit, a single visit a date, and some have no set arrival time.
    {
      type: 'details',
      rows: [
        { label: 'First visit', value: '{{first_visit}}' }, { label: 'Date', value: '{{visit_date}}' },
        { label: 'Arrival', value: '{{arrival}}' }, { label: 'Property', value: '{{property}}' },
      ],
    },
    { type: 'paragraph', content: 'The bill for this visit comes to you.' },
    { type: 'paragraph', content: 'Questions? Reply to this email.' },
    { type: 'signature', content: 'Waves Pest Control' },
  ],
};

const TEMPLATE = {
  template_key: 'payer.visit_booked',
  name: 'Payer: Visit Booked',
  description: 'Sent once to the person who pays for a visit, while the office leaves that switch on. Never carries a price, the customer\'s name or a link.',
  mode: 'service', purpose: 'appointment', legal_classification: 'transactional_relationship', audience: 'customer',
  message_priority: 'normal', content_sensitivity: 'normal',
  send_stream: 'transactional_required', suppression_group_key: 'transactional_required', // the payer's invoices use this one
  layout_wrapper_id: 'service_default_v1', from_name: 'Waves Pest Control', from_email: FROM, reply_to: FROM,
  allowed_variables: JSON.stringify([...REQUIRED, ...OPTIONAL]), required_variables: JSON.stringify(REQUIRED), optional_variables: JSON.stringify(OPTIONAL),
  status: 'active',
};

const FIXTURE = {
  street: '1200 Sample Lane', service_name: 'Quarterly Pest Control', property: '1200 Sample Lane, Bradenton',
  first_visit: 'Tuesday, January 12', visit_date: '', arrival: '8:00 to 10:00 AM',
};

async function seedTemplate(knex) {
  if (await knex('email_templates').where({ template_key: TEMPLATE.template_key }).first('id')) return;
  const [template] = await knex('email_templates').insert(TEMPLATE).returning('id');
  const [version] = await knex('email_template_versions').insert({
    ...VERSION, template_id: template.id, version_number: 1, status: 'active', blocks: JSON.stringify(VERSION.blocks), published_at: new Date(),
  }).returning('id');
  await knex('email_templates').where({ id: template.id }).update({ active_version_id: version.id, last_published_at: new Date() });
  await knex('email_template_fixtures').insert({ template_id: template.id, name: 'Happy path', is_default: true, payload: JSON.stringify(FIXTURE) });
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: 'email_template.seeded', resource_type: 'email_template', resource_id: template.id,
    metadata: { templateKey: TEMPLATE.template_key, versionId: version.id, migration: '20261231100000_payer_visit_notices' }, trx: knex, critical: true,
  });
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) {
    await knex.schema.createTable(TABLE, (t) => {
      t.uuid('scheduled_service_id').notNullable().references('id').inTable('scheduled_services').onDelete('CASCADE');
      t.integer('payer_id').notNullable().references('id').inTable('payers').onDelete('CASCADE');
      t.string('channel', 5).notNullable();
      t.string('notice_key', 80).index();
      t.timestamp('due_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.timestamp('sent_at', { useTz: true });
      t.primary(['scheduled_service_id', 'channel']);
    });
  }
  await seedTemplate(knex);
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE);
};

exports._private = { TEMPLATE, VERSION, FIXTURE, REQUIRED, OPTIONAL };
