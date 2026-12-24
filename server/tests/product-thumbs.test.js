// The starter pictures: a catalog name gets its own product's picture or none, never another formulation's.
const fs = require('fs');
const path = require('path');
const { largeProductPicture, productThumb } = require('../services/product-thumbs');

const DIR = path.join(__dirname, '..', 'assets', 'product-thumbs');
const LARGE_DIR = path.join(__dirname, '..', 'assets', 'product-pictures-large');
const data = (dir, id) => `data:image/webp;base64,${fs.readFileSync(path.join(dir, `${id}.webp`)).toString('base64')}`;
const link = (id) => `${data(DIR, id)}${fs.existsSync(path.join(LARGE_DIR, `${id}.webp`)) ? `#${id}` : ''}`;

test.each([
  ['Headway Fungicide', 'headway'], ['Headway G', 'headway-g'], ['Dismiss 64 oz', 'dismiss'], ['Dismiss NXT', 'dismiss-nxt'],
  ['Sedgehammer Halosulfuron-methyl 75% Post Emergent Soluble Herbicide', 'sedgehammer'],
  ['Sedgehammer Plus Halosulfuron-Methyl 5% Post Emergent Soluble Herbicide', 'sedgehammer-plus'],
  ['Suspend PolyZone', 'suspend-polyzone'], ['Summit Mosquito Dunk Tablets', 'mosquito-dunks'], ['Bifen I/T', 'bifen-it'],
  ['Kontos Insecticide/Miticide', 'kontos'], ['In2Care Mosquito Station', 'in2care'],
  ['Dylox 6.2 G Granular Insecticide', 'dylox-6-2'], ['Taurus SC', 'taurus-sc'], ['Quali-Pro Strobe Pro SC', 'strobe-pro-sc'],
])('%s shows %s', (name, id) => { expect(productThumb(name)).toBe(link(id)); });

test.each([
  ['ALOFT LC G INSECTICIDE', 'aloft-lc-g'], ['Artavia 2 SC (Azoxy)', 'artavia-2-sc'], ['Atticus Talak 7.9 F', 'talak-7-9-f'],
  ['Bifen XTS', 'bifen-xts'], ['Delta Dust', 'delta-dust'], ['Adjourn SC', 'adjourn-sc'], ['Atticus Gunner', 'gunner'],
  ['BRANDT Indicate 5', 'indicate-5'], ['Conserve SC', 'conserve-sc'], ['Cyper TC', 'cyper-tc'],
  ['Dylox 420 SL T&O Insecticide', 'dylox-420-sl'], ['Endurant PR Turf Colorant', 'endurant-pr'],
  ['Provoke Pro Professional Rat Attractant', 'provoke-rat'], ['Quali-Pro Imidacloprid 2F T&O', 'quali-pro-imidacloprid-2f'],
  ['Quali-Pro T-Nex Plant Growth Regulator', 't-nex'], ['Roundup QuikPro SC', 'roundup-quikpro-sc'], ['Safari 20 SG', 'safari-20-sg'],
  ['Snapshot 2.5TG', 'snapshot-2-5tg'], ['Syngenta Archer Insect Growth Regulator', 'archer'],
  ['Talstar XTRA Granular Insecticide (Verge)', 'talstar-xtra'], ['The Andersons Humic DG', 'andersons-humic-dg'],
  ['Thuricide BT Caterpillar Control', 'thuricide-bt'], ['Tim-bor Professional Insecticide and Fungicide', 'tim-bor'],
  ['Tomcat Bait Chunx with Bromethalin', 'tomcat-chunx-bromethalin'], ['Advion Evolution Cockroach Gel Bait', 'advion-evolution'],
  ['Atticus Antapex WSG', 'antapex-wsg'], ['MGK Crossfire Bed Bug Concentrate', 'crossfire-concentrate'],
  ['HexPro Termite Monitoring Baiting System', 'hexpro'], ['Advance Termite Inspection Cartridge (TIC)', 'advance-termite-inspection-cartridge'], ['LESCO Crosscheck Plus', 'lesco-crosscheck-plus'],
  ['LESCO 20-20-20 Soluble', 'lesco-20-20-20'],
  ['LESCO CarbonPro-L w/ MobilEX Biostimulant Liquid Soil Amendment', 'lesco-carbonpro-l'],
  ['LESCO K-Flow 0-0-25 17% S Turfgrass Liquid Fertilizer', 'lesco-k-flow-0-0-25'], ['LESCO Moisture Manager', 'lesco-moisture-manager'],
  ['LESCO T-Storm 2G Fungicide', 'lesco-t-storm-2g'],
  ['LESCO T-Storm Flowable Thiophanate-Methyl 46.2 Systemic Liquid Fungicide', 'lesco-t-storm-flowable'],
  ['LESCO Tracker Green Spray Indicator Dye', 'lesco-tracker-green'], ['LESCO-Wet Plus Nonionic Wetting Agent', 'lesco-wet-plus'],
  ['LESCO Three-Way Selective Herbicide', 'lesco-three-way'], ['SuffOil-X', 'suffoil-x'], ['Azatin O Biological Insecticide', 'azatin-o'],
  ['Trapper T-Rex Rat Snap Trap', 'trapper-t-rex'], ['Espoma Organic Soil Acidifier', 'espoma-organic-soil-acidifier'],
  ['Espoma Organic Alfalfa Meal 2-0-2', 'espoma-organic-alfalfa-meal'], ['Bloom City Clean Kelp', 'bloom-city-clean-kelp'],
  ['Blue Planet Nutrients Liquid Seaweed .3-.2-1', 'blue-planet-liquid-seaweed'], ['Gravex 20 EW', 'gravex-20-ew'],
  ['General Hydroponics AzaMax (azadirachtin 1.2%)', 'azamax'], ['SUPERthrive Foliage-Pro 9-3-6', 'superthrive-foliage-pro-9-3-6'],
  ['The Andersons 17-0-3 Fertilizer with Grubout Plus', 'andersons-17-0-3-grubout-plus'],
  ['LESCO Chelated Iron Plus', 'lesco-chelated-iron-plus'], ['LESCO Spar-TECH 13-0-0', 'lesco-spar-tech-13-0-0'],
  ['LESCO High Manganese Combo AM 1% Mg 5.75% S 3% Fe 4% Mn Chelated Micronutrient Liquid Fertilizer', 'lesco-high-manganese-combo'],
  ['LESCO 90/10 Nonionic Surfactant', 'lesco-90-10-nonionic-surfactant'], ['LESCO Spar-TECH Micro Mix', 'lesco-spar-tech-micro-mix'],
  ['LESCO Stonewall 4FL Prodiamine 40.7% Pre-Emergent Liquid Herbicide', 'lesco-stonewall-4fl'],
  ['LESCO 8-2-12 100% Poly Plus OPTI Kieserite 4% Mg 9.26% S 0.15% B Palm & Tropical Ornamental Granular Fertilizer',
    'lesco-8-2-12-100-poly-plus-opti-kieserite'],
])('%s shows its own picture', (name, id) => { expect(productThumb(name)).toBe(link(id)); });

