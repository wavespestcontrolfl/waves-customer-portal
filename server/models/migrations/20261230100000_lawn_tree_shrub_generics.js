/**
 * More lawn, tree and shrub generics (owner 2026-12-30: "a generic is qualified as something that's comparable in its efficacy and
 * cheaper. That qualifies a generic to be added to our inventory").
 *
 *   1. PRODUCTS: three generics get their own row and an approved pair. Same active and strength as the brand, home use on the label,
 *      cheaper with delivery. Florida: the maker's own state list (AzProp G, Hexamite) and Greenbook's (Paclo), read 2026-12-30.
 *      The state's own look-up could not be read.
 *   2. PAIRS: eight generics already in Inventory are approved for the brand each one matches. Adjourn is paired with Suspend SC, not
 *      Suspend Polyzone, whose label claims a polymer that holds up to rain and sun.
 *   3. A pantry moth trap, which the plan already names. No stock on any of them; nothing is bought.
 *
 * New rows stay internal: not public, not on the bid list, not approved for reports. A product the office already added is left alone.
 * down() is a no-op: these rows are admin-editable, and audit_log holds what was written.
 */
const TAG = 'migration:20261230100000';
const READ_AT = '2026-12-30T00:00:00.000Z';
const READ_BY = 'label-check-2026-12-30';
const APPROVED_ON = '2026-12-30';
const EPA = 'https://www3.epa.gov/pesticides/chem_search/ppls/';
const ALBAUGH = 'https://www.albaugh.com/docs/unitedstateslibraries/productfiles/';
const SHOPIFY = 'https://cdn.shopify.com/s/files/1/0664/5851/7690/files/';
const SHIRT = 'Long-sleeved shirt, long pants, shoes plus socks';
const DRY = 'Keep people and pets off treated areas until sprays have dried.';
// .claude/vendor-codes.md
const [SOLUTIONS, CHEMICAL_WAREHOUSE, INTERMOUNTAIN] = [3, 6, 8];
const verified = (rule) => ({ ...rule, verified_at: READ_AT, verified_by: READ_BY });

