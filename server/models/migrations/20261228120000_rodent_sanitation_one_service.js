/**
 * Rodent Sanitation is one service (owner 2026-12-27: "rodent sanitation, one. For the light, standard, heavy ... we need to
 * have a variable"). The Standard row becomes it: it loses the size from its name, takes any length of job the three had, and
 * is the one a quote's `rodent_sanitation` line books as (no row was, because three could claim it). The size stays on the
 * quote, where it sets the price. Light and Heavy stay in the table for the visits that have them.
 *
 * Each field changes only while it still reads as it did, so an office edit stays. down() puts back what up() changed.
 */
const KEY = 'rodent_sanitation_standard';
const ENGINE_KEY = 'rodent_sanitation';
const STATE_KEY = 'migration.20261228120000.state';
const CHANGES = [
  ['name', 'Rodent Sanitation Service — Standard', 'Rodent Sanitation Service'],
  ['short_name', 'Sanitize Std', 'Rodent Sanitation'],
  ['min_duration_minutes', 240, 120],
  ['max_duration_minutes', 360, 720],
];
const OLD_DESCRIPTION = 'Standard-tier dropping cleanup';
const DESCRIPTION = 'Rodent droppings and nesting cleaned up with bleach and wiped down by hand. Priced by the area, the debris and how hard it is to reach.';

async function ready(knex) {
  return (await knex.schema.hasTable('services')) && (await knex.schema.hasTable('system_settings'))
    && (await knex.schema.hasColumn('services', 'engine_keys'));
}
const holdsKey = (knex) => knex('services').whereRaw('engine_keys @> ?::jsonb', [JSON.stringify([ENGINE_KEY])]);
const keysJson = (keys) => (keys.length ? JSON.stringify(keys) : null);

exports.up = async function up(knex) {
  if (!(await ready(knex)) || (await knex('system_settings').where({ key: STATE_KEY }).first('key'))) return;
  // engine_keys has no unique index, so two rows must never both hold the key: no other edit runs between the read and the write.
  await knex.raw('LOCK TABLE services IN SHARE ROW EXCLUSIVE MODE');
  const row = await knex('services').where({ service_key: KEY, is_active: true }).first();
  if (!row) return;
  const before = Object.fromEntries(CHANGES.filter(([field, from]) => row[field] === from).map(([field, from]) => [field, from]));
  const patch = Object.fromEntries(CHANGES.filter(([field]) => field in before).map(([field, , to]) => [field, to]));
  if (String(row.description || '').startsWith(OLD_DESCRIPTION)) {
    before.description = row.description;
    patch.description = DESCRIPTION;
  }
  const linked = !(await holdsKey(knex).first('id'));
  if (linked) patch.engine_keys = keysJson([...(row.engine_keys || []), ENGINE_KEY]);
  await knex('services').where({ id: row.id }).update({ ...patch, updated_at: knex.fn.now() });
  await knex('system_settings').insert({ key: STATE_KEY, value: JSON.stringify({ before, linked }) });
};

exports.down = async function down(knex) {
  const state = (await ready(knex)) && (await knex('system_settings').where({ key: STATE_KEY }).first('value'));
  if (!state) return;
  const { before, linked } = JSON.parse(state.value);
  const row = await knex('services').where({ service_key: KEY }).first();
  if (row) {
    const now = { ...Object.fromEntries(CHANGES.map(([field, , to]) => [field, to])), description: DESCRIPTION };
    const patch = Object.fromEntries(Object.entries(before).filter(([field]) => row[field] === now[field]));
    if (linked) patch.engine_keys = keysJson((row.engine_keys || []).filter((key) => key !== ENGINE_KEY));
    await knex('services').where({ id: row.id }).update({ ...patch, updated_at: knex.fn.now() });
  }
  await knex('system_settings').where({ key: STATE_KEY }).del();
};