// The second pass over every product that had no picture (owner 2026-12-23).
test.each([
  ['ADORN Fungicide', 'adorn'], ['Advion Ant Bait Gel', 'advion-ant-bait-gel'], ['Advion WDG Granular', 'advion-insect-granule'],
  ['Alpine WSG', 'alpine-wsg'], ['Altosid 30 Day Briquets', 'altosid-30-day-briquets'], ['Aprehend', 'aprehend'],
  ['ArborJet Mn-Jet Fe Micros', 'arborjet-mn-jet-fe'], ['ArborJet Tree-Age R10 Insecticide', 'arborjet-tree-age-r10'],
  ['Arborjet Arbor OTC Fungicide 1 oz', 'arborjet-arbor-otc'], ['Arborjet Arbor OTC Fungicide 5 oz', 'arborjet-arbor-otc'],
  ['Arborjet Ima-Jet 10', 'arborjet-ima-jet-10'], ['Arborjet Ima-Jet Systemic Insecticide', 'arborjet-ima-jet'],
  ['Arborjet NUTRIROOT 1 gal', 'arborjet-nutriroot'], ['Arborjet NUTRIROOT 1 qt', 'arborjet-nutriroot'],
  ['Arborjet NUTRIROOT 2.5 gal', 'arborjet-nutriroot'], ['Arborjet PHOSPHO-Jet Systemic Fungicide', 'arborjet-phospho-jet'],
  ['Arborjet Palm-Jet Palm Nutrition', 'arborjet-palm-jet'], ['Arborjet Propizol Injectable Fungicide', 'arborjet-propizol'],
  ['Arborjet Tree-Age G-4 Injectable Insecticide', 'arborjet-tree-age-g4'], ['Atrazine 4L', 'drexel-atrazine-4l'], ['Avid Insecticide', 'avid'],
  ['B&G 1 gal sprayer N124-S', 'b-g-n124-s'], ['BASF Pillar SC Intrinsic Brand Fungicide', 'pillar-sc'],
  ['Badge SC Bactericide/Fungicide', 'badge-sc'], ['Banol Fungicide', 'banol'], ['Barricade 4FL', 'barricade-4fl'],
  ['Barricade 65WG', 'barricade-65wg'], ['Chipco Signature', 'chipco-signature'], ['Compass Fungicide', 'compass'],
  ['Cytogro Liquid Biostimulant', 'cytogro'], ['Distance IGR', 'distance-igr'], ['Dominion 2L 1 gal', 'dominion-2l'],
  ['Dominion 2L 27.5 oz', 'dominion-2l'], ['Eagle 20EW Fungicide', 'eagle-20ew'],
  ['Envu Specticle Flo Pre-Emergent Liquid Herbicide', 'specticle-flo'], ['Floramite Miticide 1 qt', 'floramite-sc'],
  ['Floramite SC/LS 8 oz', 'floramite-sc-ls'], ['Forbid 4F', 'forbid-4f'],
  ['Fusilade II Fluazifop-P-Butyl 24.5% Post Emergent Liquid Herbicide', 'fusilade-ii'], ['Gentrol IGR', 'gentrol-igr'],
  ['Heritage Action Fungicide', 'heritage-action'], ['Heritage TL', 'heritage-tl'], ['Heritage TL Fungicide', 'heritage-tl'],
  ['Hexygon IQ Miticide', 'hexygon-iq'], ['KPHITE 7LP Systemic Fungicide', 'kphite-7lp'],
  ['LESCO 12-0-0 Chelated Iron Plus', 'lesco-chelated-iron-plus'], ['LESCO 5 lb handheld spreader', 'lesco-5-lb-handheld-spreader'],
  ['LESCO 50 lb broadcast spreader', 'lesco-50-lb-broadcast-spreader'], ['LESCO CarbonPro-L w/ MobilE', 'lesco-carbonpro-l'],
  ['LESCO High Manganese Combo Chelated Micronutrients AM 1% Mg 5.75% S 3% Fe 4% Mn Micronutrient Liquid Soil Amendment', 'lesco-high-manganese-combo'],
  ['Mainspring GNL Insecticide', 'mainspring-gnl'], ['Manor', 'manor'], ['Merit 2F', 'merit-2f'], ['Monument 75WG', 'monument-75wg'],
  ['Nufarm Arena 0.25G Clothianidin 0.25 Systemic Granular Insecticide', 'arena-0-25g'], ['Nufarm Cleary 3336F Fungicide', 'cleary-3336f'],
  ['Onslaught Fastcap', 'onslaught-fastcap'], ['Permethrin SFR', 'permethrin-sfr'], ['QP MSM 60DF Turf Herbicide', 'qp-msm'],
  ['Quali-Pro PPZ 14.3 Propiconazole', 'quali-pro-ppz-14-3'], ['Quali-Pro T-Nex (Primo Maxx generic)', 't-nex'],
  ['Segment II Herbicide', 'segment-ii'], ['Shortstop 2SC Plant Growth Regulator for Trees & Shrubs', 'shortstop-2sc'],
  ['Specticle Flo', 'specticle-flo'], ['SpeedZone Southern EW', 'speedzone-southern-ew'], ['Subdue Maxx Fungicide', 'subdue-maxx'],
  ['SureGuard SC', 'sureguard-sc'], ['Suspend SC', 'suspend-sc'], ['T-Zone SE', 't-zone-se'], ['Talus 70 DF IGR', 'talus-70-df'],
  ['Temprid FX', 'temprid-fx'], ['Tenacity Herbicide', 'tenacity'], ['Tenacity Post Emergent Liquid Herbicide', 'tenacity'],
  ['Trelona Compressed Termite Bait Cartridges', 'trelona-compressed-termite-bait'], ['Tribute Total WDG', 'tribute-total'],
  ['Victor Expanded Trigger Rat Snap Trap', 'victor-expanded-trigger-rat'], ['Zylam Insecticide', 'zylam-liquid'],
])('%s has its picture', (name, id) => { expect(productThumb(name)).toBe(link(id)); });

