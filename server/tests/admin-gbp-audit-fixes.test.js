/**
 * Route tests for server/routes/admin-gbp.js audit fixes:
 *   1. Initial gbp_locations insert stringifies additional_phones, service_areas,
 *      additional_categories, regular_hours, and photos
 *   2. Approve / reject / bulk-reject / notifications use req.technician (not req.adminUser)
 *   3. Places fallback for a GBP-connected location skips diffing and queues zero gbp_updates
 */

const state = {
  gbp_locations: [],
  gbp_updates: [],
  gbp_notification_prefs: [],
  inserts: [],
  updates: [],
};

const mockGetLocationDetails = jest.fn();

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/gbp-place-actions-audit', () => ({ auditAllBookOnlineLinks: jest.fn(async () => ({})) }));
jest.mock('../config/locations', () => ({
  WAVES_LOCATIONS: [{
    id: 'bradenton',
    name: 'Bradenton',
    googleLocationResourceName: 'accounts/1/locations/2',
    googlePlaceId: 'place-bradenton',
  }],
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.technician = { id: 'admin-1', email: 'owner@waves.invalid', name: 'Sample Owner', role: 'admin' };
    req.technicianId = 'admin-1';
    req.techRole = 'admin';
    next();
  },
  requireAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/google-business', () => ({
  getLocationDetails: (...args) => mockGetLocationDetails(...args),
  _getHeaders: jest.fn(async () => ({})),
  _getClient: jest.fn(async () => null),
}));

jest.mock('../models/db', () => {
  function query(table) {
    const filters = [];
    const api = {
      where(obj) {
        if (obj && typeof obj === 'object') {
          filters.push((r) => Object.entries(obj).every(([k, v]) => r[k] === v));
        }
        return api;
      },
      whereIn(col, vals) {
        filters.push((r) => vals.includes(r[col]));
        return api;
      },
      orderBy() { return api; },
      limit() { return api; },
      offset() { return api; },
      select() { return api; },
      async first() {
        return (state[table] || []).find((r) => filters.every((f) => f(r))) || null;
      },
      insert(row) {
        const rec = { id: `${table}-${(state[table] || []).length + 1}`, ...row };
        state[table].push(rec);
        state.inserts.push({ table, row });
        return {
          returning: async () => [rec],
          then: (res, rej) => Promise.resolve([rec]).then(res, rej),
        };
      },
      async update(patch) {
        const rows = (state[table] || []).filter((r) => filters.every((f) => f(r)));
        rows.forEach((r) => Object.assign(r, patch));
        state.updates.push({ table, patch, count: rows.length });
        return rows.length;
      },
      then(res, rej) {
        const rows = (state[table] || []).filter((r) => filters.every((f) => f(r)));
        return Promise.resolve(rows).then(res, rej);
      },
    };
    return api;
  }
  const db = jest.fn(query);
  db.raw = jest.fn(async () => ({}));
  db.transaction = async (fn) => fn(db);
  return db;
});

process.env.GOOGLE_MAPS_API_KEY = 'test-maps-key';
const express = require('express');
const router = require('../routes/admin-gbp');

