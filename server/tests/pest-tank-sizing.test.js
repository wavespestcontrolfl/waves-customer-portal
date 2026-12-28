'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/closeout-dosage-hints', () => ({ loadCloseoutDosageHints: jest.fn() }));
jest.mock('../services/taurus-yearly-count', () => ({ taurusYearlyCount: jest.fn() }));

const { loadCloseoutDosageHints } = require('../services/closeout-dosage-hints');
const { taurusYearlyCount } = require('../services/taurus-yearly-count');
const { pestSizingForCard, withinTaurusYear } = require('../services/pest-tank-sizing');

const visit = { id: 'v1', customer_id: 'c1', property_id: 'p1' };
const dbWith = (row) => jest.fn(() => ({ where: () => ({ first: async () => row }) }));
const pest = { serviceId: 'v1', serviceLine: 'pest' };

beforeEach(() => {
  loadCloseoutDosageHints.mockResolvedValue({ homeSqft: 2350, firstFloorSqft: null, firstFloorSource: null, feetUnknown: null, linearFtPerimeter: 220, linearFtSource: 'property', lawnSqft: 4000, pestBand: { status: 'target' } });
  taurusYearlyCount.mockResolvedValue({ eligible: true, count: 1 });
});

test('a pest stop carries the close-out size and Taurus count for that visit', async () => {
  const dbh = dbWith(visit);
  expect(await pestSizingForCard(pest, dbh)).toEqual({ pestSizing: { homeSqft: 2350, firstFloorSqft: null, firstFloorSource: null, feetUnknown: null, linearFtPerimeter: 220, linearFtSource: 'property', linearFtWithCage: null, pestBand: { status: 'target' }, taurusYearly: { eligible: true, count: 1 } } });
  expect(loadCloseoutDosageHints).toHaveBeenCalledWith(dbh, visit);
  expect(taurusYearlyCount).toHaveBeenCalledWith(visit, { knex: dbh });
});

test('an unknown size or count is null, never a guess', async () => {
  loadCloseoutDosageHints.mockResolvedValue(null);
  taurusYearlyCount.mockResolvedValue(null);
  expect(await pestSizingForCard(pest, dbWith(visit))).toEqual({ pestSizing: { homeSqft: null, firstFloorSqft: null, firstFloorSource: null, feetUnknown: null, linearFtPerimeter: null, linearFtSource: null, linearFtWithCage: null, pestBand: null, taurusYearly: null } });
});

test('another service, a readiness check and a failed read add nothing', async () => {
  const dbh = dbWith(visit);
  expect(await pestSizingForCard({ ...pest, serviceLine: 'lawn' }, dbh)).toEqual({});
  expect(await pestSizingForCard(pest, dbh, { skip: true })).toEqual({});
  expect(dbh).not.toHaveBeenCalled();
  expect(await pestSizingForCard(pest, jest.fn(() => { throw new Error('down'); }))).toEqual({});
});

describe('the ant card offers High Taurus only at a home with room for it', () => {
  const ants = require('../config/protocols.json').pest.visits.find(({ visit: number }) => number === 8);
  const before = JSON.stringify(ants);
  const taurus = (count) => withinTaurusYear(ants, { pestSizing: { taurusYearly: count } }).mixRates.find(({ product }) => product === 'Taurus SC');

  test('room for High keeps both rates', () => expect(taurus({ eligible: true, eligibleHigh: true }).tankSteps).toEqual({ 4: [1.6, null, 3.2] }));

  test.each([['one High and one Low this year', { eligible: true, eligibleHigh: false }], ['nothing left', { eligible: false, eligibleHigh: false }], ['a count that could not be read', null]])('%s: no High anywhere in the row', (_name, count) => {
    expect(taurus(count).perGallon).toEqual({ amount: 0.4, unit: 'fl oz' });
    expect(taurus(count)).not.toHaveProperty('tankSteps');
    expect(taurus(count)).not.toHaveProperty('highNote');
    expect(withinTaurusYear(ants, { pestSizing: { taurusYearly: count } }).mixRates.filter(({ product }) => product !== 'Taurus SC')).toEqual(ants.mixRates.filter(({ product }) => product !== 'Taurus SC'));
    expect(JSON.stringify(ants)).toBe(before);
  });

  test('a card with no home size read has no High either', () => expect(withinTaurusYear(ants, {}).mixRates.at(-1)).not.toHaveProperty('tankSteps'));

  test('a visit with no protocol card is left as it is', () => expect(withinTaurusYear(null, {})).toBeNull());
});
