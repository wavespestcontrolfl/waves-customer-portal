'use strict';

// The technician's termite foam card (owner 2026-12-28): Bring, Check, Drill, Foam and Finish, inside or outside, on the stop, on a
// visit's SOP and in the library. This gives it the pictures, the label and the holes the estimate sold; client TermiteFoamCard.jsx lays
// it out. READ ONLY. The words are from the EPA stamped label (499-563, 2016-04-11), BASF's safety sheet and the owner's foam protocol.
const logger = require('./logger');
const { productThumb } = require('./product-thumbs');
const { documentLink } = require('./protocol-product-documents');
const { resolveEstimateJob } = require('./pretreat-estimate-job');
const { storedFoamDrillRows, storedFoamRecurringRows } = require('./estimate-result-container');
const { SPECIALTY } = require('./pricing-engine/constants');
const { EQUIPMENT_STEPS } = require('../config/equipment-steps');

const EPA = '499-563';
const PICTURES = {
  foam: 'Termidor Foam', label: 'Termidor Foam label', drill: 'Milwaukee M18 drill driver', battery: 'Milwaukee M18 battery', bit: 'drill-bit-1-4-in', masonryBit: 'masonry-bit-3-8-in',
  spackling: 'dap-drydex-spackling', woodFiller: 'dap-plastic-wood-x', plugs: 'concrete-hole-plugs-3-8-in', vacuum: 'Hoover Commercial shoulder vacuum', light: 'Outlite flashlight #1',
  probe: 'HDX 6-in-1 screwdriver (orange handle)', meter: 'moisture-meter', gloves: 'Vulcan blue nitrile gloves', glasses: 'safety-goggles', sticker: 'termite protection notice sticker',
};

const isFoam = ({ programKey, visitNumber }) => programKey === 'termite' && String(visitNumber) === '4';

// The holes an estimate sold and the cans its price is built on. Two foam lines with different counts: neither is shown, as nothing says
// which one this visit is. Null: no foam on this estimate.
function foamJobFromEstimate(estimate) {
  const options = { pricingAuthority: estimate?.pricing_authority };
  const rows = [...storedFoamDrillRows(estimate?.estimate_data, options), ...storedFoamRecurringRows(estimate?.estimate_data, options)];
  if (!rows.length) return null;
  const sold = [...new Set(rows.map(({ points }) => Number(points)).filter((points) => points > 0))];
  const holes = sold.length === 1 ? sold[0] : null;
  return { holes, cans: (holes && SPECIALTY.foamDrill.tiers.find(({ maxPoints }) => holes <= maxPoints)?.cans) || null };
}

// Not read: the label's row opens nothing.
async function labelUrl(conn) {
  try {
    const row = await conn('products_catalog').where({ epa_reg_number: EPA, active: true }).first('label_url');
    return documentLink(row?.label_url);
  } catch (err) {
    logger.warn(`[termite-foam-card] label not read: ${err.message}`);
    return null;
  }
}

/** The card with no job behind it, for the library. The second argument is what the estimate sold. */
async function foamCard(conn, { holes = null, cans = null } = {}) {
  return {
    // What "This step is wrong" can name (sop-step-reports.js): the card's own steps.
    parts: ['Bring', 'Check', 'Drill', 'Foam', 'Finish'],
    epa: EPA,
    holes,
    cans,
    labelUrl: await labelUrl(conn),
    pictures: Object.fromEntries(Object.entries(PICTURES).map(([key, name]) => [key, productThumb(name)])),
    // How to run the foam kit, once it has a page.
    steps: { foam: EQUIPMENT_STEPS.foam_drill_kit },
  };
}

async function foamCardForVisit(conn, visitId) {
  const visit = await conn('scheduled_services').where({ id: visitId }).first('id', 'customer_id').catch((err) => {
    logger.warn(`[termite-foam-card] visit ${visitId} not read: ${err.message}`);
    return null;
  });
  return foamCard(conn, await resolveEstimateJob(conn, visit, foamJobFromEstimate) || {});
}

/** Puts the card on each foam procedure of a stop. */
async function attachFoamCards(procedures, visitId, conn) {
  const mine = procedures.filter((procedure) => procedure && isFoam(procedure));
  if (!mine.length) return;
  const card = await foamCardForVisit(conn, visitId);
  mine.forEach((procedure) => { procedure.foam = card; });
}

/** An SOP with the card in place of its steps: the visit's own, or the library's. */
async function withFoamCard(sop, conn, visitId = null) {
  if (!sop?.available || !isFoam(sop.service)) return sop;
  return { ...sop, foam: await (visitId ? foamCardForVisit(conn, visitId) : foamCard(conn)) };
}

module.exports = { attachFoamCards, withFoamCard };
