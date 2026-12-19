// Owner ruling 2026-12-19 ("ok dop your picks", Fable 5.2 + Astra 6.3 advised):
// 1) Add use_site_rates, net_bag_weight_lb, active_ingredient_cap_group, burn_or_site_warning to products_catalog.
// 2) Verify the 23 working-inventory gaps with atomic rate/unit pairs (never leaving placeholder default_unit) and
//    identity/rate verification guards before stamping label_verified_at.
// 3) Backfill per-use-site rates (aligned with 20261208120000 lawn protocol), mixing_order_category (non-tank stays NULL),
//    and verified net_bag_weight_lb (3-50 lb).
// 4) Hide non-residential Kontos & Talus 70 DF (tech_selectable=false); warn LESCO Manicure 6FL (shrubs/beds only).
// 5) Tag burn risk on the 14 zero-stock Dec herbicides (keep label_verified_at NULL) and seed NIS mix rules for Sertay & Surf-AC 910.
const crypto = require('crypto');

const MIGRATION = '20261219071000_cat_use_rates';
const ACTION_PREFIX = `migration:${MIGRATION}`;
const VERIFIED_AT = new Date('2026-12-19T00:00:00.000Z');
const VERIFIED_BY = 'inventory-mix-spreader-2026-12-19';
const VALID_MIX_ORDER = new Set(['water_conditioner', 'dry_wg_wdg_wp_df', 'liquid_flowable_sc', 'ec_ew', 'solution_sl', 'liquid_fertilizer', 'adjuvant_last']);
const BARE_UNIT_PLACEHOLDER = /^(fl[_\s]?oz|oz|lb|lbs|g|ml|each)$/i;

const s = (site, siteLabel, serviceLines, basis, rateMin, rateMax, defaultRate, unit, carrierGalPer1000 = null, note = null) => ({
  site, siteLabel, serviceLines, basis, rateMin, rateMax, defaultRate, unit,
  ...(carrierGalPer1000 != null ? { carrierGalPer1000 } : {}),
  ...(note ? { note } : {}),
});
const u = (name, fillNull, opts = {}) => ({ name, fillNull, ...opts });

