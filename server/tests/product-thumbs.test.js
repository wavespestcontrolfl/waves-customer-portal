// The starter pictures: a catalog name gets its own product's picture or none, never another formulation's.
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { buyListPicture, largeProductPicture, productThumb } = require('../services/product-thumbs');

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
  ['ALOFT LC G INSECTICIDE', 'aloft-lc-g'], ['Artavia 2 SC (Azoxy)', 'artavia-2-sc'], ['Atticus Talak 7.9 F', 'talak-7-9-f'], ['Atticus Talak', 'talak-7-9-f'], ['Tekko Trio', 'tekko-trio'],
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

// Added 2026-12-27, the day they joined the catalog.
test.each([
  ['PT Wasp-Freeze II', 'pt-wasp-freeze-ii'], ['CimeXa Insecticide Dust', 'cimexa'], ['Extinguish Plus', 'extinguish-plus'],
  ['Maxforce Complete Granular Insect Bait', 'maxforce-complete'], ['PT Alpine Fly Bait', 'pt-alpine-fly-bait'],
  ['Xonerate 2SC Herbicide', 'xonerate-2sc'], ['DYNOMYCO Mycorrhizae (granular)', 'dynomyco'],
])('%s shows its own picture', (name, id) => { expect(productThumb(name)).toBe(link(id)); });

// Owner 2026-12-27: "everything with a product needs to have the picture".
test('every product a protocol names has a picture', () => {
  const named = new Set();
  JSON.stringify(require('../config/protocols.json'), (key, value) => { if (key === 'product' && typeof value === 'string') named.add(value); return value; });
  expect(named.size).toBeGreaterThan(20);
  expect([...named].filter((name) => !productThumb(name))).toEqual([]);
});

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

// The third pass over what was still blank (owner 2026-12-25).
test.each([
  ['Biokleen Bac-Out Carpet Stain + Odor Remover', 'biokleen-bac-out'], ['46-0-0 Urea Professional Fertilizer', '46-0-0-urea'],
  ['In2Care In2Mix Refill Sachets', 'in2care-in2mix-refill-sachets'], ['Azoxy 50WDG Select', 'azoxy-50wdg-select'], ['Bifenamite 2SC', 'bifenamite-2sc'],
  ['D-Fense Dust', 'd-fense-dust'], ['Defiance IGR', 'defiance-igr'], ['Fludioxonil SC Fungicide', 'fludioxonil-sc'], ['Halo 75WDG Select', 'halo-75wdg-select'],
  ['JT Eaton Bait Block 2G', 'jt-eaton-bait-block-2g'], ['LESCO Bandit 2F', 'lesco-bandit-2f'], ['Navigator SC', 'navigator-sc'],
  ['Quali-Pro Abamectin 0.15 EC', 'quali-pro-abamectin-0-15-ec'], ['Quali-Pro Mefenoxam 2 AQ', 'quali-pro-mefenoxam-2-aq'],
  ['Quali-Pro Myclobutanil 20EW T&O', 'quali-pro-myclobutanil-20ew-t-o'], ['Quali-Pro Prodiamine 4L', 'quali-pro-prodiamine-4l'],
  ['Quali-Pro T/I 2.5 G', 'quali-pro-t-i-2-5-g'], ['Sulfentrazone 4SC Select', 'sulfentrazone-4sc-select'], ['Torocity Herbicide', 'torocity'],
  ['LESCO Stonewall 4L Herbicide', 'lesco-stonewall-4l'], ['Verdana Organic Cold-Pressed Neem Oil', 'verdana-organic-cold-pressed-neem-oil'],
  ['Pesticide application sign 4x5 (yard sign card)', 'pesticide-application-sign-4x5-yard-sign-card'],
  ['Yard sign stake 16in plastic (Blackburn)', 'yard-sign-stake-16in-plastic-blackburn'], ['Harris 30% Vinegar Concentrate', 'harris-30-vinegar-concentrate'],
  ['Sodium hypochlorite 12.5% (liquid chlorine)', 'sodium-hypochlorite-12-5'], ['Elector PSP', 'elector-psp'], ['PGF Complete 16-4-8', 'pgf-complete-16-4-8'],
  ['LESCO Manicure 6FL Contact Fungicide', 'lesco-manicure-6fl'], ['Alligare Diquat Herbicide', 'alligare-diquat'],
  ['Alligare Triclopyr 4 Ester', 'alligare-triclopyr-4-ester'], ['LESCO Triclopyr 4 Ester', 'lesco-triclopyr-4-ester'],
  ['Corteva Turflon Ester Ultra', 'turflon-ester-ultra'], ['AzProp Select Fungicide', 'azprop-select'], ['Azoxy 2SC Select', 'azoxy-2sc-select'],
  ['DiPel PRO DF Biological Insecticide', 'dipel-pro-df'], ['LESCO Prosecutor Pro', 'lesco-prosecutor-pro'],
  ['LESCO Prosecutor ProLong Total', 'lesco-prosecutor-prolong-total'], ['Octane 2% SC', 'octane-2-sc'], ['Prograss EC 180', 'prograss-ec'],
  ['Quali-Pro 2-D', 'quali-pro-2-d'], ['Quali-Pro 2DQ', 'quali-pro-2dq'], ['Quali-Pro Dithiopyr 2EW', 'quali-pro-dithiopyr-2ew'],
  ['Ranger Pro Herbicide', 'ranger-pro'], ['Roundup ProMax', 'roundup-promax'], ['Roundup QuikPRO Dry', 'roundup-quikpro-dry'],
  ['Roundup QuikPRO Dry Dose Pak (15 x 1.5 oz)', 'roundup-quikpro-dry-dose-pak'], ['TriStar 8.5 SL Insecticide', 'tristar-8-5-sl'],
  ['Insignia SC Intrinsic', 'insignia-sc-intrinsic'], ['LESCO Spectator T&O', 'lesco-spectator-t-o'], ['Reliant Systemic Fungicide', 'reliant-systemic-fungicide'],
  ['Atticus Sertay', 'sertay'], ['Heritage WDG', 'heritage-wdg'], ['Arena S.E. 50 WDG Insecticide 2.5 lb. (Florida Only)', 'arena-s-e-50-wdg'],
  ['Surf-AC 910 Nonionic Surfactant', 'surf-ac-910'], ['Southern Ag Surfactant for Herbicides (Non-Ionic)', 'southern-ag-surfactant-for-herbicides'],
  ['Southern Ag Manganese Sulfate', 'southern-ag-manganese-sulfate'], ['Vulcan Blue Nitrile Gloves (box)', 'vulcan-blue-nitrile-gloves'],
])('%s shows its picture', (name, id) => { expect(productThumb(name)).toBe(link(id)); });

