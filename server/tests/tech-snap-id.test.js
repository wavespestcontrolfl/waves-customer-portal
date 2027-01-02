const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');

let mockCurrentUserId = 'tech-uuid-1';

let mockStaff = { role: 'technician' };
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.technicianId = mockCurrentUserId;
    req.technician = { id: mockCurrentUserId, role: mockStaff.role, email: mockStaff.email };
    req.techRole = mockStaff.role;
    next();
  },
  requireTechOrAdmin: (_req, _res, next) => next(),
}));

jest.mock('../services/llm/call', () => ({
  dispatchWithFallback: jest.fn(),
}));

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const config = require('../config');
const MODELS = require('../config/models');
const featureGates = require('../config/feature-gates');
const { dispatchWithFallback } = require('../services/llm/call');
const logger = require('../services/logger');
const {
  SNAP_ID_MODES,
  SNAP_ID_MODE_LIST,
  PROTOCOL_KEYS,
  MAX_IMAGE_BYTES,
  validateSnapImage,
  lookupWavesProtocol,
  buildProtocolDigest,
  analyzeSnapId,
} = require('../services/tech-snap-id');
const techSnapIdRouter = require('../routes/tech-snap-id');

// Minimal valid image byte fixtures matching each format's magic signature.
const JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]).toString('base64');
const PNG_B64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]).toString('base64');
const WEBP_B64 = Buffer.concat([
  Buffer.from('RIFF', 'latin1'),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP', 'latin1'),
  Buffer.from('VP8 ', 'latin1'),
]).toString('base64');

function buildApp() {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/tech/snap-id', techSnapIdRouter);
  return app;
}

async function requestJson(app, method, urlPath, body, extraHeaders = {}) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const headers = {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...extraHeaders,
    };
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method,
      headers: Object.keys(headers).length ? headers : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return {
      status: res.status,
      headers: res.headers,
      body: await res.json(),
    };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function bearerForTech(technicianId) {
  const secret = config.jwt.secret || 'test-snap-id-jwt-secret';
  config.jwt.secret = secret;
  const token = jwt.sign({ technicianId, type: 'access', tokenVersion: 1 }, secret, { expiresIn: '1h' });
  return { authorization: `Bearer ${token}` };
}

describe('tech-snap-id — model policy & gate export', () => {
  test('TEXT_POLICIES.techSnapId uses Gemini vision primary and Claude VISION fallback', () => {
    expect(MODELS.TEXT_POLICIES.techSnapId).toBeDefined();
    expect(MODELS.TEXT_POLICIES.techSnapId.name).toBe('techSnapId');
    expect(MODELS.TEXT_POLICIES.techSnapId.primary).toEqual({
      provider: MODELS.PROVIDER.GEMINI,
      model: process.env.GEMINI_VISION_MODEL || MODELS.GEMINI_VISION_BEST,
    });
    expect(MODELS.TEXT_POLICIES.techSnapId.fallback).toEqual({
      provider: MODELS.PROVIDER.ANTHROPIC,
      model: MODELS.VISION,
    });
  });

  test('feature-gates exports techSnapIdLive strictly reading GATE_TECH_SNAP_ID === true', () => {
    const saved = process.env.GATE_TECH_SNAP_ID;
    try {
      delete process.env.GATE_TECH_SNAP_ID;
      expect(typeof featureGates.techSnapIdLive).toBe('function');
      expect(featureGates.techSnapIdLive()).toBe(false);
      process.env.GATE_TECH_SNAP_ID = '1';
      expect(featureGates.techSnapIdLive()).toBe(false);
      process.env.GATE_TECH_SNAP_ID = 'true';
      expect(featureGates.techSnapIdLive()).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.GATE_TECH_SNAP_ID;
      else process.env.GATE_TECH_SNAP_ID = saved;
    }
  });
});