const PRODUCTS = [
  {
    brand: 'Headway G',
    row: {
      name: 'AzProp G Select', category: 'fungicide', active_ingredient: 'Azoxystrobin 0.31% + Propiconazole 0.75%', epa_reg_number: '89442-53', manufacturer: 'Prime Source, a division of Albaugh, LLC',
      signal_word: 'Caution', moa_group: 'Group 11 + 3', frac_group: '11 + 3', formulation: 'granular', container_size: '30 lb', unit_size_oz: 480, inventory_unit: 'lb', default_unit: 'lb', rate_unit: 'lb',
      service_lines: ['lawn'], min_label_rate_per_1000: 2, max_label_rate_per_1000: 4, max_annual_per_1000: 19.2,
      target_pests: ['Large patch', 'Brown patch', 'Gray leaf spot', 'Take-all', 'Dollar spot', 'Anthracnose', 'Fairy ring'],
      mixing_instructions: 'Spread dry. 2 to 2.5 lb per 1,000 sq ft every 14 days, or 3.5 to 4 lb every 28 days. Take-all: 3.5 to 4 lb. No belly grinder spreader.',
      burn_or_site_warning: 'Bermuda: no more than 3 lb per 1,000 sq ft in 30 days. Keep granules away from apple trees.',
      ppe_text: `Protective eyewear, ${SHIRT.toLowerCase()}, chemical-resistant gloves.`,
      reentry_text: 'Keep people and pets off treated turf until granules are watered in per label directions and the lawn is dry.',
      service_report_summary: 'A fungicide that protects turf and plants from fungal disease; it is absorbed into or coats the plant tissue to stop disease organisms from establishing and spreading.',
      post_application_watering: verified({ mode: 'water_in', source: 'owner', water_in_inches: 0.25, water_in_by_hours: 24, label_note: 'Other diseases: no label line. Owner: 0.25 inch within 24 hours (granular).',
        by_target: [{ mode: 'water_in', match: ['fairy ring'], label_window: 'directs', water_in_inches: 0.5, water_in_by_hours: 24, label_note: 'Label: "Irrigate with at least 0.5-inch of water within 24 hours after application if rainfall is not expected."' }] }),
      label_url: `${EPA}089442-00053-20200814.pdf`, label_version: 'EPA PPLS 089442-00053-20200814.pdf', sds_url: `${ALBAUGH}azprop-g-select-safety-data-sheet-.pdf?sfvrsn=47fd0d72_1`,
      label_source_note: 'Same actives and strength as Headway G, at the same rates. Home lawns are on the label. Max 19.2 lb per 1,000 sq ft a year, 4 applications. Florida: registered on the maker\'s state list, read 2026-12-30.',
    },
    prices: [{ vendor: CHEMICAL_WAREHOUSE, price: 70.95, quantity: '30 lb', oz: 480, url: 'https://chemicalwarehouse.com/products/azprop-g-select-30lb', availability: 'in_stock' }],
  },
  {
    brand: 'Hexygon IQ Miticide',
    row: {
      name: 'Hexamite 1AQ Select', category: 'insecticide', subcategory: 'Spider mite specialist', active_ingredient: 'Hexythiazox 11.8% (1 lb/gal)', epa_reg_number: '89442-59', manufacturer: 'Prime Source, a division of Albaugh, LLC',
      signal_word: 'Caution', moa_group: 'Group 10A', irac_group: '10A', formulation: 'EW', mixing_order_category: 'ec_ew', container_size: '1 qt', unit_size_oz: 32, inventory_unit: 'fl_oz', default_unit: 'fl_oz', rate_unit: 'fl_oz',
      service_lines: ['tree_shrub'], min_label_rate_per_1000: 0.28, max_label_rate_per_1000: 0.55, max_annual_per_1000: 0.55,
      target_pests: ['Twospotted spider mites', 'Spruce spider mites', 'Southern red mites'],
      mixing_instructions: '4 to 8 fl oz per 100 gallons, sprayed to cover every leaf surface. Keep the tank stirred. One spray a year. It stops eggs and young mites, not adults: add a contact miticide when adults are heavy.',
      burn_or_site_warning: 'High heat or slow drying can spot leaves.',
      ppe_text: `${SHIRT}, barrier laminate or Viton gloves (14 mil or thicker).`,
      service_report_summary: 'An insecticide applied per its label to control the documented insect activity while minimizing impact on surrounding areas.',
      label_url: `${EPA}089442-00059-20220210.pdf`, label_version: 'EPA PPLS 089442-00059-20220210.pdf', sds_url: `${ALBAUGH}hexamite-1aq-select-safety-data-sheet-.pdf?sfvrsn=3e1f3301_1`,
      label_source_note: 'Same active as Hexygon IQ at the same rates (hexythiazox 11.8%; Hexygon IQ 11.93%). Residential landscapes are on the label. Max 24 fl oz an acre and one spray a year. Florida: registered on the maker\'s state list, read 2026-12-30; one store page says it is not.',
    },
    prices: [{ vendor: SOLUTIONS, price: 196.14, quantity: '1 qt', oz: 32, url: 'https://www.solutionsstores.com/hexamite-1aq-select-miticide', availability: 'in_stock' }],
  },
  {
    brand: 'Shortstop 2SC Plant Growth Regulator for Trees & Shrubs',
    row: {
      name: 'Tide Paclo 2SC', category: 'pgr', active_ingredient: 'Paclobutrazol 22.3% (2 lb/gal)', epa_reg_number: '80697-4', manufacturer: 'Zhejiang Tide CropScience Co., Ltd.',
      signal_word: 'Caution', formulation: 'SC', mixing_order_category: 'liquid_flowable_sc', container_size: '1 gal', unit_size_oz: 128, inventory_unit: 'fl_oz', default_unit: 'fl_oz', rate_unit: 'fl_oz',
      service_lines: ['tree_shrub'], max_annual_per_1000: 2.94,
      mixing_instructions: 'Shrub spray: the label gives each plant its own rate, 0.5 to 5 fl oz per gallon (ixora and ficus 2.5 to 5, podocarpus 1 to 2.5, viburnum 1 to 5), with a nonionic surfactant. Spray to drip. Wait 8 weeks between sprays. Try a few plants first.',
      burn_or_site_warning: 'Never on a home lawn. Strong mixes can leave a white mark on leaves and stain hard surfaces: rinse at once. Not where food will grow within two years.',
      ppe_text: `${SHIRT}, chemical-resistant gloves.`,
      service_report_summary: 'A plant growth regulator that slows vertical growth so the plant redirects energy into roots and density — reducing stress and trimming needs.',
      label_url: `${SHOPIFY}Tide_Paclo_2SC_Label1p.pdf?v=1778697024`, label_version: 'EPA 20221215', sds_url: `${SHOPIFY}Tide_Paclo_2SC1d_MSDS.pdf?v=1778697024`,
      label_source_note: 'Same active and strength as Shortstop 2SC, with the same shrub rates. Max 1 gallon an acre and 4 treatments a year. The 2024 EPA copy has slightly different shrub rates: follow the label on the jug. Florida: registered on Greenbook\'s state list, read 2026-12-30.',
    },
    prices: [{ vendor: INTERMOUNTAIN, price: 199.75, quantity: '1 gal', oz: 128, url: 'https://www.intermountainturf.com/products/tide-paclobutrazol-growth-regulator', availability: 'unknown' }],
  },
];

