/**
 * The mix calculator's rates by target, Low / Medium / High (owner 2026-12-26). Written as the owner's sheet has them,
 * in a 4 gal FlowZone, and kept per 1,000 sq ft. A dash (null) is a setting the target does not have; one setting means no slider.
 * It starts on medium where the target has one (owner 2026-12-26), unless its line says `start`. `warn` is said first, in red; a target
 * with no rate of its own (`never`) has only that.
 */
const LABELS = ['Low', 'Medium', 'High'];
const LAWN = { serviceLines: ['lawn'], basis: 'per_1000' };
const FOUR_GAL_SQFT = { 2: 2000, 1.5: 2667 };
const slug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/_$/, '');
const round = (value) => Number(value.toFixed(4));

// One target: `shape` is its unit, water and lines; `rates` are per 1,000 sq ft.
function target(siteLabel, rates, { highNote, start, ...shape }) {
  const steps = rates.map((rate, i) => rate && { label: LABELS[i], rate, ...(i === 2 && highNote && { note: highNote }) }).filter(Boolean);
  const only = steps.length === 1;
  const begin = steps.find(({ label }) => label === (start || 'Medium')) || steps[0];
  return { site: slug(siteLabel), siteLabel, ...shape, rateMin: steps[0].rate, defaultRate: begin.rate, rateMax: steps[steps.length - 1].rate,
    ...(only ? { note: [steps[0].note, shape.note].filter(Boolean).join(' ') || undefined } : { steps }) };
}
const each = (names, rates, shape) => names.map((name) => target(name, rates, shape));
const inFlowZone = (names, amounts, shape) => each(names, amounts.map((amount) => amount && round((amount / FOUR_GAL_SQFT[shape.carrierGalPer1000]) * 1000)), shape);

const never = (names, serviceLines, warn) => names.map((siteLabel) => ({ site: slug(siteLabel), siteLabel, serviceLines, basis: 'direct', unit: '', warn }));

const PRODIAMINE = { ...LAWN, unit: 'g', carrierGalPer1000: 2, way: 'lawn', note: 'Before the weeds come up only. At most 23.5 g per 1,000 sq ft a year, all prodiamine together.' };
const ADVION = { ...LAWN, unit: 'lb', start: 'Low', highNote: 'This is the whole year\'s Advion for this lawn.', note: 'Not for fire, carpenter, harvester or Pharaoh ants. At most 4.6 lb per 1,000 sq ft a year. A bag named Granular Bait has other rates.' };
const DEMAND = { serviceLines: ['pest'], basis: 'per_1000', unit: 'fl oz', carrierGalPer1000: 1.5, highNote: 'Heavy infestations only.', note: 'Around the home, never on the lawn. At most 1.2 fl oz per 1,000 sq ft a year.' };
const TALSTAR_HOME = { serviceLines: ['pest'], basis: 'per_1000', unit: 'fl oz', carrierGalPer1000: 1.5 };
const TALSTAR_LAWN = { ...LAWN, unit: 'fl oz', carrierGalPer1000: 2 };
// Label p.10: from a backpack, at most 0.62 fl oz in a gallon, so spots take 5 gal per 1,000 sq ft; a rig sprays the lawn at 2.
const STROBE = { ...LAWN, unit: 'fl oz', carrierGalPer1000: 2, spotGalPer1000: 5, note: 'At most 23.75 fl oz per 1,000 sq ft a year.' };
const lawnOf = (names) => names.map((name) => `${name}, lawn`);
const outside = (names) => names.map((name) => `${name}, outside`);

