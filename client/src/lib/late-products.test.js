import { describe, expect, test } from 'vitest';
import { changesToSend, inCardOrder, mayHaveProducts, recordedAmount, recordedUnit } from './late-products';

const saved = (productId, extra = {}) => ({ id: `line-${productId}`, productId, name: productId, targets: [], ...extra });
const sent = (productId, extra = {}) => ({ productId, applicationMethod: 'spot_treatment', totalAmount: 2, amountUnit: 'fl_oz', rate: 0.4, rateUnit: 'fl_oz/gal', ...extra });

describe('what a save sends', () => {
  test('nothing for a sheet opened and saved as it was', () => {
    expect(changesToSend([saved('a')], [sent('a')], [sent('a')])).toEqual({ products: [], removed: [] });
  });

  test('a new amount goes with its own gallons and strength, and names no other line', () => {
    const now = [sent('a', { totalAmount: 3, sprayedGallons: 7.5 }), sent('b')];
    expect(changesToSend([saved('a'), saved('b')], [sent('a'), sent('b')], now)).toEqual({
      products: [{ id: 'line-a', productId: 'a', totalAmount: 3, amountUnit: 'fl_oz', sprayedGallons: 7.5, rate: 0.4, rateUnit: 'fl_oz/gal', sprayEntry: null }],
      removed: [],
    });
  });

  test('a product taken off is removed, one picked is added', () => {
    expect(changesToSend([saved('a')], [sent('a')], [sent('b')])).toEqual({ products: [sent('b')], removed: ['line-a'] });
  });

  test('another way of putting it down: taken off and recorded again, for the same pests in the same place', () => {
    const next = sent('a', { applicationMethod: 'perimeter_spray', targets: [] });
    expect(changesToSend([saved('a', { targets: ['Ants'], applicationArea: 'Eaves', zoneIds: ['z1'] })], [sent('a')], [next])).toEqual({ products: [{ ...next, targets: ['Ants'], applicationArea: 'Eaves', zoneIds: ['z1'] }], removed: ['line-a'] });
  });

  test("an add-on's own line is never named", () => {
    expect(changesToSend([saved('a', { addOn: true })], [], [])).toEqual({ products: [], removed: [] });
  });
});

test('the card says only what was recorded: gallons worked out from an amount are not gallons sprayed', () => {
  expect(recordedAmount({ name: 'Taurus SC', totalAmount: 0.3, amountUnit: 'fl_oz', sprayedGallons: 0.75 })).toBe('¾ gal · 0.3 fl oz');
  expect(recordedAmount({ name: 'Taurus SC', totalAmount: 0.3, amountUnit: 'fl_oz', sprayEntry: { entered: 'amount', gallons: 0.75 } })).toBe('0.3 fl oz');
  expect(recordedAmount({ name: 'Celsius WG', totalAmount: 2.41, amountUnit: 'g' })).toBe('0.085 oz');
  expect(recordedAmount({ name: 'Taurus SC', totalAmount: null })).toBe('');
});

test('an old "oz" on a liquid is a fluid ounce; on a dry product it stays a weight', () => {
  expect(recordedUnit('oz', 'liquid')).toEqual({ dimension: 'liquid', amountUnit: 'fl_oz' });
  expect(recordedUnit('oz', 'weight')).toEqual({ dimension: 'weight', amountUnit: 'oz' });
  expect(recordedUnit(null, 'liquid')).toEqual({});
});

test('lines saved together keep one order', () => {
  expect(inCardOrder([{ name: 'Taurus' }, { name: 'Crosscheck' }]).map(({ name }) => name)).toEqual(['Crosscheck', 'Taurus']);
});

test.each([
  ['completed', 'Quarterly Pest Control', '2026-10-01', true],
  ['completed', 'Lawn Care Service', '2026-09-30', false],
  ['confirmed', 'Lawn Care Service', '2026-12-21', false],
  ['completed', 'Pest Inspection', '2026-12-21', false],
  ['completed', 'Bee / Wasp Nest Removal Service', '2026-10-04', true],
  ['confirmed', 'Bee / Wasp Nest Removal Service', '2026-10-04', false],
  ['completed', 'Bee / Wasp Nest Removal Service', '2026-09-25', false],
  ['completed', 'Mud Dauber Nest Removal Service', '2026-10-04', false],
  ['completed', 'Mosquito Service', '2026-12-21', false],
])('%s %s on %s may have products: %s', (status, serviceType, scheduledDate, expected) => {
  expect(mayHaveProducts({ status, serviceType, scheduledDate })).toBe(expected);
});

test('the card lists the usual pest products as the sheet does, then the rest by name', () => {
  const names = ['Zenprox', 'LESCO 90/10 Nonionic Surfactant', 'Advion Gel', 'LESCO Crosscheck Plus', 'Taurus SC'];
  expect(inCardOrder(names.map((name) => ({ name }))).map(({ name }) => name))
    .toEqual(['Taurus SC', 'LESCO Crosscheck Plus', 'LESCO 90/10 Nonionic Surfactant', 'Advion Gel', 'Zenprox']);
});
