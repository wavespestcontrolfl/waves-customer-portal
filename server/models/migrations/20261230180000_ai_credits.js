'use strict';

/** The API credit left on each of the owner's AI accounts, typed by him (services/ai-credits.js). */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('ai_credits')) return;
  await knex.schema.createTable('ai_credits', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.string('company', 20).notNullable();
    t.string('account', 120).notNullable();
    t.decimal('credit_left', 12, 2).notNullable();
    t.decimal('credit_total', 12, 2);
    t.date('expires_on');
    t.string('plan', 60);
    t.decimal('price', 12, 2);
    t.date('noted_on').notNullable();
    t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });
  // An account has at most one credit that comes with a plan and one that was bought. A second save must not count a plan twice.
  await knex.raw('CREATE UNIQUE INDEX ai_credits_one_each ON ai_credits (company, lower(account), (price IS NULL))');
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('ai_credits');
};
