'use strict';

/**
 * The email a scheduled send forwards. The original and its attachments are
 * read when it goes out. Additive: nullable, no default, no backfill.
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('scheduled_emails', 'forward_email_id'))) {
    await knex.schema.alterTable('scheduled_emails', (t) => t.uuid('forward_email_id'));
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasColumn('scheduled_emails', 'forward_email_id')) {
    await knex.schema.alterTable('scheduled_emails', (t) => t.dropColumn('forward_email_id'));
  }
};
