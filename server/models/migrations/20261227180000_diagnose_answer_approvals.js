// diagnose_answer_approvals: which Diagnose answers the owner approved (owner 2026-12-27 "build it": he approves each line before a
// technician sees it). The answers themselves are in data/diagnose-answers.json. `content_hash` is the line as he read it, so a line
// that changes later waits for him again. The table starts empty: every answer reads Ask Adam. Nothing else references it.
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('diagnose_answer_approvals')) return;
  await knex.schema.createTable('diagnose_answer_approvals', (t) => {
    t.string('slug', 80).primary();
    t.string('content_hash', 64).notNullable();
    t.uuid('approved_by').nullable();
    t.timestamp('approved_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('diagnose_answer_approvals');
};
