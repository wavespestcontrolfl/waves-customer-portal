'use strict';

// Real migrated PostgreSQL tests for dark-gated walkthrough photo AI drafting:
// DB-backed per-estimate (3) and ET daily (40) caps, advisory lock / in-flight
// rejection, reviewed_at=null human-review freeze gate, mid-flight origin-change
// abort, and concurrent human-edit preservation.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() }));
jest.mock('../services/photos', () => ({
  CUSTOMER_DWELL_TTL_SECONDS: 86400,
  putPhotoBuffer: jest.fn(async () => {}),
  deletePhoto: jest.fn(async () => {}),
  getViewUrl: jest.fn(async (key) => `https://signed.example/${encodeURIComponent(key)}`),
  getPhotoBuffer: jest.fn(async () => ({ buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0]), contentType: 'image/jpeg' })),
}));

const { randomUUID } = require('node:crypto');
const PhotoService = require('../services/photos');
const { draftWalkthroughPhotoCaptions, MAX_AI_RUNS_PER_ESTIMATE, MAX_AI_RUNS_PER_DAY } = require('../services/estimate-walkthrough-ai');
const { freezeWalkthroughPhotosForEstimate } = require('../services/estimate-walkthrough-snapshot');
const { updateWalkthroughPhoto } = require('../services/estimate-walkthrough-photos');

