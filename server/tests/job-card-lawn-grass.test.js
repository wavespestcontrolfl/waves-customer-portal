// The grass type and lawn size a lawn visit's plan runs on (owner 2026-12-21): the schedule strip's label and the job card's box.
const { lawnGrassState, loadLawnGrass } = require('../services/job-card-lawn-grass');

const grass = (change = {}) => ({ noProgram: false, grassType: 'st_augustine', trackKey: 'st_augustine', grassTypeSource: 'staff', ...change });
const NONE = { grassType: null, trackKey: null, grassTypeSource: null };
const state = (change = {}) => lawnGrassState({ grass: grass(change.grass), lawnSqft: 4200, ...('lawnSqft' in change ? { lawnSqft: change.lawnSqft } : {}) });

describe('lawnGrassState', () => {
  test('only a missing lawn size is asked for: a blank grass is planned as St. Augustine', () => {
    expect(state({ lawnSqft: null })).toEqual({ state: 'missing', title: 'No lawn size on file', covers: ['missing_lawn_area'] });
    expect(state({ grass: NONE, lawnSqft: null }).title).toBe('No lawn size on file');
    expect(state({ grass: NONE })).toEqual({ state: 'saved', title: null, covers: [] });
  });

  test('a recorded grass is on file even when it names no program track (mixed, unknown) or only the track is set', () => {
    expect(state({ grass: { grassType: 'mixed', trackKey: null } })).toMatchObject({ state: 'saved', title: null, covers: [] });
    expect(state({ grass: { grassType: 'unknown', trackKey: null } }).state).toBe('saved');
    expect(state({ grass: { grassType: null, trackKey: 'zoysia' } }).state).toBe('saved');
  });

  test('Bahia says it has no program, with or without a size', () => {
    const bahia = { noProgram: true, grassType: 'bahia', trackKey: 'bahia' };
    expect(state({ grass: bahia })).toMatchObject({ state: 'no_program', title: 'No lawn program for Bahia' });
    expect(state({ grass: bahia, lawnSqft: null }).title).toBe('No lawn program for Bahia');
  });

  test('a grass from the estimate needs no check', () => {
    expect(state({ grass: { grassTypeSource: 'estimate' } }).state).toBe('saved');
  });
});

describe('loadLawnGrass', () => {
  const dbWith = (rows) => (table) => ({ where() { return this; }, first: async () => { if (rows instanceof Error) throw rows; return rows[table] || null; } });
  const visit = { customerId: 'c1' };

  test('reads the turf profile; the size is the plan\'s, never the older figure on the customer row', async () => {
    const dbh = dbWith({ customer_turf_profiles: { grass_type: 'zoysia', grass_type_source: 'estimate' }, customers: { property_sqft: 9000 } });
    expect(await loadLawnGrass({ ...visit, lawnSqft: 4200 }, dbh)).toEqual({ state: 'saved', title: null, covers: [], otherGrasses: [], cultivar: null, speedzone: expect.objectContaining({ hold: true }), grassType: 'zoysia', grassLabel: 'Zoysia', lawnSqft: 4200 });
    expect(await loadLawnGrass({ ...visit, lawnSqft: null }, dbh)).toMatchObject({ title: 'No lawn size on file', grassType: 'zoysia', lawnSqft: null });
  });

  test('no grass on file reads St. Augustine, beside the size the plan figured', async () => {
    expect(await loadLawnGrass({ ...visit, lawnSqft: 18500 }, dbWith({}))).toMatchObject({ state: 'saved', title: null, grassType: 'st_augustine', grassLabel: 'St. Augustine', lawnSqft: 18500 });
  });

  test('a failed read says nothing rather than "not on file"', async () => {
    expect(await loadLawnGrass({ ...visit, lawnSqft: 4200 }, dbWith(new Error('connection lost')))).toBeNull();
    expect(await loadLawnGrass({ lawnSqft: 4200 }, dbWith({}))).toBeNull();
  });
});
