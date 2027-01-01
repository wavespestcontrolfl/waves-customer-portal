'use strict';

// The technician's bee and wasp card (owner 2026-12-28): Bring, Check, Treat and Finish for nest removal and for its follow-up, on the
// stop, on a visit's SOP and in the library. This gives it the mix, the equipment and the pictures; client BeeWaspCard.jsx lays it out.
// READ ONLY. What goes in the tank comes from the bee_wasp program in protocols.json.
const { productThumb } = require('./product-thumbs');
const { BEE_WASP_CARD_GEAR, withGearPhotos, GEAR } = require('./visit-gear');
const { bee_wasp: program } = require('../config/protocols.json');

const KEYS = { 'LESCO Crosscheck Plus': 'crosscheck', 'LESCO 90/10 Nonionic Surfactant': 'surfactant', 'Atticus Antapex WSG': 'antapex', 'Taurus SC': 'taurus', 'Navigator SC': 'taurus' };
const isBeeWasp = ({ programKey, visitNumber }) => programKey === 'bee_wasp' && Boolean(BEE_WASP_CARD_GEAR[visitNumber]);

const stepOf = (visitNumber) => program.visits.find(({ visit }) => String(visit) === String(visitNumber));

function beeWaspCard(visitNumber, mixRates = stepOf(visitNumber).mixRates) {
  const step = stepOf(visitNumber);
  const gear = BEE_WASP_CARD_GEAR[step.visit].map((key) => ({ key, name: GEAR[key].name }));
  return {
    // What "This step is wrong" can name (sop-step-reports.js): the card's own steps.
    parts: ['Bring', 'Check', 'Treat', 'Finish'],
    visit: step.visit,
    products: Object.fromEntries(mixRates.map(({ product, perGallon }) => [KEYS[product], { name: product, amount: perGallon.amount, unit: perGallon.unit, picture: productThumb(product) }])),
    gear: Object.fromEntries(withGearPhotos(gear).map(({ key, name, photo, steps }) => [key, { name, photo, steps }])),
    sealant: productThumb('OSI Quad Max sealant'),
  };
}

/** Puts the card on each bee and wasp procedure of a stop, with the stop's own products (Navigator once it is in stock). */
function attachBeeWaspCards(procedures) {
  procedures.filter((procedure) => procedure && isBeeWasp(procedure)).forEach((procedure) => { procedure.beeWasp = beeWaspCard(procedure.visitNumber, procedure.mixRates); });
}

/** An SOP with the card in place of its steps. */
const withBeeWaspCard = (sop) => (sop?.available && isBeeWasp(sop.service) ? { ...sop, beeWasp: beeWaspCard(sop.service.visitNumber) } : sop);

module.exports = { attachBeeWaspCards, withBeeWaspCard };
