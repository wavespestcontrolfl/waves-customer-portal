'use strict';

// GET /api/tracking/maps-key must ONLY serve an HTTP-referrer-restricted
// browser key (GOOGLE_MAPS_BROWSER_KEY or VITE_GOOGLE_MAPS_API_KEY) and NEVER
// fall back to unrestricted server keys (GOOGLE_MAPS_API_KEY / GOOGLE_API_KEY).

jest.mock('../middleware/auth', () => ({
  authenticate: (req, _res, next) => {
    req.customerId = 'cust-1';
    req.customer = { id: 'cust-1' };
    next();
  },
}));
jest.mock('../models/db', () => jest.fn());

const express = require('express');
const trackingRouter = require('../routes/tracking');

const ENV_KEYS = [
  'GOOGLE_MAPS_BROWSER_KEY',
  'VITE_GOOGLE_MAPS_API_KEY',
  'GOOGLE_MAPS_API_KEY',
  'GOOGLE_API_KEY',
];

async function getMapsKey() {
  const app = express();
  app.use('/api/tracking', trackingRouter);
  const server = app.listen(0, '127.0.0.1');
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/tracking/maps-key`);
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('GET /api/tracking/maps-key', () => {
  const savedEnv = {};

  beforeEach(() => {
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  test('returns empty string and never leaks GOOGLE_MAPS_API_KEY or GOOGLE_API_KEY when browser keys are unset', async () => {
    process.env.GOOGLE_MAPS_API_KEY = 'AIza-server-unrestricted-key';
    process.env.GOOGLE_API_KEY = 'AIza-generic-server-key';

    const res = await getMapsKey();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ key: '' });
  });

  test('returns VITE_GOOGLE_MAPS_API_KEY when GOOGLE_MAPS_BROWSER_KEY is unset', async () => {
    process.env.GOOGLE_MAPS_API_KEY = 'AIza-server-unrestricted-key';
    process.env.VITE_GOOGLE_MAPS_API_KEY = 'AIza-vite-browser-key';

    const res = await getMapsKey();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ key: 'AIza-vite-browser-key' });
  });

  test('prefers GOOGLE_MAPS_BROWSER_KEY over VITE_GOOGLE_MAPS_API_KEY', async () => {
    process.env.GOOGLE_MAPS_API_KEY = 'AIza-server-unrestricted-key';
    process.env.VITE_GOOGLE_MAPS_API_KEY = 'AIza-vite-browser-key';
    process.env.GOOGLE_MAPS_BROWSER_KEY = 'AIza-dedicated-browser-key';

    const res = await getMapsKey();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ key: 'AIza-dedicated-browser-key' });
  });
});
