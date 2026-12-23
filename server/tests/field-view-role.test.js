// Field view: an admin's phone asks to be answered as a technician. The header only ever lowers access.
jest.mock('../models/db', () => jest.fn());
jest.mock('../config', () => ({ jwt: { secret: 'test-secret' } }));

process.env.GATE_STAFF_DEFAULT_DENY = 'true'; // read once, when the gates load

const jwt = require('jsonwebtoken');
const db = require('../models/db');
const { adminAuthenticate, requireAdmin, verifyStaffBearer } = require('../middleware/admin-auth');

const FIELD = { 'x-waves-field-view': 'technician' };
async function call(role, headers = {}, path = '/api/admin/schedule') {
  const row = { id: 7, active: true, employment_status: 'active', role, auth_token_version: 1, can_manage_billing: true };
  db.mockImplementation(() => ({ where: jest.fn(() => ({ first: jest.fn(async () => row) })) }));
  const authorization = `Bearer ${jwt.sign({ technicianId: 7, type: 'access', tokenVersion: 1 }, 'test-secret')}`;
  const req = { headers: { authorization, ...headers }, method: 'GET', baseUrl: path, path: '' };
  const res = { status: jest.fn(() => res), json: jest.fn(() => res), setHeader: jest.fn(), set: jest.fn(), on: jest.fn() };
  const next = jest.fn();
  await adminAuthenticate(req, res, next);
  return { req, res, next, row };
}

afterAll(() => { delete process.env.GATE_STAFF_DEFAULT_DENY; });

test('an admin in Field view is a technician to every route, without the billing extra', async () => {
  const { req, next, row } = await call('admin', FIELD);
  expect(next).toHaveBeenCalledTimes(1);
  expect(req).toMatchObject({ techRole: 'technician', technicianId: 7, technician: { role: 'technician', can_manage_billing: false } });
  expect(row.role).toBe('admin');
  const res = { status: jest.fn(() => res), json: jest.fn() };
  requireAdmin(req, res, jest.fn());
  expect(res.status).toHaveBeenCalledWith(403);
  await expect(verifyStaffBearer(req)).resolves.toMatchObject({ role: 'technician' });
});

test('the technician allow-list applies to it', async () => {
  expect((await call('admin', {}, '/api/admin/dashboard')).next).toHaveBeenCalledTimes(1);
  const { res, next } = await call('admin', FIELD, '/api/admin/dashboard');
  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(403);
});

test('without the exact header an admin stays an admin, and no value raises a technician', async () => {
  expect((await call('admin')).req.techRole).toBe('admin');
  expect((await call('admin', { 'x-waves-field-view': 'admin' })).req.techRole).toBe('admin');
  for (const value of ['admin', 'technician', 'owner']) {
    const { req } = await call('technician', { 'x-waves-field-view': value });
    expect(req.techRole).toBe('technician');
    expect(req.technician.can_manage_billing).toBe(true);
  }
});

test('account routes keep the real role', async () => {
  expect((await call('admin', FIELD, '/api/admin/auth/me')).req.techRole).toBe('admin');
});
