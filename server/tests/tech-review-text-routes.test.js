// GATE_STAFF_REVIEW_TEXT off = no read and no send; on = both staff roles, and a refusal keeps its status and words.
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.techRole = req.get('x-role'); req.technicianId = 'tech-1'; next(); },
  requireTechOrAdmin: (req, res, next) => (['admin', 'technician'].includes(req.techRole) ? next() : res.status(403).json({ error: 'no' })),
}));
const mockWork = { searchCustomers: jest.fn(), prepare: jest.fn(), send: jest.fn(), aiOptions: jest.fn() };
jest.mock('../services/staff-review-text', () => {
  class ReviewTextRefusal extends Error { constructor(status, message, extra = {}) { super(message); Object.assign(this, { status, extra }); } }
  return { ReviewTextRefusal, ...Object.fromEntries(['searchCustomers', 'prepare', 'send', 'aiOptions'].map((k) => [k, (...a) => mockWork[k](...a)])) };
});
const express = require('express');

const app = express().use(express.json()).use('/r', require('../routes/tech-review-text'));
let server;
beforeAll((done) => { server = app.listen(0, '127.0.0.1', done); });
afterAll((done) => { server.close(() => done()); });
const ask = async (role, method, path) => {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/r${path}`, { method, headers: { 'x-role': role } });
  return { status: res.status, body: await res.json() };
};
const calls = [['GET', '/customers?q=sa'], ['GET', '/prepare?visitId=v'], ['POST', '/send'], ['POST', '/ai-options']];
const GATE = 'GATE_STAFF_REVIEW_TEXT';
const before = process.env[GATE];
afterEach(() => { if (before === undefined) delete process.env[GATE]; else process.env[GATE] = before; });
beforeEach(() => Object.values(mockWork).forEach((fn) => fn.mockReset().mockResolvedValue({ ok: 1 })));

test.each([undefined, 'false', '1'])('switch %s: every path answers 404 before any customer read', async (value) => {
  if (value === undefined) delete process.env[GATE]; else process.env[GATE] = value;
  for (const role of ['admin', 'technician']) {
    for (const [method, path] of calls) {
      const res = await ask(role, method, path);
      expect([res.status, res.body]).toEqual([404, { enabled: false }]);
    }
    expect((await ask(role, 'GET', '/setup')).body).toEqual({ enabled: false });
  }
  Object.values(mockWork).forEach((fn) => expect(fn).not.toHaveBeenCalled());
});

test('switch on: both roles get through, a customer login does not', async () => {
  process.env[GATE] = 'true';
  for (const role of ['admin', 'technician']) {
    expect((await ask(role, 'GET', '/setup')).body).toEqual({ enabled: true });
    for (const [method, path] of calls) expect((await ask(role, method, path)).status).toBe(200);
  }
  expect((await ask('customer', 'POST', '/send')).status).toBe(403);
  expect(mockWork.send).toHaveBeenCalledTimes(2);
});

test('a refusal keeps its status and words', async () => {
  process.env[GATE] = 'true';
  const { ReviewTextRefusal } = require('../services/staff-review-text');
  mockWork.send.mockRejectedValue(new ReviewTextRefusal(409, 'Not sent.', { cannotSend: true }));
  const res = await ask('technician', 'POST', '/send');
  expect([res.status, res.body]).toEqual([409, { error: 'Not sent.', cannotSend: true }]);
});
