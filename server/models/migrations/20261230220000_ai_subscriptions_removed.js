'use strict';

/** The day the owner took a subscription off his list (services/ai-subscriptions.js). A charge after that day shows it again. */
exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('ai_subscription_labels', 'removed_on')) return;
  await knex.schema.alterTable('ai_subscription_labels', (t) => { t.date('removed_on'); });
};

exports.down = async function down(knex) {
  if (await knex.schema.hasColumn('ai_subscription_labels', 'removed_on')) await knex.schema.alterTable('ai_subscription_labels', (t) => { t.dropColumn('removed_on'); });
};
