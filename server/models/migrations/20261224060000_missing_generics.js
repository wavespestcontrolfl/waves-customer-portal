/**
 * Eight generics that were scoped but never added (owner 2026-12-23, "yes, with pictuires, data, etc").
 * Each has its own EPA number, so each is its own product, never a second name on the brand. Florida registration, the
 * EPA label and the seller's page were all read on 2026-12-23. Kept out: Globe 50 WG, FiPro foam and Neemix 4.5
 * (no active Florida registration under those names).
 *
 * New rows stay internal: not public, not on the bid list, not approved for reports. A product or price the office already
 * added is left alone. D-Fense Dust and Halo 75WDG Select were second names on the brand; the names move to the new rows.
 * down() is a no-op: these rows are admin-editable, and audit_log holds what was written.
 */
const TAG = 'migration:20261224060000';
const READ_AT = '2026-12-23T00:00:00.000Z';
const READ_BY = 'label-check-2026-12-23';
const EPA = 'https://www3.epa.gov/pesticides/chem_search/ppls/';
const CDN = 'https://cdn.shopify.com/s/files/1/';
const IMT = 'https://www.intermountainturf.com/products/';
const KEYSTONE = 'https://www.keystonepestsolutions.com/index.php?main_page=product_info&';
// Code 27 is Costco (.claude/vendor-codes.md).
const PEST_WAREHOUSE = {
  name: 'MyPestWarehouse', code: 28, type: 'online', website: 'https://mypestwarehouse.com', active: true,
  price_scraping_enabled: false, scraping_priority: 'skip', notes: 'Added for Azoxy 50WDG Select, which our other sellers no longer stock. No price scan.',
};
const SHIRT = 'Long-sleeved shirt, long pants, shoes plus socks';
const DRY = 'Keep people and pets off treated areas until sprays have dried.';
const WEEDS = 'A selective herbicide absorbed by actively growing weeds through their leaves; the weeds yellow and decline over the following one to three weeks while the surrounding desirable plants are unaffected when applied per label.';
const DISEASE = 'A fungicide that protects turf and plants from fungal disease; it is absorbed into or coats the plant tissue to stop disease organisms from establishing and spreading.';
const OWNER_24H = 'Owner (2026-10-09): no rain or irrigation for 24 hours after every post-emergent herbicide.';
const watering = (rule) => ({ ...rule, verified_at: READ_AT, verified_by: READ_BY });

