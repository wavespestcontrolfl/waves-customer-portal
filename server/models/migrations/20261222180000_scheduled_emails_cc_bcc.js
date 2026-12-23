'use strict';

/**
 * Cc and Bcc on scheduled emails, so an email sent later reaches the same
 * people as one sent now. Bare comma-separated addresses (copy-recipients.js);
 * '' means none;
 * NULL is a row from before this column. Additive: nullable, no default, no backfill.
 */
const COLUMNS = ['cc_address', 'bcc_address'];

exports.up = async function up(knex) {
  for (const column of COLUMNS) {
    if (!(await knex.schema.hasColumn('scheduled_emails', column))) {
      await knex.schema.alterTable('scheduled_emails', (t) => t.text(column));
    }
  }
};

exports.down = async function down(knex) {
  for (const column of COLUMNS) {
    if (await knex.schema.hasColumn('scheduled_emails', column)) {
      await knex.schema.alterTable('scheduled_emails', (t) => t.dropColumn(column));
    }
  }
};
