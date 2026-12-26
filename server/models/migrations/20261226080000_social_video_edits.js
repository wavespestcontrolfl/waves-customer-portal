/** What the edit of a social clip makes (GATE_SOCIAL_VIDEOS): the cut without words on it, the finished video, its cover, and the timed words. */
const COLUMNS = {
  attempts: (t) => t.integer('attempts').notNullable().defaultTo(0),
  cut_key: (t) => t.string('cut_key'),
  video_key: (t) => t.string('video_key'),
  poster_key: (t) => t.string('poster_key'),
  headline: (t) => t.string('headline'),
  words: (t) => t.jsonb('words'),
  seconds: (t) => t.decimal('seconds', 7, 2),
  // [{ text, at }]: why the video waits for a person, `at` in seconds on the finished video.
  problems: (t) => t.jsonb('problems').notNullable().defaultTo('[]'),
};

const present = async (knex, wanted) => {
  const names = [];
  for (const name of Object.keys(COLUMNS)) if (await knex.schema.hasColumn('social_videos', name) === wanted) names.push(name);
  return names;
};

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('social_videos'))) return;
  const missing = await present(knex, false);
  if (missing.length) await knex.schema.alterTable('social_videos', (t) => missing.forEach((name) => COLUMNS[name](t)));
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('social_videos'))) return;
  const there = await present(knex, true);
  if (there.length) await knex.schema.alterTable('social_videos', (t) => t.dropColumns(...there));
};