const PRODUCTS = [
  {
    brand: { name: 'Tenacity Herbicide', epa: '100-1267' }, cap: 'mesotrione',
    row: {
      name: 'Torocity Herbicide', category: 'herbicide', active_ingredient: 'Mesotrione 40%', epa_reg_number: '91234-75', manufacturer: 'Atticus, LLC',
      signal_word: 'Caution', moa_group: 'Group 27', hrac_group: '27', formulation: 'SC', mixing_order_category: 'liquid_flowable_sc',
      container_size: '1 gal', unit_size_oz: 128, inventory_unit: 'fl_oz', rate_unit: 'fl_oz', service_lines: ['lawn'], application_method: 'spot_treatment',
      // No opening rate: the completion form would offer it for any lawn and any method, and the label allows neither.
      min_label_rate_per_1000: 0.0833, max_label_rate_per_1000: 0.184, max_annual_per_1000: 0.367,
      use_site_rates: [{ site: 'turf_weed_spot', siteLabel: 'Lawn weed spot spray (1 gal/1k + NIS)', unit: 'fl oz', basis: 'per_1000', rateMin: 0.0833, rateMax: 0.0833, defaultRate: 0.0833, serviceLines: ['lawn'], carrierGalPer1000: 1,
        note: 'EPA 91234-75: 1 tsp + 3 tsp NIS in 2 gal, sprayed at 1 gal/1k. Max 16 fl oz/ac/yr, 4 apps, 14+ d apart.' }],
      labeled_turf_species: ['centipede'], excluded_turf_species: ['bermuda', 'zoysia', 'seashore_paspalum', 'st_augustine'], requires_surfactant: true,
      burn_or_site_warning: 'Home lawns: spot spray only. The label bans broadcast sprays on a home lawn unless it is being reseeded or renovated. Not for bermuda, zoysia or seashore paspalum; St. Augustine only where it is grown for sod. Treated grass can turn white for several weeks.',
      target_pests: ['Crabgrass', 'Goosegrass', 'Florida pusley', 'Yellow nutsedge', 'Lawn burweed'],
      mixing_instructions: 'Spot spray: 1 teaspoon of product and 3 teaspoons of nonionic surfactant in 2 gallons of water, sprayed at 1 gallon per 1,000 sq ft. Repeat after 2 to 3 weeks.',
      compatibility_notes: 'No organophosphate or carbamate insecticide within 7 days.',
      ppe_text: `${SHIRT}, chemical-resistant gloves.`, reentry_text: DRY, service_report_summary: WEEDS,
      post_application_watering: watering({ mode: 'hold', source: 'owner', hold_hours: 24, label_minimum: { hold_until: 'dry' }, then_water_in: { water_in_inches: 0.15, water_in_by_hours: 240 },
        label_note: `Label: "Activate Torocity with 0.15 inches of irrigation if rain hasn't fallen within 10 days of application." Postemergence use: rainfast not stated. ${OWNER_24H}` }),
      label_url: `${EPA}091234-00075-20260929.pdf`, label_version: 'EPA PPLS 091234-00075-20260929.pdf', sds_url: `${CDN}0660/9331/8282/files/Torocity_sds.pdf`,
      label_source_note: 'Same active and strength as Tenacity (mesotrione 40%, 4 lb/gal). Turf section: 4-8 fl oz/ac per application (centipede 5-8), at least 30 gal/ac, max 16 fl oz/ac a year. Home lawns: "DO NOT make broadcast applications ... unless the home lawn is being reseeded and/or renovated".',
    },
    prices: [
      { vendorCode: 9, price: 149.95, quantity: '1 gal', oz: 128, url: `${KEYSTONE}cPath=33_35&products_id=1048`, unmarked: true },
      { vendorCode: 8, price: 173.15, quantity: '1 gal', oz: 128, url: `${IMT}torocity-4sc-herbicide-tenacity-gallon`, sku: 'torocity1' },
      { vendorCode: 4, price: 221.11, quantity: '1 gal', oz: 128, url: 'https://www.domyown.com/torocity-herbicide-p-25495.html?sub_id=25647', sku: '25647', free: true },
    ],
  },
  {
    brand: { name: 'Heritage WDG', epa: '100-1093' }, cap: 'azoxystrobin_50',
    row: {
      name: 'Azoxy 50WDG Select', category: 'fungicide', active_ingredient: 'Azoxystrobin 50%', epa_reg_number: '89442-35', manufacturer: 'Prime Source, a division of Albaugh, LLC',
      signal_word: 'Caution', moa_group: 'Group 11', frac_group: '11', formulation: 'WDG', mixing_order_category: 'dry_wg_wdg_wp_df',
      container_size: '1 lb', unit_size_oz: 16, inventory_unit: 'lb', default_unit: 'oz', rate_unit: 'oz', service_lines: ['lawn'],
      default_rate_per_1000: 0.2, min_label_rate_per_1000: 0.2, max_label_rate_per_1000: 0.4, max_annual_per_1000: 3.67,
      use_site_rates: [
        { site: 'turf_disease', siteLabel: 'Lawn patch & leaf diseases (2-4 gal/1k)', unit: 'oz', basis: 'per_1000', rateMin: 0.2, rateMax: 0.4, defaultRate: 0.2, serviceLines: ['lawn'], carrierGalPer1000: 2,
          note: 'EPA 89442-35: 0.2-0.4 oz/1k every 14-28 d (Pythium 10-14 d). Max 10 lb/ac/yr (3.67 oz/1k), 9 apps a year.' },
        { site: 'turf_high_rate', siteLabel: 'Fairy ring & bermudagrass decline (2-4 gal/1k)', unit: 'oz', basis: 'per_1000', rateMin: 0.4, rateMax: 0.4, defaultRate: 0.4, serviceLines: ['lawn'], carrierGalPer1000: 2,
          note: 'EPA 89442-35: 0.4 oz/1k only, every 28 d. Fairy ring: add a wetting agent and water in right away, 1/8-1/4 inch.' },
      ],
      target_pests: ['Large patch', 'Brown patch', 'Take-all patch', 'Gray leaf spot', 'Fairy ring', 'Pythium blight', 'Leaf spot', 'Anthracnose'],
      mixing_instructions: 'Mix 0.2 to 0.4 oz in 2 to 4 gallons of water per 1,000 sq ft. Spot sprays: 0.2 oz per 1 to 2 gallons. Keep the tank stirring.',
      burn_or_site_warning: 'Keep drift, and any sprayer that held this product, away from apple, crabapple and flowering cherry trees. Label: no spraying above 15 mph.',
      compatibility_notes: 'Never let drift, or a sprayer that held this product, reach apple, crabapple or flowering cherry trees.',
      ppe_text: `Gloves (14+ mil). ${SHIRT}. Loading a ground boom: NIOSH respirator.`,
      reentry_text: DRY, service_report_summary: DISEASE,
      post_application_watering: watering({ mode: 'hold', source: 'owner', hold_until: 'dry',
        label_note: 'Label: no watering line for leaf and patch diseases. Owner (2026-10-27, Heritage WDG): no watering until the spray has dried.',
        by_target: [
          { mode: 'water_in', match: ['fairy ring'], water_in_inches: 0.25, water_in_by_hours: 24, water_in_same_day: true, label_note: 'Label: "water in immediately with 1/8 to 1/4 inches of irrigation."' },
          { mode: 'water_in', match: ['root dysfunction'], water_in_inches: 0.2, water_in_by_hours: 24, label_window: 'directs', label_note: 'Label: "Irrigate with 0.1 to 0.2 inches within 24 hours after application to facilitate movement into the root zone."' },
        ] }),
      label_url: `${EPA}089442-00035-20201125.pdf`, label_version: 'EPA PPLS 089442-00035-20201125.pdf', sds_url: 'https://labelsds.com/images/user_uploads/Azoxy%2050%20WDG%20Fungicide%20SDS%204-12-24.pdf',
      label_source_note: 'Same active and strength as Heritage WDG (azoxystrobin 50%). The maker has discontinued it (Intermountain Turf and DoMyOwn, 2026-12-23): remaining stock only. No spraying above 15 mph. No more than 3 sprays in a row (2 for gray leaf spot or Pythium). Gloves: PVC, nitrile or butyl, 14 mil or thicker. Loading a ground boom also needs a NIOSH-approved particulate respirator.',
    },
    prices: [{ vendorCode: PEST_WAREHOUSE.code, price: 119, quantity: '1 lb', oz: 16, url: 'https://mypestwarehouse.com/products/select-source-azoxy-50wdg-8lbs', sku: '357264', free: true }],
  },
  {
    brand: { name: 'Medallion SC', epa: '100-1448' }, cap: 'fludioxonil',
    row: {
      name: 'Fludioxonil SC Fungicide', category: 'fungicide', active_ingredient: 'Fludioxonil 11.8%', epa_reg_number: '42750-255', manufacturer: 'Albaugh, LLC',
      signal_word: 'Caution', moa_group: 'Group 12', frac_group: '12', formulation: 'SC', mixing_order_category: 'liquid_flowable_sc',
      container_size: '1 gal', unit_size_oz: 128, inventory_unit: 'fl_oz', default_unit: 'fl_oz', rate_unit: 'fl_oz', service_lines: ['lawn'],
      default_rate_per_1000: 1, min_label_rate_per_1000: 0.75, max_label_rate_per_1000: 2, max_annual_per_1000: 6,
      use_site_rates: [
        { site: 'turf_leaf_disease', siteLabel: 'Lawn leaf spots & anthracnose', unit: 'fl oz', basis: 'per_1000', rateMin: 1, rateMax: 2, defaultRate: 1, serviceLines: ['lawn'],
          note: 'EPA 42750-255: gray leaf spot, anthracnose every 14 d; leaf spot every 14-21 d. Max 6 fl oz/1k a year.' },
        { site: 'turf_brown_patch_7d', siteLabel: 'Lawn brown patch, every 7 days', unit: 'fl oz', basis: 'per_1000', rateMin: 0.75, rateMax: 1, defaultRate: 1, serviceLines: ['lawn'],
          note: 'EPA 42750-255: 0.75-1 fl oz/1k every 7 d. Max 6 fl oz/1k a year.' },
        { site: 'turf_brown_patch_14d', siteLabel: 'Lawn brown patch, every 14 days', unit: 'fl oz', basis: 'per_1000', rateMin: 2, rateMax: 2, defaultRate: 2, serviceLines: ['lawn'],
          note: 'EPA 42750-255: 2 fl oz/1k every 14 d. Max 6 fl oz/1k a year.' },
        { site: 'turf_summer_patch', siteLabel: 'Lawn summer patch', unit: 'fl oz', basis: 'per_1000', rateMin: 2, rateMax: 2, defaultRate: 2, serviceLines: ['lawn'],
          note: 'EPA 42750-255: 2 fl oz/1k every 14 d. Max 6 fl oz/1k a year.' },
      ],
      allows_surfactant: false, target_pests: ['Brown patch', 'Gray leaf spot', 'Leaf spot', 'Anthracnose', 'Summer patch'],
      burn_or_site_warning: 'Label: stay 75 ft from lakes, ponds, streams, marshes and other water, and no spraying in wind or gusts above 10 mph near it. No oils or adjuvants in the tank.',
      compatibility_notes: 'Label: "Use with oils or adjuvants may cause plant damage."',
      ppe_text: `${SHIRT}.`, reentry_text: DRY, service_report_summary: DISEASE,
      post_application_watering: watering({ mode: 'hold', source: 'label', hold_until: 'dry', label_note: 'Label: "For control of foliar diseases, allow sprayed area to completely dry before irrigation."' }),
      label_url: `${EPA}042750-00255-20251204.pdf`, label_version: 'EPA PPLS 042750-00255-20251204.pdf', sds_url: `${CDN}0660/9331/8282/files/fludioxonil-sc-safety-data-sheet.pdf`,
      label_source_note: 'Same active and strength as Medallion SC (fludioxonil 11.8%). Stay 75 ft from water, and no spraying above 10 mph near it. No grazing; no clippings as feed.',
    },
    prices: [{ vendorCode: 8, price: 474.25, quantity: '1 gal', oz: 128, url: `${IMT}fludioxonil-sc-fungicide`, sku: 'fludioxsc1' }],
  },
  {
    brand: { name: 'Subdue Maxx Fungicide', epa: '100-796' }, cap: 'mefenoxam',
    row: {
      name: 'Quali-Pro Mefenoxam 2 AQ', category: 'fungicide', active_ingredient: 'Mefenoxam 22.5% (2 lb/gal)', epa_reg_number: '53883-433', manufacturer: 'Control Solutions, Inc.',
      signal_word: 'Warning', moa_group: 'Group 4', frac_group: '4', formulation: 'AQ', mixing_order_category: 'liquid_flowable_sc',
      container_size: '1 gal', unit_size_oz: 128, inventory_unit: 'fl_oz', default_unit: 'fl_oz', rate_unit: 'fl_oz', service_lines: ['lawn'],
      default_rate_per_1000: 0.49, min_label_rate_per_1000: 0.49, max_label_rate_per_1000: 0.98,
      use_site_rates: [{ site: 'turf_disease', siteLabel: 'Established lawn: Pythium & downy mildew', unit: 'fl oz', basis: 'per_1000', rateMin: 0.49, rateMax: 0.98, defaultRate: 0.49, serviceLines: ['lawn'], carrierGalPer1000: 1,
        note: 'EPA 53883-433: 0.49-0.98 fl oz/1k in 1-5 gal every 10-21 d. Used alone, max 3 apps a season.' },
      { site: 'turf_new_seed', siteLabel: 'Newly seeded lawn: Pythium & damping-off', unit: 'fl oz', basis: 'per_1000', rateMin: 0.49, rateMax: 0.98, defaultRate: 0.49, serviceLines: ['lawn'], carrierGalPer1000: 1,
        note: 'EPA 53883-433: right after seeding, 1-5 gal/1k; repeat every 7-14 d. Water in 1/2 inch within 24 h. Max 3 apps a season.' }],
      // The form opens with the first three: the established-lawn use.
      target_pests: ['Pythium blight', 'Yellow tuft (downy mildew)', 'Downy mildew', 'Pythium damping-off', 'Pythium blight (newly seeded)'],
      mixing_instructions: 'Half fill the tank, start stirring, add the product, then the rest of the water. Keep it stirring until the tank is empty. Powders and granules go in first.',
      ppe_text: `Goggles or face shield, chemical-resistant gloves (14+ mil). ${SHIRT}.`, reentry_text: DRY, service_report_summary: DISEASE,
      post_application_watering: watering({ mode: 'hold', source: 'owner', hold_until: 'dry', label_note: 'Label (established turf, foliar use): no watering line. Owner (Subdue Maxx): hold until the spray has dried.',
        by_target: [{ mode: 'water_in', match: ['damping-off', 'damping off', 'newly seeded'], water_in_inches: 0.5, water_in_by_hours: 24, rain_counts: true, label_window: 'best_results',
          label_note: 'Label (newly seeded areas, for best efficacy): "1/2 inch irrigation or rainfall is required within 24 hours after application."' }] }),
      label_url: `${EPA}053883-00433-20240912.pdf`, label_version: 'EPA PPLS 053883-00433-20240912.pdf', sds_url: `${CDN}0660/9331/8282/files/MEFENOXAM_2_AQ_MSDS.pdf`,
      label_source_note: 'Same active and strength as Subdue Maxx (2 lb mefenoxam per gallon; that label prints 22.0%). Signal word is WARNING: substantial but temporary eye injury. No yearly amount for turf, only 3 applications a season (6 lb active/ac a year is the landscape and nursery limit). Older jugs carry EPA 66222-216: a different registration.',
    },
    prices: [{ vendorCode: 8, price: 408.75, quantity: '1 gal', oz: 128, url: `${IMT}mefenoxam-2aq-fungicide-gallon`, sku: 'mefenoxam1' }],
  },
  {
    brand: { name: 'Floramite Miticide 1 qt', epa: '70506-537' }, cap: 'bifenazate',
    row: {
      name: 'Bifenamite 2SC', category: 'insecticide', subcategory: 'Spider mite specialist', active_ingredient: 'Bifenazate 22.6%', epa_reg_number: '42750-320', manufacturer: 'Albaugh, LLC',
      signal_word: 'Caution', moa_group: 'Group 20D', irac_group: '20D', formulation: 'SC', mixing_order_category: 'liquid_flowable_sc',
      container_size: '1 qt', unit_size_oz: 32, inventory_unit: 'fl_oz', default_rate: '0.04-0.08', default_unit: 'fl_oz/gal', service_lines: ['tree_shrub'], application_method: 'foliar_spray', max_annual_per_1000: 0.734,
      use_site_rates: [{ site: 'ornamental_mites', siteLabel: 'Shrub & tree spider mites (foliar)', unit: 'fl oz', basis: 'per_gallon', rateMin: 0.04, rateMax: 0.08, defaultRate: 0.04, serviceLines: ['tree_shrub'],
        note: 'EPA 42750-320: 4-8 fl oz/100 gal, 1-4 qt of mix per 100 sq ft. Max 2 sprays and 32 fl oz/ac a year.' }],
      target_pests: ['Twospotted spider mites', 'Southern red mite', 'Spruce spider mite', 'Citrus red mite'],
      mixing_instructions: 'Mix 4 to 8 fl oz per 100 gallons (1/4 to 1/2 teaspoon per gallon) and cover both sides of the leaves. Keep the tank at pH 5.5 to 6.5.',
      burn_or_site_warning: 'Spider mites only: no control of rust, broad or flat mites. Do not spray while bees are foraging.',
      pollinator_precautions: 'Moderately toxic to bees. Do not spray while bees are foraging the treatment area.',
      ppe_text: `${SHIRT}.`, reentry_text: DRY,
      service_report_summary: 'A miticide sprayed on the leaves of shrubs and trees where spider mites feed.',
      label_url: `${EPA}042750-00320-20191129.pdf`, label_version: 'EPA PPLS 042750-00320-20191129.pdf', sds_url: `${CDN}0660/9331/8282/files/bifenamite-2sc-safety-data-sheet.pdf`,
      label_source_note: 'Same active and strength as Floramite SC (bifenazate 22.6%, 2 lb/gal). The EPA copy calls it Bifenazate 2SC. Does not control rust, broad or flat mites. No ground-boom spraying above 10 mph.',
    },
    prices: [
      { vendorCode: 9, price: 169.95, quantity: '1 qt', oz: 32, url: `${KEYSTONE}cPath=33_39&products_id=927`, unmarked: true },
      { vendorCode: 8, price: 192.45, quantity: '1 qt', oz: 32, url: `${IMT}bifenamite-2sc-insecticide-miticide-quart-32-oz`, sku: 'bifenamite2scqt' },
      { vendorCode: 6, price: 199.95, quantity: '1 qt', oz: 32, url: 'https://chemicalwarehouse.com/products/bifenamite-2sc', sku: 'ES10573', free: true },
      { vendorCode: 4, price: 249.35, quantity: '1 qt', oz: 32, url: 'https://www.domyown.com/bifenamite-2ec-ornamental-insecticide-p-24903.html', sku: '24903', free: true },
    ],
  },
  {
    brand: { name: 'Snapshot 2.5TG', epa: '62719-175' }, cap: 'trifluralin_isoxaben',
    row: {
      name: 'Quali-Pro T/I 2.5 G', category: 'herbicide', subcategory: 'Granular bed pre-emergent', active_ingredient: 'Trifluralin 2% + Isoxaben 0.5%', epa_reg_number: '53883-435', manufacturer: 'Control Solutions, Inc.',
      signal_word: 'Caution', moa_group: 'Group 3 + 29', hrac_group: '3 + 29', formulation: 'granular',
      container_size: '50 lb', unit_size_oz: 800, net_bag_weight_lb: 50, inventory_unit: 'lb', rate_unit: 'lb', service_lines: ['tree_shrub'], application_method: 'granular_broadcast',
      default_rate_per_1000: 2.3, min_label_rate_per_1000: 2.3, max_label_rate_per_1000: 4.6, max_annual_per_1000: 13.77,
      use_site_rates: [
        { site: 'ornamental_bed_100', siteLabel: 'Beds: crabgrass, annual bluegrass, chickweed', unit: 'lb', basis: 'per_100_bed', rateMin: 0.23, rateMax: 0.23, defaultRate: 0.23, serviceLines: ['tree_shrub'],
          note: 'EPA 53883-435: 100 lb/ac. Max 600 lb/ac in 12 months.' },
        { site: 'ornamental_bed_150', siteLabel: 'Beds: spotted spurge, chamberbitter, dandelion', unit: 'lb', basis: 'per_100_bed', rateMin: 0.35, rateMax: 0.35, defaultRate: 0.35, serviceLines: ['tree_shrub'],
          note: 'EPA 53883-435: 150 lb/ac. Wait 60 d after the last application. Max 600 lb/ac in 12 months.' },
        { site: 'ornamental_bed_200', siteLabel: 'Beds: prostrate spurge, goosegrass, dogfennel', unit: 'lb', basis: 'per_100_bed', rateMin: 0.46, rateMax: 0.46, defaultRate: 0.46, serviceLines: ['tree_shrub'],
          note: 'EPA 53883-435: 200 lb/ac. Wait 60 d after the last application. Max 600 lb/ac in 12 months.' },
      ],
      burn_or_site_warning: 'Landscape beds only, not lawns. Not for bedding plants, or beds where they will go within a year, or new plantings before the soil has settled.',
      // The form opens with the first three, which the opening rate controls. Spurge needs more. "Landscape bed" is what keeps
      // the form from filling in the whole lawn's area.
      target_pests: ['Landscape bed crabgrass (pre-emergent)', 'Landscape bed annual bluegrass', 'Landscape bed chickweed', 'Landscape bed spurge', 'Landscape bed chamberbitter', 'Landscape bed goosegrass'],
      ppe_text: `${SHIRT}.`, reentry_text: 'Keep people and pets out of treated beds until the dust has settled.',
      reentry_summary: 'Stay out of treated beds until the dust has settled.', customer_precaution_summary: 'Per the product label: keep people and pets out of treated beds until the dust has settled.',
      service_report_summary: 'A pre-emergent herbicide that forms an invisible barrier at the soil surface, stopping weed seeds as they germinate. It works on weeds that have not yet emerged and does not harm established plants when applied per label.',
      post_application_watering: watering({ mode: 'water_in', source: 'label', water_in_inches: 0.5, water_in_by_hours: 24, rain_counts: true, label_window: 'directs',
        label_note: 'Label (landscape beds, not turf): "must be soil-incorporated within 24 hours of application either by mechanical incorporation or at least 0.5 acre inch of water (rainfall, irrigation)."' }),
      label_url: `${EPA}053883-00435-20201108.pdf`, label_version: 'EPA PPLS 053883-00435-20201108.pdf', sds_url: `${CDN}0660/9331/8282/files/TI_2.5_G_MSDS1a.pdf`,
      label_source_note: 'Same actives and strength as Snapshot 2.5TG (trifluralin 2% + isoxaben 0.5%). The label prints isoxaben as Group 21, its old number; it is Group 29 now, as on Snapshot. Sellers may still post the older 66222-224 label.',
    },
    prices: [{ vendorCode: 3, price: 108, quantity: '50 lb', oz: 800, url: 'https://www.solutionsstores.com/quali-pro-t-i-2-5-g-herbicide-snapshot-generic', sku: 'QUAL12' }],
  },
  {
    // No yearly limit on this label or on Delta Dust's, so no shared group.
    brand: { name: 'Delta Dust', epa: '101563-6' },
    row: {
      name: 'D-Fense Dust', category: 'insecticide', active_ingredient: 'Deltamethrin 0.05%', epa_reg_number: '53883-283', manufacturer: 'Control Solutions, Inc.',
      signal_word: 'Caution', moa_group: 'Group 3A', irac_group: '3A', formulation: 'dust',
      container_size: '1 lb', unit_size_oz: 16, inventory_unit: 'lb', default_unit: 'lb', rate_unit: 'lb', service_lines: ['pest'], application_method: 'spot_treatment', default_rate_per_1000: 0.5, max_label_rate_per_1000: 0.5,
      use_site_rates: [{ site: 'structural_dust', siteLabel: 'Cracks, crevices & voids (hand duster)', unit: 'oz', basis: 'direct', rateMin: 0, rateMax: 0, defaultRate: 0, serviceLines: ['pest'],
        note: 'EPA 53883-283: 1 oz treats 125 sq ft (0.5 lb/1k), as a thin layer. Repeat after 10 days only if needed.' }],
      target_pests: ['Ants', 'Carpenter ants', 'Cockroaches', 'Silverfish', 'Wasps', 'Bed bugs', 'Fleas'],
      burn_or_site_warning: 'In homes: cracks, crevices and voids only, never broadcast on floors or floor coverings. Extremely toxic to fish.',
      pollinator_precautions: 'Highly toxic to bees. Do not apply, or let it drift, onto blooming plants bees are visiting.',
      ppe_text: `${SHIRT}.`, reentry_text: 'No re-entry wait for living spaces; treated voids stay undisturbed.',
      reentry_summary: 'No re-entry wait for living spaces; treated voids stay undisturbed.',
      customer_precaution_summary: 'Applied into cracks, voids, and wall penetrations where people and pets cannot contact it. Do not disturb treated voids.',
      service_report_summary: 'An insecticidal dust applied into cracks, voids, and wall penetrations where insects travel and harbor — areas people and pets do not contact.',
      label_url: `${EPA}053883-00283-20260609.pdf`, label_version: 'EPA PPLS 053883-00283-20260609.pdf', sds_url: 'https://docs.diypestcontrol.com/SPEC/SDS-2/D-Fense_Dust_SDS.pdf',
      label_source_note: 'Same active and strength as Delta Dust (deltamethrin 0.05%). The EPA copy calls it DM Dust 0.05%. 2-3 g per square yard, or 0.5 lb/1k. Homes: not broadcast on floors or floor coverings. Extremely toxic to fish.',
    },
    prices: [
      { vendorCode: 13, price: 18.99, quantity: '1 lb', oz: 16, url: 'https://diypestcontrol.com/d-fense-dust', sku: 'CSI2479', free: true },
      { vendorCode: 3, price: 8.41, quantity: '1 lb', oz: 16, url: 'https://www.solutionsstores.com/d-fense-dust', sku: 'CSI3' },
    ],
  },
  {
    brand: { name: 'Sedgehammer Halosulfuron-methyl 75% Post Emergent Soluble Herbicide', epa: '81880-1-10163' }, cap: 'halosulfuron_75',
    row: {
      name: 'Halo 75WDG Select', category: 'herbicide', active_ingredient: 'Halosulfuron-methyl 75%', epa_reg_number: '89442-34', manufacturer: 'Prime Source, a division of Albaugh, LLC',
      signal_word: 'Caution', moa_group: 'Group 2', hrac_group: '2', formulation: 'WDG', mixing_order_category: 'dry_wg_wdg_wp_df',
      container_size: '37.7 g', unit_size_oz: 1.33, inventory_unit: 'g', rate_unit: 'g', service_lines: ['lawn'], application_method: 'spot_treatment', rainfast_minutes: 240, mow_hold_days: 2,
      default_rate_per_1000: 0.9, min_label_rate_per_1000: 0.434, max_label_rate_per_1000: 0.9, max_annual_per_1000: 3.47,
      use_site_rates: [{ site: 'turf_sedge_spot', siteLabel: 'Lawn nutsedge / kyllinga (1-2 gal/1k + NIS)', unit: 'g', basis: 'per_1000', rateMin: 0.9, rateMax: 0.9, defaultRate: 0.9, serviceLines: ['lawn'], carrierGalPer1000: 1,
        note: 'EPA 89442-34: 0.9 g in 1-2 gal + 2 tsp NIS per gal. Repeat after 6-10 weeks. Max 3.47 g/1k a season (5 1/3 oz/ac): 3 sprays at this rate.' }],
      heat_restrictions: 'Label: no tank mix when the high for the day is above 92°F.',
      burn_or_site_warning: 'Label: no tank mix when the high for the day is above 92°F. Established grass only.',
      requires_surfactant: true, target_pests: ['Yellow nutsedge', 'Purple nutsedge', 'Kyllinga'],
      mixing_instructions: 'One level scoop (0.9 g) in 1 to 2 gallons of water treats 1,000 sq ft. Add 2 teaspoons of nonionic surfactant per gallon, last. Shake for at least two minutes, and again now and then while spraying.',
      ppe_text: `${SHIRT}.`, reentry_text: DRY, service_report_summary: WEEDS,
      post_application_watering: watering({ mode: 'hold', source: 'label', hold_hours: 48, label_best_results: true, label_minimum: { hold_hours: 4, advisory: true },
        label_note: `Label: "After a post-emergence application, delay overhead sprinkler irrigation for 2 to 3 days." Turf section: "best results are obtained with no rainfall or irrigation for at least 4 hours." ${OWNER_24H}` }),
      label_url: `${EPA}089442-00034-20191211.pdf`, label_version: 'EPA PPLS 089442-00034-20191211.pdf', sds_url: `${CDN}0664/5851/7690/files/halo-75wdg-select-safety-data-sheet.pdf`,
      label_source_note: 'Same active and strength as Sedgehammer 75% (halosulfuron-methyl 75%). No spraying above 10 mph. Do not mow for 2 days before or after. Established grass only.',
    },
    prices: [
      { vendorCode: 8, price: 54.57, quantity: '37.7 g', oz: 1.33, url: `${IMT}halo-75wdg-select-herbicide-bottle-1-33-oz`, sku: 'halo751.33' },
      { vendorCode: 9, price: 59.95, quantity: '37.7 g', oz: 1.33, url: `${KEYSTONE}cPath=33_35&products_id=975`, unmarked: true },
      { vendorCode: 3, price: 59.51, quantity: '37.7 g', oz: 1.33, url: 'https://www.solutionsstores.com/halo-75-wdg-select', sku: 'PRIM23' },
      { vendorCode: 4, price: 65.13, quantity: '37.7 g', oz: 1.33, url: 'https://www.domyown.com/halo-75wdg-select-p-18835.html', sku: '18835', free: true },
    ],
  },
];
const JSON_COLUMNS = ['service_lines', 'use_site_rates', 'labeled_turf_species', 'excluded_turf_species', 'target_pests', 'post_application_watering'];
const SPRAY_DEFAULTS = {
  customer_precaution_summary: 'Per the product label: keep people and pets off treated areas until sprays have dried.',
  reentry_summary: 'Stay off treated areas until the application has dried.',
};
const INTERNAL = {
  product_type: 'pesticide', active: true, tech_selectable: true, restricted_use: false, bid_list: false, needs_pricing: true, auto_reorder_enabled: false,
  customer_visibility: 'internal_only', content_status: 'draft', rate_public_visibility: 'hidden',
  approved_for_public_page: false, approved_for_estimate_packet: false, approved_for_service_report: false,
  label_verified_at: READ_AT, label_verified_by: READ_BY,
};

