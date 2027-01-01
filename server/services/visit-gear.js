/**
 * The equipment a technician brings to one visit: a reminder on the Truck page (owner 2026-12-24), never a check. READ ONLY.
 *
 * Three sources, each already kept somewhere else:
 *   - the service's equipment checklist, by kit key (truck-kit.js, the same tools "Missing" checks);
 *   - the visit's own products: granules need a spreader, a tank mix one of the sprayers its mix row names;
 *   - VISIT_GEAR below, for work whose checklist names its gear in words with no kit key, or that has no checklist.
 *     Each entry comes from that checklist (equipment_checklists) or from the protocol's own steps (protocols.json).
 */
const db = require('../models/db');
const logger = require('./logger');
const protocols = require('../config/protocols.json');
const truckKit = require('./truck-kit');
const { matchServiceProtocol } = require('./protocol-matcher');
const { productThumb } = require('./product-thumbs');
const { PEST_CARD_GEAR } = require('./pest-card');
const { labelGloves } = require('../config/label-gloves');
const { EQUIPMENT_STEPS } = require('../config/equipment-steps');

// Gear key -> its short name and, where there is one, the name in Equipment or the picture file (product-thumbs.js) it is shown with.
// A name equal to a product's in Inventory also lists that product under these services (product-services.js), so gloves and the spray
// bottle go by their picture's name: every service uses them.
// The names in small letters with dashes are picture files, most of them a plain example of the tool and not the brand we own.
// `flow`: the maker's own number, as on its Equipment row (20261227220000), shown under the name on Truck and the SOPs. No mix reads it.
const GEAR = {
  bg_sprayer: { name: 'B&G sprayer', machine: 'B&G 1 gal sprayer N124-S', flow: 'Large pin 8.9 oz/min, coarse fan 14.1' },
  backpack_sprayer: { name: 'FlowZone backpack', machine: 'FlowZone Typhoon 2.5 #1', flow: 'Up to 1.12 gal/min' },
  // Weed killers have their own backpack, so a day with lawn and pest takes two.
  weed_backpack: { name: 'FlowZone #1, weeds', machine: 'FlowZone Typhoon 3.0 #1', flow: 'Up to 1.12 gal/min' },
  flowzone_battery: { name: 'FlowZone battery', machine: 'FlowZone 18V battery' },
  milwaukee_batteries: { name: 'Milwaukee batteries', machine: 'Milwaukee M18 battery' },
  // The gun stays on the truck (owner 2026-12-26); its screw-on tip is what to bring. Yellow is LESCO's 2 gpm tip (009510) for this gun
  // (007433), the one the lawn tank's 2 gal per 1,000 sq ft is set for.
  lawn_gun_tip: { name: 'Yellow 2 gpm tip, lawn broadcast', machine: 'LESCO yellow 2 gpm lawn gun tip' },
  // The pump stays on the truck, so no Bring list has it: only the Brief and the SOP do, for how to run them (owner 2026-12-28).
  lawn_rig: { name: 'Udor KAPPA-55/GR5 Pump + Honda GX160', machine: 'Udor KAPPA-55/GR5 Pump + Honda GX160' },
  // Three test the sprinklers and three stay with the customer (owner 2026-12-28).
  sprinkler_gauges: { name: 'Rain gauges', machine: 'Rain gauge 1.5 in (yellow, for customers)' },
  push_spreader: { name: 'LESCO spreader', machine: 'LESCO 80 lb broadcast spreader (stainless)' },
  hand_spreader: { name: 'Hand spreader', machine: 'LESCO 5 lb handheld spreader' },
  mist_blower: { name: 'Invatech sprayer', machine: 'Invatech Italia Mister Duster' },
  eye_ear_protection: { name: 'Eye and ear protection', machine: 'eye-and-ear-protection' },
  soil_probe: { name: 'Soil probe', machine: 'Lichtund soil probe 12 in' },
  soil_thermometer: { name: 'Soil thermometer', machine: 'soil-thermometer' },
  cobweb_duster: { name: 'Webster duster', machine: 'Vitever cobweb duster head twist-on' },
  extension_pole: { name: 'Extension pole', machine: 'JT Eaton Pro Line aluminum extension pole 20 ft' },
  flashlight: { name: 'Flashlight', machine: 'Outlite flashlight #1' },
  probe: { name: 'Probe or screwdriver', machine: 'HDX 6-in-1 screwdriver (orange handle)' },
  moisture_meter: { name: 'Moisture meter', machine: 'moisture-meter' },
  bait_station_key: { name: 'Bait station key', machine: 'Trelona bait station key' },
  foam_drill_kit: { name: 'Foam drill kit', machine: 'termidor-foam' },
  foam_drill: { name: 'Drill, 1/4 in bit, 3/8 in masonry bit', machine: 'Milwaukee M18 drill driver' },
  hole_fillers: { name: 'Spackling, wood filler, 3/8 in plugs', machine: 'dap-drydex-spackling' },
  hand_lens: { name: 'Hand lens', machine: 'hand-lens' },
  ipad: { name: 'iPad', machine: 'Apple iPad 7th gen (renewed) #1' },
  vacuum: { name: 'Hoover vacuum', machine: 'Hoover Commercial shoulder vacuum' },
  glue_boards: { name: 'Glue boards', machine: 'JT Eaton Double Jeopardy Glue Board (72-pack)' },
  rat_traps: { name: 'Victor rat snap traps', machine: 'Victor Expanded Trigger Rat Snap Trap' },
  peanut_butter: { name: 'Peanut butter', machine: 'Peanut butter' },
  driver: { name: 'Driver and screws', machine: 'Milwaukee M18 impact driver' },
  marker: { name: 'Marker and hatch tag', machine: 'permanent-marker' },
  // The go-to materials for sealing (owner 2026-12-28), each with its own picture. ASI's sheet keeps it off concrete, mortar and brick.
  hardware_cloth: { name: 'Wire mesh (hardware cloth), 1/4 in', machine: 'Salmut hardware cloth, 1/4 in mesh' },
  wall_sealant: { name: 'DAP Concrete sealant, walls', machine: 'DAP Concrete sealant, gray (tube)' },
  metal_sealant: { name: 'ASI 502 silicone, metal', machine: 'ASI 502 silicone sealant (10.2 oz)' },
  // Bird boxes are cut from it (owner 2027-01-01).
  sheet_metal: { name: 'Galvanized steel, 24 gauge', machine: 'Galvanized steel, 24 gauge, 12 x 16 in pieces' },
  mortar: { name: 'Mortar mix, tile eaves', machine: 'mortar-mix-bag' },
  hex_screws: { name: 'Stainless hex screws', machine: 'stainless-hex-head-self-drilling-screws' },
  // Flat and wide: they hold wire mesh. The rubber-backed ones are for metal covers (owner 2027-01-01).
  fender_washers: { name: 'Fender washers, 1¼ in', machine: 'Fender washers, 1-1/4 in' },
  seal_washers: { name: 'Rubber-backed washers', machine: 'rubber-backed-sealing-washers' },
  concrete_screws: { name: 'Concrete screws, 3/16 in', machine: 'bobibbi-3-16-x-1-1-4-in-concrete-screws' },
  impact_driver: { name: 'Impact driver', machine: 'milwaukee-m18-impact-driver' },
  nut_driver: { name: 'Magnetic nut driver', machine: 'milwaukee-magnetic-nut-driver' },
  caulk_gun: { name: 'Caulk gun', machine: 'caulk-gun-red' },
  steel_wool: { name: 'Steel wool', machine: 'Rhodes American steel wool, grade #2' },
  tin_snips: { name: 'Tin snips', machine: 'Craftsman tin snips' },
  headlamp: { name: 'Milwaukee light', machine: 'Milwaukee M18 Rover work light' },
  gloves: { name: 'Gloves', machine: 'Vulcan blue nitrile gloves' },
  // The gloves a product's label asks for by name (config/label-gloves.js): the green pair we have (owner 2026-12-28).
  nitrile_gloves_14: { name: '14 mil nitrile gloves', machine: 'flocked-nitrile-gloves' },
  safety_glasses: { name: 'Safety glasses', machine: 'safety-goggles' },
  bleach: { name: 'Bleach spray and contractor bags', machine: 'trigger-spray-bottle' },
  respirator: { name: 'P100 respirator', machine: '3M half-face respirator with pink/yellow cartridges' },
  // The labels of the dunks and the In2Mix refill take either one (mosquito-card.js).
  particle_mask: { name: 'N95 or P100 mask', machine: '3m-half-face-respirator-pink-yellow-cartridges' },
  trufuel: { name: 'TruFuel 50:1', machine: 'trufuel-50-1-pre-mixed-fuel-oil-2-cycle' },
  yard_sign: { name: 'Yard sign', machine: 'waves-yard-sign' },
  handheld_sprayer: { name: 'Pro-Trade 1 gal sprayer', machine: 'pro-trade-1-gal-handheld-sprayer' },
  fan: { name: 'AlorAir fan', machine: 'alorair-600-cfm-air-mover' },
  // The cup the Antapex jar comes with, marked at 10, 20 and 30 g. No shop shows it, so the picture is the owner's own (2026-12-27).
  antapex_cup: { name: 'Antapex cup (10, 20, 30 g)', machine: 'antapex-measuring-cup' },
  station_key: { name: 'EVO station key', machine: 'evo-bait-station-key' },
  ladder: { name: 'Ladder', machine: 'Little Giant Multi ladder 14 ft reach' },
  scraper: { name: 'Pole scraper', machine: 'pole-scraper' },
  // Its picture shows the suit with its veil and gloves.
  bee_suit: { name: 'Bee suit, veil and gloves', machine: 'LONGADS professional bee suit' },
  boot_tape: { name: 'Tape for boots', machine: 'duct-tape-gray' },
  bags: { name: 'Contractor bags', machine: 'contractor-bags' },
  screwdriver: { name: '6-in-1 screwdriver', machine: 'hdx-6-in-1-screwdriver-orange-handle' },
  interceptor_cups: { name: 'Interceptor cups', machine: 'zulu-supply-bed-bug-interceptors' },
  encasement: { name: 'Encasements', machine: 'utopia-mattress-encasement-queen' },
  spill_kit: { name: 'Spill kit', machine: 'spill-kit' },
  // Bait stations: the hole, the line of stations and the notice (termite-bait-card.js). The station maker asks for a 2½ in auger.
  station_drill: { name: 'Drill', machine: 'Milwaukee M18 drill driver' },
  auger: { name: 'Auger', machine: 'SORANGEUN auger drill bit' },
  tape_measure: { name: 'Tape measure', machine: 'Stanley PowerLock 25 ft tape measure' },
  trenching_spade: { name: 'Trenching spade', machine: 'Kobalt trenching spade' },
  marking_flags: { name: 'Marking flags', machine: 'Zozen orange marking flags' },
  treatment_sticker: { name: 'Treatment sticker', machine: 'termite protection notice sticker' },
  // A WDO inspection posts the same sticker, with its WDO inspection date filled in (owner 2026-12-30).
  wdo_notice: { name: 'Termite protection notice', machine: 'termite protection notice sticker' },
  drill: { name: 'Drill, 3/8 and 9/32 in bits, #4 and #3 plugs', machine: 'Milwaukee M18 drill driver' },
  palm_test_kit: { name: 'Drill, 5/16 in bit and palm test kit', machine: 'Milwaukee M18 drill driver' },
  // What Diagnose names beside the sprayers and spreaders (diagnose-gear.js).
  bulb_duster: { name: 'Bulb duster', machine: 'B&G Bulb Dust-R hand duster' },
  soil_injector: { name: 'Soil injector', machine: 'FlowZone soil injector kit' },
  bucket: { name: 'Measured bucket', machine: 'epackagesupply-5-gal-bucket-with-screw-on-lid' },
  // Lawn plugging (lawn-job-cards.js). The plugger cuts a 3 in hole and the plugs are 3 in.
  grass_plugs: { name: 'Grass plugs', machine: 'Sod Pods St. Augustine Floratam Grass Plugs (64-count)' },
  sod_plugger: { name: 'Sod plugger', machine: 'Dolibest sod plugger' },
  bow_rake: { name: 'Bow rake', machine: 'DIIG bow rake 63 in, 17 tines' },
  // A soil sample goes in a bucket that never held a product, so not the measured one.
  clean_bucket: { name: 'Clean plastic bucket', machine: 'epackagesupply-5-gal-bucket-with-screw-on-lid' },
  label_marker: { name: 'Marker', machine: 'permanent-marker' },
  injector: { name: 'Air injector', machine: 'Arborjet QUIK-jet Air' },
};

