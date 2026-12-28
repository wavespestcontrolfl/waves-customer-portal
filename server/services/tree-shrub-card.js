'use strict';

// The technician's tree & shrub card (owner 2026-12-28): Bring, Check, Spread, Treat and Finish for the month, on a visit's SOP and in the
// library. This gives it the month's products, the amounts for the home and what treats each find; client TreeShrubCard.jsx lays it out.
// READ ONLY. Which products belong to a month, their rates and what is due come from the protocol, its field guide and the dose plan.
const logger = require('./logger');
const { productThumb } = require('./product-thumbs');
const { documentLink } = require('./protocol-product-documents');
const { dosePlanForCard, BED_LB_PER_1000 } = require('./tree-shrub-dose-plan');
const { dueKeyFor } = require('./tree-shrub-fast-context');
const { labelGloves } = require('../config/label-gloves');
const reference = require('../config/tree-shrub-field-guide.json');
const palmSizes = require('../../shared/palm-feed-sizes.json');

// What a technician sees, and what treats it: the first of the month's own products in this order. `row` picks the rate for that find.
const FINDS = [
  { see: 'Whitefly', use: ['tristar', 'mainspring'], row: /whitefl/i },
  { see: 'Mealybugs', use: ['tristar'], row: /mealybug/i },
  { see: 'Aphids', use: ['tristar', 'mainspring'], row: /aphid/i },
  { see: 'Soft scale', use: ['tristar'], row: /soft scale/i },
  { see: 'Scale crawlers', use: ['tritek'] },
  { see: 'Mites', use: ['floramite', 'tritek'] },
  { see: 'Caterpillars', use: ['acelepryn', 'conserve', 'dipel'] },
  { see: 'Borers', use: ['merit'] },
  { see: 'Yellow new leaves, green veins', use: ['sequestar'] },
  { see: 'New palm fronds small or frizzled', use: ['mnsulfate'] },
  { see: 'Root rot on file', use: ['reliant'] },
  { see: 'Beds that need feeding, on file', use: ['f13013'] },
];
// When not to use each, in a few words, from the label limits in tree-shrub-field-guide.json.
const WEEK = 'Same spray in the last 7 days';
const STOP = {
  tristar: ['Bees on the plant', WEEK, '4 sprays already this year', 'Fruit trees with fruit'],
  mainspring: ['Plants in flower, or bees on them', WEEK, 'Mixed with a sticker'],
  tritek: ['Hotter than 90°F', 'Cold snap in the next 7 days', 'Thirsty plants', 'Mixed with fertilizer, sulfur, captan, carbaryl or dimethoate'],
  floramite: ['Bees in the area', '2 sprays already this year', 'Used here the last time'],
  acelepryn: [WEEK, 'Rain in the next 48 hours'],
  conserve: ['Flowers bees may visit in the next 3 hours', WEEK, 'Used here the last 2 times'],
  dipel: ['Rain in the next 24 hours', 'Onto water'],
  merit: ['Plants in bloom', 'Fruit trees and coconut palms', 'Linden and basswood', 'Soaked soil, or heavy rain coming'],
  sequestar: ['Mixed with oil', 'Onto concrete, pavers or stucco: it stains'],
  mnsulfate: ['Onto walls or pavement: it stains'],
  reliant: ['Same spray in the last 14 days', 'Rain in the next 24 hours', 'Plants stressed by heat or dry soil', 'Mixed with copper'],
  f13013: ['June 1 to September 30', 'Fed with it in the last 5 months'],
};
const SPREAD = { snapshot: 'Weed barrier', f8012: 'Palm food', f0016: 'Palm food, no nitrogen' };
const PICTURES = {
  handSpreader: 'LESCO 5 lb handheld spreader', bg: 'B&G 1 gal sprayer N124-S', flowzone: 'FlowZone Typhoon 3.0', gloves: 'Vulcan blue nitrile gloves',
  chemicalGloves: 'ChemArmor CR22 chemical gloves', glasses: 'safety goggles', blower: 'Milwaukee M18 leaf blower', sign: 'pesticide application sign 4x5 yard sign card',
};
const GLOVES = { nitrile_gloves_14: 'nitrile14', laminate_gloves: 'laminate' };
const PLAN = { bimonthly: 6, quarterly: 4 };

