'use strict';

/**
 * How many reminder runs in a row could not send the statement's current reminder. The next run tries
 * again until the limit in config/payer-statement-followups.js, then the reminders pause.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('payer_statement_followups', 'failed_attempts')) return;
  await knex.schema.alterTable('payer_statement_followups', (t) => { t.integer('failed_attempts').notNullable().defaultTo(0); });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn('payer_statement_followups', 'failed_attempts'))) return;
  await knex.schema.alterTable('payer_statement_followups', (t) => { t.dropColumn('failed_attempts'); });
};
