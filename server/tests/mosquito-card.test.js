'use strict';
// What the mosquito card is given for each kind of visit: its steps, one full tank at the program's own strength, and the equipment.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const logger = require('../services/logger');
const { attachMosquitoCards, withMosquitoCard } = require('../services/mosquito-card');
const { mosquito } = require('../config/protocols.json');

const card = (visitNumber) => {
  const procedure = { programKey: 'mosquito', visitNumber };
  attachMosquitoCards([procedure, null]);
  return procedure.mosquito;
};
const tank = (visitNumber) => card(visitNumber).products.map(({ name, amount, unit }) => [name, amount, unit]);
const sprayer = (visitNumber) => Object.keys(card(visitNumber).gear).includes('mist_blower');

test('a visit has a Spray step and the blower only when it may spray', () => {
  const sprays = mosquito.visits.map(({ visit }) => visit).filter((visit) => card(visit).parts.includes('Spray'));
  expect(sprays).toEqual([1, 3, 4, 6, 7]);
  expect(mosquito.visits.map(({ visit }) => visit).filter(sprayer)).toEqual(sprays);
  expect(card(5).parts).toEqual(['Bring', 'Stations', 'Water', 'Finish']);
});

test('each tank is the program\'s own mix, and says how far a gallon goes', () => {
  const first = [['Adjourn SC', 1.1, 'fl oz'], ['Tekko Pro IGR', 1, 'fl oz']];
  expect([tank(1), tank(3)]).toEqual([first, first]);
  expect([tank('4'), tank(6), tank(7)]).toEqual([[['LESCO Crosscheck Plus', 0.33, 'fl oz']], [['LESCO Crosscheck Plus', 1, 'fl oz']], [['Adjourn SC', 0.75, 'fl oz']]]);
  expect([1, 3, 4, 6, 7].map((visit) => card(visit).sqftPerGallon)).toEqual([1500, 1500, 1000, 1000, 1000]);
  expect([2, 5, 8].map((visit) => [tank(visit), card(visit).sqftPerGallon])).toEqual([[[], null], [[], null], [[], null]]);
});

test('each spray keeps its wait time with no home behind it', () => {
  const waits = (visit) => card(visit).waits.map(({ name, days }) => [name, days]);
  expect([waits(1), waits(3)]).toEqual(Array(2).fill([['Adjourn or PolyZone', 21], ['Tekko Pro', 14]]));
  expect([waits(6), waits(7)]).toEqual([[['Any bifenthrin', 28]], [['Adjourn or PolyZone', 21]]]);
  expect([2, 4, 5, 8].flatMap(waits)).toEqual([]);
});

test('every visit brings the gloves, eye protection and mask the dunk and refill labels ask for, and everything has its picture', () => {
  for (const { visit } of mosquito.visits) {
    const { gear, products, pictures } = card(visit);
    expect(Object.keys(gear)).toEqual(expect.arrayContaining(['gloves', 'safety_glasses', 'particle_mask']));
    expect([...Object.values(gear).map(({ photo }) => photo), ...products.map(({ picture }) => picture), ...Object.values(pictures)].every(Boolean)).toBe(true);
  }
  expect(card(1).gear.mist_blower.steps.map(({ title }) => title)).toContain('Safety');
});

test('only a mosquito procedure gets the card', () => {
  const others = [{ programKey: 'mosquito_misting', visitNumber: 1 }, { programKey: 'mosquito', visitNumber: null }, { programKey: 'flea', visitNumber: 1 }];
  attachMosquitoCards(others);
  expect(others.map((procedure) => procedure.mosquito)).toEqual([undefined, undefined, undefined]);
});

test('an SOP shows the card, with no home in the library, and any other SOP stays as it is', async () => {
  const sop = { available: true, service: { programKey: 'mosquito', visitNumber: 6 } };
  expect((await withMosquitoCard(sop, null)).mosquito).toMatchObject({ visit: 6, note: null });
  const down = () => { throw new Error('down'); };
  expect((await withMosquitoCard(sop, down, 'v1')).mosquito).toMatchObject({ visit: 6, note: null });
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('[mosquito-card]'));
  for (const other of [{ ...sop, service: { programKey: 'pest', visitNumber: 1 } }, { available: false }, null]) expect(await withMosquitoCard(other, down, 'v1')).toBe(other);
});
