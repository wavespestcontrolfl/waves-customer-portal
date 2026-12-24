/**
 * New termite trenching quotes start at 1 ft of treatment depth, not 6 in (owner 2026-12-23: "do your picks"). The label's 4 gal
 * per 10 linear ft is per foot of depth, so the 6 in start quoted half the product. The price basis does not move: the baseline
 * stays 0.5 ft and each half foot past it adds 15%, so a 1 ft quote is 15% over a 6 in one.
 *
 * db-bridge loads pricing_config over constants.js, so the stored default must follow the code. It is rewritten only while it still
 * holds 0.5: a depth an admin set some other way stays. Saved quotes keep the depth they were priced at (trenchingRenewalReplay).
 */
const TAG = 'migration:20261223193000_termite_quote_depth_one_foot';
const KEY = 'onetime_trenching';
const FIELD = 'default_trench_depth_ft';
const REASON = 'Owner 2026-12-23: new termite trenching quotes start at 1 ft of treatment depth. The label volume is per foot of depth; 6 in quoted half the product.';
const CHANGELOG = {
  version_from: 'v4.9',
  version_to: 'v4.9',
  changed_by: TAG,
  category: 'rule',
  summary: 'Trenching: new quotes start at 1 ft of treatment depth instead of 6 in (15% more at the same footage).',
};

const parse = (data) => (typeof data === 'string' ? JSON.parse(data) : data) || {};

async function moveDepth(knex, from, to) {
  if (!(await knex.schema.hasTable('pricing_config'))) return null;
  const row = await knex('pricing_config').where({ config_key: KEY }).forUpdate().first('data');
  const data = row && parse(row.data);
  // db-bridge reads the camelCase key first, so a row that has one was edited by hand.
  if (!data || data.defaultTrenchDepthFt !== undefined || Number(data[FIELD]) !== from) return null;
  const next = { ...data, [FIELD]: to };
  await knex('pricing_config').where({ config_key: KEY }).update({ data: JSON.stringify(next), updated_at: knex.fn.now() });
  return { data, next };
}

exports.up = async function up(knex) {
  const moved = await moveDepth(knex, 0.5, 1);
  if (!moved) return;
  if (await knex.schema.hasTable('pricing_config_audit')) {
    await knex('pricing_config_audit').insert({
      config_key: KEY, old_value: JSON.stringify(moved.data), new_value: JSON.stringify(moved.next), changed_by: TAG, reason: REASON,
    });
  }
  if (await knex.schema.hasTable('pricing_changelog')) {
    await knex('pricing_changelog').insert({
      ...CHANGELOG,
      affected_services: JSON.stringify(['trenching']),
      before_value: JSON.stringify({ [FIELD]: 0.5 }),
      after_value: JSON.stringify({ [FIELD]: 1 }),
      rationale: REASON,
    });
  }
};

// Puts 0.5 back only when up() moved it, and takes back its two records.
exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('pricing_config_audit'))) return;
  if (!(await knex('pricing_config_audit').where({ config_key: KEY, changed_by: TAG }).first('id'))) return;
  await moveDepth(knex, 1, 0.5);
  await knex('pricing_config_audit').where({ config_key: KEY, changed_by: TAG }).del();
  if (await knex.schema.hasTable('pricing_changelog')) await knex('pricing_changelog').where({ changed_by: TAG }).del();
};
