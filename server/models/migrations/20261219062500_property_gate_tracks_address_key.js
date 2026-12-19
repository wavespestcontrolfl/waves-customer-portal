/**
 * Binds property_gate_tracks rows to the property's address_key at capture time
 * so an in-place customer address move inside the same community never replays
 * the previous home's recorded driveway track.
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('property_gate_tracks'))) return;
  if (!(await knex.schema.hasColumn('property_gate_tracks', 'address_key'))) {
    await knex.schema.alterTable('property_gate_tracks', (t) => {
      t.text('address_key');
    });
  }
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('property_gate_tracks'))) return;
  if (await knex.schema.hasColumn('property_gate_tracks', 'address_key')) {
    await knex.schema.alterTable('property_gate_tracks', (t) => {
      t.dropColumn('address_key');
    });
  }
};
