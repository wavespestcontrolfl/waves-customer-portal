// emails.draft_office_note: what the customer asked that the email agent could not answer from our records, beside the
// reply draft it made (draft_gmail_id). NULL when it answered everything, and on drafts made before this column.
exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('emails', 'draft_office_note'))) {
    await knex.schema.alterTable('emails', (t) => t.text('draft_office_note'));
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasColumn('emails', 'draft_office_note')) {
    await knex.schema.alterTable('emails', (t) => t.dropColumn('draft_office_note'));
  }
};
