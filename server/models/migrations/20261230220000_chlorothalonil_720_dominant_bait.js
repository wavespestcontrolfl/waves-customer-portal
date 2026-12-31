/**
 * Quali-Pro Chlorothalonil 720 SFT (the generic of LESCO Manicure 6FL) and DominAnt 1% Liquid Ant Bait (ghost ants) join Inventory with
 * no stock (owner 2026-12-30, after looking both up on the state's list: "keep it to spot treatments on labeled landscape ornamentals.
 * No home lawns."). Nothing is bought. Read from the EPA labels 053883-00310-20240306 and 064405-00024-20190906.
 *
 * New rows stay internal: not public, not on the bid list, not approved for reports. A product the office already added is left alone.
 * down() is a no-op: these rows are admin-editable, and audit_log holds what was written.
 */
const TAG = 'migration:20261230220000';
const READ_AT = '2026-12-30T00:00:00.000Z';
const READ_BY = 'label-check-2026-12-30';
const EPA = 'https://www3.epa.gov/pesticides/chem_search/ppls/';
const SOLUTIONS = 3; // .claude/vendor-codes.md
const SHIRT = 'Long-sleeved shirt, long pants, shoes plus socks';
const DRY = 'Keep people and pets off treated areas until sprays have dried.';
const BRAND = 'LESCO Manicure 6FL Contact Fungicide';
const PLANTS_ONLY = 'Spot sprays on landscape shrubs and flowers only. Never on a home lawn.';

const CHLOROTHALONIL = {
  row: {
    name: 'Quali-Pro Chlorothalonil 720 SFT', category: 'fungicide', active_ingredient: 'Chlorothalonil 54% (6 lb/gal)', epa_reg_number: '53883-310', manufacturer: 'Control Solutions, Inc.',
    signal_word: 'Warning', moa_group: 'Group M5', frac_group: 'M5', formulation: 'flowable', mixing_order_category: 'liquid_flowable_sc', container_size: '2.5 gal', unit_size_oz: 320, inventory_unit: 'fl_oz', rate_unit: 'fl_oz',
    service_lines: ['tree_shrub'], default_rate: 0.108, default_unit: 'fl_oz/gal', max_annual_per_1000: 17.6,
    use_site_rates: [{ site: 'ornamental_foliar', siteLabel: 'Landscape shrub & flower spot spray', unit: 'fl oz', basis: 'per_gallon', rateMin: 0.108, rateMax: 0.108, defaultRate: 0.108, serviceLines: ['tree_shrub'],
      note: 'EPA 53883-310: 1.3 teaspoons in 2 gal, sprayed until it runs off. Again after 7 to 14 days.' }],
    target_pests: ['Leaf spot', 'Anthracnose', 'Powdery mildew', 'Rust', 'Black spot', 'Botrytis blight'],
    mixing_instructions: `${PLANTS_ONLY} 1.3 teaspoons in 2 gallons of water, sprayed until it runs off dry leaves. Again after 7 to 14 days if needed. Try a few plants first and wait 7 to 10 days.`,
    burn_or_site_warning: `${PLANTS_ONLY} It can mark open flowers. Keep it away from water: it harms fish and shrimp.`,
    compatibility_notes: 'Label: nothing else in the tank unless you have mixed it before without harm.',
    ppe_text: `Protective eyewear, ${SHIRT.toLowerCase()}, chemical-resistant gloves (14 mil or thicker). Add a dust and mist respirator with a high-pressure hand wand.`,
    reentry_text: DRY, reentry_summary: 'Stay off treated areas until the application has dried.', customer_precaution_summary: `Per the product label: ${DRY[0].toLowerCase()}${DRY.slice(1)}`,
    service_report_summary: 'A fungicide that protects turf and plants from fungal disease; it is absorbed into or coats the plant tissue to stop disease organisms from establishing and spreading.',
    label_url: `${EPA}053883-00310-20240306.pdf`, label_version: 'EPA PPLS 053883-00310-20240306.pdf', sds_url: 'https://www.solutionsstores.com/amfile/file/download/file/2081/product/1331/',
    label_source_note: 'Same active and strength as Manicure 6FL. Landscape ornamentals by spot spray only; the label bars home lawns. Max 6 gallons an acre a year. Florida: registration 0000037054, active, looked up by the owner 2026-12-30.',
  },
  price: { price: 116.25, quantity: '2.5 gal', oz: 320, url: 'https://www.solutionsstores.com/chlorothalonil-720' },
};

const DOMINANT = {
  row: {
    name: 'DominAnt 1% Liquid Ant Bait', category: 'insecticide', active_ingredient: 'Borax 1.0%', epa_reg_number: '64405-24', manufacturer: 'Nisus Corporation',
    moa_group: 'Group 8D', irac_group: '8D', formulation: 'liquid bait', container_size: '32 oz', unit_size_oz: 32, inventory_unit: 'fl_oz', application_method: 'bait_placement', service_lines: ['pest'],
    target_pests: ['Ghost ants', 'White-footed ants', 'Big-headed ants', 'Argentine ants', 'Crazy ants'],
    mixing_instructions: 'Ready to use. Pour it into stations made for liquid bait, and set them where ants trail and children and pets cannot reach.',
    burn_or_site_warning: 'Not for fire, carpenter or pharaoh ants. Never on carpet or on a food surface.',
    ppe_text: 'Label: no gear named. Safety sheet: protective gloves and safety glasses.',
    reentry_text: 'Placed in bait stations away from children and pets.', reentry_summary: 'No re-entry wait for living spaces; leave placements undisturbed.',
    customer_precaution_summary: 'Placed in bait stations away from people and pets — please do not disturb, remove, or clean off placements.',
    service_report_summary: 'A targeted bait: foraging pests feed on it and share it within the nest or colony, reducing activity at the source instead of only the visible trail.',
    label_url: `${EPA}064405-00024-20190906.pdf`, label_version: 'EPA PPLS 064405-00024-20190906.pdf', sds_url: 'https://nisuscorp.com/wp-content/uploads/download-manager-files/DominAnt_1pc_SDS.pdf',
    label_source_note: 'EPA lists it as Bora Bait 1% Liquid Ant Bait; DominAnt is the same registration. Ghost ants are on the label. Florida: registration 0000032186, active, looked up by the owner 2026-12-30.',
  },
  price: { price: 25.05, quantity: '32 oz', oz: 32, url: 'https://www.solutionsstores.com/dominant-1-liquid-ant-bait' },
};

