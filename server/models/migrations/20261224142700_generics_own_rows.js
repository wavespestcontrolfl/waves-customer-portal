/**
 * Nine generics that were only a second name on a brand's row get their own row (owner 2026-12-23: "fill in other missing
 * gaps, make srue to add pciture, data etc"). Each has its own EPA number, active in Florida, read on 2026-12-23 with its EPA
 * label, safety sheet and sellers' pages. Kept out: Savitri (no seller has stock) and Fungi-Phite (no Florida
 * registration). Vendra II is for landscape beds only (owner 2026-12-24): the St. Augustine bermuda mix is Syngenta's Florida paper for
 * Fusilade II alone, so Vendra comes off the list of products that can stand in for it.
 *
 * New rows stay internal: not public, not on the bid list, not approved for reports. A product the office already added is left
 * alone. Some brand rows carry the generic's price; they keep it here, because a brand's price can feed a customer's quote.
 * down() is a no-op: these rows are admin-editable, and audit_log holds what was written.
 */
const TAG = 'migration:20261224142700';
const READ_AT = '2026-12-23T12:00:00.000Z';
const READ_BY = 'label-check-2026-12-23';
const EPA = 'https://www3.epa.gov/pesticides/chem_search/ppls/';
const IMT = 'https://www.intermountainturf.com/products/';
const SITEONE = 'https://www.siteone.com/en/';
const CSI = 'Control Solutions, Inc.';
const SHIRT = 'Long-sleeved shirt, long pants, shoes plus socks';
const DRY = 'Keep people and pets off treated areas until sprays have dried.';
const OWNER_24H = 'Owner (2026-10-09): no rain or irrigation for 24 hours after every post-emergent herbicide.';
const HOLD_DRY = 'hold until the spray has dried.';
const watering = (rule) => ({ ...rule, verified_at: READ_AT, verified_by: READ_BY });
const site = (key, siteLabel, serviceLine, basis, [rateMin, rateMax, defaultRate = rateMin], note, more) => ({
  site: key, siteLabel, unit: 'fl oz', basis, rateMin, rateMax, defaultRate, serviceLines: [serviceLine], note, ...more,
});

