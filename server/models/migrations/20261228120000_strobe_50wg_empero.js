/**
 * Three generics that had no product of their own (owner 2026-12-28: "add both if tehir cheaper, also add all genrics to
 * inventory"). Strobe 50WG and Empero are new approved pairs; Savitri was approved by name only. Read 2026-12-28: DoMyOwn's price, the
 * EPA label, and an active Florida registration for each.
 *   Strobe 50WG $132.37 a pound, Heritage WDG $445.20 (SiteOne $385). Empero $61.00 a bottle, Sedgehammer 75% $64.48.
 *   Savitri $29.85 for four tubes, Advion Evolution $30.20.
 * Nothing is bought: buy_ok stays off and no stock is written. New rows stay internal and not approved for reports, like the eight of
 * 20261224060000. A product the office already added is left alone; its pair is still made.
 * down() is a no-op: these rows are admin-editable, and audit_log holds what was written.
 */
const TAG = 'migration:20261228120000';
const READ_AT = '2026-12-28T07:15:00.000Z';
const READ_BY = 'label-check-2026-12-28';
const [DOMYOWN, DIY] = [4, 13];
const EPA = 'https://www3.epa.gov/pesticides/chem_search/ppls/';
const SHIRT = 'Long-sleeved shirt, long pants, shoes plus socks';
const DRY = 'Keep people and pets off treated areas until sprays have dried.';
const watering = (rule) => ({ ...rule, verified_at: READ_AT, verified_by: READ_BY });

