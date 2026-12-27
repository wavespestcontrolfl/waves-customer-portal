// customer_decisions: what the owner decided about ONE customer, visit or bill ("hold these for now"), so every agent and
// the Intelligence Bar read it before they tell him what to do (owner 2026-12-26: "give all agents more context").
// A row is context only: it stops no charge, text or visit by itself. owner_decisions stays for feature switches.
//
//   customer_id   follows the customer through a merge (customer-dedupe.js moves every customer_id column)
//   action        what is decided, never a bare "hold": see ACTIONS in services/customer-decisions.js
//   targets       [{type: 'invoice' | 'visit' | 'home', id}]; an empty list means the whole customer
//   words         the owner's own words
//   decided_on    the day he said it (ET); recorded_at is when the portal learned it (a replay needs both)
//   ends_on       last day it holds; null = until he changes it
//   ended_at      set when he ends or replaces it; rows are never edited or deleted
// The table starts empty. down() drops it: nothing else references it.
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('customer_decisions')) return;
  await knex.schema.createTable('customer_decisions', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('customer_id').notNullable().references('id').inTable('customers').onDelete('CASCADE').index();
    t.string('action', 32).notNullable();
    t.jsonb('targets').notNullable().defaultTo('[]');
    t.text('words').notNullable();
    t.date('decided_on').notNullable();
    t.date('ends_on').nullable();
    t.string('source', 24).notNullable();
    t.uuid('recorded_by').nullable();
    t.timestamp('recorded_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('ended_at', { useTz: true }).nullable();
    t.uuid('replaced_by').nullable();
  });
  await knex.raw('ALTER TABLE customer_decisions ADD CONSTRAINT customer_decisions_words_chk CHECK (length(words) BETWEEN 1 AND 500)');
  await knex.raw("ALTER TABLE customer_decisions ADD CONSTRAINT customer_decisions_targets_chk CHECK (jsonb_typeof(targets) = 'array')");
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('customer_decisions');
};
