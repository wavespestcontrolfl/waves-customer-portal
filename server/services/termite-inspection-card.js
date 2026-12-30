'use strict';

// The technician's termite inspection card: Bring, Check, Inspect, Identify and Finish, on the stop, on the visit's SOP and in the library.
// One card for the paid inspection and the WaveGuard yearly check (owner 2026-12-30). Its words are in the client's TermiteInspectionCard.jsx;
// this gives it the equipment and the pictures. READ ONLY.
const { TERMITE_INSPECTION_CARD_GEAR, withGearPhotos, GEAR } = require('./visit-gear');

const isTermiteInspection = (of) => of?.programKey === 'termite' && String(of.visitNumber) === '8';

function termiteInspectionCard() {
  const gear = TERMITE_INSPECTION_CARD_GEAR.map((key) => ({ key, name: GEAR[key].name }));
  return {
    // What "This step is wrong" can name (sop-step-reports.js): the card's own steps.
    parts: ['Bring', 'Check', 'Inspect', 'Identify', 'Finish'],
    gear: Object.fromEntries(withGearPhotos(gear).map(({ key, name, photo }) => [key, { name, photo }])),
  };
}

const attachTermiteInspectionCards = (procedures) => {
  procedures.filter(isTermiteInspection).forEach((procedure) => { procedure.termiteInspection = termiteInspectionCard(); });
};

const withTermiteInspectionCard = (sop) => (sop?.available && isTermiteInspection(sop.service) ? { ...sop, termiteInspection: termiteInspectionCard() } : sop);

module.exports = { attachTermiteInspectionCards, withTermiteInspectionCard };
