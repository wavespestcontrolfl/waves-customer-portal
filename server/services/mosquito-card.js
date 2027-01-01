'use strict';

// The technician's mosquito card (owner 2026-12-28): Bring, Check, Water, Spray and Finish, on the stop, on a visit's SOP and in the
// library. This gives it the visit, one full tank, the equipment and the pictures; client MosquitoCard.jsx lays it out. READ ONLY.
// What goes in the tank comes from the mosquito program in protocols.json.
const logger = require('./logger');
const { productThumb } = require('./product-thumbs');
const { INTERVALS, bookedCard } = require('./mosquito-rotation');
const { MOSQUITO_CARD_GEAR, withGearPhotos, GEAR } = require('./visit-gear');
const { mosquito } = require('../config/protocols.json');

const PARTS = {
  spray: ['Bring', 'Check', 'Water', 'Spray', 'Finish'], callback: ['Bring', 'Check', 'Water', 'Spray', 'Finish'],
  water: ['Bring', 'Check', 'Water', 'Finish'], stations: ['Bring', 'Stations', 'Water', 'Finish'],
};
const KINDS = { 1: 'spray', 2: 'water', 3: 'spray', 4: 'callback', 5: 'stations', 6: 'spray', 7: 'spray', 8: 'water' };
const PICTURES = { dunk: 'Summit Mosquito Dunk Tablets', briquet: 'Altosid 30 Day Briquets', refill: 'In2Care In2Mix Refill Sachets' };

// The days before each product may go down again, for a visit whose home history nobody read too (a one-time job, the library). Tekko
// Pro's is the program's own note.
const WAITS = {
  'Adjourn SC': { name: INTERVALS.polyzone.name, days: INTERVALS.polyzone.days },
  'LESCO Crosscheck Plus': { name: 'Any bifenthrin', days: INTERVALS.bifenthrin.days },
  'Tekko Pro IGR': { name: 'Tekko Pro', days: 14 },
};

const isMosquito = ({ programKey, visitNumber }) => programKey === 'mosquito' && Boolean(KINDS[visitNumber]);

/** The card with no job behind it. */
function mosquitoCard(visitNumber) {
  const step = mosquito.visits.find(({ visit }) => String(visit) === String(visitNumber));
  const kind = KINDS[step.visit];
  const tank = (step.mixRates || []).filter(({ perGallon }) => perGallon);
  return {
    // What "This step is wrong" can name (sop-step-reports.js): the card's own steps.
    parts: PARTS[kind],
    visit: step.visit,
    kind,
    // "1 gal per 1,500 sq ft"
    sqftPerGallon: tank.length ? Number(tank[0].sprayVolume.match(/per ([\d,]+) sq ft/)[1].replace(',', '')) : null,
    waits: kind === 'spray' ? tank.map(({ product }) => WAITS[product]) : [],
    products: tank.map(({ product, perGallon }) => ({ name: product, amount: perGallon.amount, unit: perGallon.unit, picture: productThumb(product) })),
    gear: Object.fromEntries(withGearPhotos(MOSQUITO_CARD_GEAR[step.visit].map((key) => ({ key, name: GEAR[key].name })))
      .map(({ key, name, photo, steps }) => [key, { name, photo, steps }])),
    pictures: Object.fromEntries(Object.entries(PICTURES).map(([key, name]) => [key, productThumb(name)])),
  };
}

/** Puts the card on each mosquito procedure of a stop. What went down there too recently is the procedure's own `rotationNote`. */
function attachMosquitoCards(procedures) {
  procedures.filter((procedure) => procedure && isMosquito(procedure))
    .forEach((procedure) => { procedure.mosquito = mosquitoCard(procedure.visitNumber); });
}

// What went down at the home too recently, as on the stop.
async function noteOf(conn, visitId) {
  try {
    const visit = await conn('scheduled_services as v').leftJoin('services as s', 's.id', 'v.service_id').where('v.id', visitId).first('v.*', 's.service_key');
    return (await bookedCard(conn, visit, visit.service_key)).cardNote;
  } catch (err) {
    logger.warn(`[mosquito-card] visit ${visitId} not read: ${err.message}`);
    return null;
  }
}

/** An SOP with the card in place of its steps: the visit's own, or the library's. */
async function withMosquitoCard(sop, conn, visitId = null) {
  if (!sop?.available || !isMosquito(sop.service)) return sop;
  return { ...sop, mosquito: { ...mosquitoCard(sop.service.visitNumber), note: visitId && await noteOf(conn, visitId) } };
}

module.exports = { attachMosquitoCards, withMosquitoCard };
