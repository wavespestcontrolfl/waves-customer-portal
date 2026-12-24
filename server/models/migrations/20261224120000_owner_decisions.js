'use strict';

/**
 * owner_decisions: short, dated summaries of what the owner decided, so the Intelligence Bar can answer "why is this off?"
 * (ask bar step 1, item 3; owner 2026-12-23, "ok build steps"). Rows come only from a hand-picked list kept outside this
 * public repo: no staff pay, personal money, tax, legal, health, passwords or customer names. Nothing in the portal writes it.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('owner_decisions')) return;
  await knex.schema.createTable('owner_decisions', (t) => {
    t.string('slug', 120).primary();
    t.date('decided_on').notNullable();
    t.text('summary').notNullable();
    t.jsonb('switches').notNullable().defaultTo('[]');
    t.timestamp('updated_at').notNullable().defaultTo(knex.fn.now());
  });
};

exports.down = (knex) => knex.schema.dropTableIfExists('owner_decisions');