describe('tech-snap-id — image validation', () => {
  test('accepts valid JPEG, PNG, and WebP magic bytes', () => {
    expect(validateSnapImage({ data: JPEG_B64, mediaType: 'image/jpeg' }).ok).toBe(true);
    expect(validateSnapImage({ data: PNG_B64, mediaType: 'image/png' }).ok).toBe(true);
    expect(validateSnapImage({ data: WEBP_B64, mediaType: 'image/webp' }).ok).toBe(true);
  });

  test('rejects GIF, SVG, HEIC, and unsupported MIME types', () => {
    const gifB64 = Buffer.from('GIF89a1234', 'latin1').toString('base64');
    const svgB64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString('base64');
    expect(validateSnapImage({ data: gifB64, mediaType: 'image/gif' }).ok).toBe(false);
    expect(validateSnapImage({ data: svgB64, mediaType: 'image/svg+xml' }).ok).toBe(false);
    expect(validateSnapImage({ data: JPEG_B64, mediaType: 'image/heic' }).ok).toBe(false);
    expect(validateSnapImage({ data: JPEG_B64, mediaType: 'application/pdf' }).ok).toBe(false);
  });

  test('rejects mismatched or forged magic bytes', () => {
    expect(validateSnapImage({ data: PNG_B64, mediaType: 'image/jpeg' }).ok).toBe(false);
    expect(validateSnapImage({ data: JPEG_B64, mediaType: 'image/png' }).ok).toBe(false);
    const waveB64 = Buffer.from('RIFF1234WAVEfmt ', 'latin1').toString('base64');
    expect(validateSnapImage({ data: waveB64, mediaType: 'image/webp' }).ok).toBe(false);
    const textB64 = Buffer.from('not an image at all').toString('base64');
    expect(validateSnapImage({ data: textB64, mediaType: 'image/jpeg' }).ok).toBe(false);
  });

  test('rejects missing, non-base64, data-URL-prefixed, and oversized (>4 MB) payloads', () => {
    expect(validateSnapImage(null).ok).toBe(false);
    expect(validateSnapImage({ data: '', mediaType: 'image/jpeg' }).ok).toBe(false);
    expect(validateSnapImage({ data: 'not!base64!', mediaType: 'image/jpeg' }).ok).toBe(false);
    expect(validateSnapImage({ data: `data:image/jpeg;base64,${JPEG_B64}`, mediaType: 'image/jpeg' }).ok).toBe(false);

    const oversized = Buffer.alloc(MAX_IMAGE_BYTES + 10);
    oversized[0] = 0xff;
    oversized[1] = 0xd8;
    oversized[2] = 0xff;
    expect(validateSnapImage({ data: oversized.toString('base64'), mediaType: 'image/jpeg' }).ok).toBe(false);
  });
});

