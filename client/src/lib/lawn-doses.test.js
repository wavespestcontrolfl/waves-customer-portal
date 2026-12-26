import { expect, test } from 'vitest';
import { amountText, spotText } from './lawn-doses';

test('a weighed product stays in grams at every size', () => {
  expect(amountText({ amount: 0.219, unit: 'oz' })).toBe('6.2 g');
  expect(amountText({ amount: 1.92, unit: 'oz' })).toBe('54.4 g');
  expect(spotText({ rate: { ratePer1000: 1.35, galPer1000: 2, unit: 'oz' } }, 4)).toBe('76.5 g in 4 gal');
  expect(spotText({ rate: { ratePer1000: 1.35, unit: 'oz' } }, 4)).toBe('38.3 g per 1,000 sq ft');
});

test('sprays stay in fluid ounces and granules in pounds', () => {
  expect(amountText({ amount: 9, unit: 'fl oz' })).toBe('9 fl oz');
  expect(amountText({ amount: 140, unit: 'fl oz' })).toBe('1 gal + 12 fl oz');
  expect(amountText({ amount: 30.04, unit: 'lb' })).toBe('30 lb');
});
