// Option 1 technician lawn scoring (owner ruling 2026-12-04):
// 1. POST /assess with scoringMode: 'tech' skips AI scoring/quality calls, stores photos + run
//    with status 'tech_scored', score_source: 'tech', unavailable_reason: null, schedules
//    background photo lighting tagging, and returns scoringMode: 'tech'.
// 2. Default ('ai') mode on /assess remains unchanged for the office LawnAssessmentPanel.
// 3. runRowFor + confirmLockedRun persist score_source: 'tech' and calibration_eligible: false.
// 4. lawn-visit-lighting-tagger normalizes valid lighting JSON and persists photo_quality only.

let mockGates = {};
const insertedAssessments = [];
const insertedRuns = [];
const updatedRuns = [];
const updatedPhotos = [];
const insertedPhotos = [];

function makeChain(table) {
  let updatePayload = null;
  let whereObj = {};
  let isCount = false;
  const chain = {
    where(arg, val) {
      if (typeof arg === 'object' && arg) whereObj = { ...whereObj, ...arg };
      else if (typeof arg === 'string' && val !== undefined) whereObj[arg] = val;
      return chain;
    },
    whereNull() { return chain; },
    whereNotNull() { return chain; },
    whereNot() { return chain; },
    whereRaw() { return chain; },
    whereIn() { return chain; },
    andWhere() { return chain; },
    orWhere() { return chain; },
    leftJoin() { return chain; },
    join() { return chain; },
    innerJoin() { return chain; },
    modify() { return chain; },
    orderBy() { return chain; },
    limit() { return chain; },
    select() { return chain; },
    pluck() { return Promise.resolve([]); },
    count() { isCount = true; return chain; },
    then(resolve, reject) { return Promise.resolve(isCount ? [{ count: '0' }] : []).then(resolve, reject); },
    first() {
      if (isCount) return Promise.resolve({ count: '0' });
      if (table === 'customers') {
        return Promise.resolve({
          id: 'cust-1',
          first_name: 'Lea',
          last_name: 'Fixture',
          address_line1: '100 Turf Way',
          city: 'Bradenton',
          state: 'FL',
          zip: '34205',
          latitude: null,
          longitude: null,
        });
      }
      if (table === 'scheduled_services') {
        return Promise.resolve({
          id: 'svc-1',
          customer_id: 'cust-1',
          scheduled_date: '2026-12-04',
          service_address_line1: '100 Turf Way',
          city: 'Bradenton',
          state: 'FL',
          zip: '34205',
        });
      }
      if (table === 'property_preferences') return Promise.resolve(null);
      if (table === 'lawn_assessments') {
        if (whereObj.id === 'la-confirm-1') {
          return Promise.resolve({
            id: 'la-confirm-1',
            customer_id: 'cust-1',
            service_id: 'svc-1',
            score_scale: 2,
            confirmed_by_tech: false,
            adjusted_scores: {},
          });
        }
        if (whereObj.id === 'la-legacy-tech') {
          return Promise.resolve({
            id: 'la-legacy-tech',
            customer_id: 'cust-1',
            service_id: 'svc-1',
            score_scale: 2,
            confirmed_by_tech: false,
            composite_scores: JSON.stringify({ turf_density: null, weed_suppression: null, color_health: null, stress_damage: null, score_source: 'tech' }),
            adjusted_scores: JSON.stringify({ turf_density: null, weed_suppression: null, color_health: null, stress_damage: null, score_source: 'tech' }),
          });
        }
        return Promise.resolve(null);
      }
      if (table === 'lawn_assessment_runs') {
        return Promise.resolve(updatedRuns[updatedRuns.length - 1] || insertedRuns[insertedRuns.length - 1] || null);
      }
      return Promise.resolve(null);
    },
    insert(row) {
      if (table === 'lawn_assessments') {
        const saved = { id: 'la-tech-1', ...row };
        insertedAssessments.push(saved);
        return { returning: async () => [saved] };
      }
      if (table === 'lawn_assessment_runs') {
        const saved = { id: 'run-tech-1', ...row };
        insertedRuns.push(saved);
        return { returning: async () => [saved] };
      }
      if (table === 'lawn_assessment_photos') {
        const saved = { id: `photo-${insertedPhotos.length + 1}`, ...row };
        insertedPhotos.push(saved);
        return { returning: async () => [saved] };
      }
      return { returning: async () => [row] };
    },
    update(payload) {
      updatePayload = payload;
      if (table === 'lawn_assessment_runs') {
        updatedRuns.push({ whereObj, payload });
      }
      if (table === 'lawn_assessment_photos') {
        updatedPhotos.push({ whereObj, payload });
      }
      const p = Promise.resolve(1);
      p.returning = async () => [{ id: whereObj.id || 'run-tech-1', ...updatePayload }];
      return p;
    },
    forUpdate() { return chain; },
  };
  return chain;
}