// No moisture meter: we do not own one and do not want one (owner 2026-12-30).
const INSPECT = ['flashlight', 'probe'];
const LIGHT_AND_GLOVES = ['headlamp', 'gloves'];
// Owner 2026-12-24: trapping is snap traps with peanut butter, and no Provoke. What fastens, marks and cleans goes with exclusion and sanitation.
// Traps stay in after sealing (owner 2026-12-24), so the sealing and re-inspection visits carry peanut butter to rebait them.
const TRAPS = ['rat_traps', 'peanut_butter', ...LIGHT_AND_GLOVES];
const COVER = ['hardware_cloth', 'wall_sealant', 'metal_sealant'];
// Steel wool, and no copper mesh (owner 2026-12-28).
const SEAL = ['steel_wool', ...COVER];
// What the sealing card's Bring step lists (rodent-seal-card.js): to seal, to fasten, the tools and what to wear.
const SEAL_CARD_GEAR = [...SEAL, 'sheet_metal', 'mortar', 'hex_screws', 'fender_washers', 'seal_washers', 'concrete_screws', 'impact_driver', 'nut_driver', 'station_drill', 'caulk_gun', 'tin_snips', 'tape_measure', 'ladder', 'flashlight', ...LIGHT_AND_GLOVES, 'safety_glasses'];
const EXCLUDE = [...SEAL_CARD_GEAR, 'marker'];
const CLEAN = ['bleach', 'respirator', 'safety_glasses', ...LIGHT_AND_GLOVES];
// Every roach visit mixes Antapex or may (owner 2026-12-27: the cup, the Vulcan gloves and the respirator). The labels ask for gloves
// and eye protection, so the glasses carry no "Optional"; the respirator inside is our own rule.
const ROACH_MIXING = ['antapex_cup', 'gloves', 'respirator', 'safety_glasses'];
// What a roach visit may leave behind, or take in place of something else (owner 2026-12-27).
const OPTIONAL = 'Optional';
const ROACH_NOTES = { handheld_sprayer: 'Instead of the B&G', vacuum: OPTIONAL, fan: OPTIONAL, glue_boards: OPTIONAL, flashlight: OPTIONAL };
const INDOOR_ROACH = [...new Set(['bg_sprayer', 'handheld_sprayer', ...ROACH_MIXING, ...Object.keys(ROACH_NOTES)])];
// What the cockroach card's Bring step lists (roach-card.js). A native roach visit, step 2, has no card.
const ROACH_CARD_GEAR = { 1: INDOOR_ROACH, 3: INDOOR_ROACH, 4: INDOOR_ROACH, 5: INDOOR_ROACH };

