// The sheet's reading of the server's known trouble areas (GATE_LAWN_TROUBLE_AREAS, owner 2026-10-09): pure functions, synthetic data.
import { describe, expect, test } from 'vitest';
import { troubleAreasOf } from './lawn-trouble-places';

const block = (extra = {}) => ({ v: 1, places: [], known: [], knownUnavailable: false, limitWarned: {}, ...extra });
const data = (extra = {}) => ({ spotRules: true, troubleAreas: block(extra) });

describe('troubleAreasOf', () => {
  test('null without the spot rules or without version 1; an empty place list is read (no row asks for a place)', () => {
    expect(troubleAreasOf(undefined)).toBeNull();
    expect(troubleAreasOf({ troubleAreas: block() })).toBeNull();
    expect(troubleAreasOf({ spotRules: true })).toBeNull();
    expect(troubleAreasOf({ spotRules: true, troubleAreas: { ...block(), v: 2 } })).toBeNull();
    expect(troubleAreasOf(data())).toEqual({ known: [], limitWarned: {} });
  });

  test('drops a malformed known area, defaults the rest, and keeps only limit words that are words', () => {
    const areas = troubleAreasOf(data({ known: [{ id: 'a', place: 'back', type: 'fungus' }, { place: 'front', type: 'weeds' }], limitWarned: { p1: 'At the limit.', p2: '', p3: 4 } }));
    expect(areas.known).toEqual([{ id: 'a', place: 'back', placeLabel: 'back', type: 'fungus', typeLabel: 'fungus', lastTreatedOn: null }]);
    expect(areas.limitWarned).toEqual({ p1: 'At the limit.' });
  });
});