// The shop pictures saved for what was still blank, tools and supplies among them (2026-12-25).
test.each([
  ['ALORAIR 600 CFM air mover', 'alorair-600-cfm-air-mover'],
  ['Anyhall live rat trap (cage)', 'anyhall-live-rat-trap-cage'],
  ['Apple iPad 7th gen (renewed)', 'apple-ipad-7th-gen-renewed'],
  ['Apple MacBook Air 13 in 2020 (M1, 8 GB, 256 GB)', 'apple-macbook-air-13-2020-m1'],
  ['Apple MacBook Air 13 in (M5)', 'apple-macbook-air-13-in-m5'],
  ['Bouncie GPS tracker (vehicle)', 'bouncie-gps-tracker-vehicle'],
  ['Chapin 8740A hand shaker spreader', 'chapin-8740a-hand-shaker-spreader'],
  ['Dolibest sod plugger', 'dolibest-sod-plugger'],
  ['Evolution 7-1/4 in circular saw', 'evolution-7-1-4-in-circular-saw'],
  ['Flexzilla Pro hose 1/2 in x 250 ft', 'flexzilla-pro-hose-1-2-in-x-250-ft'],
  ['Flowzone 18 in quick-connect wand', 'flowzone-18-in-quick-connect-wand'],
  ['FlowZone Soil Injector Kit', 'flowzone-soil-injector-kit'],
  ['GopherHawk gopher + mole trap', 'gopherhawk-gopher-mole-trap'],
  ['Green Garde Heavy Duty Root Feeder', 'green-garde-heavy-duty-root-feeder'],
  ['Green Garde JD9-C High Pressure Spray Gun', 'green-garde-jd9-c-high-pressure-spray-gun'],
  ['Hannay hose reel guide', 'hannay-hose-reel-guide'],
  ['Havahart 1085 large live trap', 'havahart-1085-large-live-trap'],
  ['JT Eaton insecticidal hand duster (red)', 'jt-eaton-insecticidal-hand-duster-red'],
  ['JT Eaton Pro Line aluminum extension pole 20 ft', 'jt-eaton-pro-line-extension-pole-20-ft'],
  ['Lenovo IdeaPad Slim 3 Chromebook', 'lenovo-ideapad-slim-3-chromebook'],
  ['LESCO 80 lb broadcast spreader (stainless)', 'lesco-80-lb-broadcast-spreader-stainless'],
  ['LESCO universal spreader caddy', 'lesco-universal-spreader-caddy'],
  ['MaBoltx hopper cover for LESCO 80 lb spreader', 'maboltx-hopper-cover-lesco-80-lb'],
  ['Milwaukee M18 Rover work light', 'milwaukee-m18-rover-work-light'],
  ['NOCO GENIUS2D onboard charger', 'noco-genius2d-onboard-charger'],
  ['Oakley Meta HSTN camera glasses (Clear / Transitions Grey)', 'oakley-meta-hstn-clear'],
  ['Pro-Trade 1 gal handheld sprayer', 'pro-trade-1-gal-handheld-sprayer'],
  ['Pulmic 16.4 ft Telescopic Sprayer Wand', 'pulmic-16-4-ft-telescopic-sprayer-wand'],
  ['Ray-Ban Meta Wayfarer Gen 3 camera glasses (Shiny Black / Transitions Grey)', 'ray-ban-meta-wayfarer-gen-3-shiny-black'],
  ['Rhino USA 2-inch Anti-Rattle Hitch Tightener', 'rhino-usa-hitch-tightener'],
  ['SanDisk 128GB High Endurance microSD card (dash cam)', 'sandisk-128gb-high-endurance-microsd'],
  ['Tapo 2K pan/tilt security camera', 'tapo-2k-pan-tilt-security-camera'],
  ['Victron 500VA inverter (truck)', 'victron-500va-inverter-truck'],
  ['Victron Orion-XS DC-DC charger (truck)', 'victron-orion-xs-dc-dc-charger-truck'],
  ['VIOFO A229 Plus 2CH dash cam (front + cab)', 'viofo-a229-plus-2ch-dash-cam'],
  ['Weize Group 31M AGM battery (truck)', 'weize-group-31m-agm-battery-truck'],
  ['WYZE Cam v4 security camera', 'wyze-cam-v4-security-camera'],
  ['Yakima BackSwing 2-inch Swing-Away Hitch Adapter', 'yakima-backswing'],
  ['YAMATIC pressure washer gun 5000 PSI', 'yamatic-pressure-washer-gun-5000-psi'],
  ['Asenra Insecticide', 'asenra-insecticide'],
  ['BRANDT Agra Sol Micro Mix', 'brandt-agra-sol-micro-mix'],
  ['Chemical-resistant gloves, flocked nitrile (pair)', 'flocked-nitrile-gloves'],
  ['EVO Express Rodent Bait Station', 'evo-express'],
  ['JT Eaton Double Jeopardy Glue Board (72-pack)', 'jt-eaton-double-jeopardy'],
  ['LESCO 0-0-16 Palm & Tropical Ornamental Fertilizer (#510513)', 'lesco-professional-fertilizer-bag'],
  ['LESCO 0-0-18 Bio KMAG 1% Fe 1% Mg 1% Mn 2.17% S Organic Turf Granular Fertilizer', 'lesco-professional-fertilizer-bag'],
  ['LESCO 0-0-62 AM MOP Turfgrass Soluble Fertilize', 'lesco-professional-fertilizer-bag'],
  ['LESCO 17-0-10 50% CRN Mini Granular', 'lesco-professional-fertilizer-bag'],
  ['LESCO 20-0-0 60% CRN Plus Micros Turfgrass Liquid Fertilizer', 'lesco-20-0-0-crn-plus-micros'],
  ['LESCO 24-0-10 75% PolyPlus OPTI45 Spar-TECH 10% Cl MOP Turfgrass Granular Fertilizer 50 lb. Bag', 'lesco-professional-fertilizer-bag'],
  ['LESCO 8-0-10 100% PolyPlus Landscape', 'lesco-professional-fertilizer-bag'],
  ['LESCO 8-0-10 50% PolyPlus OPTI45 Spar-TECH 1% Fe 1% Mg 1% Mn 0.1% B KMAG Palm & Tropical Ornamental Granular Fertilizer', 'lesco-8-0-10-opti45-palm-tropical'],
  ['LESCO 9-0-24 56% PolyPlus', 'lesco-professional-fertilizer-bag'],
  ['LESCO Black Out 0-0-24 AM Spar-TECH', 'lesco-professional-fertilizer-bag'],
  ['LESCO Green Flo 6-0-0 10% Ca', 'lesco-green-flo-6-0-0'],
  ['LESCO Nutra-TECH 0-0-20 K-Acetate Turfgrass Liquid Fertilizer', 'lesco-nutra-tech-0-0-20'],
  ['LESCO Nutra-TECH T&O Micronutrient Package', 'lesco-nutra-tech-micronutrient-package'],
  ['LESCO Stonewall 0.37% 18-0-10', 'lesco-fertilizer-plus-pre-emergent-bag'],
  ['LESCO Stonewall 0.43% 15-0-15 50% PolyPlus OPTI45 Pre-Emergent Plus Fertilizer', 'lesco-fertilizer-plus-pre-emergent-bag'],
  ['Medtecs disposable coverall (hazmat suit)', 'medtecs-disposable-coverall-hazmat-suit'],
  ['M-Pede Insecticidal Soap', 'm-pede-insecticidal-soap'],
  ['Rain gauge 1.5 in (yellow, for customers)', 'rain-gauge-1-5-in-yellow-for-customers'],
  ['Sod Pods St. Augustine Floratam Grass Plugs (64-count)', 'sod-pods-floratam-64-count'],
  ['TruFuel 50:1 Pre-Mixed Fuel + Oil (2-cycle)', 'trufuel-50-1-pre-mixed-fuel-oil-2-cycle'],
  ['Vendra II Herbicide', 'vendra-ii-herbicide'],
  ['Victor Mouse Snap Trap', 'victor-mouse-snap-trap'],
  ['VITEVER cobweb duster head (twist-on)', 'vitever-cobweb-duster-head-twist-on'],
  ['Yard sign sticker 4x5 "Serviced by Waves"', 'yard-sign-sticker-4x5-serviced-by-waves'],
  ['GopherHawk gopher + mole trap set #2', 'gopherhawk-gopher-mole-trap'],
])('%s shows its shop picture', (name, id) => { expect(productThumb(name)).toBe(link(id)); });

