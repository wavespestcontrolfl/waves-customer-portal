'use strict';

// The technician's cards for the two lawn jobs that put no product down: plugging and the soil test. On the stop, on the visit's SOP and in
// the library. Their words are in the client's PluggingCard.jsx and SoilTestCard.jsx; this gives them the equipment and the pictures. READ ONLY.
const { PLUGGING_CARD_GEAR, SOIL_TEST_CARD_GEAR, withGearPhotos, GEAR } = require('./visit-gear');

// By visit of the lawn_jobs program (protocols.json): the key the card has, its steps and its equipment.
const CARDS = {
  1: { key: 'plugging', parts: ['Bring', 'Check', 'Plant', 'Finish'], gear: PLUGGING_CARD_GEAR },
  2: { key: 'soilTest', parts: ['Bring', 'Check', 'Sample', 'Finish'], gear: SOIL_TEST_CARD_GEAR },
};

function lawnJobCard(of, key) {
  const card = of?.programKey === 'lawn_jobs' && CARDS[of.visitNumber];
  if (!card || card.key !== key) return null;
  const gear = withGearPhotos(card.gear.map((each) => ({ key: each, name: GEAR[each].name })));
  return { parts: card.parts, gear: Object.fromEntries(gear.map(({ key: each, name, photo }) => [each, { name, photo }])) };
}

function attachLawnJobCards(procedures, key) {
  for (const procedure of procedures) {
    const card = lawnJobCard(procedure, key);
    if (card) procedure[key] = card;
  }
}

function withLawnJobCard(sop, key) {
  const card = sop?.available && lawnJobCard(sop.service, key);
  return card ? { ...sop, [key]: card } : sop;
}

module.exports = { attachLawnJobCards, withLawnJobCard };