const PRODUCT_UPDATES = [
  u('Atrazine 4L', {
    mixing_order_category: 'liquid_flowable_sc', application_method: 'foliar_spray',
    min_label_rate_per_1000: 0.75, max_label_rate_per_1000: 0.75, max_annual_per_1000: 1.5,
    burn_or_site_warning: 'RUP — St. Augustine, centipede, and dormant Bermuda only. Backpack restricted to spot treatments; max 2 apps/yr.',
    use_site_rates: [s('turf_st_aug_centipede', 'St. Augustine / Centipede lawn (RUP)', ['lawn'], 'per_1000', 0.75, 0.75, 0.75, 'fl oz', 2, 'EPA 19713-11: 2 pt/ac (0.75 fl oz/1k), max 2/yr, 30+ d apart; not after Apr 15 for spring sequential.')],
  }, { verify: true, expectEpa: '19713-11', expectPer1000Range: [0.75, 0.75] }),
  u('LESCO Nutra-TECH T&O Micronutrient Package', {
    mixing_order_category: 'liquid_fertilizer', application_method: 'foliar_spray',
    use_site_rates: [s('turf_lawn_hose', 'Lawn hose pass (base & summer blackout)', ['lawn'], 'per_1000', 6, 9, 6, 'fl oz', 2, 'SiteOne 511665 jug rate 6–9 fl oz/1,000 sq ft; Waves program 6 fl oz/1k (0 N / 0 P).')],
  }, { verify: true, expectPer1000Range: [6, 9] }),
  u('SUPERthrive Foliage-Pro 9-3-6', {
    mixing_order_category: 'liquid_fertilizer', application_method: 'foliar_spray',
    use_site_rates: [
      s('ornamental_foliar', 'Ornamental foliar spray', ['tree_shrub'], 'per_gallon', 0.042, 0.083, 0.042, 'fl oz', null, '1/4 to 1/2 tsp per gal of water (spray leaf tops and undersides).'),
      s('ornamental_root_feed', 'Ornamental weekly root feed', ['tree_shrub'], 'per_gallon', 0.042, 0.167, 0.167, 'fl oz', null, '1/4 tsp/gal maintenance up to 1 tsp/gal weekly production feeding.'),
    ],
  }, { verify: true, forceIf: { default_rate: '1.25-5', default_unit: 'ml/gal' }, forceSet: { default_rate: '0.042-0.167', default_unit: 'fl_oz/gal' }, expectNoMl: true }),
  u('Syngenta Archer Insect Growth Regulator', {
    mixing_order_category: 'ec_ew', application_method: 'spot_treatment',
    use_site_rates: [
      s('pest_fleas_ticks', 'Fleas, ticks & carpet beetles', ['pest'], 'per_gallon', 1, 1, 1, 'fl oz', null, 'EPA 100-1111: 1 fl oz/gal (0.01%) per 1,500 sq ft.'),
      s('pest_roaches_ants', 'Roaches, ants, crickets & flying insects', ['pest'], 'per_gallon', 2, 2, 2, 'fl oz', null, 'EPA 100-1111: 2 fl oz/gal (0.02%) per 1,000 sq ft.'),
    ],
  }, { verify: true, expectEpa: '100-1111', displayRate: { rate: '1-2', unit: 'fl_oz/gal' } }),
  u('General Hydroponics AzaMax (azadirachtin 1.2%)', {
    mixing_order_category: 'ec_ew', application_method: 'foliar_spray',
    ppe_text: 'Long-sleeved shirt, long pants, chemical-resistant gloves, shoes plus socks.',
    use_site_rates: [
      s('ornamental_foliar', 'Ornamental foliar spray', ['tree_shrub'], 'per_gallon', 0.32, 2, 1, 'fl oz', null, 'EPA 91865-4: 0.32–2 fl oz/gal every 7–10 days; not with Captan/copper/alkaline mixes.'),
      s('turf_foliar', 'Turf insect spray', ['lawn'], 'per_1000', 0.32, 1.3, 1.3, 'fl oz', 2, 'EPA 91865-4: up to 1.3 fl oz/1,000 sq ft in 1–2 gal water.'),
    ],
  }, { verify: true, expectEpa: '91865-4', displayRate: { rate: '0.32-2', unit: 'fl_oz/gal' } }),
  u('MGK Crossfire Bed Bug Concentrate', {
    mixing_order_category: 'liquid_flowable_sc', application_method: 'spot_treatment',
    burn_or_site_warning: 'Indoor bed bug treatment only — no food areas, not on plants; people and pets out until dry.',
    use_site_rates: [s('bed_bug_indoor', 'Indoor bed bug spray (1-gal B&G)', ['pest'], 'per_gallon', 13, 13, 13, 'fl oz', null, 'EPA 1021-2776: mix 13 fl oz + 115 fl oz water = 1 gal per 1,000 sq ft. Use within 24 h.')],
  }, { verify: true, expectEpa: '1021-2776', displayRate: { rate: '13', unit: 'fl_oz/gal' } }),
  u('Tomcat Bait Chunx with Bromethalin', {
    application_method: 'bait_placement',
    use_site_rates: [s('rodent_station', 'Tamper-resistant rodent bait station', ['pest'], 'direct', 1, 6, 2, 'blocks', null, 'EPA 12455-132: rats 1–6 blocks (15–30 ft apart); mice 1 block (8–12 ft apart). Inside or <=100 ft of building.')],
  }, { verify: true, expectEpa: '12455-132', displayRate: { rate: '1-6', unit: 'each/placement' } }),
  u('Harris 30% Vinegar Concentrate', {
    application_method: 'spot_treatment', burn_or_site_warning: 'Household cleaner only (not EPA-registered) — never apply as a pesticide or herbicide.',
    use_site_rates: [s('cleaner_non_pesticide', 'Household cleaner (non-pesticide)', ['pest'], 'direct', 0, 0, 0, 'fl oz', null, 'Not an EPA pesticide. Follow container cleaning directions only.')],
  }, { verify: true }),
  u('Sodium hypochlorite 12.5% (liquid chlorine)', {
    application_method: 'spot_treatment',
    burn_or_site_warning: 'Sanitation cleaner only (not a lawn/pest pesticide) — wear eyewear and gloves; never mix with acids or ammonia.',
    use_site_rates: [s('rodent_sanitation', 'Rodent sanitation soak (1:9 bleach:water)', ['pest'], 'per_gallon', 12.8, 12.8, 12.8, 'fl oz', null, '1 part bleach to 9 parts water (~12.8 fl oz per gal). Soak 5 min; never dry-sweep.')],
  }, { verify: true, displayRate: { rate: '12.8', unit: 'fl_oz/gal' } }),
  u('Biokleen Bac-Out Carpet Stain + Odor Remover', {
    application_method: 'spot_treatment', burn_or_site_warning: 'Enzyme odor cleaner (not an EPA-registered pesticide).',
    use_site_rates: [s('odor_cleaner', 'Odor & stain spot cleaner (RTU / light dilution)', ['pest'], 'direct', 0, 0, 0, 'fl oz', null, 'Apply direct to odor spots per bottle directions.')],
  }, { verify: true }),
  u('Provoke Pro Professional Rat Attractant', {
    application_method: 'bait_placement',
    use_site_rates: [s('rodent_trap_lure', 'Snap trap lure paste (non-pesticidal)', ['pest'], 'direct', 1, 2, 1, 'g', null, 'Small pea-sized dab on snap trap trigger pedal.')],
  }, { verify: true }),
  u('Peppermint Essential Oil (Mentha piperita)', {
    application_method: 'spot_treatment', burn_or_site_warning: 'Not an EPA-registered pesticide — never apply for pest control.',
    use_site_rates: [s('non_pesticide_oil', 'Non-pesticide essential oil', ['pest'], 'direct', 0, 0, 0, 'fl oz', null, 'No EPA pesticide label; never use for pest control.')],
  }, { verify: true }),
  u('Verdana Organic Cold-Pressed Neem Oil', {
    application_method: 'spot_treatment', burn_or_site_warning: 'Not an EPA-registered pesticide — never apply for pest control (use AzaMax for registered azadirachtin).',
    use_site_rates: [s('non_pesticide_oil', 'Non-pesticide carrier oil', ['tree_shrub'], 'direct', 0, 0, 0, 'fl oz', null, 'No EPA pesticide label; never apply for pest control.')],
  }, { verify: true }),
  u('Espoma Organic Alfalfa Meal 2-0-2', {
    application_method: 'granular_broadcast', net_bag_weight_lb: 3,
    use_site_rates: [s('ornamental_bed_hand', 'Ornamental beds & shrubs (by hand)', ['tree_shrub'], 'per_100_bed', 5, 5, 5, 'lb', null, 'New beds: 5 lb/100 sq ft worked into soil; shrubs 1 cup/ft spread. Not for lawns.')],
  }, { verify: true }),
  u('Quali-Pro Strobe Pro SC', {
    ppe_text: 'Long-sleeved shirt, long pants, protective eyewear, waterproof gloves, shoes plus socks.', mixing_order_category: 'liquid_flowable_sc', application_method: 'foliar_spray', active_ingredient_cap_group: 'azoxystrobin_propiconazole',
    use_site_rates: [
      s('turf_broadcast', 'Lawn fungicide broadcast / hose', ['lawn'], 'per_1000', 0.75, 3, 3, 'fl oz', 2, 'EPA 53883-418: Take-all/Large Patch 1.5–3.0 fl oz/1k; max 23.75 fl oz/1k/yr.'),
      s('turf_handheld_spot', 'Lawn handheld / backpack spot (5 gal/1k)', ['lawn'], 'per_1000', 0.75, 3, 3, 'fl oz', 5, 'EPA 53883-418 p.10: handheld landscape cap 0.62 fl oz/gal (3.0 fl oz requires 5 gal/1k).'),
    ],
  }, { verify: true, expectEpa: '53883-418', expectPer1000Range: [0.75, 3] }),
  u('Suprado Insecticide', {
    ppe_text: 'Long-sleeved shirt, long pants, shoes plus socks.', mixing_order_category: 'liquid_flowable_sc', application_method: 'foliar_spray',
    use_site_rates: [s('turf_chinch', 'Lawn chinch bugs & grubs (4 gal/1k)', ['lawn'], 'per_1000', 2.2, 3, 2.2, 'fl oz', 4, 'EPA 53883-480: 2.2–3.0 fl oz/1k in 4 gal/1k into thatch (2 gal/1k needs immediate 0.25–0.5 in water). Max 6.76/1k/yr.')],
  }, { verify: true, expectEpa: '53883-480', expectPer1000Range: [2.2, 3] }),
  u('Atticus Sertay', {
    ppe_text: 'Long-sleeved shirt, long pants, shoes plus socks, protective eyewear.', mixing_order_category: 'dry_wg_wdg_wp_df', application_method: 'spot_treatment', requires_surfactant: true, active_ingredient_cap_group: 'sulfosulfuron',
    use_site_rates: [s('turf_sedge_spot', 'Lawn sedges / kyllinga (2 gal/1k + NIS)', ['lawn'], 'per_1000', 0.0287, 0.0287, 0.0287, 'oz', 2, 'EPA 91234-120: 1.25 oz/ac (0.0287 oz/1k) in 2 gal/1k + 0.25% NIS. Max 2 apps/yr (2.5 oz/ac/yr), 28+ d apart.')],
  }, { verify: true, expectEpa: '91234-120', per1000Rate: { defaultRate: 0.0287, minRate: 0.0287, maxRate: 0.0287, maxAnnual: 0.0574, unit: 'oz' } }),
  u('Surf-AC 910 Nonionic Surfactant', {
    mixing_order_category: 'adjuvant_last', application_method: 'foliar_spray',
    use_site_rates: [
      s('herbicide_nis_pct', 'Herbicide / weed tank mix (0.25% v/v)', ['lawn'], 'pct_tank_volume', 0.25, 0.5, 0.25, '% v/v', null, 'Drexel Surf-Ac 910: 0.25% v/v = 0.32 fl oz/gal (1–2 pt/100 gal). Leave out of Celsius/Certainty at >=90F and Feb/Jun-Sep.'),
      s('insecticide_fungicide_nis', 'Insecticide / fungicide spray', ['lawn', 'pest'], 'per_gallon', 0.03, 0.08, 0.06, 'fl oz', null, 'Drexel label: 3–8 fl oz per 100 gal (follow companion pesticide label first).'),
    ],
  }, { verify: true, displayRate: { rate: '0.32', unit: 'fl_oz/gal' } }),
  u('Quali-Pro Dithiopyr 2EW', {
    ppe_text: 'Non-WPS: long-sleeved shirt, long pants, shoes plus socks, chemical-resistant gloves (>=14 mil).', mixing_order_category: 'ec_ew', application_method: 'foliar_spray', active_ingredient_cap_group: 'dithiopyr',
    use_site_rates: [s('turf_preemergent', 'Lawn pre-emergent (established turf)', ['lawn'], 'per_1000', 0.37, 0.73, 0.5, 'fl oz', 2, 'EPA 53883-500: 1–2 pt/ac (0.37–0.73 fl oz/1k); Waves program 0.5 fl oz/1k. Max 2.2 fl oz/1k/yr.')],
  }, { verify: true, expectEpa: '53883-500', per1000Rate: { defaultRate: 0.5, minRate: 0.37, maxRate: 0.73, maxAnnual: 2.2, unit: 'fl_oz' } }),
  u('LESCO 44-0-0 100% PolyPlus OPTI120 Turfgrass Granular Fertilizer', {
    application_method: 'granular_broadcast', net_bag_weight_lb: 50,
    use_site_rates: [s('turf_granular_may', 'May pre-blackout slow-release nitrogen (1.0 lb N/1k)', ['lawn'], 'per_1000', 2.27, 2.27, 2.27, 'lb', null, 'May program rate 2.27 lb/1k = 1.0 lb N (bag prints 2.84 lb). Calibrated math est. #7½.')],
  }, { verify: true, expectPer1000Range: [2.27, 2.84] }),
  u('LESCO Nutra-TECH 0-0-20 K-Acetate Turfgrass Liquid Fertilizer', {
    mixing_order_category: 'liquid_fertilizer', application_method: 'foliar_spray',
    use_site_rates: [s('turf_potash_liquid', 'Liquid potassium supplement (0 N / 0 P)', ['lawn'], 'per_1000', 3, 9, 5, 'fl oz', 2, 'Label 3–9 fl oz/1k in 1–3 gal water (supplemental liquid potash; not in default Aug/Sep blackout plan).')],
  }, { verify: true, expectPer1000Range: [3, 9] }),
  // Keep Fusilade II bare default_rate_per_1000 NULL so lawn closeouts never prefill bed rates onto turf.
  u('Fusilade II Post Emergent Liquid Herbicide', {
    mixing_order_category: 'ec_ew', application_method: 'spot_treatment',
    burn_or_site_warning: 'Never apply alone over St. Augustinegrass. Over-the-top Bermuda removal in St. Augustine/Zoysia requires Recognition tank-mix per FL 2(ee).',
    use_site_rates: [
      s('bermuda_removal_tank_mix', 'Bermuda removal (ONLY with Recognition)', ['lawn'], 'per_1000', 0.55, 0.55, 0.55, 'fl oz', 1, 'Syngenta FL 2(ee): 0.55 fl oz/1k ONLY tank-mixed with Recognition (max 2/yr, 42+ d apart).'),
      s('ornamental_beds', 'Landscape & ornamental beds', ['tree_shrub'], 'per_1000', 0.4, 0.6, 0.5, 'fl oz', 1, 'EPA 100-1084: 16–24 fl oz/ac (0.4–0.6 fl oz/1k) directed in ornamental beds.'),
      s('zoysia_alone', 'Zoysia / fescue grass-weed suppression alone', ['lawn'], 'per_1000', 0.07, 0.14, 0.1, 'fl oz', 1, 'EPA 100-1084: 3–6 fl oz/ac (0.07–0.14 fl oz/1k) — Zoysia/fescue ONLY, never St. Augustine.'),
    ],
  }, { verify: true, expectEpa: '100-1084' }),
  u('Termidor Foam', { application_method: 'spot_treatment', use_site_rates: [s('termite_void_foam', 'Drywood/subterranean gallery & void foam (RTU)', ['termite'], 'direct', 1, 1, 1, 'oz', null, 'EPA 499-563: ready-to-use 30:1 dry foam dispensed directly into galleries/voids; plug drill holes.')] }, { verify: true, expectEpa: '499-563' }),
  u('ALOFT LC G INSECTICIDE', {
    ppe_text: 'Long-sleeved shirt, long pants, shoes plus socks, chemical-resistant gloves, protective eyewear.', application_method: 'granular_broadcast', net_bag_weight_lb: 30, active_ingredient_cap_group: 'clothianidin',
    use_site_rates: [s('turf_insect_granular', 'Lawn grubs, chinch, mole crickets & fire ants', ['lawn'], 'per_1000', 1.8, 3.6, 2.0, 'lb', null, 'EPA 59639-215: 80–160 lb/ac/yr (1.8–3.6 lb/1k); max 3.6 lb/1k/yr across all applications.')],
  }, { verify: true, expectEpa: '59639-215', forceIf: { formulation: 'unspecified' }, forceSet: { formulation: 'granular' }, expectFormulation: 'granular', per1000Rate: { defaultRate: 2.0, minRate: 1.8, maxRate: 3.6, maxAnnual: 3.6, unit: 'lb' } }),
  u('Sequestar 6% Fe EDDHA Soluble Micronutrient', {
    mixing_order_category: 'dry_wg_wdg_wp_df', application_method: 'soil_drench',
    use_site_rates: [s('shrub_tree_drench', 'Ornamental iron soil drench (bucket only)', ['tree_shrub'], 'per_100_bed', 2, 2, 2, 'oz', null, 'Up to 2 oz/100 sq ft beds, 2 oz/shrub, or 2 oz/in DBH. Stains masonry red — bucket only, water in same day.')],
  }, { verify: true }),
  u('LESCO Crosscheck Plus', {
    mixing_order_category: 'liquid_flowable_sc', application_method: 'foliar_spray', active_ingredient_cap_group: 'bifenthrin_7_9',
    use_site_rates: [
      s('exterior_perimeter', 'Exterior pest perimeter (FlowZone)', ['pest'], 'per_gallon', 0.33, 1.0, 0.625, 'fl oz', null, 'EPA 10404-120: house mix 0.625 fl oz/gal (2.5 fl oz per 4-gal FlowZone); 25 ft from water.'),
      s('turf_broadcast', 'Lawn turf insect (chinch/caterpillars)', ['lawn'], 'per_1000', 0.5, 1.0, 0.5, 'fl oz', 4, 'EPA 10404-120: 0.5–1.0 fl oz/1k; max 1.0 fl oz/1k/yr across all 7.9% turf bifenthrin.'),
      s('mosquito_backup', 'Mosquito resting foliage (backup)', ['mosquito'], 'per_gallon', 0.33, 1.0, 0.5, 'fl oz', null, 'Backup when Suspend PolyZone is out; 25 ft from water, 7+ d interval.'),
    ],
  }),
  u('Merit 2F', {
    mixing_order_category: 'liquid_flowable_sc', application_method: 'soil_drench', active_ingredient_cap_group: 'imidacloprid_2f',
    use_site_rates: [
      s('turf_insect', 'Lawn grubs & billbugs', ['lawn'], 'per_1000', 0.46, 0.6, 0.46, 'fl oz', 2, 'Water in within 24 h; max 0.59 fl oz/1k/yr (1.6 pt/ac); off blooming plants.'),
      s('tree_shrub_drench', 'Tree & shrub soil drench (DBH / height)', ['tree_shrub'], 'per_dbh_in', 0.1, 0.2, 0.1, 'fl oz', null, '0.1–0.2 fl oz per in DBH (trees) or ft height (shrubs). Trees >=15 in DBH: check borer table.'),
    ],
  }),
  u('Bifen XTS', {
    mixing_order_category: 'ec_ew', application_method: 'foliar_spray',
    use_site_rates: [
      s('exterior_perimeter', 'Exterior perimeter (ants/spiders/roaches)', ['pest'], 'per_gallon', 0.167, 0.333, 0.25, 'fl oz', null, 'Foundation up to 3 ft; hard surfaces spot/crack only.'),
      s('turf_broadcast', 'Lawn turf insect', ['lawn'], 'per_1000', 0.07, 0.15, 0.07, 'fl oz', 2, 'Lawn under 2 gal/1k needs 0.25% NIS and 0.25 in water-in.'),
    ],
  }),
  u('Talstar XTRA Granular Insecticide (Verge)', { application_method: 'granular_broadcast', net_bag_weight_lb: 25, use_site_rates: [s('turf_perimeter_granular', 'Residential lawn & perimeter insects', ['lawn', 'pest'], 'per_1000', 2.3, 2.3, 2.3, 'lb', null, 'EPA 101563-388: homes max 2.3 lb/1k per app (100 lb/ac), max 4.6 lb/1k/yr. Weigh test only.')] }),
  u('Headway G', {
    application_method: 'granular_broadcast', net_bag_weight_lb: 30,
    use_site_rates: [
      s('turf_fungicide_14d', 'Lawn fungicide (14-day schedule)', ['lawn'], 'per_1000', 2, 2.5, 2.5, 'lb', null, 'EPA 100-1378: 2–2.5 lb/1k every 14 d; weigh test only.'),
      s('turf_fungicide_28d', 'Lawn fungicide / Take-all (28-day schedule)', ['lawn'], 'per_1000', 3.5, 4, 4, 'lb', null, '3.5–4 lb/1k every 28 d (Bermuda max 3 lb/30 d). Max 19.2 lb/1k/yr.'),
    ],
  }),
  u('Taurus SC', {
    mixing_order_category: 'liquid_flowable_sc', application_method: 'spot_treatment', active_ingredient_cap_group: 'fipronil_9_1',
    use_site_rates: [
      s('pest_perimeter_003', 'Exterior foundation band (0.03% house rate)', ['pest'], 'per_gallon', 0.4, 0.4, 0.4, 'fl oz', null, '1.6 fl oz per 4-gal FlowZone; 1 ft up x 1 ft out; max 4 apps/yr.'),
      s('pest_perimeter_006', 'Exterior foundation band (0.06% high rate)', ['pest'], 'per_gallon', 0.8, 0.8, 0.8, 'fl oz', null, '3.2 fl oz per 4-gal FlowZone; max 2 apps/yr.'),
      s('termite_trench_006', 'Termite trench / rod / pre-slab (0.06%)', ['termite'], 'per_gallon', 0.8, 0.8, 0.8, 'fl oz', null, 'Never below 0.06% (78 fl oz/100 gal; 88 fl oz/110 gal); 4 gal/10 linear ft per ft depth.'),
    ],
  }),
  u('Termidor SC', { mixing_order_category: 'liquid_flowable_sc', active_ingredient_cap_group: 'fipronil_9_1' }),
  u('Atticus Talak 7.9 F', { mixing_order_category: 'liquid_flowable_sc', active_ingredient_cap_group: 'bifenthrin_7_9' }),
  u('Headway Fungicide', { mixing_order_category: 'liquid_flowable_sc', active_ingredient_cap_group: 'azoxystrobin_propiconazole', use_site_rates: [s('turf_takeall_handheld', 'Lawn Take-all / Large Patch (handheld 5 gal/1k)', ['lawn'], 'per_1000', 1.5, 3, 3, 'fl oz', 5, 'Handheld landscape max 0.615 fl oz/gal (3.0 fl oz requires 5 gal/1k).')] }),
  u('Certainty Turf Herbicide', { mixing_order_category: 'dry_wg_wdg_wp_df', requires_surfactant: true, active_ingredient_cap_group: 'sulfosulfuron', use_site_rates: [s('turf_sedge_spot', 'Lawn sedges / kyllinga (2 gal/1k + NIS)', ['lawn'], 'per_1000', 0.028, 0.028, 0.028, 'oz', 2, 'Program 0.028 oz/1k in 2 gal/1k + 0.25% NIS. Max 2/yr, 28+ d apart; skip Feb & Jun-Sep.')] }),
  u('Dimension 2EW Dithiopyr 24% Pre-Emergent Liquid Herbicide', { mixing_order_category: 'ec_ew', active_ingredient_cap_group: 'dithiopyr' }),
  u('LESCO Stonewall 4FL Prodiamine 40.7% Pre-Emergent Liquid Herbicide', { mixing_order_category: 'liquid_flowable_sc', active_ingredient_cap_group: 'prodiamine' }),
  u('LESCO 90/10 Nonionic Surfactant', { mixing_order_category: 'adjuvant_last', use_site_rates: [s('herbicide_nis_pct', 'Lawn weed mix surfactant (0.25% v/v)', ['lawn'], 'pct_tank_volume', 0.25, 0.25, 0.25, '% v/v', null, '0.25% of spray volume = 0.32 fl oz/gal (1.28 fl oz/4 gal). Leave out at >=90F and Feb/Jun-Sep.')] }),
  u('Arena 50 WDG', {
    mixing_order_category: 'dry_wg_wdg_wp_df', active_ingredient_cap_group: 'clothianidin',
    use_site_rates: [
      s('turf_chinch_2ee', 'Lawn chinch bugs (FL 2(ee), 4 gal/1k)', ['lawn'], 'per_1000', 0.147, 0.147, 0.147, 'oz', 4, 'Program FL 2(ee): 0.147 oz/1k in 4 gal/1k into thatch. Max 2/yr, 8 wks apart; off blooming plants.'),
      s('turf_grubs', 'Lawn white grubs / full label rate', ['lawn'], 'per_1000', 0.29, 0.29, 0.29, 'oz', 4, 'Full turf label rate 0.29 oz/1k; water in after application.'),
    ],
  }),
  u('Atticus Antapex WSG', {
    mixing_order_category: 'dry_wg_wdg_wp_df',
    use_site_rates: [
      s('pest_interior_10g', 'Interior crack & crevice / fleas (0.1%)', ['pest'], 'per_gallon', 10, 10, 10, 'g', null, '10 g (1 Tbsp) per 1-gal B&G; dissolve fully first.'),
      s('pest_heavy_20_30g', 'Bed bugs (20 g) / severe roaches or yellowjacket voids (30 g)', ['pest'], 'per_gallon', 20, 30, 20, 'g', null, '20 g/gal bed bug baseboards; 30 g/gal heavy roaches or overhead voids.'),
    ],
  }),
  u('Tekko Pro IGR', {
    mixing_order_category: 'ec_ew',
    use_site_rates: [
      s('pest_roaches', 'Cockroaches (initial visit, B&G)', ['pest'], 'per_gallon', 2, 2, 2, 'fl oz', null, 'EPA 53883-335: 2 fl oz/gal at 1 gal/1,000 sq ft.'),
      s('pest_fleas', 'Fleas (with Antapex WSG)', ['pest'], 'per_gallon', 0.66, 0.66, 0.66, 'fl oz', null, '0.66 fl oz/gal at 1 gal/1,000 sq ft.'),
      s('mosquito_barrier', 'Mosquito barrier (with Suspend PolyZone)', ['mosquito'], 'per_gallon', 1, 1, 1, 'fl oz', null, '1 fl oz/gal in mist blower barrier tank; no outdoor repeat within 14 d.'),
    ],
  }),
  u('Suspend Polyzone', {
    mixing_order_category: 'liquid_flowable_sc',
    use_site_rates: [
      s('mosquito_barrier', 'Mosquito shaded foliage barrier (mist blower)', ['mosquito'], 'per_gallon', 1.1, 1.1, 1.1, 'fl oz', null, '1.1 fl oz/gal (3.3 fl oz per 3-gal working batch); wind <=15 mph; 21+ d interval.'),
      s('pest_perimeter', 'General pest perimeter & interior', ['pest'], 'per_gallon', 0.25, 1.5, 0.75, 'fl oz', null, '0.25–1.5 fl oz/gal; 21+ d interval.'),
    ],
  }),
  u('LESCO 0-0-62 AM MOP Turfgrass Soluble Fertilize', { application_method: 'granular_broadcast', net_bag_weight_lb: 50, burn_or_site_warning: 'High salt index (muriate of potash) — over-application burns turf. Dust irritates eyes and lungs.', use_site_rates: [s('turf_potash_granular', 'Lawn potash broadcast (1.0 lb K/1k)', ['lawn'], 'per_1000', 1.6, 1.6, 1.6, 'lb', null, '1.6 lb/1k = 1 lb K2O. Weigh test at lean #6 math est. before turf use.')] }),
  u('Zylam Insecticide', {
    mixing_order_category: 'solution_sl', application_method: 'soil_drench',
    use_site_rates: [
      s('shrub_sago_drench', 'Single shrubs & sagos soil drench (height only)', ['tree_shrub'], 'per_shrub_ft', 0.18, 0.4, 0.25, 'fl oz', null, 'Single shrubs/sagos ONLY (never hedges, never by DBH — 3–5x overdose). Mix >=1 qt water/ft.'),
      s('ornamental_foliar', 'Ornamental foliar spray', ['tree_shrub'], 'per_gallon', 0.0725, 0.16, 0.12, 'fl oz', null, '7.25–16 fl oz/100 gal; max 3/season combined with drenches.'),
    ],
  }),
];

