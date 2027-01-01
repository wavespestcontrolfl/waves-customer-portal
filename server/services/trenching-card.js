'use strict';

// The technician's termite trenching card: Bring, Check, Mix, Treat and Finish, on the stop, on a visit's SOP and in the library. This gives
// it the products, the pictures and the feet, depth and product the estimate sold; client TrenchingCard.jsx lays it out. READ ONLY.
// The words are from the post-construction directions of the EPA stamped labels: Navigator SC (93182-23, 2024-07-08), Taurus SC
// (53883-279, 2019-11-26) and Termidor SC (7969-210, 2024-04-30).
const logger = require('./logger');
const { productThumb } = require('./product-thumbs');
const { labelLinks } = require('./pretreat-card');
const { parsedEstimateData, resolveEstimateJob } = require('./pretreat-estimate-job');
const { proposalIsAuthoritative, storedTrenchingRows, trenchingRowFeet } = require('./estimate-result-container');
const { SPECIALTY } = require('./pricing-engine/constants');
const { EQUIPMENT_STEPS } = require('../config/equipment-steps');

// Navigator is the same fipronil at the same mix and takes the place of Taurus (owner 2027-01-01), so a job sold with Taurus may use either.
const PRODUCTS = [{ name: 'Navigator SC', epa: '93182-23', standsInFor: 'Taurus SC' }, { name: 'Taurus SC', epa: '53883-279' }, { name: 'Termidor SC', epa: '7969-210' }];
// Fluid ounces for a finished gallon: the card's 0.06% mix, and the labels' stronger 0.125%.
const MIX_OZ = 0.8;
const HIGH_OZ = 1.6;
const PICTURES = {
  tank: '110 gallon spray tank', pump: 'Udor Kappa 18 12 hp', gun: 'LESCO MAG1 original spray gun', backpack: 'FlowZone Typhoon 2.5', gloves: 'flocked nitrile gloves',
  glasses: 'safety goggles', tape: 'Stanley PowerLock 25 ft tape measure', sticker: 'termite protection notice sticker', spade: 'Kobalt trenching spade',
  flags: 'Zozen orange marking flags', ears: 'eye-and-ear-protection', patch: 'Drylok Fast Plug hydraulic cement', pan: 'Marshalltown QLT 12 in mud pan', knife: 'ALLWAY 3 in plastic putty knife', respirator: '3M half-face respirator with pink/yellow cartridges',
  // Not bought yet: on the Buy list, picked on reviews, parts and price (owner 2026-12-30).
  kit: 'B&G VersaGun termite tool kit #435', hammer: 'Milwaukee M18 1 in SDS-Plus rotary hammer, D-handle (2613-20)', bit: 'Bosch SDS-Plus masonry bit, 9/16 x 12 in', plugs: 'Super Plugs 9/16 in (250 count)',
};

const isTrenching = ({ programKey, visitNumber }) => programKey === 'termite' && String(visitNumber) === '3';

// The one value every line agrees on, or null.
const onlyOne = (values) => {
  const known = [...new Set(values.filter(Boolean))];
  return known.length === 1 ? known[0] : null;
};

// The product as sold. At a strength that is not the card's 0.06%, the name says so. The strength is the ounces over the gallons the line
// was priced with, because typed ounces keep the rate "standard".
function soldProduct({ productKey, applicationRate, productOz, finishedGallons }) {
  const name = SPECIALTY.trenching.products[productKey]?.catalogProductName;
  const priced = Math.round((Number(productOz) / Number(finishedGallons)) * 100) / 100;
  const oz = Number.isFinite(priced) && priced > 0 ? priced : MIX_OZ;
  if (!name || (oz === MIX_OZ && applicationRate !== 'high')) return { name };
  return { name, other: `${name} at ${applicationRate === 'high' || oz === HIGH_OZ ? '0.125%' : `${oz} fl oz a gallon`}` };
}

// What an estimate sold. Null: no trenching on it. An authored proposal is what the customer agreed to, so the priced line behind it gives
// only the sizes.
function trenchingJobFromEstimate(estimate) {
  const data = parsedEstimateData(estimate?.estimate_data);
  const rows = storedTrenchingRows(data, { pricingAuthority: estimate?.pricing_authority });
  if (!rows.length) return null;
  // Soil and concrete are compared together: 120 and 0 on one line, 0 and 40 on another, is no one job.
  const feet = rows.map(trenchingRowFeet).filter(({ soil, concrete }) => soil + concrete > 0);
  const oneSize = new Set(feet.map(({ soil, concrete }) => `${Math.round(soil)}/${Math.round(concrete)}`)).size === 1;
  const products = rows.map(soldProduct);
  return {
    soilFeet: oneSize ? Math.round(feet[0].soil) : null,
    concreteFeet: oneSize ? Math.round(feet[0].concrete) : null,
    depthFt: onlyOne(rows.map((row) => Number(row.trenchDepthFt))),
    productName: proposalIsAuthoritative(data) ? null : products.find(({ other }) => other)?.other || onlyOne(products.map(({ name }) => name)),
  };
}

/** The card with no job behind it, for the library. The second argument is what the estimate sold. */
async function trenchingCard(conn, { soilFeet = null, concreteFeet = null, depthFt = null, productName = null } = {}) {
  const labels = await labelLinks(conn, PRODUCTS);
  const sold = productName && PRODUCTS.filter(({ name, standsInFor }) => [name, standsInFor].includes(productName));
  return {
    // What "This step is wrong" can name (sop-step-reports.js): the card's own steps.
    parts: ['Bring', 'Check', 'Mix', 'Treat', 'Finish'],
    soilFeet,
    concreteFeet,
    depthFt,
    // Sold with a product or strength the card has no directions for: no amounts at all, never another product's.
    ...(sold?.length === 0 && { notReady: productName }),
    products: (sold || PRODUCTS).map(({ standsInFor: _sold, ...product }) => ({ ...product, picture: productThumb(product.name), labelPicture: productThumb(`${product.name} label`), labelUrl: labels.get(product.epa) || null })),
    pictures: Object.fromEntries(Object.entries(PICTURES).map(([key, name]) => [key, productThumb(name)])),
    // How to run what it sprays with, by the picture's key.
    steps: { pump: EQUIPMENT_STEPS.tank_2_pump, backpack: EQUIPMENT_STEPS.backpack_sprayer },
  };
}

async function trenchingCardForVisit(conn, visitId) {
  const visit = await conn('scheduled_services').where({ id: visitId }).first('id', 'customer_id').catch((err) => {
    logger.warn(`[trenching-card] visit ${visitId} not read: ${err.message}`);
    return null;
  });
  return trenchingCard(conn, await resolveEstimateJob(conn, visit, trenchingJobFromEstimate) || {});
}

/** Puts the card on each trenching procedure of a stop. */
async function attachTrenchingCards(procedures, visitId, conn) {
  const mine = procedures.filter((procedure) => procedure && isTrenching(procedure));
  if (!mine.length) return;
  const card = await trenchingCardForVisit(conn, visitId);
  mine.forEach((procedure) => { procedure.trenching = card; });
}

/** An SOP with the card in place of its steps: the visit's own, or the library's. */
async function withTrenchingCard(sop, conn, visitId = null) {
  if (!sop?.available || !isTrenching(sop.service)) return sop;
  return { ...sop, trenching: await (visitId ? trenchingCardForVisit(conn, visitId) : trenchingCard(conn)) };
}

module.exports = { attachTrenchingCards, withTrenchingCard };
