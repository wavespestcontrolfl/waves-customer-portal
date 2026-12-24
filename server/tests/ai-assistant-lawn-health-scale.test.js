// Lawns are not scored (owner 2026-12-22): the assistant reads visit dates and notes, and a blank
// score never reads as a low one (null < 60 is true in JavaScript). Synthetic ids.
jest.mock('../models/db', () => jest.fn((table) => {
  const q = {};
  q.where = jest.fn((filter) => { if (table === 'lawn_assessments') global.__lawnWhere = filter; return q; });
  ['whereNot', 'orderBy', 'limit', 'distinct', 'select'].forEach((m) => { q[m] = jest.fn(() => q); });
  q.first = jest.fn(async () => (table === 'customers' ? { id: 'cust-1', waveguard_tier: 'Gold' } : null));
  q.then = (resolve, reject) => Promise.resolve(table === 'lawn_assessments' ? global.__lawnRows : []).then(resolve, reject);
  return q;
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { executeToolCall } = require('../services/ai-assistant/tools-expanded');

const visit = (date, value) => ({
  service_date: date, turf_density: value, weed_suppression: value, fungus_control: value, color_health: value, thatch_level: value,
  overall_score: value, observations: `Checked ${date}`,
});

test('lawn health gives dates and notes, no score', async () => {
  global.__lawnRows = [visit('2026-06-01', 60), visit('2026-12-23', null)];
  const answer = await executeToolCall('get_lawn_health', {}, 'cust-1');
  // Draft reads the technician has not confirmed never reach a customer.
  expect(global.__lawnWhere).toEqual({ customer_id: 'cust-1', confirmed_by_tech: true });
  expect(answer).toEqual({
    has_assessments: true, total_assessments: 2,
    initial: { date: '2026-06-01', notes: 'Checked 2026-06-01' }, latest: { date: '2026-12-23', notes: 'Checked 2026-12-23' },
  });
});

test.each([null, 10])('a lawn score of %s recommends no treatment', async (value) => {
  global.__lawnRows = [visit('2026-12-23', value)];
  expect(JSON.stringify(await executeToolCall('get_service_recommendations', {}, 'cust-1'))).not.toMatch(/weed|fung|thatch|aerat|score/i);
});