const NON_RESIDENTIAL_RULES = [
  { name: 'Kontos Insecticide/Miticide', hideFromTech: true, warning: 'Office only — EPA 101563-130 covers greenhouses, nurseries, and interior plantscapes only (not residential yards).' },
  { name: 'Talus 70 DF IGR', hideFromTech: true, warning: 'Office only — EPA 71711-21-67690 prohibits use in residential areas.' },
  { name: 'LESCO Manicure 6FL Contact Fungicide', hideFromTech: false, warning: 'Ornamental shrubs and beds only — EPA 60063-7-10404 prohibits use on home lawns.' },
];

const DEFERRED_DEC_HERBICIDE_WARNINGS = [
  ['Roundup ProMax', 'NON-SELECTIVE (glyphosate 48.7%, EPA 524-579) — kills all lawn grass. Hard surfaces / bare ground only; verify label when stocked.'],
  ['Roundup QuikPRO Dry', 'NON-SELECTIVE (glyphosate + diquat, EPA 524-535) — kills all lawn grass. Hard surfaces / bare ground only; verify label when stocked.'],
  ['Roundup QuikPRO Dry Dose Pak (15 x 1.5 oz)', 'NON-SELECTIVE (glyphosate + diquat packets, EPA 524-535) — kills all lawn grass. Hard surfaces / bare ground only; verify label when stocked.'],
  ['LESCO Prosecutor Pro', 'NON-SELECTIVE (glyphosate 41%, EPA 524-536-10404) — kills all lawn grass. Hard surfaces / bare ground only; verify label when stocked.'],
  ['LESCO Prosecutor ProLong Total', 'NON-SELECTIVE + 6-mo indaziflam residual (EPA 432-1528-10404) — kills all lawn grass. Never on lawns, beds, or root zones; verify label when stocked.'],
  ['Ranger Pro Herbicide', 'NON-SELECTIVE (glyphosate 41%, EPA 524-517) — kills all lawn grass. Hard surfaces / bare ground only; verify label when stocked.'],
  ['Alligare Diquat Herbicide', 'NON-SELECTIVE CONTACT (diquat 37.3%, EPA 81927-35) — kills green plant tissue on contact. Never on desirable turf; verify label when stocked.'],
  ['Corteva Turflon Ester Ultra', 'TRICLOPYR ESTER (EPA 62719-566) — severe St. Augustinegrass injury risk. Not in lawn program; verify label before first stock/use.'],
  ['Alligare Triclopyr 4 Ester', 'TRICLOPYR ESTER (EPA 81927-11) — severe St. Augustinegrass injury risk. Not in lawn program; verify label before first stock/use.'],
  ['LESCO Triclopyr 4 Ester', 'TRICLOPYR ESTER (EPA 10404-119) — severe St. Augustinegrass injury risk. Not in lawn program; verify label before first stock/use.'],
  ['Prograss EC 180', 'Ethofumesate 19% (EPA 432-941) — not in lawn program. Verify St. Augustine tolerance and seasonal timing on label before first stock/use.'],
  ['Quali-Pro 2-D', 'Triclopyr + clopyralid (EPA 53883-377) — severe St. Augustinegrass injury risk. Not in lawn program; verify label before first stock/use.'],
  ['Quali-Pro 2DQ', '2,4-D + dicamba + quinclorac (EPA 53883-334) — severe St. Augustinegrass injury risk. Not in lawn program; verify label before first stock/use.'],
  ['Octane 2% SC', 'Pyraflufen-ethyl 2% (EPA 71711-25-67690) — not in lawn program. Verify turf tolerance and rates on label before first stock/use.'],
];