const mockDb = jest.fn((table) => makeChain(table));
mockDb.raw = jest.fn((x) => x);
mockDb.fn = { now: jest.fn(() => new Date('2026-12-04T12:00:00Z')) };
mockDb.schema = { hasColumn: jest.fn(async () => true) };
mockDb.transaction = jest.fn(async (work) => work(mockDb));

jest.mock('../models/db', () => mockDb);
jest.mock('../config', () => ({ jwt: { secret: 'test-secret' } }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../config/feature-gates', () => ({
  isEnabled: jest.fn(() => false),
  gateEnvValue: jest.fn((name) => mockGates[name] === true),
  lawnPhotoLabelPickLive: jest.fn(() => false),
  lawnPhotoLightMatchLive: jest.fn(() => false),
  lawnScoreScaleV2Live: jest.fn(() => mockGates.GATE_LAWN_SCORE_SCALE_V2 === true),
  lawnNoSeasonBoostLive: jest.fn(() => true),
}));
jest.mock('../middleware/admin-auth', () => {
  const actual = jest.requireActual('../middleware/admin-auth');
  return {
    ...actual,
    adminAuthenticate: (req, _res, next) => {
      req.technicianId = 'tech-1';
      req.techRole = 'technician';
      req.technician = { id: 'tech-1', name: 'Fixture Tech' };
      next();
    },
  };
});
jest.mock('../services/technician-visit-scope', () => ({
  isTechnicianRequest: () => false,
  technicianServicesCustomer: jest.fn(async () => true),
  technicianCurrentVisitFilter: jest.fn((_req, q) => q),
  TECH_DEAD_ASSIGNMENT_STATUSES: ['cancelled', 'canceled', 'rescheduled', 'skipped', 'no_show'],
}));
jest.mock('../services/lawn-assessment', () => {
  const actual = jest.requireActual('../services/lawn-assessment');
  return {
    ...actual,
    analyzePhoto: jest.fn(),
    assessInsertFields: jest.fn(async () => ({})),
    lockCustomerBaseline: jest.fn(async () => {}),
  };
});
jest.mock('../services/lawn-intelligence', () => ({
  assessPhotoQuality: jest.fn(),
  attachWeather: jest.fn(),
  recordTechCalibration: jest.fn(),
  emitHealthSignal: jest.fn(),
  sendAssessmentNotification: jest.fn(),
}));
jest.mock('../services/knowledge-bridge', () => ({
  generateAssessmentRecommendations: jest.fn(),
}));
jest.mock('../services/lawn-visit-assessment', () => ({
  analyzeVisit: jest.fn(),
}));
jest.mock('../services/lawn-last-visit-scores', () => ({
  lastVisitScores: jest.fn(async () => null),
}));
jest.mock('../services/customer-pricing-ai', () => ({
  withTurfProfileFence: jest.fn((knex, _id, work) => knex.transaction(work)),
}));
jest.mock('../services/photos', () => null);
jest.mock('../services/lawn-photo-light-match', () => ({
  sanitizeCaptureExif: jest.fn(() => null),
  resolveTakenAt: jest.fn(() => new Date('2026-12-04T12:00:00Z')),
  processUploadedPhoto: jest.fn(async () => {}),
}));
jest.mock('../services/lawn-visit-lighting-tagger', () => {
  const actual = jest.requireActual('../services/lawn-visit-lighting-tagger');
  return {
    ...actual,
    scheduleVisitPhotoLighting: jest.fn(),
  };
});

