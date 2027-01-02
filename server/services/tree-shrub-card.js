'use strict';

// The technician's tree & shrub card (owner 2026-12-28): Bring, Check, Spread, Treat and Finish for the month, on a visit's SOP and in the
// library. This gives it the month's products, the amounts for the home and what treats each find; client TreeShrubCard.jsx lays it out.
// READ ONLY. Which products belong to a month, their rates and what is due come from the protocol, its field guide and the dose plan.
const logger = require('./logger');
const { productThumb } = require('./product-thumbs');
const { documentLink } = require('./protocol-product-documents');
const { dosePlanForCard, BED_CUPS } = require('./tree-shrub-dose-plan');
const { dueKeyFor } = require('./tree-shrub-fast-context');
const { planHasBedBarrier } = require('./tree-shrub-completion-defaults');
const { approvedStaffEntry, staffEntry } = require('./species-staff-entry');
const { EQUIPMENT_STEPS } = require('../config/equipment-steps');
const reference = require('../config/tree-shrub-field-guide.json');
const palmSizes = require('../../shared/palm-feed-sizes.json');
const { genericFirst } = require('../../shared/generic-first.cjs');

// TriStar alone is weak on mealybugs; with a surfactant it holds them (Surf-AC 910 label: 3 to 8 fl oz per 100 gal in insect sprays).
const WITH_SURFACTANT = ['Add Surf-AC 910 last: ⅜ tsp in the B&G, 1½ tsp in the FlowZone', 'First time on a kind of plant: spray one small spot and check it next visit'];
// What a technician sees, and what treats it: the first of the month's own products in this order. `row` picks the rate for that find.
// `looks`: the Pest ID entries whose pictures show it. With none, its row has the product's picture.
const FINDS = [
  { see: 'Whitefly', use: ['tristar', 'mainspring'], row: /whitefl/i, looks: ['ficus-whitefly', 'spiraling-whitefly'] },
  { see: 'Mealybugs', use: ['tristar'], row: /mealybug/i, how: WITH_SURFACTANT, looks: ['mealybug', 'pink-hibiscus-mealybug'] },
  { see: 'Aphids', use: ['tristar', 'mainspring'], row: /aphid/i, looks: ['aphid', 'crapemyrtle-aphid'] },
  { see: 'Soft scale', use: ['tristar'], row: /soft scale/i, looks: ['florida-wax-scale'] },
  { see: 'Scale crawlers', use: ['tritek'], looks: ['tea-scale'] },
  { see: 'Mites', use: ['floramite', 'tritek'], looks: ['spider-mites'] },
  { see: 'Caterpillars', use: ['dipel', 'conserve', 'acelepryn'], looks: ['oleander-caterpillar'] },
  { see: 'Borers', use: ['merit'] },
  { see: 'Yellow new leaves, green veins', use: ['sequestar'], looks: ['micronutrient-chlorosis-shrubs'] },
  { see: 'New palm fronds small or frizzled', use: ['mnsulfate'], looks: ['manganese-deficiency-palm'] },
  { see: 'Root rot on file', use: ['reliant'], looks: ['phytophthora-root-rot'] },
  { see: 'Beds that need feeding, on file', use: ['f13013'] },
];
// When not to use each, in a few words, from the label limits in tree-shrub-field-guide.json.
const WEEK = 'Same spray in the last 7 days';
const STOP = {
  tristar: ['Bees on the plant', WEEK, '4 sprays already this year', 'Hard (armored) scale', 'Fruit trees with fruit'],
  mainspring: ['Plants in flower, or bees on them', 'In the rain', WEEK, 'Mixed with a sticker'],
  tritek: ['Hotter than 90°F', 'Cold snap in the next 7 days', 'Thirsty plants', 'Plants the label lists as sensitive to oil', 'Mixed with fertilizer, sulfur, captan, carbaryl or dimethoate'],
  floramite: ['Bees in the area', '2 sprays already this year, either product', 'Used in either of the last 2 mite sprays here', 'Broad, rust or flat mites'],
  acelepryn: [WEEK, 'Rain in the next 48 hours'],
  conserve: ['Flowers bees may visit in the next 3 hours', WEEK, 'Used here the last 2 times'],
  dipel: ['Rain in the next 24 hours', 'Onto water'],
  merit: ['Plants in bloom, or petals not yet fallen', 'Fruit trees and coconut palms', 'Linden and basswood', 'Soaked soil, or heavy rain coming'],
  sequestar: ['Mixed with oil', 'Onto concrete, pavers or stucco: it stains'],
  mnsulfate: ['Old fronds bad, new fronds fine', 'Onto walls or pavement: it stains'],
  reliant: ['Same spray in the last 14 days', 'Rain in the next 24 hours', 'Dormant plants, or stressed by heat or dry soil', 'Mixed with copper', 'As a soil drench: call the office'],
  f13013: ['No need on file', 'June 1 to September 30', 'Fed with it in the last 5 months', '2 feedings already this year'],
};
// The most of each the label or the county allows, in the guide's own numbers.
const MIX_AREA = 'Mix per 1,000 sq ft';
const YEAR_AREA = 'A year, per 1,000 sq ft';
const MOST = {
  tristar: [[MIX_AREA, '3.5 gal'], [YEAR_AREA, '2.12 fl oz']],
  mainspring: [[YEAR_AREA, '0.73 fl oz']],
  floramite: [[MIX_AREA, '4.5 gal'], [YEAR_AREA, '0.73 fl oz']],
  acelepryn: [[MIX_AREA, '2.3 gal'], [YEAR_AREA, '0.88 fl oz', 'Lawn Acelepryn counts']],
  merit: [[YEAR_AREA, '0.59 fl oz', 'Lawn imidacloprid counts']],
  sequestar: [['Citrus or fruit tree', '1 lb']],
  f13013: [['Per 100 sq ft under a tree or shrub', '0.75 lb']],
};
const OFF_WATER = '10 ft from ponds, canals and drains. North Port: 25 ft from wetlands, none in swales';
// How it goes down, for what is not sprayed.
const HOW = {
  f8012: [OFF_WATER],
  f0016: [OFF_WATER],
  merit: ['In a bucket or the FlowZone soil injector', 'Bucket: pull the mulch back, at least 10 gal of water per 1,000 sq ft around the trunk', 'Injector: at least 4 holes, 2½ ft apart, low pressure', 'Keep the soil moist 7 to 10 days'],
  sequestar: ['In its own bucket or watering can, never a tank', 'Pour at the root zone, water in the same day', 'Spill on pavement: rinse it at once'],
  mnsulfate: ['Spread by hand, evenly under the canopy', 'Sweep it off pavement and walls', OFF_WATER],
  f13013: ['Spread evenly from the leaf edge in to the trunk', 'Sweep it off pavement', OFF_WATER],
};
// The card's "No Snapshot" (TreeShrubCard.jsx).
const NOT_SPREAD = {
  snapshot: ['Annual flowers, now or within a year', 'New plants, until the soil settles', 'Groundcover still filling in'],
};
const SPREAD = { snapshot: 'Weed barrier', f8012: 'Palm food', f0016: 'Palm food, no nitrogen' };
const PICTURES = {
  handSpreader: 'LESCO 5 lb handheld spreader', bg: 'B&G 1 gal sprayer N124-S', flowzone: 'FlowZone Typhoon 3.0', gloves: 'Vulcan blue nitrile gloves',
  glasses: 'safety goggles', sign: 'Waves yard sign',
  scoop: 'Choice 32 oz clear scoop', // On the Buy list (owner 2027-01-02).
};
// The one product here whose label asks for eyewear (owner 2026-12-29: no goggles for TriStar, whose label has none). Read from each EPA label.
const EYEWEAR = new Set(['reliant']);
const PLAN = { bimonthly: 6, quarterly: 4 };

