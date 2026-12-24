/**
 * Gives lawn products a re-entry line the visit report can read, from their EPA labels (owner 2026-12-24).
 *
 * Why: most of these rows say "... until sprays have dried completely." or "... watered in per label directions ...".
 * The report's re-entry rule (service-report/lawn-report-facts.js) reads neither, so it counted down 30 minutes.
 * The report reads reentry_summary first, so the readable line goes there and reentry_text keeps its wording.
 *
 * - DRY: the label says to stay off until sprays have dried. Where the row also has a water-in rule (Arena, Dimension
 *   2EW, Prodiamine, Tetrino, Stonewall 4FL) the report itself adds "watered in".
 * - WATERED, on the label: Dylox 6.2 G, Suprado. The owner's choice where the label is looser or silent: Headway G and
 *   Heritage G (until the application is complete), Pillar G and Dimension 18-0-10 (until dust has settled), the granular
 *   Stonewalls, Topchoice (no home-lawn re-entry line) and granular fertilizers.
 * - Left alone: baits, palm fertilizers, and any product whose label was not read.
 *
 * Only a blank or one of the FILLER lines is replaced. A summary goes in only over a blank, FILLER or STOCK text: any other
 * wording in either column is the office's, may be stricter, and stays what the report reads. down() is a no-op: rows are admin-editable.
 */
const TAG = 'migration:20261224153100';
const DRY = 'Keep people and pets off treated areas until sprays have dried.';
const WATERED = 'Stay off treated areas until the product has been watered in and the turf is dry.';
const FILLER = [
  'Follow the product label and technician service report before re-entering treated areas.',
  'Follow the technician service report for any product-specific instructions.',
  'Water in per the visit notes; no re-entry wait once dry.',
];
// The catalog's own earlier lines (20261202040000 and the approvals before it), none stricter than the line written here.
const STOCK = [
  DRY, WATERED,
  'Keep people and pets off treated areas until sprays have dried completely.',
  'Keep people and pets off treated areas until dry.',
  'Keep people and pets off treated turf until granules are watered in per label directions and the lawn is dry.',
  'Keep people and pets off treated areas until watered in and the lawn is dry.',
  'Follow the technician service report; keep people and pets off treated areas until liquid applications dry.',
  'No re-entry to treated turf until the spray has dried and the turf or soil is dry.',
  'Home-lawn label allows people and pets to re-enter after application; some uses direct light irrigation afterward.',
  'A granular turf fungicide; no entry until the dust has settled, and root-zone diseases are watered in.',
];

