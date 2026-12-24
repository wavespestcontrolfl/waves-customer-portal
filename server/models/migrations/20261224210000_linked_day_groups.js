'use strict';

/**
 * One invoice for a customer's linked jobs of one day (owner 2026-12-24: "after the last service is closed out, the
 * service reports and one invoice go out"). Read and written by services/linked-day-release.js, dark behind
 * GATE_LINKED_JOBS_ONE_INVOICE.
 *
 * linked_day_groups: one row per customer and day once a linked job is finished. open -> releasing -> sent.
 * linked_day_jobs: one row per finished job. held (nothing sent or billed) -> releasing -> billed (its lines are on the
 * group's invoice) -> sent, or solo (it went out on its own, as an ordinary close does). `submission` is the close-out as
 * it was sent in, without photo bytes, so the same close can carry on later; it is emptied when the job is sent.
 */
const GROUPS = 'linked_day_groups';
const JOBS = 'linked_day_jobs';

// {day} is "today", or the date when the office sends them later. GSM-7, "Waves" only, unsigned, no STOP line (docs/sms-stop-line-policy.md: a transactional text to a customer).
const TEMPLATES = [
  { template_key: 'linked_jobs_complete_with_invoice', name: 'Same-Day Jobs Done, Invoice',
    body: 'Hi {first_name}, your {job_count} Waves services {day} are done.\n\nReports: {reports_url}\nInvoice: {pay_url}',
    variables: ['first_name', 'job_count', 'day', 'reports_url', 'pay_url'] },
  { template_key: 'linked_jobs_complete_paid', name: 'Same-Day Jobs Done, Paid',
    body: 'Hi {first_name}, your {job_count} Waves services {day} are done and paid: ${amount}. Thank you!\n\nReports: {reports_url}\nReceipt: {receipt_url}',
    variables: ['first_name', 'job_count', 'day', 'amount', 'reports_url', 'receipt_url'] },
  { template_key: 'linked_jobs_complete', name: 'Same-Day Jobs Done, Reports Only',
    body: 'Hi {first_name}, your {job_count} Waves services {day} are done.\n\nReports: {reports_url}',
    variables: ['first_name', 'job_count', 'day', 'reports_url'] },
];

// The one report email: the day's list of reports. Its own template, because service.visit_summary carries the dropped
// grouped-visit engine's delivery rules (transactional-email-provider-retry.js).
const EMAIL_KEY = 'service.same_day_reports';

async function seedEmail(knex) {
  for (const table of ['email_templates', 'email_template_versions']) if (!(await knex.schema.hasTable(table))) return;
  if (await knex('email_templates').where({ template_key: EMAIL_KEY }).first('id')) return;
  const [template] = await knex('email_templates').insert({
    template_key: EMAIL_KEY, name: 'Same-day reports ready', mode: 'service', purpose: 'report',
    description: "One email with the list of a customer's reports when several linked jobs were done the same day.",
    legal_classification: 'transactional_relationship', audience: 'customer', content_sensitivity: 'property_sensitive',
    send_stream: 'service_operational', suppression_group_key: 'service_operational', status: 'active',
    allowed_variables: JSON.stringify(['first_name', 'job_count', 'day', 'reports_url']),
    required_variables: JSON.stringify(['first_name', 'job_count', 'day', 'reports_url']),
    default_cta_label: 'View reports', default_cta_url_variable: 'reports_url',
  }).returning('id');
  const [version] = await knex('email_template_versions').insert({
    template_id: template.id, version_number: 1, status: 'active', subject: 'Your {{job_count}} Waves reports are ready',
    preview_text: 'See the report for each service.',
    blocks: JSON.stringify([
      { type: 'paragraph', content: 'Hi {{first_name}}, your {{job_count}} Waves services {{day}} are done.' },
      { type: 'cta', label: 'View reports', url_variable: 'reports_url' },
    ]), published_at: knex.fn.now(),
  }).returning('id');
  await knex('email_templates').where({ id: template.id }).update({ active_version_id: version.id, last_published_at: knex.fn.now() });
  if (!(await knex.schema.hasTable('email_template_fixtures'))) return;
  await knex('email_template_fixtures').insert({ template_id: template.id, name: 'Three jobs', is_default: true,
    payload: JSON.stringify({ first_name: 'Fixture', job_count: '3', day: 'today', reports_url: `https://portal.wavespestcontrol.com/visit/${'a'.repeat(64)}` }) });
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(GROUPS))) {
    await knex.schema.createTable(GROUPS, (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('customer_id').notNullable().references('id').inTable('customers').onDelete('CASCADE');
      t.date('service_date').notNullable();
      t.text('status').notNullable().defaultTo('open').checkIn(['open', 'releasing', 'sent'], 'linked_day_groups_status_check');
      // The office's Send: finished jobs go out while a linked one is still open.
      t.timestamp('send_requested_at', { useTz: true });
      t.uuid('send_requested_by').references('id').inTable('technicians').onDelete('SET NULL');
      t.uuid('anchor_service_id').references('id').inTable('scheduled_services').onDelete('SET NULL');
      t.uuid('invoice_id').references('id').inTable('invoices').onDelete('SET NULL');
      t.uuid('lease_token');
      t.timestamp('lease_until', { useTz: true });
      // Null = nothing to look at.
      t.timestamp('next_check_at', { useTz: true }).defaultTo(knex.fn.now());
      t.integer('tries').notNullable().defaultTo(0);
      t.text('last_error');
      t.text('list_token_hash').unique();
      t.binary('list_token_enc');
      t.timestamp('sent_at', { useTz: true });
      t.timestamps(true, true);
      t.unique(['customer_id', 'service_date']);
      t.index(['next_check_at']);
    });
  }
  if (!(await knex.schema.hasTable(JOBS))) {
    await knex.schema.createTable(JOBS, (t) => {
      t.uuid('scheduled_service_id').primary().references('id').inTable('scheduled_services').onDelete('CASCADE');
      t.uuid('group_id').notNullable().references('id').inTable(GROUPS).onDelete('CASCADE');
      t.uuid('service_record_id').references('id').inTable('service_records').onDelete('SET NULL');
      t.text('state').notNullable().defaultTo('held').checkIn(['held', 'releasing', 'billed', 'sent', 'solo'], 'linked_day_jobs_state_check');
      t.string('idempotency_key', 120).notNullable();
      t.text('request_hash').notNullable();
      t.jsonb('submission');
      t.timestamp('closed_at', { useTz: true });
      t.uuid('invoice_id').references('id').inTable('invoices').onDelete('SET NULL');
      t.decimal('amount', 10, 2);
      t.timestamps(true, true);
      t.index(['group_id']);
      t.index(['invoice_id']);
    });
  }
  if (!(await knex.schema.hasTable('sms_templates'))) return;
  await knex('sms_templates')
    .insert(TEMPLATES.map((row) => ({ ...row, category: 'visits', variables: JSON.stringify(row.variables), is_active: true })))
    .onConflict('template_key').ignore();
  await seedEmail(knex);
};

exports.down = async function down(knex) {
  // The texts stay: the rows may hold an office edit by then, and nothing reads them without the sender. So does the email.
  await knex.schema.dropTableIfExists(JOBS);
  await knex.schema.dropTableIfExists(GROUPS);
};

exports._TEMPLATES = TEMPLATES;
