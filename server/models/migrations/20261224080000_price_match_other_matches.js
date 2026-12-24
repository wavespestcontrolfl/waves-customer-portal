/**
 * price_match_drafts.other_matches: the cheaper prices found with a draft that are not asked about (under $50 a year,
 * or past the top five). Same shape as `matches`. A draft replaced by a newer list gets status 'superseded'.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('price_match_drafts', 'other_matches')) return;
  await knex.schema.alterTable('price_match_drafts', (t) => { t.jsonb('other_matches').notNullable().defaultTo('[]'); });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn('price_match_drafts', 'other_matches'))) return;
  await knex.schema.alterTable('price_match_drafts', (t) => { t.dropColumn('other_matches'); });
};
