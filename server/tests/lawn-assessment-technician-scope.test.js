// Lawn assessment routes are scoped to the technician's own route and
// customers (codex #5568 r1 P1): a technician token previously listed every
// lawn customer scheduled that day (name, phone, email, address), read any
// customer's history/baseline/latest, confirmed any assessment, and could
// run the admin-only baseline reset. The real role middlewares run; only
// adminAuthenticate is stubbed to pick the role, and the ownership predicate
// is mocked so denial paths return before any other query.
let mockRole = 'technician';
let mockServices = false;
jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.raw = jest.fn((x) => x);
  fn.transaction = jest.fn();
  return fn;
});
jest.mock('../config', () => ({ jwt: { secret: 'test-secret' }, s3: { bucket: 'test-bucket' } }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../config/feature-gates', () => ({ isEnabled: jest.fn(() => false), gateEnvValue: jest.fn(() => false) }));
jest.mock('../middleware/admin-auth', () => {
  const actual = jest.requireActual('../middleware/admin-auth');
  return { ...actual, adminAuthenticate: (req, _res, next) => { req.technicianId = 'tech-1'; req.techRole = mockRole; req.technician = { id: 'tech-1', name: 'Fixture' }; next(); } };
});
jest.mock('../services/technician-visit-scope', () => ({
  isTechnicianRequest: (req) => req.techRole === 'technician',
  technicianServicesCustomer: jest.fn(async (req) => (req.techRole !== 'technician' ? true : mockServices)),
  technicianCurrentVisitFilter: jest.fn((req, q) => q),
  TECH_DEAD_ASSIGNMENT_STATUSES: ['cancelled', 'canceled', 'rescheduled', 'skipped', 'no_show'],
}));
const mockGetCustomerHistory = jest.fn(async () => [{ id: 'a1' }]);
const mockGetBaseline = jest.fn(async () => ({ id: 'b1' }));
const mockResetBaseline = jest.fn(async () => ({ newBaselineId: 'b2' }));
jest.mock('../services/lawn-assessment', () => ({
  getCustomerHistory: (...a) => mockGetCustomerHistory(...a),
  getBaseline: (...a) => mockGetBaseline(...a),
  resetBaseline: (...a) => mockResetBaseline(...a),
}));
const mockPutPhotoBuffer = jest.fn(async (key) => key);
const mockDeletePhoto = jest.fn(async () => {});
jest.mock('../services/photos', () => ({
  putPhotoBuffer: (...a) => mockPutPhotoBuffer(...a),
  deletePhoto: (...a) => mockDeletePhoto(...a),
  getPhotoBuffer: jest.fn(),
}));
jest.mock('../services/lawn-intelligence', () => ({ flagBaselineRecapture: jest.fn(async () => {}) }));

const express = require('express');
const db = require('../models/db');
const router = require('../routes/admin-lawn-assessment');

const CUSTOMER = '11111111-2222-4333-8444-555555555555';

function withServer(fn) {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/lawn-assessment', router);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/admin/lawn-assessment`;
  return fn(base).finally(() => new Promise((r) => server.close(r)));
}
const call = (base, method, path, body) => fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });

beforeEach(() => {
  jest.clearAllMocks();
  mockRole = 'technician';
  mockServices = false;
  db.mockImplementation(() => { throw new Error('db must not be reached'); });
});

describe('per-customer reads and writes', () => {
  test.each([
    ['GET', `/history/${CUSTOMER}`, null],
    ['GET', `/baseline/${CUSTOMER}`, null],
    ['GET', `/latest/${CUSTOMER}`, null],
    ['POST', '/assess', { customerId: CUSTOMER, photos: [{ data: 'x', mimeType: 'image/jpeg' }] }],
  ])('%s %s → 404 for a technician who does not service the customer, before any data access', async (method, path, body) => {
    await withServer(async (base) => {
      const res = await call(base, method, path, body);
      expect(res.status).toBe(404);
    });
    expect(db).not.toHaveBeenCalled();
    expect(mockGetCustomerHistory).not.toHaveBeenCalled();
    expect(mockGetBaseline).not.toHaveBeenCalled();
  });

  test('a technician who services the customer reads history and baseline', async () => {
    mockServices = true;
    await withServer(async (base) => {
      expect(await (await call(base, 'GET', `/history/${CUSTOMER}`)).json()).toEqual({ history: [{ id: 'a1' }] });
      expect(await (await call(base, 'GET', `/baseline/${CUSTOMER}`)).json()).toEqual({ baseline: { id: 'b1' } });
    });
  });

  test('an admin is unscoped', async () => {
    mockRole = 'admin';
    await withServer(async (base) => {
      expect((await call(base, 'GET', `/history/${CUSTOMER}`)).status).toBe(200);
    });
  });
});

describe('baseline reset is admin-only', () => {
  test('a technician gets 403 before the service runs; an admin resets', async () => {
    mockServices = true;
    await withServer(async (base) => {
      const res = await call(base, 'POST', `/reset-baseline/${CUSTOMER}`, { reason: 'moved' });
      expect(res.status).toBe(403);
    });
    expect(mockResetBaseline).not.toHaveBeenCalled();
    mockRole = 'admin';
    await withServer(async (base) => {
      const res = await call(base, 'POST', `/reset-baseline/${CUSTOMER}`, { reason: 'moved' });
      expect(res.status).toBe(200);
    });
    expect(mockResetBaseline).toHaveBeenCalledTimes(1);
  });
});

