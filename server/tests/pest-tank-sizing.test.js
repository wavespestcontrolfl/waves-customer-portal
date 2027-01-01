'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/closeout-dosage-hints', () => ({ loadCloseoutDosageHints: jest.fn() }));
jest.mock('../services/taurus-yearly-count', () => ({ taurusYearlyCount: jest.fn() }));

const { loadCloseoutDosageHints } = require('../services/closeout-dosage-hints');
const { taurusYearlyCount } = require('../services/taurus-yearly-count');
const protocols = require('../config/protocols.json');
const { pestSizingForCard } = require('../services/pest-tank-sizing');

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

test('the ant card has one foundation strength, the 0.06% of the regular visit, with no Low or High to pick', () => {
  const { visits } = require('../config/protocols.json').pest;
  const foundation = (number) => visits.find(({ visit }) => visit === number).mixRates.find(({ product }) => product === 'Navigator SC');
  expect(foundation(8).perGallon).toEqual({ amount: 0.8, unit: 'fl oz' });
  expect(foundation(1).perGallon).toEqual(foundation(8).perGallon);
  expect(foundation(8)).not.toHaveProperty('tankSteps');
  expect(foundation(8)).not.toHaveProperty('highNote');
});

test.each([['pest', 1], ['pest', 8], ['termite', 3]])('%s visit %s names Navigator at 0.06%%, never Taurus (owner 2027-01-01)', (program, number) => {
  const { mixRates, primary, secondary, lineMeta } = protocols[program].visits.find(({ visit: n }) => n === number);
  expect(mixRates.find(({ product }) => product === 'Navigator SC')).toMatchObject({ epa: '93182-23', perGallon: { amount: 0.8, unit: 'fl oz' } });
  expect(JSON.stringify([mixRates.map(({ product, generic }) => [product, generic]), primary, secondary, lineMeta])).not.toContain('Taurus');
});

test('carpenter bees keep Taurus: the Navigator label (93182-23, 2024-07-08) has their heading with no directions under it', () => {
  const { mixRates, lineMeta } = protocols.bee_wasp.visits[0];
  expect(mixRates.find(({ where }) => /carpenter bee/i.test(where))).toMatchObject({ product: 'Taurus SC', epa: '53883-279' });
  expect(JSON.stringify(mixRates)).not.toMatch(/"(product|generic)":"Navigator SC"/);
  expect(Object.entries(lineMeta).find(([line]) => line.startsWith('Carpenter bees'))[1].catalogProductHints).toEqual(['Taurus SC']);
});
