'use strict';

// The technician's Bora-Care card (owner 2026-12-28): Bring, Check, Mix, Spray and Finish for an attic, new framing or a crawlspace, on the
// stop, on a visit's SOP and in the library. This gives it the pictures, the label and what the estimate sold; client BoraCareCard.jsx lays
// it out. READ ONLY. The gallons for an attic come from the same hints as the Complete sheet (boracare-closeout.js).
const logger = require('./logger');
const { productThumb } = require('./product-thumbs');
const { documentLink } = require('./protocol-product-documents');
const { loadCloseoutDosageHints } = require('./closeout-dosage-hints');
const { findConsumerNotice } = require('./consumer-notices');
const { etDateString } = require('../utils/datetime-et');
const { BORA_CARE_EPA_REG, buildBoraCareDosageHints } = require('./boracare-closeout');
const { EQUIPMENT_STEPS } = require('../config/equipment-steps');

const PROFILE = { serviceKey: 'bora_care' };
const PICTURES = {
  product: 'Bora-Care', atticSprayer: 'Bora-Care 12V Attic Sprayer', bg: 'B&G 1 gal sprayer N124-S', remote: 'Briidea 12V wireless sprayer remote', cable: 'bfxm-sae-extension-cable-10-awg', bucket: 'epackagesupply-5-gal-bucket-with-screw-on-lid',
  drill: 'Milwaukee M18 drill driver', mixer: 'LEVEL5 paint and mud mixer 13 in drill attachment', gloves: 'flocked nitrile gloves', goggles: 'safety goggles',
  respirator: '3M half-face respirator with pink/yellow cartridges', spillKit: 'spill-kit', light: 'Milwaukee M18 Rover work light', ladder: 'Little Giant Multi ladder 14 ft reach', probe: 'HDX 6-in-1 screwdriver (orange handle)',
  tape: 'Stanley PowerLock 25 ft tape measure', sticker: 'termite protection notice sticker',
};

const isBoraCare = ({ programKey, visitNumber }) => programKey === 'termite' && String(visitNumber) === '5';

async function labelUrl(conn) {
  try {
    const row = await conn('products_catalog').where({ epa_reg_number: BORA_CARE_EPA_REG, active: true }).first('label_url');
    return documentLink(row?.label_url);
  } catch (err) {
    logger.warn(`[bora-care-card] label not read: ${err.message}`);
    return null;
  }
}

/** The card with no job behind it, for the library: a standard attic's gallons, and no size. The second argument is what a visit knows. */
async function boraCareCard(conn, hints = null) {
  const { atticFloorSqFt, unacceptedEstimateAtticSqFt, mixGalPerAtticSqFt, estimatedFinishedGal, dilutionLabel } = hints || buildBoraCareDosageHints({ profile: PROFILE });
  return {
    // What "This step is wrong" can name (sop-step-reports.js): the card's own steps.
    parts: ['Bring', 'Check', 'Mix', 'Spray', 'Finish'],
    atticSqFt: atticFloorSqFt || unacceptedEstimateAtticSqFt || null,
    hints: { mixGalPerAtticSqFt, estimatedFinishedGal },
    dilutionLabel,
    labelUrl: await labelUrl(conn),
    pictures: Object.fromEntries(Object.entries(PICTURES).map(([key, name]) => [key, productThumb(name)])),
    steps: { bg: EQUIPMENT_STEPS.bg_sprayer },
  };
}

// Rule 5E-14.105(1): the customer signs Florida's notice (FDACS-13692) before the treatment. The appointment's banner only knows the agreement,
// so the card says when this one is missing, and says nothing when it is on file (owner 2026-12-28: not a line on every card).
async function noticeWarning(conn, visitId) {
  try {
    const { customer_id: customerId } = await conn('scheduled_services').where({ id: visitId }).first();
    if (await findConsumerNotice(conn, customerId, { onOrBefore: etDateString() })) return null;
    return 'No signed Florida consumer notice on file. Get it signed before you start.';
  } catch (err) {
    logger.warn(`[bora-care-card] notice for visit ${visitId} not read: ${err.message}`);
    return 'Could not check for the signed Florida consumer notice. Ask the office before you start.';
  }
}

async function visitHints(conn, visitId) {
  try {
    const visit = await conn('scheduled_services').where({ id: visitId }).first();
    return (await loadCloseoutDosageHints(conn, visit, { profile: PROFILE }))?.boraCare || null;
  } catch (err) {
    logger.warn(`[bora-care-card] visit ${visitId} not read: ${err.message}`);
    return null;
  }
}

const visitCard = async (conn, visitId) => ({ ...await boraCareCard(conn, await visitHints(conn, visitId)), noticeWarning: await noticeWarning(conn, visitId) });

/** Puts the card on each Bora-Care procedure of a stop. */
async function attachBoraCareCards(procedures, visitId, conn) {
  const mine = procedures.filter((procedure) => procedure && isBoraCare(procedure));
  if (!mine.length) return;
  const card = await visitCard(conn, visitId);
  mine.forEach((procedure) => { procedure.boraCare = card; });
}

/** An SOP with the card in place of its steps: the visit's own, or the library's. */
async function withBoraCareCard(sop, conn, visitId = null) {
  if (!sop?.available || !isBoraCare(sop.service)) return sop;
  return { ...sop, boraCare: await (visitId ? visitCard(conn, visitId) : boraCareCard(conn)) };
}

module.exports = { attachBoraCareCards, withBoraCareCard };
