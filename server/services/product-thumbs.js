/**
 * Starter pictures for the products we use (owner 2026-12-22: "add the photos for all"), for staff screens only.
 * Shop photos of the containers, from solutionsstores.com or the maker (us.envu.com), kept small in assets/product-thumbs. A photo the office takes
 * (product-photos.js) always wins. Customer pages use the in-house renders (assets/product-images), never these.
 *
 * A file is named for the product: `headway-g.webp` is Headway G. A catalog name gets it only when what follows is a
 * plain word or a size, so another formulation (Headway G, Acelepryn G) never borrows the wrong picture.
 * Later pictures come from other shops and the makers; the pull request that added each one lists its source page.
 */
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'assets', 'product-thumbs');
const PLAIN_WORDS = new Set(['omri', 'insecticide', 'herbicide', 'fungicide', 'termiticide', 'turf', 'brand', 'plant', 'soluble', 'post',
  'halosulfuron', 'dithiopyr', 'crabgrass', 'granular', 'bait', 'sprayable', 'liquid', 'tablets', 'station', 'atbs', 'concentrate', 'igr', 'intrinsic']);
// Catalog names that start another way than the file's own name.
const ALSO = {
  'mosquito-dunks': ['summit mosquito dunk', 'mosquito dunks', 'mosquito dunk'],
  in2care: ['in2care mosquito station'],
  'strobe-pro-sc': ['quali pro strobe pro sc'],
  'advance-station': ['advance termite bait station'],
  'gentrol-complete': ['gentrol complete ec3'],
  'bifen-it': ['bifen i t'],
  'dylox-6-2': ['dylox 6 2 g'],
  tritek: ['tritek spray oil emulsion'],
  'artavia-2-sc': ['artavia 2 sc azoxy'],
  'talak-7-9-f': ['atticus talak 7 9 f'],
  gunner: ['atticus gunner'],
  'indicate-5': ['brandt indicate 5'],
  'dylox-420-sl': ['dylox 420 sl t o'],
  'provoke-rat': ['provoke pro professional rat attractant'],
  'quali-pro-imidacloprid-2f': ['quali pro imidacloprid 2f t o'],
  't-nex': ['quali pro t nex'],
  archer: ['syngenta archer insect growth regulator'],
  'andersons-humic-dg': ['the andersons humic dg'],
  'thuricide-bt': ['thuricide bt caterpillar control'],
  'tim-bor': ['tim bor professional'],
  'tomcat-chunx-bromethalin': ['tomcat bait chunx with bromethalin'],
  'advion-evolution': ['advion evolution cockroach gel bait'],
  'antapex-wsg': ['atticus antapex wsg'],
  'crossfire-concentrate': ['mgk crossfire bed bug concentrate'],
  hexpro: ['hexpro termite monitoring baiting system'],
  'lesco-carbonpro-l': ['lesco carbonpro l w mobilex biostimulant liquid soil amendment'],
  'lesco-t-storm-flowable': ['lesco t storm flowable thiophanate methyl'],
  'lesco-tracker-green': ['lesco tracker green spray indicator dye'],
  'lesco-wet-plus': ['lesco wet plus nonionic wetting agent'],
  'lesco-three-way': ['lesco three way selective herbicide'],
  'suffoil-x': ['suffoil x spray oil emulsion'],
  'azatin-o': ['azatin o biological insecticide'],
  'trapper-t-rex': ['trapper t rex rat snap trap'],
  azamax: ['general hydroponics azamax azadirachtin'],
  'lesco-high-manganese-combo': ['lesco high manganese combo am'],
  'lesco-stonewall-4fl': ['lesco stonewall 4fl prodiamine'],
  'blue-planet-liquid-seaweed': ['blue planet nutrients liquid seaweed'],
  'andersons-17-0-3-grubout-plus': ['the andersons 17 0 3 fertilizer with grubout plus'],
};

const wordsOf = (name) => String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

let pictures;
function load() {
  pictures ??= fs.readdirSync(DIR).filter((file) => file.endsWith('.webp')).map((file) => {
    const id = file.slice(0, -5);
    return { names: [wordsOf(id), ...(ALSO[id] || [])], file: path.join(DIR, file), url: null };
  });
  return pictures;
}

function fits(name, start) {
  if (name === start) return true;
  if (!name.startsWith(`${start} `)) return false;
  const next = name.slice(start.length + 1).split(' ')[0];
  return PLAIN_WORDS.has(next) || /^\d/.test(next);
}

// The picture as a data link (about 3 KB), so it needs no address a customer could open. null: no picture.
function productThumb(name) {
  const words = wordsOf(name);
  const picture = load().find((entry) => entry.names.some((start) => fits(words, start)));
  if (!picture) return null;
  picture.url ??= `data:image/webp;base64,${fs.readFileSync(picture.file).toString('base64')}`;
  return picture.url;
}

module.exports = { productThumb };
