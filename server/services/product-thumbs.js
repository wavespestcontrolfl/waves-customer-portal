/**
 * Starter pictures for the products and the equipment we use (owner 2026-12-22: "add the photos for all"), for staff screens only.
 * Shop photos of the containers, from solutionsstores.com or the maker (us.envu.com), kept small in assets/product-thumbs. They are the only
 * pictures a product or a machine shows, never an uploaded photo. Customer pages use the in-house renders (assets/product-images), never these.
 *
 * A file is named for the product: `headway-g.webp` is Headway G. A catalog name gets it only when what follows is a
 * plain word or a size, so another formulation (Headway G, Acelepryn G) never borrows the wrong picture.
 * Later pictures come from other shops and the makers; the pull request that added each one lists its source page.
 *
 * The Bora-Care attic sprayer is one we put together, so no shop shows it: its picture was made with ChatGPT until there is a photo of ours
 * (owner 2026-12-30).
 * A photo or video from the owner says which item it is. The picture itself is the shop's or the maker's, never cut from his (owner 2027-01-01).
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
  // Our fresh water tank is this RomoTech 82123919 (owner 2027-01-01).
  'romotech-water-tank-50-gal': ['50 gallon fresh water tank'],
  'mosquito-dunks': ['summit mosquito dunk', 'mosquito dunks', 'mosquito dunk'],
  // The van's row says RWD, which it is; the picture was filed under its first name.
  'ford-transit-250-awd': ['ford transit 250 rwd'],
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
  dynomyco: ['dynomyco mycorrhizae granular'],
  'surf-ac-910': ['surf ac 910 nonionic surfactant'],
  'southern-ag-surfactant-for-herbicides': ['southern ag surfactant for herbicides non ionic'],
  'vulcan-blue-nitrile-gloves': ['vulcan blue nitrile gloves box'],
  // LESCO prints one bag for a whole line, so several names share a picture. Each name here was seen in a shop in that bag; any other stays blank.
  'lesco-professional-fertilizer-bag': ['lesco 44 0 0', 'lesco elite 0 0 28 am', 'lesco elite 0 0 50 am', 'lesco 8 0 12 palm tropical ornamental fertilizer',
    'lesco 24 0 11 with polyplus opti', 'lesco 13 0 13 60 polyplus landscape', 'lesco 13 24 6 landscape starter', 'lesco 15 0 15 30 polyplus',
    'lesco 16 4 8 50 polyplus opti', 'lesco 20 2 10 30 polyplus', 'lesco 7 1 7 40 polyplus',
    'lesco 0 0 16 palm tropical ornamental fertilizer 510513', 'lesco 0 0 18 bio kmag 1 fe 1 mg 1 mn 2 17 s organic turf granular fertilizer', 'lesco 0 0 62 am mop turfgrass soluble fertilize', 'lesco 17 0 10 50 crn mini granular', 'lesco 24 0 10 75 polyplus opti45 spar tech 10 cl mop turfgrass granular fertilizer 50 lb bag', 'lesco 8 0 10 100 polyplus landscape', 'lesco 9 0 24 56 polyplus', 'lesco black out 0 0 24 am spar tech'],
  'lesco-polyplus-opti-bag': ['lesco 10 0 22 50 polyplus opti45'],
  'lesco-nos-plus-bag': ['lesco 24 2 11 50 nos plus bio'],
  'lesco-nos-bag': ['lesco 24 0 11 50 nos'],
  'lesco-fertilizer-plus-pre-emergent-bag': ['lesco dimension 0 21 18 0 10', 'lesco stonewall 0 0 7', 'lesco stonewall 0 43 0 0 7', 'lesco stonewall 0 43 0 0 8 am',
    'lesco stonewall 0 37 18 0 10', 'lesco stonewall 0 43 15 0 15 50 polyplus opti45 pre emergent plus fertilizer'],
  'lesco-fertilizer-plus-herbicide-bag': ['lesco atrazine 0 92 20 0 20'],
  // Equipment page: the machines we run.
  'invatech-italia-mister-duster': ['invatech italia mister duster backpack mist sprayer'],
  'udor-kappa-55-gr5-honda-gx160': ['udor kappa 55 gr5 pump honda gx160', 'udor kappa 55 gr5 honda gx160 engine assembly'],
  'udor-kappa-18-12-hp': ['udor kappa 18 12 hp volt diaphragm pump'],
  'hannay-electric-hose-reel': ['hannay powered hose reel', 'hannay reel'],
  'quali-pro-ppz-14-3': ['quali pro ppz 14 3 propiconazole'],
  // Shop pictures of the tools and supplies we bought (2026-12-25).
  'apple-macbook-air-13-2020-m1': ['apple macbook air 13 in 2020 m1 8 gb 256 gb'],
  'jt-eaton-pro-line-extension-pole-20-ft': ['jt eaton pro line aluminum extension pole 20 ft'],
  'maboltx-hopper-cover-lesco-80-lb': ['maboltx hopper cover for lesco 80 lb spreader'],
  'oakley-meta-hstn-clear': ['oakley meta hstn camera glasses clear transitions grey'],
  'ray-ban-meta-wayfarer-gen-3-shiny-black': ['ray ban meta wayfarer gen 3 camera glasses shiny black transitions grey'],
  'rhino-usa-hitch-tightener': ['rhino usa 2 inch anti rattle hitch tightener'],
  'sandisk-128gb-high-endurance-microsd': ['sandisk 128gb high endurance microsd card dash cam'],
  'viofo-a229-plus-2ch-dash-cam': ['viofo a229 plus 2ch dash cam front cab'],
  'yakima-backswing': ['yakima backswing 2 inch swing away hitch adapter'],
  'flocked-nitrile-gloves': ['chemical resistant gloves flocked nitrile pair'],
  'evo-express': ['evo express rodent bait station'],
  'jt-eaton-double-jeopardy': ['jt eaton double jeopardy glue board 72 pack'],
  // Its printed 2.5 gal label (#098213): SiteOne's only photo is the 30 gal drum.
  'lesco-20-0-0-crn-plus-micros': ['lesco 20 0 0 60 crn plus micros turfgrass liquid fertilizer'],
  'lesco-green-flo-6-0-0': ['lesco green flo 6 0 0 10 ca'],
  'lesco-8-0-10-opti45-palm-tropical': ['lesco 8 0 10 50 polyplus opti45 spar tech 1 fe 1 mg 1 mn 0 1 b kmag palm tropical ornamental granular fertilizer'],
  'lesco-nutra-tech-0-0-20': ['lesco nutra tech 0 0 20 k acetate turfgrass liquid fertilizer'],
  'lesco-nutra-tech-micronutrient-package': ['lesco nutra tech t o micronutrient package'],
  'sod-pods-floratam-64-count': ['sod pods st augustine floratam grass plugs 64 count'],
  'gopherhawk-gopher-mole-trap': ['gopherhawk gopher mole trap set'],
  // The supplies and hand tools on the shelf (owner 2026-12-25: "see other gaps, pictures, prices we need to complete").
  '3m-half-face-respirator-pink-yellow-cartridges': ['3m half face respirator with pink yellow cartridges'],
  'aidy-pro-hardware-case': ['aidy pro hardware case screws and anchors'],
  'channellock-tongue-and-groove-pliers': ['channellock tongue and groove pliers blue grips'],
  'commercial-electric-8-in-mounting-cable-ties': ['commercial electric 8 in mounting cable ties natural 10 pack'],
  'dap-drydex-spackling': ['dap drydex spackling tub'],
  'dap-alex-plus-white': ['dap alex plus acrylic latex caulk white 10 1 oz'],
  'dap-concrete-sealant-gray': ['dap concrete sealant gray tube'],
  'drain-cleaning-water-bladder': ['drain cleaning water bladder hose attachment'],
  'duct-tape-gray': ['duct tape gray roll'],
  'ge-supreme-silicone-black': ['ge supreme silicone sealant black tube'],
  'ge-all-purpose-silicone-window-door': ['ge all purpose silicone window and door 10 1 oz'],
  'greenhealth-peppermint-essential-oil': ['greenhealth peppermint essential oil mentha arvensis'],
  'goof-off-pro-strength-small-can': ['goof off pro strength remover small can'],
  'goof-off-pro-strength-spray': ['goof off pro strength remover spray can'],
  'gorilla-construction-adhesive-clear': ['gorilla construction adhesive clear squeeze tube'],
  'great-stuff-gaps-cracks': ['great stuff gaps cracks foam can'],
  'homax-pro-grade-orange-peel': ['homax pro grade wall texture orange peel 25 oz'],
  'klein-1005-crimping-and-cutting-tool': ['klein 1005 crimping and cutting tool red grips'],
  'lesco-green-flo-phyte-plus-0-0-26': ['lesco green flo phyte plus 0 0 26 micros liquid fertilizer'],
  'lesco-hopper-cover-50-lb': ['lesco hopper cover for 50 lb spreader'],
  'level5-paint-and-mud-mixer-13-in': ['level5 paint and mud mixer 13 in drill attachment'],
  'lichtund-soil-probe-12-in': ['lichtund soil probe 12 in t handle stainless'],
  'loctite-pl-marine-fast-cure': ['loctite pl marine fast cure adhesive sealant tube'],
  'loctite-power-grab-ultimate': ['loctite power grab ultimate adhesive tube'],
  'milwaukee-m18-high-output-battery-kit': ['milwaukee m18 high output battery kit two 6 0 ah charger', 'milwaukee m18 high output battery kit one 6 0 ah charger'],
  'milwaukee-magnetic-nut-driver': ['milwaukee magnetic nut driver with bit holder'],
  'multi-tool-blade-set-milwaukee-case': ['multi tool blade set in milwaukee case'],
  'rivet-nut-tool-kit-1-4-20': ['rivet nut tool kit 1 4 20 hand tool'],
  'wd-40': ['wd 40 spray can'],
  'xerographic-copy-paper': ['xerographic copy paper ream'],
  'yeahome-4-in-1-staple-gun': ['yeahome 4 in 1 staple gun yellow'],
  // The last blanks (owner 2026-12-26). The two LESCO jugs show their own printed label: SiteOne's photos are of another jug and a tote.
  'lesco-chelated-am': ['lesco chelated am micros turf ornamental liquid micronutrient'],
  'kobalt-trenching-spade': ['shovel blue handle orange blade'],
  'anvil-post-hole-digger': ['anvil 47 in post hole digger'],
  'sskzchh-trailer-ladder-rack': ['sskzchh trailer ladder rack steel side mount pair 400 lb'],
  // Its Amazon listing in Inventory is this jug (owner 2026-12-26).
  'southern-ag-chelated-liquid-iron': ['chelated liquid iron brand tbd'],
  // A look-alike: no shop shows a LENOX pack.
  'oscillating-multi-tool-blades': ['lenox oscillating multi tool blades pack'],
  // The last blanks (owner 2027-01-01: "let's work on the pictures").
  'plastic-place-rat-bags': ['plastic place black trash bags 7 10 gal 1 2 mil rat bags'],
  // Loose pads show the bag (owner 2027-01-01: "you can use the bags of the steel wool").
  'rhodes-american-steel-wool-grade-3': ['steel wool pads loose'],
  'jukmo-tactical-work-belt-blue-medium': ['waves uniform belt blue jukmo tactical belt'],
  'waves-polo-port-authority-k110ls-rich-red': ['waves uniform polo shirt long sleeve rich red l with logo port authority k110ls'],
  'waves-polo-port-authority-k540ls-red': ['waves uniform polo shirt long sleeve red l with logo port authority k540ls'],
  'waves-blank-hat-foremost-6526': ['waves blank hat foremost 6526 perforated snapback'],
  // Our own art: the mascot face for the hat patch, the full logo for the shirt patch and the iron-on print.
  'waves-mascot-hat-patch': ['waves mascot hat patch 2 25 in pvc rubber'],
  'waves-full-logo-print': ['waves shirt patch 2 5 in full color', 'waves iron on print dtf transfer'],
  'waves-uniform-pants-modern-ambition': ['waves uniform pants black 36 x 34 modern ambition 5 pocket'],
};

// The Buy list only (owner 2026-12-28: "they'll need to have pictures"), by the line's whole name. Where no model is picked, a product of
// that kind stands in, so these never reach the catalog, where a picture is always the product itself. The truck is a public domain photo
// of a white 2015-2017 regular cab by Bull-Doser on Wikimedia Commons. The WDO notice is drawn: none is printed yet.
const TO_BUY = {
  'Ford F-150 XL, 8 ft bed': 'ford-f-150-xl',
  'B&G N124-S sprayer, 1 gal, 9 in': 'b-g-n124-s',
  'Gregson-Clark V-100 ST spray rig, 100 gal': 'gregson-clark-v-100-st-spray-rig',
  'LESCO 80 lb broadcast spreader': 'lesco-80-lb-broadcast-spreader-stainless',
  'Romotech water tank, 50 gal': 'romotech-water-tank-50-gal',
  'Kuat Pivot V2 swing away, passenger side': 'kuat-pivot-v2-swing-away',
  'Low-pressure tip for the LESCO MAG1 gun': 'teejet-floodjet-tip',
  'Locking, leakproof chemical box': 'buyers-products-locking-truck-box',
  'Fire extinguisher, 2.5 lb': 'amerex-2-5-lb-fire-extinguisher',
  'Eyewash': 'radians-personal-eyewash-station',
  'Half-mask respirator with OV/P100 filters': '3m-half-face-respirator-pink-yellow-cartridges',
  'Telescoping ladder, 12.5 ft': 'xtend-climb-12-5-ft-telescoping-ladder',
  'First aid kit': 'first-aid-only-auto-first-aid-kit',
  'Rain jacket': 'frogg-toggs-stormwatch-jacket',
  'WDO inspection notice stickers, roll, 5.45 x 4 in': 'wdo-inspection-notice-sticker',
  'Red Kap PT2L pants, charcoal, 36x34 and 38x34': 'red-kap-pt2l-pants',
  'BRUNT Costello pants, charcoal, 36x34': 'brunt-costello-pants',
  'Van 1 yard signs with stakes, first 1,000': 'waves-yard-sign',
  'Barrier laminate gloves': 'silver-shield-barrier-laminate-gloves',
  'Nitrile gloves, 14 mil': 'gemplers-15-mil-nitrile-gloves',
  'Galvanized hardware cloth, 19 gauge, 1/4 in': 'salmut-hardware-cloth-1-4-in-mesh',
  'Stainless screws for rodent exclusion': 'stainless-hex-head-self-drilling-screws',
  'Stainless steel fill mesh': 'xcluder-stainless-fill-fabric',
  'OSI Quad Max exterior sealant': 'osi-quad-max-sealant',
  'Business cards, 500': 'waves-business-card',
  'Door hangers, 500': 'printkeg-door-hangers',
  'Technician badge': 'badge-holder-vertical',
  'Termite notice stickers, 5.5 x 4 in': 'termite-protection-notice-sticker',
  'Advance termite inspection cartridges': 'advance-termite-inspection-cartridge',
  'Advion ant gel': 'advion-ant-bait-gel',
  // Another model from the same maker.
  'Assured Automation flow meter, 1/2 in (DM-P-050)': 'digiflow-8300t-flow-meter',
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
function link(picture) {
  if (!picture) return null;
  picture.url ??= `${dataLink(picture.file)}${picture.hasLarge ? `#${picture.id}` : ''}`;
  return picture.url;
}

function productThumb(name) {
  const words = wordsOf(name);
  return link(load().find((entry) => entry.names.some((start) => fits(words, start))));
}

function buyListPicture(name) {
  return productThumb(name) || link(load().find((entry) => entry.id === TO_BUY[name]));
}

// The large picture by that name, or null. Only a name on our own list reaches the disk.
function largeProductPicture(id) {
  const picture = load().find((entry) => entry.id === id && entry.hasLarge);
  return picture ? dataLink(path.join(LARGE_DIR, `${picture.id}.webp`)) : null;
}

module.exports = { buyListPicture, largeProductPicture, productThumb };