// [the brand, its EPA number, the generic, its EPA number, its short name on staff screens]: both are in the catalog. Same active and strength, read on both EPA labels.
const PAIRS = [
  ['Dimension 2EW Dithiopyr 24% Pre-Emergent Liquid Herbicide', '62719-542', 'Quali-Pro Dithiopyr 2EW', '53883-500'], // $2.01 and $1.82 an ounce
  ['Primo Maxx Plant Growth Regulator for Turf', '100-937', 'Quali-Pro T-Nex Plant Growth Regulator', '53883-353', 'Quali-Pro T-Nex'], // $330 and $148.15 a gallon
  ['Barricade 65WG', '100-834', 'Prodiamine 65 WDG', '53883-429'], // $127.50 and $67.66 for 5 lb
  ['Manor', '228-373', 'QP MSM 60DF Turf Herbicide', '53883-430', 'QP MSM 60DF'], // $25.19 and $3.89 an ounce
  ['Subdue Maxx Fungicide', '100-796', 'Quali-Pro Mefenoxam 2 AQ', '53883-433'], // $642 and $408.75 a gallon
  ['Medallion SC', '100-1448', 'Fludioxonil SC Fungicide', '42750-255', 'Fludioxonil SC'], // $720 and $474.25 a gallon
  ['Suspend SC', '101563-4', 'Adjourn SC', '91234-243'], // $317.99 and $270 a gallon
  // Both labels print our coconut bud rot dose. $2.93 an ounce, and at most $0.64 at the dearest of seven stores.
  ['Arborjet PHOSPHO-Jet Systemic Fungicide', '74578-3', 'Reliant Systemic Fungicide', '83416-1', 'Reliant'],
];

const MOTH_TRAP = {
  row: {
    name: 'Pro-Pest Pantry Moth & Beetle Trap (2-pack)', manufacturer: 'J.F. Oakes', category: 'supplies', container_size: '2 traps', inventory_unit: 'each', default_unit: 'each',
    active: true, needs_pricing: true, auto_reorder_enabled: false, customer_visibility: 'internal_only',
  },
  prices: [{ vendor: SOLUTIONS, price: 9.55, quantity: '2 traps', url: 'https://www.solutionsstores.com/catchmaster-pantry-moth-traps', availability: 'in_stock' }],
};

const JSON_COLUMNS = ['service_lines', 'target_pests', 'post_application_watering'];
const SHARED = {
  product_type: 'pesticide', active: true, tech_selectable: true, restricted_use: false, bid_list: false, needs_pricing: true,
  auto_reorder_enabled: false, customer_visibility: 'internal_only', content_status: 'draft', rate_public_visibility: 'hidden',
  approved_for_public_page: false, approved_for_estimate_packet: false, approved_for_service_report: false, label_verified_at: READ_AT, label_verified_by: READ_BY,
  reentry_text: DRY, reentry_summary: 'Stay off treated areas until the application has dried.', customer_precaution_summary: `Per the product label: ${DRY[0].toLowerCase()}${DRY.slice(1)}`,
};

const audit = (knex, action, type, id, metadata) => require('../../services/audit-log').recordAuditEvent({
  actor_type: 'system', action: `${TAG}:${action}`, resource_type: type, resource_id: String(id), metadata, critical: true, trx: knex,
});