const audit = (knex, action, type, id, metadata) => require('../../services/audit-log').recordAuditEvent({
  actor_type: 'system', action: `${TAG}:${action}`, resource_type: type, resource_id: String(id), metadata, critical: true, trx: knex,
});

// The columns the Inventory price form writes. Only shipping a seller states as free is stored; where it is worked out at
// checkout it stays blank, and the price ranking adds its own estimate.
const priceColumns = (knex, { price, quantity, oz, url, sku, free, unmarked }) => {
  const perOz = Math.round((price / oz) * 10000) / 10000;
  return {
    price, price_amount: price, landed_cost: price, currency: 'USD', vendor_product_url: url, vendor_sku: sku || null, quantity,
    shipping_cost: free ? 0 : null, shipping_estimate: free ? 0 : null,
    unit_normalized: 'oz', price_per_oz: perOz, normalized_unit_price: perOz, landed_unit_price: perOz,
    price_type: 'manual', source_type: 'manual', source_confidence: 0.75, price_confidence: 0.8,
    // Keystone marks what is sold out and says nothing about the rest.
    availability: unmarked ? 'not marked sold out' : 'in_stock', availability_status: unmarked ? 'unknown' : 'in_stock',
    approval_status: 'approved', is_active: true, last_checked_at: knex.fn.now(),
  };
};