const JSON_COLUMNS = ['service_lines', 'target_pests', 'use_site_rates'];
const SHARED = {
  product_type: 'pesticide', active: true, tech_selectable: true, restricted_use: false, bid_list: false, needs_pricing: true,
  auto_reorder_enabled: false, customer_visibility: 'internal_only', content_status: 'draft', rate_public_visibility: 'hidden',
  approved_for_public_page: false, approved_for_estimate_packet: false, approved_for_service_report: false, label_verified_at: READ_AT, label_verified_by: READ_BY,
};

const audit = (knex, action, type, id, metadata) => require('../../services/audit-log').recordAuditEvent({
  actor_type: 'system', action: `${TAG}:${action}`, resource_type: type, resource_id: String(id), metadata, critical: true, trx: knex,
});

async function addPrice(knex, product, { price, quantity, oz, url }) {
  // The price form takes this lock before it reads or writes a product's prices.
  await knex.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['inventory.best_price', String(product.id)]);
  const vendor = await knex('vendors').where({ code: SOLUTIONS, active: true }).first('id', 'name');
  if (!vendor) { console.warn(`[${TAG}] ${product.name}: no active vendor ${SOLUTIONS}, price not added`); return; }
  const key = { product_id: product.id, vendor_id: vendor.id };
  const perOz = Math.round((price / oz) * 10000) / 10000;
  await knex('vendor_pricing').insert({
    ...key, unit_normalized: 'oz', price_per_oz: perOz, normalized_unit_price: perOz, landed_unit_price: perOz,
    price, price_amount: price, landed_cost: price, currency: 'USD', quantity, vendor_product_url: url, price_type: 'manual', source_type: 'manual', source_confidence: 0.75, price_confidence: 0.8,
    availability: 'in_stock', availability_status: 'in_stock', approval_status: 'approved', is_active: true, last_checked_at: READ_AT,
  });
  await knex('price_history').insert({ ...key, price, quantity, source: 'manual' });
  await audit(knex, 'price_added', 'products_catalog', product.id, { product: product.name, vendor: vendor.name, url, price, quantity });
  await require('../../routes/admin-inventory').recalcBestPrice(product.id, knex);
}

async function addProduct(knex, { row, price }) {
  const existing = await knex('products_catalog').whereRaw('LOWER(name) = LOWER(?)', [row.name]).orWhere({ epa_reg_number: row.epa_reg_number }).first('id', 'name');
  if (existing) { console.warn(`[${TAG}] ${row.name}: already in the catalog as "${existing.name}", left alone`); return existing; }
  const values = { ...SHARED, ...row, label_source_url: row.label_url };
  for (const column of JSON_COLUMNS) if (values[column]) values[column] = JSON.stringify(values[column]);
  const [product] = await knex('products_catalog').insert(values).returning(['id', 'name']);
  await audit(knex, 'product_added', 'products_catalog', product.id, { product: product.name, epa: row.epa_reg_number, label: row.label_url });
  await addPrice(knex, product, price);
  return product;
}

exports.up = async function up(knex) {
  await addProduct(knex, DOMINANT);
  const generic = await addProduct(knex, CHLOROTHALONIL);
  const brand = await knex('products_catalog').where({ name: BRAND, active: true }).first('id');
  if (!brand) console.warn(`[${TAG}] ${BRAND} is not in the catalog, paired by name`);
  // A pair or limit already on file, on or off, is the office's: it is left as it is.
  const [pair] = await knex('approved_product_generics')
    .insert({ product_name: BRAND, product_id: brand?.id, generic_name: 'Chlorothalonil 720 SFT', generic_product_id: generic.id, approved_on: '2026-12-30' })
    .onConflict(knex.raw('(LOWER(product_name), LOWER(generic_name))')).ignore().returning('id');
  if (pair) await audit(knex, 'pair_added', 'approved_product_generics', pair.id ?? pair, { brand: BRAND, generic: 'Chlorothalonil 720 SFT' });
  const limit = { product_id: generic.id, match_type: 'product', limit_type: 'min_interval_days' };
  if (await knex('product_limits').where(limit).first('id')) return;
  await knex('product_limits').insert({ ...limit, limit_value: 7, limit_unit: 'days', severity: 'warning', description: 'Quali-Pro Chlorothalonil 720 SFT: at least 7 days between sprays (EPA 53883-310 label).' });
  await audit(knex, 'limit_added', 'products_catalog', generic.id, { product: CHLOROTHALONIL.row.name, limit: 'min_interval_days', value: 7 });
};

exports.down = async function down() {};

Object.assign(exports, { CHLOROTHALONIL, DOMINANT, BRAND });