const unitPrice = (price, oz) => {
  if (!oz) return {};
  const perOz = Math.round((price / oz) * 10000) / 10000;
  return { unit_normalized: 'oz', price_per_oz: perOz, normalized_unit_price: perOz, landed_unit_price: perOz };
};

async function addPrices(knex, product, prices) {
  // The price form takes this lock before it reads or writes a product's prices.
  await knex.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['inventory.best_price', String(product.id)]);
  for (const { vendor: code, price, quantity, oz, url, availability } of prices) {
    const vendor = await knex('vendors').where({ code, active: true }).first('id', 'name');
    if (!vendor) { console.warn(`[${TAG}] ${product.name}: no active vendor ${code}, price not added`); continue; }
    const key = { product_id: product.id, vendor_id: vendor.id };
    await knex('vendor_pricing').insert({
      ...key, ...unitPrice(price, oz), price, price_amount: price, landed_cost: price, currency: 'USD', quantity, vendor_product_url: url,
      price_type: 'manual', source_type: 'manual', source_confidence: 0.75, price_confidence: 0.8,
      availability, availability_status: availability, approval_status: 'approved', is_active: true, last_checked_at: READ_AT,
    });
    await knex('price_history').insert({ ...key, price, quantity, source: 'manual' });
    await audit(knex, 'price_added', 'products_catalog', product.id, { product: product.name, vendor: vendor.name, url, price, quantity });
  }
  await require('../../routes/admin-inventory').recalcBestPrice(product.id, knex);
}

async function addProduct(knex, row, prices) {
  const existing = await knex('products_catalog').whereRaw('LOWER(name) = LOWER(?)', [row.name])
    .modify((query) => { if (row.epa_reg_number) query.orWhere({ epa_reg_number: row.epa_reg_number }); }).first('id', 'name');
  if (existing) { console.warn(`[${TAG}] ${row.name}: already in the catalog as "${existing.name}", left alone`); return existing; }
  const values = { ...row };
  for (const column of JSON_COLUMNS) if (values[column]) values[column] = JSON.stringify(values[column]);
  const [product] = await knex('products_catalog').insert(values).returning(['id', 'name']);
  await audit(knex, 'product_added', 'products_catalog', product.id, { product: product.name, epa: row.epa_reg_number || null, label: row.label_url || null });
  await addPrices(knex, product, prices);
  return product;
}

// A pair already on file, on or off, is the office's: it is left as it is.
async function addPair(knex, brandName, brand, genericName, generic) {
  const [pair] = await knex('approved_product_generics')
    .insert({ product_name: brandName, product_id: brand?.id, generic_name: genericName, generic_product_id: generic?.id, approved_on: APPROVED_ON })
    .onConflict(knex.raw('(LOWER(product_name), LOWER(generic_name))')).ignore().returning('id');
  if (pair) await audit(knex, 'pair_added', 'approved_product_generics', pair.id ?? pair, { brand: brandName, generic: genericName });
}

const byName = (knex, name) => knex('products_catalog').where({ name, active: true }).first('id', 'epa_reg_number');

exports.up = async function up(knex) {
  for (const { brand, row, prices } of PRODUCTS) {
    const generic = await addProduct(knex, { ...SHARED, ...row, label_source_url: row.label_url }, prices);
    await addPair(knex, brand, await byName(knex, brand), row.name, generic);
  }
  for (const [brandName, brandEpa, genericName, genericEpa, shortName = genericName] of PAIRS) {
    const [brand, generic] = [await byName(knex, brandName), await byName(knex, genericName)];
    // Another EPA number is another label, which nobody read.
    const otherLabel = (brand && brand.epa_reg_number !== brandEpa) || (generic && generic.epa_reg_number !== genericEpa);
    if (!brand || !generic || otherLabel) console.warn(`[${TAG}] ${brandName} and ${genericName}: ${otherLabel ? 'not paired, an EPA number differs' : 'paired by name, one is not in the catalog'}`);
    if (!otherLabel) await addPair(knex, brandName, brand, shortName, generic);
  }
  await addProduct(knex, MOTH_TRAP.row, MOTH_TRAP.prices);
};

exports.down = async function down() {};

Object.assign(exports, { PRODUCTS, PAIRS, MOTH_TRAP });
