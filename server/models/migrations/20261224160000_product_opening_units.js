/**
 * The unit and rate a product opens with on the job form, for the rows that were wrong (owner 2026-12-24: "make sure they are
 * all correct"). 252 active rows were checked against their stored label notes and the ones below were off. The two rate figures
 * (Delta Dust, Stonewall 4FL) were read on the labels again.
 *
 * - Delta Dust showed 0.5 oz for the label's "0.5 lbs per 1000 square feet" (Envu label, EPA 101563-6). Now pounds, like its
 *   generic D-Fense Dust.
 * - Rows with no unit at all fell back to "oz": bag fertilizers (lb), liquids (fl oz), counted items (each).
 *   Floramite and ADORN get the unit only: their ornamental rates stay out until the form can tell the site (20260816000010).
 * - Tree-age injections get the method and unit the other Arborjet rows have: mL per tree, so the rate opens blank.
 * - Stonewall 4FL's limit per spray was the yearly 1.1 fl oz. Its base label (Barricade 4FL, EPA 100-1139) gives St. Augustine
 *   16-32 fl oz an acre per application, 0.3674-0.7346 per 1,000 sq ft rounded inward.
 *
 * A row is written only while it is the one active row of that name and still holds the old values, so an office edit wins and a
 * second run changes nothing. Each change is in audit_log with its before and after. down() is a no-op: the old values were wrong.
 */
const MIGRATION = '20261224160000_product_opening_units';

const NO_UNIT = { default_unit: null, rate_unit: null };
const unitOnly = (unit, names) => names.map((name) => ({ name, from: NO_UNIT, to: { default_unit: unit } }));

const FIXES = [
  { name: 'Delta Dust', from: { default_rate_per_1000: 0.5, rate_unit: 'lb', default_unit: 'oz' }, to: { default_unit: 'lb' } },
  // Bag feeds dosed by the bed or the trunk: the tech enters the pounds.
  ...unitOnly('lb', [
    'LESCO 13-0-13 60% PolyPlus Landscape', 'LESCO 13-24-6 Landscape Starter', 'LESCO 8-0-10 100% PolyPlus Landscape',
    '@LESCO 8-0-10 50% PolyPlus', '@LESCO 8-2-12 100% Poly Plus', 'Espoma Organic Alfalfa Meal 2-0-2',
  ]),
  ...unitOnly('fl_oz', [
    'ADORN Fungicide', 'Floramite Miticide 1 qt', 'Fusilade II Post Emergent Liquid Herbicide', 'Shortstop 2SC Plant Growth Regulator for Trees & Shrubs',
    'Harris 30% Vinegar Concentrate', 'Elector PSP', 'Zylam Insecticide', 'Alligare Diquat Herbicide', 'Ranger Pro Herbicide', 'AzProp Select Fungicide',
  ]),
  ...unitOnly('each', ['HexPro Termite Monitoring Baiting System', 'In2Care In2Mix Refill Sachets']),
  // 1-2 g on a trap trigger; stock is in grams too.
  { name: 'Provoke Pro Professional Rat Attractant', from: { default_unit: 'oz', rate_unit: null }, to: { default_unit: 'g' } },
  ...['Arborjet Tree-Age G-4 Injectable Insecticide', 'ArborJet Tree-Age R10 Insecticide'].map((name) => ({
    name, from: { ...NO_UNIT, application_method: null }, to: { default_unit: 'ml/tree', application_method: 'trunk_injection' },
  })),
  { name: 'LESCO Nutra-TECH T&O Micronutrient Package', from: { rate_unit: 'fl oz' }, to: { rate_unit: 'fl_oz' } },
  {
    name: 'LESCO Stonewall 4FL Prodiamine 40.7% Pre-Emergent Liquid Herbicide',
    from: { epa_reg_number: '100-1139-10404', rate_unit: 'fl_oz', min_label_rate_per_1000: 0.5, max_label_rate_per_1000: 1.1 }, to: { min_label_rate_per_1000: 0.3674, max_label_rate_per_1000: 0.7346 },
  },
];

const same = (stored, expected) => (typeof expected === 'number' ? stored != null && Number(stored) === expected : (stored ?? null) === expected);

/** The change a live row needs, or null when it no longer holds the old values. */
const patchFor = (fix, row) => (Object.entries(fix.from).every(([key, value]) => same(row[key], value)) ? fix.to : null);

async function applyFix(knex, fix) {
  // "@" = the live name runs on past what is unique in it.
  const named = fix.name.startsWith('@') ? ['like', `${fix.name.slice(1)}%`] : ['=', fix.name];
  const rows = await knex('products_catalog').where('name', ...named).where({ active: true }).forUpdate();
  const patch = rows.length === 1 ? patchFor(fix, rows[0]) : null;
  if (!patch) {
    console.log(`[${MIGRATION}] ${fix.name}: kept (${rows.length} active row(s))`);
    return;
  }
  await knex('products_catalog').where({ id: rows[0].id }).update({ ...patch, updated_at: knex.fn.now() });
  const { recordAuditEvent } = require('../../services/audit-log');
  await recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}`, resource_type: 'products_catalog', resource_id: String(rows[0].id),
    metadata: { name: rows[0].name, before: Object.fromEntries(Object.keys(patch).map((key) => [key, rows[0][key] ?? null])), after: patch },
    critical: true, trx: knex,
  });
}

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'audit_log']) if (!(await knex.schema.hasTable(table))) return;
  for (const fix of FIXES) await applyFix(knex, fix);
};

exports.down = async function down() {};

exports.FIXES = FIXES;
exports.patchFor = patchFor;