const MIX_ORDER_GROUPS = {
  water_conditioner: ['BRANDT Indicate 5'],
  dry_wg_wdg_wp_df: ['Blindside Herbicide', 'Heritage WDG', 'Recognition Post Emergent Herbicide', 'Roundup QuikPro SC', 'Safari 20 SG', 'Sedgehammer Halosulfuron-methyl 75% Post Emergent Soluble Herbicide', 'Sedgehammer Plus Halosulfuron-Methyl 5% Post Emergent Soluble Herbicide', 'Tim-bor Professional Insecticide and Fungicide'],
  liquid_flowable_sc: ['Acelepryn Insecticide', 'Adjourn SC', 'Artavia 2 SC (Azoxy)', 'Conserve SC', 'Demand CS', 'Dismiss 64 oz', 'LESCO T-Storm Flowable Thiophanate-Methyl 46.2 Systemic Liquid Fungicide', 'Onslaught Fastcap', 'Quali-Pro Imidacloprid 2F T&O', 'Scion Insecticide', 'Tetrino Insecticide', 'Thuricide BT Caterpillar Control'],
  ec_ew: ['Atticus Gunner', 'Cyper TC', 'Gentrol Complete EC3', 'Gravex 20 EW', 'Primo Maxx Plant Growth Regulator for Turf', 'Quali-Pro T-Nex Plant Growth Regulator'],
  solution_sl: ['Bora-Care', 'Dylox 420 SL T&O Insecticide'],
  liquid_fertilizer: ['Bloom City Clean Kelp', 'Blue Planet Nutrients Liquid Seaweed .3-.2-1', 'LESCO 20-0-0 60% CRN Plus Micros Turfgrass Liquid Fertilizer', 'LESCO CarbonPro-L w/ MobilEX Biostimulant Liquid Soil Amendment', 'LESCO Chelated Iron Plus', 'LESCO K-Flow 0-0-25 17% S Turfgrass Liquid Fertilizer', 'LESCO Spar-TECH 13-0-0', 'LESCO Spar-TECH Micro Mix'],
  adjuvant_last: ['Dispatch Sprayable Wetting Agent', 'Endurant PR Turf Colorant', 'LESCO Tracker Green Spray Indicator Dye', 'LESCO-Wet Plus Nonionic Wetting Agent'],
};
const MIXING_ORDER_BACKFILL = Object.fromEntries(Object.entries(MIX_ORDER_GROUPS).flatMap(([cat, names]) => names.map((n) => [n, cat])));