const PRODUCTS = [
  {
    pair: 'Heritage WDG', brand: 'Heritage WDG',
    brandPrices: [{ vendor: DOMYOWN, price: 445.20, quantity: '1 lb', oz: 16, url: 'https://www.domyown.com/heritage-fungicide-p-14446.html', availability: 'unknown' }],
    row: {
      name: 'Strobe 50WG', category: 'fungicide', active_ingredient: 'Azoxystrobin 50%', epa_reg_number: '53883-343', manufacturer: 'Control Solutions, Inc.',
      signal_word: 'Caution', moa_group: 'Group 11', frac_group: '11', formulation: 'WG', mixing_order_category: 'dry_wg_wdg_wp_df', active_ingredient_cap_group: 'azoxystrobin_50',
      container_size: '1 lb', unit_size_oz: 16, inventory_unit: 'lb', default_unit: 'oz', rate_unit: 'oz',
      default_rate_per_1000: 0.2, min_label_rate_per_1000: 0.2, max_label_rate_per_1000: 0.4, max_annual_per_1000: 3.67,
      use_site_rates: [
        { site: 'turf_disease', siteLabel: 'Lawn patch & leaf diseases (2-4 gal/1k)', unit: 'oz', basis: 'per_1000', rateMin: 0.2, rateMax: 0.4, defaultRate: 0.2, serviceLines: ['lawn'], carrierGalPer1000: 2,
          note: 'EPA 53883-343: 0.2-0.4 oz/1k every 14-28 d (leaf spot 14-21 d, Pythium 10-14 d, take-all 28 d). Max 10 lb/ac/yr (3.67 oz/1k).' },
        { site: 'turf_fairy_ring', siteLabel: 'Fairy ring (4 gal/1k)', unit: 'oz', basis: 'per_1000', rateMin: 0.4, rateMax: 0.4, defaultRate: 0.4, serviceLines: ['lawn'], carrierGalPer1000: 4,
          note: 'EPA 53883-343: 0.4 oz/1k in 4 gal only, with a wetting agent that has no silicone. Again after 28 d if needed.' },
      ],
      target_pests: ['Large patch', 'Brown patch', 'Take-all patch', 'Gray leaf spot', 'Fairy ring', 'Pythium blight', 'Leaf spot', 'Anthracnose'],
      mixing_instructions: 'Mix 0.2 to 0.4 oz in 2 to 4 gallons of water per 1,000 sq ft. Spot sprays: 0.2 oz per 1 to 2 gallons. Keep the tank stirring.',
      burn_or_site_warning: 'Keep drift, and any sprayer that held this product, away from apple trees. Mixed with an EC product or a silicone additive it can burn plants, more so in cool, cloudy weather.',
      compatibility_notes: 'Can burn plants when mixed with emulsifiable concentrates (ECs) or silicone additives. Do not use a sprayer that held this product on apple trees.',
      ppe_text: `Waterproof gloves. ${SHIRT}.`,
      service_report_summary: 'A fungicide that protects turf and plants from fungal disease; it is absorbed into or coats the plant tissue to stop disease organisms from establishing and spreading.',
      post_application_watering: watering({ mode: 'hold', source: 'owner', hold_until: 'dry', label_note: 'Label: no watering line for leaf and patch diseases. Owner (2026-10-27, Heritage WDG): no watering until the spray has dried.' }),
      label_url: `${EPA}053883-00343-20140624.pdf`, label_version: 'EPA PPLS 053883-00343-20140624.pdf', sds_url: 'https://www.domyown.com/msds/Strobe_50WG_MSDS1a.pdf',
      label_source_note: 'Same active and strength as Heritage WDG (azoxystrobin 50%). No more than 3 sprays in a row (2 for gray leaf spot or Pythium). No grazing; no clippings as feed. Toxic to fish. The label asks to avoid spraying when rain or irrigation is expected within 48 hours, to cut runoff.',
    },
    prices: [
      { vendor: DOMYOWN, price: 132.37, quantity: '1 lb', oz: 16, url: 'https://www.domyown.com/strobe-50wg-p-14515.html', availability: 'unknown' },
      { vendor: DIY, price: 185.18, quantity: '1 lb', oz: 16, url: 'https://diypestcontrol.com/strobe-50wg-herbicide', availability: 'in_stock' },
    ],
  },
  {
    pair: 'Sedgehammer', brand: 'Sedgehammer Halosulfuron-methyl 75% Post Emergent Soluble Herbicide',
    row: {
      name: 'Empero Herbicide', category: 'herbicide', active_ingredient: 'Halosulfuron-methyl 75%', epa_reg_number: '91234-31', manufacturer: 'Atticus, LLC',
      signal_word: 'Caution', moa_group: 'Group 2', hrac_group: '2', formulation: 'WDG', mixing_order_category: 'dry_wg_wdg_wp_df', active_ingredient_cap_group: 'halosulfuron_75',
      container_size: '37.7 g', unit_size_oz: 1.33, inventory_unit: 'g', rate_unit: 'g', application_method: 'spot_treatment', rainfast_minutes: 240, mow_hold_days: 2, requires_surfactant: true, allows_surfactant: true,
      default_rate_per_1000: 0.9, min_label_rate_per_1000: 0.434, max_label_rate_per_1000: 0.9, max_annual_per_1000: 3.47,
      use_site_rates: [{ site: 'turf_sedge_spot', siteLabel: 'Lawn nutsedge / kyllinga (1-2 gal/1k + NIS)', unit: 'g', basis: 'per_1000', rateMin: 0.9, rateMax: 0.9, defaultRate: 0.9, serviceLines: ['lawn'], carrierGalPer1000: 1,
        note: 'EPA 91234-31: 0.9 g in 1-2 gal + 2 tsp NIS per gal. Repeat after 6-10 weeks. Max 3.47 g/1k a season (5 1/3 oz/ac): 3 sprays at this rate. Kyllinga: slows it only.' }],
      target_pests: ['Yellow nutsedge', 'Purple nutsedge', 'Kyllinga'],
      mixing_instructions: 'One level scoop (0.9 g) in 1 to 2 gallons of water treats 1,000 sq ft. Add 2 teaspoons of nonionic surfactant per gallon, last. Shake for at least two minutes, and again now and then while spraying.',
      heat_restrictions: 'Label: no tank mix when the high for the day is above 92°F.',
      burn_or_site_warning: 'Label: no tank mix when the high for the day is above 92°F. Established grass only. Keep it off flowers, shrubs and trees.',
      ppe_text: `${SHIRT}.`,
      service_report_summary: 'A selective herbicide absorbed by actively growing weeds through their leaves; the weeds yellow and decline over the following one to three weeks while the surrounding desirable plants are unaffected when applied per label.',
      post_application_watering: watering({ mode: 'hold', source: 'label', hold_hours: 48, label_best_results: true, label_minimum: { hold_hours: 4, advisory: true },
        label_note: 'Label: "After a post-emergence application, delay overhead sprinkler irrigation for 2 to 3 days." Turf section: "best results are obtained with no rainfall or irrigation for at least 4 hours." Owner (2026-10-09): no rain or irrigation for 24 hours after every post-emergent herbicide.' }),
      label_url: `${EPA}091234-00031-20261102.pdf`, label_version: 'EPA PPLS 091234-00031-20261102.pdf', sds_url: 'https://labelsds.com/images/user_uploads/Empero%20SDS%2010-31-22.pdf',
      label_source_note: 'Same active and strength as Sedgehammer 75% (halosulfuron-methyl 75%). Not Empero Q-Pak, which is 5%. No spraying above 15 mph. Do not mow for 2 days before or after. Established grass only. At most 4 sprays a season.',
    },
    prices: [
      { vendor: DOMYOWN, price: 61, quantity: '37.7 g', oz: 1.33, url: 'https://www.domyown.com/empero-p-20869.html', availability: 'unknown' },
      { vendor: DIY, price: 70.98, quantity: '37.7 g', oz: 1.33, url: 'https://diypestcontrol.com/empero-selective-herbicide', availability: 'in_stock' },
    ],
  },
  {
    pair: 'Advion Evolution Cockroach Gel Bait', brand: 'Advion Evolution Cockroach Gel Bait', pairName: 'Atticus Savitri Cockroach Gel Bait',
    row: {
      name: 'Savitri Cockroach Gel Bait', category: 'insecticide', active_ingredient: 'Indoxacarb 0.6%', epa_reg_number: '91234-260', manufacturer: 'Atticus, LLC',
      signal_word: 'Caution', moa_group: 'Group 22A', formulation: 'gel bait', container_size: '4 x 30 g', unit_size_oz: 4.23, inventory_unit: 'g', application_method: 'bait_placement',
      service_lines: ['pest'], default_rate: 0.5, default_unit: 'g/spot', target_pests: ['German cockroaches', 'American cockroaches'],
      mixing_instructions: 'Ready to use. Spots of about 0.5 g (1/4 inch): 1 to 3 per 10 linear feet for light to moderate activity, 3 to 5 for heavy.',
      compatibility_notes: 'Label: do not put it where a repellent spray was just used, and do not spray a repellent over it.',
      ppe_text: `${SHIRT}.`, reentry_text: 'Placed into concealed cracks, crevices, and voids away from accessible contact surfaces.',
      reentry_summary: 'No re-entry wait for living spaces; leave placements undisturbed.',
      customer_precaution_summary: 'Placed in cracks, voids, or protected placements away from people and pets — please do not disturb, remove, or clean off placements.',
      service_report_summary: 'A targeted bait: foraging pests feed on it and share it within the nest or colony, reducing activity at the source instead of only the visible trail.',
      label_url: `${EPA}091234-00260-20230504.pdf`, label_version: 'EPA PPLS 091234-00260-20230504.pdf', sds_url: 'https://www.domyown.com/msds/Savitri_Cockroach_SDS_2023.pdf',
      label_source_note: 'Same active and strength as Advion Evolution (indoxacarb 0.6%). Never within easy reach of children or pets, never on a food surface, never above 120°F. Toxic to fish.',
    },
    prices: [{ vendor: DOMYOWN, price: 29.85, quantity: '4 x 30 g', oz: 4.23, url: 'https://www.domyown.com/savitri-cockroach-gel-bait-p-25483.html', availability: 'unknown' }],
  },
];
const JSON_COLUMNS = ['service_lines', 'use_site_rates', 'target_pests', 'post_application_watering'];
const SHARED = {
  service_lines: ['lawn'], product_type: 'pesticide', active: true, tech_selectable: true, restricted_use: false, bid_list: false, needs_pricing: true,
  auto_reorder_enabled: false, customer_visibility: 'internal_only', content_status: 'draft', rate_public_visibility: 'hidden',
  approved_for_public_page: false, approved_for_estimate_packet: false, approved_for_service_report: false, label_verified_at: READ_AT, label_verified_by: READ_BY,
  reentry_text: DRY, reentry_summary: 'Stay off treated areas until the application has dried.', customer_precaution_summary: `Per the product label: ${DRY[0].toLowerCase()}${DRY.slice(1)}`,
};