// Bed bug treatments spray and dust, flea treatments spray inside; what to wear is each program's own safety rule (owner 2026-12-28).
// A follow-up card seeds no product, so it names its sprayer: day 14 always sprays a bed bug job, and a flea job where fleas are found.
const PROTECTION = ['gloves', 'respirator', 'safety_glasses'];
const SPRAY_INSIDE = ['flashlight', ...PROTECTION];
// What the bee and wasp card's Bring step lists (bee-wasp-card.js): what the program's safety rules say to wear, what sprays, and the site.
const NEST = ['bee_suit', 'boot_tape', ...PROTECTION, 'bg_sprayer', 'backpack_sprayer', 'antapex_cup', 'ladder', 'scraper', 'bags'];
const BEE_WASP_CARD_GEAR = { 1: NEST, 2: NEST };
// What the bed bug card's Bring step lists (bed-bug-card.js), by its visit: the inspection, treatment 1 and every later visit.
const BED_BUG = ['bg_sprayer', 'bulb_duster', 'flashlight', 'screwdriver', 'vacuum', 'bags', ...PROTECTION];
const BED_BUG_CARD_GEAR = { 1: ['flashlight', 'interceptor_cups', 'gloves'], 2: [...BED_BUG, 'interceptor_cups', 'encasement'], 3: BED_BUG };
// What the flea card's Bring step lists (flea-card.js), by its visit. The first treatment's sprayer comes from its mix rows.
const FLEA_CARD_GEAR = { 1: ['bg_sprayer', 'antapex_cup', ...SPRAY_INSIDE], 2: ['bg_sprayer', ...SPRAY_INSIDE] };
// What the bait station card's Bring step lists (termite-bait-card.js): checking a home's stations, and putting them in.
const BAIT_CARD_GEAR = {
  Check: ['bait_station_key', 'flashlight', 'probe', 'station_drill', 'auger', 'gloves', 'safety_glasses'],
  Install: ['bait_station_key', 'station_drill', 'auger', 'tape_measure', 'marking_flags', 'treatment_sticker', 'gloves', 'safety_glasses'],
};
const TO_INSTALL = 'New stations';
const BAIT_NOTES = { auger: '2½ in wide', tape_measure: TO_INSTALL, marking_flags: TO_INSTALL, treatment_sticker: TO_INSTALL };

