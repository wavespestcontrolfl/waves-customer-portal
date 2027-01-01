'use strict';

/**
 * Guard: POST /api/admin/lawn-assessment/assess preserves uploaded photos
 * even when AI analysis times out or throws an unexpected runtime error.
 * Zero extra paid AI retries may be triggered.
 */
const express = require('express');

const insertedAssessments = [];
const insertedRuns = [];
const insertedPhotos = [];
const uploadedS3Keys = [];

jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.technicianId = 'tech-1'; req.admin = { id: 'tech-1', role: 'technician' }; next(); },
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
  getAssignedTechnicianId: (req) => req.technicianId || 'tech-1',
}));

jest.mock('../services/technician-visit-scope', () => ({
  isTechnicianRequest: () => false,
  technicianServicesCustomer: jest.fn(async () => true),
  technicianCurrentVisitFilter: jest.fn((_req, q) => q),
  TECH_DEAD_ASSIGNMENT_STATUSES: ['cancelled', 'canceled', 'rescheduled', 'skipped', 'no_show'],
}));

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

jest.mock('../config', () => ({
  s3: { bucket: 'test-bucket', region: 'us-east-1', accessKeyId: 'k', secretAccessKey: 's' },
}));

jest.mock('../services/photos', () => ({
  getUploadUrl: jest.fn(async (assessmentId, prefix, ext) => ({ key: `assessments/${assessmentId}/${prefix}.${ext}` })),
  putPhotoBuffer: jest.fn(async (key) => { uploadedS3Keys.push(key); }),
}));

jest.mock('../services/llm/call', () => ({
  dispatchWithFallback: jest.fn(),
}));

jest.mock('../services/lawn-photo-progression', () => ({
  loadLastVisitComparisonImagesForVisit: jest.fn(async () => []),
}));

jest.mock('../services/lawn-last-visit-scores', () => ({
  lastVisitScores: jest.fn(async () => null),
}));

jest.mock('../services/customer-pricing-ai', () => ({
  withTurfProfileFence: jest.fn((knex, _id, work) => knex.transaction(work)),
}));

jest.mock('../services/lawn-photo-light-match', () => ({
  sanitizeCaptureExif: jest.fn(() => null),
  resolveTakenAt: jest.fn(() => new Date('2026-12-21T12:00:00Z')),
  isOverviewLightMatchZone: jest.fn(() => false),
  lightMatchAssessPhoto: jest.fn(async () => {}),
}));

jest.mock('../services/lawn-visit-lighting-tagger', () => ({
  scheduleVisitPhotoLighting: jest.fn(),
}));

jest.mock('../services/lawn-assessment', () => {
  const actual = jest.requireActual('../services/lawn-assessment');
  return {
    ...actual,
    assessInsertFields: jest.fn(async () => ({})),
    lockCustomerBaseline: jest.fn(async () => {}),
  };
});

jest.mock('../models/db', () => {
  const makeQuery = (table) => {
    let isCount = false;
    const builder = {
      where() { return builder; },
      andWhere() { return builder; },
      orWhere() { return builder; },
      whereIn() { return builder; },
      whereNot() { return builder; },
      whereNotNull() { return builder; },
      whereNull() { return builder; },
      whereRaw() { return builder; },
      leftJoin() { return builder; },
      join() { return builder; },
      innerJoin() { return builder; },
      modify() { return builder; },
      orderBy() { return builder; },
      orderByRaw() { return builder; },
      limit() { return builder; },
      forUpdate() { return builder; },
      pluck() { return Promise.resolve([]); },
      select() { return Promise.resolve([]); },
      first() {
        if (isCount) return Promise.resolve({ count: '0' });
        if (table === 'scheduled_services') {
          return Promise.resolve({ id: 'svc-1', customer_id: 'cust-1', scheduled_date: '2026-12-21', service_type: 'Lawn Care' });
        }
        if (table === 'customers') return Promise.resolve({ id: 'cust-1', lawn_type: 'st_augustine' });
        return Promise.resolve(null);
      },
      count() { isCount = true; return builder; },
      insert(row) {
        if (table === 'lawn_assessments') {
          const saved = { id: `assess-${insertedAssessments.length + 1}`, ...row };
          insertedAssessments.push(saved);
          return { returning: () => Promise.resolve([saved]) };
        }
        if (table === 'lawn_assessment_runs') {
          const saved = { id: `run-${insertedRuns.length + 1}`, ...row };
          insertedRuns.push(saved);
          return { returning: () => Promise.resolve([saved]) };
        }
        if (table === 'lawn_assessment_photos') {
          const saved = { id: `photo-${insertedPhotos.length + 1}`, ...row };
          insertedPhotos.push(saved);
          return { returning: () => Promise.resolve([saved]) };
        }
        return { returning: () => Promise.resolve([{ id: 'row-1', ...row }]) };
      },
      update(patch) {
        if (table === 'lawn_assessment_runs' && insertedRuns[0]) Object.assign(insertedRuns[0], patch);
        const p = Promise.resolve(1);
        p.returning = () => Promise.resolve(insertedRuns.length ? [{ ...insertedRuns[0] }] : []);
        return p;
      },
      then(resolve, reject) { return Promise.resolve([]).then(resolve, reject); },
    };
    return builder;
  };
  const db = (table) => makeQuery(table);
  db.fn = { now: () => new Date().toISOString() };
  db.raw = jest.fn(async () => ({ rows: [] }));
  db.schema = { hasColumn: jest.fn(async () => false), hasTable: jest.fn(async () => true) };
  db.transaction = async (work) => work(db);
  return db;
});

