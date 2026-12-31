'use strict';

// The technician's termite pre-treat card (owner 2026-12-28): Bring, Check, Mix, Spray and Finish for a footer, slab or outside job.
// This gives it the products, their label facts, the pictures and what the estimate sold; client PretreatCard.jsx lays it out. READ ONLY.
const logger = require('./logger');
const { productThumb } = require('./product-thumbs');
const { documentLink } = require('./protocol-product-documents');
const { resolvePretreatEstimateJob } = require('./pretreat-estimate-job');
const { EQUIPMENT_STEPS } = require('../config/equipment-steps');
const { pretreatCrosscheckLive } = require('../config/feature-gates');

// From each EPA stamped label's pre-construction directions. The mix and the gallons are in client lib/termitePretreatRates.js.
// `openTrench`: the label lists footing trenches among the soil to spray before the pour. Termidor's and Taurus's do not.
const FIPRONIL = { psi: '25 PSI or less', pipes: '1 gal per sq ft', openTrench: false, cover: 'Not pouring today? Contractor covers the soil', avoid: [['Where it can run into a drain or water']] };
const PRODUCTS = [
  { name: 'Termidor SC', epa: '7969-210', ...FIPRONIL },
  { name: 'Taurus SC', epa: '53883-279', ...FIPRONIL },
  // Label (2025-09-15) page 12 for what is before the pour, "not exceeding 25 p.s.i." after it.
  { name: 'LESCO Crosscheck Plus', epa: '10404-120', psi: 'Under 50 PSI', pipes: '4 gal per 10 ft, per ft deep', openTrench: true,
    cover: 'Not pouring today, or rain coming first? Cover the soil, or tell the contractor in writing to cover it',
    avoid: [['Near a storm drain', 'Within 10 ft'], ['Near a pond, lake or canal', 'Within 25 ft'], ['Windy', 'Over 10 mph']] },
];
const PICTURES = {
  tank: '110 gallon spray tank', pump: 'Udor Kappa 18 12 hp', gun: 'LESCO MAG1 original spray gun', backpack: 'FlowZone Typhoon 2.5', gloves: 'flocked nitrile gloves',
  glasses: 'safety goggles', tape: 'Stanley PowerLock 25 ft tape measure', sticker: 'termite protection notice sticker', spade: 'Kobalt trenching spade',
};

const isPretreat = ({ programKey, visitNumber }) => programKey === 'termite' && String(visitNumber) === '7';

// EPA number -> the label on file. Not read: the label's row opens nothing.
async function labelLinks(conn, products) {
  try {
    const rows = await conn('products_catalog').whereIn('epa_reg_number', products.map(({ epa }) => epa)).where({ active: true }).select('epa_reg_number', 'label_url');
    return new Map(rows.map((row) => [row.epa_reg_number, documentLink(row.label_url)]));
  } catch (err) {
    logger.warn(`[pretreat-card] labels not read: ${err.message}`);
    return new Map();
  }
}

/** The card with no job behind it, for the library. The second argument is what the estimate sold. */
async function pretreatCard(conn, { squareFootage = null, productName = null } = {}) {
  const labels = await labelLinks(conn, PRODUCTS);
  const ready = PRODUCTS.filter(({ name }) => name !== 'LESCO Crosscheck Plus' || pretreatCrosscheckLive());
  const sold = productName && ready.filter(({ name }) => name === productName);
  return {
    // What "This step is wrong" can name (sop-step-reports.js): the card's own steps.
    parts: ['Bring', 'Check', 'Mix', 'Spray', 'Finish'],
    slabSqFt: squareFootage,
    // A product sold that is not cleared here: no amounts at all, never another product's.
    ...(sold?.length === 0 && { notReady: productName }),
    products: (sold || ready).map((product) => ({ ...product, picture: productThumb(product.name), labelPicture: productThumb(`${product.name} label`), labelUrl: labels.get(product.epa) || null })),
    pictures: Object.fromEntries(Object.entries(PICTURES).map(([key, name]) => [key, productThumb(name)])),
    // How to run what it sprays with, by the picture's key.
    steps: { pump: EQUIPMENT_STEPS.tank_2_pump, backpack: EQUIPMENT_STEPS.backpack_sprayer },
  };
}

/** The card of one booked visit, with the slab size and product its estimate sold. */
async function pretreatCardForVisit(conn, visitId) {
  const visit = await conn('scheduled_services').where({ id: visitId }).first('id', 'customer_id').catch((err) => {
    logger.warn(`[pretreat-card] visit ${visitId} not read: ${err.message}`);
    return null;
  });
  return pretreatCard(conn, await resolvePretreatEstimateJob(conn, visit) || {});
}

/** Puts the card on each pre-treat procedure of a stop. */
async function attachPretreatCards(procedures, visitId, conn) {
  const mine = procedures.filter((procedure) => procedure && isPretreat(procedure));
  if (!mine.length) return;
  const card = await pretreatCardForVisit(conn, visitId);
  mine.forEach((procedure) => { procedure.pretreat = card; });
}

/** An SOP with the card in place of its steps: the visit's own, or the library's. */
async function withPretreatCard(sop, conn, visitId = null) {
  if (!sop?.available || !isPretreat(sop.service)) return sop;
  return { ...sop, pretreat: await (visitId ? pretreatCardForVisit(conn, visitId) : pretreatCard(conn)) };
}

module.exports = { attachPretreatCards, labelLinks, pretreatCard, withPretreatCard };
