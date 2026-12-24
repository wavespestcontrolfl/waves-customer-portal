import { describe, expect, test } from 'vitest';
import { fullFormMethods } from './full-form-methods';

const values = (product, options) => fullFormMethods(product, options).map((choice) => choice.value);
const TAURUS = { name: 'Taurus SC', category: 'insecticide', formulation: 'SC' };

describe('the full form lists the ways that fit the product', () => {
  test.each([
    ['Taurus on a pest visit', TAURUS, { line: 'pest', serviceType: 'Quarterly Pest Control' }, ['perimeter_spray', 'spot_treatment']],
    ['Taurus on a termite visit', TAURUS, { line: 'termite' }, ['perimeter_spray', 'broadcast_spray', 'spot_treatment', 'soil_drench']],
    ['an insecticide on a tick visit', TAURUS, { line: 'pest', serviceType: 'Tick Treatment' }, ['perimeter_spray', 'broadcast_spray', 'spot_treatment', 'soil_drench']],
    ['an insecticide on a lawn visit keeps the perimeter spray', TAURUS, { line: 'lawn' }, ['perimeter_spray', 'broadcast_spray', 'spot_treatment']],
    ['Celsius', { name: 'Celsius WG', category: 'herbicide' }, { line: 'lawn' }, ['broadcast_spray', 'spot_treatment']],
    ['a granule', { name: 'Headway G', category: 'fungicide' }, { line: 'lawn' }, ['granular_broadcast']],
    ['a shrub spray', { name: 'Example Oil', category: 'insecticide' }, { line: 'tree_shrub' }, ['broadcast_spray', 'spot_treatment', 'soil_drench', 'foliar_spray']],
  ])('%s', (_label, product, options, expected) => {
    expect(values(product, options)).toEqual(expected);
  });

  test('the method already on the row stays listed', () => {
    expect(values(TAURUS, { line: 'pest', current: 'station_check' })).toEqual(['perimeter_spray', 'spot_treatment', 'station_check']);
  });

  test('a product the catalog does not describe keeps every method', () => {
    expect(values({ name: 'Zenith' }, { line: 'pest' })).toHaveLength(11);
  });
});