async function ensureVendor(knex, vendor) {
  const holder = await knex('vendors').where({ code: vendor.code }).first('id', 'name');
  if (holder && holder.name.toLowerCase() !== vendor.name.toLowerCase()) {
    throw new Error(`vendors row "${holder.name}" already holds code ${vendor.code}, which ${vendor.name} owns (.claude/vendor-codes.md)`);
  }
  if (holder) return;
  const named = await knex('vendors').whereRaw('LOWER(name) = LOWER(?)', [vendor.name]).first('id', 'code');
  if (named && named.code != null) throw new Error(`vendors row ${vendor.name} has code ${named.code}; expected ${vendor.code} (.claude/vendor-codes.md)`);
  const [row] = named
    ? await knex('vendors').where({ id: named.id }).update({ code: vendor.code }).returning('id')
    : await knex('vendors').insert(vendor).returning('id');
  await audit(knex, named ? 'vendor_coded' : 'vendor_added', 'vendor', row.id, { name: vendor.name, code: vendor.code });
}

// The new product, or null when the office already has one under this name or EPA number.
async function addProduct(knex, { row, cap }) {
  const taken = await knex('products_catalog').whereRaw('LOWER(name) = LOWER(?)', [row.name]).orWhere({ epa_reg_number: row.epa_reg_number }).first('id');
  if (taken) return null;
  const values = { ...INTERNAL, ...SPRAY_DEFAULTS, ...row, label_source_url: row.label_url, active_ingredient_cap_group: cap || null };
  for (const column of JSON_COLUMNS) if (values[column]) values[column] = JSON.stringify(values[column]);
  const [product] = await knex('products_catalog').insert(values).returning(['id', 'name']);
  await audit(knex, 'product_added', 'products_catalog', product.id, { product: product.name, epa: row.epa_reg_number, label: row.label_url });
  return product;
}