// What the Bring step lists on the WDO card (wdo-card.js) and the termite inspection card (termite-inspection-card.js).
const WDO_CARD_GEAR = ['flashlight', 'screwdriver', 'headlamp', 'ladder', 'gloves', 'wdo_notice'];
// What the Bring step lists on the plugging card and the soil test card (lawn-job-cards.js).
const PLUGGING_CARD_GEAR = ['grass_plugs', 'sod_plugger', 'bow_rake', 'tape_measure', 'marking_flags'];
const SOIL_TEST_CARD_GEAR = ['soil_probe', 'clean_bucket', 'label_marker'];
// What the Waves Assessment card's Bring step lists (assessment-card.js). No light, hand lens or gloves: it is a sales visit (owner 2026-12-30).
const ASSESSMENT_CARD_GEAR = ['ipad'];

// What the mosquito card's Bring step lists (mosquito-card.js), by its visit: a barrier spray, a callback that may not spray, water
// only (2 and 8), and the stations.
const WATER = ['gloves', 'safety_glasses', 'particle_mask'];
const BLOWER = ['mist_blower', 'trufuel', 'eye_ear_protection', 'yard_sign'];
const BARRIER = [...BLOWER, ...WATER];
const MOSQUITO_CARD_GEAR = { 1: BARRIER, 2: WATER, 3: BARRIER, 4: BARRIER, 5: WATER, 6: BARRIER, 7: BARRIER, 8: WATER };
const IF_SPRAYED = Object.fromEntries(BLOWER.map((key) => [key, 'Only if you spray']));

