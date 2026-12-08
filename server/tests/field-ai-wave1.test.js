const http = require('http');
const express = require('express');
const knex = require('knex');

const mockDb = jest.fn();
mockDb.raw = jest.fn();

const mockPutPhotoBuffer = jest.fn(async (key) => key);
const mockGetViewUrl = jest.fn(async (key) => `https://signed.example/${key}`);
const mockRecordOwnerAlert = jest.fn(async () => ({ ok: true, channel: 'in_app', id: 'alert-1' }));
const mockRecordAuditEvent = jest.fn(async () => ({}));
const mockConfirmIrrigationFields = jest.fn(async () => ({}));
const mockWithTurfProfileFence = jest.fn(async (_dbh, _cid, fn) => fn(mockTrx));
const mockSendSMS = jest.fn();

let mockTrx;
let mockAuth = { techRole: 'admin', technicianId: '11111111-1111-4111-8111-111111111111', adminUser: { id: 'admin-1', name: 'Owner' }, technician: { name: 'Owner' } };

jest.mock('../models/db', () => mockDb);
jest.mock('../services/photos', () => ({
  putPhotoBuffer: (...a) => mockPutPhotoBuffer(...a),
  getViewUrl: (...a) => mockGetViewUrl(...a),
}));
jest.mock('../services/owner-alerts', () => ({ recordOwnerAlert: (...a) => mockRecordOwnerAlert(...a) }));
jest.mock('../services/audit-log', () => ({ recordAuditEvent: (...a) => mockRecordAuditEvent(...a) }));
jest.mock('../services/customer-pricing-ai', () => ({ withTurfProfileFence: (...a) => mockWithTurfProfileFence(...a) }));
jest.mock('../services/irrigation-schedule-confirmation', () => ({
  ...jest.requireActual('../services/irrigation-schedule-confirmation'),
  confirmIrrigationFields: (...a) => mockConfirmIrrigationFields(...a),
}));
jest.mock('../services/twilio', () => ({ sendSMS: (...a) => mockSendSMS(...a) }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, mockAuth); next(); },
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin only' })),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));

const fieldAiRouter = require('../routes/admin-field-ai');
const { confirmLawnGrassType, listUnconfirmedGrassLawns, getWeeklyScoreboard } = require('../services/field-ai-wave1');
const { composeAdminAlert } = require('../services/admin-alert-compose');
const { OWNER_ALERT_KINDS } = jest.requireActual('../services/owner-alerts');

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use('/api/admin/field-ai', fieldAiRouter);

let server;
let baseUrl;
beforeAll((done) => {
  server = http.createServer(app).listen(0, '127.0.0.1', () => {
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    done();
  });
});
afterAll((done) => { server.close(done); });

