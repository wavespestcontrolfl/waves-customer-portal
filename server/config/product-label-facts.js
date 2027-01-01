'use strict';

// What each sprayed product's own label says about sharing a tank, and what it works on (owner 2026-12-30: "we need to look at all
// inventory products"). Read from the EPA copy of each label, by its EPA number. A product that is not here says nothing we can go by,
// so its pairs stay "No rule". What the office writes on Services, Mixing, Safety comes first (services/label-mix.js).
//
//   sites      where the label lets it go: turf, ornamental, structure
//   mixes      what its label lets into its tank: any, or the kinds named (insecticide, adulticide, herbicide, fungicide)
//   surfactant, fertilizer   'ok', 'no silicone', 'nonionic', or the condition the label sets
//   never      { an active ingredient: why }     careful   { an active ingredient, 'ec' (an emulsifiable concentrate) or 'any': why }
//   ec         an emulsifiable concentrate the catalog calls a liquid
//   worksOn, active   used only when the product's own field in the catalog is empty
//   noted      the catalog's note these facts already carry, word for word. Any other note keeps its Caution
//   sprayed    false for a bait the catalog does not call one
//
// A brand shown with its cheaper generic (approved-product-generics.js) carries only what both labels allow: Dismiss lets any product in,
// Sulfentrazone 4SC Select other herbicides.
const TURF = ['turf'];
const PLANTS = ['ornamental'];
const LAWN_AND_PLANTS = ['turf', 'ornamental'];
const HOME = ['structure'];
const EVERYWHERE = ['turf', 'ornamental', 'structure'];
const ANY = ['any'];
const BORATE = { borate: 'Label: never in a tank that held borate.' };
const PRIMO = { trinexapac: 'Label: the lawn can yellow when it is mixed with this, or sprayed within 7 days.' };
const ST_AUGUSTINE = { any: 'Label: St. Augustine can be more sensitive to Celsius in a mix.' };
const ONLY_IF_USED_BEFORE = 'Label: only if you have mixed these before without harm.';
const EC_BURN = { ec: 'Label: can burn plants when mixed with an emulsifiable concentrate (EC).' };
const ORGANOPHOSPHATE_OR_CARBAMATE = Object.fromEntries(['trichlorfon', 'acephate', 'malathion', 'chlorpyrifos', 'dimethoate', 'carbaryl']
  .map((active) => [active, 'Label: no organophosphate or carbamate within 7 days.']));
const NO_SILICONE = 'no silicone';
const NONIONIC = 'nonionic';
const TREE_PESTS = ['Whiteflies', 'Aphids', 'Mealybugs', 'Soft scales'];
const PRE_EMERGENT = ['Crabgrass', 'Goosegrass', 'Annual bluegrass'];