const express = require('express');
const lawnAssessment = require('../services/lawn-assessment');
const lawnIntel = require('../services/lawn-intelligence');
const visitAssessment = require('../services/lawn-visit-assessment');
const visitRuns = require('../services/lawn-visit-runs');
const visitScores = require('../services/lawn-visit-scores');
const lightingTagger = require('../services/lawn-visit-lighting-tagger');
const router = require('../routes/admin-lawn-assessment');

function postAssess(body) {
  const app = express();
  app.use(express.json({ limit: '20mb' }));
  app.use('/api/admin/lawn-assessment', router);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = app.listen(0);
  return fetch(`http://127.0.0.1:${server.address().port}/api/admin/lawn-assessment/assess`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
    .then(async (res) => ({ status: res.status, body: await res.json() }))
    .finally(() => new Promise((resolve) => server.close(resolve)));
}

beforeEach(() => {
  jest.clearAllMocks();
  insertedAssessments.length = 0;
  insertedRuns.length = 0;
  updatedRuns.length = 0;
  updatedPhotos.length = 0;
  insertedPhotos.length = 0;
  mockGates = {
    GATE_LAWN_VISIT_ASSESSMENT: true,
    GATE_LAWN_SHOT_LIST: true,
    GATE_LAWN_SCORE_SCALE_V2: true,
  };
});

describe('Option 1 tech scoring mode on POST /assess', () => {
  test('skips AI scoring & quality gates, stores tech_scored run, and schedules background lighting tagger', async () => {
    const res = await postAssess({
      customerId: 'cust-1',
      serviceId: 'svc-1',
      scoringMode: 'tech',
      photos: [{ data: 'cGhvdG8=', mimeType: 'image/jpeg', zone: 'front' }],
    });

    expect(res.body.error).toBeUndefined();
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.scoringMode).toBe('tech');
    expect(res.body.aiAvailable).toBe(false);
    expect(res.body.displayScores).toBeNull();
    expect(res.body.overallScore).toBeNull();
    expect(res.body.analyzedCount).toBe(0);
    expect(res.body.assessment.score_scale).toBe(2);

    // Zero AI scoring calls ran on the hot path.
    expect(visitAssessment.analyzeVisit).not.toHaveBeenCalled();
    expect(lawnAssessment.analyzePhoto).not.toHaveBeenCalled();
    expect(lawnIntel.assessPhotoQuality).not.toHaveBeenCalled();

    // Run row records tech_scored provenance cleanly with no unavailable_reason.
    expect(insertedRuns).toHaveLength(1);
    expect(insertedRuns[0].status).toBe('tech_scored');
    expect(insertedRuns[0].unavailable_reason).toBeNull();
    expect(JSON.parse(insertedRuns[0].reconciliation)).toMatchObject({ score_source: 'tech' });

    // Background lighting tagger scheduled on the new run.
    expect(lightingTagger.scheduleVisitPhotoLighting).toHaveBeenCalledTimes(1);
    expect(lightingTagger.scheduleVisitPhotoLighting).toHaveBeenCalledWith(expect.objectContaining({
      runId: 'run-tech-1',
      zones: ['front'],
    }));
  });

  test('default mode still calls visit AI analysis (office panel compatibility)', async () => {
    visitAssessment.analyzeVisit.mockResolvedValue({
      status: 'complete',
      reason: null,
      provider: 'gemini',
      model: 'gemini-3-flash',
      fallbackUsed: false,
      failures: [],
      usage: {},
      raw: {},
      latencyMs: 120,
      promptVersion: 'lawn-visit-v1',
      contextHash: 'hash-ai',
      photoQuality: [{ photo: 1, quality: 'adequate', lighting: 'full_sun', hard_shadows: 'no', issue: 'none' }],
      findings: [],
      severities: {
        turf_density: 'moderate',
        weed_pressure: 'none',
        color_vigor: 'healthy',
        stress_damage: 'none',
        fungal_disease: 'none',
        thatch: 'none',
      },
      scores: { turf_density: 80, weed_suppression: 90, color_health: 80, stress_damage: 85 },
      grassType: null,
      observations: 'Lawn looks uniform.',
      scoreScale: 2,
    });

    const res = await postAssess({
      customerId: 'cust-1',
      serviceId: 'svc-1',
      photos: [{ data: 'cGhvdG8=', mimeType: 'image/jpeg', zone: 'front' }],
    });

    expect(res.body.error).toBeUndefined();
    expect(res.status).toBe(200);
    expect(res.body.scoringMode).toBe('ai');
    expect(res.body.aiAvailable).toBe(true);
    expect(visitAssessment.analyzeVisit).toHaveBeenCalledTimes(1);
    expect(lightingTagger.scheduleVisitPhotoLighting).not.toHaveBeenCalled();
  });
});

