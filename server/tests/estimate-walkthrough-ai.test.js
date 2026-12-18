'use strict';

const http = require('http');
const express = require('express');

jest.mock('../middleware/admin-auth', () => ({
  ...jest.requireActual('../middleware/admin-auth'),
  adminAuthenticate: (req, res, next) => {
    req.technicianId = '11111111-1111-4111-8111-111111111111';
    req.technicianRole = 'admin';
    next();
  },
  requireAdmin: (req, res, next) => next(),
}));

jest.mock('../services/estimate-walkthrough-photos', () => ({
  MAX_UPLOAD_BYTES: 10 * 1024 * 1024,
  walkthroughPhotosEnabled: () => process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH === 'true',
  walkthroughAiEnabled: () => process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH_AI === 'true',
  listWalkthroughPhotos: jest.fn(),
  uploadWalkthroughPhoto: jest.fn(),
  updateWalkthroughPhoto: jest.fn(),
  reorderWalkthroughPhotos: jest.fn(),
  deleteWalkthroughPhoto: jest.fn(),
  publishWalkthroughPhotos: jest.fn(),
}));

const MODELS = require('../config/models');
const {
  inferServiceCounty,
  resolveTurfType,
  extractEstimateServiceKeys,
  buildProtocolBrief,
  sanitizeAiCaptionItem,
  draftWalkthroughPhotoCaptions,
} = require('../services/estimate-walkthrough-ai');
const walkthroughRouter = require('../routes/admin-estimate-walkthrough');

const EST_ID = '22222222-2222-4222-8222-222222222222';
const PHOTO_ID = '33333333-3333-4333-8333-333333333333';

