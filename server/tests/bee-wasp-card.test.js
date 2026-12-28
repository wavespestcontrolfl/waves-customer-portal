'use strict';
// What the bee and wasp card is given for nest removal and for its follow-up: the program's own mix, and the equipment with its pictures.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const { attachBeeWaspCards, withBeeWaspCard } = require('../services/bee-wasp-card');

const visit = (visitNumber) => {
  const procedure = { programKey: 'bee_wasp', visitNumber };
  attachBeeWaspCards([procedure, null]);
  return procedure.beeWasp;
};
const mix = (card) => Object.entries(card.products).map(([key, { amount, unit }]) => [key, amount, unit]);
const CROSSCHECK = [['crosscheck', 1, 'fl oz'], ['surfactant', 0.0625, 'fl oz'], ['antapex', 30, 'g']];

test('nest removal has Crosscheck with its surfactant, Antapex and Taurus at the program\'s strengths; the follow-up has no Taurus', () => {
  expect(mix(visit(1))).toEqual([...CROSSCHECK, ['taurus', 0.8, 'fl oz']]);
  expect(mix(visit('2'))).toEqual(CROSSCHECK);
});

test('every product and every piece of equipment has its picture, and both sprayers their steps', () => {
  for (const card of [visit(1), visit(2)]) {
    expect([card.sealant, ...Object.values(card.products).map(({ picture }) => picture), ...Object.values(card.gear).map(({ photo }) => photo)].every(Boolean)).toBe(true);
    expect(card.gear.bee_suit.name).toBe('Bee suit, veil and gloves');
    expect([card.gear.bg_sprayer, card.gear.backpack_sprayer].every(({ steps }) => steps.length)).toBe(true);
  }
});

test('only a bee and wasp procedure or SOP gets the card', () => {
  const others = [{ programKey: 'cockroach', visitNumber: 1 }, { programKey: 'field_nonchemical', visitNumber: 1 }, { programKey: 'bee_wasp', visitNumber: null }];
  attachBeeWaspCards(others);
  expect(others.map(({ beeWasp }) => beeWasp)).toEqual([undefined, undefined, undefined]);
  const sop = { available: true, service: { programKey: 'bee_wasp', visitNumber: 2 } };
  expect(withBeeWaspCard(sop).beeWasp).toMatchObject({ visit: 2, parts: ['Bring', 'Check', 'Treat', 'Finish'] });
  for (const other of [{ ...sop, service: { programKey: 'pest', visitNumber: 1 } }, { available: false }, null]) expect(withBeeWaspCard(other)).toBe(other);
});