const PRODUCTS = [
  {
    brand: { name: 'Acelepryn Insecticide', epa: '100-1489' }, cap: 'chlorantraniliprole',
    names: ['Asenra Systemic Liquid Insecticide .5 gal. Bottle', 'Atticus Asenra SC', 'Asenra SC'],
    row: {
      name: 'Asenra Insecticide', category: 'insecticide', active_ingredient: 'Chlorantraniliprole 18.4%', epa_reg_number: '91234-365', manufacturer: 'Atticus, LLC',
      signal_word: 'None', moa_group: 'Group 28', irac_group: '28', formulation: 'SC', mixing_order_category: 'liquid_flowable_sc',
      container_size: '64 fl oz', unit_size_oz: 64, inventory_unit: 'fl_oz', rate_unit: 'fl_oz', service_lines: ['lawn'], application_method: 'broadcast_spray',
      default_rate_per_1000: 0.05, min_label_rate_per_1000: 0.05, max_label_rate_per_1000: 0.459, max_annual_per_1000: 0.879,
      use_site_rates: [
        site('turf_caterpillars', 'Lawn caterpillars (1+ gal/1k)', 'lawn', 'per_1000', [0.05, 0.09], 'EPA 91234-365: 2-4 fl oz/ac. No watering or mowing for 24 h. 7+ d apart; max 38.3 fl oz/ac/yr (0.88/1k).', { carrierGalPer1000: 1 }),
        site('turf_grubs', 'Lawn white grubs (1+ gal/1k)', 'lawn', 'per_1000', [0.184, 0.367], 'EPA 91234-365: 8-16 fl oz/ac before egg hatch, watered in right away. Max 38.3 fl oz/ac/yr (0.88/1k).', { carrierGalPer1000: 1 }),
      ],
      // The form opens with the first three, which the opening rate controls.
      target_pests: ['Fall armyworms', 'Tropical sod webworms', 'Cutworms', 'White grubs', 'Billbugs', 'Chinch bugs (suppression)'],
      mixing_instructions: 'Lawn caterpillars: 0.05 to 0.09 fl oz per 1,000 sq ft. White grubs: 0.184 to 0.367 fl oz per 1,000 sq ft. Use at least 1 gallon of water per 1,000 sq ft.',
      ppe_text: `${SHIRT}.`, service_report_summary: 'A lawn insecticide that stops caterpillars and grubs from feeding.',
      post_application_watering: watering({ source: 'owner', label_note: 'Caterpillars first. Billbugs and chinch bugs: no watering line, so no watering until the spray has dried (as Acelepryn).', by_target: [
        { mode: 'hold', match: ['caterpillar', 'armyworm', 'webworm', 'cutworm', 'looper', 'grassworm'], hold_hours: 24, label_minimum: { hold_until: 'dry' }, label_best_results: true,
          label_note: 'Label: "To ensure best control, delay water (irrigation) or mowing for 24 hours after application." (turf caterpillars)' },
        { mode: 'water_in', match: ['grub'], water_in_inches: 0.25, water_in_by_hours: 24, label_window: 'directs',
          label_note: 'Label: "Irrigate turf immediately after application or allow rainfall to move the product into the soil." (white grubs; no amount: 0.25 inch within 24 hours)' },
        { mode: 'hold', match: ['billbug', 'chinch'], hold_until: 'dry', label_note: 'Label (EPA 91234-365): the billbug and chinch bug rows have no watering line. Owner (Acelepryn, 2026-10-28): no watering until the spray has dried.' },
      ] }),
      label_url: `${EPA}091234-00365-20260411.pdf`, sds_url: 'https://atticusllc.com/wp-content/uploads/2025/12/Asenra_HCS2024-SDS_rev-20260326.pdf',
      label_source_note: 'Same active and strength as Acelepryn (chlorantraniliprole 18.4%, 1.67 lb/gal). The EPA copy calls it A1110.04 and lists no signal word. Lawns: max 20 fl oz/ac in one spray; 0.5 lb ai/ac a year from every chlorantraniliprole product.',
    },
    prices: [{ vendorCode: 1, price: 612.79, quantity: '64 fl oz', oz: 64, url: `${SITEONE}530281-asenra-systemic-liquid-insecticide-5-gal-bottle/p/1076720`, sku: '530281', availability: 'available by request', checked: '2026-11-27' }],
  },
  {
    // The label's limit is two sprays in six months, which nothing here counts for Distance either.
    brand: { name: 'Distance IGR', epa: '59639-96' }, cap: 'pyriproxyfen',
    names: ['Atticus Defiance 0.86 EC', 'Defiance 0.86 EC', 'Atticus Defiance 0.86 EC Insecticide Growth Regulator 1 qt. Bottle'],
    row: {
      name: 'Defiance IGR', category: 'igr', active_ingredient: 'Pyriproxyfen 11.23% (0.86 lb/gal)', epa_reg_number: '91234-58', manufacturer: 'Atticus, LLC',
      signal_word: 'Caution', moa_group: 'Group 7C', irac_group: '7C', formulation: 'EC', mixing_order_category: 'ec_ew',
      container_size: '1 qt', unit_size_oz: 32, inventory_unit: 'fl_oz', default_rate: '0.06-0.08', default_unit: 'fl_oz/gal', service_lines: ['tree_shrub'], application_method: 'foliar_spray',
      use_site_rates: [site('ornamental_whitefly', 'Shrub & tree whiteflies (foliar)', 'tree_shrub', 'per_gallon', [0.06, 0.08], 'EPA 91234-58: 6-8 fl oz/100 gal, which covers 20,000 sq ft. Second spray 14-28 d later. Max 2 in 6 months.')],
      target_pests: ['Whiteflies'],
      mixing_instructions: 'Mix 6 to 8 fl oz per 100 gallons (0.06 to 0.08 fl oz per gallon); 100 gallons cover 20,000 sq ft. Cover both sides of the leaves. Spray again 14 to 28 days later if needed.',
      burn_or_site_warning: 'Not on poinsettia after the bracts form. Salvia, ghost plant, Boston fern, schefflera, gardenia and coral bells can be injured.',
      ppe_text: 'Coveralls or long sleeves/pants, chem-resistant gloves+footwear, socks. Overhead: headgear. Mix/load/clean: apron.',
      service_report_summary: 'An insect growth regulator that keeps young whiteflies from becoming adults.',
      label_url: `${EPA}091234-00058-20240809.pdf`, sds_url: 'https://atticusllc.com/wp-content/uploads/2023/04/Defiance-0.86-EC_HCS2024-SDS_rev-20260414.pdf',
      label_source_note: 'Same active and strength as Distance (pyriproxyfen, 0.86 lb/gal). The EPA copy calls it A118.01. It also lists scale at 8-12 fl oz/100 gal, which is on hold here for Distance and so for this one. No spraying above 15 mph.',
    },
    prices: [{ vendorCode: 8, price: 230.67, quantity: '1 qt', oz: 32, url: `${IMT}defiance-0-86-ec-quart-32-oz`, sku: 'defianceqt' }],
  },
  {
    brand: { name: 'Merit 2F', epa: '101563-60' }, cap: 'imidacloprid_2f',
    names: ['LESCO Bandit 2F', 'Bandit 2F', 'LESCO Bandit 2F Systemic Liquid Insecticide 1 gal. Jug'],
    row: {
      name: 'LESCO Bandit 2F', category: 'insecticide', active_ingredient: 'Imidacloprid 21.4%', epa_reg_number: '432-1312', manufacturer: 'Bayer Environmental Science, for LESCO',
      signal_word: 'Caution', moa_group: 'Group 4A', irac_group: '4A', formulation: 'flowable', mixing_order_category: 'liquid_flowable_sc',
      container_size: '1 gal', unit_size_oz: 128, inventory_unit: 'fl_oz', rate_unit: 'fl_oz', service_lines: ['lawn', 'tree_shrub'],
      default_rate_per_1000: 0.46, min_label_rate_per_1000: 0.46, max_label_rate_per_1000: 0.587, max_annual_per_1000: 0.587,
      use_site_rates: [
        site('turf_grubs', 'Lawn grubs & billbugs (2+ gal/1k)', 'lawn', 'per_1000', [0.46, 0.587], 'EPA 432-1312: water in within 24 h; no mowing first. Max 1.6 pt/ac (0.587 fl oz/1k) a year.', { carrierGalPer1000: 2 }),
        site('turf_mole_crickets', 'Lawn mole crickets, chinch bug suppression', 'lawn', 'per_1000', [0.587, 0.587], 'EPA 432-1312: 1.6 pt/ac, which is the whole year\'s limit. Water in within 24 h; no mowing first.', { carrierGalPer1000: 2 }),
        site('tree_drench', 'Tree soil drench (in DBH)', 'tree_shrub', 'per_dbh_in', [0.1, 0.2], 'EPA 432-1312: 0.1 to 0.2 fl oz per inch of trunk. Max 1.6 pt/ac a year, lawn and shrubs together.'),
        site('shrub_drench', 'Shrub soil drench (ft height)', 'tree_shrub', 'per_shrub_ft', [0.1, 0.2], 'EPA 432-1312: 0.1 to 0.2 fl oz per foot of height. Max 1.6 pt/ac a year, lawn and shrubs together.'),
      ],
      // Mole crickets and chinch bugs take the higher rate, so they are on their own line above and never open with the grub rate.
      target_pests: ['White grubs', 'Billbugs', 'Aphids', 'Whiteflies', 'Mealybugs', 'Soft scales'],
      mixing_instructions: 'Lawn grubs and billbugs: 0.46 to 0.58 fl oz in at least 2 gallons of water per 1,000 sq ft. Mole crickets: 0.587 fl oz. Tree or shrub drench: 0.1 to 0.2 fl oz per inch of trunk or foot of shrub height.',
      pollinator_precautions: 'Highly toxic to bees. Do not apply, or let it drift, onto blooming plants bees are visiting.',
      ppe_text: `${SHIRT}, chemical-resistant gloves.`, service_report_summary: 'A systemic insecticide watered into the soil, where roots take it up and protect the plant from feeding insects.',
      post_application_watering: watering({ mode: 'water_in', source: 'owner', rain_counts: true, label_window: 'best_results', water_in_inches: 0.25, water_in_by_hours: 24,
        label_note: 'Label: "For optimum control, if rainfall does not occur within 24 hours after application, irrigate to move the active ingredient through the thatch." No amount. Owner (Merit 2F, 2026-10-27): 0.25 inch within 24 hours.' }),
      label_url: `${EPA}000432-01312-20161024.pdf`, sds_url: 'https://labelsds.com/images/user_uploads/Lesco%20Bandit%202F%20SDS%203-7-14.pdf',
      label_source_note: 'LESCO Bandit 2F is a listed name on EPA 432-1312, the older Merit 2F registration: same active and strength (imidacloprid 21.4%, 2 lb/gal). The newest safety sheet found is from 2014.',
    },
    prices: [{ vendorCode: 1, price: 49.53, quantity: '1 gal', oz: 128, url: `${SITEONE}d00000906-lesco-bandit-2f-systemic-liquid-insecticide-1-gal-jug/p/979761`, sku: 'D00000906', checked: '2026-12-02' }],
  },
  {
    brand: { name: 'Dismiss 64 oz', epa: '101563-284' }, cap: 'sulfentrazone_4',
    names: ['Albaugh Sulfentrazone 4SC Select', 'Sulfentrazone 4SC Select', 'Albaugh Sulfentrazone 4SC Select Post Emergent Liquid Herbicide 64 fl oz. Bottle'],
    row: {
      name: 'Sulfentrazone 4SC Select', category: 'herbicide', active_ingredient: 'Sulfentrazone 39.6%', epa_reg_number: '89442-36', manufacturer: 'Prime Source, a division of Albaugh, LLC',
      signal_word: 'Caution', moa_group: 'Group 14', hrac_group: '14', formulation: 'SC', mixing_order_category: 'liquid_flowable_sc',
      container_size: '64 oz', unit_size_oz: 64, inventory_unit: 'fl_oz', rate_unit: 'fl_oz', service_lines: ['lawn'], application_method: 'spot_treatment',
      default_rate_per_1000: 0.184, min_label_rate_per_1000: 0.184, max_label_rate_per_1000: 0.275, max_annual_per_1000: 0.275,
      use_site_rates: [site('turf_sedge_spot', 'Lawn nutsedge / kyllinga', 'lawn', 'per_1000', [0.184, 0.275], 'EPA 89442-36: 8-12 fl oz/ac on warm-season grass, 35+ d apart. Max 12 fl oz/ac (0.275/1k) in 12 months.')],
      target_pests: ['Yellow nutsedge', 'Purple nutsedge', 'Kyllinga', 'Dollarweed', 'Spurge', 'Florida pusley'],
      mixing_instructions: '0.184 to 0.275 fl oz per 1,000 sq ft.',
      burn_or_site_warning: 'St. Augustine and some bahia or zoysia can discolor for a while, most of all when the grass is stressed.',
      ppe_text: `${SHIRT}, chemical-resistant gloves.`,
      service_report_summary: 'A selective herbicide absorbed by actively growing weeds and sedges; they yellow and decline while the surrounding grass is unaffected when applied per label.',
      post_application_watering: watering({ mode: 'hold', source: 'owner', hold_hours: 24, label_minimum: { hold_until: 'dry' }, label_note: `Label: post-emergent rainfast and irrigation not stated. ${OWNER_24H}` }),
      label_url: `${EPA}089442-00036-20200707.pdf`, sds_url: 'https://cdn.shopify.com/s/files/1/0289/6625/6728/files/Sulfentrazone_4SC_Select_SDS.pdf',
      label_source_note: 'Same active and strength as Dismiss (sulfentrazone 39.6%, 4 lb/gal), with the same 12 fl oz/ac limit in 12 months. No spraying above 10 mph.',
    },
    prices: [{ vendorCode: 8, price: 125.31, quantity: '64 oz', oz: 64, url: `${IMT}sulfentrazone-4sc-select-herbicide-64`, sku: 'sufentrazone4sc64' }],
  },
  {
    brand: { name: 'LESCO Stonewall 4FL Prodiamine 40.7% Pre-Emergent Liquid Herbicide', epa: '100-1139-10404' }, cap: 'prodiamine',
    names: ['Quali-Pro Prodiamine 4L', 'QP Prodiamine 4L', 'Prodiamine 4L', 'Quali-Pro Prodiamine 4L 2.5 gal'], alsoOn: ['Barricade 4FL'],
    // The yearly prodiamine cap is one cap over every prodiamine product, a row for each (services/application-limits.js).
    limit: { match_type: 'active_ingredient', match_value: 'prodiamine', limit_type: 'annual_max_rate', limit_value: 1.1, limit_unit: 'fl oz/1000sf/year', severity: 'hard_block',
      description: 'Prodiamine yearly cap, all products: 1.5 lb ai/acre/year (label), 48 fl oz an acre, written as the 1.1 fl oz the label gives for Quali-Pro Prodiamine 4L per 1,000 sq ft. Every prodiamine product shares this one cap.' },
    row: {
      name: 'Quali-Pro Prodiamine 4L', category: 'herbicide', active_ingredient: 'Prodiamine 40.8%', epa_reg_number: '53883-379', manufacturer: CSI,
      signal_word: 'Caution', moa_group: 'Group 3', hrac_group: '3', formulation: 'flowable liquid (4L)', mixing_order_category: 'liquid_flowable_sc',
      container_size: '2.5 gal', unit_size_oz: 320, inventory_unit: 'fl_oz', rate_unit: 'fl_oz', service_lines: ['lawn'], application_method: 'broadcast_spray',
      default_rate_per_1000: 0.5, min_label_rate_per_1000: 0.5, max_label_rate_per_1000: 1.1, max_annual_per_1000: 1.1,
      use_site_rates: [site('turf_pre_emergent', 'Lawn pre-emergent (0.5+ gal/1k)', 'lawn', 'per_1000', [0.5, 1.1], 'EPA 53883-379: 21-48 fl oz/ac on warm-season grass; first spray on St. Augustine 16-32 fl oz/ac. Max 48 fl oz/ac/yr.', { carrierGalPer1000: 0.5 })],
      target_pests: ['Crabgrass (pre-emergent)', 'Goosegrass (pre-emergent)', 'Annual bluegrass (pre-emergent)', 'Prostrate spurge (pre-emergent)', 'Chickweed (pre-emergent)', 'Henbit (pre-emergent)'],
      mixing_instructions: '0.5 to 1.1 fl oz in at least 0.5 gallon of water per 1,000 sq ft.',
      burn_or_site_warning: 'After seeding, wait 60 days or until after the second mowing, whichever is longer. St. Augustine: no more than 32 fl oz per acre (0.73 fl oz per 1,000 sq ft) the first time.',
      ppe_text: `${SHIRT}.`, service_report_summary: 'A pre-emergent herbicide that forms a barrier at the soil surface, stopping weed seeds as they germinate. It works on weeds that have not yet emerged.',
      post_application_watering: watering({ mode: 'water_in', source: 'label', water_in_inches: 0.5, water_in_by_hours: 336, label_note: 'Label: activated by at least 0.5 inches of rainfall or irrigation before weed seeds germinate and within 14 days following application.' }),
      label_url: `${EPA}053883-00379-20220531.pdf`, sds_url: 'https://cdn.shopify.com/s/files/1/0660/9331/8282/files/Prodiamine_4L1_MSDS.pdf',
      label_source_note: 'Same active and strength as Barricade 4FL and Stonewall 4FL (prodiamine 40.7-40.8%, 4 lb/gal), with the same 48 fl oz/ac yearly limit.',
    },
    prices: [
      { vendorCode: 3, price: 196, quantity: '2.5 gal', oz: 320, url: 'https://www.solutionsstores.com/prodiamine-4l-2-5gal', sku: 'QUAL33' },
      { vendorCode: 8, price: 199.69, quantity: '2.5 gal', oz: 320, url: `${IMT}prodiamine-4l-herbicide`, sku: 'prodiamine4l' },
      { vendorCode: 6, price: 215, quantity: '2.5 gal', oz: 320, url: 'https://www.chemicalwarehouse.com/products/prodiamine-4l-2-5gal', sku: 'ES10563' },
    ],
  },
  {
    // Neither product's yearly amount is counted here: both are mixed by the gallon, and the label cap is per acre.
    brand: { name: 'Avid Insecticide', epa: '100-896' }, cap: 'abamectin',
    names: ['Quali-Pro Abamectin 0.15 EC', 'Abamectin 0.15 EC', 'Quali-Pro Abamectin 0.15 EC Broad Spectrum Liquid Concentrate Miticide/Insecticide 1 qt. Bottle'],
    row: {
      name: 'Quali-Pro Abamectin 0.15 EC', category: 'insecticide', subcategory: 'Spider mite specialist', active_ingredient: 'Abamectin 2% (0.15 lb/gal)', epa_reg_number: '53883-371', manufacturer: CSI,
      signal_word: 'Warning', moa_group: 'Group 6', irac_group: '6', formulation: 'EC', mixing_order_category: 'ec_ew',
      container_size: '1 qt', unit_size_oz: 32, inventory_unit: 'fl_oz', service_lines: ['tree_shrub'], application_method: 'foliar_spray',
      // No automatic amount: the label's 8 to 16 fl oz per acre a spray changes the mix with the water used, which the calculator does not ask.
      target_pests: ['Twospotted spider mites', 'Leafminers', 'Thrips', 'Aphids', 'Whiteflies'],
      mixing_instructions: 'Spider mites: 4 fl oz per 100 gallons (0.04 per gallon). Leafminers, thrips, aphids and whiteflies: 8 fl oz per 100 gallons (0.08 per gallon). Always 8 to 16 fl oz per acre a spray, 7 or more days apart, 256 fl oz per acre a year. Cover both sides of the leaves.',
      burn_or_site_warning: 'Label: agricultural and commercial use only, on landscape plants (as Avid). Not on ferns or Shasta daisies.',
      pollinator_precautions: 'Highly toxic to bees. Do not apply, or let it drift, onto blooming plants bees are visiting.',
      ppe_text: 'Coveralls, laminate/butyl 14 mil gloves, chem-resist. footwear, socks, eyewear. Overhead: headgear. Mix/clean: apron.',
      service_report_summary: 'A miticide and insecticide sprayed on the leaves of shrubs and trees where mites and leafminers feed.',
      label_url: `${EPA}053883-00371-20251008.pdf`, sds_url: 'https://docs.diypestcontrol.com/SPEC/SDS-2/Abamectin_0.15_EC_SDS.pdf',
      label_source_note: 'Same active and strength as Avid (abamectin 0.15 lb/gal), with the same "agricultural/commercial use" line on both labels. Moved from EPA 66222-210, which sellers may still show. No spraying above 15 mph.',
    },
    prices: [
      { vendorCode: 8, price: 66.94, quantity: '1 qt', oz: 32, url: `${IMT}abamectin-0-15-ec-miticide-quart`, sku: 'abamectinqt' },
      { vendorCode: 13, price: 85.67, quantity: '1 qt', oz: 32, url: 'https://diypestcontrol.com/abamectin-0-15-ec', free: true },
    ],
  },
  {
    brand: { name: 'Gravex 20 EW', epa: '91234-283' }, cap: 'myclobutanil', alsoOn: ['Eagle 20EW Fungicide'],
    names: ['Quali-Pro Myclobutanil 20EW T&O', 'Myclobutanil 20EW T&O', 'Quali-Pro Myclobutanil 20EW'],
    row: {
      name: 'Quali-Pro Myclobutanil 20EW T&O', category: 'fungicide', active_ingredient: 'Myclobutanil 19.7%', epa_reg_number: '53883-431', manufacturer: CSI,
      signal_word: 'Caution', moa_group: 'Group 3', frac_group: '3', formulation: 'EW', mixing_order_category: 'ec_ew',
      container_size: '1 gal', unit_size_oz: 128, inventory_unit: 'fl_oz', rate_unit: 'fl_oz', service_lines: ['lawn'], application_method: 'broadcast_spray',
      default_rate_per_1000: 1.2, min_label_rate_per_1000: 1.0, max_label_rate_per_1000: 2.4, max_annual_per_1000: 13.8,
      use_site_rates: [
        site('turf_disease', 'Lawn brown patch, leaf spot, rust (1-3 gal/1k)', 'lawn', 'per_1000', [1.2, 1.2], 'EPA 53883-431: 1.2 fl oz/1k every 14 d (rust 14-28 d). Max 13.8 fl oz/1k a year.', { carrierGalPer1000: 1 }),
        site('turf_dollar_spot', 'Lawn dollar spot (1-3 gal/1k)', 'lawn', 'per_1000', [1.0, 2.4, 1.2], 'EPA 53883-431: 1.0-2.4 fl oz/1k every 14 d, no more than 3 in a row. Max 13.8 fl oz/1k a year.', { carrierGalPer1000: 1 }),
      ],
      target_pests: ['Brown patch', 'Leaf spot', 'Rust', 'Dollar spot', 'Anthracnose', 'Powdery mildew'],
      mixing_instructions: '1.2 fl oz per 1,000 sq ft, in 1 gallon of water for leaf diseases and 2 to 3 gallons for root and crown rots.',
      burn_or_site_warning: 'Flammable: keep it away from heat and flame.',
      ppe_text: `${SHIRT}, chemical-resistant gloves (barrier laminate).`, service_report_summary: 'A fungicide absorbed by the grass that stops leaf diseases from spreading.',
      post_application_watering: watering({ mode: 'hold', source: 'owner', hold_until: 'dry', label_note: `Label: no watering instruction for turf. Owner (Gravex, 2026-10-05): ${HOLD_DRY}` }),
      label_url: `${EPA}053883-00431-20190417.pdf`, sds_url: 'https://labelsds.com/images/user_uploads/Myclobutanil%2020EW%20SDS%205-31-18.pdf',
      label_source_note: 'Same active and strength as Gravex and Eagle 20EW (myclobutanil 19.7%), with the same 13.8 fl oz/1k yearly limit. Zoysia large patch at 2.4 fl oz/1k is for nonresidential turf only.',
    },
    prices: [
      { vendorCode: 3, price: 140.24, quantity: '1 gal', oz: 128, url: 'https://www.solutionsstores.com/myclobutnil-20ew', sku: 'QUAL3' },
      { vendorCode: 8, price: 147.46, quantity: '1 gal', oz: 128, url: `${IMT}myclobutanil-20ew-t-o-fungicide-gallon-128-oz`, sku: 'myclobutanil201' },
    ],
  },
  {
    brand: { name: 'Fusilade II Post Emergent Liquid Herbicide', epa: '100-1084' }, cap: 'fluazifop', standIn: false,
    names: ['Atticus Vendra II', 'Vendra II'],
    row: {
      name: 'Vendra II Herbicide', category: 'herbicide', active_ingredient: 'Fluazifop-P-butyl 24.5%', epa_reg_number: '91234-309', manufacturer: 'Atticus, LLC',
      signal_word: 'Caution', moa_group: 'Group 1', hrac_group: '1', formulation: 'EC', mixing_order_category: 'ec_ew',
      container_size: '1 qt', unit_size_oz: 32, inventory_unit: 'fl_oz', service_lines: ['tree_shrub'], application_method: 'spot_treatment', max_annual_per_1000: 1.65,
      use_site_rates: [site('ornamental_beds', 'Landscape beds, grassy weeds (2 gal/1k)', 'tree_shrub', 'per_1000', [0.4, 0.55, 0.45], 'EPA 91234-309: 16-24 fl oz/ac; torpedograss takes 24 (0.55/1k). 14+ d apart, max 3 a year. Beds only.', { carrierGalPer1000: 2 })],
      // Worded as bed work, so the form offers them on a tree and shrub visit and never as lawn weeds.
      target_pests: ['Bed & border grassy weeds', 'Bed & border bermudagrass', 'Bed & border torpedograss'],
      mixing_instructions: 'Landscape beds: 0.4 to 0.55 fl oz per 1,000 sq ft in 2 gallons of water, with 0.32 fl oz of nonionic surfactant per gallon (0.25%). Never use crop oil on ornamentals.',
      burn_or_site_warning: 'Landscape beds only, never a lawn: the label has no St. Augustine use. It can injure some ornamentals, so check the label\'s plant list first.',
      ppe_text: `${SHIRT}, laminate, nitrile or Viton 14 mil gloves. Mixing: apron.`, service_report_summary: 'A herbicide that controls grassy weeds in landscape beds.',
      post_application_watering: watering({ mode: 'hold', source: 'owner', hold_hours: 24, label_minimum: { hold_hours: 1 }, label_note: `Label: "rainfast in one hour." ${OWNER_24H}` }),
      label_url: `${EPA}091234-00309-20250324.pdf`, sds_url: 'https://atticusllc.com/wp-content/uploads/2023/04/Vendra-II-SDS_20251105.pdf',
      label_source_note: 'Same active and strength as Fusilade II (fluazifop-P-butyl, 2 lb/gal). The EPA copy calls it A382.02. Its only lawn uses are zoysia and fescue. All fluazifop together: 1.125 lb per acre a year.',
    },
    prices: [{ vendorCode: 4, price: 84.98, quantity: '1 qt', oz: 32, url: 'https://www.domyown.com/vendra-ii-herbicide-p-27212.html' }],
  },
  {
    brand: { name: 'Contrac Blox', epa: '12455-79' },
    names: ['JT Eaton Bait Block 2G', 'JT Eaton Bait Block 2G Second Generation Rodenticide (256 x 1 oz blocks)'],
    row: {
      name: 'JT Eaton Bait Block 2G', category: 'rodenticide', subcategory: 'Anticoagulant bait block', active_ingredient: 'Bromadiolone 0.005%', epa_reg_number: '82744-1-56', manufacturer: 'J.T. Eaton & Co., Inc.',
      signal_word: 'Caution', formulation: 'bait block', container_size: '16 lb', unit_size_oz: 256, unit_weight_oz: 1, inventory_unit: 'lb',
      // No opening amount: rats take 6 to 7 blocks and mice 1 to 2.
      default_unit: 'each/placement', service_lines: ['rodent'], application_method: 'bait_placement',
      target_pests: ['Roof rats', 'Norway rats', 'House mice'],
      mixing_instructions: 'Rats: 6 to 7 blocks per placement, 15 to 30 feet apart, for at least 10 days. Mice: 1 to 2 blocks per placement, 6 to 16 feet apart, for 15 days.',
      burn_or_site_warning: 'Commercial sites only, like Contrac (owner). Only within 100 feet of buildings, never in burrows. Outdoors: tamper-resistant stations only. Extremely toxic to birds and mammals.',
      ppe_text: 'Shoes, socks, waterproof gloves (including carcass/unused bait retrieval).',
      reentry_text: 'Always secured inside tamper-resistant stations wherever children, pets, or wildlife could reach it.',
      reentry_summary: 'No re-entry wait; leave stations undisturbed.',
      customer_precaution_summary: 'Rodenticide is placed ONLY inside locked, tamper-resistant stations. Never open or move a station, and contact us immediately if one is damaged or dislodged.',
      service_report_summary: 'A rodenticide bait used inside locked, tamper-resistant bait stations as part of the rodent control program.',
      label_url: `${EPA}082744-00001-20200401.pdf`, sds_url: 'https://docs.diypestcontrol.com/SPEC/MSDS/716B-716S.pdf',
      label_source_note: 'Same active and strength as Contrac Blox (bromadiolone 0.005%). J.T. Eaton\'s own number is 82744-1-56; the EPA copy is the maker\'s label (Ratimor Wax Block), 1 oz blocks. Fewer blocks for rats than Contrac: 6 to 7, not up to 16.',
    },
    prices: [
      { vendorCode: 1, price: 95.19, quantity: '16 lb', oz: 256, url: `${SITEONE}716-b-jt-eaton-bait-block-2g-second-generation-rodenticide-256-x-1-oz-blocks/p/996688`, sku: '716-B', checked: '2026-12-02' },
      { vendorCode: 13, price: 101.64, quantity: '16 lb', oz: 256, url: 'https://diypestcontrol.com/jt-eaton-bait-block-2g-second-generation-rodenticide', sku: '716-B', free: true },
    ],
  },
];
const JSON_COLUMNS = ['service_lines', 'use_site_rates', 'target_pests', 'post_application_watering'];
const DEFAULTS = {
  product_type: 'pesticide', active: true, tech_selectable: true, restricted_use: false, bid_list: false, needs_pricing: true, auto_reorder_enabled: false,
  customer_visibility: 'internal_only', content_status: 'draft', rate_public_visibility: 'hidden',
  approved_for_public_page: false, approved_for_estimate_packet: false, approved_for_service_report: false,
  label_verified_at: READ_AT, label_verified_by: READ_BY, reentry_text: DRY, reentry_summary: 'Stay off treated areas until the application has dried.',
  customer_precaution_summary: 'Per the product label: keep people and pets off treated areas until sprays have dried.',
};

