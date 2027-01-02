/**
 * Bed weed control: the owner's three sizes go with the owner's six prices (owner 2027-01-01). 20270101130000 added the prices and kept
 * the size list the row held, and skipped both when the office had changed the material cost. A size list of another length then has no
 * price for each size, and the whole area_addon_pricing row is refused. A row that already has the sizes and the prices is left alone.
 * down() is a documented no-op: the row is admin-editable.
 */
const TAG = 'migration:20270101141500';
const CONFIG_KEY = 'area_addon_pricing';
const SIZES = { tiers: [1000, 2000, 3500], ownVisitPrices: [149, 179, 219], addedPrices: [99, 129, 169] };

const hasPriceForEachSize = ({ tiers, ownVisitPrices, addedPrices }) => [ownVisitPrices, addedPrices]
  .every((prices) => Array.isArray(prices) && Array.isArray(tiers) && prices.length === tiers.length);

exports.up = async function up(knex) {
  const row = await knex('pricing_config').where({ config_key: CONFIG_KEY }).forUpdate().first('data');
  const data = typeof row?.data === 'string' ? JSON.parse(row.data) : row?.data;
  const item = data?.items?.bed_pre_emergent;
  if (!item || hasPriceForEachSize(item)) return;
  const next = { ...data, items: { ...data.items, bed_pre_emergent: { ...item, ...SIZES } } };
  await knex('pricing_config_audit').insert({
    config_key: CONFIG_KEY, old_value: JSON.stringify(data), new_value: JSON.stringify(next), changed_by: TAG,
    reason: 'Bed weed control has one price for each of the owner\'s three sizes (owner 2027-01-01)',
  });
  await knex('pricing_config').where({ config_key: CONFIG_KEY }).update({ data: JSON.stringify(next), updated_at: knex.fn.now() });
};

exports.down = async function down() {};

exports.SIZES = SIZES;