describe('GET /customers', () => {
  test("a technician with no lawn stop on their route today gets an empty list, never the customer directory", async () => {
    // The only query allowed is the own-route existence probe.
    const first = jest.fn(async () => null);
    const chain = {};
    for (const m of ['where', 'whereNotIn', 'whereIn', 'whereNull', 'join', 'leftJoin', 'select', 'orderBy', 'andWhere', 'orWhere', 'whereRaw']) chain[m] = jest.fn(() => chain);
    chain.first = first;
    db.mockImplementation(() => chain);
    await withServer(async (base) => {
      const res = await call(base, 'GET', '/customers');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ customers: [] });
    });
    expect(chain.where).toHaveBeenCalledWith('ss.technician_id', 'tech-1');
    // A rescheduled/skipped/no-show stop no longer belongs to the former
    // technician (codex #5568 r6 P1).
    expect(chain.whereNotIn).toHaveBeenCalledWith('ss.status', ['cancelled', 'canceled', 'rescheduled', 'skipped', 'no_show']);
    expect(chain.limit).toBeUndefined();
  });

  test('an admin with no lawn stop today gets the lawn customer directory without archived customers', async () => {
    mockRole = 'admin';
    const chain = {};
    for (const m of ['where', 'whereNotIn', 'whereIn', 'whereNull', 'whereNotNull', 'join', 'leftJoin', 'select', 'orderBy', 'andWhere', 'orWhere', 'whereRaw']) chain[m] = jest.fn(() => chain);
    chain.first = jest.fn(async () => null);
    chain.limit = jest.fn(async () => [{ id: CUSTOMER }]);
    db.mockImplementation(() => chain);
    await withServer(async (base) => {
      expect(await (await call(base, 'GET', '/customers')).json()).toEqual({ customers: [{ id: CUSTOMER }] });
    });
    expect(db).toHaveBeenCalledWith('customers as c');
    expect(chain.whereNull).toHaveBeenCalledWith('c.deleted_at');
  });
});

describe('POST /assess binds to the submitted visit', () => {
  test("a serviceId on another technician's route → 404 even when the customer is on this technician's route", async () => {
    mockServices = true;
    const scope = require('../services/technician-visit-scope');
    scope.technicianCurrentVisitFilter.mockImplementation((req, q) => q);
    // The handler first snapshots the customer premise inside a transaction
    // (advisory lock + customers read), then validates serviceId: the
    // customers read returns a row, the filtered visit lookup finds none.
    const chainFor = (table) => {
      const chain = {};
      for (const m of ['where', 'whereNotIn', 'whereIn', 'whereNull', 'join', 'leftJoin', 'select', 'orderBy', 'modify', 'forUpdate']) chain[m] = jest.fn(() => chain);
      chain.first = jest.fn(async () => (table === 'customers' ? { id: CUSTOMER, address_line1: '1 Example Ln', lawn_type: 'st_augustine' } : null));
      return chain;
    };
    db.mockImplementation((table) => chainFor(table));
    db.raw = jest.fn(async () => ({ rows: [] }));
    db.transaction = jest.fn(async (cb) => { const trx = (table) => chainFor(table); trx.raw = db.raw; return cb(trx); });
    await withServer(async (base) => {
      const res = await call(base, 'POST', '/assess', { customerId: CUSTOMER, serviceId: '22222222-2222-4333-8444-555555555555', photos: [{ data: 'x', mimeType: 'image/jpeg' }] });
      expect(res.status).toBe(404);
    });
    expect(scope.technicianCurrentVisitFilter).toHaveBeenCalled();
  });
});

