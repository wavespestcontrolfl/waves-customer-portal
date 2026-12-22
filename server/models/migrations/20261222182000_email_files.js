'use strict';

/**
 * Files staff attach to an email. Each is stored when it is picked (private S3
 * object, one row here); a send or a scheduled email names the rows it carries.
 * scheduled_emails.files is [{ id, name, size }]. Additive: nullable, no backfill.
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('email_files'))) {
    await knex.schema.createTable('email_files', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.string('name', 255).notNullable();
      t.string('content_type', 255).notNullable();
      t.integer('size').notNullable();
      t.string('s3_key', 255).notNullable();
      t.uuid('created_by');
      t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    });
  }
  if (!(await knex.schema.hasColumn('scheduled_emails', 'files'))) {
    await knex.schema.alterTable('scheduled_emails', (t) => t.jsonb('files'));
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasColumn('scheduled_emails', 'files')) {
    await knex.schema.alterTable('scheduled_emails', (t) => t.dropColumn('files'));
  }
  await knex.schema.dropTableIfExists('email_files');
};