// What the palm injection card's Bring step lists (palm-injection-card.js), by its visit. Tree-Age G-4's gloves are its own on visit 2.
const PALM_TEST = ['palm_test_kit', 'gloves', 'safety_glasses'];
const PALM_INJECT = ['drill', 'injector', 'gloves', 'safety_glasses'];
const PALM_CARD_GEAR = { 1: PALM_TEST, 2: [...PALM_INJECT, 'nitrile_gloves_14'], 3: PALM_TEST, 4: PALM_INJECT };

// Program and protocol visit number -> gear. `skip`: what the checklist has that this visit leaves behind. `only`: the job is all indoors with the B&G, so the rest of the pest checklist (the
// backpack, the web duster) stays on the shelf.
const only = (keys) => ({ keys, only: true });
const indoorRoach = { ...only(INDOOR_ROACH), notes: ROACH_NOTES };
const VISIT_GEAR = {
  'assessment/1': { keys: ASSESSMENT_CARD_GEAR },
  'cockroach/1': indoorRoach, 'cockroach/2': { keys: ['handheld_sprayer', ...ROACH_MIXING], notes: ROACH_NOTES }, 'cockroach/3': indoorRoach, 'cockroach/4': indoorRoach, 'cockroach/5': indoorRoach,
  'bed_bug/1': { keys: BED_BUG_CARD_GEAR[1] }, 'bed_bug/2': { keys: BED_BUG_CARD_GEAR[2], notes: { encasement: 'If bought' } }, 'bed_bug/3': { keys: BED_BUG },
  'flea/1': { keys: ['antapex_cup', ...SPRAY_INSIDE] }, 'flea/2': { keys: FLEA_CARD_GEAR[2] },
  'bee_wasp/1': { keys: NEST }, 'bee_wasp/2': { keys: NEST },
  'mosquito/1': { keys: BARRIER }, 'mosquito/3': { keys: BARRIER }, 'mosquito/6': { keys: BARRIER }, 'mosquito/7': { keys: BARRIER },
  'mosquito/4': { keys: BARRIER, notes: IF_SPRAYED },
  // Nothing is sprayed, so the checklist's blower stays on the shelf.
  'mosquito/2': only(WATER), 'mosquito/5': only(WATER), 'mosquito/8': only(WATER),
  'palm_injection/1': { keys: PALM_TEST }, 'palm_injection/2': { keys: PALM_INJECT }, 'palm_injection/3': { keys: PALM_TEST }, 'palm_injection/4': { keys: PALM_INJECT },
  'rodent/1': { keys: LIGHT_AND_GLOVES }, 'rodent/2': { keys: TRAPS }, 'rodent/3': { keys: [...EXCLUDE, 'peanut_butter'] }, 'rodent/4': { keys: TRAPS },
  'rodent/5': { keys: ['station_key', 'gloves'] }, 'rodent/6': { keys: [...TRAPS, ...EXCLUDE] }, 'rodent/7': { keys: [...LIGHT_AND_GLOVES, 'peanut_butter'] },
  'rodent/8': { keys: CLEAN }, 'rodent/9': { keys: CLEAN }, 'rodent/10': { keys: [...COVER, 'sheet_metal', 'fender_washers', 'seal_washers', 'tin_snips', 'ladder', 'driver', 'gloves', 'safety_glasses'] },
  'rodent/11': { keys: [...TRAPS, ...EXCLUDE, ...CLEAN] }, 'rodent/12': { keys: CLEAN },
  // No moisture meter for bait stations (owner 2026-12-28).
  'termite/2': { keys: [...new Set([...BAIT_CARD_GEAR.Check, ...BAIT_CARD_GEAR.Install])], notes: BAIT_NOTES, skip: ['moisture_meter'] },
  'termite/1': { keys: WDO_CARD_GEAR }, 'termite/3': { keys: ['trenching_spade', 'tape_measure', 'marking_flags', 'treatment_sticker', 'nitrile_gloves_14', 'safety_glasses', 'spill_kit'] },
  'termite/4': { keys: ['foam_drill_kit', 'foam_drill', 'milwaukee_batteries', 'hole_fillers', 'vacuum', ...INSPECT, 'gloves', 'safety_glasses', 'treatment_sticker'] },
  'termite/5': { keys: [...INSPECT, 'headlamp', 'respirator', 'safety_glasses', 'ladder', 'spill_kit'] }, 'termite/6': { keys: INSPECT }, 'termite/8': { keys: WDO_CARD_GEAR, skip: ['moisture_meter'] },
  'lawn_jobs/1': { keys: PLUGGING_CARD_GEAR }, 'lawn_jobs/2': { keys: SOIL_TEST_CARD_GEAR },
  'field_nonchemical/1': { keys: ['scraper', 'gloves', 'safety_glasses'] },
};
const SPRAYER_GEAR = { bg_1_gal: 'bg_sprayer', flowzone_4_gal: 'backpack_sprayer', mist_blower_3_7_gal: 'mist_blower' };
// What goes with the rest: the web duster's pole (owner 2026-12-26), then what is charged the night before, the backpacks' battery and
// the ones the lawn blower runs on.
function pairedWith(keys, isLawn) {
  return [keys.has('cobweb_duster') && 'extension_pole', (keys.has('backpack_sprayer') || keys.has('weed_backpack')) && 'flowzone_battery', isLawn && keys.size > 0 && 'milwaukee_batteries'].filter(Boolean);
}