// Supplies and hand tools, by the names on their rows (owner 2026-12-25).
test.each([
  ['3M half-face respirator with pink/yellow cartridges', '3m-half-face-respirator-pink-yellow-cartridges'],
  ['50-Gallon Fresh Water Tank', 'romotech-water-tank-50-gal'],
  ['AIDY-PRO hardware case (screws and anchors)', 'aidy-pro-hardware-case'],
  ['ASI 502 silicone sealant (10.2 oz)', 'asi-502-silicone-sealant'],
  ['Adjustable wrench (gray and orange grip)', 'adjustable-wrench-gray-and-orange-grip'],
  ['Adjustable wrench (red grip)', 'adjustable-wrench-red-grip'],
  ['Airofog Airo Pro 1 gal sprayer (18 in)', 'airofog-airo-pro-1-gal-sprayer'],
  ['Airofog ULV 120 Flex cold fogger', 'airofog-ulv-120-flex-cold-fogger'],
  ['Anvil 47 in post hole digger', 'anvil-47-in-post-hole-digger'],
  ['Anvil smooth rod caulk gun 10 oz (orange)', 'anvil-smooth-rod-caulk-gun-10-oz-orange'],
  ['B&G Bulb Dust-R hand duster', 'b-g-bulb-dust-r-hand-duster'],
  ['BLACK+DECKER 20V battery charger', 'black-decker-20v-battery-charger'],
  ['BLACK+DECKER 20V cordless drill', 'black-decker-20v-cordless-drill'],
  ['Caulk gun (red)', 'caulk-gun-red'],
  ['Channellock tongue-and-groove pliers (blue grips)', 'channellock-tongue-and-groove-pliers'],
  ['ChemArmor CR22 chemical gloves, 10/XL (pair)', 'chemarmor-cr22-chemical-gloves'],
  ['Claw hammer', 'claw-hammer'],
  ['Commercial Electric 14 in black cable ties (20-pack)', 'commercial-electric-14-in-black-cable-ties'],
  ['Commercial Electric 8 in mounting cable ties, natural (10-pack)', 'commercial-electric-8-in-mounting-cable-ties'],
  ['Craftsman tin snips', 'craftsman-tin-snips'],
  ['Curt Class III 2-inch hitch receiver', 'curt-class-iii-2-inch-hitch-receiver'],
  ['DAP Alex Plus acrylic latex caulk, white (10.1 oz)', 'dap-alex-plus-white'],
  ['DAP DryDex spackling (tub)', 'dap-drydex-spackling'],
  ['DAP Plastic Wood-X, 5.5 oz (wood filler)', 'dap-plastic-wood-x'],
  ['DAP Concrete sealant, gray (tube)', 'dap-concrete-sealant-gray'],
  ['DIIG bow rake 63 in, 17 tines', 'diig-bow-rake'],
  ['Drain cleaning water bladder (hose attachment)', 'drain-cleaning-water-bladder'],
  ['Duct tape, gray (roll)', 'duct-tape-gray'],
  ['FlowZone 5-in-1 nozzle attachment', 'flowzone-5-in-1-nozzle-attachment'],
  ['FlowZone battery charger #1', 'flowzone-battery-charger'],
  ['FlowZone battery charger #2', 'flowzone-battery-charger'],
  ['FlowZone battery charger #3', 'flowzone-battery-charger'],
  ['FlowZone battery charger #4', 'flowzone-battery-charger'],
  ['FlowZone mounted sprayer rack (2.5 and 4 gal)', 'flowzone-mounted-sprayer-rack'],
  ['Full-face gas mask (reusable respirator)', 'full-face-gas-mask-reusable-respirator'],
  ['Fuller slip-joint pliers (yellow grips)', 'fuller-slip-joint-pliers-yellow-grips'],
  ['GE Seal & Fill caulk (10 oz)', 'ge-seal-fill-caulk'],
  ['GE Supreme Silicone sealant (black tube)', 'ge-supreme-silicone-black'],
  ['GE all-purpose silicone, window and door (10.1 oz)', 'ge-all-purpose-silicone-window-door'],
  ['GreenHealth Peppermint Essential Oil (Mentha arvensis)', 'greenhealth-peppermint-essential-oil'],
  ['Goof Off Pro Strength remover (small can)', 'goof-off-pro-strength-small-can'],
  ['Goof Off Pro Strength remover (spray can)', 'goof-off-pro-strength-spray'],
  ['Gorilla construction adhesive, clear (squeeze tube)', 'gorilla-construction-adhesive-clear'],
  ['Great Stuff Gaps & Cracks foam (can)', 'great-stuff-gaps-cracks'],
  ['Great Value Distilled White Vinegar', 'great-value-distilled-white-vinegar'],
  ['HANPEX 12 in hacksaw', 'hanpex-12-in-hacksaw'],
  ['HDX 6-in-1 screwdriver (orange handle)', 'hdx-6-in-1-screwdriver-orange-handle'],
  ['Havahart 1079SR large live trap #1', 'havahart-1079sr-large-live-trap'],
  ['Havahart 1079SR large live trap #2', 'havahart-1079sr-large-live-trap'],
  ['Homax Pro Grade wall texture, orange peel (25 oz)', 'homax-pro-grade-orange-peel'],
  ['Hoover Commercial shoulder vacuum', 'hoover-commercial-shoulder-vacuum'],
  ['Husky heavy-duty staple gun (black)', 'husky-heavy-duty-staple-gun-black'],
  ['Johnson steel framing square', 'johnson-steel-framing-square'],
  ['Kirkland Signature 5W-30 Full Synthetic Motor Oil', 'kirkland-signature-5w-30-full-synthetic-motor-oil'],
  ['Klein 1005 crimping and cutting tool (red grips)', 'klein-1005-crimping-and-cutting-tool'],
  ['Klein pliers (gray and yellow grips)', 'klein-pliers-gray-and-yellow-grips'],
  ['Kobalt pick mattock (blue handle)', 'kobalt-pick-mattock-blue-handle'],
  ['LESCO Green Flo Phyte Plus 0-0-26 + Micros Liquid Fertilizer', 'lesco-green-flo-phyte-plus-0-0-26'],
  ['LESCO hopper cover for 50 lb spreader', 'lesco-hopper-cover-50-lb'],
  ['LEVEL5 paint and mud mixer 13 in (drill attachment)', 'level5-paint-and-mud-mixer-13-in'],
  ['LESCO Premium 1 gal handheld sprayer', 'lesco-premium-1-gal-handheld-sprayer'],
  ['LONGADS professional bee suit', 'longads-professional-bee-suit'],
  ['Lichtund soil probe 12 in (T-handle, stainless)', 'lichtund-soil-probe-12-in'],
  ['Little Giant Multi ladder 14 ft reach (300 lb)', 'little-giant-multi-ladder-14-ft-reach'],
  ['Loctite PL Marine Fast Cure adhesive sealant (tube)', 'loctite-pl-marine-fast-cure'],
  ['Loctite Power Grab Ultimate adhesive (tube)', 'loctite-power-grab-ultimate'],
  ['MasiStranth 14 in black zip ties with screw hole (200-pack)', 'masistranth-14-in-black-zip-ties-with-screw-hole'],
  ['Milwaukee M12/M18 battery charger #2', 'milwaukee-m12-m18-battery-charger'],
  ['Milwaukee M18 CP1.5 battery #1', 'milwaukee-m18-cp1-5-battery'],
  ['Milwaukee M18 CP1.5 battery #2', 'milwaukee-m18-cp1-5-battery'],
  ['Milwaukee M18 High Output battery kit (two 6.0 Ah + charger)', 'milwaukee-m18-high-output-battery-kit'],
  ['Milwaukee M18 High Output battery kit (one 6.0 Ah + charger)', 'milwaukee-m18-high-output-battery-kit'], ['Trelona bait station key #2', 'trelona-bait-station-key'],
  ['Milwaukee M18 drill driver', 'milwaukee-m18-drill-driver'],
  ['Milwaukee M18 impact driver', 'milwaukee-m18-impact-driver'],
  ['Milwaukee M18 leaf blower', 'milwaukee-m18-leaf-blower'],
  ['Milwaukee M18 multi-tool', 'milwaukee-m18-multi-tool'],
  ['Milwaukee Shockwave right angle drill adapter', 'milwaukee-shockwave-right-angle-drill-adapter'],
  ['Milwaukee locking pliers', 'milwaukee-locking-pliers'],
  ['Milwaukee magnetic nut driver with bit holder', 'milwaukee-magnetic-nut-driver'],
  ['Multi-tool blade set in Milwaukee case', 'multi-tool-blade-set-milwaukee-case'],
  ['NBWAN respirator gas mask', 'nbwan-respirator-gas-mask'],
  ['Outlite flashlight #1', 'outlite-flashlight'],
  ['Outlite flashlight #2', 'outlite-flashlight'],
  ['Ozone generator 45,000 mg/h', 'ozone-generator-45-000-mg-h'],
  ['Pen+Gear #10 self-seal envelopes (250-count box)', 'pen-gear-10-self-seal-envelopes'],
  ['Rivet nut tool kit, 1/4-20 (hand tool)', 'rivet-nut-tool-kit-1-4-20'],
  ['SORANGEUN auger drill bit 1.6 x 16.5 in', 'sorangeun-auger-drill-bit'],
  ['Samsung S5 34 in monitor', 'samsung-s5-34-in-monitor'],
  ['Scepter SmartControl gas can (red)', 'scepter-smartcontrol-gas-can-red'],
  ['Screwdriver (gray and orange handle)', 'screwdriver-gray-and-orange-handle'],
  ['Socket ratchet with socket', 'socket-ratchet-with-socket'],
  ['Stanley PowerLock 25 ft tape measure', 'stanley-powerlock-25-ft-tape-measure'],
  ['Swan 70% Isopropyl Alcohol', 'swan-70-isopropyl-alcohol'],
  ['Trigger spray bottle', 'trigger-spray-bottle'],
  ['Voipvvii folding hand truck (500 lb, 6 wheels)', 'voipvvii-folding-hand-truck'],
  ['WD-40 (spray can)', 'wd-40'],
  ['Wiss 3-1/4 in offset hand seamer', 'wiss-3-1-4-in-offset-hand-seamer'],
  ['XINGO 20 in black zip ties (100-pack)', 'xingo-20-in-black-zip-ties'],
  ['Xerographic copy paper (ream)', 'xerographic-copy-paper'],
  ['YEAHOME 4-in-1 staple gun (yellow)', 'yeahome-4-in-1-staple-gun'],
  ['Zircon stud finder', 'zircon-stud-finder'],
])('%s shows its shelf or tool picture', (name, id) => { expect(productThumb(name)).toBe(link(id)); });

