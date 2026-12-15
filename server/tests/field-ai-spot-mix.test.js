const http = require('http');
const express = require('express');

const mockDb = jest.fn();
const mockRecordAuditEvent = jest.fn(async () => ({}));
const mockCheckLimits = jest.fn(async () => ({ allowed: true, warnings: [], blocks: [] }));
const mockLoadVisitGrassProfile = jest.fn(async () => ({ grassType: 'st_augustine', otherGrasses: [] }));
const mockProfilePropertyScope = jest.fn(async () => ({ ok: true, count: 1 }));
let mockAuth = { techRole: 'technician', technicianId: '44444444-4444-4444-8444-444444444444' };
let mockVisit = null;
let mockTurfRow = null;
let mockPrefsRow = null;
let mockShadowCount = 0;
let mockEvalAuditRow = { id: 'audit-1' };
let mockAssessment = null;
let mockPhotos = [];
let mockCatalog = [];
let selectedVisitCols = [];
const savedGate = process.env.GATE_FIELD_AI_SPOT_MIX;

jest.mock('../models/db', () => mockDb);
jest.mock('../services/audit-log', () => ({ recordAuditEvent: (...a) => mockRecordAuditEvent(...a) }));
jest.mock('../services/application-limits', () => ({ checkLimits: (...a) => mockCheckLimits(...a) }));
jest.mock('../services/lawn-product-grass-warnings', () => ({
  ...jest.requireActual('../services/lawn-product-grass-warnings'),
  loadVisitGrassProfile: (...a) => mockLoadVisitGrassProfile(...a),
}));
jest.mock('../services/lawn-bermuda-removal', () => ({
  ...jest.requireActual('../services/lawn-bermuda-removal'),
  profilePropertyScope: (...a) => mockProfilePropertyScope(...a),
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, mockAuth); next(); },
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin only' })),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));

const { evaluateSpotMixPlan } = require('../services/field-ai-spot-mix');
const { formPairs } = require('../services/lawn-paired-recheck');
const spotMixRouter = require('../routes/tech-spot-mix');

const app = express();
app.use(express.json());
app.use('/api/tech/spot-mix', spotMixRouter);

let server;
let baseUrl;
beforeAll((done) => {
  server = http.createServer(app).listen(0, '127.0.0.1', () => {
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    done();
  });
});
afterAll((done) => {
  if (savedGate === undefined) delete process.env.GATE_FIELD_AI_SPOT_MIX;
  else process.env.GATE_FIELD_AI_SPOT_MIX = savedGate;
  server.close(done);
});

async function postJson(path, body = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

const VISIT_ID = '33333333-3333-4333-8333-333333333333';
const PROP_ID = '66666666-6666-4666-8666-666666666666';
const MATT_ID = '44444444-4444-4444-8444-444444444444';
const OTHER_ID = '55555555-5555-4555-8555-555555555555';
const FULL_SAFETY = {
  grassType: 'st_augustine',
  visitMonth: 4,
  stockCheckAvailable: true,
  inStockKeys: new Set(['celsius_wg', 'certainty', 'blindside', 'velista', 'arena', 'dispatch']),
  mixCheckAvailable: true,
  blockedMixPairs: [],
  protocolCheckAvailable: true,
  limitBlockedReasons: new Map(),
};

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.GATE_FIELD_AI_SPOT_MIX;
  mockCheckLimits.mockResolvedValue({ allowed: true, warnings: [], blocks: [] });
  mockLoadVisitGrassProfile.mockResolvedValue({ grassType: 'st_augustine', otherGrasses: [] });
  mockProfilePropertyScope.mockResolvedValue({ ok: true, count: 1 });
  mockAuth = { techRole: 'technician', technicianId: MATT_ID };
  mockVisit = { id: VISIT_ID, customer_id: 'c1', property_id: PROP_ID, technician_id: MATT_ID, service_type: 'Every 6 Weeks Lawn Care', scheduled_date: '2027-04-15' };
  mockTurfRow = { grass_type: 'st_augustine', grass_type_source: 'staff' };
  mockPrefsRow = { irrigation_home_changed_at: null, irrigation_confirmed_fields: null };
  mockShadowCount = 0;
  mockEvalAuditRow = { id: 'audit-1' };
  mockAssessment = { id: 'assess-1', observations: 'Scattered dollarweed in front turf.' };
  mockPhotos = [{ zone: 'trouble', quality_gate_passed: true, capture_exif: { digitalZoom: 1.0, focalLength35mm: 26 }, weed_coverage: 25, fungal_activity: 'none', observations: null }];
  mockCatalog = [{ id: 'prod-celsius', name: 'Celsius WG Herbicide' }];
  selectedVisitCols = [];
  mockDb.mockImplementation((table) => {
    if (table === 'audit_log') {
      return {
        where: () => ({
          whereRaw: () => ({ countDistinct: () => ({ first: async () => ({ cnt: mockShadowCount }) }) }),
          orderBy: () => ({ first: async () => mockEvalAuditRow }),
        }),
      };
    }
    if (table === 'scheduled_services') {
      return {
        where: () => ({
          first: async (...cols) => { selectedVisitCols = cols; return mockVisit; },
        }),
      };
    }
    if (table === 'customer_turf_profiles') return { where: () => ({ first: async () => mockTurfRow }) };
    if (table === 'property_preferences') return { where: () => ({ first: async () => mockPrefsRow }) };
    if (table === 'lawn_assessments as la') {
      return { leftJoin: () => ({ where: () => ({ orderBy: () => ({ first: async () => mockAssessment }) }) }) };
    }
    if (table === 'lawn_assessment_photos') return { where: () => ({ select: async () => mockPhotos }) };
    if (table === 'products_catalog') return { where: () => ({ select: async () => mockCatalog }) };
    return { where: () => ({ first: async () => null }) };
  });
});

