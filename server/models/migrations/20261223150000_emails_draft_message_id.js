// emails.draft_message_id: the Gmail message inside the reply draft the email agent made (draft_gmail_id names the
// draft). Gmail gives a draft a new message id on every edit, so an unchanged id means nobody has touched it.
// NULL on drafts made before this column.
exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('emails', 'draft_message_id'))) {
    await knex.schema.alterTable('emails', (t) => t.text('draft_message_id'));
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasColumn('emails', 'draft_message_id')) {
    await knex.schema.alterTable('emails', (t) => t.dropColumn('draft_message_id'));
  }
};
