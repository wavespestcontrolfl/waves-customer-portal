/**
 * Which key each AI call billed: 'credit' (free plan credit) or 'main'
 * (services/llm/billed-key.js). NULL = recorded before this column, or not
 * known. Additive, nullable, IF NOT EXISTS.
 */

const TABLE = 'llm_dispatch_log';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  await knex.raw(`ALTER TABLE ${TABLE} ADD COLUMN IF NOT EXISTS billed_key VARCHAR(10)`);
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  await knex.raw(`ALTER TABLE ${TABLE} DROP COLUMN IF EXISTS billed_key`);
};
