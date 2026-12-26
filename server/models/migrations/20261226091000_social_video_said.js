/**
 * What the word check found said in a social video (GATE_SOCIAL_VIDEOS): [{ text, at, until }], null until it has run.
 * Kept apart from `problems`, which each edit replaces: a blur cannot take back what was said.
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('social_videos')) || (await knex.schema.hasColumn('social_videos', 'said'))) return;
  await knex.schema.alterTable('social_videos', (t) => t.jsonb('said'));
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('social_videos')) || !(await knex.schema.hasColumn('social_videos', 'said'))) return;
  await knex.schema.alterTable('social_videos', (t) => t.dropColumn('said'));
};
