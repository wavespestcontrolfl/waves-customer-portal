import { describe, expect, test } from 'vitest';
import { amountUnitsFor, countsTrapsUsed, pickSpotGallons, takesSpotGallons, withSpotGallons } from './full-form-stock';

const CELSIUS = { id: 'c', name: 'Celsius WG', category: 'herbicide', spot_water: 1 };
const CERTAINTY = { id: 't', name: 'Certainty Turf Herbicide', category: 'herbicide', spot_water: null, use_site_rates: [{ serviceLines: ['lawn'], carrierGalPer1000: 2 }] };
const about = (row) => ({ lawn: true, method: row.applicationMethod, product: row.productId === 'c' ? CELSIUS : CERTAINTY });
const celsius = { productId: 'c', name: CELSIUS.name, rate: 0.085, rateUnit: 'oz', amountUnit: 'oz', applicationMethod: 'spot_treatment', sprayedGallons: 1 };
const certainty = { ...celsius, productId: 't', name: CERTAINTY.name, rate: 0.028 };
const totals = (rows) => withSpotGallons(rows, about).map((row) => [row.totalAmount, row.amountUnit]);

describe('withSpotGallons', () => {
  test('1 gallon of Celsius is its rate for 1,000 sq ft alone, and half that with Certainty', () => {
    expect(totals([celsius])).toEqual([[0.085, 'oz']]);
    expect(totals([celsius, certainty])).toEqual([[0.0425, 'oz'], [0.014, 'oz']]);
  });

  test('the total follows the gallons and the unit picked for it', () => {
    expect(totals([{ ...celsius, sprayedGallons: 4 }])).toEqual([[0.34, 'oz']]);
    expect(totals([{ ...celsius, amountUnit: 'g' }])).toEqual([[2.4097, 'g']]);
    expect(totals([{ ...celsius, amountUnit: 'gal' }])).toEqual([[0.085, 'oz']]);
  });

  test('a row with no gallons keeps what was typed; one no longer a spot spray loses its gallons and their total', () => {
    const typed = { ...celsius, sprayedGallons: '', totalAmount: '0.2' };
    expect(withSpotGallons([typed], about)[0]).toBe(typed);
    expect(withSpotGallons([{ ...celsius, totalAmount: 0.085, applicationMethod: 'broadcast_spray' }], about)[0]).toMatchObject({ sprayedGallons: '', totalAmount: '' });
  });

  test('clearing the gallons clears the total they made', () => {
    expect(pickSpotGallons({ ...celsius, totalAmount: 0.085 }, { gallonsOther: true, sprayedGallons: '' })).toMatchObject({ totalAmount: '', gallonsOther: true });
  });
});

test('gallons are asked only of a lawn spot spray with a rate per 1,000 sq ft', () => {
  const facts = { lawn: true, method: 'spot_treatment' };
  expect(takesSpotGallons(celsius, facts)).toBe(true);
  for (const [row, change] of [[celsius, { lawn: false }], [celsius, { method: 'broadcast_spray' }], [{ ...celsius, rateUnit: 'oz/gal' }, {}], [{ ...celsius, rate: '' }, {}], [{ ...celsius, areaAddOnKey: 'x' }, {}]]) {
    expect(takesSpotGallons(row, { ...facts, ...change })).toBe(false);
  }
});

test('a dry product is never entered in gallons or spoons', () => {
  const units = (dimension) => amountUnitsFor(dimension).map(([unit]) => unit);
  expect(units('weight')).toEqual(['oz', 'g', 'lb']);
  expect(units('liquid')).toContain('gal');
  expect(units('block')[0]).toBe('each');
  expect(units('count')).not.toContain('tsp');
});

test('a trap check counts traps used; a setup, and a visit with no trapping, does not', () => {
  const visit = (type) => [{ type: 'rodent_trapping', values: { trap_visit_type: type } }];
  expect([countsTrapsUsed(visit('Follow-up check')), countsTrapsUsed(visit('Initial setup')), countsTrapsUsed(visit('')), countsTrapsUsed([{ type: undefined, values: {} }])]).toEqual([true, false, false, false]);
});
