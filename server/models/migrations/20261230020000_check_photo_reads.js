/**
 * What reading photos of checks costs (GATE_CHECK_PHOTO): one row per read, for the monthly limit. The photo is never kept,
 * and what was read is not either: the check number goes on the payment. Additive: nothing reads it while the gate is off.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('check_photo_reads')) return;
  await knex.schema.createTable('check_photo_reads', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('invoice_id').notNullable();
    t.uuid('technician_id');
    // The most the read can cost while it is out, then what it did cost.
    t.decimal('cost_cents', 10, 3).notNullable().defaultTo(0);
    t.timestamps(true, true);
    t.index('updated_at');
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('check_photo_reads');
};
