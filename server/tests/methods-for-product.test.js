const { APPLICATION_METHODS, methodsForProduct } = require('../../shared/application-method.cjs');

const SPOT_PERIMETER = ['spot_treatment', 'perimeter_spray'];
const SPOT_BROADCAST = ['spot_treatment', 'broadcast_spray'];

describe('methodsForProduct: a product goes down only the ways it is used', () => {
  test.each([
    [{ name: 'Taurus SC', category: 'insecticide' }, 'pest', SPOT_PERIMETER],
    [{ name: 'Taurus SC', category: 'insecticide' }, 'lawn', SPOT_BROADCAST],
    [{ name: 'Celsius WG', category: 'herbicide', formulation: 'dry' }, 'pest', SPOT_BROADCAST],
    [{ name: 'Alpine WSG', category: 'insecticide' }, 'pest', SPOT_PERIMETER],
    [{ name: 'Example 20', category: 'insecticide', formulation: 'soluble granular' }, 'pest', SPOT_PERIMETER],
    [{ name: 'Headway G', category: 'fungicide' }, 'lawn', ['granular_broadcast']],
    [{ name: 'Arena 0.25G', category: 'insecticide' }, 'pest', ['granular_broadcast']],
    [{ name: '24-0-11 50% MESA', category: 'fertilizer', formulation: 'granular' }, 'lawn', ['granular_broadcast']],
    [{ name: 'High Manganese Combo', category: 'fertilizer' }, 'lawn', ['granular_broadcast', 'broadcast_spray']],
    [{ name: 'K-Flow 0-0-25', category: 'fertilizer', rate_unit: 'fl_oz' }, 'lawn', ['broadcast_spray']],
    [{ name: 'Iron Plus', category: 'micronutrient', formulation: 'SC' }, 'lawn', ['broadcast_spray']],
    [{ name: 'Iron Plus', category: 'micronutrient', formulation: 'SC' }, 'tree_shrub', ['broadcast_spray', 'foliar_spray', 'soil_drench']],
    [{ name: 'Advion Cockroach Gel', category: 'bait' }, 'pest', ['bait_placement', 'station_check']],
    [{ name: 'Contrac Blox', category: 'rodenticide' }, 'pest', ['bait_placement', 'station_check']],
    [{ name: 'Advion WDG Granular', category: 'insecticide', formulation: 'Granular bait' }, 'pest', ['bait_placement', 'granular_broadcast']],
    [{ name: 'Armada 50 WDG', category: 'fungicide', formulation: 'Water-dispersible granule (WDG)' }, 'lawn', SPOT_BROADCAST],
    [{ name: 'Extinguish Plus', category: 'insecticide', formulation: 'granular bait' }, 'pest', ['bait_placement', 'granular_broadcast']],
    [{ name: 'Tekko Pro', category: 'igr' }, 'mosquito', [...SPOT_PERIMETER, 'fog_ulv', 'foliar_spray']],
  ])('%j on %s -> %j', (product, line, expected) => {
    expect(methodsForProduct(product, line)).toEqual(expected);
  });

  test('a method set on the product in the catalog is always one of its ways', () => {
    expect(methodsForProduct({ name: 'Taurus SC', category: 'insecticide', application_method: 'Soil drench' })).toEqual([...SPOT_PERIMETER, 'soil_drench']);
  });

  test.each([{ name: 'Delta Dust', category: 'insecticide' }, { name: 'Termidor Foam', category: 'termiticide' },
    { name: 'TREE-age G4', category: 'insecticide', default_unit: 'ml/inch dbh' }, { name: 'Bora-Care', category: 'termiticide' }, { name: 'Zenith' }, null])(
    'no usual way for %j: the screen keeps every way it has', (product) => {
      expect(methodsForProduct(product)).toBeNull();
    });

  test('every way named is one the record knows', () => {
    for (const line of ['pest', 'lawn', 'tree_shrub', 'palm', 'mosquito', 'specialty']) {
      for (const way of methodsForProduct({ name: 'Taurus SC', category: 'insecticide' }, line)) expect(APPLICATION_METHODS).toContain(way);
    }
  });
});