async function withServer(fn) {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/estimates', walkthroughRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('estimate-walkthrough-ai unit & privacy/gate guards', () => {
  const savedEnv = {
    wt: process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH,
    ai: process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH_AI,
  };

  afterEach(() => {
    if (savedEnv.wt === undefined) delete process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH;
    else process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH = savedEnv.wt;
    if (savedEnv.ai === undefined) delete process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH_AI;
    else process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH_AI = savedEnv.ai;
  });

  test('allowlists only low-cost Gemini vision models and rejects Claude/OpenAI/Carbon env overrides', () => {
    expect(MODELS.WALKTHROUGH_PHOTO_AI_ALLOWED_MODELS).toEqual(['gemini-4-neon', 'gemini-3.8-flash', 'gemini-3.6-flash']);
    expect(MODELS.ROUTES.estimateWalkthroughPhotos.provider).toBe('gemini');
    expect(MODELS.WALKTHROUGH_PHOTO_AI_ALLOWED_MODELS).toContain(MODELS.ROUTES.estimateWalkthroughPhotos.model);

    const prev = process.env.MODEL_GEMINI_WALKTHROUGH_PHOTOS;
    try {
      for (const bad of ['claude-opus-5-5', 'gpt-6-astra', 'gemini-4-carbon']) {
        process.env.MODEL_GEMINI_WALKTHROUGH_PHOTOS = bad;
        jest.resetModules();
        const freshModels = require('../config/models');
        expect(freshModels.GEMINI_WALKTHROUGH_PHOTOS).toBe('gemini-4-neon');
      }
      process.env.MODEL_GEMINI_WALKTHROUGH_PHOTOS = 'gemini-3.8-flash';
      jest.resetModules();
      expect(require('../config/models').GEMINI_WALKTHROUGH_PHOTOS).toBe('gemini-3.8-flash');
    } finally {
      if (prev === undefined) delete process.env.MODEL_GEMINI_WALKTHROUGH_PHOTOS;
      else process.env.MODEL_GEMINI_WALKTHROUGH_PHOTOS = prev;
    }
  });

  test('POST /analyze fails closed with 404 when either gate is off (zero S3 or Gemini calls)', async () => {
    await withServer(async (baseUrl) => {
      delete process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH;
      delete process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH_AI;
      let res = await fetch(`${baseUrl}/api/admin/estimates/${EST_ID}/walkthrough-photos/analyze`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
      });
      expect(res.status).toBe(404);
      expect((await res.json()).enabled).toBe(false);

      process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH = 'true';
      delete process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH_AI;
      res = await fetch(`${baseUrl}/api/admin/estimates/${EST_ID}/walkthrough-photos/analyze`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
      });
      expect(res.status).toBe(404);
      expect((await res.json()).enabled).toBe(false);
    });

    const dispatchFn = jest.fn();
    const photoService = { getPhotoBuffer: jest.fn() };
    await expect(
      draftWalkthroughPhotoCaptions({ estimateId: EST_ID }, { dispatchFn, photoService }),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(dispatchFn).not.toHaveBeenCalled();
    expect(photoService.getPhotoBuffer).not.toHaveBeenCalled();
  });

  test('infers county bucket without street address PII and strips dollar/rate figures from protocol brief', () => {
    expect(inferServiceCounty({ address: '999 Private Lane, Bradenton, FL 34202' })).toBe('Manatee County, FL');
    expect(inferServiceCounty({ address: '555 Ocean Way, Venice, FL 34285' })).toBe('Sarasota County, FL');
    expect(inferServiceCounty({ address: '101 Harbor Dr, Punta Gorda, FL 33950' })).toBe('Charlotte County, FL');
    expect(inferServiceCounty({ address: '123 Beach Rd, Englewood, FL 34224', estimate_data: { county: 'Charlotte' } })).toBe('Charlotte County, FL');
    expect(inferServiceCounty({ address: '123 Beach Rd, Englewood, FL 34224' })).toBe('Southwest Florida');
    expect(inferServiceCounty({ address: '200 Unknown Rd, FL' })).toBe('Southwest Florida');

    const keys = extractEstimateServiceKeys(
      {
        estimate_data: {
          result: {
            recurring: { services: [{ service: 'pest_control' }, { service: 'lawn', enabled: true }, { service: 'mosquito', optedOut: true }] },
            oneTime: { items: [{ service: 'rodent_exclusion' }] },
          },
        },
      },
      [{ service_key: 'general' }],
    );
    expect(keys).toEqual(expect.arrayContaining(['pest_control', 'lawn_care', 'rodent_exclusion']));
    expect(keys).not.toContain('mosquito');

    expect(resolveTurfType({ estimate_data: { engineInputs: { services: { lawn: { track: 'zoysia' } } } } })).toBe('zoysia');
    expect(resolveTurfType({ estimate_data: { inputs: { turfType: 'Bermuda' } } })).toBe('bermuda');
    expect(resolveTurfType({ estimate_data: {} })).toBeNull();

    const unknownLawnBrief = buildProtocolBrief(['lawn_care', 'tree_shrub'], { turfType: null });
    expect(unknownLawnBrief).not.toMatch(/St\. Augustine/i);
    expect(unknownLawnBrief).toMatch(/tree_shrub/);

    const zoysiaBrief = buildProtocolBrief(['lawn_care', 'tree_shrub', 'rodent_bait'], { turfType: 'zoysia' });
    expect(zoysiaBrief).toMatch(/Zoysia/i);
    expect(zoysiaBrief).toMatch(/tree_shrub/);
    expect(zoysiaBrief).toMatch(/rodent_bait/);
    expect(zoysiaBrief).not.toMatch(/\$/);
    expect(zoysiaBrief).not.toMatch(/999 Private Lane/);
  });

  test('rejects empty or malformed photoIds selections before claiming a paid run', async () => {
    process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH = 'true';
    process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH_AI = 'true';
    const dispatchFn = jest.fn();
    const fakeKnex = { transaction: jest.fn() };
    for (const bad of [[], 'not-an-array', ['not-a-uuid'], null]) {
      await expect(
        draftWalkthroughPhotoCaptions({ estimateId: EST_ID, photoIds: bad }, { knex: fakeKnex, dispatchFn }),
      ).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(fakeKnex.transaction).not.toHaveBeenCalled();
    expect(dispatchFn).not.toHaveBeenCalled();
  });

  test('sanitizeAiCaptionItem strips measurements, percentages, dollar figures, guarantees, WDO diagnosis, and split access codes', () => {
    const clean = sanitizeAiCaptionItem({
      title: 'Thin turf along side fence',
      finding: 'Damp shaded turf with patchy thinning near the fence line.',
      protocolNote: 'Targeted lawn visits address moisture stress and seasonal broadleaf weeds.',
    }, 'lawn_care', 'all');
    expect(clean.valid).toBe(true);
    expect(clean.droppedFields).toBe(0);

    const mixed = sanitizeAiCaptionItem({
      title: 'Shrub stress by lanai',
      finding: 'About 40% leaf thinning across 1,500 sq ft.',
      protocolNote: 'Ornamental care supports recovery with targeted nutrition.',
    }, 'tree_shrub', 'all');
    expect(mixed.valid).toBe(true);
    expect(mixed.droppedFields).toBe(1);
    expect(mixed.fields.finding).toBe('');
    expect(mixed.fields.protocolNote).toMatch(/Ornamental care/);

    const unsafeAll = sanitizeAiCaptionItem({
      title: 'Subterranean termite damage ($499/year)',
      finding: 'Pet-safe guaranteed elimination within 30 minutes.',
      protocolNote: 'Gate code 4821 on left side.',
    }, 'pest_control', 'none');
    expect(unsafeAll.valid).toBe(false);
    expect(unsafeAll.droppedFields).toBe(3);

    const splitCode = sanitizeAiCaptionItem({
      title: 'Gate code',
      finding: '4821',
      protocolNote: 'Back yard fence entry.',
    }, 'general', 'all');
    expect(splitCode.valid).toBe(false);

    const warrantyInAllScope = sanitizeAiCaptionItem({
      title: 'Thin turf',
      finding: 'Sparse grass along side yard.',
      protocolNote: 'Lifetime warranty on all lawn treatments with free re-service.',
    }, 'lawn_care', 'all');
    expect(warrantyInAllScope.valid).toBe(true);
    expect(warrantyInAllScope.droppedFields).toBe(1);
    expect(warrantyInAllScope.fields.protocolNote).toBe('');
  });

  test('sends ZERO customer name, street address, phone, email, or prices to Gemini', async () => {
    process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH = 'true';
    process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH_AI = 'true';

    const photoUpdatedAt = '2026-12-18T12:00:00.000Z';
    const estimateRow = {
      id: EST_ID,
      customer_id: '44444444-4444-4444-8444-444444444444',
      address: '742 Secret Evergreen Terrace, Bradenton, FL 34202',
      status: 'draft',
      customer_changes: 0,
      estimate_data: {
        customerName: 'Jane Private',
        customerPhone: '941-555-0199',
        customerEmail: 'jane.private@example.com',
        totalMonthly: 185,
        services: { lawn_care: { enabled: true, monthly: 120 }, tree_shrub: { enabled: true, monthly: 65 } },
      },
    };
    const photoRow = {
      id: PHOTO_ID,
      estimate_id: EST_ID,
      customer_id: estimateRow.customer_id,
      lead_changes: null,
      address_snapshot: estimateRow.address,
      s3_key: `estimate-walkthrough/${PHOTO_ID}.jpg`,
      service_key: 'lawn_care',
      sort_order: 0,
      title: '',
      finding: '',
      protocol_note: '',
      updated_at: photoUpdatedAt,
    };

    let updatedPhotoPayload = null;
    const makeTrx = () => {
      const fn = (table) => {
        const q = {
          where: () => q,
          andWhere: () => q,
          whereNot: () => q,
          forUpdate: () => q,
          orderBy: () => q,
          select: async () => (table === 'estimate_walkthrough_photos' ? [photoRow] : []),
          first: async () => {
            if (table === 'estimates') return estimateRow;
            if (table === 'estimate_walkthrough_photos') return photoRow;
            return null;
          },
          count: () => ({ first: async () => ({ cnt: '0' }) }),
          insert: () => ({ returning: async () => [{ id: '55555555-5555-4555-8555-555555555555' }] }),
          update: (vals) => {
            if (table === 'estimate_walkthrough_photos') updatedPhotoPayload = vals;
            return Promise.resolve(1);
          },
        };
        return q;
      };
      fn.raw = async () => ({ rows: [] });
      fn.fn = { now: () => 'NOW()' };
      return fn;
    };

    const fakeKnex = makeTrx();
    fakeKnex.transaction = async (cb) => cb(makeTrx());

    const dispatchFn = jest.fn(async (_route, payload) => {
      const wireText = JSON.stringify({ system: payload.system, text: payload.text, labels: payload.images.map((i) => i.label) });
      expect(wireText).not.toMatch(/742 Secret Evergreen/i);
      expect(wireText).not.toMatch(/Jane Private/i);
      expect(wireText).not.toMatch(/555-0199/);
      expect(wireText).not.toMatch(/jane\.private@example\.com/i);
      expect(wireText).not.toMatch(/\$185|\b185\b|\b120\b/);
      expect(wireText).toMatch(/Manatee County, FL/);
      return {
        ok: true,
        model: 'gemini-4-neon',
        servedModel: 'gemini-4-neon',
        json: {
          items: [{
            photoId: PHOTO_ID,
            title: 'Thin turf near side fence',
            finding: 'Patchy thinning along the shaded side yard border.',
            protocolNote: 'Scheduled lawn visits target stress recovery and seasonal broadleaf weeds.',
          }],
        },
      };
    });

    const photoService = {
      getPhotoBuffer: jest.fn(async () => ({ buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0]), contentType: 'image/jpeg' })),
    };

    const out = await draftWalkthroughPhotoCaptions(
      { estimateId: EST_ID },
      { knex: fakeKnex, photoService, dispatchFn, now: new Date('2026-12-18T15:00:00Z') },
    );
    expect(out.updatedCount).toBe(1);
    expect(out.model).toBe('gemini-4-neon');
    expect(updatedPhotoPayload).toMatchObject({
      title: 'Thin turf near side fence',
      ai_generated: true,
      ai_model: 'gemini-4-neon',
      reviewed_at: null,
    });
  });
});