async function postJson(path, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

const CUST_ID = '22222222-2222-4222-8222-222222222222';
const VISIT_ID = '33333333-3333-4333-8333-333333333333';
const TECH_A_ID = '44444444-4444-4444-8444-444444444444';
const TECH_B_ID = '55555555-5555-4555-8555-555555555555';
const FLAG_ID = '66666666-6666-4666-8666-666666666666';
const TINY_JPEG_DATA_URL = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1]).toString('base64')}`;

function setupVisitQuery(visitRow, { notifRow = null, auditRow = null } = {}) {
  mockDb.mockImplementation((table) => {
    if (table === 'notifications') {
      const chain = { where: () => chain, whereRaw: () => chain, first: async () => notifRow };
      return chain;
    }
    if (table === 'audit_log') {
      return { where: () => ({ whereRaw: () => ({ first: async () => auditRow }) }) };
    }
    return { leftJoin: () => ({ where: () => ({ first: async () => visitRow }) }) };
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockPutPhotoBuffer.mockImplementation(async (key) => key);
  mockAuth = { techRole: 'admin', technicianId: '11111111-1111-4111-8111-111111111111', adminUser: { id: 'admin-1', name: 'Owner' }, technician: { name: 'Owner' } };
  const mergeMock = jest.fn(async () => []);
  const onConflictMock = jest.fn(() => ({ merge: mergeMock }));
  const insertMock = jest.fn(() => ({ onConflict: onConflictMock }));
  let prefsHomeChangedAt = null;
  mockTrx = jest.fn((table) => {
    if (table === 'customers') return { where: () => ({ whereNull: () => ({ first: async () => ({ id: CUST_ID }) }) }) };
    if (table === 'property_preferences') return { where: () => ({ first: async () => ({ irrigation_home_changed_at: prefsHomeChangedAt }) }) };
    return { insert: insertMock };
  });
  mockTrx._setHomeChangedAt = (val) => { prefsHomeChangedAt = val; };
  mockTrx._insertMock = insertMock;
  mockTrx._mergeMock = mergeMock;
});

describe('Wave 1 Field AI — Grass-Type Confirmation & Unconfirmed List', () => {
  test('listUnconfirmedGrassLawns keeps default, moved, inactive, and blank lawns; excludes confirmed unmoved active lawns', async () => {
    mockDb.raw.mockResolvedValueOnce({
      rows: [
        { customer_id: 'c1', customer_name: 'Alex Sample', address_line1: '100 Example Ln', city: 'Sample City', grass_type: 'st_augustine', grass_type_source: null, profile_active: true, latest_s3_key: 'lawn/1.jpg', latest_visit_date: '2026-11-24' },
        { customer_id: 'c2', customer_name: 'Jordan Fixture', address_line1: '200 Example Ave', city: 'Sample City', grass_type: 'st_augustine', grass_type_source: 'admin', profile_active: true, irrigation_home_changed_at: null, latest_s3_key: null, latest_visit_date: null },
        { customer_id: 'c3', customer_name: 'Casey Moved', address_line1: '300 Example Ct', city: 'Sample City', grass_type: 'zoysia', grass_type_source: 'staff', profile_active: true, irrigation_home_changed_at: '2026-12-01T00:00:00Z', irrigation_confirmed_fields: [], latest_s3_key: null, latest_visit_date: null },
        { customer_id: 'c4', customer_name: 'Taylor Inactive', address_line1: '400 Example Rd', city: 'Sample City', grass_type: 'bermuda', grass_type_source: 'staff', profile_active: false, irrigation_home_changed_at: null, latest_s3_key: null, latest_visit_date: null },
      ],
    });
    const out = await listUnconfirmedGrassLawns(mockDb);
    expect(out.totalActiveLawns).toBe(4);
    expect(out.unconfirmedCount).toBe(3);
    expect(out.lawns.map((l) => l.customerId)).toEqual(['c1', 'c3', 'c4']);
    expect(out.lawns[0].latestPhotoUrl).toBe('https://signed.example/lawn/1.jpg');
  });

  test('confirmLawnGrassType reactivates inactive profiles, checks confirmedAsOf freshness, sets staff source, confirms irrigation, and audits', async () => {
    mockTrx._setHomeChangedAt('2026-12-01T12:00:00.000Z');
    await expect(confirmLawnGrassType({
      customerId: CUST_ID, grassType: 'zoysia', actorId: 'admin-1', confirmedAsOf: null, hasConfirmedAsOf: true, dbh: mockDb,
    })).rejects.toMatchObject({ statusCode: 409 });
    expect(mockTrx._insertMock).not.toHaveBeenCalled();

    const res = await confirmLawnGrassType({
      customerId: CUST_ID, grassType: 'zoysia', actorId: 'admin-1',
      confirmedAsOf: '2026-12-01T12:00:00.000Z', hasConfirmedAsOf: true, dbh: mockDb,
    });
    expect(res).toEqual({ customerId: CUST_ID, grassType: 'zoysia', trackKey: 'zoysia', grassSource: 'staff' });
    expect(mockWithTurfProfileFence).toHaveBeenCalledTimes(2);
    expect(mockTrx._mergeMock).toHaveBeenCalledWith(expect.objectContaining({ grass_type: 'zoysia', track_key: 'zoysia', grass_type_source: 'staff', active: true }));
    expect(mockConfirmIrrigationFields).toHaveBeenCalledWith(mockTrx, CUST_ID, ['turf_grass']);
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'field_ai.grass_type_confirmed' }));
  });
});

describe('Wave 1 Field AI — Saw Something Photo Flag Guardrails', () => {
  test('technician CANNOT flag a visit assigned to another technician (fail-closed 403)', async () => {
    mockAuth = { techRole: 'technician', technicianId: TECH_A_ID, technician: { name: 'Field Tech' } };
    setupVisitQuery({ id: VISIT_ID, customer_id: CUST_ID, technician_id: TECH_B_ID, first_name: 'Alex', last_name: 'Sample' });
    const res = await postJson('/api/admin/field-ai/saw-something', { serviceId: VISIT_ID, tag: 'shrubs', note: 'Spotted hedge' });
    expect(res.status).toBe(403);
    expect(mockRecordOwnerAlert).not.toHaveBeenCalled();
  });

  test('returns 503 and preserves client state when S3 photo upload fails (never returns silent 201)', async () => {
    mockAuth = { techRole: 'technician', technicianId: TECH_A_ID, technician: { name: 'Field Tech' } };
    setupVisitQuery({ id: VISIT_ID, customer_id: CUST_ID, technician_id: TECH_A_ID, first_name: 'Alex', last_name: 'Sample' });
    mockPutPhotoBuffer.mockRejectedValueOnce(new Error('S3 down'));
    const res = await postJson('/api/admin/field-ai/saw-something', { serviceId: VISIT_ID, tag: 'fire_ants', photoDataUrl: TINY_JPEG_DATA_URL });
    expect(res.status).toBe(503);
    expect(mockRecordOwnerAlert).not.toHaveBeenCalled();
  });

  test('technician CAN flag own visit with valid /admin/ dated link & durable notifications photo lookup even if audit_log is empty; never sends SMS', async () => {
    mockAuth = { techRole: 'technician', technicianId: TECH_A_ID, technician: { name: 'Field Tech' } };
    setupVisitQuery(
      { id: VISIT_ID, customer_id: CUST_ID, technician_id: TECH_A_ID, scheduled_date: '2027-01-14', first_name: 'Alex', last_name: 'Sample' },
      { notifRow: { metadata: { flagId: FLAG_ID, tag: 'recheck', serviceId: VISIT_ID, serviceDate: '2027-01-14', photoS3Key: `service-photos/field-flags/${FLAG_ID}.jpg` } }, auditRow: null },
    );
    const clientFlagId = '88888888-8888-4888-8888-888888888888';
    const noPhotoRes = await postJson('/api/admin/field-ai/saw-something', { serviceId: VISIT_ID, tag: 'shrubs', note: 'Palms yellowing', clientFlagId });
    expect(noPhotoRes.status).toBe(201);
    const retryRes = await postJson('/api/admin/field-ai/saw-something', { serviceId: VISIT_ID, tag: 'shrubs', note: 'Palms yellowing', clientFlagId });
    expect(retryRes.status).toBe(201);
    expect(retryRes.body.flagId).toBe(noPhotoRes.body.flagId);
    expect(mockRecordOwnerAlert.mock.calls[0][1].link).toBe(`/admin/schedule?date=2027-01-14&appointment=${VISIT_ID}`);

    const res = await postJson('/api/admin/field-ai/saw-something', { serviceId: VISIT_ID, tag: 'recheck', note: 'Corner thinning', photoDataUrl: TINY_JPEG_DATA_URL });
    expect(res.status).toBe(201);
    expect(res.body.needsOwnerApproval).toBe(true);
    expect(res.body.photoViewPath).toMatch(/^\/admin\/compliance\?tab=field-ai&flagPhoto=/);
    const alertPayload = mockRecordOwnerAlert.mock.calls[2][1];
    expect(alertPayload.why).toContain('needs owner approval');
    expect(alertPayload.metadata.serviceDate).toBe('2027-01-14');
    const kindSpec = OWNER_ALERT_KINDS['tech-saw-something'];
    expect(() => composeAdminAlert({
      area: kindSpec.area, severity: kindSpec.severity, doneWhen: kindSpec.doneWhen, who: 'person',
      action: alertPayload.action, why: alertPayload.why, link: alertPayload.link, subject: alertPayload.subject,
    })).not.toThrow();
    expect(mockSendSMS).not.toHaveBeenCalled();

    // Admin fetches signed flag photo from durable notifications row even when audit_log is empty
    mockAuth = { techRole: 'admin', technicianId: '11111111-1111-4111-8111-111111111111', adminUser: { id: 'admin-1', name: 'Owner' } };
    const viewRes = await fetch(`${baseUrl}/api/admin/field-ai/flag-photo/${FLAG_ID}`);
    expect(viewRes.status).toBe(200);
    expect(await viewRes.json()).toMatchObject({
      ok: true, flagId: FLAG_ID, serviceDate: '2027-01-14', url: `https://signed.example/service-photos/field-flags/${FLAG_ID}.jpg`,
    });
  });
});