async function withServer(fn) {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/gbp', router);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}/api/admin/gbp`;
  try {
    return await fn(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const origFetch = global.fetch;

beforeEach(() => {
  state.gbp_locations = [];
  state.gbp_updates = [];
  state.gbp_notification_prefs = [];
  state.inserts = [];
  state.updates = [];
  mockGetLocationDetails.mockReset();
  global.fetch = origFetch;
});

afterAll(() => {
  global.fetch = origFetch;
});

describe('admin-gbp audit fixes', () => {
  test('POST /locations/:id/sync stringifies additional_phones and service_areas on initial gbp_locations insert', async () => {
    mockGetLocationDetails.mockResolvedValueOnce({
      title: 'Waves Pest Control',
      phoneNumbers: { primaryPhone: '(941) 555-0100', additionalPhones: ['(941) 555-0101'] },
      categories: { primaryCategory: { displayName: 'Pest control service' }, additionalCategories: [{ displayName: 'Lawn care service' }] },
      serviceArea: { places: { placeInfos: [{ placeName: 'Bradenton, FL' }] } },
    });

    await withServer(async (base) => {
      const res = await fetch(`${base}/locations/bradenton/sync`, { method: 'POST' });
      expect(res.status).toBe(200);
      const inserted = state.inserts.find((i) => i.table === 'gbp_locations');
      expect(inserted).toBeTruthy();
      expect(inserted.row.additional_phones).toBe(JSON.stringify(['(941) 555-0101']));
      expect(inserted.row.service_areas).toBe(JSON.stringify([{ placeName: 'Bradenton, FL' }]));
      expect(inserted.row.additional_categories).toBe(JSON.stringify([{ displayName: 'Lawn care service' }]));
      expect(inserted.row.photos).toBe('[]');
    });
  });

  test('POST /locations/:id/sync skips diff/queue when GBP fails and falls back to Places for a GBP-connected location', async () => {
    state.gbp_locations.push({
      location_id: 'bradenton',
      business_name: 'Waves Pest Control',
      primary_category: 'Pest control service',
      address: '100 Main St, Bradenton, FL 34205',
    });
    mockGetLocationDetails.mockRejectedValueOnce(new Error('GBP 503 unavailable'));
    global.fetch = jest.fn(async (url, opts) => {
      if (String(url).startsWith('https://places.googleapis.com/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            displayName: { text: 'Waves Pest Control' },
            formattedAddress: '100 Main St, Bradenton, FL 34205, USA',
            primaryType: 'pest_control_service',
            types: ['pest_control_service', 'point_of_interest'],
          }),
        };
      }
      return origFetch(url, opts);
    });

    await withServer(async (base) => {
      const res = await fetch(`${base}/locations/bradenton/sync`, { method: 'POST' });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body).toMatchObject({
        location_id: 'bradenton',
        source: 'places',
        changesDetected: 0,
        updates: [],
        fallbackSkippedDiff: true,
      });
      expect(state.gbp_updates).toHaveLength(0);
    });
  });

  test('approve, reject, bulk-reject, and notification prefs read req.technician.email instead of undefined req.adminUser', async () => {
    state.gbp_locations.push({ location_id: 'bradenton', business_name: 'Old' });
    state.gbp_updates.push(
      { id: 'u1', location_id: 'bradenton', field_name: 'business_name', new_value: 'New', status: 'pending' },
      { id: 'u2', location_id: 'bradenton', field_name: 'phone', new_value: '555', status: 'pending' },
      { id: 'u3', location_id: 'bradenton', field_name: 'address', new_value: '123 St', status: 'pending' },
    );

    await withServer(async (base) => {
      const approveRes = await fetch(`${base}/updates/u1/approve`, { method: 'POST' });
      expect(approveRes.status).toBe(200);
      expect(state.gbp_updates[0].reviewed_by).toBe('owner@waves.invalid');

      const rejectRes = await fetch(`${base}/updates/u2/reject`, { method: 'POST' });
      expect(rejectRes.status).toBe(200);
      expect(state.gbp_updates[1].reviewed_by).toBe('owner@waves.invalid');

      const bulkRes = await fetch(`${base}/updates/bulk-reject`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ['u3'] }),
      });
      expect(bulkRes.status).toBe(200);
      expect(state.gbp_updates[2].reviewed_by).toBe('owner@waves.invalid');

      const getNotif = await fetch(`${base}/notifications`);
      expect(getNotif.status).toBe(200);
      expect((await getNotif.json()).preferences.user_email).toBe('owner@waves.invalid');

      const putNotif = await fetch(`${base}/notifications`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ frequency: 'weekly', enabled: true }),
      });
      expect(putNotif.status).toBe(200);
      expect((await putNotif.json()).preferences).toMatchObject({
        user_email: 'owner@waves.invalid',
        frequency: 'weekly',
      });
    });
  });
});