const FACTS = {
  // Inside and around the home.
  '91234-401': { name: 'Atticus Antapex WSG', sites: HOME, mixes: ['insecticide'] },
  '2724-351': { name: 'Gentrol IGR', sites: HOME, mixes: ['adulticide'] },
  '89459-119': { name: 'Gentrol Complete EC3', sites: HOME, mixes: ANY },
  '53883-335': { name: 'Tekko Pro IGR', sites: HOME, mixes: ['adulticide'] },
  '100-1066': { name: 'Demand CS', sites: EVERYWHERE, mixes: ANY, surfactant: 'ok',
    noted: 'Compatible with most insecticides and IGRs.' },
  '53883-389': { name: 'Cyzmic CS', sites: EVERYWHERE, mixes: ANY },
  '279-3612': { name: 'Scion Insecticide', sites: EVERYWHERE, mixes: ANY, surfactant: 'ok' },
  '1021-2574': { name: 'Onslaught FastCap', sites: HOME, mixes: ANY, never: { dichlorvos: 'Label: do not tank mix with dichlorvos.' } },
  '1021-2776': { name: 'MGK Crossfire', sites: HOME, mixes: ['insecticide'] },
  '101563-143': { name: 'Suspend Polyzone', sites: EVERYWHERE, mixes: ANY },
  '91234-243': { name: 'Adjourn SC', sites: EVERYWHERE, mixes: ANY },
  '10404-120': { name: 'LESCO Crosscheck Plus', sites: EVERYWHERE, mixes: ANY, surfactant: 'ok' },
  '91234-145': { name: 'Atticus Talak', active: 'Bifenthrin', sites: EVERYWHERE, mixes: ANY, surfactant: 'ok' },
  '53883-118': { name: 'Bifen I/T', sites: EVERYWHERE, mixes: ANY },
  '279-3206': { name: 'Talstar P', sites: EVERYWHERE, mixes: ANY, surfactant: 'ok' },
  '53883-279': { name: 'Taurus SC', sites: HOME, never: BORATE, worksOn: ['Big-headed ants', 'Carpenter ants', 'Termites', 'Cockroaches', 'Silverfish', 'Paper wasps'] },
  '93182-23': { name: 'Navigator SC', sites: HOME, never: BORATE,
    noted: 'Label: "DO NOT use in spray tanks with borate contaminants."' },
  '7969-210': { name: 'Termidor SC', sites: HOME, never: BORATE },
  '64405-1': { name: 'Bora-Care', sites: HOME },
  '2724-496': { name: 'Extinguish Plus', sprayed: false },
  '100-1498': { name: 'Advion Ant Bait Gel', worksOn: ['Ghost ants', 'White-footed ants', 'Big-headed ants', 'Argentine ants', 'Crazy ants', 'Carpenter ants', 'Rover ants'] },

  // Lawn: insects.
  '59639-152': { name: 'Arena 50 WDG', sites: LAWN_AND_PLANTS, mixes: ANY, surfactant: 'ok' },
  '432-1591': { name: 'Tetrino Insecticide', sites: TURF, mixes: ANY, fertilizer: 'ok', worksOn: ['Chinch bugs', 'White grubs', 'Armyworms', 'Sod webworms', 'Cutworms', 'Billbugs'] },
  '53883-480': { name: 'Suprado Insecticide', sites: TURF, mixes: ANY, worksOn: ['Southern chinch bugs', 'White grubs', 'Armyworms', 'Cutworms'] },
  '100-1489': { name: 'Acelepryn Insecticide', active: 'Chlorantraniliprole', sites: LAWN_AND_PLANTS, mixes: ANY, surfactant: 'ok', worksOn: ['Armyworms', 'Cutworms', 'White grubs', 'Billbugs'] },
  '91234-365': { name: 'Asenra Insecticide', sites: LAWN_AND_PLANTS, mixes: ANY, surfactant: 'ok' },
  '100-1680': { name: 'Acelepryn Xtra', sites: TURF, mixes: ANY },
  '2217-937': { name: 'Zylam', sites: LAWN_AND_PLANTS, mixes: ANY, surfactant: 'ok', worksOn: ['Mealybugs', 'Whiteflies', 'Aphids', 'Soft scales', 'Chinch bugs', 'White grubs'] },
  '100-1483': { name: 'Advion Insect Granule', worksOn: ['Mole crickets', 'Fire ants', 'Cockroaches', 'Crickets'] },
  '5481-643': { name: 'Dylox 420 SL', sites: TURF, worksOn: ['Chinch bugs', 'White grubs', 'Mole crickets', 'Sod webworms', 'Armyworms', 'Cutworms'] },
  '432-1308': { name: 'Dylox 6.2 G', worksOn: ['White grubs', 'Mole crickets', 'Sod webworms', 'Armyworms', 'Cutworms'] },

  // Lawn: weeds.
  '432-1507': { name: 'Celsius WG', sites: TURF, mixes: ANY, surfactant: 'ok', careful: ST_AUGUSTINE,
    noted: 'Requires NIS surfactant. Do NOT tank-mix with fertilizer.' },
  '59639-226': { name: 'Certainty Turf Herbicide', active: 'Sulfosulfuron', sites: TURF, mixes: ANY, surfactant: 'ok', worksOn: ['Yellow nutsedge', 'Purple nutsedge', 'Kyllinga', 'Annual sedges', 'Globe sedge'] },
  '91234-120': { name: 'Atticus Sertay', sites: TURF, mixes: ANY, surfactant: 'ok', worksOn: ['Yellow nutsedge', 'Purple nutsedge', 'Kyllinga', 'Annual sedges', 'Globe sedge'] },
  '279-3411': { name: 'Blindside Herbicide', active: 'Sulfentrazone + metsulfuron', sites: TURF, mixes: ANY, careful: PRIMO, worksOn: ['Doveweed', 'Dollarweed', 'Spurge', 'Yellow nutsedge', 'Purple nutsedge', 'Kyllinga'],
    noted: 'Not labeled for bahiagrass. Avoid applications over ornamental shrub and tree root zones.' },
  '89442-36': { name: 'Sulfentrazone 4SC Select', sites: TURF, mixes: ['herbicide'], fertilizer: 'ok' },
  '279-3295': { name: 'Dismiss 64 oz', active: 'Sulfentrazone', sites: TURF, mixes: ['herbicide'], fertilizer: 'ok', worksOn: ['Yellow nutsedge', 'Purple nutsedge', 'Kyllinga'] },
  '101563-315': { name: 'Dismiss NXT', sites: TURF, mixes: ANY },
  '62719-542': { name: 'Dimension 2EW', sites: LAWN_AND_PLANTS, mixes: ['herbicide'], surfactant: 'ok', fertilizer: 'ok', worksOn: [...PRE_EMERGENT, 'Spurge'] },
  '10404-114': { name: 'LESCO Stonewall 0.37% 18-0-10', worksOn: PRE_EMERGENT },
  // LESCO Stonewall 4FL (100-1139-10404) is the Barricade 4FL label: "may be tank mixed with certain other EPA-registered herbicides".
  '100-1139': { name: 'LESCO Stonewall 4FL', sites: LAWN_AND_PLANTS, mixes: ['herbicide'] },
  '10404-122': { name: 'LESCO Stonewall 4L Herbicide', sites: LAWN_AND_PLANTS, mixes: ['herbicide'] },
  '53883-429': { name: 'Prodiamine 65 WDG', sites: LAWN_AND_PLANTS, mixes: ['herbicide'], fertilizer: 'ok',
    noted: 'Can tank-mix with liquid fertilizer. Water in within 48h.' },
  '53883-379': { name: 'Quali-Pro Prodiamine 4L', sites: LAWN_AND_PLANTS, mixes: ['herbicide'] },
  '7969-272': { name: 'Drive XLR8', sites: TURF, mixes: ['herbicide'] },
  '91234-75': { name: 'Torocity Herbicide', sites: TURF, mixes: ['herbicide'], never: ORGANOPHOSPHATE_OR_CARBAMATE,
    noted: 'No organophosphate or carbamate insecticide within 7 days.' },
  '101563-365': { name: 'Xonerate 2SC Herbicide', sites: TURF, mixes: ['herbicide'] },
  '100-1658': { name: 'Recognition', sites: TURF, mixes: ['herbicide'], surfactant: 'ok', fertilizer: 'ok', worksOn: ['Bermudagrass', 'Torpedograss', 'Crabgrass'] },
  '100-1084': { name: 'Fusilade II', ec: true, sites: LAWN_AND_PLANTS, mixes: ANY, surfactant: 'ok', fertilizer: 'ok', worksOn: ['Bermudagrass', 'Torpedograss', 'Crabgrass'] },
  '2217-1031': { name: 'SpeedZone Southern', sites: TURF, mixes: ['herbicide'], fertilizer: 'ok' },
  '2217-996': { name: 'Avenue South', sites: TURF, mixes: ['herbicide'], fertilizer: 'ok', careful: { any: ONLY_IF_USED_BEFORE } },
  '10404-43': { name: 'LESCO Three-Way', sites: TURF, mixes: ['herbicide'], fertilizer: 'ok' },
  '81880-1': { name: 'Sedgehammer', sites: LAWN_AND_PLANTS, mixes: ['herbicide'], surfactant: NONIONIC },
  '91234-31': { name: 'Empero Herbicide', sites: TURF, mixes: ANY, surfactant: 'ok' },
  '91234-309': { name: 'Vendra II Herbicide', sites: LAWN_AND_PLANTS, mixes: ANY, fertilizer: 'ok' },
  '1001-92': { name: 'Anuew EZ', sites: TURF, surfactant: 'ok' },
  '100-937': { name: 'Primo Maxx', sites: TURF, mixes: ANY, fertilizer: 'ok' },

  // Lawn: disease.
  '91234-74': { name: 'Artavia 2 SC', sites: LAWN_AND_PLANTS, mixes: ANY, surfactant: NO_SILICONE, careful: EC_BURN, worksOn: ['Large patch', 'Brown patch', 'Gray leaf spot', 'Take-all', 'Fairy ring', 'Pythium'] },
  '89442-21': { name: 'Azoxy 2SC Select', sites: LAWN_AND_PLANTS, mixes: ANY, surfactant: NO_SILICONE, careful: EC_BURN },
  '89442-35': { name: 'Azoxy 50WDG Select', sites: LAWN_AND_PLANTS, mixes: ANY, fertilizer: 'ok',
    noted: 'Never let drift, or a sprayer that held this product, reach apple, crabapple or flowering cherry trees.' },
  '53883-343': { name: 'Strobe 50WG', sites: LAWN_AND_PLANTS, mixes: ANY, surfactant: NO_SILICONE, careful: EC_BURN,
    noted: 'Can burn plants when mixed with emulsifiable concentrates (ECs) or silicone additives. Do not use a sprayer that held this product on apple trees.' },
  '53883-418': { name: 'Quali-Pro Strobe Pro SC', sites: TURF, mixes: ANY },
  '100-1534': { name: 'Velista', sites: TURF, mixes: ANY, surfactant: ONLY_IF_USED_BEFORE, fertilizer: ONLY_IF_USED_BEFORE },
  '91234-283': { name: 'Gravex 20 EW', active: 'Myclobutanil', sites: LAWN_AND_PLANTS, mixes: ANY, surfactant: 'ok', worksOn: ['Gray leaf spot', 'Dollar spot', 'Rust', 'Leaf spot', 'Brown patch', 'Take-all'] },
  '100-1216': { name: 'Headway Fungicide', sites: TURF, mixes: ANY, surfactant: ONLY_IF_USED_BEFORE, fertilizer: 'ok', worksOn: ['Take-all', 'Large patch', 'Brown patch', 'Gray leaf spot', 'Dollar spot', 'Fairy ring'] },
  '42750-255': { name: 'Fludioxonil SC Fungicide', sites: TURF, mixes: ANY, careful: { oil: 'Label: oil can damage plants in this mix.' },
    noted: 'Label: "Use with oils or adjuvants may cause plant damage."' },
  '100-1448': { name: 'Medallion SC', sites: TURF, mixes: ANY, careful: { oil: 'Fludioxonil SC label: oil can damage plants in this mix.' } },
  '53883-433': { name: 'Quali-Pro Mefenoxam 2 AQ', sites: LAWN_AND_PLANTS, mixes: ANY },
  '101563-142': { name: 'Armada 50 WDG', sites: LAWN_AND_PLANTS, mixes: ['insecticide', 'fungicide'], fertilizer: 'ok' },
  '228-626': { name: 'LESCO T-Storm', sites: LAWN_AND_PLANTS, mixes: ANY, surfactant: 'ok', fertilizer: 'ok', never: { copper: 'Label: do not tank mix with copper.' } },
  '1001-87': { name: 'Torque SC', sites: LAWN_AND_PLANTS, mixes: ['fungicide'] },

  // Trees and shrubs.
  '8033-106': { name: 'TriStar 8.5 SL', sites: PLANTS, mixes: ['insecticide'], surfactant: 'ok', worksOn: [...TREE_PESTS, 'Thrips', 'Leafminers'] },
  '48813-1': { name: 'TriTek', sites: PLANTS, mixes: ['insecticide', 'fungicide'] },
  '432-1312': { name: 'LESCO Bandit 2F', sites: LAWN_AND_PLANTS, mixes: ['insecticide', 'fungicide'], surfactant: 'ok', fertilizer: 'ok' },
  '101563-60': { name: 'Merit 2F', sites: LAWN_AND_PLANTS, mixes: ['insecticide', 'fungicide'], surfactant: 'ok', fertilizer: 'ok', worksOn: [...TREE_PESTS, 'Lace bugs', 'White grubs'] },
  '70506-537': { name: 'Floramite SC', sites: PLANTS, mixes: ['insecticide'], surfactant: 'ok', worksOn: ['Twospotted spider mites', 'Spruce spider mites', 'Southern red mites', 'Citrus red mites'] },
  '42750-320': { name: 'Bifenamite 2SC', sites: PLANTS, mixes: ['insecticide'] },
  '89442-59': { name: 'Hexamite 1AQ Select', sites: PLANTS, mixes: ANY },
  '53883-310': { name: 'Quali-Pro Chlorothalonil 720 SFT', sites: PLANTS, mixes: ANY, surfactant: ONLY_IF_USED_BEFORE, fertilizer: ONLY_IF_USED_BEFORE, careful: { any: ONLY_IF_USED_BEFORE } },
  '62719-291': { name: 'Conserve SC', sites: LAWN_AND_PLANTS, mixes: ['insecticide'], worksOn: ['Caterpillars', 'Thrips', 'Leafminers', 'Bagworms', 'Armyworms'] },
  '100-1543': { name: 'Mainspring GNL', sites: PLANTS, mixes: ANY, surfactant: 'Label: no sticker. It keeps the product out of the leaf.', worksOn: ['Whiteflies', 'Aphids', 'Thrips', 'Caterpillars', 'Lace bugs', 'Leafminers'] },
  '83416-1': { name: 'Reliant Systemic Fungicide', sites: PLANTS, mixes: ANY, fertilizer: 'Label: some foliar fertilizers can burn plants in this mix.',
    careful: { copper: 'Label: copper can burn plants in this mix.' }, worksOn: ['Phytophthora', 'Pythium', 'Root rot', 'Bud rot', 'Downy mildew'] },
  '73049-39': { name: 'DiPel PRO DF', sites: PLANTS, mixes: ANY, surfactant: 'ok', worksOn: ['Caterpillars', 'Webworms', 'Bagworms', 'Armyworms'] },
  '70051-9': { name: 'Azatin O', sites: LAWN_AND_PLANTS, mixes: ['insecticide', 'fungicide'], surfactant: 'ok', fertilizer: 'ok' },
  '91234-58': { name: 'Defiance IGR', sites: PLANTS, mixes: ['insecticide', 'fungicide'], surfactant: 'ok' },
  '53883-371': { name: 'Quali-Pro Abamectin 0.15 EC', ec: true, sites: PLANTS, mixes: ['insecticide'] },
  '62719-175': { name: 'Snapshot 2.5TG', worksOn: ['Spurge', 'Chamberbitter', 'Bittercress', 'Chickweed', 'Crabgrass'] },
};

