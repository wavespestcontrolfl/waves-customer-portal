'use strict';

// Message office: answers saved before reply_to_id existed belong to the newest question before them, which is where they
// showed until now. An answer that already names its question is left alone.
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('staff_chat_messages'))) return;
  if (!(await knex.schema.hasColumn('staff_chat_messages', 'reply_to_id'))) return;
  await knex.raw(`
    UPDATE staff_chat_messages a SET reply_to_id = (
      SELECT q.id FROM staff_chat_messages q
      WHERE q.technician_id = a.technician_id AND q.sender = 'technician' AND (q.created_at, q.id) < (a.created_at, a.id)
      ORDER BY q.created_at DESC, q.id DESC LIMIT 1)
    WHERE a.sender = 'owner' AND a.reply_to_id IS NULL`);
};

// Nothing to undo: the column's own migration drops it.
exports.down = async function down() {};