const BIFENTHRIN_HOME = [
  ...each(outside(['Cockroaches', 'Spiders', 'Earwigs', 'Centipedes', 'Millipedes', 'Silverfish', 'Crickets', 'Scorpions', 'Springtails']), [0.33, 0.5, 1], TALSTAR_HOME),
  ...each(outside(['Ants and carpenter ants']), [0.5, 0.75, 1], { ...TALSTAR_HOME, note: 'Use the label\'s water for the surface.' }),
];
// Bifen I/T and Crosscheck on the lawn: Talstar P's rates, with their own for fire ants. Crosscheck is not for chinch bugs: Arena, then
// Dylox 420 SL (owner 2027-01-01).
const bifenthrinLawn = (fireAnts, shape, highest = ['Chinch bugs', 'Mole crickets', 'Ants', 'Ticks']) => [
  ...inFlowZone(lawnOf(['Armyworms', 'Sod webworms', 'Cutworms']), [0.36, 0.44, 0.5], shape),
  ...inFlowZone(lawnOf(['Adult fleas', 'Crickets', 'Mites']), [0.5, 0.75, 1], shape),
  ...inFlowZone(lawnOf(highest), [1, 1.5, 2], shape),
  ...inFlowZone(lawnOf(['Fire ants']), fireAnts, shape),
];
// EPA 10404-120, 2025-09-15: 1 fl oz per 1,000 sq ft (44 fl oz an acre) is a year's, all bifenthrin together.
const ALL_BIFENTHRIN = 'At most 1 fl oz per 1,000 sq ft a year, all bifenthrin together.';
// Fire ants on the lawn are mounds only, never the whole lawn: 1 fl oz a mound, in 1 gal up to 12 in across and in 2 gal above (owner 2027-01-01).
const mound = (size, perGallon, water) => each([`Fire ant mounds, ${size}`], [null, null, perGallon], { serviceLines: ['lawn'], basis: 'per_gallon', unit: 'fl oz', way: 'spots', rateText: `1 fl oz in ${water} on each mound`, note: ALL_BIFENTHRIN });
const CROSSCHECK = [
  ...bifenthrinLawn([1.2, 1.6, 2], { ...TALSTAR_LAWN, note: ALL_BIFENTHRIN }, ['Mole crickets', 'Ants', 'Ticks']).filter(({ site }) => site !== 'fire_ants_lawn'),
  ...mound('up to 12 in', 1, '1 gal'), ...mound('over 12 in', 0.5, '2 gal'),
];
const CYZMIC = { ...DEMAND, note: `${DEMAND.note} Demand CS counts too.` };
const SCION = { ...DEMAND, note: 'Around the home, never on the lawn.' };

// Halosulfuron, 75%: SedgeHammer, Halo and Empero. 0.32 fl oz a gallon is 1.28 fl oz in 4 gal; 2 teaspoons is 8.
const HALOSULFURON = { ...LAWN, unit: 'g', carrierGalPer1000: 2 };
const halosulfuron = (kyllinga) => [
  ...inFlowZone(['Nutsedge spots', kyllinga], [null, null, 1.8], { ...HALOSULFURON, way: 'spots', note: 'Add nonionic surfactant, 2 teaspoons a gallon.' }),
  ...inFlowZone(['Nutsedge, whole lawn'], [0.87, 1.3, 1.73], { ...HALOSULFURON, way: 'lawn', note: 'Add nonionic surfactant, 0.32 fl oz a gallon.' }),
];
const HOME_LAWN = { ...LAWN, unit: 'fl oz', carrierGalPer1000: 2 };
const STONEWALL = { ...HOME_LAWN, way: 'lawn', note: 'Before the weeds come up only. At most 1.1 fl oz per 1,000 sq ft a year.' };
const stonewall = [...inFlowZone(['Crabgrass', 'Annual bluegrass (Poa annua)'], [0.74, 1.1, 1.46], STONEWALL), ...inFlowZone(['Goosegrass'], [0.97, 1.1, 1.46], STONEWALL)];
const DISMISS = { ...HOME_LAWN, warn: 'Not on coarse sand with under 1% organic matter.' };
// Celsius (EPA 101563-141) goes on weed spots: the label's gallon per 1,000 sq ft alone, 2 gal in the Certainty mix (owner 2026-12-28).
const CELSIUS = { ...LAWN, unit: 'oz', way: 'spots', highNote: 'After high, only one low Celsius spray is left this year.' };
// Velista (EPA 100-1534) in grams: 0.5 to 0.7 oz for large patch and fairy ring, 0.3 to 0.5 oz for the rest (owner 2026-12-28).
const VELISTA = { ...LAWN, unit: 'g', carrierGalPer1000: 2, start: 'Low', note: 'At most 62 g per 1,000 sq ft a year.' };
// Three rates that were wrong on file (owner 2026-12-28, "fix the wrong rates"), under each name the catalog has for the product.
// Primo Maxx (EPA 100-937), Table 1, St. Augustinegrass on a home lawn; Texas Common is the low rate.
const PRIMO = each(['St. Augustine lawn'], [0.1, 0.125, 0.15], { ...HOME_LAWN, way: 'lawn', start: 'Low', note: 'St. Augustine only: other grasses have their own label rates. Texas Common takes the low rate. At most 7 fl oz per 1,000 sq ft a year.' });
// Chelated Iron Plus 12-0-0 (LESCO label 510979), lawns: 6 to 9 oz in 3 to 5 gal of water.
const IRON_PLUS = each(['Lawn color'], [6, 7.5, 9], { ...LAWN, unit: 'fl oz', carrierGalPer1000: 3, way: 'lawn', start: 'Low', note: 'Use 3 to 5 gal of water per 1,000 sq ft. No watering for 24 hours after.' });
// Dimension 0.21% 18-0-10 (EPA 10404-87), Coastal South, high-cut turf.
const DIMENSION_BAG = { ...LAWN, unit: 'lb', note: 'At most 16.38 lb per 1,000 sq ft a year.' };
const MEDALLION = { ...HOME_LAWN, note: 'At most 6 fl oz per 1,000 sq ft a year.' };
const SOUTHERN = { ...HOME_LAWN, note: 'At most 2 whole-lawn sprays a year.' };