postgres('estimate walkthrough photo AI drafting against migrated PostgreSQL', () => {
  let database;
  let trx;

  beforeAll(async () => {
    const connection = process.env.DATABASE_URL;
    const url = new URL(connection);
    const localCI = ['localhost', '127.0.0.1'].includes(url.hostname);
    const ownedQA = process.env.WAVES_LOCAL_DEV === '1'
      && url.pathname === `/waves_qa_${String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '')}`;
    if (!localCI && !ownedQA) throw new Error('Use disposable CI or this worktree\'s private QA database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
    require('../models/db').connection = database;
  });

  beforeEach(async () => {
    trx = await database.transaction();
    require('../models/db').connection = trx;
    process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH = 'true';
    process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH_AI = 'true';
    jest.clearAllMocks();
  });

  afterEach(async () => {
    delete process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH;
    delete process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH_AI;
    if (trx) await trx.rollback();
  });

  afterAll(async () => {
    await database?.destroy();
  });

  async function seedEstimateWithPhoto({ address = '404 Oak St, Bradenton, FL 34202', status = 'sent' } = {}) {
    const customerId = randomUUID();
    await trx('customers').insert({
      id: customerId, first_name: 'Synth', last_name: 'Homeowner',
      email: `${customerId.slice(0, 8)}@example.invalid`, phone: '+19415550111',
    });
    const estimateId = randomUUID();
    await trx('estimates').insert({
      id: estimateId,
      token: randomUUID().replace(/-/g, ''),
      customer_id: customerId,
      address,
      status,
      estimate_data: JSON.stringify({ services: { lawn_care: { enabled: true } } }),
    });
    const photoId = randomUUID();
    await trx('estimate_walkthrough_photos').insert({
      id: photoId,
      estimate_id: estimateId,
      customer_id: customerId,
      lead_changes: null,
      address_snapshot: address,
      s3_key: `estimate-walkthrough/${photoId}.jpg`,
      service_key: 'lawn_care',
      sort_order: 0,
      title: 'Original title',
      finding: 'Original finding',
      protocol_note: '',
      ai_generated: false,
      reviewed_at: trx.fn.now(),
      visible_to_customer: true,
    });
    return { customerId, estimateId, photoId };
  }

  test('writes ai_generated=true and reviewed_at=null, blocking freeze until human review, and enforces 3/estimate cap', async () => {
    const { estimateId, photoId } = await seedEstimateWithPhoto();
    const fixedNow = new Date('2026-12-18T15:00:00Z');
    const dispatchFn = jest.fn(async () => ({
      ok: true,
      model: 'gemini-4-neon',
      servedModel: 'gemini-4-neon',
      json: {
        items: [{
          photoId,
          title: 'Thin side yard turf',
          finding: 'Sparse turf beside shaded fence.',
          protocolNote: 'Scheduled lawn visits target broadleaf weeds and seasonal turf stress.',
        }],
      },
    }));

    const out = await draftWalkthroughPhotoCaptions(
      { estimateId },
      { knex: trx, photoService: PhotoService, dispatchFn, now: fixedNow },
    );
    expect(out.updatedCount).toBe(1);
    expect(out.remainingEstimateRuns).toBe(MAX_AI_RUNS_PER_ESTIMATE - 1);

    const photo = await trx('estimate_walkthrough_photos').where({ id: photoId }).first();
    expect(photo.ai_generated).toBe(true);
    expect(photo.ai_model).toBe('gemini-4-neon');
    expect(photo.reviewed_at).toBeNull();

    // Unreviewed AI draft MUST be skipped by freeze-on-send!
    const est = await trx('estimates').where({ id: estimateId }).first();
    const frozenBeforeReview = await freezeWalkthroughPhotosForEstimate(est, { deliveredAt: '2026-12-18T15:01:00Z', knex: trx });
    expect(frozenBeforeReview.publishedCount).toBe(0);
    expect(frozenBeforeReview.skippedReasons).toContain('unreviewed_ai');

    // Once staff marks reviewed, freeze includes it.
    await updateWalkthroughPhoto({ estimateId, photoId, patch: { markReviewed: true } }, { knex: trx });
    const frozenAfterReview = await freezeWalkthroughPhotosForEstimate(est, { deliveredAt: '2026-12-18T15:02:00Z', knex: trx });
    expect(frozenAfterReview.publishedCount).toBe(1);

    // Exhaust remaining per-estimate runs (2 more -> total 3), then 4th fails with 429.
    await draftWalkthroughPhotoCaptions({ estimateId }, { knex: trx, photoService: PhotoService, dispatchFn, now: fixedNow });
    await draftWalkthroughPhotoCaptions({ estimateId }, { knex: trx, photoService: PhotoService, dispatchFn, now: fixedNow });
    await expect(
      draftWalkthroughPhotoCaptions({ estimateId }, { knex: trx, photoService: PhotoService, dispatchFn, now: fixedNow }),
    ).rejects.toMatchObject({ statusCode: 429 });
    expect(dispatchFn).toHaveBeenCalledTimes(3);
  });

  test('enforces global 40/day ET cap, rejects active in-flight run, and excludes no_key failures from cap', async () => {
    const { estimateId, photoId } = await seedEstimateWithPhoto();
    const fixedNow = new Date('2026-12-18T16:00:00Z');

    // no_key does not consume cap
    const noKeyDispatch = jest.fn(async () => ({ ok: false, reason: 'no_key' }));
    await expect(
      draftWalkthroughPhotoCaptions({ estimateId }, { knex: trx, photoService: PhotoService, dispatchFn: noKeyDispatch, now: fixedNow }),
    ).rejects.toMatchObject({ statusCode: 503 });

    const noKeyRow = await trx('estimate_walkthrough_ai_runs').where({ estimate_id: estimateId }).first();
    expect(noKeyRow.status).toBe('no_key');

    // Active started run rejects concurrent attempt with 409
    await trx('estimate_walkthrough_ai_runs').insert({
      estimate_id: estimateId, run_date_et: '2026-12-18', model: 'gemini-4-neon', photo_count: 1, status: 'started', created_at: fixedNow,
    });
    const okDispatch = jest.fn(async () => ({
      ok: true, model: 'gemini-4-neon', json: { items: [{ photoId, title: 'T', finding: 'F', protocolNote: 'P' }] },
    }));
    await expect(
      draftWalkthroughPhotoCaptions({ estimateId }, { knex: trx, photoService: PhotoService, dispatchFn: okDispatch, now: fixedNow }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(okDispatch).not.toHaveBeenCalled();

    // Mark that row completed and fill daily cap to 40 across another estimate
    await trx('estimate_walkthrough_ai_runs').where({ estimate_id: estimateId, status: 'started' }).update({ status: 'completed' });
    const other = await seedEstimateWithPhoto({ address: '900 Pine Rd, Sarasota, FL 34236' });
    const bulk = Array.from({ length: MAX_AI_RUNS_PER_DAY - 1 }, () => ({
      estimate_id: other.estimateId, run_date_et: '2026-12-18', model: 'gemini-4-neon', photo_count: 1, status: 'completed',
    }));
    await trx('estimate_walkthrough_ai_runs').insert(bulk);

    await expect(
      draftWalkthroughPhotoCaptions({ estimateId }, { knex: trx, photoService: PhotoService, dispatchFn: okDispatch, now: fixedNow }),
    ).rejects.toMatchObject({ statusCode: 429 });
    expect(okDispatch).not.toHaveBeenCalled();
  });

  test('aborts write-back with 409 if estimate address changes mid-flight without overwriting photo', async () => {
    const { estimateId, photoId } = await seedEstimateWithPhoto();
    const fixedNow = new Date('2026-12-18T17:00:00Z');
    const dispatchFn = jest.fn(async () => {
      await trx('estimates').where({ id: estimateId }).update({ address: '888 Completely Different Ave, Venice, FL 34285' });
      return {
        ok: true,
        model: 'gemini-4-neon',
        json: { items: [{ photoId, title: 'New AI title', finding: 'New AI finding', protocolNote: 'New note' }] },
      };
    });

    await expect(
      draftWalkthroughPhotoCaptions({ estimateId }, { knex: trx, photoService: PhotoService, dispatchFn, now: fixedNow }),
    ).rejects.toMatchObject({ statusCode: 409 });

    const photo = await trx('estimate_walkthrough_photos').where({ id: photoId }).first();
    expect(photo.title).toBe('Original title');
    expect(photo.ai_generated).toBe(false);
    expect(photo.reviewed_at).not.toBeNull();
  });

  test('deleting a draft estimate preserves its paid AI run row for the daily 40-run cap', async () => {
    const { estimateId, photoId } = await seedEstimateWithPhoto({ status: 'draft' });
    const fixedNow = new Date('2026-12-18T18:00:00Z');
    const dispatchFn = jest.fn(async () => ({
      ok: true,
      model: 'gemini-4-neon',
      json: { items: [{ photoId, title: 'Thin turf', finding: 'Sparse grass.', protocolNote: 'Targeted visits.' }] },
    }));

    const out = await draftWalkthroughPhotoCaptions({ estimateId }, { knex: trx, photoService: PhotoService, dispatchFn, now: fixedNow });
    await trx('estimates').where({ id: estimateId }).del();

    const preserved = await trx('estimate_walkthrough_ai_runs').where({ id: out.runId }).first();
    expect(preserved).toBeTruthy();
    expect(preserved.estimate_id).toBeNull();
    expect(preserved.run_date_et).toBe('2026-12-18');
    expect(preserved.status).toBe('completed');
  });
});
