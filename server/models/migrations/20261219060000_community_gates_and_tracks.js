/**
 * Community entry/exit gates, per-home recorded inside tracks, and field
 * gate observations (owner ruling 2026-12-19, "ok option 1").
 * Decouples gate geography from neighborhood_access keypad codes.
 */
async function createCommunityGates(knex) {
  if (await knex.schema.hasTable('community_gates')) return;
  await knex.schema.createTable('community_gates', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('neighborhood_id').notNullable().references('id').inTable('neighborhoods').onDelete('CASCADE');
    t.string('label', 80).notNullable().defaultTo('Main visitor gate');
    t.boolean('entry_ok').notNullable().defaultTo(false);
    t.boolean('exit_ok').notNullable().defaultTo(false);
    t.text('status').notNullable().defaultTo('observed');
    t.text('access_kind').notNullable().defaultTo('unknown');
    t.decimal('lat', 9, 6).notNullable();
    t.decimal('lng', 9, 6).notNullable();
    t.specificType('approach_bearing', 'smallint');
    t.string('lane_note', 240);
    t.jsonb('hours_rule');
    t.string('source', 24).notNullable().defaultTo('bouncie');
    t.integer('observed_days').notNullable().defaultTo(0);
    t.integer('median_dwell_sec');
    t.timestamp('last_observed_at', { useTz: true });
    t.timestamp('verified_at', { useTz: true });
    t.uuid('verified_by');
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index(['neighborhood_id', 'status'], 'idx_community_gates_nb_status');
    t.index(['status'], 'idx_community_gates_status');
  });
  await knex.raw(`ALTER TABLE community_gates
    ADD CONSTRAINT community_gates_status_chk CHECK (status IN ('observed', 'verified', 'disputed', 'temp_closed', 'restricted')),
    ADD CONSTRAINT community_gates_access_kind_chk CHECK (access_kind IN ('guardhouse', 'keypad', 'qr_pass', 'open_exit', 'resident_only', 'vendor', 'unknown')),
    ADD CONSTRAINT community_gates_source_chk CHECK (source IN ('bouncie', 'office', 'tech')),
    ADD CONSTRAINT community_gates_coords_chk CHECK (lat >= -90 AND lat <= 90 AND lng >= -180 AND lng <= 180 AND NOT (lat = 0 AND lng = 0)),
    ADD CONSTRAINT community_gates_bearing_chk CHECK (approach_bearing IS NULL OR (approach_bearing >= 0 AND approach_bearing <= 359))`);
}

async function createPropertyGateTracks(knex) {
  if (await knex.schema.hasTable('property_gate_tracks')) return;
  await knex.schema.createTable('property_gate_tracks', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('property_id').notNullable().unique().references('id').inTable('customer_properties').onDelete('CASCADE');
    t.uuid('entry_gate_id').references('id').inTable('community_gates').onDelete('SET NULL');
    t.uuid('exit_gate_id').references('id').inTable('community_gates').onDelete('SET NULL');
    t.jsonb('inside_track').notNullable().defaultTo(knex.raw("'[]'::jsonb"));
    t.string('track_source', 24).notNullable().defaultTo('bouncie');
    t.timestamp('recorded_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });
  await knex.raw("ALTER TABLE property_gate_tracks ADD CONSTRAINT property_gate_tracks_source_chk CHECK (track_source IN ('bouncie', 'tech_phone', 'office'))");
}

async function createGateObservations(knex) {
  if (await knex.schema.hasTable('gate_observations')) return;
  await knex.schema.createTable('gate_observations', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('community_gate_id').references('id').inTable('community_gates').onDelete('SET NULL');
    t.uuid('neighborhood_id').notNullable().references('id').inTable('neighborhoods').onDelete('CASCADE');
    t.uuid('property_id').references('id').inTable('customer_properties').onDelete('SET NULL');
    t.uuid('technician_id');
    t.text('direction').notNullable();
    t.text('outcome').notNullable();
    t.integer('dwell_sec');
    t.decimal('lat', 9, 6);
    t.decimal('lng', 9, 6);
    t.string('note', 240);
    t.timestamp('observed_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index(['neighborhood_id', 'observed_at'], 'idx_gate_observations_nb_time');
    t.index(['community_gate_id'], 'idx_gate_observations_gate');
  });
  await knex.raw(`ALTER TABLE gate_observations
    ADD CONSTRAINT gate_observations_direction_chk CHECK (direction IN ('entry', 'exit', 'report')),
    ADD CONSTRAINT gate_observations_outcome_chk CHECK (outcome IN ('crossed', 'resident_only', 'closed', 'guard_denied', 'wrong_turn', 'verified_here', 'other')),
    ADD CONSTRAINT gate_observations_coords_chk CHECK ((lat IS NULL AND lng IS NULL) OR (lat >= -90 AND lat <= 90 AND lng >= -180 AND lng <= 180 AND NOT (lat = 0 AND lng = 0)))`);
}

exports.up = async function up(knex) {
  await createCommunityGates(knex);
  await createPropertyGateTracks(knex);
  await createGateObservations(knex);
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('gate_observations');
  await knex.schema.dropTableIfExists('property_gate_tracks');
  await knex.schema.dropTableIfExists('community_gates');
};