const audit = (knex, action, type, id, metadata) => require('../../services/audit-log').recordAuditEvent({
  actor_type: 'system', action: `${TAG}:${action}`, resource_type: type, resource_id: String(id), metadata, critical: true, trx: knex,
});

// The new product, or null when the office already has one under this name or EPA number.
async function addProduct(knex, { row, cap }) {
  const taken = await knex('products_catalog').whereRaw('LOWER(name) = LOWER(?)', [row.name]).orWhere({ epa_reg_number: row.epa_reg_number }).first('id');
  if (taken) return null;
  const values = { ...DEFAULTS, ...row, label_source_url: row.label_url, label_version: `EPA PPLS ${row.label_url.slice(EPA.length)}`, active_ingredient_cap_group: cap || null };
  for (const column of JSON_COLUMNS) if (values[column]) values[column] = JSON.stringify(values[column]);
  const [product] = await knex('products_catalog').insert(values).returning(['id', 'name']);
  await audit(knex, 'product_added', 'products_catalog', product.id, { product: product.name, epa: row.epa_reg_number, label: row.label_url });
  return product;
}

// The brand carries the same group, unless it has one already.
async function shareLimits(knex, product, { brand, alsoOn = [], cap, limit }) {
  if (limit) await knex('product_limits').insert({ ...limit, product_id: product.id });
  if (!cap) return;
  const rows = await knex('products_catalog').whereIn('name', [brand.name, ...alsoOn]).whereNull('active_ingredient_cap_group')
    .update({ active_ingredient_cap_group: cap, updated_at: knex.fn.now() }).returning(['id', 'name']);
  for (const { id, name } of rows) await audit(knex, 'cap_group_set', 'products_catalog', id, { product: name, before: null, after: cap });
}

