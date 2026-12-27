// A technician feature needs its routes on the allow-list too, or its screen opens and every request is refused:
// the cart on Schedule (owner 2026-12-23) and Count on the Truck tab both went out that way.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => jest.fn());

const { technicianMayReach } = require('../middleware/technician-scope');
const { census } = require('../../scripts/staff-route-census');

const ID = '11111111-2222-4333-8444-555555555555';
const CART = '/api/admin/inventory/tech-cart';

test.each([
  ['GET', CART],
  ['POST', `${CART}/lines`],
  ['POST', `${CART}/order`],
  ['POST', `${CART}/${ID}/count`],
  ['POST', '/api/tech/truck-day/count'],
])('a technician reaches %s %s', (method, path) => {
  expect(technicianMayReach(method, path)).toBe(true);
});

test.each([
  ['POST', `${CART}/decide`],
  ['POST', `${CART}/${ID}/decide`],
  ['POST', `${CART}/other/count`],
  ['DELETE', `${CART}/${ID}`],
  ['GET', '/api/admin/inventory/order-cart'],
  ['POST', '/api/admin/inventory/order-cart/buy'],
  ['POST', '/api/admin/inventory/order-cart/order'],
  ['POST', `/api/admin/inventory/restock-requests/${ID}/action`],
  ['POST', `/api/admin/inventory/${ID}/adjust`],
])('the office keeps %s %s', (method, path) => {
  expect(technicianMayReach(method, path)).toBe(false);
});

// Routes built for technicians that the allow-list still refuses. Add one here only on purpose, with the reason.
const REFUSED_ON_PURPOSE = [
  // Prices: opening it is the owner's decision (GATE_TECH_ESTIMATE_DISCOUNTS).
  'GET /api/tech/walkup-estimates/discounts',
  // Reachable: the list takes a config key, and the census tries an id.
  'GET /api/tech/walkup-estimates/pricing-config/:key',
];

test('every route built for technicians is on the allow-list', () => {
  const refused = census()
    .filter((row) => row.today && !row.after && (row.path.startsWith('/api/tech/') || row.path.startsWith(CART)))
    .map((row) => `${row.method} ${row.path}`);
  expect(refused).toEqual(REFUSED_ON_PURPOSE);
  expect(technicianMayReach('GET', '/api/tech/walkup-estimates/pricing-config/rodent_trapping')).toBe(true);
});
