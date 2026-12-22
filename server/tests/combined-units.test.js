'use strict';

// One on-file address for several units (combined-units.js). Fictional addresses only.
const { combinedUnitsOnFile, statedUnitFits } = require('../utils/combined-units');
const { statedAddressCorroborates } = require('../services/call-family-name-link');

describe('combinedUnitsOnFile', () => {
  test.each([
    [['12 Example Loop, Unit A And B', null], ['a', 'b']],
    [['12 Example Loop Unit A & B', null], ['a', 'b']],
    [['12 Example Loop, Units 1 and 2, Sampletown, FL 34200', null], ['1', '2']],
    [['12 Example Loop', 'A/B'], ['a', 'b']],
    [['12 Example Loop', 'Units 1 and 2'], ['1', '2']],
    [['12 Example Loop', '1-2'], ['1', '2']],
    [['12 Example Loop', 'Unit A and Unit B'], ['a', 'b']],
  ])('%j holds %j', (lines, units) => {
    expect(combinedUnitsOnFile(...lines)).toMatchObject({ units, street: '12 Example Loop' });
  });

  test.each([
    [['12 Example Loop', null]], [['12 Example Loop', 'Unit A']], [['12 Example Loop, Unit 5', null]],
    [['12 Example Loop', '4-B']], [['12 Example Loop', '200-A']], [['12 Example Loop', '5-101']],
    [['100 Avenue A & B', null]], [['12-14 Example Loop', null]], [['12 Example Loop', 'Unit and garage']],
  ])('%j is one unit, or none', (lines) => { expect(combinedUnitsOnFile(...lines)).toBeNull(); });
});

test('a stated unit fits the set when it is in it, and "1-2" is one unit unless it is the list on file', () => {
  const letters = combinedUnitsOnFile('12 Example Loop, Unit A And B', null);
  for (const said of ['B', 'Unit B', 'b', 'A and B', '', null]) expect(statedUnitFits(letters, said)).toBe(true);
  for (const said of ['C', 'Unit C', 'A and C', 'A/B']) expect(statedUnitFits(letters, said)).toBe(false);
  const numbers = combinedUnitsOnFile('12 Example Loop', '1-2');
  for (const said of ['1', 'Unit 2', '1-2']) expect(statedUnitFits(numbers, said)).toBe(true);
  expect(statedUnitFits(numbers, '3')).toBe(false);
});

describe('the stated address against the account', () => {
  const duplex = { address_line1: '12 Example Loop, Unit A And B', address_line2: null, city: 'Sampletown', zip: '34200' };
  const said = (extra) => ({ street_line_1: '12 Example Loop', city: 'Sampletown', postal_code: '34200', ...extra });
  test('the owner of both halves is matched by either half, or by neither', () => {
    expect(statedAddressCorroborates(said({ street_line_2: 'Unit B' }), duplex)).toBe(true);
    expect(statedAddressCorroborates(said({ street_line_1: '12 Example Loop Unit A' }), duplex)).toBe(true);
    expect(statedAddressCorroborates(said(), duplex)).toBe(true);
  });
  test('another unit, street or ZIP is not', () => {
    expect(statedAddressCorroborates(said({ street_line_2: 'Unit C' }), duplex)).toBe(false);
    expect(statedAddressCorroborates(said({ street_line_1: '12 Sample Way' }), duplex)).toBe(false);
    expect(statedAddressCorroborates(said({ postal_code: '34299' }), duplex)).toBe(false);
  });
  test('an account with one unit still needs that unit', () => {
    expect(statedAddressCorroborates(said({ street_line_2: 'Unit B' }), { ...duplex, address_line1: '12 Example Loop', address_line2: 'Unit A' })).toBe(false);
  });
});
