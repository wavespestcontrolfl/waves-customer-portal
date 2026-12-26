/**
 * Social clips a technician films on a visit and the short videos made from them (GATE_SOCIAL_VIDEOS). One row per clip,
 * one live clip per visit; a rejected clip leaves room for another. Additive: nothing reads it while the gate is off.
 */
const STATUSES = ['queued', 'editing', 'held', 'ready', 'posting', 'posted', 'rejected', 'failed'];

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('social_videos')) return;
  await knex.schema.createTable('social_videos', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('scheduled_service_id').notNullable();
    t.uuid('technician_id');
    t.string('status', 15).notNullable().defaultTo('queued');
    t.string('clip_key').notNullable();
    t.string('content_type', 40).notNullable();
    t.bigInteger('bytes');
    t.timestamps(true, true);
    t.index(['status', 'created_at']);
  });
  await knex.raw(`ALTER TABLE social_videos ADD CONSTRAINT social_videos_status_check CHECK (status IN (${STATUSES.map((s) => `'${s}'`).join(', ')}))`);
  await knex.raw("CREATE UNIQUE INDEX social_videos_one_live_clip ON social_videos (scheduled_service_id) WHERE status <> 'rejected'");
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('social_videos');
};
