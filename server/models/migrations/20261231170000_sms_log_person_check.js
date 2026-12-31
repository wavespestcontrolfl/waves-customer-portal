'use strict';

/** Whether a person must answer this inbound text, as the model check found (services/sms-person-check.js): 'yes', 'no', or
 * 'unknown' when it gave no clear answer. Null: never asked. One verdict per text, for every lane that can draft a reply. */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('sms_log', 'person_check'))) await knex.schema.alterTable('sms_log', (t) => t.text('person_check'));
};

exports.down = async function down(knex) {
  await knex.schema.alterTable('sms_log', (t) => t.dropColumn('person_check'));
};
