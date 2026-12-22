// The grass type and lawn size a lawn visit's plan runs on (owner 2026-12-21): the schedule strip's label and the job card's box.
const { lawnGrassState, loadLawnGrass } = require('../services/job-card-lawn-grass');

const grass = (change = {}) => ({ noProgram: false, grassType: 'st_augustine', trackKey: 'st_augustine', grassTypeSource: 'staff', ...change });
const NONE = { grassType: null, trackKey: null, grassTypeSource: null };
const state = (change = {}) => lawnGrassState({ grass: grass(change.grass), lawnSqft: 4200, serviceKey: 'lawn_care_one_time', ...('lawnSqft' in change ? { lawnSqft: change.lawnSqft } : {}), ...(change.serviceKey ? { serviceKey: change.serviceKey } : {}) });

describe('lawnGrassState', () => {
  test('names exactly what is not on file, and which plan blocks that explains', () => {
    expect(state({ grass: NONE, lawnSqft: null })).toMatchObject({ state: 'missing', title: 'No grass type or lawn size on file' });
    expect(state({ grass: NONE })).toMatchObject({ state: 'missing', title: 'No grass type on file' });
    expect(state({ lawnSqft: null })).toMatchObject({ state: 'missing', title: 'No lawn size on file' });
    // A known grass with no protocol window is another problem, so that block is not explained away.
    expect(state({ lawnSqft: null }).covers).toEqual(['missing_turf_profile', 'missing_lawn_area']);
    expect(state({ grass: NONE }).covers).toEqual(['missing_turf_profile', 'missing_protocol_visit', 'lawn_protocol_unresolved']);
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

  test('only a one-time lawn whose grass came from the estimate asks for a check', () => {
    const fromEstimate = { grassTypeSource: 'estimate' };
    expect(state({ grass: fromEstimate }).state).toBe('confirm');
    expect(state({ grass: fromEstimate, serviceKey: 'lawn_pest_knockdown' }).state).toBe('confirm');
    expect(state({ grass: fromEstimate, serviceKey: 'lawn_care_9x' }).state).toBe('saved');
    expect(state({ grass: { grassTypeSource: 'staff' } }).state).toBe('saved');
    // Missing the size comes first: that is what the plan waits on.
    expect(state({ grass: fromEstimate, lawnSqft: null }).state).toBe('missing');
  });
});

describe('loadLawnGrass', () => {
  const dbWith = (rows) => (table) => ({ where() { return this; }, first: async () => { if (rows instanceof Error) throw rows; return rows[table] || null; } });
  const visit = { customerId: 'c1', serviceKey: 'lawn_care_one_time' };

  test('reads the turf profile; the size is the plan\'s, never the older figure on the customer row', async () => {
    const dbh = dbWith({ customer_turf_profiles: { grass_type: 'zoysia', grass_type_source: 'estimate' }, customers: { property_sqft: 9000 } });
    expect(await loadLawnGrass({ ...visit, lawnSqft: 4200 }, dbh)).toEqual({ state: 'confirm', title: null, covers: [], grassType: 'zoysia', grassLabel: 'Zoysia', lawnSqft: 4200 });
    expect(await loadLawnGrass({ ...visit, lawnSqft: null }, dbh)).toMatchObject({ title: 'No lawn size on file', grassType: 'zoysia', lawnSqft: null });
  });

  test('nothing on file anywhere', async () => {
    expect(await loadLawnGrass({ ...visit, lawnSqft: null }, dbWith({}))).toMatchObject({ state: 'missing', title: 'No grass type or lawn size on file', grassType: null, grassLabel: null });
  });

  test('a failed read says nothing rather than "not on file"', async () => {
    expect(await loadLawnGrass({ ...visit, lawnSqft: 4200 }, dbWith(new Error('connection lost')))).toBeNull();
    expect(await loadLawnGrass({ serviceKey: 'lawn_care_one_time', lawnSqft: 4200 }, dbWith({}))).toBeNull();
  });
});
