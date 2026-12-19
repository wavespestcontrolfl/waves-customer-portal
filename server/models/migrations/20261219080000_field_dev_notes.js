'use strict';

// Capture-only owner Field Dev Inbox (Waves Vision Wave 2C):
// Lets the owner dictate bugs, product ideas, or scope notes from the field
// via a confirmed Intelligence Bar card without ever executing code, commands,
// or customer actions automatically. Notes are pulled read-only on the local Mac.
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('field_dev_notes')) return;
  await knex.schema.createTable('field_dev_notes', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.text('category').notNullable();
    t.text('target_lane').notNullable().defaultTo('any');
    t.text('title').notNullable();
    t.text('notes');
    t.jsonb('context_ids').notNullable().defaultTo(knex.raw("'{}'::jsonb"));
    t.text('status').notNullable().defaultTo('open');
    t.uuid('created_by');
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });
  await knex.raw(`
    ALTER TABLE field_dev_notes
      ADD CONSTRAINT field_dev_notes_category_chk CHECK (category IN ('bug', 'idea', 'scope')),
      ADD CONSTRAINT field_dev_notes_target_lane_chk CHECK (target_lane IN ('neon', 'fable', 'codex', 'any')),
      ADD CONSTRAINT field_dev_notes_status_chk CHECK (status IN ('open', 'archived'))
  `);
  await knex.raw(`
    CREATE INDEX IF NOT EXISTS field_dev_notes_open_created_idx
      ON field_dev_notes (created_at DESC)
      WHERE status = 'open'
  `);
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('field_dev_notes');
};
