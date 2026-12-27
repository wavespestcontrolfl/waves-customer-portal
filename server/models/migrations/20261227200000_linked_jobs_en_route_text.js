'use strict';

/**
 * The on-the-way text for several of a customer's jobs (owner 2026-12-27, wording approved the same day). Read by
 * services/twilio.js enRouteBody when one text speaks for them all; the standard tech_en_route text is unchanged.
 */
const TEMPLATE = {
  template_key: 'linked_jobs_en_route', name: 'Tech En Route, Several Services',
  body: 'Hi {first_name}, {tech_name} from Waves is on the way for your {service_type}.\n\n{eta_line}{track_clause}',
  variables: ['first_name', 'tech_name', 'service_type', 'eta_line', 'track_clause'],
};

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('sms_templates'))) return;
  await knex('sms_templates')
    .insert({ ...TEMPLATE, category: 'visits', variables: JSON.stringify(TEMPLATE.variables), is_active: true })
    .onConflict('template_key').ignore();
};

// The text stays: the row may hold an office edit by then, and nothing reads it without the sender.
exports.down = async function down() {};
