// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openingReads, openingScreen, startHomeOpening } from './homeOpening';
import { ApiClient } from './api';

const token = (claims = {}) => `h.${btoa(JSON.stringify({ customerId: 'c1', sessionId: 's1', exp: Date.now() / 1000 + 600, ...claims }))}.s`;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
// A response whose lines the test sends one at a time.
function stream() {
  let controller;
  const body = new ReadableStream({ start(c) { controller = c; } });
  const bytes = new TextEncoder();
  return {
    response: new Response(body, { status: 200 }),
    raw: (text) => controller.enqueue(bytes.encode(text)),
    line: (entry) => controller.enqueue(bytes.encode(`${JSON.stringify(entry)}\n`)),
    end: () => controller.close(),
    fail: () => controller.error(new Error('cut')),
  };
}

let client;
let asked;
let opening;
const start = (claims) => {
  client.adoptTokens(token(claims), 'refresh');
  client.startHomeOpening();
};
beforeEach(() => {
  localStorage.clear();
  client = new ApiClient();
  asked = [];
  opening = stream();
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    asked.push(url);
    return url.startsWith('/api/home-open') ? opening.response : json({ from: 'server' });
  }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('opening Home with one request', () => {
  it('knows the screen each address opens', () => {
    const at = (search, pathname = '/') => openingScreen({ pathname, search });
    expect([at(''), at('?tab=dashboard'), at('?tab=request')]).toEqual(['home', 'home', 'home']);
    expect([at('?tab=visits'), at('?tab=schedule'), at('?tab=billing'), at('?tab=plan&service=lawn_care')]).toEqual(['visits', 'visits', 'billing', 'plan']);
    expect([at('?tab=services'), at('?tab=refer'), at('?tab=billing', '/login')]).toEqual([null, null, null]);
  });

  it('gives each card its answer as soon as its line arrives, without waiting for the rest', async () => {
    start();
    const next = client.getNextService();
    opening.raw('{"path":"/schedule/next","sta');
    opening.raw('tus":200,"body":{"next":{"id":7}}}\n');
    await expect(next).resolves.toEqual({ next: { id: 7 } });
    expect(asked).toEqual(['/api/home-open']);
  });

  it('opens Billing, Visits and Plan with the reads those screens ask for', async () => {
    const asks = {
      visits: () => [client.getSchedule(90), client.getNotificationPrefs(), client.getPropertyNotificationPrefs()],
      billing: () => [client.getPayments(100, 0), client.getBalance(), client.getCards(), client.getNotificationPrefs(), client.getAutopay()],
      plan: () => [client.getNextService({ allProperties: true }), client.getSchedule(365, { allProperties: true }), client.getServices({ limit: 50 }),
        client.getAutopay(), client.getStationMap(), client.getTermiteAnnualPlan(), client.getLawnHealth('c1'), client.getMovingEntry(),
        client.oneTapOffers(), client.getPestFrequency()],
    };
    for (const [screen, ask] of Object.entries(asks)) {
      opening = stream();
      asked = [];
      client.adoptTokens(token(), 'refresh');
      client.startHomeOpening(screen);
      openingReads(screen, 'c1').forEach((path) => opening.line({ path, status: 200, body: { from: 'opening' } }));
      const answers = await Promise.all(ask());
      expect(answers.every((answer) => answer.from === 'opening')).toBe(true);
      expect(asked).toEqual([`/api/home-open?screen=${screen}`]);
    }
  });

  it('answers the two Auto Pay reads of Billing from one line, and the third from the server', async () => {
    client.adoptTokens(token(), 'refresh');
    client.startHomeOpening('billing');
    opening.line({ path: '/billing/autopay', status: 200, body: { from: 'opening' } });
    const from = [];
    for (let i = 0; i < 3; i += 1) from.push((await client.getAutopay()).from);
    expect(from).toEqual(['opening', 'opening', 'server']);
  });

  it('uses an answer once: the next ask goes to the server', async () => {
    start();
    opening.line({ path: '/billing/balance', status: 200, body: { from: 'opening' } });
    await expect(client.getBalance()).resolves.toEqual({ from: 'opening' });
    await expect(client.getBalance()).resolves.toEqual({ from: 'server' });
  });

  it('keeps the refusal and its reason of a read that was refused', async () => {
    start();
    opening.line({ path: '/billing/autopay', status: 403, body: { error: 'Not yours', code: 'ACCOUNT_HOLDER_ONLY' } });
    await expect(client.getAutopay()).rejects.toMatchObject({ status: 403, code: 'ACCOUNT_HOLDER_ONLY', message: 'Not yours' });
  });

  it('asks the server itself when a line is missing, the line says 401, or the connection is cut', async () => {
    start();
    opening.line({ path: '/requests', status: 401, body: { error: 'Token expired' } });
    await expect(client.getRequests()).resolves.toEqual({ from: 'server' });
    const cut = client.getBalance();
    opening.fail();
    await expect(cut).resolves.toEqual({ from: 'server' });
    await expect(client.getMe()).resolves.toEqual({ from: 'server' });
  });

  it('asks the server itself when the route is not there (an older server)', async () => {
    fetch.mockImplementation(async (url) => (url === '/api/home-open' ? json({ error: 'Not found' }, 404) : json({ from: 'server' })));
    start();
    await expect(client.getMe()).resolves.toEqual({ from: 'server' });
  });

  it('never gives one login or property the answer read for another', async () => {
    for (const other of [{ customerId: 'c2', sessionId: 's2' }, { propertyId: 'p2' }]) {
      opening = stream();
      start();
      opening.line({ path: '/billing/balance', status: 200, body: { from: 'opening' } });
      client.adoptTokens(token(other), 'refresh2');
      await expect(client.getBalance()).resolves.toEqual({ from: 'server' });
    }
  });

  it('cancels a read that was waiting when the property changed, as an ordinary request does', async () => {
    start();
    const waiting = client.getBalance();
    client.adoptTokens(token({ propertyId: 'p2' }), 'refresh2');
    opening.end();
    await expect(waiting).rejects.toMatchObject({ requestSuperseded: true });
    expect(asked).not.toContain('/api/billing/balance');
  });

  it('leaves a read with nobody signed in alone', async () => {
    start();
    client.clearTokens();
    await expect(client.getBlogPosts()).resolves.toEqual({ from: 'server' });
  });

  it('drops what was read before a change, and keeps it when the phone registers for alerts', async () => {
    start();
    opening.line({ path: '/billing/balance', status: 200, body: { from: 'opening' } });
    opening.line({ path: '/billing/autopay', status: 200, body: { from: 'opening' } });
    await client.request('/push/native-subscribe', { method: 'POST' });
    await expect(client.getAutopay()).resolves.toEqual({ from: 'opening' });
    await client.request('/requests', { method: 'POST' });
    await expect(client.getBalance()).resolves.toEqual({ from: 'server' });
  });

  it('does not use an answer more than 15 seconds old', async () => {
    start();
    opening.line({ path: '/billing/balance', status: 200, body: { from: 'opening' } });
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 15001);
    await expect(client.getBalance()).resolves.toEqual({ from: 'server' });
    Date.now.mockRestore();
  });

  it('stops waiting for a connection that goes silent', async () => {
    vi.useFakeTimers();
    const silent = startHomeOpening({
      customerId: 'c1', isCurrent: () => true,
      send: (signal) => new Promise((_, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted'))); }),
    });
    const answer = silent.take('/auth/me');
    await vi.advanceTimersByTimeAsync(5000);
    await expect(answer).resolves.toBeNull();
  });

  it('keeps waiting while answers still come', async () => {
    vi.useFakeTimers();
    start();
    const last = client.getBalance();
    for (const path of ['/auth/me', '/requests', '/photo-id']) {
      await vi.advanceTimersByTimeAsync(4000);
      opening.line({ path, status: 200, body: {} });
    }
    await vi.advanceTimersByTimeAsync(4000);
    opening.line({ path: '/billing/balance', status: 200, body: { from: 'opening' } });
    await expect(last).resolves.toEqual({ from: 'opening' });
  });

  it('renews a sign-in that is about to run out before it asks, not after a refusal', async () => {
    const renewed = token({ exp: Date.now() / 1000 + 900 });
    fetch.mockImplementation(async (url) => {
      asked.push(url);
      if (url === '/api/auth/refresh') return json({ token: renewed, refreshToken: 'next' });
      return url === '/api/home-open' ? opening.response : json({ from: 'server' });
    });
    start({ exp: Date.now() / 1000 - 60 });
    opening.line({ path: '/auth/me', status: 200, body: { from: 'opening' } });
    await expect(client.getMe()).resolves.toEqual({ from: 'opening' });
    expect(asked).toEqual(['/api/auth/refresh', '/api/home-open']);
    expect(openingReads('home', 'c1')).toContain('/auth/me');
  });
});