const BAG_WEIGHT_GROUPS = {
  3: ['Espoma Organic Alfalfa Meal 2-0-2'],
  25: ['Advion Fire Ant Bait', 'Advion Insect Granule', 'Southern Ag Manganese Sulfate', 'Talstar XTRA Granular Insecticide (Verge)'],
  30: ['ALOFT LC G INSECTICIDE', 'Dylox 6.2 G Granular Insecticide', 'Espoma Organic Soil Acidifier', 'Headway G', 'Heritage G', 'LESCO T-Storm 2G Fungicide', 'Pillar G Intrinsic'],
  40: ['LESCO 0-0-18 Bio KMAG 1% Fe 1% Mg 1% Mn 2.17% S Organic Turf Granular Fertilizer', 'LESCO 13-24-6 Landscape Starter', 'PGF Complete 16-4-8', 'The Andersons 17-0-3 Fertilizer with Grubout Plus', 'The Andersons Humic DG'],
  50: [
    '46-0-0 Urea Professional Fertilizer', 'LESCO 0-0-16 Palm & Tropical Ornamental Fertilizer (#510513)', 'LESCO 0-0-62 AM MOP Turfgrass Soluble Fertilize',
    'LESCO 10-0-22 50% PolyPlus OPTI45 50% YaraRega 2% Fe 2% Mg KMAG MOP SOP Turfgrass Granular Fertilizer', 'LESCO 13-0-13 60% PolyPlus Landscape',
    'LESCO 15-0-15 30% PolyPlus 1% Fe', 'LESCO 16-4-8 50% PolyPlus OPTI 0.05%Cu 1%Fe 0.4%Mn 0.15%Zn MOP Turfgrass Granular', 'LESCO 17-0-10 50% CRN Mini Granular', 'LESCO 20-2-10 30% PolyPlus',
    'LESCO 24-0-10 75% PolyPlus OPTI45 Spar-TECH 10% Cl MOP Turfgrass Granular Fertilizer 50 lb. Bag', 'LESCO 24-0-11 50% NOS 30% BIO 3% Fe MOP', 'LESCO 24-0-11 with PolyPlus OPTI',
    'LESCO 24-2-11 50% NOS Plus BIO 6% Fe', 'LESCO 44-0-0 100% PolyPlus OPTI120 Turfgrass Granular Fertilizer', 'LESCO 7-1-7 40% PolyPlus', 'LESCO 8-0-10 100% PolyPlus Landscape',
    'LESCO 8-0-10 50% PolyPlus OPTI45 Spar-TECH 1% Fe 1% Mg 1% Mn 0.1% B KMAG Palm & Tropical Ornamental Granular Fertilizer', 'LESCO 8-0-12 Palm & Tropical Ornamental Fertilizer (#511542)',
    'LESCO 8-2-12 100% Poly Plus OPTI Kieserite 4% Mg 9.26% S 0.15% B 0.05% Cu 0.15% Fe 2% Mn 0.15% Zn Palm & Tropical Ornamental Granular Fertilizer',
    'LESCO 9-0-24 56% PolyPlus', 'LESCO Atrazine 0.92% 20-0-20 25% PolyPlus OPTI45 6% Fe Post-Emergent Herbicide Plus Fertilizer', 'LESCO Black Out 0-0-24 AM Spar-TECH',
    'LESCO Dimension 0.21% 18-0-10 50% PolyPlus OPTI45 MOP Pre-Emergent Plus Fertilizer', 'LESCO Elite 0-0-28 AM 7.5% Fe 6.5% Mn 9% S Turfgrass Granular Fertilizer',
    'LESCO Elite 0-0-50 AM 18% S SOP Turfgrass Granular Fertilizer', 'LESCO Stonewall 0-0-7', 'LESCO Stonewall 0.37% 18-0-10',
    'LESCO Stonewall 0.43% 0-0-8 AM 2.72% S 2% Cl SOP Pre-Emergent Mini Granular Herbicide Plus Fertilizer', 'LESCO Stonewall 0.43% 15-0-15 50% PolyPlus OPTI45 Pre-Emergent Plus Fertilizer',
    'Snapshot 2.5TG', 'Topchoice Granular Insecticide',
  ],
};
const NET_BAG_WEIGHTS_LB = Object.fromEntries(Object.entries(BAG_WEIGHT_GROUPS).flatMap(([lb, names]) => names.map((n) => [n, Number(lb)])));

