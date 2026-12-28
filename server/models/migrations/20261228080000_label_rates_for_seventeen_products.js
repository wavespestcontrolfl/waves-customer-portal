/**
 * The labels behind config/target-rates.js's seventeen new products were read (owner 2026-12-28, "add those 17 label rates"):
 *   - a label nobody had marked as read gets its date, so technicians are given the rate too;
 *   - the low and high ends on file follow the label, per 1,000 sq ft.
 *
 * No default rate and no program row changes. A row whose EPA number is not the label that was read, or whose rate is in another unit,
 * is left alone and logged, as is a name the catalog does not have. A second run writes nothing. down() is a documented no-op: the
 * labels stay read.
 */
const LOG = '[seventeen-label-rates]';
const LABELS = Object.freeze([
  { name: 'LESCO CarbonPro-L w/ MobilEX Biostimulant Liquid Soil Amendment', unit: 'floz', range: [1, 2] },
  { name: 'Anuew EZ Plant Growth Regulator', epa: ['1001-92'], unit: 'floz', range: [0.4, 1.2] },
  { name: 'Hydretain Liquid', unit: 'floz', range: [3, 9] },
  { name: 'LESCO Moisture Manager', unit: 'floz', range: [3, 9] },
  { name: 'Heritage G', epa: ['100-1323'], unit: 'lb', range: [2, 4] },
  { name: 'Topchoice Granular Insecticide', epa: ['432-1217', '101563-36'], unit: 'lb', range: [2, 2] },
  { name: 'LESCO Stonewall 0-0-7', epa: ['10404-89'], unit: 'lb', range: [4.02, 5.34] },
  { name: 'LESCO Stonewall 0.43% 15-0-15 50% PolyPlus OPTI45 Pre-Emergent Plus Fertilizer', epa: ['10404-89'], unit: 'lb', range: [4.02, 5.34] },
  { name: 'LESCO Stonewall 0.37% 18-0-10', epa: ['10404-114'], unit: 'lb', range: [3.1, 9.3] },
  { name: 'LESCO 24-0-11 with PolyPlus OPTI' },
  { name: 'Acelepryn Xtra', epa: ['100-1680'] },
  { name: 'Xonerate 2SC Herbicide', epa: ['101563-365', '279-3621'] },
  { name: 'Extinguish Plus', epa: ['2724-496'] },
  { name: 'Maxforce Complete Granular Insect Bait', epa: ['101563-45', '432-1255'] },
  { name: 'CimeXa Insecticide Dust', epa: ['73079-12'] },
  { name: 'D-Fense Dust', epa: ['53883-283'] },
  { name: 'LESCO 0-0-16 Palm & Tropical Ornamental Fertilizer (#510513)' },
]);

const unitOf = (raw) => String(raw || '').toLowerCase().replace(/[^a-z]/g, '').replace(/^lbs$/, 'lb');
const say = (name, words) => console.log(`${LOG} ${name}: ${words}`);

function changesFor({ unit, range }, row) {
  const changes = row.label_verified_at ? {} : { label_verified_at: new Date() };
  if (!range || unitOf(row.rate_unit) !== unit) return changes;
  const [low, high] = range;
  if (Number(row.min_label_rate_per_1000) !== low) changes.min_label_rate_per_1000 = low;
  if (Number(row.max_label_rate_per_1000) !== high) changes.max_label_rate_per_1000 = high;
  return changes;
}

async function apply(knex, label) {
  const row = await knex('products_catalog').where({ name: label.name }).forUpdate().first();
  if (!row) return say(label.name, 'not in the catalog');
  if (label.epa && row.epa_reg_number && !label.epa.includes(String(row.epa_reg_number).trim())) return say(label.name, `kept, its EPA number is ${row.epa_reg_number}`);
  const changes = changesFor(label, row);
  if (!Object.keys(changes).length) return say(label.name, 'already so');
  await knex('products_catalog').where({ id: row.id }).update({ ...changes, updated_at: knex.fn.now() });
  const held = Object.fromEntries(Object.keys(changes).map((column) => [column, row[column]]));
  return say(label.name, `${JSON.stringify(held)} became ${JSON.stringify(changes)}`);
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('products_catalog'))) return;
  for (const label of LABELS) await apply(knex, label);
};

exports.down = async function down() {};

exports.LABELS = LABELS;
