/**
 * What a technician films or photographs on Complete service for AI to read (GATE_VISIT_CAPTURE): one row per read, with
 * what the read found and what it cost. Additive: nothing reads it while the gate is off.
 */
const STATUSES = ['waiting', 'reading', 'ready', 'failed'];

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('visit_captures')) return;
  await knex.schema.createTable('visit_captures', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('scheduled_service_id').notNullable();
    t.uuid('technician_id');
    t.string('work', 30).notNullable();
    t.string('status', 15).notNullable().defaultTo('waiting');
    t.integer('attempts').notNullable().defaultTo(0);
    // The video, in private storage. Null for photos, which the visit keeps itself.
    t.string('video_key');
    t.string('content_type', 40);
    t.bigInteger('bytes');
    // The most the read can cost while it is out, then what it did cost.
    t.decimal('cost_cents', 10, 3).notNullable().defaultTo(0);
    t.jsonb('result');
    t.string('problem', 200);
    t.timestamps(true, true);
    t.index(['scheduled_service_id', 'created_at']);
    t.index('created_at');
  });
  await knex.raw(`ALTER TABLE visit_captures ADD CONSTRAINT visit_captures_status_check CHECK (status IN (${STATUSES.map((s) => `'${s}'`).join(', ')}))`);
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('visit_captures');
};
