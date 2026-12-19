/**
 * Tightens CHECK constraints on community_gates and gate_observations
 * (follow-up to frozen migration 20261219060000):
 *  - Rejects single-NULL coordinate pairs in gate_observations (SQL 3-valued logic).
 *  - Prevents resident_only rows from being marked verified or entry/exit-allowed.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('gate_observations')) {
    await knex.raw('ALTER TABLE gate_observations DROP CONSTRAINT IF EXISTS gate_observations_coords_chk');
    await knex.raw(`ALTER TABLE gate_observations
      ADD CONSTRAINT gate_observations_coords_chk
      CHECK ((lat IS NULL AND lng IS NULL) OR (lat IS NOT NULL AND lng IS NOT NULL AND lat >= -90 AND lat <= 90 AND lng >= -180 AND lng <= 180 AND NOT (lat = 0 AND lng = 0)))`);
  }
  if (await knex.schema.hasTable('community_gates')) {
    await knex.raw('ALTER TABLE community_gates DROP CONSTRAINT IF EXISTS community_gates_resident_only_chk');
    await knex.raw(`ALTER TABLE community_gates
      ADD CONSTRAINT community_gates_resident_only_chk
      CHECK (access_kind <> 'resident_only' OR (entry_ok = false AND exit_ok = false AND status <> 'verified'))`);
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasTable('community_gates')) {
    await knex.raw('ALTER TABLE community_gates DROP CONSTRAINT IF EXISTS community_gates_resident_only_chk');
  }
  if (await knex.schema.hasTable('gate_observations')) {
    await knex.raw('ALTER TABLE gate_observations DROP CONSTRAINT IF EXISTS gate_observations_coords_chk');
    await knex.raw(`ALTER TABLE gate_observations
      ADD CONSTRAINT gate_observations_coords_chk
      CHECK ((lat IS NULL AND lng IS NULL) OR (lat >= -90 AND lat <= 90 AND lng >= -180 AND lng <= 180 AND NOT (lat = 0 AND lng = 0)))`);
  }
};
