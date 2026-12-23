// The starter pictures: a catalog name gets its own product's picture or none, never another formulation's.
const fs = require('fs');
const path = require('path');
const { productThumb } = require('../services/product-thumbs');

const DIR = path.join(__dirname, '..', 'assets', 'product-thumbs');
const link = (id) => `data:image/webp;base64,${fs.readFileSync(path.join(DIR, `${id}.webp`)).toString('base64')}`;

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
  ['HexPro Termite Monitoring Baiting System', 'hexpro'], ['LESCO Crosscheck Plus', 'lesco-crosscheck-plus'],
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

// Sister products: another formulation, analysis or brand that must stay blank until it has its own picture.
test.each([
  'Aloft LC SC', 'Aloft GC G', 'Artavia Xcel', 'Atticus Talak G', 'Talak 25.1 XTS', 'Bifen L/P', 'Cyper WSP', 'Conserve Naturalyte',
  'Dylox', 'Endurant Premium', 'Endurant Fairway', 'Provoke Mouse Attractant', 'Imidacloprid 2F Select', 'Roundup QuikPro',
  'Snapshot DG', 'Talstar EZ', 'Thuricide', 'Tomcat All-Weather Bait Chunx', 'Crossfire Aerosol', 'Mini T-Rex Mouse Trap', 'Trapper T-Rex iQ',
  'The Andersons 17-0-3 Fertilizer', 'LESCO 24-0-11 with PolyPlus OPTI', 'LESCO 24-2-11 50% NOS Plus BIO 6% Fe',
  'LESCO 0-0-62 AM MOP Turfgrass Soluble Fertilize', 'LESCO 20-0-0 60% CRN Plus Micros Turfgrass Liquid Fertilizer', 'LESCO Crosscheck PL',
  'LESCO Tracker Max Blue', 'LESCO T-Storm Fungicide', 'LESCO Stonewall 4L Prodiamine 40.7%', 'LESCO Stonewall 0-0-7',
  'LESCO 8-2-12 90% PolyPlus OPTI45', 'LESCO Chelated AM + Micros', 'LESCO Spar-TECH 5-0-20', 'SUPERthrive Original', 'Bloom City Cal-Mag', 'Blue Planet Nutrients Easy Weed',
  'Espoma Organic Kelp Meal', 'Gravex G',
])('%s stays without a picture', (name) => { expect(productThumb(name)).toBeNull(); });

test.each(['Acelepryn G', 'Dismiss South', 'LESCO Dimension 0.21% 18-0-10', 'Atticus Talak', 'Termidor HE', '', null])('%s has no picture', (name) => {
  expect(productThumb(name)).toBeNull();
});

test('every picture is small', () => {
  for (const file of fs.readdirSync(DIR)) expect(fs.statSync(path.join(DIR, file)).size).toBeLessThan(8000);
});