// mL per 1,000 sq ft; the label's year is 20 fl oz an acre, which is one high spray.
const XTRA = { ...LAWN, unit: 'mL', carrierGalPer1000: 2, highNote: 'This is the whole year\'s Acelepryn Xtra for this lawn.' };
const DRY_AFTER = { ...XTRA, note: 'No watering for 24 hours after.' };

const PER_GALLON = { basis: 'per_gallon', unit: 'fl oz' };
const inFourGallons = (names, amounts, shape) => each(names, amounts.map((amount) => amount && round(amount / 4)), { ...PER_GALLON, ...shape });
const SHRUBS = { serviceLines: ['tree_shrub'] };
const OIL = { ...SHRUBS, warn: 'Stop at 90°F. Not on plants short of water.' };
const oil = inFourGallons(['Scale and mites'], [5.1, 7.6, 10], OIL);
// Bora-Care is mixed by parts, so its share of the finished gallon.
const boraCare = (names, water, note) => each(names, [null, null, round(1 / (water + 1))], { serviceLines: ['termite'], basis: 'per_gallon', unit: 'gal', rateText: `1 part to ${water} of water`, note });
const gel = (name, spots) => ({ ...target(name, [null, null, 0.5], { serviceLines: ['pest'], basis: 'direct', unit: 'g a spot', rateText: spots }) });
// EPA 89459-119, 2026-02-04, p.5: maintenance, clean-out and severe. Light pantry beetles start at the clean-out rate.
const GENTROL_COMPLETE = { ...PER_GALLON, sprayer: '1', serviceLines: ['pest'], note: 'Indoors only. Wait 21 days before spraying it again. Add it to the tank last. Never bait where you sprayed it.' };
const T_STORM = { ...HOME_LAWN, note: 'Wait 14 days before spraying it again, at most 4 times a year.' };

// Seventeen products that had no label rate here (owner 2026-12-28), each read from its own label.
const FEED = { ...LAWN, unit: 'lb' };
const POLYPLUS_BAG = { ...FEED, start: 'Low', highNote: 'This is 1 lb of nitrogen, the most at one time.', note: 'Water it in soon after.' };
const POLYPLUS = each(['Lawn'], [2.1, 3.1, 4.17], POLYPLUS_BAG);
const HERITAGE_G = 'At most 37 lb per 1,000 sq ft a year.';
// 0.43% prodiamine (EPA 10404-89), the St. Augustine footnote: 175 to 233 lb an acre first, 349 a calendar year.
const PREVENT = 'Before the weeds come up only. It needs 1/2 inch of water within 14 days.';
const STONEWALL_43 = each(['Weed prevention'], [4.02, null, 5.34], { ...FEED, start: 'Low', note: `${PREVENT} At most 8.01 lb per 1,000 sq ft a year, counting all prodiamine.` });
// 0.37% (EPA 10404-114): 3.1 to 9.3 lb. The high step stops at 1 lb of nitrogen.
const STONEWALL_37 = each(['Weed prevention'], [3.1, 4.04, 5.5], { ...FEED, highNote: 'This is 1 lb of nitrogen, the most at one time.', note: `${PREVENT} At most 9.3 lb per 1,000 sq ft a year, counting all prodiamine.` });
const TOPCHOICE = { ...FEED, warn: 'Certified applicator only. Not within 60 ft of salt or tidal water or 15 ft of fresh water. Not within 500 ft of scrub jays or sand skinks.', note: 'Once a year. By itself, and water it in after.' };
const XONERATE = { ...LAWN, unit: 'fl oz', carrierGalPer1000: 2, start: 'Low', warn: 'Not on St. Augustine above 90°F. Not on soil above pH 7.4. Not within 50 ft of a well or water.' };
const TWICE = 'At most 2 sprays a year. Water it in within 24 hours, 0.1 to 0.2 inch.';
const YARD_BAIT = { serviceLines: ['lawn', 'pest'], basis: 'per_1000', unit: 'lb', note: 'On dry ground, with no rain or watering for 24 hours. At most 4 times a year, 30 days apart.' };
const SPOT_BAIT = { serviceLines: ['lawn', 'pest'], basis: 'direct', note: 'Around the mound, not on top.' };
const DUST = { serviceLines: ['pest'], basis: 'per_1000', unit: 'lb' };
const MAXFORCE = { ...SPOT_BAIT, serviceLines: ['pest'] };

