'use strict';

// Preserve paid AI run history across draft estimate deletions so deleting a
// draft can never reset the global 40-run Eastern daily AI caption cap.
exports.up = async function up(knex) {
  await knex.schema.alterTable('estimate_walkthrough_ai_runs', (table) => {
    table.dropForeign('estimate_id');
  });
  await knex.raw('ALTER TABLE estimate_walkthrough_ai_runs ALTER COLUMN estimate_id DROP NOT NULL');
  await knex.schema.alterTable('estimate_walkthrough_ai_runs', (table) => {
    table.foreign('estimate_id').references('id').inTable('estimates').onDelete('SET NULL');
  });
};

exports.down = async function down(knex) {
  await knex('estimate_walkthrough_ai_runs').whereNull('estimate_id').del();
  await knex.schema.alterTable('estimate_walkthrough_ai_runs', (table) => {
    table.dropForeign('estimate_id');
  });
  await knex.raw('ALTER TABLE estimate_walkthrough_ai_runs ALTER COLUMN estimate_id SET NOT NULL');
  await knex.schema.alterTable('estimate_walkthrough_ai_runs', (table) => {
    table.foreign('estimate_id').references('id').inTable('estimates').onDelete('CASCADE');
  });
};
