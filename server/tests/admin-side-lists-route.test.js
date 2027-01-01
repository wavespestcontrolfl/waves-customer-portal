'use strict';

// GET /api/admin/schedule/side-lists: one connection carries each list as its own route answers it (docs/speed-rules.md rule 1).
const express = require('express');

jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => (req.headers.authorization === 'Bearer good' ? next() : res.status(401).json({ error: 'Sign in' })),
  requireTechOrAdmin: (req, res, next) => next(),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
let mockOrigin;
jest.mock('../services/intelligence-bar/admin-write-tools', () => ({ loopbackOrigin: () => mockOrigin }));

const router = require('../routes/admin-side-lists');

let server;
let asked;
let answer;
beforeEach(async () => {
  asked = [];
  answer = (path, res) => res.json({ path });
  const app = express();
  app.use('/api/admin/schedule/side-lists', router);
  app.use('/api', (req, res) => {
    asked.push({ method: req.method, path: req.url, authorization: req.headers.authorization, from: req.headers['x-forwarded-for'], view: req.headers['x-waves-field-view'] });
    answer(req.url, res);
  });
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  mockOrigin = `http://127.0.0.1:${server.address().port}`;
});
afterEach(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));

const ask = (paths, headers = {}) => fetch(`${mockOrigin}/api/admin/schedule/side-lists?${paths.map((path) => `ask=${encodeURIComponent(path)}`).join('&')}`, {
  headers: { authorization: 'Bearer good', 'x-forwarded-for': '203.0.113.7', ...headers },
});
const linesOf = async (response) => (await response.text()).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
const HOLD = '/admin/schedule/on-hold';
const CALLERS = '/admin/schedule/held-visits?date=2027-01-04';

it("reads each list from its own route, with the caller's sign-in, address and Field view", async () => {
  const response = await ask([HOLD, CALLERS], { 'x-waves-field-view': 'technician' });
  expect(response.headers.get('cache-control')).toBe('no-store, no-transform');
  expect((await linesOf(response)).sort((a, b) => b.path.localeCompare(a.path))).toEqual([HOLD, CALLERS].map((path) => ({ path, status: 200, body: { path } })));
  for (const path of [HOLD, CALLERS]) expect(asked).toContainEqual({ method: 'GET', path, authorization: 'Bearer good', from: '203.0.113.7', view: 'technician' });
});

it('says nothing about Field view when the caller did not ask for it', async () => {
  await ask([HOLD]);
  expect(asked.map(({ view }) => view)).toEqual([undefined]);
});

it('refuses a visitor who is not signed in and asks nothing for them', async () => {
  expect((await ask([HOLD], { authorization: 'Bearer bad' })).status).toBe(401);
  expect(asked).toEqual([]);
});

it.each([
  ['another route', ['/admin/customers']], ['a path that climbs out', ['/admin/schedule/on-hold/../../customers', '/admin/schedule/on-hold/../reminders']],
  ['another server', ['//example.com/admin/schedule/on-hold', 'http://example.com']], ['nothing', []],
])('asks nothing for %s', async (_what, paths) => {
  expect(await linesOf(await ask(paths))).toEqual([]);
  expect(asked).toEqual([]);
});

it('starts with the quick lists, four at a time, whatever order they are asked in', async () => {
  const held = [];
  answer = (path, res) => { held.push(() => res.json({ path })); };
  const slow = ['/admin/schedule/recurring-alerts', '/admin/command-center/stale-visits?limit=200&offset=0', '/admin/schedule/forgotten-money', '/admin/dispatch/alerts'];
  const response = ask([...slow, HOLD, CALLERS, '/tech/truck-day/ready']);
  await new Promise((resolve) => { setTimeout(resolve, 150); });
  expect(asked.map(({ path }) => path).sort()).toEqual([CALLERS, HOLD, '/tech/truck-day/ready', '/admin/dispatch/alerts'].sort());
  answer = (path, res) => res.json({ path });
  held.forEach((send) => send());
  expect(await linesOf(await response)).toHaveLength(7);
});

it('a list asked for twice is read once', async () => {
  expect(await linesOf(await ask([HOLD, HOLD]))).toHaveLength(1);
});

it('passes on a refusal as it came, and leaves out only the list that broke', async () => {
  answer = (path, res) => {
    if (path === HOLD) return res.status(403).json({ error: 'Admin access required' });
    if (path === CALLERS) return res.type('text').send('not json');
    return res.json({ path });
  };
  const lines = await linesOf(await ask([HOLD, CALLERS, '/tech/follow-ups']));
  expect(lines).toHaveLength(2);
  expect(lines).toContainEqual({ path: HOLD, status: 403, body: { error: 'Admin access required' } });
  expect(lines).toContainEqual({ path: '/tech/follow-ups', status: 200, body: { path: '/tech/follow-ups' } });
});