// The Equipment page's machines, by the names on their rows.
test.each([
  ['Udor KAPPA-55/GR5 Pump + Honda GX160', 'udor-kappa-55-gr5-honda-gx160'], ['Udor KAPPA-55/GR5 & Honda GX160 Engine Assembly', 'udor-kappa-55-gr5-honda-gx160'],
  ['Udor KAPPA-18/12-HP Volt Diaphragm Pump', 'udor-kappa-18-12-hp'], ['Hannay Powered Hose Reel', 'hannay-electric-hose-reel'],
  ['Hannay Reel #1 + 300ft Line', 'hannay-electric-hose-reel'], ['FlowZone Typhoon 2.5 #1', 'flowzone-typhoon-2-5'], ['FlowZone Typhoon 3.0 #1', 'flowzone-typhoon-3'],
  ['110-Gallon Spray Tank #2', '110-gallon-spray-tank'], ['LESCO Lawn Spray Gun', 'lesco-lawn-spray-gun'],
])('%s shows its machine', (name, id) => { expect(productThumb(name)).toBe(link(id)); });

test.each(['FlowZone soil injector kit', 'Udor KAPPA-55/GR8', 'LESCO MAG1 Original Spray Gun', 'Ford Transit 250 AWD', '65-Gallon Fresh Water Tank'])(
  '%s has no picture', (name) => { expect(productThumb(name)).toBeNull(); });