// The last blanks (owner 2026-12-26).
test.each([
  ['Trelona bait station key', 'trelona-bait-station-key'], ['Trelona', 'trelona'], ['LESCO 6-0-0 Liquid', 'lesco-6-0-0-liquid'],
  ['LESCO Chelated AM + Micros Turf & Ornamental Liquid Micronutrient', 'lesco-chelated-am'],
  ['LENOX oscillating multi-tool blades (pack)', 'oscillating-multi-tool-blades'], ['Black+Decker 10 ft tape measure', 'black-decker-10-ft-tape-measure'],
  ['Shovel (blue handle, orange blade)', 'kobalt-trenching-spade'],
  ['Chelated Liquid Iron (brand TBD)', 'southern-ag-chelated-liquid-iron'], ['LESCO Chelated Iron Plus', 'lesco-chelated-iron-plus'],
  ['Sskzchh trailer ladder rack, steel side mount (pair, 400 lb)', 'sskzchh-trailer-ladder-rack'],
  ['Termite protection notice sticker 5.5x4', 'termite-protection-notice-sticker'],
])('%s shows its picture and no other', (name, id) => { expect(productThumb(name)).toBe(link(id)); });

// The tools, spare parts and shop supplies added from the owner's orders (owner 2026-12-27: "add pcitures"). Each shows its own listing's photo.
test.each([
  ['7-in-1 soil test meter', '7-in-1-soil-test-meter'], ['ACCUPOUR measuring pitcher 8 oz', 'accupour-measuring-pitcher-8-oz'],
  ['Bezall measuring spoons (1 to 15 g)', 'bezall-measuring-spoons-1-to-15-g'],
  ['Bora-Care 12V Attic Sprayer', 'bora-care-12v-attic-sprayer'], ['Bora-Care', 'bora-care'],
  ['Briidea 12V wireless sprayer remote', 'briidea-12v-wireless-sprayer-remote'],
  ['DC Cargo E-track rail kit 3 ft (2-pack)', 'dc-cargo-e-track-rail-kit-3-ft-2-pack'],
  ['ePackageSupply 5 gal bucket with screw-on lid', 'epackagesupply-5-gal-bucket-with-screw-on-lid'],
  ['JUKMO tactical work belt (blue, medium)', 'jukmo-tactical-work-belt-blue-medium'],
  ['KURUI metal wall hooks (6-pack)', 'kurui-metal-wall-hooks-6-pack'],
  ['Master Magnetics magnetic tool bar 24 in', 'master-magnetics-magnetic-tool-bar-24-in'],
  ['MOCA ratchet tie-down straps (blue)', 'moca-ratchet-tie-down-straps-blue'],
  ['MorScan E-track J hooks (6-pack)', 'morscan-e-track-j-hooks-6-pack'],
  ['RoadHero collapsible safety cones 18 in (set of 4)', 'roadhero-collapsible-safety-cones-18-in-set-of-4'],
  ['SEAFLO accumulator tank (125 PSI)', 'seaflo-accumulator-tank-125-psi'],
  ['tatoko DC motor speed controller 40A #1', 'tatoko-dc-motor-speed-controller-40a'],
  ['tatoko DC motor speed controller 40A #2', 'tatoko-dc-motor-speed-controller-40a'],
  ['TGFTGF Torx impact bit set (31-piece)', 'tgftgf-torx-impact-bit-set-31-piece'],
  ['WORKPRO nail and center punch set (4-piece)', 'workpro-nail-and-center-punch-set-4-piece'],
  ['YunTuo safety goggles (2-pack)', 'yuntuo-safety-goggles-2-pack'], ['YUWANTING stainless broom holder', 'yuwanting-stainless-broom-holder'],
  ['Backpack sprayer replacement straps', 'backpack-sprayer-replacement-straps'],
  ['Battery post cable terminals, 3 way', 'battery-post-cable-terminals-3-way'],
  ['BFXM SAE extension cable 10 AWG', 'bfxm-sae-extension-cable-10-awg'], ['B&G K-Seal tank gasket P-268', 'b-g-k-seal-tank-gasket-p-268'],
  ['Bobibbi 3/16 x 1-1/4 in concrete screws', 'bobibbi-3-16-x-1-1-4-in-concrete-screws'],
  ['BOJACK 60A midi fuse holders', 'bojack-60a-midi-fuse-holders'], ['Bussmann CB185 50A circuit breaker', 'bussmann-cb185-50a-circuit-breaker'],
  ['Cole Hersee solenoid 24059, 85A', 'cole-hersee-solenoid-24059-85a'],
  ['Echo backpack blower replacement straps', 'echo-backpack-blower-replacement-straps'],
  ['Echo Power Blend 50:1 oil mix', 'echo-power-blend-50-1-oil-mix'],
  ['FOXBC 7-1/4 in metal cutting saw blade, 48 teeth', 'foxbc-7-1-4-in-metal-cutting-saw-blade-48-teeth'],
  ["Grandpa Gus's large snap trap", 'grandpa-gus-s-large-snap-trap'],
  ['Heat shrink butt connectors, 12-10 AWG', 'heat-shrink-butt-connectors-12-10-awg'],
  ['Hitituto shoe covers, disposable', 'hitituto-shoe-covers-disposable'],
  ['HKS ring terminals 5/16 in, 12-10 AWG', 'hks-ring-terminals-5-16-in-12-10-awg'], ['HP 67XL black ink cartridge', 'hp-67xl-black-ink-cartridge'],
  ['LOKMAN cable clamps 1/2 in', 'lokman-cable-clamps-1-2-in'], ['LOKMAN cable clamps 1 in', 'lokman-cable-clamps-1-in'],
  ['Marine wire 10 AWG duplex', 'marine-wire-10-awg-duplex'], ['Midi fuse 50A', 'midi-fuse-50a'], ['NewTest soil test kit', 'newtest-soil-test-kit'],
  ['Outpost rat bait station', 'outpost-rat-bait-station'], ['Red Devil duct sealant, gray', 'red-devil-duct-sealant-gray'],
  ['RED WOLF 40A circuit breaker', 'red-wolf-40a-circuit-breaker'], ['Rrina #10 x 1 in roofing screws', 'rrina-10-x-1-in-roofing-screws'],
  ['Ruibapa battery tie-down straps', 'ruibapa-battery-tie-down-straps'],
  ['Rust-Oleum self etching primer spray', 'rust-oleum-self-etching-primer-spray'],
  ['Rust-Oleum truck bed coating spray, black', 'rust-oleum-truck-bed-coating-spray-black'],
  ['RVBOATPAT 12V toggle switch', 'rvboatpat-12v-toggle-switch'], ['RVMARINEPAT 12V bus bar 250A', 'rvmarinepat-12v-bus-bar-250a'],
  ['Shirbly battery cable 4 AWG, red and black', 'shirbly-battery-cable-4-awg-red-and-black'],
  ['Shirbly battery cable 8 AWG, red and black', 'shirbly-battery-cable-8-awg-red-and-black'],
  ['SOCAR odor neutralizer refill', 'socar-odor-neutralizer-refill'], ['Sparta round duster head 9 in, blue', 'sparta-round-duster-head-9-in-blue'],
  ['Steelbinder metal roofing stitch screws #14 x 7/8 in', 'steelbinder-metal-roofing-stitch-screws-14-x-7-8-in'],
  ['Super Glue gel, clear', 'super-glue-gel-clear'], ['SYINE disposable coverall with hood, XL', 'syine-disposable-coverall-with-hood-xl'],
  ['TCP Global painters spray socks', 'tcp-global-painters-spray-socks'], ['Utopia mattress encasement, king', 'utopia-mattress-encasement-king'],
  ['Utopia mattress encasement, queen', 'utopia-mattress-encasement-queen'], ['Viton O-ring #330, 2-1/8 in', 'viton-o-ring-330-2-1-8-in'],
  ["VOTMELL plumber's thread tape", 'votmell-plumber-s-thread-tape'], ['WATERWICH 12V winch relay', 'waterwich-12v-winch-relay'],
  ['Weasch 12V 40A relay kit', 'weasch-12v-40a-relay-kit'], ['White truss head wood screws #8', 'white-truss-head-wood-screws'],
  ['WINL stainless hose clamps', 'winl-stainless-hose-clamps'], ['WORKPRO utility knife blades', 'workpro-utility-knife-blades'],
  ['Zozen orange marking flags', 'zozen-orange-marking-flags'], ['Zulu Supply bed bug interceptors', 'zulu-supply-bed-bug-interceptors'],
])('%s shows the picture of what we bought', (name, id) => { expect(productThumb(name)).toBe(link(id)); });

