'use strict';

// GET /api/home-open: one connection carries each Home read as its own route answers it (docs/speed-rules.md rule 1).
const express = require('express');

jest.mock('../middleware/auth', () => ({
  authenticate: (req, res, next) => {
    if (req.headers.authorization !== 'Bearer good') return res.status(401).json({ error: 'Authentication required' });
    req.customerId = 'c1';
    return next();
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
let mockOrigin;
jest.mock('../services/intelligence-bar/admin-write-tools', () => ({ loopbackOrigin: () => mockOrigin }));

const router = require('../routes/home-open');

let server;
let asked;
let answer;
beforeEach(async () => {
  asked = [];
  answer = (path, res) => res.json({ path });
  const app = express();
  app.use('/api/home-open', router);
  app.use('/api', (req, res) => {
    asked.push({ method: req.method, path: req.url, authorization: req.headers.authorization, from: req.headers['x-forwarded-for'] });
    answer(req.url, res);
  });
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  mockOrigin = `http://127.0.0.1:${server.address().port}`;
});
afterEach(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));

const open = (authorization = 'Bearer good', options = {}, query = '') => fetch(`${mockOrigin}/api/home-open${query}`, { headers: { authorization, 'x-forwarded-for': '203.0.113.7' }, ...options });
const linesOf = async (response) => (await response.text()).trim().split('\n').map((line) => JSON.parse(line));

it('sends one line per read, each asked with the caller\'s own sign-in and address', async () => {
  const response = await open();
  expect(response.headers.get('cache-control')).toBe('no-store, no-transform');
  const lines = await linesOf(response);
  expect(lines).toHaveLength(21);
  expect(new Set(lines.map((line) => line.path)).size).toBe(21);
  expect(lines.every((line) => line.status === 200 && line.body.path === line.path)).toBe(true);
  expect(lines.map((line) => line.path)).toContain('/lawn-health/c1');
  expect(asked.every((read) => read.method === 'GET' && read.authorization === 'Bearer good' && read.from === '203.0.113.7')).toBe(true);
});

it.each([
  ['visits', '/schedule?days=90', null], ['billing', '/billing?limit=100&cursor=0', '/billing/cards'], ['plan', '/lawn-health/c1', '/one-tap/offers'],
])('%s gets its own reads, and the saved-card reads only for an account that may open its wallet', async (screen, own, wallet) => {
  const pathsFor = async (me) => {
    answer = (path, res) => res.json(path === '/auth/me' ? me : { path });
    return (await linesOf(await open('Bearer good', {}, `?screen=${screen}`))).map((line) => line.path);
  };
  const active = await pathsFor({ id: 'c1' });
  expect(active).toContain(own);
  expect(active).not.toContain('/property-score');
  expect(new Set(active).size).toBe(active.length);
  expect(active.includes(wallet)).toBe(wallet !== null);
  for (const me of [{ id: 'c1', cancelled: true }, { id: 'c1', payerWalletLocked: true }, { error: 'Sign in again' }]) {
    asked = [];
    await pathsFor(me);
    expect(asked.map((read) => read.path)).not.toContain(wallet);
  }
});

it('opens Home for a screen it does not know', async () => {
  expect(await linesOf(await open('Bearer good', {}, '?screen=__proto__'))).toHaveLength(21);
});

it('refuses a visitor who is not signed in and asks nothing for them', async () => {
  expect((await open('Bearer bad')).status).toBe(401);
  expect(asked).toEqual([]);
});

it('passes on a refusal as it came, and leaves out only the read that broke', async () => {
  answer = (path, res) => {
    if (path === '/billing/autopay') return res.status(403).json({ error: 'Not yours', code: 'ACCOUNT_HOLDER_ONLY' });
    if (path === '/requests') return res.type('text').send('not json');
    return res.json({ path });
  };
  const lines = await linesOf(await open());
  expect(lines.find((line) => line.path === '/billing/autopay')).toEqual({ path: '/billing/autopay', status: 403, body: { error: 'Not yours', code: 'ACCOUNT_HOLDER_ONLY' } });
  expect(lines.map((line) => line.path)).not.toContain('/requests');
  expect(lines).toHaveLength(20);
});

it('adds what the tracker shows only when a visit is on it', async () => {
  const extra = ['/property/preferences', '/feed/weather'];
  expect((await linesOf(await open())).filter((line) => extra.includes(line.path))).toEqual([]);
  answer = (path, res) => res.json(path === '/tracking/today' ? { tracker: { id: 't1' } } : { path });
  expect((await linesOf(await open())).filter((line) => extra.includes(line.path))).toHaveLength(2);
});

it('sends the fast answers while a slow one is still on its way', async () => {
  let finishSlow;
  answer = (path, res) => {
    if (path === '/schedule/next') finishSlow = () => res.json({ path });
    else res.json({ path });
  };
  const reader = (await open()).body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  while (text.split('\n').length < 21) text += decoder.decode((await reader.read()).value, { stream: true });
  expect(text).not.toContain('/schedule/next');
  finishSlow();
  expect(decoder.decode((await reader.read()).value)).toContain('/schedule/next');
});

it('never has more than 6 reads going, and stops asking when the phone goes away', async () => {
  const held = [];
  answer = (path, res) => { held.push(res); };
  const left = new AbortController();
  const response = await Promise.race([
    open('Bearer good', { signal: left.signal }).catch(() => null),
    new Promise((resolve) => { setTimeout(resolve, 150); }),
  ]);
  expect(response).toBeUndefined();
  for (let i = 0; i < 400 && !(held.length >= 6); i += 1) await new Promise((r) => { setTimeout(r, 25); });
  expect(held).toHaveLength(6);
  left.abort();
  await new Promise((resolve) => { setTimeout(resolve, 150); });
  expect(held).toHaveLength(6);
});