const MIX_RULES_SEED = [
  { a: 'Celsius WG', b: 'Atticus Sertay', verdict: 'caution', reason: 'Approved sulfosulfuron weed mix (EPA 91234-120). In February and June to September, spray Celsius alone: no Sertay.', source: 'EPA 91234-120 + lawn-protocol-v13 (2026-12-19)' },
  { a: 'Atticus Sertay', b: 'LESCO 90/10 Nonionic Surfactant', verdict: 'caution', reason: 'Requires 0.25% nonionic surfactant per EPA 91234-120; leave both out in February and June to September.', source: 'EPA 91234-120 + lawn-protocol-v13 (2026-12-19)' },
  { a: 'Atticus Sertay', b: 'Surf-AC 910 Nonionic Surfactant', verdict: 'caution', reason: 'Requires 0.25% nonionic surfactant per EPA 91234-120; leave both out in February and June to September.', source: 'EPA 91234-120 + lawn-protocol-v13 (2026-12-19)' },
  { a: 'Certainty Turf Herbicide', b: 'Surf-AC 910 Nonionic Surfactant', verdict: 'caution', reason: 'Approved 90% nonionic surfactant generic; card leaves both out in February and June to September.', source: 'EPA 59639-226 + lawn-protocol-v13 (2026-12-19)' },
  { a: 'Celsius WG', b: 'Surf-AC 910 Nonionic Surfactant', verdict: 'caution', reason: 'Approved 90% nonionic surfactant generic; leave surfactant out of Celsius at >=90F and in February and June to September.', source: 'Drexel Surf-Ac 910 + lawn-protocol-v13 (2026-12-19)' },
];