// Sister products: another formulation, analysis or brand that must stay blank until it has its own picture.
test.each([
  'Aloft LC SC', 'Aloft GC G', 'Artavia Xcel', 'Atticus Talak G', 'Talak 25.1 XTS', 'Bifen L/P', 'Cyper WSP', 'Conserve Naturalyte',
  'Dylox', 'Endurant Premium', 'Endurant Fairway', 'Provoke Mouse Attractant', 'Imidacloprid 2F Select', 'Roundup QuikPro',
  'Snapshot DG', 'Talstar EZ', 'Thuricide', 'Tomcat All-Weather Bait Chunx', 'Crossfire Aerosol', 'Mini T-Rex Mouse Trap', 'Trapper T-Rex iQ',
  'The Andersons 17-0-3 Fertilizer', 'LESCO 24-0-11 with PolyPlus OPTI', 'LESCO 24-2-11 50% NOS Plus BIO 6% Fe',
  'LESCO 0-0-62 AM MOP Turfgrass Soluble Fertilize', 'LESCO 20-0-0 60% CRN Plus Micros Turfgrass Liquid Fertilizer', 'LESCO Crosscheck PL',
  'LESCO Tracker Max Blue', 'LESCO T-Storm Fungicide', 'LESCO Stonewall 4L Prodiamine 40.7%', 'LESCO Stonewall 0-0-7',
  'LESCO 8-2-12 90% PolyPlus OPTI45', 'LESCO Chelated AM + Micros', 'LESCO Spar-TECH 5-0-20', 'SUPERthrive Original', 'Bloom City Cal-Mag', 'Blue Planet Nutrients Easy Weed',
  'Espoma Organic Kelp Meal', 'Gravex G', 'Onslaught', 'Permethrin SFR Plus', 'Permethrin 36.8', 'Advion Ant Gel Station', 'Advion WDG',
  'Arborjet Ima-Jet Canada', 'Arborjet Tree-Age', 'Barricade 65 DG', 'Dominion Tree & Shrub', 'Heritage', 'Merit 75 WP', 'Merit 0.5 G',
  'Specticle G', 'Specticle Total', 'Suspend', 'Talus', 'Zylam 20SG Systemic Turf Insecticide', 'Cleary 3336 EG',
  'T-Zone', 'SpeedZone EW', 'Subdue GR', 'SureGuard', 'Tenacity Pro', 'Gentrol Point Source', 'Atrazine 90DF', 'Loveland Atrazine 4L',
  'LESCO Atrazine 0.92% 20-0-20 25% PolyPlus OPTI45 6% Fe Post-Emergent Herbicide Plus Fertilizer', 'LESCO 80 lb broadcast spreader',
  '46-0-0 Urea Professional Fertilizer', 'Victor Mouse Snap Trap', 'Quali-Pro MSM 25 OD',
])('%s stays without a picture', (name) => { expect(productThumb(name)).toBeNull(); });

test.each(['Acelepryn G', 'Dismiss South', 'LESCO Dimension 0.21% 18-0-10', 'Atticus Talak', 'Termidor HE', '', null])('%s has no picture', (name) => {
  expect(productThumb(name)).toBeNull();
});

test('the more specific picture wins, whatever order the files are listed in', () => {
  const files = fs.readdirSync(DIR);
  const { readdirSync } = fs;
  jest.spyOn(fs, 'readdirSync').mockImplementation((dir) => (dir === DIR ? [...files].sort((a, b) => a.length - b.length) : readdirSync(dir)));
  jest.isolateModules(() => {
    expect(require('../services/product-thumbs').productThumb('Arborjet Ima-Jet 10')).toBe(link('arborjet-ima-jet-10'));
  });
  jest.restoreAllMocks();
});

test('every picture is small', () => {
  for (const file of fs.readdirSync(DIR)) expect(fs.statSync(path.join(DIR, file)).size).toBeLessThan(8000);
});

test('a picture with a large version names it, and only a listed name is answered', () => {
  expect(productThumb('Acelepryn')).toMatch(/#acelepryn$/);
  expect(largeProductPicture('acelepryn')).toBe(data(LARGE_DIR, 'acelepryn'));
  expect(productThumb('Avid')).not.toContain('#');
  for (const name of ['avid', 'nope', '../product-thumbs/avid', ['acelepryn'], '']) expect(largeProductPicture(name)).toBeNull();
});

test('every large picture belongs to a small one and stays under 150 KB', () => {
  for (const file of fs.readdirSync(LARGE_DIR)) {
    expect(fs.existsSync(path.join(DIR, file))).toBe(true);
    expect(fs.statSync(path.join(LARGE_DIR, file)).size).toBeLessThan(150_000);
  }
});