// The same label under the maker's other number.
const SAME_LABEL = { '101563-196': '432-1591', '101563-284': '279-3295' };

// "8033-106-1001" is the 8033-106 label, sold by someone else.
const labelNumber = (epaNumber) => {
  const own = String(epaNumber || '').trim().split('-').slice(0, 2).join('-');
  return SAME_LABEL[own] || own;
};
const labelFacts = (epaNumber) => FACTS[labelNumber(epaNumber)] || null;
/** [EPA number, facts], by the name the program uses. */
const labelByName = (name) => Object.entries(FACTS).find(([, facts]) => String(name || '').startsWith(facts.name)) || [];

// The pests each label names, for the products a one-pest visit offers (services/one-pest-products.js). Read from the EPA copy of each
// label, 2027-01-01, one by one: EPA's own index leaves pests out. `german_roach` is inside work: a label that puts cockroaches only
// outside, under slabs or in crawl spaces (Bifen XTS, Cyper TC), or names only the big outdoor roaches (Taurus, Navigator), is
// `outdoor_roach` alone. "Ants (excluding fire ants)" is `ant` without `fire_ant`.
const ROACHES = ['german_roach', 'outdoor_roach'];
const TREATS = {
  '91234-401': [...ROACHES, 'flea', 'bed_bug', 'wasp', 'ant', 'fire_ant', 'spider'], // Antapex
  '91234-243': [...ROACHES, 'flea', 'bed_bug', 'wasp', 'ant', 'fire_ant', 'spider'], // Adjourn SC
  '101563-143': [...ROACHES, 'flea', 'bed_bug', 'wasp', 'ant', 'fire_ant', 'spider'], // Suspend Polyzone
  '101563-4': [...ROACHES, 'flea', 'bed_bug', 'wasp', 'ant', 'fire_ant', 'spider'], // Suspend SC
  '101563-165': [...ROACHES, 'flea', 'bed_bug', 'wasp', 'ant', 'fire_ant', 'spider'], // Temprid FX
  '101563-6': [...ROACHES, 'flea', 'bed_bug', 'wasp', 'ant', 'fire_ant', 'spider'], // Delta Dust
  '10404-120': [...ROACHES, 'flea', 'bed_bug', 'wasp', 'ant', 'fire_ant', 'spider'], // Crosscheck Plus
  '100-1066': [...ROACHES, 'flea', 'bed_bug', 'wasp', 'ant', 'fire_ant', 'spider'], // Demand CS
  '53883-389': [...ROACHES, 'flea', 'bed_bug', 'wasp', 'ant', 'fire_ant', 'spider'], // Cyzmic CS
  '53883-90': [...ROACHES, 'flea', 'bed_bug', 'wasp', 'ant', 'fire_ant', 'spider'], // Permethrin SFR
  '101563-363': [...ROACHES, 'flea', 'bed_bug', 'wasp', 'ant', 'spider'], // Scion
  '1021-2574': [...ROACHES, 'flea', 'bed_bug', 'wasp', 'ant', 'spider'], // Onslaught FastCap
  '73079-12': [...ROACHES, 'flea', 'bed_bug', 'ant', 'spider'], // CimeXa
  '53883-189': ['outdoor_roach', 'flea', 'wasp', 'ant', 'fire_ant', 'spider'], // Bifen XTS
  '53883-92': ['outdoor_roach', 'flea', 'wasp', 'ant', 'fire_ant', 'spider'], // Cyper TC
  '53883-279': ['outdoor_roach', 'wasp', 'ant', 'spider'], // Taurus SC
  '93182-23': ['outdoor_roach', 'wasp', 'ant', 'spider'], // Navigator SC
  '100-1111': [...ROACHES, 'flea', 'ant'], // Archer IGR
  '53883-335': [...ROACHES, 'flea', 'ant'], // Tekko Pro IGR
  '2724-351': [...ROACHES, 'bed_bug'], // Gentrol IGR: its fleas are for fogging large food plants
  '89459-119': ['german_roach', 'bed_bug', 'ant', 'spider'], // Gentrol Complete EC3
  '100-1484': ROACHES, // Advion Evolution roach gel
  '1021-2593': ['german_roach'], // Vendetta Plus
  '101563-45': [...ROACHES, 'ant', 'fire_ant'], // Maxforce Complete granular bait
  '100-1498': ['ant', 'fire_ant'], // Advion Ant Gel
  '100-1481': ['ant', 'fire_ant'], // Advion Fire Ant Bait
  '2724-496': ['ant', 'fire_ant'], // Extinguish Plus
  '64405-24': ['ant'], // DominAnt
  '53883-229': ['ant'], // Dominion 2L
  '101563-388': ['flea', 'ant', 'fire_ant'], // Talstar XTRA
  '1021-2776': ['bed_bug'], // Crossfire
  '73079-15': ['bed_bug'], // Aprehend
  '499-550': ['wasp', 'spider'], // Wasp-Freeze II
};
const labelTreats = (epaNumber) => TREATS[labelNumber(epaNumber)] || [];

module.exports = { FACTS, labelNumber, labelFacts, labelByName, labelTreats };