async function audit(knex, runId, step, resourceType, resourceId, metadata) {
  if (!(await knex.schema.hasTable('audit_log'))) return;
  const { recordAuditEvent } = require('../../services/audit-log');
  await recordAuditEvent({ actor_type: 'system', action: `${ACTION_PREFIX}:${step}`, resource_type: resourceType, resource_id: String(resourceId), metadata: { migration: MIGRATION, run_id: runId, ...metadata }, critical: true, trx: knex });
}

async function fillNullCol(knex, runId, name, col, rawVal, step) {
  if (rawVal === undefined || rawVal === null) return;
  const value = col === 'use_site_rates' ? JSON.stringify(rawVal) : rawVal;
  const rows = await knex('products_catalog').where({ name, active: true }).whereNull(col).update({ [col]: value, updated_at: knex.fn.now() }).returning('id');
  for (const r of rows) await audit(knex, runId, step, 'products_catalog', r?.id ?? r, { col, value: rawVal });
}

function identityMatches(row, entry) {
  const rowEpa = String(row.epa_reg_number || '').trim();
  if (entry.expectEpa && rowEpa && rowEpa.toUpperCase() !== 'N/A' && rowEpa !== entry.expectEpa) return false;
  if (entry.expectFormulation && String(row.formulation || '').toLowerCase() !== entry.expectFormulation) return false;
  if (entry.expectNoMl && String(row.default_unit || '').toLowerCase().includes('ml')) return false;
  return true;
}

const withinBand = (val, lo, hi) => val != null && val >= lo - 1e-4 && val <= hi + 1e-4;

function ratesMatch(row, entry) {
  if (entry.displayRate) {
    const rateOk = String(row.default_rate || '').trim() === entry.displayRate.rate;
    const unitOk = String(row.default_unit || '').trim() === entry.displayRate.unit;
    if (!rateOk || !unitOk) return false;
  }
  const r1k = row.default_rate_per_1000 == null ? null : Number(row.default_rate_per_1000);
  if (entry.per1000Rate) {
    const unitOk = String(row.rate_unit || '').trim() === entry.per1000Rate.unit;
    if (!withinBand(r1k, entry.per1000Rate.minRate, entry.per1000Rate.maxRate) || !unitOk) return false;
  }
  if (entry.expectPer1000Range && !withinBand(r1k, entry.expectPer1000Range[0], entry.expectPer1000Range[1])) return false;
  return true;
}

const rowMatchesVerification = (row, entry) => identityMatches(row, entry) && ratesMatch(row, entry);

async function stampVerifiedRows(knex, runId, entry) {
  const candidates = await knex('products_catalog').where({ name: entry.name, active: true }).whereNull('label_verified_at').select('*');
  for (const row of candidates) {
    if (!rowMatchesVerification(row, entry)) continue;
    await knex('products_catalog').where({ id: row.id }).update({ label_verified_at: VERIFIED_AT, label_verified_by: VERIFIED_BY, updated_at: knex.fn.now() });
    await audit(knex, runId, 'verify', 'products_catalog', row.id, { label_verified_by: VERIFIED_BY });
  }
}

async function applyAtomicRates(knex, runId, entry) {
  const row = await knex('products_catalog').where({ name: entry.name, active: true }).first();
  if (!row) return;
  if (entry.displayRate && !String(row.default_rate || '').trim()) {
    await knex('products_catalog').where({ id: row.id }).update({ default_rate: entry.displayRate.rate, default_unit: entry.displayRate.unit, updated_at: knex.fn.now() });
    await audit(knex, runId, 'rate_pair', 'products_catalog', row.id, { before: { default_rate: row.default_rate, default_unit: row.default_unit }, after: entry.displayRate });
  }
  if (entry.per1000Rate && row.default_rate_per_1000 == null) {
    const clearPlaceholder = !String(row.default_rate || '').trim() && BARE_UNIT_PLACEHOLDER.test(String(row.default_unit || '').trim());
    const patch = {
      default_rate_per_1000: entry.per1000Rate.defaultRate, min_label_rate_per_1000: row.min_label_rate_per_1000 ?? entry.per1000Rate.minRate,
      max_label_rate_per_1000: row.max_label_rate_per_1000 ?? entry.per1000Rate.maxRate, max_annual_per_1000: row.max_annual_per_1000 ?? entry.per1000Rate.maxAnnual,
      rate_unit: entry.per1000Rate.unit, ...(clearPlaceholder ? { default_unit: null } : {}), updated_at: knex.fn.now(),
    };
    await knex('products_catalog').where({ id: row.id }).update(patch);
    await audit(knex, runId, 'rate_1k', 'products_catalog', row.id, { clearedPlaceholderUnit: clearPlaceholder ? row.default_unit : null, after: entry.per1000Rate });
  }
}

