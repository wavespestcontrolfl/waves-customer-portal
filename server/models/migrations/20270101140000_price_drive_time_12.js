/**
 * Prices plan 12 minutes of driving a visit, was 20: the same number the margins use (owner 2027-01-01, "Yes, use 12 minutes").
 * New quotes only. Changes the row only while it still holds 20, so a value set in Settings since then stays.
 */
const KEY = 'global_drive_time';
const OLD = 20;
const NEW = 12;
const TAG = 'migration:20270101140000';

async function change(knex, from, to, reason) {
  const row = await knex('pricing_config').where({ config_key: KEY }).first();
  if (!row) return;
  const data = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
  if (Number(data?.value) !== from) return;
  const next = { ...data, value: to };
  await knex('pricing_config').where({ config_key: KEY }).update({ data: JSON.stringify(next), updated_at: knex.fn.now() });
  await knex('pricing_config_audit').insert({
    config_key: KEY, old_value: JSON.stringify(data), new_value: JSON.stringify(next), changed_by: TAG, reason,
  });
}

exports.up = (knex) => change(knex, OLD, NEW, 'Prices plan 12 minutes of driving a visit, like the margins (owner 2027-01-01)');

exports.down = async (knex) => {
  const mine = await knex('pricing_config_audit').where({ config_key: KEY, changed_by: TAG }).orderBy('id', 'desc').first('reason');
  if (mine && !mine.reason.startsWith('Rollback')) await change(knex, NEW, OLD, 'Rollback: prices plan 20 minutes of driving a visit');
};
