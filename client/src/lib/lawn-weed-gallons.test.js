import { rowAmount } from './fast-complete-products';
import { describe, expect, test } from 'vitest';
import { GALLON_CHOICES, gallonsDose, gallonsOf, mixKeyOf, mixesOf, perGallonLine, resultLine, withLawnGallons } from './lawn-weed-gallons';

// The program's staged rows: ounces per 1,000 sq ft and the month's water, 2 gallons per 1,000 in the cool months, 1 in the warm ones.
const celsius = (carrier) => ({ productId: 'c', name: 'Celsius WG', dimension: 'weight', plannedRatePer1000: 0.085, plannedRateUnit: 'oz', plannedCarrierGalPer1000: carrier });
const certainty = { productId: 't', name: 'Certainty Turf Herbicide', dimension: 'weight', plannedRatePer1000: 0.028, plannedRateUnit: 'oz', plannedCarrierGalPer1000: 2 };
const blindside = { productId: 'b', name: 'Blindside', dimension: 'weight', plannedRatePer1000: 0.149, plannedRateUnit: 'oz', plannedCarrierGalPer1000: 1 };
const surfactant = (carrier) => ({ productId: 's', name: 'Nonionic Surfactant', dimension: 'liquid', plannedConcentrationPct: 0.25, plannedCarrierGalPer1000: carrier });
const grams = (row, sprayedGallons) => gallonsDose({ ...row, sprayedGallons })?.amount;

describe('withLawnGallons: a mix nobody set gallons for takes what the whole lawn takes', () => {
  const mix = (extra = {}) => [celsius(2), surfactant(2)].map((row) => ({ ...row, weedGroup: 'g', ...extra }));
  const gallons = (rows, sqft) => withLawnGallons(rows, sqft).map((row) => row.sprayedGallons);

  test('the lawn size times the carrier, to a tenth, on every product of the mix', () => {
    expect(gallons(mix(), 6100)).toEqual([12.2, 12.2]);
    // 12.2 gallons of a 2 gallon per 1,000 mix is the program rate on 6,100 sq ft.
    expect(grams(celsius(2), 12.2)).toBeCloseTo(0.085 * 28.3495 * 6.1, 1);
  });

  test('gallons worked out from an amount or square feet work out the other products past the 40 a technician may pick', () => {
    const [worked] = withLawnGallons([{ ...celsius(2), weedGroup: 'g', tankEntry: 'amount', treatedSqft: 21000 }], 30000);
    expect([worked.sprayedGallons, gallonsDose(worked).amount]).toEqual([42, expect.closeTo(0.085 * 28.3495 * 21, 1)]);
    expect(gallonsDose({ ...celsius(2), sprayedGallons: 42 })).toBeNull();
  });

  test('a small patch gets the rate on its own square feet, not on its water rounded to a hundredth', () => {
    const [weed, wetter] = withLawnGallons(mix({ treatedSqft: '13' }), 6100);
    expect(weed.sprayedGallons).toBe(0.03);
    expect(gallonsDose(weed).amount).toBe(0.031);
    // A quarter percent of 0.026 gallons, in fluid ounces.
    expect(gallonsDose(wetter).amount).toBe(0.008);
    expect(perGallonLine([weed, wetter])).toBe(perGallonLine(mix()));
  });

  test('gallons the technician set stand, and so does an "Other" box left empty', () => {
    expect(gallons(mix({ sprayedGallons: 1 }), 6100)).toEqual([1, 1]);
    expect(gallons(mix({ gallonsOther: true, sprayedGallons: '' }), 6100)).toEqual(['', '']);
  });

  test('nothing is guessed: no lawn size, no carrier rate, more than the box takes, or a row outside a mix', () => {
    expect(gallons(mix(), null)).toEqual([undefined, undefined]);
    expect(gallons(mix().map((row) => ({ ...row, plannedCarrierGalPer1000: null })), 6100)).toEqual([undefined, undefined]);
    expect(gallons(mix(), 30000)).toEqual([undefined, undefined]);
    expect(gallons([celsius(2)], 6100)).toEqual([undefined]);
  });
});

