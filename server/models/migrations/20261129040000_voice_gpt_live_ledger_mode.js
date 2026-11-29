/**
 * 20261129040000: partition voice_gpt_live_ledger by mode ('sandbox' | 'production').
 *
 * Existing rows belong to the $5 practice/trial sandbox ('sandbox'). Production
 * GPT-Live Marin (GATE_VOICE_GPT_LIVE_PRODUCTION, owner 2026-11-29) writes
 * mode = 'production' and enforces a separate ET calendar-month cap
 * (VOICE_GPT_LIVE_MONTHLY_BUDGET_USD, default $50) so sandbox testing and
 * live customer calls never exhaust each other's budget.
 *
 * Like 20261120020000_voice_gpt_live_ledger.js, this spend ledger migration is
 * permanent: down() always refuses so a rollback can never erase billed spend.
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('voice_gpt_live_ledger'))) return;
  if (!(await knex.schema.hasColumn('voice_gpt_live_ledger', 'mode'))) {
    await knex.schema.alterTable('voice_gpt_live_ledger', (table) => {
      table.string('mode', 16).notNullable().defaultTo('sandbox');
      table.index(['mode', 'created_at'], 'voice_gpt_live_ledger_mode_created_idx');
    });
  }
};

exports.down = async function down() {
  throw new Error('voice_gpt_live_ledger.mode is part of the permanent spend ledger: roll forward, not back');
};
