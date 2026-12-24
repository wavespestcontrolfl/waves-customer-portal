'use strict';

// "Find the rest" on a new item (owner 2026-12-23): the slow half of a lookup (web pages and store prices), run by the office Mac.
// It stays in the lookup's own row, so nothing that reads products, prices or costs ever sees it.
exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('item_lookups', 'find_status')) return;
  await knex.schema.alterTable('item_lookups', (t) => {
    t.text('find_status'); // null = never asked | waiting | working | done | failed
    t.text('find_size'); // the pack size typed, which proves a store's price
    t.jsonb('finds');
    t.timestamp('find_changed_at', { useTz: true });
  });
  await knex.raw("ALTER TABLE item_lookups ADD CONSTRAINT item_lookups_find_status_check CHECK (find_status IN ('waiting', 'working', 'done', 'failed'))");
  await knex.raw("CREATE INDEX item_lookups_waiting_index ON item_lookups (find_changed_at) WHERE find_status = 'waiting'");
};

exports.down = async function down(knex) {
  await knex.schema.alterTable('item_lookups', (t) => {
    t.dropColumns('find_status', 'find_size', 'finds', 'find_changed_at');
  });
};
