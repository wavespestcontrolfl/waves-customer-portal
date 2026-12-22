'use strict';

// Message office: which question an answer is for. Without it an answer sits under the newest question, which may have
// landed while the owner was still writing. No foreign key, like the table's other ids.
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('staff_chat_messages'))) return;
  if (await knex.schema.hasColumn('staff_chat_messages', 'reply_to_id')) return;
  await knex.schema.alterTable('staff_chat_messages', (t) => {
    t.uuid('reply_to_id').index();
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('staff_chat_messages'))) return;
  if (!(await knex.schema.hasColumn('staff_chat_messages', 'reply_to_id'))) return;
  await knex.schema.alterTable('staff_chat_messages', (t) => {
    t.dropColumn('reply_to_id');
  });
};
