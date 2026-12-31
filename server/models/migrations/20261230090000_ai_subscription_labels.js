'use strict';

/** The plan and account the owner gave an AI subscription, kept per charge (services/ai-subscriptions.js). The books name neither. */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('ai_subscription_labels')) return;
  await knex.schema.createTable('ai_subscription_labels', (t) => {
    t.uuid('expense_id').primary().references('id').inTable('expenses').onDelete('CASCADE');
    t.string('plan', 60);
    t.string('account', 120);
    t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('ai_subscription_labels');
};
