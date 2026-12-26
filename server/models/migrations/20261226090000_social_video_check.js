/** What the check of a social video writes (GATE_SOCIAL_VIDEOS): its caption, and the areas the office asked to blur. */
const COLUMNS = {
  caption: (t) => t.text('caption'),
  // [{ at, until, box: { x, y, w, h } }]: seconds on the cut, box from 0 to 1 of the frame.
  blurs: (t) => t.jsonb('blurs').notNullable().defaultTo('[]'),
};

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('social_videos'))) return;
  for (const [name, add] of Object.entries(COLUMNS)) {
    if (!(await knex.schema.hasColumn('social_videos', name))) await knex.schema.alterTable('social_videos', add);
  }
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('social_videos'))) return;
  for (const name of Object.keys(COLUMNS)) {
    if (await knex.schema.hasColumn('social_videos', name)) await knex.schema.alterTable('social_videos', (t) => t.dropColumn(name));
  }
};
