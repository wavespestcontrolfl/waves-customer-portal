// GATE_WALKUP_LINK_TEXT off = no send; on = both staff roles, and the screen gets the words to show.
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.techRole = req.get('x-role'); req.technicianId = 'tech-1'; next(); },
  requireTechOrAdmin: (req, res, next) => (['admin', 'technician'].includes(req.techRole) ? next() : res.status(403).json({ error: 'no' })),
}));
const mockSend = jest.fn();
jest.mock('../services/walkup-link-text', () => {
  class LinkTextRefusal extends Error { constructor(status, message) { super(message); this.status = status; } }
  return { LinkTextRefusal, CONSENT_TEXT: 'the words', sendLink: (...a) => mockSend(...a) };
});
const express = require('express');
const { LinkTextRefusal } = require('../services/walkup-link-text');

const app = express().use(express.json()).use('/r', require('../routes/tech-walkup-link-text'));
let server;
beforeAll((done) => { server = app.listen(0, '127.0.0.1', done); });
afterAll((done) => { server.close(() => done()); });
const ask = async (role, method, path = '') => {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/r${path}`, {
    method, headers: { 'x-role': role, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{"phone":"9415550177"}' } : {}),
  });
  return { status: res.status, body: await res.json() };
};
const GATE = 'GATE_WALKUP_LINK_TEXT';
const before = process.env[GATE];
afterEach(() => { if (before === undefined) delete process.env[GATE]; else process.env[GATE] = before; });
beforeEach(() => mockSend.mockReset().mockResolvedValue({ sent: true }));

test.each([undefined, 'false', '1'])('switch %s: no send', async (value) => {
  if (value === undefined) delete process.env[GATE]; else process.env[GATE] = value;
  expect(await ask('technician', 'POST')).toEqual({ status: 404, body: { enabled: false } });
  expect((await ask('technician', 'GET', '/setup')).body).toEqual({ enabled: false });
  expect(mockSend).not.toHaveBeenCalled();
});

test('switch on: both staff roles, never a customer login; a refusal keeps its words', async () => {
  process.env[GATE] = 'true';
  for (const role of ['admin', 'technician']) {
    expect((await ask(role, 'GET', '/setup')).body).toEqual({ enabled: true, consentText: 'the words' });
    expect(await ask(role, 'POST')).toEqual({ status: 200, body: { sent: true } });
  }
  expect((await ask('customer', 'POST')).status).toBe(403);
  expect(mockSend).toHaveBeenCalledTimes(2);
  mockSend.mockRejectedValue(new LinkTextRefusal(409, 'Scan the code instead.'));
  expect(await ask('technician', 'POST')).toEqual({ status: 409, body: { error: 'Scan the code instead.' } });
});