describe('tech-snap-id — deterministic protocols.json grounding', () => {
  test('buildProtocolDigest covers all 10 live Waves protocol keys', () => {
    const digest = buildProtocolDigest();
    for (const key of PROTOCOL_KEYS) {
      expect(digest).toContain(key);
    }
  });

  test('lookupWavesProtocol loads real protocol entries deterministically and requires identified grass type for lawn', () => {
    for (const key of PROTOCOL_KEYS) {
      const proto = key === 'lawn' ? lookupWavesProtocol(key, 'st_augustine') : lookupWavesProtocol(key);
      expect(proto).not.toBeNull();
      expect(proto.key).toBe(key);
      expect(proto.title).toBeTruthy();
      expect(Array.isArray(proto.notes)).toBe(true);
      expect(Array.isArray(proto.safetyRules)).toBe(true);
      expect(Array.isArray(proto.approvedProducts)).toBe(true);
      expect(proto.labelReminder).toMatch(/physical product label/i);
    }

    // Lawn MUST NOT silently default to St. Augustine when grass type is missing or unsupported.
    expect(lookupWavesProtocol('lawn')).toBeNull();
    expect(lookupWavesProtocol('lawn', null)).toBeNull();
    expect(lookupWavesProtocol('lawn', '')).toBeNull();
    expect(lookupWavesProtocol('lawn', 'tall_fescue')).toBeNull();

    const pest = lookupWavesProtocol('pest');
    const pestNames = pest.approvedProducts.map((p) => p.name);
    expect(pestNames).toEqual(expect.arrayContaining(['LESCO Crosscheck Plus', 'Navigator SC', 'Atticus Antapex WSG']));
    const crosscheck = pest.approvedProducts.find((p) => p.name === 'LESCO Crosscheck Plus');
    expect(crosscheck.rate).toBe('0.625 fl oz/gal');
    expect(crosscheck.sprayVolume).toMatch(/1,000 sq ft/i);
    expect(crosscheck.epa).toBe('10404-120');

    const navigator = pest.approvedProducts.find((p) => p.name === 'Navigator SC');
    expect(navigator.sprayVolume).toMatch(/2 qt per 160 linear ft/i);

    const mosquito = lookupWavesProtocol('mosquito');
    const polyzone = mosquito.approvedProducts.find((p) => p.name === 'Adjourn SC');
    expect(polyzone.rate).toBe('1.1 fl oz/gal');
    expect(polyzone.sprayVolume).toMatch(/1 gal per 1,500 sq ft/i);

    const roach = lookupWavesProtocol('cockroach');
    expect(roach.approvedProducts.map((p) => p.name)).toContain('Advion Evolution Cockroach Gel Bait');
    const roachTekko = roach.approvedProducts.find((p) => p.name === 'Tekko Pro IGR');
    expect(roachTekko).toBeDefined();
    expect(roachTekko.limit).toMatch(/Do not wet carpet; keep off electrical parts/i);
    expect(roach.safetyRules.length).toBeGreaterThan(0);

    const bedBug = lookupWavesProtocol('bed_bug');
    // Crossfire is the only spray, and dust stays off the mattress (owner 2026-12-28).
    expect(bedBug.approvedProducts.map((p) => p.name)).toEqual(['MGK Crossfire Bed Bug Concentrate', 'CimeXa Insecticide Dust']);
    expect(bedBug.safetyRules.join(' ')).toMatch(/never on (a|the) mattress/i);

    const rodent = lookupWavesProtocol('rodent');
    expect(rodent.approvedProducts.length).toBeGreaterThan(0);
    const contrac = rodent.approvedProducts.find((p) => p.name === 'Contrac Blox');
    expect(contrac).toBeDefined();
    expect(contrac.limit).toMatch(/Commercial sites only/i);
    expect(contrac.where).toMatch(/Commercial sites only/i);
    const tomcat = rodent.approvedProducts.find((p) => p.name === 'Tomcat Bait Chunx with Bromethalin');
    expect(tomcat).toBeDefined();
    expect(tomcat.where).toMatch(/Outdoors at a home/i);
    expect(rodent.safetyRules.length).toBeGreaterThan(0);

    const treeShrub = lookupWavesProtocol('tree_shrub');
    expect(treeShrub.approvedProducts.map((p) => p.name)).toEqual(
      expect.arrayContaining(['Snapshot 2.5TG', 'LESCO 8-0-12 #511542']),
    );

    const palm = lookupWavesProtocol('palm_injection');
    const palmJet = palm.approvedProducts.find((p) => p.name === 'Arborjet Palm-Jet Palm Nutrition');
    expect(palmJet).toBeDefined();
    expect(palmJet.where).toMatch(/max 3 a year/i);
    expect(palmJet.where).toMatch(/not above 90/i);
    expect(palmJet.limit).toMatch(/max 3 a year/i);
    expect(palmJet.limit).toMatch(/not above 90/i);
    const imaJet = palm.approvedProducts.find((p) => p.name === 'Arborjet Ima-Jet 10');
    expect(imaJet).toBeDefined();
    expect(imaJet.limit).toMatch(/365 days/i);

    const lawn = lookupWavesProtocol('lawn', 'st_augustine');
    expect(lawn.subkey).toBe('st_augustine');
    expect(lawn.title).toMatch(/St\. Augustine/i);
    expect(lawn.approvedProducts.length).toBeGreaterThan(0);
    expect(lawn.approvedProducts.every((p) => !/\$\d/.test(p.name))).toBe(true);

    expect(lookupWavesProtocol('lawn', 'bermuda').subkey).toBe('bermuda');
    expect(lookupWavesProtocol('lawn', 'zoysia').subkey).toBe('zoysia');
    expect(lookupWavesProtocol('lawn', 'bahia').subkey).toBe('bahia');
    expect(lookupWavesProtocol('hallucinated_protocol')).toBeNull();
  });
});