// The brand carries the same group. The shared yearly warnings read EPA numbers (services/yearly-chemical-sum-warnings.js), not
// this column. A group already set is left alone.
async function shareCapGroup(knex, { brand, cap }) {
  if (!cap) return;
  const rows = await knex('products_catalog').where({ name: brand.name, epa_reg_number: brand.epa }).whereNull('active_ingredient_cap_group')
    .update({ active_ingredient_cap_group: cap, updated_at: knex.fn.now() }).returning('id');
  for (const { id } of rows) await audit(knex, 'cap_group_set', 'products_catalog', id, { product: brand.name, before: null, after: cap });
}

// The generic's name was a second name on the brand: it now belongs to the generic's own row.
async function moveSecondName(knex, product, brand) {
  const rows = await knex('product_aliases as pa').join('products_catalog as pc', 'pc.id', 'pa.product_id')
    .where('pc.name', brand.name).whereRaw('LOWER(pa.alias_name) = LOWER(?)', [product.name]).select('pa.id', 'pa.product_id');
  for (const { id, product_id: before } of rows) {
    await knex('product_aliases').where({ id }).update({ product_id: product.id, updated_at: knex.fn.now() });
    await audit(knex, 'second_name_moved', 'product_aliases', id, { name: product.name, from: brand.name, before, after: product.id });
  }
}

