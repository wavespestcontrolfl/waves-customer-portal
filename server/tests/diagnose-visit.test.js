// What a stop tells Diagnose: its own service and its own property's grass, never the customer's main home's.
jest.mock('../services/lawn-product-grass-warnings', () => ({ loadVisitGrassProfile: jest.fn() }));
jest.mock('../services/taurus-yearly-count', () => ({ taurusYearlyCount: jest.fn(async () => ({ eligibleHigh: true })) }));
jest.mock('../services/technician-visit-scope', () => ({ technicianCurrentVisitFilter: (_req, query) => query }));
let mockVisit;
jest.mock('../models/db', () => () => { const query = { where: () => query, first: async () => mockVisit }; return query; });

const { loadVisitGrassProfile } = require('../services/lawn-product-grass-warnings');
const { diagnoseVisit } = require('../services/diagnose-visit');

beforeEach(() => {
  mockVisit = { id: 'v1', customer_id: 'c1', property_id: 'second-home', service_type: 'Lawn Care' };
  loadVisitGrassProfile.mockReset().mockResolvedValue({ grassType: 'bahia', otherGrasses: ['zoysiagrass'] });
});

test('reads the grass of the visit\'s own property', async () => {
  expect(await diagnoseVisit({}, 'v1')).toEqual({ id: 'v1', row: mockVisit, line: 'lawn', grassType: 'bahia', otherGrasses: ['zoysiagrass'], cultivar: null, taurusHigh: true, fleaFollowup: false, unread: [] });
  expect(loadVisitGrassProfile).toHaveBeenCalledWith(mockVisit, expect.any(Function), { strict: true });
});

test('a grass that could not be read is not known', async () => {
  loadVisitGrassProfile.mockRejectedValue(new Error('down'));
  expect(await diagnoseVisit({}, 'v1')).toMatchObject({ grassType: null, unread: ['grass'] });
});

test.each([['Quarterly Pest Control', 'pest'], ['Palm Injection', 'tree_shrub'], ['Tree & Shrub Care', 'tree_shrub'],
  ['German Roach Cleanout Service', 'pest'], ['fire_ant', 'pest'], ['Termite Bond Renewal', 'termite'],
  ['Waves Assessment', null], ['Lawn Inspection', null], ['Lawn Soil Test', null], ['Lawn Plugging Service', null], ['Lawn Top Dressing Service', null], ['Lawn Fungicide Treatment', 'lawn'], ['Pest Inspection Service', null], ['WaveGuard Membership', null], ['', null]])('%s is %s work', async (name, line) => {
  mockVisit.service_type = name;
  expect((await diagnoseVisit({}, 'v1')).line).toBe(line);
});

test.each([['Flea Control Service', {}, false], ['Flea Control Service', { followup_source_service_id: 'v0' }, true], ['Flea Control Service Recheck', {}, true],
  ['Flea Treatment (2 Visits)', {}, false], ['Quarterly Pest Control', { followup_source_service_id: 'v0' }, false]])('%s %j is a flea follow-up: %s', async (name, over, later) => {
  Object.assign(mockVisit, { service_type: name }, over);
  expect((await diagnoseVisit({}, 'v1')).fleaFollowup).toBe(later);
});

test('no visit in reach is null', async () => {
  mockVisit = undefined;
  expect(await diagnoseVisit({}, 'v1')).toBeNull();
});