const SPREADERS = ['push_spreader', 'hand_spreader'];
const NOT_SPREAD = /gel|glue|station|trunk|inject|block/i;
const isGranular = (product) => {
  const text = [product.application_method, product.formulation, product.name].join(' ');
  return /granul/i.test(text) && !NOT_SPREAD.test(text);
};

// A lawn care visit measures the sprinklers and sprays spots: weeds with their own backpack, the rest with the B&G (owner 2026-12-26).
const LAWN_GEAR = { keys: ['sprinkler_gauges', 'weed_backpack', 'bg_sprayer'] };
// What the lawn card's Bring step lists (lawn-card.js), as the month needs it.
const LAWN_CARD_GEAR = ['lawn_rig', 'lawn_gun_tip', 'push_spreader', 'weed_backpack', 'bg_sprayer', 'hand_spreader', 'flowzone_battery', 'gloves', 'safety_glasses', 'sprinkler_gauges'];

// One service's own gear, beside its checklist. A consultation brings nothing.
// `protocolVisit`: the program and visit, when they are known already (an SOP); else the booked name gives them.
function gearOfService({ name, serviceKey = null, protocolVisit = null }) {
  if (truckKit.isConsultation(name, serviceKey)) return { keys: [] };
  const match = protocolVisit ? null : matchServiceProtocol(protocols, name, { serviceKey });
  const visit = protocolVisit || `${match?.programKey}/${match?.matchedVisit?.visit}`;
  return visit.startsWith('lawn/') ? LAWN_GEAR : VISIT_GEAR[visit] || { keys: [] };
}

