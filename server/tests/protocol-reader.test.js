const {
  availablePrograms,
  getProtocol,
  normalizeLawnTrack,
  normalizeProtocolKey,
} = require('../services/protocol-reader');

describe('shared protocol reader', () => {
  test('exposes every estimator program family', () => {
    expect(availablePrograms().sort()).toEqual([
      'area_addon',
      'assessment',
      'bed_bug',
      'bed_weeds',
      'bee_wasp',
      'cockroach',
      'field_nonchemical',
      'flea',
      'lawn',
      'lawn_jobs',
      'mosquito',
      'mosquito_misting',
      'palm_injection',
      'pest',
      'rodent',
      'specialty_pest',
      'termite',
      'tree_shrub',
    ]);
  });

  test.each([
    ['pest_control', 'pest'],
    ['tree', 'tree_shrub'],
    ['termite_bait', 'termite'],
    ['rodent_bait', 'rodent'],
    ['german_roach', 'cockroach'],
    ['germanRoachInitial', 'cockroach'],
    ['pestInitialRoach', 'cockroach'],
    ['rodentTrapping', 'rodent'],
    ['flea', 'flea'],
    ['flea_tick', 'flea'],
    ['stinging', 'pest'],
    ['trenching', 'termite'],
    ['boraCare', 'termite'],
    ['preSlabTermiticide', 'termite'],
    ['bedbug', 'bed_bug'],
    ['palm', 'palm_injection'],
  ])('normalizes %s to %s', (input, expected) => {
    expect(normalizeProtocolKey(input)).toBe(expected);
    const result = getProtocol({ service_type: input });
    expect(result.type).toBe(expected);
    expect(result.protocol).toBeTruthy();
  });

  test.each([
    ['A', 'st_augustine'],
    ['B', 'st_augustine'],
    ['C1', 'bermuda'],
    ['C2', 'zoysia'],
    ['D', 'bahia'],
  ])('keeps the legacy lawn alias %s', (input, expected) => {
    expect(normalizeLawnTrack(input)).toBe(expected);
    const result = getProtocol({ service_type: 'lawn', lawn_track: input });
    expect(result.track).toBe(expected);
    expect(result.protocol).toBeTruthy();
  });

  test('unknown program fails closed with the available list', () => {
    const result = getProtocol({ service_type: 'invented_service' });
    expect(result.protocol).toBeUndefined();
    expect(result.available_programs).toEqual(expect.arrayContaining(['pest', 'lawn']));
  });
});