describe('Option 1 confirm provenance on tech_scored runs', () => {
  test('confirmScores confirms all 4 tech entries with calibrationEligible: false', () => {
    const decision = visitScores.confirmScores(
      { id: 'la-tech-1', score_scale: 2, adjusted_scores: {}, confirmed_by_tech: false },
      { id: 'run-tech-1', status: 'tech_scored', scores_adjusted: null, reconciliation: JSON.stringify({ score_source: 'tech' }) },
      { turf_density: 80, weed_suppression: 75, color_health: 80, stress_damage: 80 },
      { scoreValue: (v) => (v == null ? null : Number(v)), calculateOverallScore: (s) => Math.round((s.turf_density + s.weed_suppression + s.color_health + s.stress_damage) / 4) },
    );

    expect(decision.confirmed).toBe(true);
    expect(decision.calibrationEligible).toBe(false);
    expect(decision.finalScores).toMatchObject({
      turf_density: 80,
      weed_suppression: 75,
      color_health: 80,
      stress_damage: 80,
    });
    expect(decision.finalScores.fungus_control).toBeGreaterThanOrEqual(80);
    expect(decision.finalScores.thatch_level).toBeGreaterThanOrEqual(80);
  });

  test('confirmRun preserves score_source: tech in reconciliation.confirmation', async () => {
    const trx = (table) => {
      if (table === 'lawn_assessments') {
        const row = {
          id: 'la-confirm-1',
          customer_id: 'cust-1',
          service_id: 'svc-1',
          score_scale: 2,
          confirmed_by_tech: false,
          adjusted_scores: {},
        };
        let isBaselineLookup = false;
        const q = {
          where: (arg) => { if (arg && 'is_baseline' in arg) isBaselineLookup = true; return q; },
          whereNot: () => q,
          first: async () => (isBaselineLookup ? null : row),
          forUpdate: () => q,
          update: (payload) => ({
            returning: async () => [{ ...row, ...payload }],
          }),
        };
        return q;
      }
      if (table === 'lawn_assessment_runs') {
        const runRow = {
          id: 'run-tech-1',
          assessment_id: 'la-confirm-1',
          status: 'tech_scored',
          scores_adjusted: null,
          reconciliation: JSON.stringify({ score_source: 'tech', published_observations: null }),
        };
        const q = {
          where: () => q,
          first: async () => runRow,
          forUpdate: () => q,
          update: (payload) => {
            updatedRuns.push(payload);
            return { returning: async () => [{ ...runRow, ...payload }] };
          },
        };
        return q;
      }
      if (table === 'lawn_assessment_photos') {
        const q = { where: () => q, update: async () => 1 };
        return q;
      }
      return makeChain(table);
    };
    trx.raw = mockDb.raw;
    trx.fn = mockDb.fn;
    trx.transaction = async (fn) => fn(trx);

    await visitRuns.confirmRun({
      assessmentId: 'la-confirm-1',
      adjustedScores: { turf_density: 80, weed_suppression: 65, color_health: 80, stress_damage: 75 },
      technicianId: 'tech-1',
      scoreValue: (v) => (v == null ? null : Number(v)),
      calculateOverallScore: (s) => Math.round((s.turf_density + s.weed_suppression + s.color_health + s.stress_damage) / 4),
    }, trx);

    expect(updatedRuns.length).toBeGreaterThanOrEqual(1);
    const savedRec = JSON.parse(updatedRuns[0].reconciliation);
    expect(savedRec.score_source).toBe('tech');
    expect(savedRec.confirmation).toMatchObject({
      score_source: 'tech',
      calibration_eligible: false,
      final_scores: expect.objectContaining({
        turf_density: 80,
        weed_suppression: 65,
        color_health: 80,
        stress_damage: 75,
      }),
    });
  });
});