// Arena (EPA 59639-152) in the program's 4 gal: chinch bugs start on low, grubs take the top of the label's rate (owner 2027-01-01).
const ARENA = { ...LAWN, unit: 'g', carrierGalPer1000: 4, way: 'spots', start: 'Low', note: 'Once a year on each lawn, chinch bugs and grubs together.' };
module.exports = {
  'Arena 50 WDG': [...each(['Chinch bugs'], [6.2, 7.3, 8.3], ARENA), ...each(['Grubs'], [null, null, 8.3], ARENA)],
  'Cyzmic CS': [
    ...each(['Ants', 'Earwigs'], [0.2, 0.4, null], CYZMIC),
    ...each(['Cockroaches', 'Spiders', 'Crickets'], [0.2, 0.4, 0.8], CYZMIC),
    ...each(['Fleas outdoors'], [null, 0.4, null], CYZMIC),
    ...each(['Scorpions'], [null, null, 0.8], CYZMIC),
  ],
  'Scion Insecticide': [...inFlowZone(['Ants'], [0.43, 0.88, null], SCION), ...inFlowZone(['Cockroaches', 'Spiders'], [0.43, 0.88, 1.73], SCION)],
  // The house bifenthrin (EPA 10404-120). Around the home and for mosquitoes it keeps the catalog's own mix.
  'LESCO Crosscheck Plus': CROSSCHECK,
  'Bifen I/T': [...BIFENTHRIN_HOME, ...bifenthrinLawn([null, null, 2], TALSTAR_LAWN)],
  'Sedgehammer Halosulfuron-methyl 75% Post Emergent Soluble Herbicide': halosulfuron('Kyllinga spots'),
  'Halo 75WDG Select': halosulfuron('Kyllinga spots, slows it only'),
  'Empero Herbicide': halosulfuron('Kyllinga spots, slows it only'),
  'Sedgehammer Plus Halosulfuron-Methyl 5% Post Emergent Soluble Herbicide': each(['Nutsedge'], [null, null, 13.5], { ...LAWN, unit: 'g', carrierGalPer1000: 1, note: 'The surfactant is already in it.' }),
  'Torocity Herbicide': [
    ...each(['Weed spots on grass the label lists'], [null, null, 0.083], { ...LAWN, unit: 'fl oz', carrierGalPer1000: 1, way: 'spots', warn: 'Spots only.' }),
  ],
  'Drive XLR8 Herbicide Crabgrass Killer': inFlowZone(['Crabgrass'], [null, null, 2.9], { ...HOME_LAWN, note: 'Add methylated seed oil, 0.55 fl oz per 1,000 sq ft. One spray at this rate is the whole year.' }),
  'LESCO Three-Way Selective Herbicide': inFlowZone(['Broadleaf weeds'], [2.2, 2.6, 3], { ...HOME_LAWN, note: 'At most 2 whole-lawn sprays a year.', warn: 'Stop at 90°F.' }),
  'LESCO Stonewall 4FL Prodiamine 40.7% Pre-Emergent Liquid Herbicide': stonewall,
  'LESCO Stonewall 4L Herbicide': stonewall,
  'SpeedZone Southern': inFlowZone(['Broadleaf weeds'], [1.4, 2.2, 3], SOUTHERN),
  'Dismiss NXT': [
    ...inFlowZone(['Yellow nutsedge', 'Kyllinga', 'Young goosegrass', 'Clover and dandelion'], [0.46, 0.57, 0.68], DISMISS),
    ...inFlowZone(['Dollarweed, spurge and Florida pusley'], [0.47, 0.57, 0.68], DISMISS),
    ...each(['Purple nutsedge, first spray'], [null, null, 0.23], { ...DISMISS, note: 'Spray it again in 35 days, once it is growing back.' }), // 10, then 5 fl oz an acre
    ...each(['Purple nutsedge, second spray'], [null, null, 0.115], { ...DISMISS, note: '35 days after the first, once it is growing back.' }),
  ],
  'Dismiss 64 oz': each(['Kyllinga and sedge spots'], [0.18, 0.2275, 0.275], { ...DISMISS, way: 'spots', start: 'Low' }),
  'Celsius WG': [
    ...each(['Weed spots, Celsius alone'], [0.057, 0.085, 0.113], { ...CELSIUS, carrierGalPer1000: 1 }),
    ...each(['Weed spots, mixed with Certainty'], [0.057, 0.085, 0.113], { ...CELSIUS, carrierGalPer1000: 2 }),
  ],
  // EPA 100-1489, lawns: 2 to 4 fl oz an acre is the caterpillar rate only.
  'Acelepryn Insecticide': each(['Caterpillars (armyworms, cutworms, sod webworms)'], [0.046, 0.069, 0.092], { ...HOME_LAWN, start: 'Low', note: 'For caterpillars only. Grubs and chinch bugs take more: check the label.' }),
  Velista: [
    ...each(['Large patch', 'Fairy ring'], [14.2, 17, 19.8], VELISTA),
    ...each(['Brown patch', 'Dollar spot', 'Leaf spot', 'Anthracnose'], [8.5, 11.3, 14.2], VELISTA),
  ],
  'Primo Maxx': PRIMO,
  'Primo Maxx Plant Growth Regulator for Turf': PRIMO,
  'LESCO Chelated Iron Plus': IRON_PLUS,
  'LESCO 12-0-0 Chelated Iron Plus': IRON_PLUS,
  'LESCO Dimension 0.21% 18-0-10 50% PolyPlus OPTI45 MOP Pre-Emergent Plus Fertilizer': [
    ...each(['Before crabgrass comes up'], [4.04, null, null], DIMENSION_BAG),
    ...each(['Crabgrass just coming up'], [null, null, 5.46], DIMENSION_BAG),
  ],
  'Medallion SC': [
    ...inFlowZone(['Brown patch, every 7 days'], [1.5, 1.75, 2], MEDALLION),
    ...inFlowZone(['Brown patch, every 14 days', 'Summer patch'], [null, null, 4], MEDALLION),
    ...inFlowZone(['Gray leaf spot', 'Anthracnose', 'Leaf spot'], [2, 3, 4], MEDALLION),
    ...never(['Large patch'], ['lawn'], 'Large patch is not on this label. Use another product.'),
  ],
  'Torque SC': never(['Home lawns'], ['lawn'], 'Golf courses only. Not on home lawns.'),
  // EPA 432-941 and 53883-377 (owner 2026-12-30)
  'Prograss EC 180': never(['Home lawns'], ['lawn'], 'Not for home lawns.'),
  'Quali-Pro 2-D': never(['Home lawns'], ['lawn'], 'Not for home lawns.'),
  'LESCO T-Storm Flowable Thiophanate-Methyl 46.2 Systemic Liquid Fungicide': [
    ...each(['Large brown patch', 'Zoysia patch', 'Dollar spot', 'Anthracnose on the leaves'], [null, null, 1.75], T_STORM),
    ...never(['Gray leaf spot', 'Take-all patch', 'Summer patch'], ['lawn'], 'Not on home lawns for this disease. Use another product.'),
  ],
  'Pillar G Intrinsic': each(['Lawn'], [null, null, 3], { ...LAWN, unit: 'lb', note: 'At most 15 lb per 1,000 sq ft a year.' }),
  'Acelepryn Xtra': [
    ...inFlowZone(['White grubs'], [13.6, 20.4, 27.1], { ...XTRA, note: 'Water it in within 24 hours.' }),
    ...inFlowZone(['Armyworms', 'Sod webworms', 'Cutworms'], [5.5, 16.3, 27.1], DRY_AFTER),
    ...inFlowZone(['Chinch bugs'], [13.6, 20.4, 27.1], XTRA),
  ],
  'Advion Fire Ant Bait': [
    ...each(['Fire ants, one mound'], [null, null, 4], { serviceLines: ['lawn', 'pest'], basis: 'direct', unit: 'level tablespoons', rateText: '1/2 oz a mound', note: 'Around the mound, not on top.' }),
    ...each(['Fire ants, whole yard'], [null, null, 0.0344], { serviceLines: ['lawn', 'pest'], basis: 'per_1000', unit: 'lb', rateText: '1.5 lb an acre', note: 'At most 6 lb an acre a year.' }),
  ],
  'Advion Cockroach Gel Bait': [gel('German roaches', '1 to 3 spots per 10 ft, 3 to 5 if heavy'), gel('American roaches', '1 to 3 spots per 10 ft, 3 to 5 if heavy')],
  'Gentrol Complete EC3': [
    ...each(['German roaches', 'Bed bugs', 'Crickets', 'Silverfish', 'Earwigs'], [1.3, 2.6, 5.2], GENTROL_COMPLETE),
    ...each(['Ants'], [1.3, 2.6, 5.2], { ...GENTROL_COMPLETE, warn: 'Not for fire, Pharaoh or harvester ants.' }),
    ...each(['Spiders'], [1.3, 2.6, 5.2], { ...GENTROL_COMPLETE, warn: 'Not for black widow or brown recluse spiders.' }),
    ...each(['Pantry and carpet beetles'], [null, 2.6, 5.2], GENTROL_COMPLETE),
  ],
  // The regular one, 9% (EPA 2724-351): one rate whatever the infestation (owner 2026-12-26). The one on roach visits (owner 2026-12-27).
  'Gentrol IGR': each(['German roaches'], [null, null, 1], { ...PER_GALLON, sprayer: '1', serviceLines: ['pest'], note: '1 gallon covers 1,500 sq ft. Use the mix within 48 hours.' }),
  'Vendetta Plus': [
    { ...gel('German roaches, inside', '4 to 6 spots per 100 sq ft, 12 to 24 if heavy'), unit: 'g a spot', rateMin: 0.25, defaultRate: 0.25, steps: [{ label: 'Low', rate: 0.25 }, { label: 'High', rate: 0.5 }] },
    ...never(['American roaches'], ['pest'], 'Not for American roaches. Use another product.'),
  ],
  'Azatin O Biological Insecticide': inFourGallons(['Whiteflies', 'Thrips', 'Aphids'], [0.16, 0.4, 0.64], SHRUBS),
  'SuffOil-X Spray Oil Emulsion': oil,
  'TriTek Spray Oil Emulsion (OMRI)': oil,
  'Termidor SC': each(['Termites'], [0.8, 1.2, 1.6], { ...PER_GALLON, serviceLines: ['termite'], start: 'Low', note: 'Medium and high are for severe termites or hard soil only, where the label allows them for that treatment.' }),
  'Bora-Care': [
    ...boraCare(['Subterranean and Formosan termites, spray'], 1),
    ...boraCare(['New construction'], 1, 'Florida has more rules when this is the only termite treatment.'),
    ...boraCare(['Wall voids you cannot reach, foam or mist'], 2),
    ...boraCare(['Drywood termites, foam or mist'], 1, '2 parts water to 1 also works.'),
    ...boraCare(['Drywood termites, prevention'], 5),
  ],
  'Prodiamine 65 WDG': [
    ...inFlowZone(['Crabgrass'], [15.9, 22.7, 31.1], PRODIAMINE),
    ...inFlowZone(['Goosegrass'], [21, 22.7, 31.1], PRODIAMINE),
    ...inFlowZone(['Annual bluegrass (Poa annua)', 'Prostrate spurge', 'Florida pusley', 'Chickweed', 'Yellow woodsorrel from seed'], [15.9, 22.7, 31.1], PRODIAMINE),
  ],
  'Advion Insect Granule': [
    ...each(['Mole crickets', 'Tawny crazy ants', 'Other nuisance ants', 'House crickets', 'Field crickets', 'Earwigs', 'Silverfish'], [1.15, 2.3, 4.6], ADVION),
    ...each(['Cockroaches'], [2.3, 3.45, 4.6], ADVION),
  ],
  'Demand CS': [
    ...each(['Ants'], [0.2, 0.4, null], DEMAND),
    ...each(['Cockroaches', 'Spiders', 'Crickets', 'Ticks'], [0.2, 0.4, 0.8], DEMAND),
    ...each(['Earwigs', 'Silverfish', 'Centipedes', 'Millipedes', 'Sowbugs'], [0.2, 0.4, null], DEMAND),
    ...each(['Pillbugs', 'Scorpions'], [null, null, 0.8], DEMAND),
    ...each(['Fleas outdoors'], [null, 0.4, null], DEMAND),
    ...each(['Flies'], [0.2, 0.4, 0.8], DEMAND),
  ],
  'Talstar P': [
    ...BIFENTHRIN_HOME,
    ...inFlowZone(lawnOf(['Armyworms', 'Sod webworms', 'Cutworms']), [0.36, 0.44, 0.5], TALSTAR_LAWN),
    ...inFlowZone(lawnOf(['Adult fleas', 'Adult billbugs', 'Crickets', 'Mites']), [0.5, 0.75, 1], TALSTAR_LAWN),
    ...inFlowZone(lawnOf(['Chinch bugs', 'Mole crickets', 'Ants', 'Flea larvae', 'Ticks']), [1, 1.5, 2], TALSTAR_LAWN),
    ...inFlowZone(lawnOf(['Fire ants']), [1.2, 1.6, 2], TALSTAR_LAWN),
  ],
  'Quali-Pro Strobe Pro SC': [
    ...inFlowZone(['Brown patch, high-cut St. Augustine'], [1.5, 2.25, 3], { ...STROBE, note: `Every 14 days. ${STROBE.note}` }),
    ...inFlowZone(['Large patch', 'Zoysia patch', 'Gray leaf spot', 'Dollar spot', 'Fairy ring', 'Anthracnose', 'Rust', 'Southern blight', 'Summer patch', 'Leaf spot'], [3, 4.5, 6], STROBE),
    ...inFlowZone(['Pythium blight', 'Pythium root rot'], [null, null, 6], { ...STROBE, note: `Before the disease shows only. ${STROBE.note}` }),
    ...inFlowZone(['Take-all patch'], [null, null, 6], { ...STROBE, note: `Not take-all root rot. ${STROBE.note}` }),
    ...inFlowZone(['Spring dead spot', 'Necrotic ring spot'], [null, null, 6], STROBE),
  ],
  'LESCO CarbonPro-L w/ MobilEX Biostimulant Liquid Soil Amendment': [
    ...each(['Lawn, first time'], [null, null, 2], HOME_LAWN),
    ...each(['Lawn, monthly after that'], [null, null, 1], { ...HOME_LAWN, note: 'Or with each feeding.' }),
  ],
  // The label allows other warm-season grasses; Waves uses it on Bermuda only (config/grass-notes.js, and the catalog's excluded_turf_species).
  'Anuew EZ Plant Growth Regulator': each(['Bermuda lawn only'], [0.4, 0.8, 1.2], { ...HOME_LAWN, way: 'lawn', start: 'Low', note: 'Wait at least 7 days before spraying it again. No watering for 4 hours after. At most 56.1 fl oz per 1,000 sq ft a year.' }),
  'Hydretain Liquid': [
    ...each(['Lawn, first time or every 3 months'], [null, null, 9], { ...HOME_LAWN, carrierGalPer1000: 1, note: 'Water it in, 1/4 to 1/2 inch.' }),
    ...each(['Lawn, monthly after that'], [null, null, 3], { ...HOME_LAWN, carrierGalPer1000: 1, note: 'Water it in, 1/4 to 1/2 inch.' }),
  ],
  'LESCO Moisture Manager': [
    ...each(['Lawn, first time or every 3 months'], [null, null, 9], { ...HOME_LAWN, note: 'Water it in within 1 hour, at least 1/10 inch, and again within 24 hours.' }),
    ...each(['Lawn, monthly after that'], [null, null, 3], { ...HOME_LAWN, note: 'Water it in within 1 hour, at least 1/10 inch, and again within 24 hours.' }),
  ],
  'Heritage G': [
    ...each(['Large patch', 'Brown patch', 'Gray leaf spot'], [2, 3, 4], { ...FEED, note: `Every 14 to 28 days. ${HERITAGE_G}` }),
    ...each(['Take-all patch'], [2, 3, 4], { ...FEED, note: `Every 28 days. ${HERITAGE_G}` }),
    ...each(['Fairy ring'], [null, null, 4], { ...FEED, note: `Every 28 days. Water it in within 24 hours, 1/2 inch. ${HERITAGE_G}` }),
  ],
  'Topchoice Granular Insecticide': each(['Fire ants'], [null, null, 2], TOPCHOICE),
  'LESCO Stonewall 0-0-7': STONEWALL_43,
  'LESCO Stonewall 0.43% 15-0-15 50% PolyPlus OPTI45 Pre-Emergent Plus Fertilizer': STONEWALL_43,
  'LESCO Stonewall 0.37% 18-0-10': STONEWALL_37,
  'LESCO 24-0-11 with PolyPlus OPTI': POLYPLUS,
  // The same nitrogen, and the same printed setting for 1 lb of it (4.16 lb).
  'LESCO 24-0-10 75% PolyPlus OPTI45 Spar-TECH 10% Cl MOP Turfgrass Granular Fertilizer 50 lb. Bag': each(['Lawn'], [2.1, 3.1, 4.16], POLYPLUS_BAG),
  // EPA 101563-365: 9 to 14.5 fl oz an acre, twice a year.
  'Xonerate 2SC Herbicide': [
    ...each(['Annual bluegrass (Poa annua)', 'Annual broadleaf weeds'], [0.207, 0.27, 0.332], { ...XONERATE, note: `Spray it again in 14 to 21 days. ${TWICE}` }),
    ...each(['Tropical signalgrass'], [0.207, 0.27, 0.332], { ...XONERATE, note: `Spray it again in 14 days. ${TWICE}` }),
    ...each(['Crabgrass in St. Augustine'], [0.207, null, null], { ...XONERATE, note: `In a tank mix only, and not for India crabgrass. Spray it again in 21 days. ${TWICE}` }),
  ],
  // EPA 2724-496
  'Extinguish Plus': [
    ...each(['Fire ants, one mound'], [2, null, 5], { ...SPOT_BAIT, unit: 'level tablespoons' }),
    ...each(['Fire ants, whole yard'], [null, null, 0.0344], { ...YARD_BAIT, rateText: '1.5 lb an acre' }),
    ...each(['Big-headed and Argentine ants, whole yard'], [0.023, 0.0344, 0.0459], { ...YARD_BAIT, note: `1 to 2 lb an acre. ${YARD_BAIT.note}` }),
  ],
  // EPA 101563-45
  'Maxforce Complete Granular Insect Bait': [
    ...each(['Around the home, a 1 to 2 ft band'], [null, null, 0.5], { ...MAXFORCE, unit: 'oz', rateText: '1 tablespoon per 25 ft', note: 'No rain for 24 hours. On a patio, porch or drive, in the cracks only.' }),
    ...each(['Whole yard'], [null, null, 0.0344], { ...YARD_BAIT, rateText: '1.5 lb an acre' }),
    ...each(['Ants, one mound'], [null, null, 1], { ...MAXFORCE, serviceLines: ['lawn', 'pest'], unit: 'oz', rateText: '2 tablespoons a mound' }),
    ...each(['Bait station'], [1, 2, 3], { ...MAXFORCE, unit: 'oz', start: 'Low', note: 'A station every 20 to 30 ft.' }),
    ...each(['Cracks inside'], [null, null, 0.5], { ...MAXFORCE, unit: 'oz', rateText: 'up to 1 tablespoon a crack', note: 'Only where children and pets cannot reach.' }),
    ...each(['Attic or crawl space'], [null, null, 0.3125], { ...DUST, rateText: '1/2 oz per 100 sq ft', note: 'Only where children and pets cannot reach.' }),
  ],
  // EPA 73079-12
  'CimeXa Insecticide Dust': [
    ...each(['Cracks, bed frames and edges'], [null, null, 1.25], { ...DUST, rateText: '2 oz per 100 sq ft', note: 'A light film. Never in electrical boxes.' }),
    ...each(['Wall void'], [null, null, 0.25], { ...MAXFORCE, unit: 'oz', rateText: '1/4 oz a void', note: 'Never in electrical boxes.' }),
    ...each(['Attic or crawl space'], [null, null, 1], DUST),
    ...each(['Drywood termites, prevention'], [null, null, 1], { ...DUST, serviceLines: ['termite'], note: 'Attics, crawl spaces and voids, onto the wood.' }),
  ],
  // EPA 53883-283
  'D-Fense Dust': [
    ...each(['Cracks, voids and attics'], [null, null, 0.5], { ...DUST, note: 'A thin layer. Never spread over floors or carpet in a home.' }),
    ...each(['Fire ants, one mound'], [null, null, 1], { ...SPOT_BAIT, unit: 'tablespoon', rateText: '1/2 oz a mound', note: 'Over the mound. Do not water it in.' }),
  ],
  // LESCO label 510513
  'LESCO 0-0-16 Palm & Tropical Ornamental Fertilizer (#510513)': [
    ...each(['Beds'], [1, 1.25, 1.5], { ...SHRUBS, basis: 'per_100_bed', unit: 'lb', start: 'Low', note: 'Up to 4 times a year. Water it in soon after.' }),
    ...each(['Trees and large shrubs'], [0.5, 0.75, 1], { ...SHRUBS, basis: 'per_dbh_in', unit: 'lb', start: 'Low', note: 'Twice a year. Spread it under the leaves, off the trunk.' }),
    ...never(['Palms'], ['tree_shrub'], 'Use the palm size chart, not the trunk.'),
  ],
};