const isTreeShrub = ({ programKey }) => programKey === 'tree_shrub';
const named = (key) => reference.products[key];
// Pictures go by the catalog's names, where the guide's are shorter.
const PHOTO_NAMES = { f8012: 'LESCO 8-0-12 Palm & Tropical Ornamental Fertilizer', f0016: 'LESCO 0-0-16 Palm & Tropical Ornamental Fertilizer 510513',
  f13013: 'LESCO 13-0-13 60% PolyPlus Landscape', mnsulfate: 'Southern Ag Manganese Sulfate', tritek: 'TriTek' };
// Only the pictures: the rest of the entry stays on the Pest ID list.
const photosOf = (looks) => looks.map(approvedStaffEntry).filter(Boolean).flatMap((entry) => staffEntry(entry).libraryPhotos);
const pictureOf = (key) => productThumb(PHOTO_NAMES[key] || named(key).name);

function findsOf(keys, labels) {
  return FINDS.flatMap(({ see, use, row, how = [], looks = [] }) => {
    const key = use.find((each) => keys.includes(each));
    if (!key) return [];
    const { name: brand, generic, mixRates } = named(key);
    const { name, tag, swapped } = genericFirst(brand, generic);
    const rates = row ? mixRates.filter(({ where }) => row.test(where)) : mixRates;
    const { epa } = mixRates[0];
    return [{ see, key, name: name + tag, picture: pictureOf(key), labelUrl: labels.get(epa) || null, labelName: swapped ? `${brand} label` : 'Label', // the link is the brand's
       eyewear: EYEWEAR.has(key), photos: photosOf(looks), stop: STOP[key], most: MOST[key] || [], how: [...how, ...(HOW[key] || [])],
      rates: (rates.length ? rates : mixRates).map(({ where, dose, perGallon, smallSprayer }) => ({ where, dose, perGallon, smallSprayer })) }];
  });
}