const audit = (knex, action, type, id, metadata) => require('../../services/audit-log').recordAuditEvent({
  actor_type: 'system', action: `${TAG}:${action}`, resource_type: type, resource_id: String(id), metadata, critical: true, trx: knex,
});

// A store that already has a price on the product keeps it.
async function addPrices(knex, product, prices) {
  // The price form takes this lock before it reads or writes a product's prices.
  await knex.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['inventory.best_price', String(product.id)]);
  for (const { vendor: code, price, quantity, oz, url, availability } of prices) {
    const vendor = await knex('vendors').where({ code, active: true }).first('id', 'name');
    const key = { product_id: product.id, vendor_id: vendor?.id };
    if (!vendor || await knex('vendor_pricing').where(key).first('id')) continue;
    const perOz = Math.round((price / oz) * 10000) / 10000;
    await knex('vendor_pricing').insert({
      ...key, price, price_amount: price, landed_cost: price, currency: 'USD', quantity, vendor_product_url: url, shipping_cost: 0, shipping_estimate: 0,
      unit_normalized: 'oz', price_per_oz: perOz, normalized_unit_price: perOz, landed_unit_price: perOz, price_type: 'manual', source_type: 'manual', source_confidence: 0.75, price_confidence: 0.8,
      availability, availability_status: availability, approval_status: 'approved', is_active: true, last_checked_at: READ_AT,
    });
    await knex('price_history').insert({ ...key, price, quantity, source: 'manual' });
    await audit(knex, 'price_added', 'products_catalog', product.id, { product: product.name, vendor: vendor.name, url, price, quantity });
  }
  await require('../../routes/admin-inventory').recalcBestPrice(product.id, knex);
}