describe('tech-snap-id — analyzeSnapId service', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('supports all 5 modes and attaches deterministic Waves protocol', async () => {
    const modePayloads = [
      {
        mode: 'auto',
        json: {
          category: 'pest',
          name: 'Ghost Ants',
          scientificName: 'Tapinoma melanocephalum',
          confidence: 'high',
          summary: 'Tiny ants with dark head and pale translucent legs and abdomen trailing along tile.',
          protocolKey: 'pest',
          protocolSubkey: null,
          fieldGuidance: ['Apply non-repellent interior crack & crevice', 'Place gel bait near trailing edges'],
          safetyNotes: ['Do not contaminate bait with repellent spray'],
          extractedText: null,
          needsConfirmation: false,
        },
      },
      {
        mode: 'pest',
        json: {
          category: 'pest',
          name: 'Subterranean Termite Mud Tube',
          scientificName: 'Reticulitermes spp.',
          confidence: 'medium',
          summary: 'Soil-colored shelter tube ascending foundation stem wall.',
          protocolKey: 'termite',
          protocolSubkey: null,
          fieldGuidance: ['Inspection confirms: never quote termite treatment from a photo alone'],
          safetyNotes: ['Verify FDACS-13692 notice before any termite work'],
          extractedText: null,
          needsConfirmation: true,
        },
      },
      {
        mode: 'weed_lawn',
        json: {
          category: 'weed_lawn',
          name: 'Dollarweed',
          scientificName: 'Hydrocotyle spp.',
          confidence: 'high',
          summary: 'Round glossy leaves with centered petioles thriving in wet St. Augustine turf.',
          protocolKey: 'lawn',
          protocolSubkey: 'st_augustine',
          fieldGuidance: ['Check irrigation run times and soil moisture'],
          safetyNotes: ['Verify temperature gate before broadleaf application'],
          extractedText: null,
          needsConfirmation: false,
        },
      },
      {
        mode: 'label',
        json: {
          category: 'label',
          name: 'LESCO Crosscheck Plus Label',
          scientificName: null,
          confidence: 'high',
          summary: 'Multi-insecticide bifenthrin concentrate container label.',
          protocolKey: 'pest',
          protocolSubkey: null,
          fieldGuidance: ['Verify perimeter rate on the physical container before mixing'],
          safetyNotes: ['Keep 25 ft from ponds, lakes, and canals'],
          extractedText: 'EPA Reg. No. 10404-120 | Bifenthrin 7.9% | 0.5-1.0 fl oz/gal',
          needsConfirmation: false,
        },
      },
      {
        mode: 'gate_code',
        json: {
          category: 'gate_code',
          name: 'Gate Keypad Code',
          scientificName: null,
          confidence: 'high',
          summary: 'Posted service entry sign next to community keypad.',
          protocolKey: 'pest', // must be forced to null in gate_code category!
          protocolSubkey: null,
          fieldGuidance: ['Confirm code works on arrival'],
          safetyNotes: [],
          extractedText: '#4821',
          needsConfirmation: false,
        },
      },
    ];

    expect(Object.keys(SNAP_ID_MODES)).toEqual(['auto', 'pest', 'weed_lawn', 'label', 'epa_jug', 'gate_code']);

    for (const sample of modePayloads) {
      dispatchWithFallback.mockResolvedValueOnce({
        ok: true,
        json: sample.json,
        provider: 'gemini',
        fallbackUsed: false,
      });

      const out = await analyzeSnapId({
        image: { data: JPEG_B64, mediaType: 'image/jpeg' },
        mode: sample.mode,
        note: 'Field check',
      });

      expect(out.ok).toBe(true);
      expect(out.result.mode).toBe(sample.mode);
      expect(out.result.name).toBe(sample.json.name);

      if (sample.mode === 'gate_code') {
        expect(out.result.protocolKey).toBeNull();
        expect(out.result.protocol).toBeNull();
        expect(out.result.extractedText).toBe('#4821');
      } else {
        expect(out.result.protocol).not.toBeNull();
        expect(out.result.protocol.key).toBe(sample.json.protocolKey);
      }

      if (sample.mode === 'pest') {
        expect(out.result.needsConfirmation).toBe(true);
      }
    }

    const [policy, payload, opts] = dispatchWithFallback.mock.calls[0];
    expect(policy).toBe(MODELS.TEXT_POLICIES.techSnapId);
    expect(payload.laneId).toBe('tech_snap_id');
    expect(payload.jsonMode).toBe(true);
    expect(payload.json).toBeUndefined();
    expect(payload.user).toBeUndefined();
    expect(typeof payload.text).toBe('string');
    expect(payload.text).toContain('Mode: auto');
    expect(payload.text).toContain('Technician note: Field check');
    expect(payload.maxTokens).toBe(2048);
    expect(payload.timeoutMs).toBe(25000);
    expect(payload.images).toEqual([{ data: JPEG_B64, mimeType: 'image/jpeg' }]);
    expect(typeof opts.validate).toBe('function');
    expect(opts.reserveFallbackBudget).toBe(true);
    expect(opts.hardDeadline).toBe(true);
    expect(opts.validate({ json: null })).toBe('missing_json');
    expect(opts.validate({ json: { name: '' } })).toBe('missing_name');
    expect(opts.validate({ json: { name: 'Ghost Ants' } })).toBeNull();

    // Verify label and gate_code mode prompts reach the dispatcher via `text`.
    const labelPayload = dispatchWithFallback.mock.calls[3][1];
    expect(labelPayload.text).toContain('Mode: label');
    expect(labelPayload.text).toMatch(/EPA Registration Number/i);
    const gatePayload = dispatchWithFallback.mock.calls[4][1];
    expect(gatePayload.text).toContain('Mode: gate_code');
    expect(gatePayload.text).toMatch(/keypad/i);
  });

  test('withholds grass-specific lawn protocol and requires confirmation when turfgrass type is unidentified', async () => {
    dispatchWithFallback.mockResolvedValueOnce({
      ok: true,
      provider: 'gemini',
      fallbackUsed: false,
      json: {
        category: 'weed_lawn',
        name: 'Sedge',
        scientificName: 'Cyperus spp.',
        confidence: 'high',
        summary: 'Triangular stems rising above lawn blades; surrounding turfgrass cannot be confirmed.',
        protocolKey: 'lawn',
        protocolSubkey: null,
        fieldGuidance: ['Confirm grass species before selecting sedge control'],
        safetyNotes: [],
        extractedText: null,
        needsConfirmation: false,
      },
    });

    const out = await analyzeSnapId({
      image: { data: JPEG_B64, mediaType: 'image/jpeg' },
      mode: 'weed_lawn',
    });

    expect(out.ok).toBe(true);
    expect(out.result.protocolKey).toBe('lawn');
    expect(out.result.protocolSubkey).toBeNull();
    expect(out.result.protocol).toBeNull();
    expect(out.result.needsConfirmation).toBe(true);
    expect(out.result.safetyNotes.some((n) => /turfgrass/i.test(n))).toBe(true);
  });

  test('propagates fallback provider metadata and forces needsConfirmation when confidence is low', async () => {
    dispatchWithFallback.mockResolvedValueOnce({
      ok: true,
      provider: 'anthropic',
      fallbackUsed: true,
      json: {
        category: 'pest',
        name: 'Possible German Cockroach Nymph',
        scientificName: 'Blattella germanica',
        confidence: 'low',
        summary: 'Photo is blurry; dark pronotum stripes are partially visible.',
        protocolKey: 'cockroach',
        protocolSubkey: null,
        fieldGuidance: ['Take a closer well-lit photo near cabinet hinges'],
        safetyNotes: [],
        extractedText: null,
        needsConfirmation: false,
      },
    });

    const out = await analyzeSnapId({
      image: { data: PNG_B64, mediaType: 'image/png' },
      mode: 'pest',
    });

    expect(out.ok).toBe(true);
    expect(out.meta).toEqual({ provider: 'anthropic', fallbackUsed: true });
    expect(out.result.needsConfirmation).toBe(true);
    expect(out.result.protocol.key).toBe('cockroach');
  });

  test('returns 503 when all vision providers fail', async () => {
    dispatchWithFallback.mockResolvedValueOnce({ ok: false, reason: 'all_providers_failed' });
    const out = await analyzeSnapId({ image: { data: WEBP_B64, mediaType: 'image/webp' }, mode: 'auto' });
    expect(out.ok).toBe(false);
    expect(out.status).toBe(503);
  });
});