/** What a month of the program puts on beds and palms when due, and on what is found, with no job behind it. Named as the guide names them. */
function monthPlan({ fieldGuide }) {
  const keys = [...fieldGuide.routine, ...fieldGuide.conditional].map(({ key }) => key);
  const row = (key, note) => ({ name: named(key).name, picture: pictureOf(key), note, rates: named(key).mixRates, how: HOW[key] || [] });
  return {
    spread: keys.filter((key) => SPREAD[key]).map((key) => ({ ...row(key, SPREAD[key]), stop: NOT_SPREAD[key] || [] })),
    // `most` is the year's and the area's ceiling; `limits` has what the label says of each of these rates.
    finds: findsOf(keys, new Map()).map(({ see, key, rates, how, stop, most }) => ({ ...row(key, see), rates, how, stop, most,
      limits: named(key).mixRates.filter(({ where }) => rates.some((rate) => rate.where === where)) })),
  };
}

// The month's spread products and labels, from the catalog. Not read: no amounts for the home, and no label opens.
async function catalogRows(conn) {
  try {
    return await conn('products_catalog').where({ active: true }).select('id', 'name', 'epa_reg_number', 'label_url');
  } catch (err) {
    logger.warn(`[tree-shrub-card] catalog not read: ${err.message}`);
    return [];
  }
}

// Whether the plan has the weed barrier, how many times a year the customer is on, and the day of the next tree & shrub visit.
async function visitFacts(conn, visitId, bedBarrier) {
  try {
    const visit = await conn('scheduled_services').where({ id: visitId }).first('customer_id', 'property_id', 'service_id', 'scheduled_date', 'recurring_pattern');
    const next = await conn('scheduled_services').where({ customer_id: visit.customer_id, service_id: visit.service_id, property_id: visit.property_id })
      .where('scheduled_date', '>', visit.scheduled_date).whereIn('status', ['pending', 'confirmed']).orderBy('scheduled_date').first(conn.raw('scheduled_date::text as day'));
    return { bedBarrier: bedBarrier ?? await planHasBedBarrier(conn, visit), perYear: PLAN[visit.recurring_pattern] || null, nextDay: next?.day || null };
  } catch (err) {
    logger.warn(`[tree-shrub-card] visit ${visitId} not read: ${err.message}`);
    return {};
  }
}