// LESCO prints one bag for a whole line: only a name seen in a shop in that bag shows it.
test.each([
  ['LESCO 44-0-0 100% PolyPlus OPTI120 Turfgrass Granular Fertilizer', 'lesco-professional-fertilizer-bag'],
  ['LESCO Elite 0-0-28 AM 7.5% Fe 6.5% Mn 9% S Turfgrass Granular Fertilizer', 'lesco-professional-fertilizer-bag'],
  ['LESCO Elite 0-0-50 AM 18% S SOP Turfgrass Granular Fertilizer', 'lesco-professional-fertilizer-bag'],
  ['LESCO 8-0-12 Palm & Tropical Ornamental Fertilizer (#511542)', 'lesco-professional-fertilizer-bag'],
  ['LESCO 24-0-11 with PolyPlus OPTI', 'lesco-professional-fertilizer-bag'],
  ['LESCO 13-0-13 60% PolyPlus Landscape', 'lesco-professional-fertilizer-bag'], ['LESCO 13-24-6 Landscape Starter', 'lesco-professional-fertilizer-bag'],
  ['LESCO 15-0-15 30% PolyPlus 1% Fe', 'lesco-professional-fertilizer-bag'], ['LESCO 20-2-10 30% PolyPlus', 'lesco-professional-fertilizer-bag'],
  ['LESCO 16-4-8 50% PolyPlus OPTI 0.05%Cu 1%Fe 0.4%Mn 0.15%Zn MOP Turfgrass Granular', 'lesco-professional-fertilizer-bag'],
  ['LESCO 7-1-7 40% PolyPlus', 'lesco-professional-fertilizer-bag'],
  ['LESCO 10-0-22 50% PolyPlus OPTI45 50% YaraRega 2% Fe 2% Mg KMAG MOP SOP Turfgrass Granular Fertilizer', 'lesco-polyplus-opti-bag'],
  ['LESCO 24-2-11 50% NOS Plus BIO 6% Fe', 'lesco-nos-plus-bag'], ['LESCO 24-0-11 50% NOS 30% BIO 3% Fe MOP', 'lesco-nos-bag'],
  ['LESCO Dimension 0.21% 18-0-10 50% PolyPlus OPTI45 MOP Pre-Emergent Plus Fertilizer', 'lesco-fertilizer-plus-pre-emergent-bag'],
  ['LESCO Stonewall 0-0-7', 'lesco-fertilizer-plus-pre-emergent-bag'], ['LESCO Stonewall 0.43% 0-0-7', 'lesco-fertilizer-plus-pre-emergent-bag'],
  ['LESCO Stonewall 0.43% 0-0-8 AM 2.72% S 2% Cl SOP Pre-Emergent Mini Granular Herbicide Plus Fertilizer', 'lesco-fertilizer-plus-pre-emergent-bag'],
  ['LESCO Atrazine 0.92% 20-0-20 25% PolyPlus OPTI45 6% Fe Post-Emergent Herbicide Plus Fertilizer', 'lesco-fertilizer-plus-herbicide-bag'],
])('%s shows the bag of its line', (name, id) => { expect(productThumb(name)).toBe(link(id)); });

