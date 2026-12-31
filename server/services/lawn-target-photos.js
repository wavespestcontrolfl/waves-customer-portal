'use strict';

// What each lawn product is rated for, with a photo from the Pest ID library, for the lawn Complete sheet (owner 2026-12-30). Staff only, as
// the library is. The names are the catalog's own `target_pests`; a photo is matched to a name, never the other way round. A name with no
// photo shows as words.
const { photosForSpecies } = require('./species-library-photos');

// The Pest ID entry behind each name labels use. Only the same weed, disease or insect, or for a family name ("Spurge") the one our lawns
// have. Each is an approved entry, or, for a label name the Pest ID has no entry for, a photo record of its own. A name that is not here has no
// photo we can stand behind: Pythium blight, summer patch and yellow tuft have no free one on grass (looked 2026-12-30).
const ENTRIES = {
  'annual bluegrass': 'annual-bluegrass', 'poa annua': 'annual-bluegrass', bahiagrass: 'bahiagrass', chamberbitter: 'chamberbitter',
  chickweed: 'common-chickweed', 'common chickweed': 'common-chickweed', crabgrass: 'crabgrass', dollarweed: 'dollarweed', pennywort: 'dollarweed',
  doveweed: 'doveweed', 'florida pusley': 'florida-pusley', goosegrass: 'goosegrass', 'green kyllinga': 'green-kyllinga', kyllinga: 'green-kyllinga',
  henbit: 'henbit', matchweed: 'matchweed', nutsedge: 'yellow-nutsedge', oxalis: 'yellow-woodsorrel', 'purple nutsedge': 'purple-nutsedge',
  spurge: 'spotted-spurge', torpedograss: 'torpedograss', 'virginia buttonweed': 'virginia-buttonweed', 'yellow nutsedge': 'yellow-nutsedge',
  anthracnose: 'anthracnose', 'dollar spot': 'dollar-spot', 'fairy ring': 'fairy-ring', 'gray leaf spot': 'gray-leaf-spot', 'large patch': 'large-patch',
  'leaf spot': 'leaf-spot-fungi', rust: 'turf-rust', 'take-all root rot': 'take-all-root-rot', 'take-all patch': 'take-all-root-rot',
  'big-headed ants': 'bigheaded-ant', billbugs: 'hunting-billbug', 'chinch bugs': 'chinch-bug', 'southern chinch bugs': 'chinch-bug', cutworms: 'cutworms',
  'fall armyworms': 'fall-armyworm', 'fire ants': 'fire-ant', 'ghost ants': 'ghost-ant', 'mole crickets': 'mole-cricket', 'tawny mole crickets': 'mole-cricket',
  'sod webworms': 'sod-webworm', 'tropical sod webworms': 'sod-webworm', 'white grubs': 'white-grub', fleas: 'cat-flea', ticks: 'lone-star-tick',
  sandspur: 'sandbur', 'iron chlorosis': 'iron-deficiency-turf', 'magnesium deficiency': 'magnesium-deficiency-turf',
  'brown patch': 'large-patch', // the other name UF/IFAS gives large patch (SS-PLP-5)
  // No Pest ID entry: a photo record only.
  clover: 'white-clover', 'white clover': 'white-clover', dandelion: 'dandelion', plantain: 'plantain', 'lawn burweed': 'lawn-burweed', foxtail: 'foxtail',
  'rice flatsedge': 'rice-flatsedge', 'prostrate spurge': 'prostrate-spurge', 'black turfgrass ataenius': 'black-turfgrass-ataenius',
  'florida betony': 'florida-betony', 'turf algae': 'turf-algae',
};

// "Crabgrass (pre-emergent)" is crabgrass: the note says when the product works, not another weed.
const plainName = (target) => String(target || '').replace(/\s*\([^)]*\)/g, '').trim();

const photoOf = (name) => photosForSpecies(ENTRIES[name.toLowerCase()])[0] || null;

/** `[{ name, photo }]` for a catalog row, each name once; [] for a product that is not for lawns or lists nothing. */
function lawnTargets({ target_pests: targets, service_lines: lines }) {
  if (!Array.isArray(targets) || (Array.isArray(lines) && !lines.includes('lawn'))) return [];
  const names = [...new Set(targets.map(plainName).filter(Boolean))];
  return names.map((name) => ({ name: name[0].toUpperCase() + name.slice(1), photo: photoOf(name) }));
}

module.exports = { ENTRIES, lawnTargets };
