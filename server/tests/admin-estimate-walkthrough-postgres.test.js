'use strict';

// Real migrated PostgreSQL tests for admin walkthrough photo CRUD, locking,
// 6-photo limit, S3 rollback cleanup, ownership isolation, and explicit publish.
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
}));

const { randomUUID } = require('node:crypto');
const sharp = require('sharp');
const PhotoService = require('../services/photos');
const {
  listWalkthroughPhotos,
  uploadWalkthroughPhoto,
  updateWalkthroughPhoto,
  reorderWalkthroughPhotos,
  deleteWalkthroughPhoto,
  publishWalkthroughPhotos,
} = require('../services/estimate-walkthrough-photos');

postgres('admin estimate walkthrough CRUD against migrated PostgreSQL', () => {
  let database;
  let trx;
  let sampleJpeg;

  beforeAll(async () => {
    const connection = process.env.DATABASE_URL;
    const url = new URL(connection);
    const localCI = ['localhost', '127.0.0.1'].includes(url.hostname);
    const ownedQA = process.env.WAVES_LOCAL_DEV === '1'
      && url.pathname === `/waves_qa_${String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '')}`;
    if (!localCI && !ownedQA) throw new Error('Use disposable CI or this worktree\'s private QA database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
    require('../models/db').connection = database;
    sampleJpeg = await sharp({ create: { width: 80, height: 60, channels: 3, background: { r: 35, g: 110, b: 70 } } }).jpeg().toBuffer();
  });

  beforeEach(async () => {
    trx = await database.transaction();
    require('../models/db').connection = trx;
    process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH = 'true';
    jest.clearAllMocks();
  });

  afterEach(async () => {
    delete process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH;
    if (trx) await trx.rollback();
  });

  afterAll(async () => {
    await database?.destroy();
  });

  async function seedCustomer(first = 'Synthetic', last = 'Owner') {
    const id = randomUUID();
    await trx('customers').insert({ id, first_name: first, last_name: last, email: `${id.slice(0, 8)}@example.invalid`, phone: '+19415550199' });
    return id;
  }

  async function seedEstimate(overrides = {}) {
    const id = randomUUID();
    const token = randomUUID().replace(/-/g, '');
    await trx('estimates').insert({
      id,
      token,
      customer_id: overrides.customer_id ?? null,
      customer_name: 'Synthetic Homeowner',
      customer_email: 'synthetic-admin-wt@example.invalid',
      address: overrides.address ?? '200 Synthetic Grove Rd, Bradenton, FL 34212',
      status: overrides.status ?? 'draft',
      estimate_data: JSON.stringify(overrides.estimate_data ?? {
        result: { recurring: { services: [{ service: 'pest_control' }, { service: 'lawn_care' }] } },
      }),
    });
    return trx('estimates').where({ id }).first();
  }

  test('uploads up to 6 EXIF-stripped photos with random UUID keys, updates, reorders, publishes, and deletes cleanly', async () => {
    const est = await seedEstimate({ status: 'sent' });
    const p1 = await uploadWalkthroughPhoto({
      estimateId: est.id,
      buffer: sampleJpeg,
      serviceKey: 'lawn_care',
      title: 'Thin side yard turf',
      finding: 'Damp soil observed beside fence line.',
      protocolNote: 'Seasonal turf disease care and watering window guidance.',
    }, { knex: trx });

    expect(PhotoService.putPhotoBuffer).toHaveBeenCalledTimes(1);
    const [uploadedKey] = PhotoService.putPhotoBuffer.mock.calls[0];
    expect(uploadedKey).toMatch(/^estimate-walkthrough\/[0-9a-f-]{36}\.jpg$/);
    expect(uploadedKey).not.toContain(est.id);
    expect(p1.reviewedAt).toBeTruthy();

    // Check lead_changes stored for unlinked lead estimate.
    const dbRow = await trx('estimate_walkthrough_photos').where({ id: p1.id }).first();
    expect(dbRow.lead_changes).toBe(0);

    const p2 = await uploadWalkthroughPhoto({
      estimateId: est.id,
      buffer: sampleJpeg,
      serviceKey: 'pest_control',
      title: 'Overhanging shrubs near eaves',
      finding: 'Foliage touches roofline beside back lanai.',
      protocolNote: 'Targeted perimeter barrier and trim recommendation.',
    }, { knex: trx });

    // Reorder [p2, p1] and verify list order.
    const reordered = await reorderWalkthroughPhotos({ estimateId: est.id, photoIds: [p2.id, p1.id] }, { knex: trx });
    expect(reordered.photos.map((p) => p.id)).toEqual([p2.id, p1.id]);

    // Reject disallowed copy on patch (annual wording + split access code).
    await expect(updateWalkthroughPhoto({
      estimateId: est.id,
      photoId: p1.id,
      patch: { finding: 'Saves $50 per year on your plan.' },
    }, { knex: trx })).rejects.toMatchObject({ statusCode: 400 });

    await expect(updateWalkthroughPhoto({
      estimateId: est.id,
      photoId: p1.id,
      patch: { title: 'Gate code', finding: '1234' },
    }, { knex: trx })).rejects.toMatchObject({ statusCode: 400 });

    // Explicit publish on sent estimate publishes both photos and reflects publishedCount in list.
    const pub = await publishWalkthroughPhotos(est.id, { knex: trx });
    expect(pub.publishedCount).toBe(2);
    expect((await listWalkthroughPhotos(est.id, { knex: trx })).publishedCount).toBe(2);

    // Fill to 6 photos and verify 7th is refused.
    for (let i = 0; i < 4; i += 1) {
      await uploadWalkthroughPhoto({ estimateId: est.id, buffer: sampleJpeg, serviceKey: 'general', title: `Area ${i + 3}` }, { knex: trx });
    }
    await expect(uploadWalkthroughPhoto({
      estimateId: est.id, buffer: sampleJpeg, serviceKey: 'general', title: 'Seventh photo',
    }, { knex: trx })).rejects.toMatchObject({ statusCode: 400 });

    // Delete photo removes DB row and calls S3 deletePhoto.
    const delRes = await deleteWalkthroughPhoto({ estimateId: est.id, photoId: p1.id }, { knex: trx });
    expect(delRes).toEqual({ deleted: true, id: p1.id });
    expect(PhotoService.deletePhoto).toHaveBeenCalledWith(uploadedKey);
  });

  test('isolates photos across customer reassignments and refuses draft explicit publish', async () => {
    const custA = await seedCustomer('Alpha', 'Homeowner');
    const custB = await seedCustomer('Bravo', 'Homeowner');
    const est = await seedEstimate({ customer_id: custA, status: 'draft' });

    const photoA = await uploadWalkthroughPhoto({
      estimateId: est.id,
      buffer: sampleJpeg,
      serviceKey: 'pest_control',
      title: 'Customer A perimeter',
    }, { knex: trx });

    // Draft estimates cannot explicit-publish without sending.
    await expect(publishWalkthroughPhotos(est.id, { knex: trx })).rejects.toMatchObject({ statusCode: 400 });

    // Pure hide (visibleToCustomer: false) works immediately even if stored draft caption now fails new scope.
    await trx('estimates').where({ id: est.id }).update({
      estimate_data: JSON.stringify({ result: { recurring: { services: [{ service: 'termite_bait' }] } } }),
    });
    await trx('estimate_walkthrough_photos').where({ id: photoA.id }).update({ finding: 'Free callbacks between visits.' });
    const hidden = await updateWalkthroughPhoto({
      estimateId: est.id, photoId: photoA.id, patch: { visibleToCustomer: false },
    }, { knex: trx });
    expect(hidden.visibleToCustomer).toBe(false);

    // Reassign estimate to Customer B: admin list, patch, and delete all refuse Customer A's photo.
    await trx('estimates').where({ id: est.id }).update({ customer_id: custB });
    const listB = await listWalkthroughPhotos(est.id, { knex: trx });
    expect(listB.photos).toEqual([]);
    await expect(updateWalkthroughPhoto({
      estimateId: est.id, photoId: photoA.id, patch: { title: 'Tampered title' },
    }, { knex: trx })).rejects.toMatchObject({ statusCode: 404 });
    await expect(deleteWalkthroughPhoto({
      estimateId: est.id, photoId: photoA.id,
    }, { knex: trx })).rejects.toMatchObject({ statusCode: 404 });
    expect(PhotoService.deletePhoto).not.toHaveBeenCalled();

    // Mid-upload reassignment rejects with 409 and cleans up the orphaned S3 object.
    PhotoService.putPhotoBuffer.mockImplementationOnce(async () => {
      await trx('estimates').where({ id: est.id }).update({ customer_id: custA });
    });
    await expect(uploadWalkthroughPhoto({
      estimateId: est.id, buffer: sampleJpeg, serviceKey: 'general', title: 'Raced upload',
    }, { knex: trx })).rejects.toMatchObject({ statusCode: 409 });
    expect(PhotoService.deletePhoto).toHaveBeenCalledTimes(1);

    // Expected origin mismatch rejects with 409 before inserting under FOR UPDATE.
    await expect(uploadWalkthroughPhoto({
      estimateId: est.id,
      buffer: sampleJpeg,
      serviceKey: 'general',
      title: 'Stale editor view',
      expectedOrigin: { customerId: custB },
    }, { knex: trx })).rejects.toMatchObject({ statusCode: 409 });
  });

  test('keeps AI drafts unreviewed on unchanged-text service updates and excludes suppressed photos from publishedCount', async () => {
    const est = await seedEstimate({
      status: 'sent',
      estimate_data: { result: { recurring: { services: [{ service: 'pest_control' }] } } },
    });
    const uploaded = await uploadWalkthroughPhoto({
      estimateId: est.id, buffer: sampleJpeg, serviceKey: 'pest_control', title: 'Side foundation gap', finding: 'Mulch piled against stucco.',
    }, { knex: trx });
    // Simulate unreviewed AI draft.
    await trx('estimate_walkthrough_photos').where({ id: uploaded.id }).update({ ai_generated: true, reviewed_at: null });

    // Changing only serviceKey while echoing unchanged caption strings must NOT mark reviewed.
    const moved = await updateWalkthroughPhoto({
      estimateId: est.id,
      photoId: uploaded.id,
      patch: { serviceKey: 'mosquito', title: 'Side foundation gap', finding: 'Mulch piled against stucco.', protocolNote: '' },
    }, { knex: trx });
    expect(moved.reviewedAt).toBeNull();
    expect(moved.serviceKey).toBe('mosquito');

    // Explicit markReviewed stamps reviewedAt; mosquito photo is not an active section so publishedCount stays 0.
    const reviewed = await updateWalkthroughPhoto({
      estimateId: est.id, photoId: uploaded.id, patch: { markReviewed: true },
    }, { knex: trx });
    expect(reviewed.reviewedAt).toBeTruthy();

    await publishWalkthroughPhotos(est.id, { knex: trx });
    expect((await listWalkthroughPhotos(est.id, { knex: trx })).publishedCount).toBe(0);

    // Move back to active section pest_control, republish -> publishedCount becomes 1; WDO surface suppresses to 0.
    await updateWalkthroughPhoto({ estimateId: est.id, photoId: uploaded.id, patch: { serviceKey: 'pest_control' } }, { knex: trx });
    await publishWalkthroughPhotos(est.id, { knex: trx });
    expect((await listWalkthroughPhotos(est.id, { knex: trx })).publishedCount).toBe(1);

    await trx('estimates').where({ id: est.id }).update({
      estimate_data: JSON.stringify({ result: { recurring: { services: [{ service: 'wdo_inspection' }] } } }),
    });
    expect((await listWalkthroughPhotos(est.id, { knex: trx })).publishedCount).toBe(0);
  });
});
