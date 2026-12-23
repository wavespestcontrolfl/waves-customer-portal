/**
 * Catalog data cleanup (owner 2026-12-23), from a check of every public product against EPA's registration records.
 *
 * - Headway Fungicide (EPA 100-1216): its label says emulsifiable concentrate, so formulation and mix order follow it.
 * - Roundup QuikPro SC (EPA 432-1532): a liquid, not a WDG. Its mix order was already right.
 * - Peppermint and Verdana neem oil: no EPA registration, and their own warnings say never for pest control, yet they
 *   were filed as insecticides and the public summary said "targeted pest ... support".
 * - Provoke Pro: a non-pesticidal lure filed as "bait", a category that must carry an EPA number.
 * - Topchoice (EPA 101563-36): restricted use on its label. The public product page leaves restricted-use products out.
 * - Short names for the longest names. `name` never changes: protocols and service records match on it.
 *
 * Every fix needs exactly one matching row that still holds the value named here, so an office edit wins. Each write is
 * audited with its before values. down() is a no-op: these rows are edited by the office.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261223170000_catalog_data_cleanup';
const norm = (value) => String(value || '').trim().toLowerCase();
const from = (row, column, before, after) => (norm(row[column]) === before ? { [column]: after } : {});

// The two oils: the category and the public sentence are wrong, each on its own.
const notForPests = (label) => (row) => ({
  ...from(row, 'category', 'insecticide', 'botanical oil'),
  ...(/targeted pest/i.test(row.public_summary || '')
    ? { public_summary: `${label} is a botanical oil. It is not an EPA-registered pesticide, and we do not use it for pest control.` } : {}),
});

const FIXES = [
  { tag: 'headway', name: 'Headway Fungicide', epa: '100-1216', patch: (row) => ({
    ...from(row, 'formulation', 'sc', 'EC'),
    ...from(row, 'mixing_order_category', 'liquid_flowable_sc', 'ec_ew'),
  }) },
  { tag: 'quikpro', name: 'Roundup QuikPro SC', epa: '432-1532', patch: (row) => from(row, 'formulation', 'wdg', 'SC') },
  { tag: 'peppermint', name: 'Peppermint Essential Oil (Mentha piperita)', patch: notForPests('Peppermint essential oil') },
  { tag: 'neem', name: 'Verdana Organic Cold-Pressed Neem Oil', patch: notForPests('Verdana cold-pressed neem oil') },
  { tag: 'provoke', name: 'Provoke Pro Professional Rat Attractant', patch: (row) => from(row, 'category', 'bait', 'rodent attractant') },
  { tag: 'topchoice', name: 'Topchoice Granular Insecticide', epa: '101563-36',
    patch: (row) => (row.restricted_use === true ? {} : { restricted_use: true }) },
];

const SHORT_NAMES = [
  ['LESCO 0-0-18 Bio KMAG 1% Fe 1% Mg 1% Mn 2.17% S Organic Turf Granular Fertilizer', 'LESCO 0-0-18 Bio KMAG'],
  ['LESCO 0-0-62 AM MOP Turfgrass Soluble Fertilize', 'LESCO 0-0-62 Soluble Potash'],
  ['LESCO 10-0-22 50% PolyPlus OPTI45 50% YaraRega 2% Fe 2% Mg KMAG MOP SOP Turfgrass Granular Fertilizer', 'LESCO 10-0-22 Turf Fertilizer'],
  ['LESCO 20-0-0 60% CRN Plus Micros Turfgrass Liquid Fertilizer', 'LESCO 20-0-0 CRN + Micros'],
  ['LESCO 24-0-10 75% PolyPlus OPTI45 Spar-TECH 10% Cl MOP Turfgrass Granular Fertilizer 50 lb. Bag', 'LESCO 24-0-10 Turf Fertilizer'],
  ['LESCO 44-0-0 100% PolyPlus OPTI120 Turfgrass Granular Fertilizer', 'LESCO 44-0-0 Turf Fertilizer'],
  ['LESCO 8-2-12 100% Poly Plus OPTI Kieserite 4% Mg 9.26% S 0.15% B 0.05% Cu 0.15% Fe 2% Mn 0.15% Zn Palm & Tropical Ornamental Granular Fertilizer', 'LESCO 8-2-12 Palm & Tropical'],
  ['LESCO Elite 0-0-28 AM 7.5% Fe 6.5% Mn 9% S Turfgrass Granular Fertilizer', 'LESCO Elite 0-0-28'],
  ['LESCO Green Flo Phyte Plus 0-0-26 + Micros Liquid Fertilizer', 'LESCO Green Flo Phyte Plus 0-0-26'],
  ['LESCO High Manganese Combo AM 1% Mg 5.75% S 3% Fe 4% Mn Chelated Micronutrient Liquid Fertilizer', 'LESCO High Mn Combo'],
  ['LESCO K-Flow 0-0-25 17% S Turfgrass Liquid Fertilizer', 'LESCO K-Flow 0-0-25'],
  ['LESCO Nutra-TECH 0-0-20 K-Acetate Turfgrass Liquid Fertilizer', 'LESCO Nutra-TECH 0-0-20 K-Acetate'],
  ['LESCO T-Storm Flowable Thiophanate-Methyl 46.2 Systemic Liquid Fungicide', 'LESCO T-Storm Flowable'],
  ['Dimension 2EW Dithiopyr 24% Pre-Emergent Liquid Herbicide', 'Dimension 2EW'],
  ['LESCO Atrazine 0.92% 20-0-20 25% PolyPlus OPTI45 6% Fe Post-Emergent Herbicide Plus Fertilizer', 'LESCO Atrazine 20-0-20'],
  ['LESCO Dimension 0.21% 18-0-10 50% PolyPlus OPTI45 MOP Pre-Emergent Plus Fertilizer', 'LESCO Dimension 18-0-10'],
  ['LESCO Stonewall 0.43% 0-0-8 AM 2.72% S 2% Cl SOP Pre-Emergent Mini Granular Herbicide Plus Fertilizer', 'LESCO Stonewall 0-0-8'],
  ['LESCO Stonewall 4FL Prodiamine 40.7% Pre-Emergent Liquid Herbicide', 'LESCO Stonewall 4FL'],
  ['Sedgehammer Halosulfuron-methyl 75% Post Emergent Soluble Herbicide', 'Sedgehammer 75%'],
  ['Sedgehammer Plus Halosulfuron-Methyl 5% Post Emergent Soluble Herbicide', 'Sedgehammer Plus'],
  ['General Hydroponics AzaMax (azadirachtin 1.2%)', 'AzaMax'],
  ['The Andersons 17-0-3 Fertilizer with Grubout Plus', 'Andersons 17-0-3 + Grubout Plus'],
  ['Tim-bor Professional Insecticide and Fungicide', 'Tim-bor'],
  ['LESCO Chelated AM + Micros Turf & Ornamental Liquid Micronutrient', 'LESCO Chelated AM + Micros'],
  ['LESCO CarbonPro-L w/ MobilEX Biostimulant Liquid Soil Amendment', 'LESCO CarbonPro-L'],
];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('products_catalog')) || !(await knex.schema.hasTable('audit_log'))) return;
  const columns = await knex('products_catalog').columnInfo();
  const hasCol = (column) => Object.prototype.hasOwnProperty.call(columns, column);

  const write = async (tag, name, epa, patchFor) => {
    const rows = await knex('products_catalog').whereRaw('LOWER(name) = LOWER(?)', [name]).forUpdate().select('*');
    if (rows.length !== 1) return;
    const [row] = rows;
    if (epa && String(row.epa_reg_number || '').trim() !== epa) return;
    const patch = Object.fromEntries(Object.entries(patchFor(row)).filter(([column]) => hasCol(column)));
    const changed = Object.keys(patch);
    if (!changed.length) return;
    await knex('products_catalog').where({ id: row.id }).update({ ...patch, ...(hasCol('updated_at') ? { updated_at: knex.fn.now() } : {}) });
    await recordAuditEvent({
      actor_type: 'system',
      action: `migration:${MIGRATION}:${tag}`,
      resource_type: 'products_catalog',
      resource_id: String(row.id),
      metadata: { migration: MIGRATION, product: row.name, before: Object.fromEntries(changed.map((c) => [c, row[c]])), after: patch },
      critical: true,
      trx: knex,
    });
  };

  for (const fix of FIXES) await write(fix.tag, fix.name, fix.epa, fix.patch);
  if (!hasCol('display_name')) return;
  for (const [name, shortName] of SHORT_NAMES) {
    // Two products must never read the same on a list.
    const taken = await knex('products_catalog')
      .whereRaw('LOWER(name) <> LOWER(?) AND (LOWER(name) = LOWER(?) OR LOWER(display_name) = LOWER(?))', [name, shortName, shortName])
      .first('id');
    if (!taken) await write('short_name', name, null, (row) => (String(row.display_name || '').trim() ? {} : { display_name: shortName }));
  }
};

exports.down = async function down() {};

exports.MIGRATION = MIGRATION;
exports.SHORT_NAMES = SHORT_NAMES;
