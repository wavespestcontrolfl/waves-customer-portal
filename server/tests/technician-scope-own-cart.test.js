// A technician feature needs its routes on the allow-list too, or its screen opens and every request is refused:
// the cart on Schedule (owner 2026-12-23), Count on the Truck tab, and Video and Photos on Complete service all went out that way.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => jest.fn());

const { technicianMayReach } = require('../middleware/technician-scope');
const { census } = require('../../scripts/staff-route-census');
const { technicianMayUse } = require('../routes/admin-inventory');

const ID = '11111111-2222-4333-8444-555555555555';
const CART = '/api/admin/inventory/tech-cart';
const CAPTURES = `/api/admin/visit-captures/visits/${ID}`;

test.each([
  ['GET', CART],
  ['POST', `${CART}/lines`],
  ['POST', `${CART}/order`],
  ['POST', `${CART}/${ID}/count`],
  ['GET', '/api/admin/inventory/quick-order'],
  ['POST', '/api/admin/inventory/quick-order'],
  ['POST', '/api/tech/truck-day/count'],
  ['GET', '/api/tech/walkup-estimates/discounts'],
  ['GET', `/api/tech/walkup-estimates/intakes/estimate-${ID}`],
  ['POST', `/api/tech/walkup-estimates/intakes/visit-${ID}/estimates`],
  ['PUT', `/api/tech/walkup-estimates/intakes/estimate-${ID}/estimates/${ID}`],
  ['GET', `/api/tech/walkup-estimates/intakes/estimate-${ID}/estimates/${ID}/edit-source`],
  ['POST', `/api/tech/walkup-estimates/intakes/estimate-${ID}/send`],
  ['GET', CAPTURES],
  ['POST', `${CAPTURES}/video`],
  ['POST', `${CAPTURES}/photos`],
  ['GET', `${CAPTURES}/captures/${ID}`],
])('a technician reaches %s %s', (method, path) => {
  expect(technicianMayReach(method, path)).toBe(true);
});

test.each([
  ['GET', '/api/admin/estimates'],
  ['POST', `/api/admin/estimates/${ID}/send`],
  ['GET', `/api/tech/walkup-estimates/intakes/customer-${ID}`],
  ['POST', `${CART}/decide`],
  ['POST', `${CART}/${ID}/decide`],
  ['POST', `${CART}/other/count`],
  ['DELETE', `${CART}/${ID}`],
  ['GET', '/api/admin/inventory/order-cart'],
  ['POST', '/api/admin/inventory/order-cart/buy'],
  ['POST', '/api/admin/inventory/order-cart/order'],
  ['POST', `/api/admin/inventory/restock-requests/${ID}/action`],
  ['POST', `/api/admin/inventory/${ID}/adjust`],
  ['DELETE', `${CAPTURES}/captures/${ID}`],
  ['POST', CAPTURES],
])('the office keeps %s %s', (method, path) => {
  expect(technicianMayReach(method, path)).toBe(false);
});

// Routes built for technicians that the allow-list still refuses. Add one here only on purpose, with the reason.
const REFUSED_ON_PURPOSE = [
  // Send assessment on a Waves Assessment visit is the office's; the sheet never asks for a technician.
  'GET /api/admin/photo-assessments/visit/:scheduledServiceId/photos',
  // Reachable: the list takes a config key, and the census tries an id.
  'GET /api/tech/walkup-estimates/pricing-config/:key',
];

test('every route built for technicians, or about one visit, is on the allow-list', () => {
  const refused = census()
    .filter((row) => row.today && !row.after && (row.path.startsWith('/api/tech/') || row.path.startsWith(CART) || /\/visits?\/:/.test(row.path)))
    .map((row) => `${row.method} ${row.path}`);
  expect(refused).toEqual(REFUSED_ON_PURPOSE);
  expect(technicianMayReach('GET', '/api/tech/walkup-estimates/pricing-config/rodent_trapping')).toBe(true);
});

// Stock counts and unit fixes are the office's (technician-scope.js), though the inventory router would let a technician through.
const OFFICE_ONLY = [
  'GET /api/admin/inventory/unit-review',
  'POST /api/admin/inventory/unit-review/:productId/fix',
];

test('every inventory route its router opens to a technician is on the allow-list', () => {
  const mount = '/api/admin/inventory';
  const refused = census()
    .filter((row) => row.path.startsWith(mount) && !row.after && technicianMayUse({ method: row.method, path: row.path.slice(mount.length) || '/' }))
    .map((row) => `${row.method} ${row.path}`);
  expect(refused.sort()).toEqual([...OFFICE_ONLY].sort());
});