// These names were second names on the brand. An invoice line or a spoken name now lands on the generic.
async function moveSecondNames(knex, product, { brand, alsoOn = [], names }) {
  const rows = await knex('product_aliases as pa').join('products_catalog as pc', 'pc.id', 'pa.product_id')
    .whereIn('pc.name', [brand.name, ...alsoOn]).whereIn('pa.alias_name', names).select('pa.id', 'pa.alias_name', 'pa.product_id', 'pc.name as from');
  for (const { id, alias_name: name, product_id: before, from } of rows) {
    await knex('product_aliases').where({ id }).update({ product_id: product.id, updated_at: knex.fn.now() });
    await audit(knex, 'second_name_moved', 'product_aliases', id, { name, from, before, after: product.id });
  }
}

// The Price Match list knows these generics by their second names: point it at the new product. Whether to buy one (buy_ok) stays as it is.
async function linkApprovedPairs(knex, product, names) {
  await knex('approved_product_generics').whereIn('generic_name', names).whereNull('generic_product_id').update({ generic_product_id: product.id, updated_at: knex.fn.now() });
}

// One that cannot do the brand's own job here (standIn: false) stops being an approved swap for it, whoever added its product.
async function retireSwap(knex, { brand, names, standIn }) {
  if (standIn !== false) return;
  const rows = await knex('approved_product_generics').where({ product_name: brand.name, active: true }).whereIn('generic_name', names)
    .update({ active: false, updated_at: knex.fn.now() }).returning(['id', 'generic_name']);
  for (const { id, generic_name: name } of rows) await audit(knex, 'swap_retired', 'approved_product_generics', id, { brand: brand.name, generic: name });
}

