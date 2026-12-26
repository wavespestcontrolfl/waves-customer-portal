/** Where a social video was posted (GATE_SOCIAL_VIDEOS): one row for a video on a site, claimed before the site is asked. */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('social_video_posts')) return;
  await knex.schema.createTable('social_video_posts', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('social_video_id').notNullable().references('id').inTable('social_videos').onDelete('CASCADE');
    t.string('platform').notNullable();
    t.string('status').notNullable().defaultTo('posting');
    t.string('post_id');
    t.timestamps(true, true);
    t.unique(['social_video_id', 'platform'], { indexName: 'social_video_posts_one_a_site' });
  });
  await knex.raw("ALTER TABLE social_video_posts ADD CONSTRAINT social_video_posts_status_check CHECK (status IN ('posting', 'posted', 'failed', 'unsure'))");
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('social_video_posts');
};
