/**
 * A suggested fix the owner says yes or no to in Agents, Waiting (owner 2026-12-30). `suggestion` is the fix in plain words with
 * the pull request and commit it was tested on ({ title, from, to, tested, right, pr_number, commit }). `owner_answer` is his tap
 * on exactly that; a new suggestion clears it.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('ai_fix_proposals', 'suggestion')) return;
  await knex.schema.alterTable('ai_fix_proposals', (t) => {
    t.jsonb('suggestion');
    t.string('owner_answer', 10);
    t.timestamp('owner_answered_at', { useTz: true });
  });
  await knex.raw("ALTER TABLE ai_fix_proposals ADD CONSTRAINT ai_fix_proposals_owner_answer_check CHECK (owner_answer IS NULL OR (owner_answer IN ('yes', 'no') AND suggestion IS NOT NULL))");
};

exports.down = async function down(knex) {
  await knex.raw('ALTER TABLE ai_fix_proposals DROP CONSTRAINT IF EXISTS ai_fix_proposals_owner_answer_check');
  await knex.schema.alterTable('ai_fix_proposals', (t) => t.dropColumns('suggestion', 'owner_answer', 'owner_answered_at'));
};