// The Equipment page's machines, by the names on their rows.
test.each([
  ['Udor KAPPA-55/GR5 Pump + Honda GX160', 'udor-kappa-55-gr5-honda-gx160'], ['Udor KAPPA-55/GR5 & Honda GX160 Engine Assembly', 'udor-kappa-55-gr5-honda-gx160'],
  ['Udor KAPPA-18/12-HP Volt Diaphragm Pump', 'udor-kappa-18-12-hp'], ['Hannay Powered Hose Reel', 'hannay-electric-hose-reel'],
  ['Hannay Reel #1 + 300ft Line', 'hannay-electric-hose-reel'], ['FlowZone Typhoon 2.5 #1', 'flowzone-typhoon-2-5'], ['FlowZone Typhoon 3.0 #1', 'flowzone-typhoon-3'],
  ['110-Gallon Spray Tank #2', '110-gallon-spray-tank'], ['LESCO Lawn Spray Gun', 'lesco-lawn-spray-gun'],
  ['Ford Transit 250 AWD', 'ford-transit-250-awd'], ['Ford Transit 250 RWD', 'ford-transit-250-awd'], ['Arborjet QUIK-jet Air', 'arborjet-quik-jet-air'],
  ['LESCO MAG1 Original Spray Gun', 'lesco-mag1-original-spray-gun'],
  ['Invatech Italia Mister Duster backpack mist sprayer (2-cycle)', 'invatech-italia-mister-duster'],
])('%s shows its machine', (name, id) => { expect(productThumb(name)).toBe(link(id)); });

