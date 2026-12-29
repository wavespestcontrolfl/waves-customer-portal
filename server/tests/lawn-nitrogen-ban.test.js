const { nitrogenBanFor } = require('../services/lawn-nitrogen-ban');

const BRADENTON = { city: 'Bradenton', zip: '34209' };
const NORTH_PORT = { city: 'North Port', zip: '34287' };
const on = (address, visitDate) => nitrogenBanFor({ address, visitDate });

test('the county ban runs June 1 to September 30', () => {
  expect(on(BRADENTON, '2027-05-31')).toBeNull();
  expect(on(BRADENTON, '2027-06-01').message).toBe('Fertilizer ban June 1 to September 30: no nitrogen or phosphorus on lawns.');
  expect(on(BRADENTON, '2027-09-30')).not.toBeNull();
  expect(on(BRADENTON, '2027-10-01')).toBeNull();
});

test('North Port starts April 1', () => {
  expect(on(NORTH_PORT, '2027-03-31')).toBeNull();
  expect(on(NORTH_PORT, '2027-04-01').message).toMatch(/^Fertilizer ban April 1/);
  expect(on(NORTH_PORT, '2027-10-01')).toBeNull();
});

test('an address with no county on file is warned for the county dates', () => {
  expect(on({}, '2027-07-01').message).toMatch(/June 1/);
  expect(on(undefined, '2027-04-15')).toBeNull();
  expect(on(BRADENTON, null)).toBeNull();
});

test('only products with nitrogen or phosphorus are named', () => {
  const pattern = new RegExp(on(BRADENTON, '2027-07-01').pattern, 'i');
  for (const name of ['LESCO Chelated Iron Plus', 'LESCO 20-0-0 60% CRN Plus Micros', 'LESCO 10-0-22 50% PolyPlus', '46-0-0 Urea Professional Fertilizer', 'LESCO 13-24-6 Landscape Starter',
    'Starter 0-20-0', 'LESCO Dimension 0.21% 18-0-10 50% PolyPlus']) expect(name).toMatch(pattern);
  for (const name of ['LESCO K-Flow 0-0-25 17% S Turfgrass Liquid Fertilizer', 'LESCO Elite 0-0-28 AM 7.5% Fe', 'LESCO Chelated AM + Micros Turf & Ornamental Liquid Micronutrient',
    'LESCO Nutra-TECH T&O Micronutrient Package', 'Celsius WG', 'Chelated Iron 6%']) expect(name).not.toMatch(pattern);
});