const isTreeShrub = ({ programKey }) => programKey === 'tree_shrub';
const named = (key) => reference.products[key];
// Pictures go by the catalog's names, where the guide's are shorter.
const PHOTO_NAMES = { f8012: 'LESCO 8-0-12 Palm & Tropical Ornamental Fertilizer', f0016: 'LESCO 0-0-16 Palm & Tropical Ornamental Fertilizer 510513',
  f13013: 'LESCO 13-0-13 60% PolyPlus Landscape', mnsulfate: 'Southern Ag Manganese Sulfate', tritek: 'TriTek' };
const pictureOf = (key) => productThumb(PHOTO_NAMES[key] || named(key).name);

function findsOf(keys, labels) {
  return FINDS.flatMap(({ see, use, row }) => {
    const key = use.find((each) => keys.includes(each));
    if (!key) return [];
    const { name, mixRates } = named(key);
    const rates = row ? mixRates.filter(({ where }) => row.test(where)) : mixRates;
    const { epa } = mixRates[0];
    return [{ see, key, name, picture: pictureOf(key), labelUrl: labels.get(epa) || null, gloves: GLOVES[labelGloves({ epa_reg_number: epa })] || 'nitrile', stop: STOP[key],
      rates: (rates.length ? rates : mixRates).map(({ where, dose, perGallon, smallSprayer }) => ({ where, dose, perGallon, smallSprayer })) }];
  });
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

// How many times a year the customer is on, and the day of the next tree & shrub visit.
async function visitFacts(conn, visitId) {
  try {
    const visit = await conn('scheduled_services').where({ id: visitId }).first('customer_id', 'property_id', 'service_id', 'scheduled_date', 'recurring_pattern');
    const next = await conn('scheduled_services').where({ customer_id: visit.customer_id, service_id: visit.service_id, property_id: visit.property_id })
      .where('scheduled_date', '>', visit.scheduled_date).whereIn('status', ['pending', 'confirmed']).orderBy('scheduled_date').first(conn.raw('scheduled_date::text as day'));
    return { perYear: PLAN[visit.recurring_pattern] || null, nextDay: next?.day || null };
  } catch (err) {
    logger.warn(`[tree-shrub-card] visit ${visitId} not read: ${err.message}`);
    return {};
  }
}

async function treeShrubCard(conn, step, visitId) {
  const catalog = await catalogRows(conn);
  const spreadKeys = step.fieldGuide.routine.map(({ key }) => key).filter((key) => SPREAD[key]);
  const keys = [...step.fieldGuide.routine, ...step.fieldGuide.conditional].map(({ key }) => key);
  const rows = catalog.filter((row) => keys.includes(dueKeyFor(row)));
  const { treeShrubPlan: plan = null } = visitId ? await dosePlanForCard({ serviceId: visitId, serviceLine: 'tree_shrub' }, rows, conn) : {};
  const labels = new Map(catalog.filter((row) => row.epa_reg_number && row.label_url).map((row) => [row.epa_reg_number, documentLink(row.label_url)]));
  const doseOf = (key) => {
    const row = rows.find((each) => dueKeyFor(each) === key);
    const { lb = null, scoops = null, skip = null } = plan?.doses.find(({ productId }) => productId === String(row?.id)) || {};
    return { lb, scoops, skip };
  };
  return {
    month: step.month,
    ...(visitId && await visitFacts(conn, visitId)),
    home: plan && { beds: plan.beds, palms: plan.palms, palmsOnFile: plan.palmsOnFile },
    palmSizes,
    spread: spreadKeys.map((key) => ({ key, kind: key === 'snapshot' ? 'beds' : 'palms', name: named(key).name, use: SPREAD[key], picture: pictureOf(key),
      ...(BED_LB_PER_1000[key] && { rate: BED_LB_PER_1000[key] }), ...doseOf(key) })),
    finds: findsOf(keys, labels).map((find) => (find.key === 'f13013' ? { ...find, ...doseOf('f13013') } : find)),
    pictures: Object.fromEntries(Object.entries(PICTURES).map(([key, name]) => [key, productThumb(name)])),
  };
}

/** An SOP with the card in place of its steps: the visit's own amounts, or the month's in the library. */
async function withTreeShrubCard(sop, conn, visitId = null) {
  if (!sop?.available || !isTreeShrub(sop.service)) return sop;
  const step = require('../config/protocols.json').tree_shrub.visits.find(({ month }) => month === sop.service.month);
  return step?.fieldGuide ? { ...sop, treeShrub: await treeShrubCard(conn, step, visitId) } : sop;
}

module.exports = { withTreeShrubCard, FINDS, STOP };
