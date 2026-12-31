'use strict';

// The technician's cockroach card (owner 2026-12-29): a German roach treatment, a vehicle, and the second visit of either, on the stop, on
// a visit's SOP and in the library. This gives it the mix, the gel bait, the equipment, the pictures and the day of the next visit; client
// RoachCard.jsx lays it out. READ ONLY. Every amount comes from the cockroach program in protocols.json. A native roach visit (step 2) keeps
// its written steps.
const logger = require('./logger');
const { productThumb } = require('./product-thumbs');
const { nextDayOf } = require('./flea-card');
const { ROACH_CARD_GEAR, withGearPhotos, GEAR } = require('./visit-gear');
const { cockroach } = require('../config/protocols.json');

const KINDS = { 1: 'german', 3: 'followup', 4: 'vehicle', 5: 'vehicle' };
const isRoachCard = ({ programKey, visitNumber }) => programKey === 'cockroach' && Object.hasOwn(KINDS, String(visitNumber));
const stepOf = (visitNumber) => cockroach.visits.find(({ visit }) => String(visit) === String(visitNumber));

const pictured = (product) => ({ name: product, picture: productThumb(product) });
// The marks on the Antapex cup: 10, 20 and 30 g (owner 2026-12-26).
const strengthsOf = ({ amount, amountMax }) => [['Low', amount], ['Moderate', (amount + amountMax) / 2], ['High', amountMax]].map(([name, grams]) => ({ name, amount: grams }));

function gelOf({ product, dose }) {
  const [each, spots = null] = dose.split('; ');
  return { ...pictured(product), each: each.replace(' per spot', ''), spots };
}

/** The products of a visit. The second visit has no rows of its own: the first one's Antapex and gel bait, and no growth regulator. */
function productsOf(kind, step) {
  const rows = (kind === 'followup' ? stepOf(1) : step).mixRates;
  const antapex = rows.find(({ perGallon }) => perGallon?.amountMax);
  const regulators = kind === 'followup' ? [] : rows.filter(({ perGallon }) => perGallon && !perGallon.amountMax);
  return {
    antapex: { ...pictured(antapex.product), unit: antapex.perGallon.unit, strengths: strengthsOf(antapex.perGallon) },
    regulators: regulators.map(({ product, perGallon, sprayVolume, condition }) => ({ ...pictured(product), amount: perGallon.amount, unit: perGallon.unit, sprayVolume, backup: Boolean(condition) })),
    gel: gelOf(rows.find(({ dose }) => dose)),
    sprayVolume: antapex.sprayVolume,
  };
}

/** The card with no job behind it, for the library. `nextDay` is what a visit knows: the day of the one after it. */
function roachCard(visitNumber, nextDay = null) {
  const step = stepOf(visitNumber);
  const gear = ROACH_CARD_GEAR[step.visit].map((key) => ({ key, name: GEAR[key].name }));
  return {
    // What "This step is wrong" can name (sop-step-reports.js): the card's own steps.
    parts: ['Bring', 'Check', 'Mix', 'Treat', 'Finish'],
    visit: step.visit,
    kind: KINDS[step.visit],
    nextDay,
    ...productsOf(KINDS[step.visit], step),
    gear: Object.fromEntries(withGearPhotos(gear).map(({ key, name, photo, steps }) => [key, { name, photo, steps }])),
  };
}

async function nextVisitDay(conn, visitId) {
  try {
    return await nextDayOf(conn, await conn('scheduled_services').where({ id: visitId }).first());
  } catch (err) {
    logger.warn(`[roach-card] visit ${visitId} not read: ${err.message}`);
    return null;
  }
}

/** Puts the card on each cockroach procedure of a stop that has one. */
async function attachRoachCards(procedures, visitId, conn) {
  const mine = procedures.filter((procedure) => procedure && isRoachCard(procedure));
  if (!mine.length) return;
  const nextDay = await nextVisitDay(conn, visitId);
  mine.forEach((procedure) => { procedure.roachCard = roachCard(procedure.visitNumber, nextDay); });
}

/** An SOP with the card in place of its steps: the visit's own, or the library's. */
async function withRoachCard(sop, conn, visitId = null) {
  if (!sop?.available || !isRoachCard(sop.service)) return sop;
  return { ...sop, roachCard: roachCard(sop.service.visitNumber, visitId && await nextVisitDay(conn, visitId)) };
}

module.exports = { attachRoachCards, withRoachCard };
