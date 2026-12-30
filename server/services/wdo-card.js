'use strict';

// The technician's WDO inspection card: Bring, Check, Inspect, Identify and Finish for the real-estate inspection on Form FDACS-13645, on
// the stop, on a visit's SOP and in the library. This gives it the equipment and the pictures; client WdoCard.jsx lays it out. READ ONLY.
const { WDO_CARD_GEAR, withGearPhotos, GEAR } = require('./visit-gear');

// The member's own termite inspection is visit 8: it has no state form, so it has no card.
const isWdo = ({ programKey, visitNumber }) => programKey === 'termite' && String(visitNumber) === '1';

function wdoCard() {
  const gear = WDO_CARD_GEAR.map((key) => ({ key, name: GEAR[key].name }));
  return {
    // What "This step is wrong" can name (sop-step-reports.js): the card's own steps.
    parts: ['Bring', 'Check', 'Inspect', 'Identify', 'Finish'],
    gear: Object.fromEntries(withGearPhotos(gear).map(({ key, name, photo }) => [key, { name, photo }])),
  };
}

/** Puts the card on each WDO inspection of a stop. */
function attachWdoCards(procedures) {
  procedures.filter((procedure) => procedure && isWdo(procedure)).forEach((procedure) => { procedure.wdo = wdoCard(); });
}

/** An SOP with the card in place of its steps. */
const withWdoCard = (sop) => (sop?.available && isWdo(sop.service) ? { ...sop, wdo: wdoCard() } : sop);

module.exports = { attachWdoCards, withWdoCard };