async function ensureSchema(knex) {
  const cols = [
    ['use_site_rates', (t) => t.jsonb('use_site_rates').nullable()],
    ['net_bag_weight_lb', (t) => t.decimal('net_bag_weight_lb', 8, 2).nullable()],
    ['active_ingredient_cap_group', (t) => t.string('active_ingredient_cap_group', 64).nullable()],
    ['burn_or_site_warning', (t) => t.text('burn_or_site_warning').nullable()],
  ];
  for (const [col, add] of cols) if (!(await knex.schema.hasColumn('products_catalog', col))) await knex.schema.alterTable('products_catalog', add);
  await knex.raw(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'products_catalog_use_site_rates_array_check' AND conrelid = 'products_catalog'::regclass) THEN
      ALTER TABLE products_catalog ADD CONSTRAINT products_catalog_use_site_rates_array_check CHECK (use_site_rates IS NULL OR jsonb_typeof(use_site_rates) = 'array');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'products_catalog_net_bag_weight_lb_pos_check' AND conrelid = 'products_catalog'::regclass) THEN
      ALTER TABLE products_catalog ADD CONSTRAINT products_catalog_net_bag_weight_lb_pos_check CHECK (net_bag_weight_lb IS NULL OR net_bag_weight_lb > 0);
    END IF;
  END $$;`);
}

async function applyProductUpdates(knex, runId) {
  for (const entry of PRODUCT_UPDATES) {
    if (entry.forceIf && entry.forceSet) {
      const updated = await knex('products_catalog').where({ name: entry.name, active: true, ...entry.forceIf }).update({ ...entry.forceSet, updated_at: knex.fn.now() }).returning('id');
      for (const r of updated) await audit(knex, runId, 'force', 'products_catalog', r?.id ?? r, { before: entry.forceIf, after: entry.forceSet });
    }
    await applyAtomicRates(knex, runId, entry);
    for (const [col, val] of Object.entries(entry.fillNull || {})) await fillNullCol(knex, runId, entry.name, col, val, 'fill');
    if (entry.verify) await stampVerifiedRows(knex, runId, entry);
  }
}

async function applyNonResidentialRules(knex, runId) {
  const hasTechSel = await knex.schema.hasColumn('products_catalog', 'tech_selectable');
  for (const rule of NON_RESIDENTIAL_RULES) {
    await fillNullCol(knex, runId, rule.name, 'burn_or_site_warning', rule.warning, 'nonres_warn');
    if (!rule.hideFromTech || !hasTechSel) continue;
    const rows = await knex('products_catalog').where({ name: rule.name, active: true, tech_selectable: true }).update({ tech_selectable: false, updated_at: knex.fn.now() }).returning('id');
    for (const r of rows) await audit(knex, runId, 'hide_nonres', 'products_catalog', r?.id ?? r, { tech_selectable: false, name: rule.name });
  }
}

async function seedMixRules(knex, runId) {
  if (!(await knex.schema.hasTable('product_mix_rules'))) return;
  for (const rule of MIX_RULES_SEED) {
    const pair = await knex('products_catalog').whereIn('name', [rule.a, rule.b]).andWhere({ active: true }).select('id', 'name');
    const pa = pair.find((p) => p.name === rule.a);
    const pb = pair.find((p) => p.name === rule.b);
    if (!pa || !pb) continue;
    const [lo, hi] = [String(pa.id), String(pb.id)].sort();
    const res = await knex.raw(
      `INSERT INTO product_mix_rules (product_a_id, product_b_id, group_b, verdict, reason, source, jar_test_required, active, version)
       VALUES (?, ?, NULL, ?, ?, ?, false, true, 1) ON CONFLICT (product_a_id, product_b_id) WHERE product_b_id IS NOT NULL DO NOTHING RETURNING id`,
      [lo, hi, rule.verdict, rule.reason, rule.source],
    );
    if (res.rows[0]?.id) await audit(knex, runId, 'mix_rule', 'product_mix_rules', res.rows[0].id, { pair: [rule.a, rule.b], verdict: rule.verdict });
  }
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('products_catalog'))) return;
  const runId = crypto.randomUUID();
  await ensureSchema(knex);
  await applyProductUpdates(knex, runId);
  for (const [name, cat] of Object.entries(MIXING_ORDER_BACKFILL)) await fillNullCol(knex, runId, name, 'mixing_order_category', cat, 'mix_ord');
  for (const [name, lb] of Object.entries(NET_BAG_WEIGHTS_LB)) await fillNullCol(knex, runId, name, 'net_bag_weight_lb', lb, 'bag_wt');
  await applyNonResidentialRules(knex, runId);
  for (const [name, warning] of DEFERRED_DEC_HERBICIDE_WARNINGS) await fillNullCol(knex, runId, name, 'burn_or_site_warning', warning, 'burn_warn');
  await seedMixRules(knex, runId);
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('products_catalog'))) return;
  await knex.raw('ALTER TABLE products_catalog DROP CONSTRAINT IF EXISTS products_catalog_use_site_rates_array_check');
  await knex.raw('ALTER TABLE products_catalog DROP CONSTRAINT IF EXISTS products_catalog_net_bag_weight_lb_pos_check');
  for (const col of ['burn_or_site_warning', 'active_ingredient_cap_group', 'net_bag_weight_lb', 'use_site_rates']) {
    if (await knex.schema.hasColumn('products_catalog', col)) await knex.schema.alterTable('products_catalog', (t) => t.dropColumn(col));
  }
  if ((await knex.schema.hasTable('product_mix_rules')) && (await knex.schema.hasTable('audit_log'))) {
    const seeded = await knex('audit_log').where({ action: `${ACTION_PREFIX}:mix_rule`, resource_type: 'product_mix_rules' }).select('resource_id');
    const ids = [...new Set(seeded.map((r) => r.resource_id).filter(Boolean))];
    if (ids.length) await knex('product_mix_rules').whereIn('id', ids).andWhere({ version: 1 }).del();
  }
};

exports._CONSTANTS = {
  MIGRATION, ACTION_PREFIX, VERIFIED_BY, VALID_MIX_ORDER, PRODUCT_UPDATES,
  NON_RESIDENTIAL_RULES, DEFERRED_DEC_HERBICIDE_WARNINGS, MIXING_ORDER_BACKFILL, NET_BAG_WEIGHTS_LB, MIX_RULES_SEED,
};
