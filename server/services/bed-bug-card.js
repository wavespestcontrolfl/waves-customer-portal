'use strict';

// The technician's bed bug card (owner 2026-12-28): the inspection, treatment 1, and every later visit, on the stop, on a visit's SOP and
// in the library. This gives it the mix, the dust, the equipment, the pictures and the day of the next visit; client BedBugCard.jsx lays
// it out. READ ONLY. The mix and the dust's amount come from the bed bug program in protocols.json.
const logger = require('./logger');
const { productThumb } = require('./product-thumbs');
const { nextDayOf } = require('./flea-card');
const { BED_BUG_CARD_GEAR, withGearPhotos, GEAR } = require('./visit-gear');
const { bed_bug: bedBug } = require('../config/protocols.json');

const isBedBug = ({ programKey, visitNumber }) => programKey === 'bed_bug' && Boolean(BED_BUG_CARD_GEAR[visitNumber]);
// What "This step is wrong" can name (sop-step-reports.js): the card's own steps.
const INSPECTION = ['Bring', 'Check', 'Grade', 'Finish'];
const TREATMENT = ['Bring', 'Check', 'Mix', 'Treat', 'Finish'];

const mixOf = ({ product, perGallon }) => ({ name: product, amount: perGallon.amount, unit: perGallon.unit, picture: productThumb(product) });
const dustOf = ({ product, dose }) => ({ name: product, dose: dose.split(',')[0], picture: productThumb(product) });

/** The card with no job behind it, for the library. `nextDay` is what a visit knows: the day of the one after it. */
function bedBugCard(visitNumber, nextDay = null) {
  const step = bedBug.visits.find(({ visit }) => String(visit) === String(visitNumber));
  const rows = step.mixRates || [];
  const gear = BED_BUG_CARD_GEAR[step.visit].map((key) => ({ key, name: GEAR[key].name }));
  return {
    parts: step.visit === 1 ? INSPECTION : TREATMENT,
    visit: step.visit,
    nextDay,
    mix: rows.filter(({ perGallon }) => perGallon).map(mixOf)[0] || null,
    dust: rows.filter(({ dose }) => dose).map(dustOf)[0] || null,
    gear: Object.fromEntries(withGearPhotos(gear).map(({ key, name, photo, steps }) => [key, { name, photo, steps }])),
  };
}

// The next visit is booked from this one, or from treatment 1 beside it.
async function nextVisitDay(conn, visitId) {
  try {
    const visit = await conn('scheduled_services').where({ id: visitId }).first();
    const own = await nextDayOf(conn, visit);
    return own || (visit.parent_service_id ? await nextDayOf(conn, { ...visit, id: visit.parent_service_id }) : null);
  } catch (err) {
    logger.warn(`[bed-bug-card] visit ${visitId} not read: ${err.message}`);
    return null;
  }
}

/** Puts the card on each bed bug procedure of a stop. */
async function attachBedBugCards(procedures, visitId, conn) {
  const mine = procedures.filter((procedure) => procedure && isBedBug(procedure));
  if (!mine.length) return;
  const nextDay = await nextVisitDay(conn, visitId);
  mine.forEach((procedure) => { procedure.bedBug = bedBugCard(procedure.visitNumber, nextDay); });
}

/** An SOP with the card in place of its steps: the visit's own, or the library's. */
async function withBedBugCard(sop, conn, visitId = null) {
  if (!sop?.available || !isBedBug(sop.service)) return sop;
  return { ...sop, bedBug: bedBugCard(sop.service.visitNumber, visitId && await nextVisitDay(conn, visitId)) };
}

module.exports = { attachBedBugCards, withBedBugCard };