describe('/api/tech/snap-id routes', () => {
  const origGate = process.env.GATE_TECH_SNAP_ID;

  beforeEach(() => {
    jest.clearAllMocks();
    techSnapIdRouter._resetRateLimiter();
    mockCurrentUserId = 'tech-uuid-1';
    delete process.env.GATE_TECH_SNAP_ID;
  });

  afterAll(() => {
    if (origGate === undefined) delete process.env.GATE_TECH_SNAP_ID;
    else process.env.GATE_TECH_SNAP_ID = origGate;
  });

  test('GET / returns enabled: false when dark and enabled: true when gate is on', async () => {
    const app = buildApp();
    const dark = await requestJson(app, 'GET', '/api/tech/snap-id');
    expect(dark.status).toBe(200);
    expect(dark.body).toEqual({ enabled: false, modes: SNAP_ID_MODE_LIST, canSaveExample: false, diagnose: false });

    process.env.GATE_TECH_SNAP_ID = 'true';
    const live = await requestJson(app, 'GET', '/api/tech/snap-id');
    expect(live.status).toBe(200);
    expect(live.body).toEqual({ enabled: true, modes: SNAP_ID_MODE_LIST, canSaveExample: false, diagnose: false });
  });

  test.each([
    ['owner@example.test', true],
    ['office@example.test', false],
  ])('only the owner login may save an example (%s)', async (email, allowed) => {
    const savedList = process.env.IB_FULL_ACCESS_EMAILS;
    process.env.IB_FULL_ACCESS_EMAILS = 'owner@example.test';
    mockStaff = { role: 'admin', email };
    try {
      const res = await requestJson(buildApp(), 'GET', '/api/tech/snap-id');
      expect(res.body.canSaveExample).toBe(allowed);
      expect(res.body.diagnose).toBe(allowed);
    } finally {
      mockStaff = { role: 'technician' };
      if (savedList === undefined) delete process.env.IB_FULL_ACCESS_EMAILS;
      else process.env.IB_FULL_ACCESS_EMAILS = savedList;
    }
  });

  test('POST /analyze returns 404 with zero vision calls when gate is off', async () => {
    const res = await requestJson(buildApp(), 'POST', '/api/tech/snap-id/analyze', {
      mode: 'auto',
      image: { data: JPEG_B64, mediaType: 'image/jpeg' },
    });
    expect(res.status).toBe(404);
    expect(dispatchWithFallback).not.toHaveBeenCalled();
  });

  test('POST /analyze validates image, mode, and note length (400)', async () => {
    process.env.GATE_TECH_SNAP_ID = 'true';
    const app = buildApp();

    const badImg = await requestJson(app, 'POST', '/api/tech/snap-id/analyze', {
      mode: 'pest',
      image: { data: Buffer.from('GIF89a').toString('base64'), mediaType: 'image/gif' },
    });
    expect(badImg.status).toBe(400);

    const badMode = await requestJson(app, 'POST', '/api/tech/snap-id/analyze', {
      mode: 'invalid_mode',
      image: { data: JPEG_B64, mediaType: 'image/jpeg' },
    });
    expect(badMode.status).toBe(400);

    const longNote = await requestJson(app, 'POST', '/api/tech/snap-id/analyze', {
      mode: 'auto',
      note: 'x'.repeat(301),
      image: { data: JPEG_B64, mediaType: 'image/jpeg' },
    });
    expect(longNote.status).toBe(400);
    expect(dispatchWithFallback).not.toHaveBeenCalled();
  });

  test('POST /analyze succeeds with 200 and enforces 20/hour per-user express-rate-limit via rateLimitKey', async () => {
    process.env.GATE_TECH_SNAP_ID = 'true';
    dispatchWithFallback.mockResolvedValue({
      ok: true,
      provider: 'gemini',
      fallbackUsed: false,
      json: {
        category: 'pest',
        name: 'Ghost Ants',
        scientificName: 'Tapinoma melanocephalum',
        confidence: 'high',
        summary: 'Trailing along kitchen backsplash.',
        protocolKey: 'pest',
        protocolSubkey: null,
        fieldGuidance: ['Use Antapex WSG in cracks and crevices'],
        safetyNotes: [],
        extractedText: null,
        needsConfirmation: false,
      },
    });

    const app = buildApp();
    const tech1Headers = bearerForTech('tech-uuid-1');
    for (let i = 0; i < 20; i += 1) {
      const res = await requestJson(app, 'POST', '/api/tech/snap-id/analyze', {
        mode: 'pest',
        image: { data: JPEG_B64, mediaType: 'image/jpeg' },
      }, tech1Headers);
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.result.protocol.key).toBe('pest');
    }

    // 21st call for the same user is rate limited (429).
    const limited = await requestJson(app, 'POST', '/api/tech/snap-id/analyze', {
      mode: 'pest',
      image: { data: JPEG_B64, mediaType: 'image/jpeg' },
    }, tech1Headers);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('ratelimit-reset') || limited.headers.get('retry-after')).toBeTruthy();

    // A different technician still has their own rate-limit bucket via rateLimitKey.
    mockCurrentUserId = 'tech-uuid-2';
    const otherUser = await requestJson(app, 'POST', '/api/tech/snap-id/analyze', {
      mode: 'pest',
      image: { data: JPEG_B64, mediaType: 'image/jpeg' },
    }, bearerForTech('tech-uuid-2'));
    expect(otherUser.status).toBe(200);
  });

  test('POST /analyze returns sanitized 500 and never logs base64 image data on unexpected error', async () => {
    process.env.GATE_TECH_SNAP_ID = 'true';
    const boom = new Error(`sensitive payload ${JPEG_B64}`);
    boom.code = 'ECONNRESET';
    dispatchWithFallback.mockRejectedValueOnce(boom);

    const res = await requestJson(buildApp(), 'POST', '/api/tech/snap-id/analyze', {
      mode: 'auto',
      image: { data: JPEG_B64, mediaType: 'image/jpeg' },
    });

    expect(res.status).toBe(500);
    expect(res.body.error).not.toContain(JPEG_B64);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error.mock.calls[0][0]).toContain('ECONNRESET');
    expect(logger.error.mock.calls[0][0]).not.toContain(JPEG_B64);
  });
});
