/**
 * Strengths for the 31 public pesticides whose active ingredient had none (owner 2026-12-23). Each percentage is the one
 * EPA's product record (PPLS) lists for the registration beside it, read 2026-12-23. A private-label number (three parts,
 * or 100-1139-10404) carries its parent registration's formula.
 *
 * - The strength goes AFTER the name and the actives keep their stored order: the yearly ingredient caps match
 *   `active_ingredient ILIKE 'prodiamine%'` (application-limits, compliance).
 * - Completion copies this column into service_products.active_ingredient, varchar(100), so no value may be longer.
 * - "(ester)", "(dibromide)" and "(isopropylamine salt)" mark a percentage EPA gives for that form, not the acid.
 *
 * A row changes only when exactly one product has the name, with this registration and still the old text, so an office edit
 * wins. Each write is audited with its before value. down() is a no-op: these rows are edited by the office.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261223180000_catalog_active_ingredient_strengths';
const MAX_LENGTH = 100;

// [product name, EPA registration, active ingredient on file, active ingredient with strengths]
const STRENGTHS = [
  ['Acelepryn Xtra', '100-1680', 'Chlorantraniliprole & Thiamethoxam', 'Chlorantraniliprole 8.8% + Thiamethoxam 17.5%'],
  ['Advion Evolution Cockroach Gel Bait', '100-1484', 'Indoxacarb', 'Indoxacarb 0.6%'],
  ['Advion Fire Ant Bait', '100-1481', 'Indoxacarb', 'Indoxacarb 0.045%'],
  ['Anuew EZ Plant Growth Regulator', '1001-92', 'Prohexadione calcium', 'Prohexadione calcium 10%'],
  ['Armada 50 WDG', '101563-142', 'Triadimefon + Trifloxystrobin', 'Triadimefon 41.67% + Trifloxystrobin 8.33%'],
  ['Artavia 2 SC (Azoxy)', '91234-74', 'Azoxystrobin', 'Azoxystrobin 22.9%'],
  ['Atticus Gunner', '91234-262', 'Propiconazole', 'Propiconazole 14.3%'],
  ['Bifen XTS', '53883-189', 'Bifenthrin', 'Bifenthrin 25.1%'],
  ['Blindside Herbicide', '101563-327', 'Sulfentrazone + Metsulfuron', 'Sulfentrazone 60% + Metsulfuron 6%'],
  ['Celsius WG', '101563-141', 'Thiencarbazone + Iodosulfuron + Dicamba', 'Thiencarbazone 8.7% + Iodosulfuron 1.9% + Dicamba 57.4%'],
  ['Certainty Turf Herbicide', '59639-226', 'Sulfosulfuron', 'Sulfosulfuron 75%'],
  ['Conserve SC', '62719-291', 'Spinosad', 'Spinosad 11.6%'],
  ['Dimension 2EW Dithiopyr 24% Pre-Emergent Liquid Herbicide', '62719-542', 'Dithiopyr', 'Dithiopyr 24%'],
  ['Dismiss NXT', '101563-315', 'Sulfentrazone + Carfentrazone-ethyl', 'Sulfentrazone 31.77% + Carfentrazone-ethyl 3.53%'],
  ['Drive XLR8 Post Emergent Liquid Herbicide', '7969-272', 'Quinclorac', 'Quinclorac 18.92%'],
  ['Dylox 420 SL T&O Insecticide', '5481-643-101563', 'Trichlorfon', 'Trichlorfon 37.3%'],
  ['Fusilade II Post Emergent Liquid Herbicide', '100-1084', 'Fluazifop-P-butyl', 'Fluazifop-P-butyl 24.5%'],
  ['Headway Fungicide', '100-1216', 'Azoxystrobin + Propiconazole', 'Azoxystrobin 5.73% + Propiconazole 9.54%'],
  ['In2Care Mosquito Station', '91720-1', 'Beauveria bassiana spores + Pyriproxyfen', 'Beauveria bassiana spores 10% + Pyriproxyfen 74.03%'],
  ['Kontos Insecticide/Miticide', '101563-130', 'Spirotetramat', 'Spirotetramat 22.4%'],
  ['LESCO Stonewall 4FL Prodiamine 40.7% Pre-Emergent Liquid Herbicide', '100-1139-10404', 'Prodiamine', 'Prodiamine 40.7%'],
  ['Medallion SC', '100-1448', 'Fludioxonil', 'Fludioxonil 11.8%'],
  ['Primo Maxx Plant Growth Regulator for Turf', '100-937', 'Trinexapac-ethyl', 'Trinexapac-ethyl 11.3%'],
  ['Roundup QuikPro SC', '432-1532', 'Glyphosate + Diquat + Indaziflam',
    'Glyphosate 20.46% (isopropylamine salt) + Diquat 0.89% (dibromide) + Indaziflam 0.089%'],
  ['Sedgehammer Halosulfuron-methyl 75% Post Emergent Soluble Herbicide', '81880-1-10163', 'Halosulfuron-methyl', 'Halosulfuron-methyl 75%'],
  ['Snapshot 2.5TG', '62719-175', 'Trifluralin + Isoxaben', 'Trifluralin 2% + Isoxaben 0.5%'],
  // "Carfentrazone" without "-ethyl": the full form is over the 100 characters.
  ['SpeedZone Southern', '2217-1031', '2,4-D + 2,4-DP-p (dichlorprop-p) + Dicamba + Carfentrazone-ethyl',
    '2,4-D 9.02% (ester) + 2,4-DP-p (dichlorprop-p) 5.19% (ester) + Dicamba 0.59% + Carfentrazone 0.47%'],
  ['Summit Mosquito Dunk Tablets', '6218-87', 'Bacillus thuringiensis subsp. israelensis solids', 'Bacillus thuringiensis subsp. israelensis solids 10.31%'],
  ['Taurus SC', '53883-279', 'Fipronil', 'Fipronil 9.1%'],
  ['Tetrino Insecticide', '101563-196', 'Tetraniliprole', 'Tetraniliprole 4.07%'],
  ['Velista', '100-1534', 'Penthiopyrad', 'Penthiopyrad 50%'],
];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('products_catalog')) || !(await knex.schema.hasTable('audit_log'))) return;
  for (const [name, epa, before, after] of STRENGTHS) {
    const rows = await knex('products_catalog').whereRaw('LOWER(name) = LOWER(?)', [name]).forUpdate()
      .select('id', 'name', 'epa_reg_number', 'active_ingredient');
    const [row] = rows;
    if (rows.length !== 1 || String(row.epa_reg_number || '').trim() !== epa) continue;
    if (String(row.active_ingredient || '').trim().toLowerCase() !== before.toLowerCase()) continue;
    await knex('products_catalog').where({ id: row.id }).update({ active_ingredient: after, updated_at: knex.fn.now() });
    await recordAuditEvent({
      actor_type: 'system',
      action: `migration:${MIGRATION}`,
      resource_type: 'products_catalog',
      resource_id: String(row.id),
      metadata: { migration: MIGRATION, product: row.name, before: { active_ingredient: row.active_ingredient }, after: { active_ingredient: after } },
      critical: true,
      trx: knex,
    });
  }
};

exports.down = async function down() {};

exports.MAX_LENGTH = MAX_LENGTH;
exports.STRENGTHS = STRENGTHS;
