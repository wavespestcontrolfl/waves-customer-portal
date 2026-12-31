/**
 * Rebates: shorter words on the list (owner 2026-12-30: follow the admin screen rules). A program from an email has no
 * benefit line, because where it came from is not what it gives. Only the text this feature seeded is changed.
 */
const WORDS = {
  'csi-psi': ["Rebate on the year's CSI products", 'Yearly rebate'],
  'siteone-points': ['$1 for every 180 points, as account credit', '$1 for every 180 points'],
  'envu-horizon': ['Points on Envu products, no minimum', 'Points, no minimum'],
  'envu-spring': ['Extra rebate on Envu pest products', 'Extra rebate on pest products'],
  'envu-fall': ['Extra rebate on Envu pest products', 'Extra rebate on pest products'],
  'csi-spring': ['Money off when we buy', 'Money off'],
  'csi-fall': ['$4 off the 78 oz when we buy', '$4 off the 78 oz'],
  'zoecon-ant-bait': ['50 cents a pound on 100 lb or more', '50¢ back a pound on 100 lb or more'],
  'basf-spring': ['Money off when we buy', 'Money off'],
  'basf-fall': ['Money off when we buy', 'Money off'],
  'mgk-spring': ['Money off when we buy', 'Money off'],
  'mgk-fall': ['Money off when we buy', 'Money off'],
  'amguard-early-order': ['Money back on each unit, from $30', '$30 or more back on each unit'],
  'solutions-rewards': ['1% back in points, gone after 6 months', '1% back in points that last 6 months'],
};
const rename = async (knex, from, to) => {
  for (const [slug, words] of Object.entries(WORDS)) await knex('rebate_programs').where({ slug, benefit: words[from] }).update({ benefit: words[to] });
};

exports.up = async function up(knex) {
  await knex.schema.alterTable('rebate_programs', (t) => { t.string('benefit', 300).nullable().alter(); });
  await rename(knex, 0, 1);
  await knex('rebate_programs').where({ slug: 'siteone-points' }).whereNull('store').update({ store: 'SiteOne' });
  await knex('rebate_programs').where({ slug: 'envu-horizon', step: 'Finish signing up' }).update({ step: 'Sign up' });
};

exports.down = async function down(knex) {
  await knex('rebate_programs').where({ slug: 'envu-horizon', step: 'Sign up' }).update({ step: 'Finish signing up' });
  await rename(knex, 1, 0);
  await knex('rebate_programs').where({ slug: 'siteone-points', store: 'SiteOne' }).update({ store: null });
  await knex('rebate_programs').whereNull('benefit').update({ benefit: '' });
  await knex.schema.alterTable('rebate_programs', (t) => { t.string('benefit', 300).notNullable().alter(); });
};
