/** /api/admin/home-people: admins only, ids checked before anything is read, and a refusal in plain words. */
const mockRole = { role: 'admin' };
jest.mock('../middleware/admin-auth', () => ({
  ...jest.requireActual('../middleware/admin-auth'),
  adminAuthenticate: (req, _res, next) => { req.techRole = mockRole.role; req.technicianId = 'staff-1'; req.technician = { name: 'Fixture Admin' }; next(); },
}));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const db = require('../models/db');
const router = require('../routes/admin-home-people');

const call = (method, url, body) => new Promise((resolve, reject) => {
  const req = { method: method.toUpperCase(), url, originalUrl: url, headers: {}, body, query: {}, params: {} };
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(b) { resolve({ status: this.statusCode, body: b }); return this; }, setHeader() {}, getHeader() {} };
  router.handle(req, res, (err) => (err ? reject(err) : resolve({ status: 404 })));
});

const A = 'a0000000-0000-4000-8000-000000000001';
const B = 'b0000000-0000-4000-8000-000000000002';
beforeEach(() => { mockRole.role = 'admin'; });
afterEach(() => expect(db).not.toHaveBeenCalled());

test.each([['get', `/${A}`], ['put', `/${A}/${B}`], ['delete', `/${A}/${B}`]])('a technician is refused: %s', async (method, path) => {
  mockRole.role = 'technician';
  expect((await call(method, path)).status).toBe(403);
});

test.each([['get', '/nope'], ['put', `/${A}/nope`], ['delete', `/nope/${B}`]])('a bad id answers 400: %s %s', async (method, path) => {
  expect((await call(method, path)).status).toBe(400);
});

test('an unknown role answers 400 and one record twice answers 400, before the database', async () => {
  expect((await call('put', `/${A}/${B}`, { role: 'boss' })).body).toEqual({ error: 'Pick what this person is at the home.' });
  expect((await call('put', `/${A}/${A.toUpperCase()}`, { role: 'tenant' })).status).toBe(400);
});
