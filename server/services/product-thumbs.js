/**
 * Starter pictures for the products and the equipment we use (owner 2026-12-22: "add the photos for all"), for staff screens only.
 * Shop photos of the containers, from solutionsstores.com or the maker (us.envu.com), kept small in assets/product-thumbs. They are the only
 * pictures a product or a machine shows, never an uploaded photo. Customer pages use the in-house renders (assets/product-images), never these.
 *
 * A file is named for the product: `headway-g.webp` is Headway G. A catalog name gets it only when what follows is a
 * plain word or a size, so another formulation (Headway G, Acelepryn G) never borrows the wrong picture.
 * Later pictures come from other shops and the makers; the pull request that added each one lists its source page.
 *
 * The van is plain white with no lettering (owner 2026-12-25). It is a photo by Elise240SX, "2023 Ford Transit 250 Medium Roof 130" WB AWD in Oxford
 * White", https://commons.wikimedia.org/wiki/File:2023_Ford_Transit_250_Medium_Roof_130%22_WB_AWD_in_Oxford_White,_front_right,_2025-05-02.jpg,
 * CC BY-SA 4.0 (https://creativecommons.org/licenses/by-sa/4.0/). Changed here: lettering, plate and background taken out, brightened. Same license.
 */
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'assets', 'product-thumbs');
// The same pictures, large enough to read the label. Not every picture has one yet.
const LARGE_DIR = path.join(__dirname, '..', 'assets', 'product-pictures-large');
const PLAIN_WORDS = new Set(['omri', 'insecticide', 'herbicide', 'fungicide', 'termiticide', 'turf', 'brand', 'plant', 'soluble', 'post',
  'halosulfuron', 'dithiopyr', 'crabgrass', 'granular', 'bait', 'sprayable', 'liquid', 'tablets', 'station', 'atbs', 'concentrate', 'igr', 'intrinsic']);