async function treeShrubCard(conn, step, visitId, knownBarrier) {
  const catalog = await catalogRows(conn);
  const keys = [...step.fieldGuide.routine, ...step.fieldGuide.conditional].map(({ key }) => key);
  const rows = catalog.filter((row) => keys.includes(dueKeyFor(row)));
  const { bedBarrier = true, ...facts } = visitId ? await visitFacts(conn, visitId, knownBarrier) : {};
  const { treeShrubPlan: plan = null } = visitId ? await dosePlanForCard({ serviceId: visitId, serviceLine: 'tree_shrub', bedBarrier }, rows, conn) : {};
  const spreadKeys = step.fieldGuide.routine.map(({ key }) => key).filter((key) => SPREAD[key] && (bedBarrier || key !== 'snapshot'));
  const labels = new Map(catalog.filter((row) => row.epa_reg_number && row.label_url).map((row) => [row.epa_reg_number, documentLink(row.label_url)]));
  const doseOf = (key) => {
    const row = rows.find((each) => dueKeyFor(each) === key);
    const { lb = null, scoops = null, skip = null } = plan?.doses.find(({ productId }) => productId === String(row?.id)) || {};
    return { lb, scoops, skip };
  };
  const finds = findsOf(keys, labels).map((find) => (find.key === 'f13013' ? { ...find, ...doseOf('f13013') } : find));
  const spread = spreadKeys.map((key) => ({ key, kind: key === 'snapshot' ? 'beds' : 'palms', name: named(key).name, use: SPREAD[key], picture: pictureOf(key),
    ...(BED_CUPS[key] && { cups: BED_CUPS[key] }), ...doseOf(key) }));
  return {
    // What "This step is wrong" can name (sop-step-reports.js).
    parts: ['Bring', 'Check', ...spreadKeys.map((key) => `Spread: ${named(key).name}`), 'Spread: keep off and clean up', ...finds.map(({ see, name }) => `Treat: ${see}, ${name}`), 'Finish'],
    month: step.month,
    ...facts,
    home: plan && { beds: plan.beds, palms: plan.palms, palmsOnFile: plan.palmsOnFile },
    palmSizes,
    spread,
    finds,
    pictures: Object.fromEntries(Object.entries(PICTURES).map(([key, name]) => [key, productThumb(name)])),
    // What this card answers for, by its key in visit-gear.js: the Brief's equipment leaves it out.
    gear: ['bg_sprayer', 'backpack_sprayer', 'gloves', 'safety_glasses',
      spread.some(({ kind, skip }) => kind === 'beds' && !skip) && 'hand_spreader'].filter(Boolean),
    // How to run its sprayers and hand spreader, by the picture's key.
    steps: { bg: EQUIPMENT_STEPS.bg_sprayer, flowzone: EQUIPMENT_STEPS.backpack_sprayer, handSpreader: EQUIPMENT_STEPS.hand_spreader },
  };
}

// The month's own page of the program. A month without a field guide has no card.
const monthOf = (month) => require('../config/protocols.json').tree_shrub.visits.find((visit) => visit.month === month && visit.fieldGuide);

/** Puts the card on each tree & shrub procedure of a stop. */
async function attachTreeShrubCards(procedures, visitId, conn, bedBarrier) {
  await Promise.all(procedures.filter((procedure) => procedure && isTreeShrub(procedure)).map(async (procedure) => {
    const step = monthOf(procedure.visitMonth);
    if (step) procedure.treeShrub = await treeShrubCard(conn, step, visitId, bedBarrier);
  }));
}

/** An SOP with the card in place of its steps: the visit's own amounts, or the month's in the library. */
async function withTreeShrubCard(sop, conn, visitId = null) {
  if (!sop?.available || !isTreeShrub(sop.service)) return sop;
  const step = monthOf(sop.service.month);
  return step ? { ...sop, treeShrub: await treeShrubCard(conn, step, visitId) } : sop;
}

module.exports = { attachTreeShrubCards, withTreeShrubCard, monthPlan, FINDS, STOP, MOST };