async function addPrices(knex, product, prices) {
  // The price form takes this lock before it reads or writes a product's prices.
  await knex.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['inventory.best_price', String(product.id)]);
  for (const listing of prices) {
    const vendor = await knex('vendors').where({ code: listing.vendorCode, active: true }).first('id', 'name');
    if (!vendor) continue;
    const { price, quantity, url } = listing;
    const [row] = await knex('vendor_pricing').insert({ ...priceColumns(knex, listing), product_id: product.id, vendor_id: vendor.id }).returning('id');
    await knex('price_history').insert({ product_id: product.id, vendor_id: vendor.id, price, quantity, source: 'manual' });
    await audit(knex, 'price_added', 'vendor_pricing', row.id, { product: product.name, vendor: vendor.name, url, price, quantity });
  }
  await require('../../routes/admin-inventory').recalcBestPrice(product.id, knex);
}

exports.up = async function up(knex) {
  await ensureVendor(knex, PEST_WAREHOUSE);
  for (const entry of PRODUCTS) {
    const product = await addProduct(knex, entry);
    if (!product) continue;
    await shareCapGroup(knex, entry);
    await moveSecondName(knex, product, entry.brand);
    await addPrices(knex, product, entry.prices);
  }
};

exports.down = async function down() {};

exports.PRODUCTS = PRODUCTS;