// The columns the Inventory price form writes. Only shipping a seller states as free is stored. `checked` is the day an account
// price was read, when it was not READ_AT.
async function addPrices(knex, product, prices) {
  // The price form takes this lock before it reads or writes a product's prices.
  await knex.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['inventory.best_price', String(product.id)]);
  for (const { vendorCode, price, quantity, oz, url, sku, free, availability, checked } of prices) {
    const vendor = await knex('vendors').where({ code: vendorCode, active: true }).first('id', 'name');
    if (!vendor) continue;
    const perOz = Math.round((price / oz) * 10000) / 10000;
    const shipping = free ? 0 : null;
    const [row] = await knex('vendor_pricing').insert({
      product_id: product.id, vendor_id: vendor.id, price, price_amount: price, landed_cost: price, currency: 'USD', vendor_product_url: url, vendor_sku: sku || null, quantity,
      shipping_cost: shipping, shipping_estimate: shipping, unit_normalized: 'oz', price_per_oz: perOz, normalized_unit_price: perOz, landed_unit_price: perOz,
      price_type: 'manual', source_type: 'manual', source_confidence: 0.75, price_confidence: 0.8,
      availability: availability || 'in_stock', availability_status: availability ? 'unknown' : 'in_stock', approval_status: 'approved', is_active: true,
      last_checked_at: checked ? `${checked}T12:00:00.000Z` : READ_AT,
    }).returning('id');
    await knex('price_history').insert({ product_id: product.id, vendor_id: vendor.id, price, quantity, source: 'manual' });
    await audit(knex, 'price_added', 'vendor_pricing', row.id, { product: product.name, vendor: vendor.name, url, price, quantity });
  }
  await require('../../routes/admin-inventory').recalcBestPrice(product.id, knex);
}

exports.up = async function up(knex) {
  for (const entry of PRODUCTS) {
    await retireSwap(knex, entry);
    const product = await addProduct(knex, entry);
    if (!product) continue;
    await shareLimits(knex, product, entry);
    await moveSecondNames(knex, product, entry);
    await linkApprovedPairs(knex, product, entry.names);
    await addPrices(knex, product, entry.prices);
  }
  // Navigator got its own row in 20261224110000; its pair was never linked to it.
  const navigator = await knex('products_catalog').where({ name: 'Navigator SC', epa_reg_number: '93182-23' }).first('id');
  if (navigator) await linkApprovedPairs(knex, navigator, ['Navigator SC']);
};

exports.down = async function down() {};

exports.PRODUCTS = PRODUCTS;
