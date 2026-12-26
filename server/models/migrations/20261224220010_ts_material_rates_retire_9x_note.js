// The Settings note on the Tree & Shrub material rates says 9x is "a live,
// customer-selectable upsell". The owner took 9 visits off new sales on
// 2026-12-24 (see 20261224220000). Text only, with its audit row, as
// 20260924020020 did for 4x: every number in the row is kept, and a note an
// admin has since rewritten is left alone.

const { NEW_NOTE: OLD_NOTE } = require('./20260924020020_ts_material_rates_retire_light_note');

const MIGRATION_TAG = 'migration:20261224220010';
const KEY = 'ts_material_rates';
const LIVE_9X = 'Enhanced 9x is a live, customer-selectable upsell (owner directive 2026-07-23), never auto-recommended.';
const RETIRED_9X = 'Enhanced 9x is RETIRED for new sales (owner directive 2026-12-24), kept only to replay saved data.';
const NEW_NOTE = OLD_NOTE.replace(LIVE_9X, RETIRED_9X);

async function swapNote(knex, from, to, reason) {
  if (!(await knex.schema.hasTable('pricing_config'))) return;
  // forUpdate: an admin edit saved between the read and this whole-JSON write must not be lost.
  const row = await knex('pricing_config').where({ config_key: KEY }).forUpdate().first();
  const data = typeof row?.data === 'string' ? JSON.parse(row.data) : row?.data;
  if (data?.note !== from) return;
  const next = { ...data, note: to };
  await knex('pricing_config').where({ config_key: KEY }).update({ data: JSON.stringify(next), updated_at: knex.fn.now() });
  if (!(await knex.schema.hasTable('pricing_config_audit'))) return;
  await knex('pricing_config_audit').insert({
    config_key: KEY, old_value: JSON.stringify(data), new_value: JSON.stringify(next), changed_by: MIGRATION_TAG, reason,
  });
}

exports.up = (knex) => swapNote(knex, OLD_NOTE, NEW_NOTE, 'Correct the T&S material-rates note: 9x is retired for new sales (owner 2026-12-24). No number changes.');
exports.down = (knex) => swapNote(knex, NEW_NOTE, OLD_NOTE, `${MIGRATION_TAG} down: restore the earlier T&S material-rates note text`);
exports.OLD_NOTE = OLD_NOTE;
exports.NEW_NOTE = NEW_NOTE;