// What the products add: a spreader for granules, and a sprayer the mix row names when none brought so far is one of them.
function gearOfProducts(uses, keys, isLawn) {
  const out = [];
  const has = (key) => keys.has(key) || out.includes(key);
  for (const { product, sprayers, tank } of uses) {
    const fits = [...new Set(sprayers.map((key) => SPRAYER_GEAR[key]).filter(Boolean))];
    if (isGranular(product)) { if (!SPREADERS.some(has)) out.push(isLawn ? 'push_spreader' : 'hand_spreader'); }
    else if (fits.length) { if (!fits.some(has)) out.push(fits[0]); }
    else if (isLawn && tank && !has('lawn_gun_tip')) out.push('lawn_gun_tip');
  }
  return out;
}

// The gloves the products' labels name -> "For Taurus SC, Navigator SC". Every product the visit names counts, one used only if the pest
// is found too: the gloves have to be on the truck when it is. The blue ones name no product (config/label-gloves.js).
function glovesOfProducts(uses) {
  const names = new Map();
  for (const { product } of uses) {
    const key = labelGloves(product);
    if (key) names.set(key, new Set([...(names.get(key) || []), product.name]));
  }
  return [...names].map(([key, of]) => [key, key !== 'gloves' && `For ${[...of].join(', ')}`]);
}

/**
 * Pure: the gear of one visit, [{ key, name, checklist, note }]. `note` ("Optional", "For Taurus SC") goes when another service there needs the tool. `services`: the visit's service, then its add-ons. `required`: the
 * keyed tools of their checklists ({ kit_key, label }, truck-kit.js), per service. `products`: every product its protocol names
 * ({ product, selected, sprayers, tank }); once they are known, a visit with no granules leaves the spreader behind.
 */
function gearFor({ services, required, products, isLawn = false }) {
  const labels = new Map();
  const keys = new Set();
  const notes = new Map();
  services.forEach((service, index) => {
    const own = gearOfService(service);
    const tools = own.only ? [] : (required[index] || []).filter(({ kit_key }) => !own.skip?.includes(kit_key));
    tools.forEach((tool) => labels.set(tool.kit_key, tool.label));
    for (const key of [...tools.map((tool) => tool.kit_key), ...own.keys]) {
      const note = own.notes?.[key];
      if (!note) notes.delete(key);
      else if (!keys.has(key)) notes.set(key, note);
      keys.add(key);
    }
  });
  if (products.length && !products.some(({ product }) => isGranular(product))) SPREADERS.forEach((key) => keys.delete(key));
  gearOfProducts(products.filter((use) => use.selected), keys, isLawn).forEach((key) => keys.add(key));
  glovesOfProducts(products).forEach(([key, note]) => { keys.add(key); if (note) notes.set(key, note); });
  pairedWith(keys, isLawn).forEach((key) => keys.add(key));
  return [...keys].sort((a, b) => (notes.get(a) === OPTIONAL) - (notes.get(b) === OPTIONAL))
    .map((key) => ({ key, name: GEAR[key]?.name || labels.get(key), checklist: labels.get(key) || null, flow: GEAR[key]?.flow, ...(notes.has(key) && { note: notes.get(key) }) }));
}

