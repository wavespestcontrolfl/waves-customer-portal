// Gallons to product for the sprays that carry their own strength per gallon (owner 2026-12-26). Synthetic products.
import { describe, expect, test } from 'vitest';
import { atSprayedGallons, sprayAsk, tankRateOf } from './spray-gallons';
import { perGallonRate, spotAmountText } from './lawn-sheet-rows';

const liquid = { id: 'p1', name: 'Spray', category: 'insecticide', formulation: 'SC', default_rate_per_1000: 0.5, rate_unit: 'fl oz/gal', default_unit: 'fl oz/gal' };

describe('tankRateOf', () => {
  const read = (product) => tankRateOf(product, { serviceLine: 'tree_shrub', method: 'foliar_spray', dimension: 'liquid' });
  test('a product kept by the gallon gives its strength; one kept by the area, or in pounds, gives none', () => {
    expect(read(liquid)).toEqual({ amount: 0.5, unit: 'fl_oz', rate: null });
    expect(read({ ...liquid, rate_unit: 'fl oz', default_unit: 'fl oz' })).toBeNull();
    expect(tankRateOf({ ...liquid, rate_unit: 'lb', default_unit: 'lb' }, { serviceLine: 'lawn', method: 'granular_broadcast', dimension: 'weight' })).toBeNull();
  });
});

describe('atSprayedGallons', () => {
  const row = { name: 'Spray', dimension: 'liquid', amountUnit: 'fl_oz', totalAmount: '', gallonRate: { amount: 0.5, unit: 'fl_oz', rate: null } };
  test('the gallons picked work out the amount; an amount already there stands; no strength on file leaves the row alone', () => {
    expect(atSprayedGallons({ ...row, sprayedGallons: 4 })).toMatchObject({ totalAmount: 2, amountUnit: 'fl_oz' });
    expect(atSprayedGallons({ ...row, sprayedGallons: 4, totalAmount: 3 }).totalAmount).toBe(3);
    expect(atSprayedGallons({ ...row, sprayedGallons: 4, gallonRate: null }).totalAmount).toBe('');
    expect(atSprayedGallons(row).totalAmount).toBe('');
  });
  test('what Complete waits for', () => {
    expect(sprayAsk(row)).toBe('Pick how many gallons of Spray you sprayed.');
    expect(sprayAsk({ ...row, gallonRate: null })).toBe('Enter the amount for Spray.');
  });
});

test('a rate per 1,000 sq ft reads per gallon of its water; a granule, a rate with no water on file, and one already per gallon stay', () => {
  expect(perGallonRate({ rate: 0.5, unit: 'oz' }, 2)).toEqual({ rate: 0.25, unit: 'oz/gal' });
  for (const [rate, carrier] of [[{ rate: 3, unit: 'lb' }, 2], [{ rate: 0.5, unit: 'oz' }, null], [{ rate: 0.5, unit: 'fl_oz/gal' }, 2]]) expect(perGallonRate(rate, carrier)).toBe(rate);
});

test('a spray line reads its gallons and its amount', () => {
  expect(spotAmountText({ sprayedGallons: 7.75, totalAmount: 55, amountUnit: 'g' })).toMatch(/^7¾ gal · 55 g$/);
  expect(spotAmountText({ sprayedGallons: '', totalAmount: '', amountUnit: 'g' })).toBe('How much?');
});
