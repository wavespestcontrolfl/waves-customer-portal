// Who may decide on a second contact: an admin only. The service is mocked; this is the door.
const express = require('express');

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.techRole = req.get('x-test-role'); req.technicianId = 'staff-1'; next(); },
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
}));
const mockService = { openRequestFor: jest.fn(async () => null), previewApproval: jest.fn(async () => ({})), approveRequest: jest.fn(async () => ({ approved: true })), rejectRequest: jest.fn(async () => ({ rejected: true })) };
jest.mock('../services/customer-contact-requests', () => mockService);
const { technicianMayReach } = require('../middleware/technician-scope');

const ID = '11111111-1111-4111-8111-111111111111';
const app = express();
app.use(express.json());
app.use('/api/admin/contact-requests', require('../routes/admin-contact-requests'));
const ROUTES = [['get', `?customerId=${ID}`], ['get', `/${ID}/preview`], ['post', `/${ID}/approve`], ['post', `/${ID}/reject`]];
let server;
const call = (method, path, role, body) => fetch(`http://127.0.0.1:${server.address().port}/api/admin/contact-requests${path}`, {
  method: method.toUpperCase(), headers: { 'x-test-role': role, 'Content-Type': 'application/json' }, ...(method === 'post' ? { body: JSON.stringify(body) } : {}),
});

beforeAll((done) => { server = app.listen(0, '127.0.0.1', done); });
afterAll((done) => { server.close(done); });

beforeEach(() => jest.clearAllMocks());

test.each(ROUTES)('%s %s refuses a technician at the route and at the staff door', async (method, path) => {
  expect((await call(method, path, 'technician', {})).status).toBe(403);
  for (const fn of Object.values(mockService)) expect(fn).not.toHaveBeenCalled();
  expect(technicianMayReach(method.toUpperCase(), `/api/admin/contact-requests${path.replace(/\?.*/, '')}`)).toBe(false);
  expect((await call(method, path, 'admin', {})).status).toBe(200);
});

test('a technician may ask and take back on a visit', () => {
  expect(technicianMayReach('POST', `/api/admin/visit-customer-info/${ID}/contact`)).toBe(true);
  expect(technicianMayReach('POST', `/api/admin/visit-customer-info/${ID}/contact/withdraw`)).toBe(true);
});

test('approve takes only the version and the email tick from the page', async () => {
  await call('post', `/${ID}/approve`, 'admin', { version: 'v', includeEmail: 'yes', name: 'Someone Else', phone: '1' });
  expect(mockService.approveRequest.mock.calls[0].slice(2)).toEqual([ID, { version: 'v', includeEmail: false }]);
});
