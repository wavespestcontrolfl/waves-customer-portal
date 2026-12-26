// A new home German roach cleanout is one price, two visits (owner 2026-12-26: "Yes, change them both").
//
// The catalog row stops quoting the retired levels, and pricing_config.onetime_german_roach goes: nothing reads it.
// Every row changed here is copied to pricing_config_audit first, and down() puts back exactly that copy. A row an
// admin has since edited, or that was already missing, is left alone.

const TAG = 'migration:20261226200000';
const CHANGED = 'German roach home cleanout is one price, two visits (owner 2026-12-26)';
const RESTORED = 'Rollback: restored';
const SERVICE = 'german_roach';
const CONFIG = 'onetime_german_roach';
const FIELDS = ['price_range_max', 'description', 'internal_notes'];
const NEXT = {
  price_range_max: 350,
  description: 'Two-visit German cockroach cleanout for homes at one all-in price, with the follow-up treatment scheduled about 14 days after the first to break the breeding cycle.',
  internal_notes: 'Homes: $350, 2 visits via priceGermanRoach. Quotes saved before 2026-12-26 keep their own price and visits. Restaurants: priceCommercialGermanRoach. Distinct from the retired pest_initial_german_knockdown row (archived by the 2026-07-30 roach ruling — leave archived).',
};

const record = (knex, key, reason, { from = null, to = null }) => knex('pricing_config_audit').insert({
  config_key: key,
  old_value: from && JSON.stringify(from),
  new_value: to && JSON.stringify(to),
  changed_by: TAG,
  reason,
});

const same = (row, want) => FIELDS.every((field) => (field === 'price_range_max'
  ? Number(row[field]) === Number(want[field])
  : row[field] === want[field]));

// What the latest up() replaced under this key, unless a down() already put it back.
async function replacedValue(knex, key) {
  const last = await knex('pricing_config_audit').where({ config_key: key, changed_by: TAG }).orderBy('id', 'desc').first();
  if (!last || last.reason !== CHANGED) return null;
  return typeof last.old_value === 'string' ? JSON.parse(last.old_value) : last.old_value;
}

exports.up = async function up(knex) {
  const row = await knex('services').where({ service_key: SERVICE }).first(FIELDS);
  if (row && !same(row, NEXT)) {
    await record(knex, `service:${SERVICE}`, CHANGED, { from: row, to: NEXT });
    await knex('services').where({ service_key: SERVICE }).update({ ...NEXT, updated_at: knex.fn.now() });
  }
  const config = await knex('pricing_config').where({ config_key: CONFIG }).first();
  if (config) {
    await record(knex, CONFIG, CHANGED, { from: config });
    await knex('pricing_config').where({ config_key: CONFIG }).del();
  }
};

exports.down = async function down(knex) {
  const was = await replacedValue(knex, `service:${SERVICE}`);
  const row = was && await knex('services').where({ service_key: SERVICE }).first(FIELDS);
  if (row && same(row, NEXT)) {
    await knex('services').where({ service_key: SERVICE }).update({ ...was, updated_at: knex.fn.now() });
    await record(knex, `service:${SERVICE}`, RESTORED, { from: NEXT, to: was });
  }
  const config = await replacedValue(knex, CONFIG);
  if (config) {
    const data = typeof config.data === 'string' ? config.data : JSON.stringify(config.data);
    await knex('pricing_config').insert({ ...config, data }).onConflict('config_key').ignore();
    await record(knex, CONFIG, RESTORED, { to: config });
  }
};
