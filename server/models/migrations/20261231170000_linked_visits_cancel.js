'use strict';

/**
 * Cancelling a customer's linked jobs together (owner 2026-12-30 "Yes": one text naming them all, one late-cancel fee per
 * home and day, the higher one).
 *
 * scheduled_services.cancel_fee_visit_id: set in the cancel's own transaction on every job cancelled together, to the one
 * job at that home whose card rule may charge the fee, or to the all-zero id when the fee was waived. Any later run (a retry,
 * a sweep) reads it, so a second or a waived fee is never charged. It also marks the group for the one text. Null on every other visit; cleared when a job is restored.
 */
const TEMPLATE_KEY = 'appointment_linked_cancelled';
const BODY = 'Hi {first_name}, your {services} with Waves on {day}, {date} are cancelled.\n\nWant a new time? Reply here.';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('scheduled_services', 'cancel_fee_visit_id'))) {
    await knex.schema.alterTable('scheduled_services', (t) => { t.uuid('cancel_fee_visit_id').nullable(); });
  }
  if (!(await knex.schema.hasTable('sms_templates'))) return;
  if (await knex('sms_templates').where({ template_key: TEMPLATE_KEY }).first('id')) return;
  await knex('sms_templates').insert({
    template_key: TEMPLATE_KEY,
    name: 'Appointment Cancelled (linked jobs)',
    category: 'appointments',
    body: BODY,
    variables: JSON.stringify(['first_name', 'services', 'day', 'date']),
    sort_order: 36,
    is_active: true,
  });
};

exports.down = async function down(knex) {
  if (await knex.schema.hasTable('sms_templates')) await knex('sms_templates').where({ template_key: TEMPLATE_KEY, body: BODY }).del();
  if (await knex.schema.hasColumn('scheduled_services', 'cancel_fee_visit_id')) {
    await knex.schema.alterTable('scheduled_services', (t) => { t.dropColumn('cancel_fee_visit_id'); });
  }
};
