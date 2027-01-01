/**
 * Bed Weed Control, the plan: its price a visit joins the one-time prices in pricing_config `area_addon_pricing` (owner 2027-01-01,
 * "Yes." to $79, $89 and $119 a visit for beds up to 1,000, 2,000 and 3,500 sq ft). A size list the office changed gets the price of the
 * owner's size that fits each one. Nothing sells it until GATE_BED_WEEDS is on. down() is a documented no-op: the row is admin-editable.
 */
const TAG = 'migration:20270101150000';
const REASON = 'Bed Weed Control plan: $79, $89 and $119 a visit, 6 visits a year (owner 2027-01-01)';
const CONFIG_KEY = 'area_addon_pricing';
const BY_SIZE = [[1000, 79], [2000, 89], [3500, 119]];
const priceFor = (size) => (BY_SIZE.find(([upTo]) => size <= upTo) || BY_SIZE[BY_SIZE.length - 1])[1];

exports.up = async function up(knex) {
  const row = await knex('pricing_config').where({ config_key: CONFIG_KEY }).forUpdate().first('data');
  const data = typeof row?.data === 'string' ? JSON.parse(row.data) : row?.data;
  const item = data?.items?.bed_pre_emergent;
  if (!item || item.planPrices || !Array.isArray(item.tiers)) return;
  const planPrices = item.tiers.map(priceFor);
  const next = { ...data, items: { ...data.items, bed_pre_emergent: { ...item, planPrices } } };
  await knex('pricing_config_audit').insert({ config_key: CONFIG_KEY, old_value: JSON.stringify(data), new_value: JSON.stringify(next), changed_by: TAG, reason: REASON });
  await knex('pricing_config').where({ config_key: CONFIG_KEY }).update({ data: JSON.stringify(next), updated_at: knex.fn.now() });
  await knex('pricing_changelog').insert({
    version_from: 'v4.9', version_to: 'v4.9', changed_by: TAG, category: 'rule', summary: REASON, affected_services: JSON.stringify(['bed_weed_control']),
    before_value: JSON.stringify({}), after_value: JSON.stringify({ bed_pre_emergent: { planPrices } }),
    rationale: 'Takes the WaveGuard 10/15/20% and does not count toward a tier. Never under $79 a visit after discounts.',
  });
};

exports.down = async function down() {};
