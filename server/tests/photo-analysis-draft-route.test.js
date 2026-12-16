/**
 * POST /admin/dispatch/:serviceId/photo-analysis/draft (owner 2026-12-16):
 * - Standardized on Lawn's proven 3-rung vision chain: Gemini 4 Neon primary
 *   (30s hard deadline) -> Gemini 3.8 Flash retry -> GPT-6.2 Sol backup via
 *   TEXT_POLICIES.photoCaptions + fastFlashRetryOptions.
 * - Photo cap raised 5 -> 10 (MAX_PHOTO_ANALYSIS_PHOTOS).
 * - Typed inspections allow photo-first analysis without structuredFindings so
 *   captions run immediately from visible photo evidence (blind to booking
 *   notes), while explicit wrong findings types still 409.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

let mockDbCurrent = null;
jest.mock('../models/db', () => {
  const proxy = (...args) => mockDbCurrent(...args);
  proxy.transaction = () => Promise.resolve();
  proxy.raw = (sql) => ({ toString: () => sql });
  proxy.fn = { now: () => new Date() };
  proxy.schema = { hasTable: async () => true, hasColumn: async () => true };
  return proxy;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/llm/call', () => ({
  ...jest.requireActual('../services/llm/call'),
  dispatchWithFallback: jest.fn(),
}));
jest.mock('../services/service-completion-profiles', () => ({
  ...jest.requireActual('../services/service-completion-profiles'),
  resolveCompletionProfileForScheduledService: jest.fn(),
}));
jest.mock('../services/photos', () => ({
  getPhotoBuffer: jest.fn(),
}));

const router = require('../routes/admin-dispatch');
const PhotoService = require('../services/photos');
const MODELS = require('../config/models');
const { dispatchWithFallback } = require('../services/llm/call');
const { resolveCompletionProfileForScheduledService } = require('../services/service-completion-profiles');
const { FAST_GEMINI_FALLBACK_MODEL, PRIMARY_GEMINI_MAX_MS } = require('../services/lawn-visit-assessment');
const { MAX_PHOTO_ANALYSIS_PHOTOS } = require('../services/service-report/photo-analysis');

const ROUTE_PATH = '/:serviceId/photo-analysis/draft';
const VISIT_ID = '8c446ac7-a6cf-4d7f-b137-a10378d5acfc';
const ADMIN = { techRole: 'admin', technicianId: 'admin-1' };
const ONE_PX_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function invoke(body, actor = ADMIN, id = VISIT_ID) {
  const layer = router.stack.find((l) => l.route && l.route.path === ROUTE_PATH && l.route.methods.post);
  const { handle } = layer.route.stack[layer.route.stack.length - 1];
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  const req = { params: { serviceId: id }, body, query: {}, ...actor };
  return handle(req, res, (err) => { throw err; }).then(() => res);
}

function makeVisitDb(svc) {
  return jest.fn(() => {
    const q = { where: () => q, first: async () => svc };
    return q;
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockDbCurrent = makeVisitDb({
    id: VISIT_ID,
    customer_id: 'cust-1',
    service_type: 'Rodent Inspection Service',
    service_id: null,
    technician_id: 'admin-1',
  });
  resolveCompletionProfileForScheduledService.mockResolvedValue({
    serviceLine: 'rodent_inspection',
    findingsType: 'rodent_inspection',
  });
});

describe('POST /admin/dispatch/:serviceId/photo-analysis/draft', () => {
  test('accepts up to 10 photos and rejects 11 with 400 too_many_photos', async () => {
    expect(MAX_PHOTO_ANALYSIS_PHOTOS).toBe(10);
    const eleven = Array.from({ length: 11 }, () => ({ data: ONE_PX_PNG }));
    const rejected = await invoke({ photos: eleven });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.body.code).toBe('too_many_photos');
    expect(dispatchWithFallback).not.toHaveBeenCalled();

    const ten = Array.from({ length: 10 }, () => ({ data: ONE_PX_PNG }));
    dispatchWithFallback.mockResolvedValue({
      ok: true,
      text: JSON.stringify({
        photoSummary: 'Ten attic inspection photos showing insulation and duct surfaces.',
        captions: ten.map((_, i) => `Attic photo ${i + 1} showing visible surfaces`),
      }),
    });
    const ok = await invoke({ photos: ten });
    expect(ok.statusCode).toBe(200);
    expect(ok.body.captions).toHaveLength(10);
  });

  test('allows photo-first analysis on a typed inspection without structuredFindings and uses Lawn 3-rung resilience', async () => {
    dispatchWithFallback.mockResolvedValue({
      ok: true,
      text: JSON.stringify({
        photoSummary: 'Attic photos show dark fur residue on drywall and chewed foam insulation.',
        captions: ['Dried stain with dark fur tufts on drywall'],
      }),
    });

    const res = await invoke({
      photos: [{ data: ONE_PX_PNG }],
      context: { observations: ['Attic drywall stain', 'Gate code #4821 for front entry'] },
    });

    expect(res.statusCode).toBe(200);
    expect(res.body.photoSummary).toContain('dark fur residue');
    expect(res.body.captions).toEqual(['Dried stain with dark fur tufts on drywall']);

    expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
    const [policy, payload, opts] = dispatchWithFallback.mock.calls[0];
    expect(policy).toBe(MODELS.TEXT_POLICIES.photoCaptions);
    expect(policy.primary).toEqual({ provider: 'gemini', model: MODELS.GEMINI_REPORT_PHOTOS });
    expect(policy.fallback).toEqual({ provider: 'openai', model: MODELS.OPENAI_LAWN_ASSESSMENT });
    expect(payload.laneId).toBe('photo_scoring');
    expect(payload.text).toContain('Attic drywall stain');
    expect(payload.text).not.toContain('4821');
    expect(opts.reserveFallbackBudget).toBe(true);
    expect(opts.hardDeadline).toBe(true);
    expect(opts.primaryTimeoutMs).toBe(PRIMARY_GEMINI_MAX_MS);
    expect(opts.primaryRetry).toEqual({ provider: 'gemini', model: FAST_GEMINI_FALLBACK_MODEL });
  });

  test('still returns 409 findings_type_mismatch when an explicit wrong findings type is supplied', async () => {
    const res = await invoke({
      photos: [{ data: ONE_PX_PNG }],
      structuredFindings: { type: 'rodent_trapping', values: {} },
    });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('findings_type_mismatch');
    expect(dispatchWithFallback).not.toHaveBeenCalled();

    const unknown = await invoke({
      photos: [{ data: ONE_PX_PNG }],
      structuredFindings: { type: 'unknown_form_type', values: {} },
    });
    expect(unknown.statusCode).toBe(400);
  });

  test('loads staged S3 photos by photoIds in order, rejects malformed/duplicate ids (400) and foreign/missing ids (404)', async () => {
    const ID_1 = '11111111-1111-4111-8111-111111111111';
    const ID_2 = '22222222-2222-4222-8222-222222222222';
    const ID_FOREIGN = '33333333-3333-4333-8333-333333333333';
    const stagedRows = [
      { id: ID_2, s3_key: 'staged/svc/photo-2.jpg' },
      { id: ID_1, s3_key: 'staged/svc/photo-1.jpg' },
    ];
    mockDbCurrent = jest.fn((table) => {
      if (table === 'scheduled_service_photo_staging') {
        return {
          where: () => ({
            whereIn: (_col, ids) => ({
              select: async () => stagedRows.filter((r) => ids.includes(r.id)),
            }),
          }),
        };
      }
      const q = { where: () => q, first: async () => ({ id: VISIT_ID, customer_id: 'cust-1', service_type: 'Rodent Inspection Service', service_id: null, technician_id: 'admin-1' }) };
      return q;
    });
    PhotoService.getPhotoBuffer.mockImplementation(async (key) => ({
      buffer: Buffer.from(`bytes:${key}`),
      contentType: 'image/jpeg',
    }));
    dispatchWithFallback.mockResolvedValue({
      ok: true,
      text: JSON.stringify({
        photoSummary: 'Two staged attic photos showing foam damage and duct spotting.',
        captions: ['First staged photo caption', 'Second staged photo caption'],
      }),
    });

    const malformed = await invoke({ photoIds: ['not-a-uuid'] });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.body.code).toBe('invalid_photo_ids');

    const dup = await invoke({ photoIds: [ID_1, ID_1] });
    expect(dup.statusCode).toBe(400);
    expect(dup.body.code).toBe('duplicate_photo_ids');

    const missing = await invoke({ photoIds: [ID_1, ID_FOREIGN] });
    expect(missing.statusCode).toBe(404);
    expect(missing.body.code).toBe('photo_not_found');

    const ok = await invoke({ photoIds: [ID_1, ID_2] });
    expect(ok.statusCode).toBe(200);
    expect(ok.body.photoIds).toEqual([ID_1, ID_2]);
    expect(ok.body.captions).toEqual(['First staged photo caption', 'Second staged photo caption']);
    expect(PhotoService.getPhotoBuffer).toHaveBeenNthCalledWith(1, 'staged/svc/photo-1.jpg', expect.any(Object));
    expect(PhotoService.getPhotoBuffer).toHaveBeenNthCalledWith(2, 'staged/svc/photo-2.jpg', expect.any(Object));
  });
});