describe('gallonsDose: gallons / carrier x rate per 1,000', () => {
  // [gallons, Celsius g at 2 gal, Celsius g at 1 gal, Certainty g at 2 gal, Blindside g at 1 gal, surfactant fl oz]
  const TABLE = [
    [0.25, 0.301, 0.602, 0.099, 1.056, 0.08],
    [0.5, 0.602, 1.205, 0.198, 2.112, 0.16],
    [0.75, 0.904, 1.807, 0.298, 3.168, 0.24],
    [1, 1.205, 2.41, 0.397, 4.224, 0.32],
    [2, 2.41, 4.819, 0.794, 8.448, 0.64],
    [3, 3.615, 7.229, 1.191, 12.672, 0.96],
    [4, 4.819, 9.639, 1.588, 16.896, 1.28],
    // "Other", as typed.
    ['5', 6.024, 12.049, 1.984, 21.12, 1.6],
  ];
  test('the table covers every button', () => {
    expect(TABLE.slice(0, -1).map(([gallons]) => gallons)).toEqual(GALLON_CHOICES.map(([value]) => value));
  });
  test.each(TABLE)('%s gal', (gallons, cool, warm, cert, blind, surf) => {
    expect(grams(celsius(2), gallons)).toBe(cool);
    expect(grams(celsius(1), gallons)).toBe(warm);
    expect(grams(certainty, gallons)).toBe(cert);
    expect(grams(blindside, gallons)).toBe(blind);
    // A share of the tank: the month's water does not change it.
    for (const carrier of [1, 2]) expect(gallonsDose({ ...surfactant(carrier), sprayedGallons: gallons })).toEqual({ amount: surf, unit: 'fl_oz', rate: { rate: 0.32, unit: 'fl_oz/gal' } });
  });
  test('the unit the technician picked is kept; no rate per 1,000 sq ft is claimed', () => {
    expect(gallonsDose({ ...celsius(2), sprayedGallons: 3, unitPicked: true, amountUnit: 'oz' })).toEqual({ amount: 0.128, unit: 'oz', rate: null });
  });
  test('nothing is guessed: no gallons, no rate or no water on file', () => {
    expect(gallonsDose({ ...celsius(2), sprayedGallons: '' })).toBeNull();
    expect(gallonsDose({ ...celsius(2), plannedRatePer1000: null, sprayedGallons: 1 })).toBeNull();
    expect(gallonsDose({ ...celsius(null), sprayedGallons: 1 })).toBeNull();
  });
});

test('gallonsOf takes more than 0 and up to 40', () => {
  expect(['', 0, -1, 'x', 41, undefined].map((sprayedGallons) => gallonsOf({ sprayedGallons }))).toEqual([null, null, null, null, null, null]);
  expect(gallonsOf({ sprayedGallons: '40' })).toBe(40);
});

test('the result line, as the owner approved it', () => {
  const rows = [celsius(2), certainty, surfactant(2)].map((row) => ({ ...row, sprayedGallons: 3 }))
    .map((row) => ({ ...row, totalAmount: gallonsDose(row).amount, amountUnit: gallonsDose(row).unit }));
  expect(resultLine(rows)).toBe('0.128 oz Celsius · 1.2 g Certainty · 0.96 fl oz surfactant');
  expect(resultLine(rows.map((row) => ({ ...row, sprayedGallons: '' })))).toBe('');
});

test('rows added together are one mix; two mixes stay apart', () => {
  const key = mixKeyOf([celsius(2), certainty]);
  expect(key).toBe(mixKeyOf([certainty, celsius(2)]));
  const [one, two] = mixesOf([{ productId: 'c', weedGroup: key }, { productId: 'b', weedGroup: 'b' }, { productId: 't', weedGroup: key }]);
  expect(one.map((row) => row.productId)).toEqual(['c', 't']);
  expect(two.map((row) => row.productId)).toEqual(['b']);
});

test('Celsius worked out from the gallons is recorded in grams and read in its cup\'s ounces; a unit the technician picked stands', () => {
  const row = { name: 'Celsius WG', dimension: 'weight', totalAmount: 4.819, amountUnit: 'g' };
  expect(rowAmount(row)).toBe('0.17 oz');
  expect(rowAmount({ ...row, unitPicked: true })).toBe('4.82 g');
});