// Catalog names that start another way than the file's own name.
const ALSO = {
  'mosquito-dunks': ['summit mosquito dunk', 'mosquito dunks', 'mosquito dunk'],
  in2care: ['in2care mosquito station'],
  'strobe-pro-sc': ['quali pro strobe pro sc'],
  'advance-termite-inspection-cartridge': ['advance termite inspection cartridge tic'],
  'advance-station': ['advance termite bait station'],
  'gentrol-complete': ['gentrol complete ec3'],
  'bifen-it': ['bifen i t'],
  'dylox-6-2': ['dylox 6 2 g'],
  tritek: ['tritek spray oil emulsion'],
  'artavia-2-sc': ['artavia 2 sc azoxy'],
  // The catalog's "Atticus Talak" is Talak 7.9 F (EPA 91234-145).
  'talak-7-9-f': ['atticus talak 7 9 f', 'atticus talak'],
  gunner: ['atticus gunner'],
  'indicate-5': ['brandt indicate 5'],
  'dylox-420-sl': ['dylox 420 sl t o'],
  'peanut-butter': ['peanut butter'],
  'provoke-rat': ['provoke pro professional rat attractant'],
  'quali-pro-imidacloprid-2f': ['quali pro imidacloprid 2f t o'],
  't-nex': ['quali pro t nex', 'quali pro t nex primo maxx generic'],
  archer: ['syngenta archer insect growth regulator'],
  'andersons-humic-dg': ['the andersons humic dg'],
  'thuricide-bt': ['thuricide bt caterpillar control'],
  'tim-bor': ['tim bor professional'],
  'tomcat-chunx-bromethalin': ['tomcat bait chunx with bromethalin'],
  'advion-evolution': ['advion evolution cockroach gel bait'],
  'antapex-wsg': ['atticus antapex wsg'],
  'crossfire-concentrate': ['mgk crossfire bed bug concentrate'],
  hexpro: ['hexpro termite monitoring baiting system'],
  'lesco-carbonpro-l': ['lesco carbonpro l w mobilex biostimulant liquid soil amendment', 'lesco carbonpro l w mobile'],
  'lesco-t-storm-flowable': ['lesco t storm flowable thiophanate methyl'],
  'lesco-tracker-green': ['lesco tracker green spray indicator dye'],
  'lesco-wet-plus': ['lesco wet plus nonionic wetting agent'],
  'lesco-three-way': ['lesco three way selective herbicide'],
  'suffoil-x': ['suffoil x spray oil emulsion'],
  'azatin-o': ['azatin o biological insecticide'],
  'trapper-t-rex': ['trapper t rex rat snap trap'],
  azamax: ['general hydroponics azamax azadirachtin'],
  'lesco-high-manganese-combo': ['lesco high manganese combo am', 'lesco high manganese combo chelated micronutrients am'],
  'lesco-stonewall-4fl': ['lesco stonewall 4fl prodiamine'],
  'blue-planet-liquid-seaweed': ['blue planet nutrients liquid seaweed'],
  'andersons-17-0-3-grubout-plus': ['the andersons 17 0 3 fertilizer with grubout plus'],
  'lesco-chelated-iron-plus': ['lesco 12 0 0 chelated iron plus'],
  'fusilade-ii': ['fusilade ii fluazifop p butyl'],
  // The catalog's "Advion WDG Granular" carries the granule's EPA number (100-1483), not the WDG's.
  'advion-insect-granule': ['advion wdg granular'],
  'arborjet-mn-jet-fe': ['arborjet mn jet fe micros'],
  'arborjet-tree-age-g4': ['arborjet tree age g 4 injectable insecticide'],
  'arborjet-ima-jet': ['arborjet ima jet systemic insecticide'],
  'arborjet-phospho-jet': ['arborjet phospho jet systemic fungicide'],
  'arborjet-palm-jet': ['arborjet palm jet palm nutrition'],
  'arborjet-propizol': ['arborjet propizol injectable fungicide'],
  'b-g-n124-s': ['b g 1 gal sprayer n124 s'],
  'pillar-sc': ['basf pillar sc intrinsic brand fungicide'],
  'badge-sc': ['badge sc bactericide fungicide'],
  'specticle-flo': ['envu specticle flo pre emergent liquid herbicide'],
  'floramite-sc': ['floramite miticide 1 qt'],
  'hexygon-iq': ['hexygon iq miticide'],
  'arena-0-25g': ['nufarm arena 0 25g clothianidin'],
  'cleary-3336f': ['nufarm cleary 3336f'],
  'shortstop-2sc': ['shortstop 2sc plant growth regulator'],
  'tribute-total': ['tribute total wdg'],
  'trelona-compressed-termite-bait': ['trelona compressed termite bait cartridges'],
  'victor-expanded-trigger-rat': ['victor expanded trigger rat snap trap'],
  'zylam-liquid': ['zylam insecticide'],
  'kphite-7lp': ['kphite 7lp systemic fungicide'],
  // The catalog's Atrazine 4L is Drexel's (EPA 19713-11); a name with another maker or a LESCO blend stays blank.
  'drexel-atrazine-4l': ['atrazine 4l'],
  '46-0-0-urea': ['46 0 0 urea professional fertilizer'],
  'biokleen-bac-out': ['biokleen bac out carpet stain odor remover'],
  'lesco-manicure-6fl': ['lesco manicure 6fl contact fungicide'],
  'dipel-pro-df': ['dipel pro df biological insecticide'],
  'turflon-ester-ultra': ['corteva turflon ester ultra'],
  sertay: ['atticus sertay'],
  'surf-ac-910': ['surf ac 910 nonionic surfactant'],
  'southern-ag-surfactant-for-herbicides': ['southern ag surfactant for herbicides non ionic'],
  'vulcan-blue-nitrile-gloves': ['vulcan blue nitrile gloves box'],
  // LESCO prints one bag for a whole line, so several names share a picture. Each name here was seen in a shop in that bag; any other stays blank.
  'lesco-professional-fertilizer-bag': ['lesco 44 0 0', 'lesco elite 0 0 28 am', 'lesco elite 0 0 50 am', 'lesco 8 0 12 palm tropical ornamental fertilizer',
    'lesco 24 0 11 with polyplus opti', 'lesco 13 0 13 60 polyplus landscape', 'lesco 13 24 6 landscape starter', 'lesco 15 0 15 30 polyplus',
    'lesco 16 4 8 50 polyplus opti', 'lesco 20 2 10 30 polyplus', 'lesco 7 1 7 40 polyplus'],
  'lesco-polyplus-opti-bag': ['lesco 10 0 22 50 polyplus opti45'],
  'lesco-nos-plus-bag': ['lesco 24 2 11 50 nos plus bio'],
  'lesco-nos-bag': ['lesco 24 0 11 50 nos'],
  'lesco-fertilizer-plus-pre-emergent-bag': ['lesco dimension 0 21 18 0 10', 'lesco stonewall 0 0 7', 'lesco stonewall 0 43 0 0 7', 'lesco stonewall 0 43 0 0 8 am'],
  'lesco-fertilizer-plus-herbicide-bag': ['lesco atrazine 0 92 20 0 20'],
  // Equipment page: the machines we run.
  'invatech-italia-mister-duster': ['invatech italia mister duster backpack mist sprayer'],
  'udor-kappa-55-gr5-honda-gx160': ['udor kappa 55 gr5 pump honda gx160', 'udor kappa 55 gr5 honda gx160 engine assembly'],
  'udor-kappa-18-12-hp': ['udor kappa 18 12 hp volt diaphragm pump'],
  'hannay-electric-hose-reel': ['hannay powered hose reel', 'hannay reel'],
  'quali-pro-ppz-14-3': ['quali pro ppz 14 3 propiconazole'],
};

const wordsOf = (name) => String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

let pictures;
function load() {
  if (pictures) return pictures;
  const large = new Set(fs.readdirSync(LARGE_DIR));
  // Longest first, so Ima-Jet 10 is never answered by Ima-Jet.
  pictures = fs.readdirSync(DIR).filter((file) => file.endsWith('.webp')).sort((a, b) => b.length - a.length).map((file) => {
    const id = file.slice(0, -5);
    return { names: [wordsOf(id), ...(ALSO[id] || [])], file: path.join(DIR, file), id, hasLarge: large.has(file), url: null };
  });
  return pictures;
}

function fits(name, start) {
  if (name === start) return true;
  if (!name.startsWith(`${start} `)) return false;
  const next = name.slice(start.length + 1).split(' ')[0];
  return PLAIN_WORDS.has(next) || /^\d/.test(next);
}

const dataLink = (file) => `data:image/webp;base64,${fs.readFileSync(file).toString('base64')}`;

// The picture as a data link (about 3 KB), so it needs no address a customer could open. null: no picture.
// `#name` at its end says a large one exists; a screen asks for that one by name when someone enlarges the picture.
function productThumb(name) {
  const words = wordsOf(name);
  const picture = load().find((entry) => entry.names.some((start) => fits(words, start)));
  if (!picture) return null;
  picture.url ??= `${dataLink(picture.file)}${picture.hasLarge ? `#${picture.id}` : ''}`;
  return picture.url;
}

// The large picture by that name, or null. Only a name on our own list reaches the disk.
function largeProductPicture(id) {
  const picture = load().find((entry) => entry.id === id && entry.hasLarge);
  return picture ? dataLink(path.join(LARGE_DIR, `${picture.id}.webp`)) : null;
}

module.exports = { largeProductPicture, productThumb };