describe('Wave 1 Field AI — Scoreboard SQL Compilation & Sunset', () => {
  test('every scoreboard SQL query compiles cleanly with real Knex pg bindings (no stray ? placeholders)', async () => {
    const pgCompiler = knex({ client: 'pg' });
    const compiled = [];
    const paidChain = {
      leftJoin: () => paidChain, whereBetween: () => paidChain, where: () => paidChain,
      whereRaw: () => paidChain, select: () => paidChain, first: async () => ({ n: 24 }),
    };
    const spyDb = Object.assign(() => paidChain, {
      raw: jest.fn(async (sql, bindings) => {
        const built = pgCompiler.raw(sql, bindings).toSQL();
        compiled.push(built);
        if (sql.includes('FROM technicians')) return { rows: [{ id: TECH_A_ID, name: 'Field Tech' }] };
        if (sql.includes('total_visits')) return { rows: [{ total_visits: 10, usable_visits: 7, unmeasured_visits: 2 }] };
        if (sql.includes('total_ts')) return { rows: [{ total_ts: 5, logged_ts: 4 }] };
        if (sql.includes('used_curative')) return { rows: [{ service_id: VISIT_ID, service_type: 'Lawn Care', customer_name: 'Alex Sample', used_curative: true, missing_photos: false }] };
        return { rows: [{ cnt: 2 }] };
      }),
    });
    const active = await getWeeklyScoreboard({ asOfDate: '2027-01-15', dbh: spyDb });
    expect(compiled.length).toBeGreaterThanOrEqual(6);
    expect(active.closeUp).toMatchObject({ usableVisits: 7, unmeasuredVisits: 2, totalVisits: 10, ratePct: 70 });
    expect(active.mattPaidStopsThisWeek).toBe(24);
    expect(active.targetTechnician).toEqual({ id: TECH_A_ID, name: 'Field Tech' });
    expect(active.mattEveningSpotCheck.active).toBe(true);
    expect(active.mattEveningSpotCheck.stops).toHaveLength(1);
    await pgCompiler.destroy();
  });
});