async function addProduct(knex, { row, prices }) {
  const values = { ...SHARED, ...row, label_source_url: row.label_url };
  for (const column of JSON_COLUMNS) if (values[column]) values[column] = JSON.stringify(values[column]);
  const [product] = await knex('products_catalog').insert(values).returning(['id', 'name']);
  await audit(knex, 'product_added', 'products_catalog', product.id, { product: product.name, epa: row.epa_reg_number, label: row.label_url });
  await addPrices(knex, product, prices);
  return product;
}

exports.up = async function up(knex) {
  for (const entry of PRODUCTS) {
    const { pair, brand: brandName, brandPrices, row, pairName = row.name } = entry;
    const existing = await knex('products_catalog').whereRaw('LOWER(name) = LOWER(?)', [row.name]).orWhere({ epa_reg_number: row.epa_reg_number }).first('id');
    const generic = existing || await addProduct(knex, entry);
    const brand = await knex('products_catalog').where({ name: brandName, active: true }).first('id', 'name');
    if (brand && brandPrices) await addPrices(knex, brand, brandPrices);
    await knex('approved_product_generics').insert({ product_name: pair, product_id: brand?.id, generic_name: pairName, generic_product_id: generic.id, approved_on: '2026-12-28' })
      .onConflict(knex.raw('(LOWER(product_name), LOWER(generic_name))')).ignore();
    await knex('approved_product_generics').where({ product_name: pair, generic_name: pairName }).whereNull('generic_product_id').update({ generic_product_id: generic.id, updated_at: knex.fn.now() });
    // Its name was a second name on the brand: it now belongs to the generic's own row.
    if (brand) await knex('product_aliases').where({ product_id: brand.id }).whereIn('alias_name', [row.name, pairName]).update({ product_id: generic.id, updated_at: knex.fn.now() });
  }
};

exports.down = async function down() {};

exports.PRODUCTS = PRODUCTS;
