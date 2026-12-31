// The eye on a saved vendor password (owner 2026-12-26): his login only, logged before it is shown.
let mockSignedIn;
const mockVendor = { id: '22222222-2222-4222-8222-222222222222', name: 'Synthetic Supply', login_password_encrypted: 'SYNTHETIC-CIPHERTEXT' };
jest.mock('../models/db', () => {
  const db = jest.fn(() => ({ select() { return this; }, orderBy: async () => [mockVendor, { id: 'v2', name: 'No login' }] }));
  db.raw = jest.fn();
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    Object.assign(req, { technician: mockSignedIn, technicianId: mockSignedIn.id, techRole: mockSignedIn.role });
    next();
  },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
}));
const mockLogin = jest.fn();
jest.mock('../services/vendor-credentials', () => ({ ...jest.requireActual('../services/vendor-credentials'), getVendorLoginCredentials: mockLogin }));
const mockAudit = jest.fn();
jest.mock('../services/audit-log', () => ({ ...jest.requireActual('../services/audit-log'), auditVendorPasswordView: mockAudit }));

const express = require('express');
const http = require('http');
const logger = require('../services/logger');

const PASSWORD = 'Sample-Pass-42';
const OWNER = { id: 'owner-1', role: 'admin', email: 'contact@wavespestcontrol.com' };
const PATH = `/vendors/${mockVendor.id}/reveal-password`;
const savedAllowlist = process.env.IB_FULL_ACCESS_EMAILS;
let server;
beforeAll((done) => {
  delete process.env.IB_FULL_ACCESS_EMAILS;
  const app = express();
  app.use(express.json(), require('../routes/admin-inventory'));
  server = http.createServer(app).listen(0, '127.0.0.1', done);
});
afterAll((done) => {
  if (savedAllowlist !== undefined) process.env.IB_FULL_ACCESS_EMAILS = savedAllowlist;
  server.close(done);
});
beforeEach(() => {
  mockSignedIn = OWNER;
  mockLogin.mockReset().mockResolvedValue({ hasPassword: true, password: PASSWORD, username: 'synthetic-user' });
  mockAudit.mockReset().mockResolvedValue('audit-1');
  logger.error.mockClear();
});
const ask = async (path = PATH, method = 'POST') => {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method });
  return { status: res.status, headers: res.headers, text: await res.text() };
};

test('the owner gets only the password, uncached, after the view is logged', async () => {
  let loggedFirst = false;
  mockAudit.mockImplementation(async (req, vendorId) => { loggedFirst = req.technicianId === 'owner-1' && vendorId === mockVendor.id; });
  const answer = await ask();
  expect(answer.status).toBe(200);
  expect(JSON.parse(answer.text)).toEqual({ password: PASSWORD });
  expect(answer.headers.get('cache-control')).toContain('no-store');
  expect(loggedFirst).toBe(true);
});

test.each([
  ['another admin', { id: 'admin-2', role: 'admin', email: 'office@example.com' }],
  ['a technician', { id: 'tech-1', role: 'technician', email: 'tech@example.com' }],
  ['the owner in Field view', { ...OWNER, role: 'technician' }],
])('%s is refused before the password is read', async (_who, person) => {
  mockSignedIn = person;
  const answer = await ask();
  expect(answer.status).toBe(403);
  expect(mockLogin).not.toHaveBeenCalled();
  expect(mockAudit).not.toHaveBeenCalled();
});

test('a view that cannot be logged shows no password', async () => {
  mockAudit.mockRejectedValue(Object.assign(new Error(`insert failed ${PASSWORD}`), { code: '57P01' }));
  const answer = await ask();
  expect(answer.status).toBe(500);
  expect(answer.text).not.toContain(PASSWORD);
  expect(answer.text).not.toContain('insert');
  expect(JSON.stringify(logger.error.mock.calls)).not.toContain(PASSWORD);
});

test('no saved password, an unreadable one and a bad id each say so, and log no view', async () => {
  mockLogin.mockResolvedValueOnce({ hasPassword: false, password: null });
  const none = await ask();
  mockLogin.mockResolvedValueOnce({ hasPassword: true, password: null });
  const unreadable = await ask();
  mockLogin.mockResolvedValueOnce(null);
  const gone = await ask();
  expect([none.status, unreadable.status, gone.status, (await ask('/vendors/nope/reveal-password')).status]).toEqual([404, 422, 404, 400]);
  expect(JSON.parse(none.text).error).not.toBe(JSON.parse(unreadable.text).error);
  expect(mockAudit).not.toHaveBeenCalled();
});

test('the vendor list says a password exists, never what it is, and who may see it', async () => {
  const mine = await ask('/vendors', 'GET');
  expect(mine.text).not.toContain('SYNTHETIC-CIPHERTEXT');
  expect(JSON.parse(mine.text)).toMatchObject({ canRevealPassword: true, vendors: [{ hasPassword: true }, { hasPassword: false }] });
  mockSignedIn = { id: 'admin-2', role: 'admin', email: 'office@example.com' };
  expect(JSON.parse((await ask('/vendors', 'GET')).text).canRevealPassword).toBe(false);
});

test('the 31st view in 15 minutes is refused', async () => {
  mockSignedIn = { ...OWNER, id: 'owner-limit' };
  for (let i = 0; i < 30; i += 1) expect((await ask()).status).toBe(200);
  mockLogin.mockClear();
  const refused = await ask();
  expect(refused.status).toBe(429);
  expect(JSON.parse(refused.text).error).toMatch(/15 minutes/);
  expect(mockLogin).not.toHaveBeenCalled();
});
