'use strict';

// "Look it up" on the new-product form (owner 2026-12-23): what was found for an item that is not on file yet. Findings live
// only here until an admin saves the form, so nothing that reads products, prices or costs ever sees them.
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('item_lookups')) return;
  await knex.schema.createTable('item_lookups', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.text('kind').notNullable(); // product | equipment
    t.text('name').notNullable(); // what was looked up; the save must carry the same name
    t.jsonb('findings').notNullable();
    t.uuid('asked_by');
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index('created_at');
  });
  await knex.raw("ALTER TABLE item_lookups ADD CONSTRAINT item_lookups_kind_check CHECK (kind IN ('product', 'equipment'))");
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('item_lookups');
};