describe('background lighting tagger', () => {
  test('normalizes valid lighting JSON, persists photo_quality on run row, and syncs photo quality rows', async () => {
    const dispatch = jest.fn(async () => ({
      ok: true,
      json: {
        photo_quality: [
          { photo: 2, quality: 'poor', lighting: 'mixed_sun_shade', hard_shadows: 'yes', issue: 'blurred' },
          { photo: 1, quality: 'adequate', lighting: 'full_sun', hard_shadows: 'no', issue: 'none' },
        ],
      },
    }));

    const out = await lightingTagger.tagVisitPhotoLighting(
      {
        runId: 'run-tech-1',
        photos: [{ data: 'YQ==', mimeType: 'image/jpeg' }, { data: 'Yg==' }],
        photoIds: ['photo-1', 'photo-2'],
        zones: ['front', 'back'],
      },
      { knex: mockDb, dispatch },
    );

    expect(out.ok).toBe(true);
    expect(out.rows).toEqual([
      { photo: 1, quality: 'adequate', lighting: 'full_sun', hard_shadows: 'no', issue: 'none' },
      { photo: 2, quality: 'poor', lighting: 'mixed_sun_shade', hard_shadows: 'yes', issue: 'blurred' },
    ]);
    expect(updatedRuns).toHaveLength(1);
    expect(JSON.parse(updatedRuns[0].payload.photo_quality)).toEqual(out.rows);
    expect(updatedPhotos).toEqual([
      {
        whereObj: { id: 'photo-1' },
        payload: {
          quality_score: 80,
          quality_gate_passed: true,
          quality_issues: '[]',
          customer_visible: true,
        },
      },
      {
        whereObj: { id: 'photo-2' },
        payload: {
          quality_score: 20,
          quality_gate_passed: false,
          quality_issues: '["blurred"]',
          customer_visible: false,
          is_best_photo: false,
        },
      },
    ]);
    expect(dispatch.mock.calls[0][1].laneId).toBe('lawn_visit_assessment');
    expect(dispatch.mock.calls[0][1].promptVersion).toBe(lightingTagger.LIGHTING_PROMPT_VERSION);
  });

  test('legacy tech-only assessment skips calibration recording when GATE_LAWN_VISIT_ASSESSMENT is off', async () => {
    mockGates = { GATE_LAWN_VISIT_ASSESSMENT: false, GATE_LAWN_SHOT_LIST: true, GATE_LAWN_SCORE_SCALE_V2: true };
    const res = await postAssess({
      customerId: 'cust-1',
      serviceId: 'svc-1',
      scoringMode: 'tech',
      photos: [{ data: 'cGhvdG8=', mimeType: 'image/jpeg', zone: 'front' }],
    });
    expect(res.status).toBe(200);
    expect(res.body.scoringMode).toBe('tech');
    expect(res.body.displayScores.score_source).toBe('tech');
    expect(res.body.displayScores.turf_density).toBeNull();
    expect(lightingTagger.scheduleVisitPhotoLighting).toHaveBeenCalledWith(expect.objectContaining({
      runId: null,
      photoIds: expect.any(Array),
    }));

    // Background photo quality sync still updates stored photo rows even without a runId.
    const legacySync = await lightingTagger.tagVisitPhotoLighting(
      {
        runId: null,
        photos: [{ data: 'YQ==' }],
        photoIds: ['photo-legacy-1'],
      },
      {
        knex: mockDb,
        dispatch: jest.fn(async () => ({
          ok: true,
          json: { photo_quality: [{ photo: 1, quality: 'poor', lighting: 'full_sun', hard_shadows: 'no', issue: 'dark' }] },
        })),
      },
    );
    expect(legacySync.ok).toBe(true);
    expect(updatedPhotos).toContainEqual({
      whereObj: { id: 'photo-legacy-1' },
      payload: expect.objectContaining({ customer_visible: false, quality_gate_passed: false, quality_score: 20 }),
    });

    // Confirming that legacy tech row must not call recordTechCalibration.
    const app = express();
    app.use(express.json());
    app.use('/api/admin/lawn-assessment', router);
    const server = app.listen(0);
    try {
      const confirmRes = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/lawn-assessment/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assessmentId: 'la-legacy-tech',
          adjustedScores: { turf_density: 80, weed_suppression: 75, color_health: 80, stress_damage: 80 },
        }),
      });
      expect(confirmRes.status).toBe(200);
      await new Promise((resolve) => setImmediate(resolve));
      expect(lawnIntel.recordTechCalibration).not.toHaveBeenCalled();
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('fails cleanly when provider fails or returns mismatched rows', async () => {
    expect(lightingTagger.normalizeLightingRows({ photo_quality: [{ photo: 1, quality: 'adequate', lighting: 'invalid', hard_shadows: 'no', issue: 'none' }] }, 1)).toBeNull();
    const out = await lightingTagger.tagVisitPhotoLighting(
      { runId: 'run-tech-1', photos: [{ data: 'YQ==' }] },
      { knex: mockDb, dispatch: jest.fn(async () => ({ ok: false, reason: 'timeout' })) },
    );
    expect(out).toEqual({ ok: false, reason: 'timeout' });
    expect(updatedRuns).toHaveLength(0);
    expect(updatedPhotos).toHaveLength(0);
  });

  test('confirmRun passes autoResetPreTechBaseline=true for tech-scored runs and false for AI runs when propertyHistoryEnabled=true', async () => {
    const lawnAssessmentMod = require('../services/lawn-assessment');
    const spy = jest.spyOn(lawnAssessmentMod, 'installConfirmedBaseline').mockImplementation(async ({ assessmentId, updateData }) => ({
      id: assessmentId,
      customer_id: 'cust-1',
      ...updateData,
      confirmed_by_tech: true,
      is_baseline: true,
    }));
    const commonArgs = {
      assessmentId: 'la-confirm-1',
      adjustedScores: { turf_density: 68, weed_suppression: 68, color_health: 68, stress_damage: 68 },
      review: {},
      technicianId: 'tech-1',
      propertyHistoryEnabled: true,
      scoreValue: (v) => Number(v),
      calculateOverallScore: () => 68,
    };
    try {
      // 1. Tech-scored run -> autoResetPreTechBaseline: true
      insertedRuns.push({
        id: 'run-tech-auto',
        assessment_id: 'la-confirm-1',
        status: 'tech_scored',
        reconciliation: JSON.stringify({ score_source: 'tech' }),
        scores_raw: JSON.stringify({}),
        findings: JSON.stringify([]),
      });
      await visitRuns.confirmRun(commonArgs, mockDb);
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ assessmentId: 'la-confirm-1', autoResetPreTechBaseline: true }),
        expect.anything(),
      );

      // 2. AI-scored run -> autoResetPreTechBaseline: false
      spy.mockClear();
      updatedRuns.length = 0;
      insertedRuns.length = 0;
      insertedRuns.push({
        id: 'run-ai-auto',
        assessment_id: 'la-confirm-1',
        status: 'complete',
        reconciliation: JSON.stringify({}),
        scores_raw: JSON.stringify({ turf_density: 85, weed_suppression: 90, color_health: 84, stress_damage: 85 }),
        scores_adjusted: JSON.stringify({ turf_density: 85, weed_suppression: 90, color_health: 84, stress_damage: 85 }),
        findings: JSON.stringify([]),
      });
      await visitRuns.confirmRun(commonArgs, mockDb);
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ assessmentId: 'la-confirm-1', autoResetPreTechBaseline: false }),
        expect.anything(),
      );
    } finally {
      spy.mockRestore();
    }
  });
});
