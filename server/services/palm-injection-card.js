'use strict';

// The technician's palm injection card (owner 2026-12-28), step by step for each of the four visits: the test, an injection for what was
// found, the follow-up and lethal bronzing. This gives it the products, their label doses, the pictures and the labels on file; client
// PalmInjectionCard.jsx lays it out. READ ONLY. Which product treats what, and its EPA number, come from the program in protocols.json.
const logger = require('./logger');
const { productThumb } = require('./product-thumbs');
const { documentLink } = require('./protocol-product-documents');
const { labelGloves } = require('../config/label-gloves');
const { EQUIPMENT_STEPS } = require('../config/equipment-steps');
const { palm_injection: program } = require('../config/protocols.json');

const STEPS = { 1: ['Bring', 'Check', 'Test', 'Finish'], 2: ['Bring', 'Check', 'Mix', 'Inject', 'Finish'], 3: ['Bring', 'Check', 'Finish'], 4: ['Bring', 'Check', 'Mix', 'Inject', 'Finish'] };

const PER_INCH = 'per inch of trunk width';
const DRENCH = ['Soil drench is not practical here'];
const NO_IMA = ['In flower', 'Will grow food within a year', 'Injected with it in the last year', 'Stressed by drought or extreme heat'];
// Each product's own label. Doses are in mL, as printed: the card turns them into teaspoons and never past the label's ends.
// `before`: what the program asks for before that injection.
// `widths`: the dose goes by trunk width at 4½ ft, from the row whose `from` is the last one reached. `amounts`: by the size of the palm.
const FINDS = [
  { key: 'bronzing', see: 'Lethal bronzing nearby', product: 'Arborjet Arbor OTC Fungicide 5 oz', name: 'Arbor-OTC', before: ['Negative UF test on file, or on the 3-month plan', 'Arbor-OTC from the office, kept under 77°F'] },
  // IMA-jet 10, EPA 74578-6: over 23 in the label gives one rate only.
  { key: 'sucking', see: 'Whitefly, mealybug or soft scale', product: 'Arborjet Ima-Jet 10', name: 'IMA-jet 10', before: DRENCH, how: ['Straight, no water'], not: NO_IMA, rate: PER_INCH,
    widths: [
      { from: 0, rows: [['Light to moderate', 1, 2], ['Moderate to severe', 2, 4]] },
      { from: 12, rows: [['Light to moderate', 2, 4], ['Moderate to severe', 3, 6]] },
      { from: 24, rows: [['Any', 3, 6]] }] },
  { key: 'royal_palm_bug', see: 'Royal palm bug', product: 'Arborjet Ima-Jet 10', name: 'IMA-jet 10', before: DRENCH, how: ['Straight, no water'], not: NO_IMA, rate: PER_INCH,
    widths: [
      { from: 0, rows: [['Light to moderate', 2, 2], ['Moderate to severe', 4, 4]] },
      { from: 12, rows: [['Light to moderate', 4, 4], ['Moderate to severe', 6, 6]] },
      { from: 24, rows: [['Any', 6, 6]] }] },
  // Tree-Age G-4, EPA 74578-10: "In Palms always use the low ml. product/tree."
  { key: 'weevil', see: 'Palmetto weevil or leaf skeletonizer', product: 'Arborjet Tree-Age G-4 Injectable Insecticide', name: 'Tree-Age G-4', before: ['Valuable palm'],
    how: ['Straight, or with 1 to 9 parts water'], bulletin: 'https://arborjet.com/wp-content/uploads/2024/05/TREE-age-G4_2ee.pdf',
    not: ['Grows food', 'Crown already damaged', 'In bloom, with bees on it', 'Colder than 40°F or hotter than 90°F', 'Stressed by drought or heat, or hurt by weed killer'],
    widths: [[4, 10, 20], [7, 20, 30], [10, 25, 35], [13, 30, 45], [16, 40, 55], [19, 50, 60], [22, 55, 70], [25, 65, 80], [28, 70, 90], [31, 80, 100], [34, 85, 110], [37, 90, 120], [40, 120, 240]]
      .map(([from, low, high]) => ({ from, rows: [['Dose', low, high]] })) },
  { key: 'bud_rot', see: 'Coconut bud rot, lab confirmed', product: 'Arborjet PHOSPHO-Jet Systemic Fungicide', name: 'PHOSPHO-jet',
    amounts: [['PHOSPHO-jet', '2 tsp to 1 fl oz'], ['With water added, in all', '1 to 2 fl oz']], not: ['Any palm but a coconut', 'Fusarium wilt'] },
  { key: 'nutrition', see: 'Poor nutrition, soil feeding failed', product: 'Arborjet Palm-Jet Palm Nutrition', name: 'PALM-jet Mg',
    how: ['Alone, never mixed with another product', 'Summer: the lowest dose', 'Thirsty palm: water it first'],
    not: ['Any spray, injection or soil treatment in the last 2 weeks', 'Injected with it 3 times this year', 'Colder than 40°F or hotter than 90°F, now or in the next 48 hours', 'High heat and humidity', 'Newly planted', 'Hurt by weed killer'],
    amounts: [['Canopy 6 to 12 ft', 5, 10, 'Trunk 5 to 19 ft'], ['Canopy 12 to 24 ft, native', 10, 20, 'Trunk 20 to 39 ft'], ['Canopy 12 to 24 ft, date palm or not native', 10, 10, 'Trunk 20 to 39 ft'], ['Canopy 24 to 48 ft', 20, 30, 'Trunk 40 to 100 ft']] },
  { key: 'manganese', see: 'Low manganese or iron', product: 'ArborJet Mn-Jet Fe Micros', name: 'Mn-jet Fe', before: ['Soil feeding tried, and it failed'], how: ['Late summer or fall', 'Thirsty palm: water it first'],
    amounts: [['Canopy 6 to 12 ft', 10, 25], ['Canopy 12 to 24 ft', 25, 50], ['Canopy 24 to 48 ft', 50, 75]] },
];
// Arbor-OTC, EPA 74578-7: one palm's dose by its clear trunk, and what one batch makes (1 tsp of powder, 2.8 g, in 25 mL of water).
const OTC = { sizes: [['Under 6 ft', 16], ['6 to 15 ft', 26], ['Over 15 ft', 35]], batch: { ml: 26.4, grams: 2.8, waterTsp: 5 } };