test.each(['Udor KAPPA-55/GR8', 'Arborjet QUIK-jet', 'Ford Transit 350', 'FlowZone Typhoon Backpack Sprayer'])(
  '%s has no picture', (name) => { expect(productThumb(name)).toBeNull(); });

// Sister products: another formulation, analysis or brand that must stay blank until it has its own picture.
test.each([
  'Aloft LC SC', 'Aloft GC G', 'Artavia Xcel', 'Atticus Talak G', 'Talak 25.1 XTS', 'Bifen L/P', 'Cyper WSP', 'Conserve Naturalyte',
  'Dylox', 'Endurant Premium', 'Endurant Fairway', 'Provoke Mouse Attractant', 'Imidacloprid 2F Select', 'Roundup QuikPro',
  'Snapshot DG', 'Talstar EZ', 'Thuricide', 'Tomcat All-Weather Bait Chunx', 'Crossfire Aerosol', 'Mini T-Rex Mouse Trap', 'Trapper T-Rex iQ',
  'The Andersons 17-0-3 Fertilizer', 'LESCO 24-0-11',
  'LESCO Crosscheck PL',
  'LESCO Tracker Max Blue', 'LESCO T-Storm Fungicide', 'LESCO Stonewall 4L Prodiamine 40.7%',
  'LESCO Bandit 2F G', 'LESCO Manicure Ultra Contact Granular Fungicide',
  'LESCO 8-2-12 90% PolyPlus OPTI45', 'LESCO Chelated AM + Micros', 'LESCO Spar-TECH 5-0-20', 'SUPERthrive Original', 'Bloom City Cal-Mag', 'Blue Planet Nutrients Easy Weed',
  'Espoma Organic Kelp Meal', 'Gravex G', 'Onslaught', 'Permethrin SFR Plus', 'Permethrin 36.8', 'Advion Ant Gel Station', 'Advion WDG',
  'Arborjet Ima-Jet Canada', 'Arborjet Tree-Age', 'Barricade 65 DG', 'Dominion Tree & Shrub', 'Heritage', 'Merit 75 WP', 'Merit 0.5 G',
  'Specticle G', 'Specticle Total', 'Suspend', 'Talus', 'Zylam 20SG Systemic Turf Insecticide', 'Cleary 3336 EG',
  'T-Zone', 'SpeedZone EW', 'Subdue GR', 'SureGuard', 'Tenacity Pro', 'Gentrol Point Source', 'Atrazine 90DF', 'Loveland Atrazine 4L',
  'LESCO 80 lb broadcast spreader', 'Quali-Pro MSM 25 OD', 'Quali-Pro Prodiamine 65 WDG', 'Quali-Pro Abamectin',
  'Biokleen Laundry Liquid', 'PGF 16-0-8', 'Harris 20% Vinegar', 'Sodium hypochlorite 10%', 'JT Eaton Bait Block Peanut Butter',
  'LESCO Spectator Ultra', 'LESCO Prosecutor',
  'TriStar 30 SG', 'Azoxy D Select', 'Surf-AC 820', 'Turflon Ester', 'Alligare Triclopyr 3', 'DiPel DF', 'Vulcan Black Nitrile Gloves (box)',
])('%s stays without a picture', (name) => { expect(productThumb(name)).toBeNull(); });

// What was still blank in Equipment and Inventory (owner 2026-12-27: "ok lets get pictures").
test.each([
  ['NOCO battery box (truck)', 'noco-battery-box-truck'], ['Battery disconnect switch, red (truck)', 'battery-disconnect-switch-red-truck'],
  ['LivTee auto trim removal tools (set of 5)', 'livtee-auto-trim-removal-tools-set-of-5'],
  ['Advance termite station spider access tool', 'advance-termite-station-spider-access-tool'],
  ['TotalMount remote holders, white (set of 2)', 'totalmount-remote-holders-white-set-of-2'],
  ['Wireless UP/DOWN remotes, blue (set of 2)', 'wireless-up-down-remotes-blue-set-of-2'], ['Summit Mosquito Bits', 'summit-mosquito-bits'],
  ['4X Surfactant + Spray Pattern Indicator', '4x-surfactant-spray-pattern-indicator'],
  ['Salmut hardware cloth, 1/4 in mesh', 'salmut-hardware-cloth-1-4-in-mesh'],
  ['YAGJIA copper mesh for rodent exclusion', 'yagjia-copper-mesh-for-rodent-exclusion'],
  ['Self-tapping screw assortment', 'self-tapping-screw-assortment'], ['Rhodes American steel wool, grade #2', 'rhodes-american-steel-wool-grade-2'],
  ['Rubber-backed sealing washers', 'rubber-backed-sealing-washers'], ['Fender washers, 1-1/4 in', 'fender-washers-1-1-4-in'],
  ['Galvanized steel, 24 gauge, 12 x 16 in', 'galvanized-steel-24-gauge-12-x-16-in'],
  ['Milwaukee INKZALL marker, black, fine point', 'milwaukee-inkzall-marker-black-fine-point'],
  ['Ferroxx Slug & Snail Bait', 'ferroxx-slug-snail-bait'], ['Avenue South Broadleaf Herbicide', 'avenue-south-broadleaf-herbicide'],
 
])('%s has its own picture', (name, id) => { expect(productThumb(name)).toBe(link(id)); });

