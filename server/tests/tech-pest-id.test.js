const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');

jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.technicianId = 'tech-uuid-1';
    req.adminUser = { id: 'tech-uuid-1', role: 'technician' };
    next();
  },
  requireTechOrAdmin: (_req, _res, next) => next(),
}));

jest.mock('../services/pest-identification', () => ({
  identifyPest: jest.fn(),
  buildPestReportContract: jest.fn(),
}));

jest.mock('sharp', () => jest.fn(() => ({
  rotate: jest.fn().mockReturnThis(),
  jpeg: jest.fn().mockReturnThis(),
  toBuffer: jest.fn().mockResolvedValue(Buffer.from('jpeg-bytes')),
})));

const sharp = require('sharp');
const { identifyPest, buildPestReportContract } = require('../services/pest-identification');
const techPestIdRouter = require('../routes/tech-pest-id');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/tech/pest-id', techPestIdRouter);
  return app;
}

async function postJson(app, urlPath, body) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('/api/tech/pest-id', () => {
  const origGate = process.env.GATE_TECH_FIELD_PHOTO_ID;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.GATE_TECH_FIELD_PHOTO_ID;
  });

  afterAll(() => {
    if (origGate === undefined) delete process.env.GATE_TECH_FIELD_PHOTO_ID;
    else process.env.GATE_TECH_FIELD_PHOTO_ID = origGate;
  });

  test('returns 404 with zero vision calls while GATE_TECH_FIELD_PHOTO_ID is dark', async () => {
    const res = await postJson(buildApp(), '/api/tech/pest-id', {
      photos: [{ data: 'ZmFrZQ==', mimeType: 'image/jpeg' }],
    });
    expect(res.status).toBe(404);
    expect(res.body.enabled).toBe(false);
    expect(identifyPest).not.toHaveBeenCalled();
  });

  test('validates photo payload when gate is on', async () => {
    process.env.GATE_TECH_FIELD_PHOTO_ID = 'true';
    const empty = await postJson(buildApp(), '/api/tech/pest-id', { photos: [] });
    expect(empty.status).toBe(400);

    const badMime = await postJson(buildApp(), '/api/tech/pest-id', {
      photos: [{ data: 'ZmFrZQ==', mimeType: 'application/pdf' }],
    });
    expect(badMime.status).toBe(400);
  });

  test('returns matched pest contract and termite Inspection confirms guidance when gate is on', async () => {
    process.env.GATE_TECH_FIELD_PHOTO_ID = 'true';
    identifyPest.mockResolvedValue({ ok: true });
    buildPestReportContract.mockReturnValue({
      identification: { slug: 'subterranean_termite', label: 'Subterranean Termite', category: 'termite', confidence: 'high' },
      safety: { structural_threat: true },
      urgency: 'high',
      service: { line: 'termite', key: 'termite', label: 'Termite Inspection', inspection_required: true },
      observations: ['Straight antennae and equal-length wings'],
      distinguishing_features: ['Broad waist'],
      alternate_slugs: [],
    });

    const res = await postJson(buildApp(), '/api/tech/pest-id', {
      photos: [{ data: 'ZmFrZQ==', mimeType: 'image/jpeg' }],
    });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.identification.label).toBe('Subterranean Termite');
    expect(res.body.fieldGuidance).toContain('Inspection confirms');
  });

  test('transcodes HEIC photos to JPEG before calling identifyPest and returns 400 on unreadable HEIC', async () => {
    process.env.GATE_TECH_FIELD_PHOTO_ID = 'true';
    identifyPest.mockResolvedValue({ ok: true });
    buildPestReportContract.mockReturnValue({
      identification: { slug: null, label: null, category: 'insect', confidence: 'low' },
      safety: {},
      urgency: 'moderate',
      service: { line: 'pest', key: null, label: 'Pest Consultation', inspection_required: true },
      observations: [],
      distinguishing_features: [],
      alternate_slugs: ['subterranean_termite'],
    });

    const ok = await postJson(buildApp(), '/api/tech/pest-id', {
      photos: [{ data: Buffer.from('heic-bytes').toString('base64'), mimeType: 'image/heic' }],
    });
    expect(ok.status).toBe(200);
    expect(sharp).toHaveBeenCalled();
    expect(identifyPest).toHaveBeenCalledWith([{ mimeType: 'image/jpeg', data: Buffer.from('jpeg-bytes').toString('base64') }]);
    expect(ok.body.fieldGuidance).toContain('Inspection confirms');

    sharp.mockImplementationOnce(() => ({
      rotate: jest.fn().mockReturnThis(),
      jpeg: jest.fn().mockReturnThis(),
      toBuffer: jest.fn().mockRejectedValue(new Error('bad heic')),
    }));
    const bad = await postJson(buildApp(), '/api/tech/pest-id', {
      photos: [{ data: 'not-valid', mimeType: 'image/heic' }],
    });
    expect(bad.status).toBe(400);
  });

  test('admin-intelligence-bar defaults tech context to WORKHORSE (Sonnet) and enforces GATE_TECH_FIELD_COACH', () => {
    const src = fs.readFileSync(path.join(__dirname, '../routes/admin-intelligence-bar.js'), 'utf8');
    expect(src).toContain('process.env.INTELLIGENCE_BAR_TECH_MODEL || MODELS.WORKHORSE');
    expect(src).not.toContain('process.env.INTELLIGENCE_BAR_TECH_MODEL || MODELS.FLAGSHIP');
    expect(src).toContain('techFieldCoachLive()');
  });
});
