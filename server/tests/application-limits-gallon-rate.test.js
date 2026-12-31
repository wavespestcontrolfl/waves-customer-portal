// A yearly rate limit is per 1,000 sq ft. A strength per gallon on the record is another measure and must not be added to it.
jest.mock('../models/db', () => jest.fn());
const limits = require('../services/application-limits');

const LIMIT = { limit_type: 'annual_max_rate', limit_value: '0.1710', limit_unit: 'oz/1000sf/year', match_type: 'product' };
const read = (history) => limits.evaluateLimit(LIMIT, history, [], '2026-12-30', { id: 'c', name: 'Celsius WG' });

test('a per-gallon strength adds nothing to the year; per 1,000 sq ft rates still add up', async () => {
  expect(await read([{ application_rate: '1.204', rate_unit: 'g/gal' }])).toMatchObject({ violated: false, current: 0 });
  expect((await read([{ application_rate: '0.085', rate_unit: 'oz' }, { application_rate: '1.204', rate_unit: 'g/gal' }])).current).toBeCloseTo(0.085, 4);
  expect(await read([{ application_rate: '0.085', rate_unit: 'oz' }, { application_rate: '0.085', rate_unit: 'oz/1000sf' }])).toMatchObject({ violated: true });
});
