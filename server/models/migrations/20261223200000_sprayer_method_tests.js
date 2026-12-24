// Water tests of a sprayer for ONE way of spraying (owner 2026-12-23): kept by sprayer, method, nozzle, pressure and technician.
// Apart from equipment_calibrations, whose one active number per sprayer the lawn plan, the job card and the reports read.
// No rows are seeded: the 1.5 gal per 1,000 sq ft pest band is a target until a sprayer is tested (services/pest-band-sprayer.js).
const TABLE = 'sprayer_method_tests';

exports.up = async function up(knex) {
  if (await knex.schema.hasTable(TABLE)) return;
  await knex.schema.createTable(TABLE, (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('equipment_system_id').notNullable().references('id').inTable('equipment_systems').onDelete('CASCADE');
    t.string('application_method', 40).notNullable();
    t.string('nozzle_name', 80).notNullable();
    t.string('pressure_setting', 80).notNullable();
    // NULL: the test stands for every technician.
    t.uuid('technician_id').references('id').inTable('technicians').onDelete('CASCADE');
    t.decimal('test_area_sqft', 10, 2).notNullable();
    t.decimal('captured_gallons', 8, 3).notNullable();
    t.decimal('gal_per_1000', 8, 3).notNullable();
    t.string('notes', 80);
    t.boolean('active').notNullable().defaultTo(true);
    t.uuid('recorded_by').references('id').inTable('technicians').onDelete('SET NULL');
    t.timestamp('tested_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamps(true, true);
  });
  await knex.raw(`CREATE UNIQUE INDEX idx_sprayer_method_tests_one_active ON ${TABLE}
    (equipment_system_id, application_method, nozzle_name, pressure_setting, COALESCE(technician_id::text, '')) WHERE active`);
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE);
};