describe('Wave 1 PR 2 — Field AI Spot-Treatment Governor Guardrails', () => {
  test('hard-locks base lawn fertilizer: NEVER enters spotAdditions even if AI suggests it', () => {
    const plan = evaluateSpotMixPlan({
      ...FULL_SAFETY,
      serviceLine: 'lawn', grassConfirmed: true, hasUsableCloseUp: true, verifiedShadowCount: 25,
      candidates: [
        { key: 'lesco_10_0_22', name: 'LESCO 10-0-22 Turfgrass Fertilizer', isBaseFertilizer: true },
        { key: 'celsius_wg', name: 'Celsius WG', ratePer1k: 999 },
      ],
    });
    expect(plan.baseFertilizerLocked).toBe(true);
    expect(plan.spotAdditions.map((s) => s.key)).toEqual(['celsius_wg']);
    expect(plan.spotAdditions[0].ratePer1k).toBe(0.085);
    expect(plan.advisories[0].reason).toContain('Base lawn fertilizer stays locked');
  });

  test('fails closed on unconfirmed grass, curb-zoomed EXIF, string "false", or missing stock/mix/protocol checks', () => {
    expect(evaluateSpotMixPlan({ ...FULL_SAFETY, grassConfirmed: false, hasUsableCloseUp: true, verifiedShadowCount: 25, candidates: [{ key: 'celsius_wg' }] }).failClosed).toBe(true);
    expect(evaluateSpotMixPlan({ ...FULL_SAFETY, grassConfirmed: true, hasUsableCloseUp: 'false', verifiedShadowCount: 25, candidates: [{ key: 'celsius_wg' }] }).failClosed).toBe(true);
    expect(evaluateSpotMixPlan({ ...FULL_SAFETY, grassConfirmed: true, hasUsableCloseUp: true, closeUpExif: { digitalZoom: 2.0 }, verifiedShadowCount: 25, candidates: [{ key: 'celsius_wg' }] }).failClosed).toBe(true);

    const noChecks = evaluateSpotMixPlan({
      serviceLine: 'lawn', grassConfirmed: true, hasUsableCloseUp: true, verifiedShadowCount: 25,
      candidates: [{ key: 'celsius_wg' }],
    });
    expect(noChecks.spotAdditions).toEqual([]);
    expect(noChecks.advisories[0].reason).toContain('protocol and annual limit check unavailable');

    // Known prohibitions (e.g. grass restriction or annual cap) surface BEFORE unavailable truck stock
    const blockedWithUnknownStock = evaluateSpotMixPlan({
      serviceLine: 'lawn', grassType: 'bahia', grassConfirmed: true, hasUsableCloseUp: true, verifiedShadowCount: 25,
      protocolCheckAvailable: true, stockCheckAvailable: false, mixCheckAvailable: false,
      candidates: [{ key: 'celsius_wg' }],
    });
    expect(blockedWithUnknownStock.advisories[0].reason).toContain('restricted on bahia');
  });

  test('enforces seasonal/grass/annual-limit protocol rules and strict 3s curative hand-check', () => {
    const julyBlindside = evaluateSpotMixPlan({
      ...FULL_SAFETY, visitMonth: 7, grassConfirmed: true, hasUsableCloseUp: true, verifiedShadowCount: 25,
      candidates: [{ key: 'blindside' }],
    });
    expect(julyBlindside.spotAdditions).toEqual([]);
    expect(julyBlindside.advisories[0].reason).toContain('seasonal protocol window');

    const stringFalse = evaluateSpotMixPlan({
      ...FULL_SAFETY, grassConfirmed: true, hasUsableCloseUp: true, verifiedShadowCount: 25,
      candidates: [{ key: 'velista' }], handChecksConfirmed: { velista: 'false' },
    });
    expect(stringFalse.spotAdditions[0].autoLoad).toBe(false);

    const valid = evaluateSpotMixPlan({
      ...FULL_SAFETY, grassConfirmed: true, hasUsableCloseUp: true, verifiedShadowCount: 25,
      candidates: [{ key: 'velista' }], handChecksConfirmed: { velista: { confirmed: true, elapsedMs: 3200 } },
    });
    expect(valid.spotAdditions[0].autoLoad).toBe(true);
  });
});

