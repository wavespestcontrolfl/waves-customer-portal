/**
 * A trenching quote books as Termite Liquid Treatment (owner 2026-12-28: "we do need to merge liquid trenching into liquid
 * treatment"). The estimate engine's `trenching` line finds its service through services.engine_keys, which named Termite
 * Trenching. Trenching is no longer sold, so the link moves. Prices, sent quotes and visits already booked are not touched.
 *
 * Moves only when Liquid Treatment is an active row, or a new sale would lose its service. down() puts back what up() moved.
 */
const KEY = 'trenching';
const FROM = 'termite_trenching';
const TO = 'termite_liquid';
const STATE_KEY = 'migration.20261228100000.state';

const keysOf = (row) => (Array.isArray(row.engine_keys) ? row.engine_keys : []);

async function ready(knex) {
  return (await knex.schema.hasTable('services')) && (await knex.schema.hasTable('system_settings'))
    && (await knex.schema.hasColumn('services', 'engine_keys'));
}

async function moveKey(knex, from, to) {
  const write = (row, keys) => knex('services').where({ id: row.id })
    .update({ engine_keys: keys.length ? JSON.stringify(keys) : null, updated_at: knex.fn.now() });
  await write(from, keysOf(from).filter((key) => key !== KEY));
  if (!keysOf(to).includes(KEY)) await write(to, [...keysOf(to), KEY]);
}

async function rows(knex) {
  // engine_keys has no unique index, so two rows must never both hold the key: no other edit runs between the read and the move.
  await knex.raw('LOCK TABLE services IN SHARE ROW EXCLUSIVE MODE');
  const found = await knex('services').whereIn('service_key', [FROM, TO]).select('id', 'service_key', 'is_active', 'engine_keys');
  return [FROM, TO].map((key) => found.find((row) => row.service_key === key));
}

exports.up = async function up(knex) {
  if (!(await ready(knex))) return;
  const [trenching, liquid] = await rows(knex);
  if (!trenching || !liquid?.is_active || !keysOf(trenching).includes(KEY)) return;
  await moveKey(knex, trenching, liquid);
  await knex('system_settings').insert({ key: STATE_KEY, value: JSON.stringify({ moved: true }) });
};

exports.down = async function down(knex) {
  if (!(await ready(knex)) || !(await knex('system_settings').where({ key: STATE_KEY }).first('key'))) return;
  const [trenching, liquid] = await rows(knex);
  if (trenching && liquid && keysOf(liquid).includes(KEY)) await moveKey(knex, liquid, trenching);
  await knex('system_settings').where({ key: STATE_KEY }).del();
};