const PICTURES = { injector: 'Arborjet QUIK-jet Air', drill: 'Milwaukee M18 drill driver', hammer: 'claw hammer', gloves: 'Vulcan blue nitrile gloves', gloves14: 'flocked nitrile gloves',
  glasses: 'safety goggles', tape: 'Stanley PowerLock 25 ft tape measure', marker: 'Milwaukee Inkzall marker black fine point' };

const isPalm = ({ programKey, visitNumber }) => programKey === 'palm_injection' && Boolean(STEPS[visitNumber]);
const mixOf = (visitNumber) => program.visits.find(({ visit }) => String(visit) === String(visitNumber)).mixRates || [];

// Catalog name -> the label on file. Not read: the label's row is left out.
async function labelLinks(conn) {
  try {
    const rows = await conn('products_catalog').whereIn('name', mixOf(2).map(({ product }) => product)).where({ active: true }).select('name', 'label_url');
    return new Map(rows.map((row) => [row.name, documentLink(row.label_url)]));
  } catch (err) {
    logger.warn(`[palm-injection-card] labels not read: ${err.message}`);
    return new Map();
  }
}

/** The card. Nothing in it is one customer's, so a visit and the library show the same. */
function palmCard(visitNumber, labels) {
  const mix = new Map(mixOf(visitNumber).map((row) => [row.product, row]));
  const finds = FINDS.filter(({ product }) => mix.has(product)).map((find) => {
    const { epa = null } = mix.get(find.product);
    return { ...find, epa, picture: productThumb(find.product), labelUrl: labels.get(find.product) || null, gloves14: labelGloves({ epa_reg_number: epa }) === 'nitrile_gloves_14' };
  });
  return {
    // What "This step is wrong" can name (sop-step-reports.js): the card's own steps.
    parts: STEPS[visitNumber],
    visit: Number(visitNumber),
    finds,
    otc: OTC,
    pictures: Object.fromEntries(Object.entries(PICTURES).map(([key, name]) => [key, productThumb(name)])),
    // How to run the injector, once its page is in equipment-steps.js.
    steps: { injector: EQUIPMENT_STEPS.injector },
  };
}

/** Puts the card on each palm injection procedure of a stop. */
async function attachPalmCards(procedures, conn) {
  const mine = procedures.filter((procedure) => procedure && isPalm(procedure));
  if (!mine.length) return;
  const labels = await labelLinks(conn);
  mine.forEach((procedure) => { procedure.palm = palmCard(procedure.visitNumber, labels); });
}

/** An SOP with the card in place of its steps: the visit's own, or the library's. */
async function withPalmCard(sop, conn) {
  if (!sop?.available || !isPalm(sop.service)) return sop;
  return { ...sop, palm: palmCard(sop.service.visitNumber, await labelLinks(conn)) };
}

module.exports = { attachPalmCards, withPalmCard };
