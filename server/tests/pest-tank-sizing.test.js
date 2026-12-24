'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/closeout-dosage-hints', () => ({ loadCloseoutDosageHints: jest.fn() }));
jest.mock('../services/taurus-yearly-count', () => ({ taurusYearlyCount: jest.fn() }));

const { loadCloseoutDosageHints } = require('../services/closeout-dosage-hints');
const { taurusYearlyCount } = require('../services/taurus-yearly-count');
const { pestSizingForCard } = require('../services/pest-tank-sizing');

const visit = { id: 'v1', customer_id: 'c1', property_id: 'p1' };
const dbWith = (row) => jest.fn(() => ({ where: () => ({ first: async () => row }) }));
const pest = { serviceId: 'v1', serviceLine: 'pest' };

beforeEach(() => {
  loadCloseoutDosageHints.mockResolvedValue({ homeSqft: 2350, firstFloorSqft: null, firstFloorSource: null, feetUnknown: null, linearFtPerimeter: 220, lawnSqft: 4000, pestBand: { status: 'target' } });
  taurusYearlyCount.mockResolvedValue({ eligible: true, count: 1 });
});

test('a pest stop carries the close-out size and Taurus count for that visit', async () => {
  const dbh = dbWith(visit);
  expect(await pestSizingForCard(pest, dbh)).toEqual({ pestSizing: { homeSqft: 2350, firstFloorSqft: null, firstFloorSource: null, feetUnknown: null, linearFtPerimeter: 220, linearFtWithCage: null, pestBand: { status: 'target' }, taurusYearly: { eligible: true, count: 1 } } });
  expect(loadCloseoutDosageHints).toHaveBeenCalledWith(dbh, visit);
  expect(taurusYearlyCount).toHaveBeenCalledWith(visit, { knex: dbh });
});

test('an unknown size or count is null, never a guess', async () => {
  loadCloseoutDosageHints.mockResolvedValue(null);
  taurusYearlyCount.mockResolvedValue(null);
  expect(await pestSizingForCard(pest, dbWith(visit))).toEqual({ pestSizing: { homeSqft: null, firstFloorSqft: null, firstFloorSource: null, feetUnknown: null, linearFtPerimeter: null, linearFtWithCage: null, pestBand: null, taurusYearly: null } });
});

test('another service, a readiness check and a failed read add nothing', async () => {
  const dbh = dbWith(visit);
  expect(await pestSizingForCard({ ...pest, serviceLine: 'lawn' }, dbh)).toEqual({});
  expect(await pestSizingForCard(pest, dbh, { skip: true })).toEqual({});
  expect(dbh).not.toHaveBeenCalled();
  expect(await pestSizingForCard(pest, jest.fn(() => { throw new Error('down'); }))).toEqual({});
});