const { dispatchWithFallback } = require('../services/llm/call');
const router = require('../routes/admin-lawn-assessment');

function postAssess(body) {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/admin/lawn-assessment', router);
  app.use((err, _req, res, _next) => res.status(err.statusCode || err.status || 500).json({ error: err.message }));
  const server = app.listen(0);
  return fetch(`http://127.0.0.1:${server.address().port}/api/admin/lawn-assessment/assess`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
    .then(async (res) => ({ status: res.status, body: await res.json() }))
    .finally(() => new Promise((resolve) => server.close(resolve)));
}

describe('POST /api/admin/lawn-assessment/assess photo preservation on AI failure', () => {
  const savedEnv = {};

  beforeEach(() => {
    jest.clearAllMocks();
    insertedAssessments.length = 0;
    insertedRuns.length = 0;
    insertedPhotos.length = 0;
    uploadedS3Keys.length = 0;
    for (const k of ['GATE_LAWN_VISIT_ASSESSMENT', 'GATE_LAWN_SHOT_LIST', 'GATE_LAWN_ASSESSMENT_REFEREE']) {
      savedEnv[k] = process.env[k];
    }
    process.env.GATE_LAWN_VISIT_ASSESSMENT = 'true';
    process.env.GATE_LAWN_SHOT_LIST = 'true';
    process.env.GATE_LAWN_ASSESSMENT_REFEREE = 'false';
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test('saves assessment, uploads S3 photos, and stores photo rows when AI times out (zero extra retries)', async () => {
    dispatchWithFallback.mockResolvedValue({ ok: false, reason: 'timeout', failures: [{ provider: 'gemini', error: 'timeout' }] });

    const res = await postAssess({
      customerId: 'cust-1',
      serviceId: 'svc-1',
      photos: [
        { data: 'cGhvdG8x', mimeType: 'image/jpeg', zone: 'front' },
        { data: 'cGhvdG8y', mimeType: 'image/jpeg', zone: 'close_up' },
      ],
    });

    expect(res.body.error).toBeUndefined();
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.aiAvailable).toBe(false);
    expect(res.body.photosStored).toBe(2);
    expect(insertedAssessments).toHaveLength(1);
    expect(insertedPhotos).toHaveLength(2);
    expect(uploadedS3Keys).toHaveLength(2);
    expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
  });

  test('saves assessment and preserves all uploaded photos when AI provider unexpectedly throws', async () => {
    dispatchWithFallback.mockRejectedValue(new Error('ECONNRESET socket hang up'));

    const res = await postAssess({
      customerId: 'cust-1',
      serviceId: 'svc-1',
      photos: [
        { data: 'cGhvdG8x', mimeType: 'image/jpeg', zone: 'front' },
        { data: 'cGhvdG8y', mimeType: 'image/jpeg', zone: 'trouble' },
      ],
    });

    expect(res.body.error).toBeUndefined();
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.aiAvailable).toBe(false);
    expect(res.body.photosStored).toBe(2);
    expect(insertedAssessments).toHaveLength(1);
    expect(insertedPhotos).toHaveLength(2);
    expect(uploadedS3Keys).toHaveLength(2);
    expect(insertedRuns).toHaveLength(1);
    expect(insertedRuns[0].status).toBe('unavailable');
    expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
  });

  test('the files go to storage three at a time; each row keeps its own file and its place, and a file that fails leaves its row pending', async () => {
    dispatchWithFallback.mockResolvedValue({ ok: false, reason: 'timeout', failures: [] });
    const { putPhotoBuffer } = require('../services/photos');
    const contents = {};
    let underWay = 0;
    let most = 0;
    putPhotoBuffer.mockImplementation(async (key, buffer) => {
      underWay += 1;
      most = Math.max(most, underWay);
      const index = Number(key.match(/lawn_(\d)/)[1]);
      await new Promise((resolve) => { setTimeout(resolve, (6 - index) * 10); }); // the first file is the slowest
      underWay -= 1;
      if (index === 1) throw new Error('storage unavailable');
      contents[key] = buffer.toString();
    });
    try {
      const res = await postAssess({
        customerId: 'cust-1',
        serviceId: 'svc-1',
        photos: [0, 1, 2, 3, 4].map((n) => ({ data: Buffer.from(`photo ${n}`).toString('base64'), mimeType: n === 3 ? 'image/png' : 'image/jpeg' })),
      });
      expect(res.body).toMatchObject({ success: true, photosStored: 5, photoIds: [0, 1, 2, 3, 4].map((index) => ({ id: `photo-${index + 1}`, index })) });
    } finally {
      putPhotoBuffer.mockImplementation(async (key) => { uploadedS3Keys.push(key); });
    }
    expect(most).toBe(3);
    expect(insertedPhotos.map((row) => row.photo_order)).toEqual([0, 1, 2, 3, 4]);
    expect(insertedPhotos.map((row) => contents[row.s3_key] || row.s3_key.split('/')[0])).toEqual(['photo 0', 'pending', 'photo 2', 'photo 3', 'photo 4']);
    expect(insertedPhotos[3].s3_key).toMatch(/lawn_3\.png$/);
  });

  test('still rejects empty/invalid photo payloads with 400 rather than swallowing validation errors', async () => {
    const res = await postAssess({ customerId: 'cust-1', serviceId: 'svc-1', photos: [] });
    expect(res.status).toBe(400);
    expect(insertedAssessments).toHaveLength(0);
    expect(insertedPhotos).toHaveLength(0);
  });
});
