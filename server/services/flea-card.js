'use strict';

// The technician's flea card (owner 2026-12-28): Bring, Check, Mix, Spray and Finish for treatment 1 and for day 14, on the stop, on a
// visit's SOP and in the library. This gives it the mix, the equipment, the pictures, the home's size and the day of the next visit; client
// FleaCard.jsx lays it out. READ ONLY. What goes in the tank comes from the flea program in protocols.json.
const logger = require('./logger');
const { productThumb } = require('./product-thumbs');
const { loadCloseoutDosageHints } = require('./closeout-dosage-hints');
const { FLEA_CARD_GEAR, withGearPhotos, GEAR } = require('./visit-gear');
const { flea } = require('../config/protocols.json');

const isFlea = ({ programKey, visitNumber }) => programKey === 'flea' && Boolean(FLEA_CARD_GEAR[visitNumber]);

/** The card with no job behind it, for the library. The second argument is what a visit knows: its home's size and its next visit. */
function fleaCard(visitNumber, { homeSqft = null, nextDay = null } = {}) {
  const step = flea.visits.find(({ visit }) => String(visit) === String(visitNumber));
  const gear = FLEA_CARD_GEAR[step.visit].map((key) => ({ key, name: GEAR[key].name }));
  return {
    // What "This step is wrong" can name (sop-step-reports.js): the card's own steps.
    parts: ['Bring', 'Check', 'Mix', 'Spray', 'Finish'],
    visit: step.visit,
    homeSqft,
    nextDay,
    products: step.mixRates.map(({ product, perGallon }) => ({ name: product, amount: perGallon.amount, unit: perGallon.unit, picture: productThumb(product) })),
    gear: Object.fromEntries(withGearPhotos(gear).map(({ key, name, photo, steps }) => [key, { name, photo, steps }])),
  };
}

// The follow-up booked from this visit, by either link a booking path writes, or the next visit of the same package booked up front:
// a finite series, linked only to its first visit (protocol-package-stage.js).
async function nextDayOf(conn, visit) {
  const series = visit.recurring_ongoing === false && (visit.recurring_parent_id || visit.id);
  const booked = (q) => {
    q.where({ parent_service_id: visit.id }).orWhere({ followup_source_service_id: visit.id });
    if (series) q.orWhere({ recurring_parent_id: series, recurring_ongoing: false }).orWhere({ id: series, recurring_ongoing: false });
  };
  const next = await conn('scheduled_services').where(booked)
    .where('scheduled_date', '>', visit.scheduled_date).whereIn('status', ['pending', 'confirmed']).orderBy('scheduled_date').first(conn.raw('scheduled_date::text as day'));
  return next?.day || null;
}

async function visitFacts(conn, visitId) {
  try {
    const visit = await conn('scheduled_services').where({ id: visitId }).first();
    const [hints, nextDay] = await Promise.all([loadCloseoutDosageHints(conn, visit), nextDayOf(conn, visit)]);
    return { homeSqft: hints?.homeSqft || null, nextDay };
  } catch (err) {
    logger.warn(`[flea-card] visit ${visitId} not read: ${err.message}`);
    return {};
  }
}

/** Puts the card on each flea procedure of a stop. */
async function attachFleaCards(procedures, visitId, conn) {
  const mine = procedures.filter((procedure) => procedure && isFlea(procedure));
  if (!mine.length) return;
  const facts = await visitFacts(conn, visitId);
  mine.forEach((procedure) => { procedure.flea = fleaCard(procedure.visitNumber, facts); });
}

/** An SOP with the card in place of its steps: the visit's own, or the library's. */
async function withFleaCard(sop, conn, visitId = null) {
  if (!sop?.available || !isFlea(sop.service)) return sop;
  return { ...sop, flea: fleaCard(sop.service.visitNumber, visitId ? await visitFacts(conn, visitId) : {}) };
}

module.exports = { attachFleaCards, withFleaCard, nextDayOf };
