'use strict';

/**
 * Cancelling one service: the confirmation text names what the kept service costs now (owner 2026-12-30, "Yes." to the
 * wording in services/continuing-service-line.js), instead of "{remaining} continue as before." The base template stays
 * for the cases where no price moved.
 *
 * Guarded insert: only when the key is absent. Down removes the row only if it still carries the seeded body.
 */
const TEMPLATE_KEY = 'service_cancellation_scoped_confirmation_price';
const BODY = 'Hi {first_name}, your Waves {service} service is cancelled as of {effective_date}. {continuing_line} Completed visits are still payable.\n\nQuestions or change your mind? Reply here.';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('sms_templates'))) return;
  if (await knex('sms_templates').where({ template_key: TEMPLATE_KEY }).first('id')) return;
  await knex('sms_templates').insert({
    template_key: TEMPLATE_KEY,
    name: 'Cancellation Confirmation (one service, new price)',
    category: 'automations',
    body: BODY,
    variables: JSON.stringify(['first_name', 'service', 'effective_date', 'continuing_line']),
    sort_order: 125,
    is_active: true,
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('sms_templates'))) return;
  await knex('sms_templates').where({ template_key: TEMPLATE_KEY, body: BODY }).del();
};

// The segment-budget test imports the exact seeded body.
exports.CANCELLATION_PRICE_BODY = BODY;
