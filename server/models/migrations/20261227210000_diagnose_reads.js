// diagnose_reads: one row for each photo read on Diagnose, staff only, kept one year (owner 2026-12-27 "build it"). `shown` is the list on
// the screen, `tapped` what the person said it is ('not-sure' too), `owner_slug` the owner's own name for it. The photos are in storage
// under diagnose-reads/. services/diagnose-reads.js deletes both after a year.
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('diagnose_reads')) return;
  await knex.schema.createTable('diagnose_reads', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('technician_id').nullable().references('id').inTable('technicians').onDelete('SET NULL');
    t.uuid('scheduled_service_id').nullable().references('id').inTable('scheduled_services').onDelete('SET NULL');
    t.string('line', 20).nullable();
    t.string('shows', 20).notNullable();
    t.jsonb('photo_keys').notNullable().defaultTo('[]');
    t.jsonb('shown').notNullable().defaultTo('[]');
    t.string('opened', 80).nullable();
    t.string('tapped', 80).nullable();
    t.decimal('seconds_to_tap', 6, 1).nullable();
    t.uuid('used_product_id').nullable();
    t.string('owner_slug', 80).nullable();
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index('created_at');
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('diagnose_reads');
};