describe('Wave 1 PR 2 — Dark Server-Verified Route, Admin Shadow Verification & Gated Recheck Pairing', () => {
  test('POST /api/tech/spot-mix/evaluate checks real photo evidence, checkLimits options, fail-closed truck/mix, and admin verify-shadow', async () => {
    expect((await postJson('/api/tech/spot-mix/evaluate', { serviceId: VISIT_ID })).status).toBe(404);
    process.env.GATE_FIELD_AI_SPOT_MIX = 'true';
    mockVisit.technician_id = OTHER_ID;
    expect((await postJson('/api/tech/spot-mix/evaluate', { serviceId: VISIT_ID })).status).toBe(403);
    mockVisit.technician_id = MATT_ID;
    mockVisit.service_type = 'Bi-Monthly Tree & Shrub Care';
    expect((await postJson('/api/tech/spot-mix/evaluate', { serviceId: VISIT_ID })).status).toBe(400);
    mockVisit.service_type = 'Every 6 Weeks Lawn Care';

    // Ignores client hasUsableCloseUp when server photos are curb-zoomed
    mockPhotos = [{ zone: 'trouble', quality_gate_passed: true, capture_exif: { digitalZoom: 2.5 }, weed_coverage: 25 }];
    const zoomed = await postJson('/api/tech/spot-mix/evaluate', { serviceId: VISIT_ID, hasUsableCloseUp: true });
    expect(zoomed.status).toBe(200);
    expect(zoomed.body.failClosed).toBe(true);

    // Negated free-text observations without structured photo signal produce zero candidates
    mockPhotos = [{ zone: 'trouble', quality_gate_passed: true, capture_exif: { digitalZoom: 1.0, focalLength35mm: 26 }, weed_coverage: 0, fungal_activity: 'none' }];
    mockAssessment = { id: 'assess-1', observations: 'No weeds or chinch bugs seen.' };
    const cleanObs = await postJson('/api/tech/spot-mix/evaluate', { serviceId: VISIT_ID });
    expect(cleanObs.status).toBe(200);
    expect(cleanObs.body.spotAdditions).toEqual([]);
    expect(cleanObs.body.advisories).toEqual([]);

    // Real photo rows + proposed dose passed to checkLimits; stays advisory-only because truck stock & mix checks are fail-closed in Wave 1
    mockPhotos = [{ zone: 'trouble', quality_gate_passed: true, capture_exif: { digitalZoom: 1.0, focalLength35mm: 26 }, weed_coverage: 25, fungal_activity: 'none' }];
    mockShadowCount = 22;
    const evalRes = await postJson('/api/tech/spot-mix/evaluate', { serviceId: VISIT_ID });
    expect(evalRes.status).toBe(200);
    expect(evalRes.body).toMatchObject({ ok: true, enabled: true, mode: 'live', failClosed: false, baseFertilizerLocked: true, spotAdditions: [] });
    expect(selectedVisitCols).toEqual(expect.arrayContaining(['service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_zip', 'source_estimate_id']));
    expect(selectedVisitCols).not.toContain('service_city');
    expect(selectedVisitCols).not.toContain('service_zip');
    expect(evalRes.body.advisories[0].key).toBe('celsius_wg');
    expect(mockCheckLimits).toHaveBeenCalledWith('c1', 'prod-celsius', expect.any(Date), mockDb, expect.objectContaining({
      propertyId: PROP_ID,
      excludeScheduledServiceId: VISIT_ID,
      proposed: { ratePer1000: 0.085, unit: 'oz' },
    }));

    // Admin-only verify-shadow workflow uses critical: true audit write
    expect((await postJson(`/api/tech/spot-mix/verify-shadow/${VISIT_ID}`)).status).toBe(403);
    mockAuth = { techRole: 'admin', technicianId: 'admin-1', adminUser: { id: 'admin-1' } };
    const verifyRes = await postJson(`/api/tech/spot-mix/verify-shadow/${VISIT_ID}`);
    expect(verifyRes.status).toBe(200);
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'field_ai.spot_mix_shadow_verified', critical: true }));
  });

  test('lawn-paired-recheck gates anchored trouble pairs behind includeAnchoredTrouble (zero extra spend when gate off)', () => {
    const base = { customer_id: 'c1', property_id: 'p1', photos: '[]' };
    const usable = { s3_key: 'lawn/t.jpg', quality_gate_passed: true, quality_score: 85, photo_order: 1 };
    const gateOff = formPairs({
      current: { ...base, id: 'a2' }, prior: { ...base, id: 'a1' },
      priorPhotos: [{ ...usable, id: 'p-1', zone: 'trouble', capture_exif: { troubleAreaId: 'ta-9' } }],
      currentPhotos: [{ ...usable, id: 'p-2', zone: 'trouble', capture_exif: { troubleAreaId: 'ta-9' } }],
    });
    expect(gateOff).toEqual([]);

    const gateOn = formPairs({
      current: { ...base, id: 'a2' }, prior: { ...base, id: 'a1' },
      priorPhotos: [{ ...usable, id: 'p-1', zone: 'trouble', capture_exif: { troubleAreaId: 'ta-9' } }],
      currentPhotos: [{ ...usable, id: 'p-2', zone: 'trouble', capture_exif: { troubleAreaId: 'ta-9' } }],
      includeAnchoredTrouble: true,
    });
    expect(gateOn).toHaveLength(1);
    expect(gateOn[0].zone).toBe('trouble');
  });
});