// The last blanks (owner 2027-01-01: "let's work on the pictures").
test.each([
  ['AzProp G Select', 'azprop-g-select'], ['DominAnt 1% Liquid Ant Bait', 'dominant-1-liquid-ant-bait'], ['Empero Herbicide', 'empero'],
  ['Hexamite 1AQ Select', 'hexamite-1aq-select'], ['Quali-Pro Chlorothalonil 720 SFT', 'quali-pro-chlorothalonil-720-sft'],
  ['Strobe 50WG', 'strobe-50wg'], ['Tide Paclo 2SC', 'tide-paclo-2sc'],
  ['Plastic Place black trash bags, 7-10 gal, 1.2 mil (rat bags)', 'plastic-place-rat-bags'],
  ['Pro-Pest Pantry Moth & Beetle Trap (2-pack)', 'pro-pest-pantry-moth-beetle-trap'],
  ['Rhodes American steel wool, grade #0000', 'rhodes-american-steel-wool-grade-0000'],
  ['Rhodes American steel wool, grade #3', 'rhodes-american-steel-wool-grade-3'], ['Steel wool pads, loose', 'rhodes-american-steel-wool-grade-3'],
  ['Waves uniform belt, blue (JUKMO Tactical Belt)', 'jukmo-tactical-work-belt-blue-medium'],
  ['Waves uniform polo shirt, long sleeve, Rich Red, L, with logo (Port Authority K110LS)', 'waves-polo-port-authority-k110ls-rich-red'],
  ['Waves uniform polo shirt, long sleeve, Red, L, with logo (Port Authority K540LS)', 'waves-polo-port-authority-k540ls-red'],
  ['Waves blank hat, Foremost 6526 perforated snapback', 'waves-blank-hat-foremost-6526'],
  ['Waves mascot hat patch 2.25 in (PVC rubber)', 'waves-mascot-hat-patch'],
  ['Waves shirt patch 2.5 in (full color)', 'waves-full-logo-print'], ['Waves iron-on print (DTF transfer)', 'waves-full-logo-print'],
  ['Waves uniform pants, black, 36 x 34 (Modern Ambition 5-Pocket)', 'waves-uniform-pants-modern-ambition'],
])('%s has its own picture', (name, id) => { expect(productThumb(name)).toBe(link(id)); });

test.each(['Acelepryn G', 'Dismiss South', 'Termidor HE', '', null])('%s has no picture', (name) => {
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
  expect(productThumb('KPHITE 7LP Systemic Fungicide')).not.toContain('#');
  for (const name of ['kphite-7lp', 'nope', '../product-thumbs/avid', ['acelepryn'], '']) expect(largeProductPicture(name)).toBeNull();
});

test('every large picture belongs to a small one and stays under 150 KB', () => {
  for (const file of fs.readdirSync(LARGE_DIR)) {
    expect(fs.existsSync(path.join(DIR, file))).toBe(true);
    expect(fs.statSync(path.join(LARGE_DIR, file)).size).toBeLessThan(150_000);
  }
});

// Owner 2026-12-28, on the Buy list: "they'll need to have pictures".
test('every line loaded on the Buy list has a picture', () => {
  const file = path.join(__dirname, '..', 'models', 'migrations', '20261228100100_buy_list_from_past_work.js');
  const names = [...fs.readFileSync(file, 'utf8').matchAll(/ name: '([^']+)'/g)].map((match) => match[1]);
  expect(names).toHaveLength(34);
  expect(names.filter((name) => !buyListPicture(name))).toEqual([]);
  // The trenching tools the office added by hand (owner 2026-12-30).
  for (const name of ['B&G VersaGun termite tool kit #435', 'Milwaukee M18 1 in SDS-Plus rotary hammer, D-handle (2613-20)', 'Bosch SDS-Plus masonry bit, 9/16 x 12 in', 'Super Plugs 9/16 in (250 count)', 'Assured Automation flow meter, 1/2 in (DM-P-050)']) expect(buyListPicture(name)).toMatch(/^data:image/);
  // A stand-in is for that list alone: the catalog shows a product's own picture or none.
  expect(productThumb('Rain jacket')).toBeNull();
});

// Owner 2026-12-30: the page's color shows behind a product, never a white box. These six are a sheet of paper or a printed label.
const PAPER = ['lesco-20-0-0-crn-plus-micros', 'lesco-6-0-0-liquid', 'lesco-chelated-am', 'termidor-foam-label', 'termidor-sc-label', 'wdo-inspection-notice-sticker'];

async function whiteEdge(file) {
  const { data: px, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = info;
  let white = 0;
  let all = 0;
  for (let i = 0; i < w * h; i += 1) {
    const x = i % w;
    const y = (i - x) / w;
    if (x > 0 && x < w - 1 && y > 0 && y < h - 1) continue;
    all += 1;
    if (px[i * 4 + 3] > 200 && Math.min(px[i * 4], px[i * 4 + 1], px[i * 4 + 2]) >= 243) white += 1;
  }
  return white / all;
}

test('every picture has its white background cut out', async () => {
  const ids = fs.readdirSync(DIR).filter((file) => file.endsWith('.webp')).map((file) => file.slice(0, -5)).filter((id) => !PAPER.includes(id));
  const edges = await Promise.all(ids.map(async (id) => [id, await whiteEdge(path.join(DIR, `${id}.webp`))]));
  expect(edges.filter(([, white]) => white > 0.1).map(([id]) => id)).toEqual([]);
});