/** The gear of a booked visit, read for its job card facts. Never fatal: a failed read leaves it out (null). */
async function gearForVisit({ facts, products, conn = db }) {
  try {
    const services = [{ name: facts.serviceType, serviceKey: facts.serviceKey, category: facts.serviceCategory, protocolVisit: facts.protocolVisit }, ...(facts.addons || [])];
    const required = [];
    for (const { name, serviceKey, category } of services) {
      const { lines, promote, restrict } = truckKit.requirementsFor(name, { serviceKey, serviceCategory: category });
      required.push(await truckKit.requiredToolsForLines(lines, conn, promote, restrict));
    }
    // A re-service booked for a named pest brings that card's gear (reservice-pest-card.js); its checklist stays the service's.
    services[0].serviceKey = facts.cardKey || facts.serviceKey;
    return gearFor({ services, required, products, isLawn: facts.isLawn === true });
  } catch (err) {
    logger.warn(`[visit-gear] not read for ${facts.serviceId}: ${err.message}`);
    return null;
  }
}

/** Gear key -> its stock picture, where there is one. */
const gearPhotos = () => Object.fromEntries(Object.entries(GEAR).map(([key, { machine }]) => [key, productThumb(machine)]).filter(([, url]) => url));

/** The same gear, each with its stock picture or null, its flow and how to run it, for a screen. */
const withGearPhotos = (gear) => { const photos = gearPhotos(); return gear.map((item) => ({ ...item, photo: photos[item.key] || null, flow: GEAR[item.key]?.flow, steps: EQUIPMENT_STEPS[item.key] })); };

/** Pure: the gear, led by the pump that sprays a lawn whenever the lawn gun's tip is out. A pre-treat's pump is on its own card (pretreat-card.js). */
const withLawnRig = (gear) => (gear.some(({ key }) => key === 'lawn_gun_tip') ? [{ key: 'lawn_rig', name: GEAR.lawn_rig.name }, ...gear] : gear);

// What a Brief pictures on any visit that takes it: the go-to traps and sealing materials (owner 2026-12-28), and the key that opens a
// rodent bait station (owner 2026-12-31).
const ON_BRIEF = ['rat_traps', 'station_key', ...SEAL];

// What a step card's Bring step lists itself, by program and visit: the Brief's equipment leaves it out.
const CARD_GEAR = {
  flea: FLEA_CARD_GEAR,
  pest: { 1: PEST_CARD_GEAR },
  bee_wasp: BEE_WASP_CARD_GEAR,
  mosquito: MOSQUITO_CARD_GEAR,
  palm_injection: PALM_CARD_GEAR,
  bed_bug: BED_BUG_CARD_GEAR,
  cockroach: ROACH_CARD_GEAR,
  rodent: { 3: SEAL_CARD_GEAR, 6: SEAL_CARD_GEAR },
  termite: { 3: ['backpack_sprayer', 'nitrile_gloves_14'], 4: ['foam_drill_kit'], 5: ['bg_sprayer', 'nitrile_gloves_14'] },
};

/** A visit's gear for its Brief: all of it on a cockroach visit with no card (owner 2026-12-27), and on every other what has steps to open, ON_BRIEF and the gloves its products need (owner 2026-12-28); the rest is on Truck. What a step card lists is left out (CARD_GEAR, and a lawn or tree & shrub card's own by its month). */
async function gearForCard({ facts, procedure, products, conn = db }) {
  const roach = procedure?.programKey === 'cockroach';
  const gear = await gearForVisit({ facts: roach ? { ...facts, protocolVisit: `cockroach/${procedure.visitNumber}` } : facts, products, conn });
  if (!gear) return null;
  const shown = withGearPhotos(withLawnRig(gear));
  const pictured = new Set([...ON_BRIEF, ...products.map(({ product }) => labelGloves(product))]);
  const onCard = (procedure?.lawn && Object.keys(procedure.lawn.gear)) || procedure?.treeShrub?.gear || CARD_GEAR[procedure?.programKey]?.[procedure.visitNumber] || [];
  return shown.filter(({ key, steps }) => ((roach && !onCard.length) || steps || pictured.has(key)) && !onCard.includes(key));
}

module.exports = { gearFor, gearForCard, gearForVisit, gearPhotos, withGearPhotos, withLawnRig, GEAR, VISIT_GEAR, FLEA_CARD_GEAR, BEE_WASP_CARD_GEAR, WDO_CARD_GEAR, ASSESSMENT_CARD_GEAR, PLUGGING_CARD_GEAR, SOIL_TEST_CARD_GEAR, MOSQUITO_CARD_GEAR, BED_BUG_CARD_GEAR, ROACH_CARD_GEAR, LAWN_CARD_GEAR, BAIT_CARD_GEAR, SEAL_CARD_GEAR };