// Each pesticide by name and by the EPA numbers its label was read under: a row under another number is left alone.
const DRY_PESTICIDES = {
  'Acelepryn Insecticide': ['100-1489'],
  'Anuew EZ Plant Growth Regulator': ['1001-92'],
  'Arena 50 WDG': ['59639-152'],
  'Artavia 2 SC (Azoxy)': ['91234-74'],
  'Atticus Talak 7.9 F': ['91234-145'],
  'Azoxy 50WDG Select': ['89442-35'],
  'Blindside Herbicide': ['279-3411', '101563-327'],
  'Certainty Turf Herbicide': ['59639-226'],
  'Dimension 2EW Dithiopyr 24% Pre-Emergent Liquid Herbicide': ['62719-542'],
  'Dismiss 64 oz': ['279-3295'],
  'Dismiss NXT': ['101563-315'],
  'Fludioxonil SC Fungicide': ['42750-255'],
  'Fusilade II Post Emergent Liquid Herbicide': ['100-1084'],
  'Gravex 20 EW': ['91234-283'],
  'Halo 75WDG Select': ['89442-34'],
  'Headway Fungicide': ['100-1216'],
  'LESCO Stonewall 4FL Prodiamine 40.7% Pre-Emergent Liquid Herbicide': ['100-1139-10404', '10404-122'],
  'LESCO T-Storm Flowable Thiophanate-Methyl 46.2 Systemic Liquid Fungicide': ['228-626'],
  'LESCO Three-Way Selective Herbicide': ['10404-43'],
  'Primo Maxx': ['100-937'],
  'Primo Maxx Plant Growth Regulator for Turf': ['100-937'],
  'Prodiamine 65 WDG': ['53883-429'],
  'Quali-Pro Mefenoxam 2 AQ': ['53883-433'],
  'Recognition Post Emergent Herbicide': ['100-1658'],
  'Sedgehammer Halosulfuron-methyl 75% Post Emergent Soluble Herbicide': ['81880-1-10163'],
  'Sedgehammer Plus Halosulfuron-Methyl 5% Post Emergent Soluble Herbicide': ['81880-24'],
  'Tetrino Insecticide': ['432-1591', '101563-196'],
  'Torocity Herbicide': ['91234-75'],
  'Torque SC': ['1001-87'],
  Velista: ['100-1534'],
};
const WATERED_PESTICIDES = {
  'Dylox 6.2 G Granular Insecticide': ['432-1308', '5481-641', '5481-641-101563'],
  'Headway G': ['100-1378'],
  'Heritage G': ['100-1323'],
  'LESCO Dimension 0.21% 18-0-10 50% PolyPlus OPTI45 MOP Pre-Emergent Plus Fertilizer': ['10404-87'],
  'LESCO Stonewall 0-0-7': ['10404-89'],
  'LESCO Stonewall 0.37% 18-0-10': ['10404-114'],
  'LESCO Stonewall 0.43% 15-0-15 50% PolyPlus OPTI45 Pre-Emergent Plus Fertilizer': ['10404-89'],
  'Pillar G Intrinsic': ['7969-304'],
  'Suprado Insecticide': ['53883-480'],
  'Topchoice Granular Insecticide': ['432-1217', '101563-36'],
};
const GRANULAR_FERTILIZERS = [
  '0-0-16 Winterizer', '16-4-8 + Micros', '24-0-11 50% MESA', 'LESCO 24-0-11', 'LESCO 24-0-11 with PolyPlus OPTI',
  'LESCO 0-0-18 Bio KMAG 1% Fe 1% Mg 1% Mn 2.17% S Organic Turf Granular Fertilizer',
  'LESCO 10-0-22 50% PolyPlus OPTI45 50% YaraRega 2% Fe 2% Mg KMAG MOP SOP Turfgrass Granular Fertilizer',
  'LESCO 44-0-0 100% PolyPlus OPTI120 Turfgrass Granular Fertilizer', 'LESCO Black Out 0-0-24 AM Spar-TECH',
  'LESCO Elite 0-0-28 AM 7.5% Fe 6.5% Mn 9% S Turfgrass Granular Fertilizer', 'LESCO Elite 0-0-50 AM 18% S SOP Turfgrass Granular Fertilizer',
];
const LIQUID_FERTILIZERS = [
  'Chelated Iron 6%', 'FeSO4 Foliar', 'LESCO 12-0-0 Chelated Iron Plus', 'LESCO Chelated Iron Plus',
  'LESCO Chelated AM + Micros Turf & Ornamental Liquid Micronutrient', 'LESCO Green Flo 6-0-0 10% Ca',
  'LESCO Green Flo Phyte Plus 0-0-26 + Micros Liquid Fertilizer',
  'LESCO High Manganese Combo AM 1% Mg 5.75% S 3% Fe 4% Mn Chelated Micronutrient Liquid Fertilizer',
  'LESCO K-Flow 0-0-25', 'LESCO K-Flow 0-0-25 17% S Turfgrass Liquid Fertilizer',
  'LESCO Nutra-TECH 0-0-20 K-Acetate Turfgrass Liquid Fertilizer', 'LESCO Nutra-TECH T&O Micronutrient Package',
];
const pesticides = (byName, line) => Object.entries(byName).map(([name, epas]) => ({ name, epas, line }));
const FILLS = [
  ...pesticides(DRY_PESTICIDES, DRY), ...pesticides(WATERED_PESTICIDES, WATERED),
  ...GRANULAR_FERTILIZERS.map((name) => ({ name, line: WATERED })), ...LIQUID_FERTILIZERS.map((name) => ({ name, line: DRY })),
];

const ANUEW = 'Anuew EZ Plant Growth Regulator';
const open = (value) => !String(value || '').trim() || FILLER.includes(value.trim());
const ours = (row) => open(row.reentry_summary) && (open(row.reentry_text) || STOCK.includes(row.reentry_text.trim()));

// The owner's EPA notice for Anuew EZ (2026-12-24): the number goes in only where the row has none.
async function fillAnuewNumber(knex) {
  await knex('products_catalog').where({ name: ANUEW }).whereRaw("COALESCE(TRIM(epa_reg_number), '') = ''")
    .update({ epa_reg_number: '1001-92', updated_at: knex.fn.now() });
}

exports.up = async function up(knex) {
  const { recordAuditEvent } = require('../../services/audit-log');
  await fillAnuewNumber(knex);
  for (const { name, epas, line } of FILLS) {
    const rows = await knex('products_catalog').where({ name }).forUpdate().select('id', 'epa_reg_number', 'reentry_text', 'reentry_summary');
    for (const row of rows) {
      if (epas && !epas.includes(String(row.epa_reg_number || '').trim())) continue;
      if (!ours(row)) continue;
      const columns = ['reentry_summary', 'reentry_text'].filter((column) => open(row[column]));
      const filled = Object.fromEntries(columns.map((column) => [column, line]));
      await knex('products_catalog').where({ id: row.id }).update({ ...filled, updated_at: knex.fn.now() });
      await recordAuditEvent({
        actor_type: 'system', action: `${TAG}:reentry_filled`, resource_type: 'products_catalog', resource_id: String(row.id),
        metadata: { product: name, before: { reentry_text: row.reentry_text, reentry_summary: row.reentry_summary }, filled }, critical: true, trx: knex,
      });
    }
  }
};

exports.down = async function down() {};

Object.assign(exports, { FILLS, DRY, WATERED, FILLER });
