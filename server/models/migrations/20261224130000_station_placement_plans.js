/**
 * station_placement_plans: bait stations PLANNED by AI for one install visit (GATE_STATION_AI_PLACEMENT, owner 2026-12-24).
 * One open row per visit and program, written before the paid call. A paid answer belongs to the home (`home`, the map's rounded
 * centre): when the visit is rebooked its row moves to the new visit, so a home is not paid for twice.
 *
 * status: claimed (photo and call in progress), submitted (batch_name holds the call), planned (spots are ready),
 *         blank (no reliable outline; reason says why; the map stays empty), recorded (the finished visit saved them),
 *         unused (the visit is no longer that home's install; a later one can take the answer over).
 * spots:  [circle shapes in the termite_stations.geometry_image contract]. A plan is never an installed station.
 * photo:  the frame the answer is measured in. answer: what the model said. rates: the model and the prices the call was sent at.
 * cost_cents: the most the call can cost while it is out, then the real cost.
 * It holds no name or address, only the visit id and the home's point on the map. A deleted visit leaves its row, so the month's spend still counts it.
 * Additive; down drops the table.
 */
const TABLE = 'station_placement_plans';

exports.up = async function up(knex) {
  if (await knex.schema.hasTable(TABLE)) return;
  await knex.schema.createTable(TABLE, (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('scheduled_service_id').references('id').inTable('scheduled_services').onDelete('SET NULL');
    t.string('program', 20).notNullable();
    t.string('status', 20).notNullable();
    t.string('reason', 40);
    t.string('batch_name', 200);
    t.string('home', 40);
    t.jsonb('photo');
    t.jsonb('answer');
    t.jsonb('rates');
    t.jsonb('spots');
    t.integer('quoted_count');
    t.decimal('cost_cents', 8, 3).notNullable().defaultTo(0);
    t.timestamps(true, true);
    t.index(['status'], 'station_placement_plans_status_idx');
    t.index(['home', 'program'], 'station_placement_plans_home_idx');
  });
  await knex.raw(`CREATE UNIQUE INDEX station_placement_plans_visit_program ON ${TABLE} (scheduled_service_id, program) WHERE status <> 'unused'`);
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE);
};
