// Sync pricing_config.waveguard_qualifying with the live WaveGuard rules:
// - Owner ruling 2026-08-29: rodent_bait is a full WaveGuard tier qualifier.
// - Owner ruling 2026-11-28: termite_bait counts toward tier with 0% discount
//   on new quotes; palm_injection is not a qualifier (flat Gold+ credit only).

const PRIOR_SERVICES = ['lawn_care', 'pest_control', 'tree_shrub', 'mosquito', 'termite_bait'];
const PRIOR_NOTE = 'Palm injection and rodent bait are NOT qualifiers';

const UPDATED_SERVICES = ['lawn_care', 'pest_control', 'tree_shrub', 'mosquito', 'termite_bait', 'rodent_bait'];
const UPDATED_NOTE = 'Owner rulings 2026-08-29 & 2026-11-28: rodent_bait is a full WaveGuard qualifier; termite_bait counts toward tier with 0% discount on new quotes; palm_injection is not a qualifier (flat Gold+ credit only).';

exports.up = async function up(knex) {
  const row = await knex('pricing_config').where({ config_key: 'waveguard_qualifying' }).first();
  if (!row) return;
  const existingData = typeof row.data === 'string' ? JSON.parse(row.data) : (row.data || {});
  const nextData = {
    ...existingData,
    services: UPDATED_SERVICES,
    note: UPDATED_NOTE,
  };
  await knex('pricing_config')
    .where({ config_key: 'waveguard_qualifying' })
    .update({
      data: JSON.stringify(nextData),
      updated_at: knex.fn.now(),
    });
};

exports.down = async function down(knex) {
  const row = await knex('pricing_config').where({ config_key: 'waveguard_qualifying' }).first();
  if (!row) return;
  const existingData = typeof row.data === 'string' ? JSON.parse(row.data) : (row.data || {});
  const prevData = {
    ...existingData,
    services: PRIOR_SERVICES,
    note: PRIOR_NOTE,
  };
  await knex('pricing_config')
    .where({ config_key: 'waveguard_qualifying' })
    .update({
      data: JSON.stringify(prevData),
      updated_at: knex.fn.now(),
    });
};