describe('POST /photos/:photoId/original authorization and validation', () => {
  const PHOTO_ID = '33333333-2222-4333-8444-555555555555';
  const SERVICE_ID = '44444444-2222-4333-8444-555555555555';

  const makeChain = (row) => {
    const chain = {};
    for (const m of ['where', 'whereNotIn', 'whereIn', 'whereNull', 'join', 'leftJoin', 'select', 'orderBy']) chain[m] = jest.fn(() => chain);
    chain.first = jest.fn(async () => row);
    return chain;
  };

  test('rejects invalid UUID photoId with 400 before touching DB', async () => {
    await withServer(async (base) => {
      const res = await fetch(`${base}/photos/not-a-uuid/original`, { method: 'POST' });
      expect(res.status).toBe(400);
    });
    expect(db).not.toHaveBeenCalled();
  });

  test('returns 404 for a technician who does not service the photo customer', async () => {
    mockServices = false;
    db.mockImplementation(() => makeChain({
      id: PHOTO_ID,
      customer_id: CUSTOMER,
      assessment_id: 'a-1',
      assessment_service_id: SERVICE_ID,
      original_s3_key: null,
    }));
    await withServer(async (base) => {
      const res = await fetch(`${base}/photos/${PHOTO_ID}/original`, { method: 'POST' });
      expect(res.status).toBe(404);
    });
  });

  test('returns 404 when the parent assessment belongs to another technician visit', async () => {
    mockServices = true;
    const scope = require('../services/technician-visit-scope');
    scope.technicianCurrentVisitFilter.mockImplementation((req, q) => q);
    db.mockImplementation((table) => makeChain(
      String(table).startsWith('lawn_assessment_photos')
        ? { id: PHOTO_ID, customer_id: CUSTOMER, assessment_id: 'a-1', assessment_service_id: SERVICE_ID, original_s3_key: null }
        : null,
    ));
    await withServer(async (base) => {
      const res = await fetch(`${base}/photos/${PHOTO_ID}/original`, { method: 'POST' });
      expect(res.status).toBe(404);
    });
    expect(scope.technicianCurrentVisitFilter).toHaveBeenCalled();
  });

  test('returns idempotent 200 alreadyArchived when original_s3_key and display_s3_key are already stored', async () => {
    mockRole = 'admin';
    db.mockImplementation((table) => makeChain(
      String(table).startsWith('lawn_assessment_photos')
        ? { id: PHOTO_ID, customer_id: CUSTOMER, assessment_id: 'a-1', assessment_service_id: null, original_s3_key: 'lawn-originals/a-1/p.jpg', display_s3_key: 'lawn-display/a-1/p.jpg' }
        : { id: SERVICE_ID },
    ));
    await withServer(async (base) => {
      const res = await fetch(`${base}/photos/${PHOTO_ID}/original`, { method: 'POST' });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, alreadyArchived: true, displayDerived: true });
    });
  });

  test('rejects spoofed non-image magic bytes with 400', async () => {
    mockRole = 'admin';
    db.mockImplementation(() => makeChain({
      id: PHOTO_ID,
      customer_id: CUSTOMER,
      assessment_id: 'a-1',
      assessment_service_id: null,
      original_s3_key: null,
    }));
    await withServer(async (base) => {
      const form = new FormData();
      form.append('photo', new Blob(['not a real jpeg file at all'], { type: 'image/jpeg' }), 'fake.jpg');
      const res = await fetch(`${base}/photos/${PHOTO_ID}/original`, { method: 'POST', body: form });
      expect(res.status).toBe(400);
    });
  });

  test('rejects multipart requests containing extra text fields with 400 (fields: 0 limit)', async () => {
    mockRole = 'admin';
    db.mockImplementation(() => makeChain({
      id: PHOTO_ID,
      customer_id: CUSTOMER,
      assessment_id: 'a-1',
      assessment_service_id: null,
      original_s3_key: null,
    }));
    await withServer(async (base) => {
      const form = new FormData();
      form.append('extra', 'should-be-rejected');
      form.append('photo', new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, 0, 0, 0, 0, 0, 0, 0])], { type: 'image/jpeg' }), 'a.jpg');
      const res = await fetch(`${base}/photos/${PHOTO_ID}/original`, { method: 'POST', body: form });
      expect(res.status).toBe(400);
    });
  });

  test('accepts a valid single-photo JPEG upload through multer and stores it in S3', async () => {
    mockRole = 'admin';
    const sharp = require('sharp');
    const validJpeg = await sharp({ create: { width: 120, height: 90, channels: 3, background: { r: 60, g: 130, b: 48 } } })
      .jpeg({ quality: 90 })
      .toBuffer();
    const chain = {
      where: jest.fn(() => chain),
      whereNull: jest.fn(() => chain),
      leftJoin: jest.fn(() => chain),
      forUpdate: jest.fn(() => chain),
      first: jest.fn(async () => ({
        id: PHOTO_ID,
        customer_id: CUSTOMER,
        assessment_id: 'a-1',
        assessment_service_id: null,
        zone: 'front',
        original_s3_key: null,
        display_s3_key: null,
      })),
      update: jest.fn(() => ({ returning: jest.fn(async () => [{ id: PHOTO_ID }]) })),
    };
    db.mockImplementation(() => chain);
    db.transaction = jest.fn(async (cb) => cb(db));

    await withServer(async (base) => {
      const form = new FormData();
      form.append('photo', new Blob([validJpeg], { type: 'image/jpeg' }), 'IMG_4001.jpg');
      const res = await fetch(`${base}/photos/${PHOTO_ID}/original`, { method: 'POST', body: form });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, alreadyArchived: false, displayDerived: true });
    });
    expect(mockPutPhotoBuffer).toHaveBeenCalled();
  });

  test('is allowlisted in technician-scope middleware under GATE_STAFF_DEFAULT_DENY', () => {
    const { technicianMayReach } = require('../middleware/technician-scope');
    expect(technicianMayReach('POST', `/api/admin/lawn-assessment/photos/${PHOTO_ID}/original`)).toBe(true);
    expect(technicianMayReach('GET', `/api/admin/lawn-assessment/photos/${PHOTO_ID}/original`)).toBe(false);
    expect(technicianMayReach('DELETE', `/api/admin/lawn-assessment/photos/${PHOTO_ID}/original`)).toBe(false);
  });
});
