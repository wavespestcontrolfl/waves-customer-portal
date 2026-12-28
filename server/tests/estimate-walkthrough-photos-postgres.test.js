'use strict';

// Real migrated PostgreSQL, synthetic records, rolled back after every test.
// Proves:
//  - estimate_walkthrough_photos / snapshots / ai_runs tables migrate cleanly
//  - unreviewed AI drafts are excluded at freeze with explicit skippedReasons
//  - ordinary customer PDF downloads NEVER receive unpublished photos
//  - verified delivery PDF renders (deliveryRender + sending) resolve pending edits ahead of stale snapshots
//  - reassigning an estimate at the same address to a new customer refuses previous customer's photos
//  - explicit publish honors monotonic delivered_at and refuses overwriting a newer snapshot
//  - live hide/delete pulls immediately via snapshot intersection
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
  getViewUrl: jest.fn(async (key) => `https://signed.example/${encodeURIComponent(key)}`),
}));

const { randomUUID } = require('node:crypto');
const {
  freezeWalkthroughPhotosForEstimate,
  publishWalkthroughPhotos,
  walkthroughPhotosDocBlock,
} = require('../services/estimate-walkthrough-snapshot');

postgres('estimate_walkthrough_photos against migrated PostgreSQL', () => {
  let database;
  let trx;

  beforeAll(() => {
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
    jest.clearAllMocks();
  });

  afterEach(async () => {
    delete process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH;
    if (trx) await trx.rollback();
  });

  afterAll(async () => {
    await database?.destroy();
  });

  async function seedCustomer(firstName = 'Synthetic', lastName = 'Customer') {
    const id = randomUUID();
    await trx('customers').insert({
      id,
      first_name: firstName,
      last_name: lastName,
      email: `${id.slice(0, 8)}@example.invalid`,
      phone: '+19415550199',
    });
    return id;
  }

  async function seedEstimate(overrides = {}) {
    const id = randomUUID();
    const token = randomUUID().replace(/-/g, '');
    await trx('estimates').insert({
      id,
      token,
      customer_id: overrides.customer_id ?? null,
      customer_name: 'Synthetic Test Homeowner',
      customer_email: 'synthetic-walkthrough@example.test',
      address: overrides.address ?? '100 Test Oak Ln, Bradenton, FL 34212',
      status: overrides.status ?? 'draft',
      estimate_data: JSON.stringify(overrides.estimate_data ?? {}),
    });
    return trx('estimates').where({ id }).first();
  }

  async function seedPhoto(est, overrides = {}) {
    const id = randomUUID();
    const [row] = await trx('estimate_walkthrough_photos').insert({
      id,
      estimate_id: est.id,
      customer_id: overrides.customer_id !== undefined ? overrides.customer_id : (est.customer_id || null),
      lead_changes: overrides.lead_changes !== undefined
        ? overrides.lead_changes
        : (!est.customer_id && Number.isInteger(est.customer_changes) ? est.customer_changes : null),
      address_snapshot: overrides.address_snapshot ?? est.address,
      s3_key: overrides.s3_key ?? `estimate-walkthrough/${id}.jpg`,
      service_key: overrides.service_key ?? 'lawn_care',
      sort_order: overrides.sort_order ?? 0,
      title: overrides.title ?? 'Observed turf area',
      finding: overrides.finding ?? 'Damp soil observed beside fence.',
      protocol_note: overrides.protocol_note ?? 'Seasonal disease care.',
      ai_generated: overrides.ai_generated ?? false,
      reviewed_at: overrides.reviewed_at === undefined ? trx.fn.now() : overrides.reviewed_at,
      visible_to_customer: overrides.visible_to_customer ?? true,
    }).returning('*');
    return row;
  }

  test('a sanitation or exclusion quote with no photo of its own is reminded, and nothing else is', async () => {
    const { rodentQuoteNeedsPhotos } = require('../services/estimate-walkthrough-photos');
    const needs = (est) => rodentQuoteNeedsPhotos(est, { knex: trx });
    const sanitation = await seedEstimate({ estimate_data: { inputs: { svcRodentSanitation: true } } });
    const exclusion = await seedEstimate({ estimate_data: { inputs: { svcExclusion: true } } });
    expect(await needs(sanitation)).toBe(true);
    expect(await needs(exclusion)).toBe(true);
    expect(await needs(await seedEstimate({ estimate_data: { inputs: { svcPest: true, svcRodentTrap: true } } }))).toBe(false);

    await seedPhoto(exclusion, { address_snapshot: '999 Other Rd, Venice, FL 34285' });
    expect(await needs(exclusion)).toBe(true);
    await seedPhoto(exclusion);
    expect(await needs(exclusion)).toBe(false);
    expect(await needs(await seedEstimate({
      estimate_data: { inputs: { svcExclusion: true }, exclusionStudio: { pins: [{ photoKey: 'service-photos/exclusion-studio/x.jpg' }] } },
    }))).toBe(false);

    delete process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH;
    expect(await needs(sanitation)).toBe(false);
  });

  test('guards ordinary PDF downloads, serves resend delivery PDFs from pending edits, and pulls hidden/deleted rows', async () => {
    const est = await seedEstimate();
    const p1 = await seedPhoto(est, { sort_order: 0, title: 'Thin side turf' });
    const p2 = await seedPhoto(est, {
      sort_order: 1,
      service_key: 'pest_control',
      title: 'Shrub touching eaves',
      ai_generated: true,
      reviewed_at: null,
    });

    // Public token AND ordinary customer PDF download pin get {} when no frozen snapshot exists.
    expect(await walkthroughPhotosDocBlock(est, { knex: trx, staffPreview: false })).toEqual({});
    expect(await walkthroughPhotosDocBlock(est, {
      knex: trx,
      isPdfRenderPass: true,
      docRenderPin: { validThrough: null },
    })).toEqual({});

    // Verified staff preview sees reviewed p1 only.
    const staffPrev = await walkthroughPhotosDocBlock(est, { knex: trx, staffPreview: true });
    expect(staffPrev.walkthroughPhotos.preview).toBe(true);
    expect(staffPrev.walkthroughPhotos.items.map((i) => i.id)).toEqual([p1.id]);

    // Freeze on first send skips unreviewed AI row.
    const sentAt = new Date('2026-12-18T14:00:00Z').toISOString();
    const freeze1 = await freezeWalkthroughPhotosForEstimate(est, { deliveredAt: sentAt, knex: trx });
    expect(freeze1).toEqual({
      status: 'frozen',
      publishedCount: 1,
      skippedCount: 1,
      skippedReasons: ['unreviewed_ai'],
    });

    const sentEst = {
      ...est,
      status: 'sent',
      estimate_data: JSON.stringify({ deliveryState: { lastDeliveredAt: sentAt } }),
    };

    // Review p2 and edit p1 title before resend: ordinary view still sees old snapshot,
    // while verified delivery PDF render (status='sending' + deliveryRender=true) gets NEW pending edits.
    await trx('estimate_walkthrough_photos').where({ id: p1.id }).update({ title: 'Updated turf caption' });
    await trx('estimate_walkthrough_photos').where({ id: p2.id }).update({ reviewed_at: trx.fn.now() });

    const ordinaryBeforeResend = await walkthroughPhotosDocBlock(sentEst, { knex: trx, isPdfRenderPass: true, docRenderPin: { validThrough: null } });
    expect(ordinaryBeforeResend.walkthroughPhotos.items).toHaveLength(1);
    expect(ordinaryBeforeResend.walkthroughPhotos.items[0].title).toBe('Thin side turf');

    const resendDeliveryPdf = await walkthroughPhotosDocBlock({ ...sentEst, status: 'sending' }, {
      knex: trx,
      isPdfRenderPass: true,
      docRenderPin: { deliveryRender: true },
    });
    expect(resendDeliveryPdf.walkthroughPhotos.items.map((i) => i.id)).toEqual([p1.id, p2.id]);
    expect(resendDeliveryPdf.walkthroughPhotos.items[0].title).toBe('Updated turf caption');

    // Explicit publish updates snapshot cleanly and enforces monotonic delivered_at.
    await trx('estimates').where({ id: est.id }).update({ status: 'sent', estimate_data: sentEst.estimate_data });
    const pub = await publishWalkthroughPhotos(est.id, { knex: trx });
    expect(pub.publishedCount).toBe(2);

    // An older competing freeze cannot overwrite the newer published snapshot.
    const staleOverwrite = await freezeWalkthroughPhotosForEstimate(sentEst, { deliveredAt: '2026-12-18T13:00:00Z', knex: trx });
    expect(staleOverwrite.status).toBe('skipped');

    // Regulated certificate surfaces suppress walkthroughPhotos completely, even with a frozen snapshot.
    expect(await walkthroughPhotosDocBlock(sentEst, { knex: trx, regulatedSurface: true })).toEqual({});
    expect(await walkthroughPhotosDocBlock({ ...sentEst, status: 'sending' }, {
      knex: trx,
      regulatedSurface: true,
      isPdfRenderPass: true,
      docRenderPin: { deliveryRender: true },
    })).toEqual({});

    // Explicit clear via publish persists empty snapshot watermark so older freezes cannot resurrect photos.
    await trx('estimate_walkthrough_photos').where({ id: p1.id }).update({ visible_to_customer: false });
    await trx('estimate_walkthrough_photos').where({ id: p2.id }).update({ visible_to_customer: false });
    const clearedPub = await publishWalkthroughPhotos(est.id, { knex: trx });
    expect(clearedPub.status).toBe('cleared');
    expect(clearedPub.publishedCount).toBe(0);
    expect(await walkthroughPhotosDocBlock(sentEst, { knex: trx })).toEqual({});

    await trx('estimate_walkthrough_photos').where({ id: p1.id }).update({ visible_to_customer: true });
    const staleAfterClear = await freezeWalkthroughPhotosForEstimate(sentEst, { deliveredAt: '2026-12-18T13:00:00Z', knex: trx });
    expect(staleAfterClear.status).toBe('skipped');
    expect(await walkthroughPhotosDocBlock(sentEst, { knex: trx })).toEqual({});

    // Re-publish p1 & p2, prove delivery PDF capture freezes pre-handoff captions even if an edit lands mid-send,
    // and verify live instant pull on hide and delete.
    await trx('estimate_walkthrough_photos').where({ id: p2.id }).update({ visible_to_customer: true });
    const repub = await publishWalkthroughPhotos(est.id, { knex: trx });
    expect(repub.publishedCount).toBe(2);

    const deliveryCapture = { result: null };
    const preHandoff = await walkthroughPhotosDocBlock({ ...sentEst, status: 'sending' }, {
      knex: trx,
      isPdfRenderPass: true,
      docRenderPin: { deliveryRender: true },
      deliveryWalkthroughCapture: deliveryCapture,
    });
    expect(preHandoff.walkthroughPhotos.items[0].title).toBe('Updated turf caption');
    await trx('estimate_walkthrough_photos').where({ id: p1.id }).update({ title: 'Post-handoff draft edit' });
    const capturedFreeze = await freezeWalkthroughPhotosForEstimate(sentEst, {
      deliveredAt: new Date(Date.parse(repub.publishedAt) + 2000).toISOString(),
      knex: trx,
      capturedRef: { walkthroughCaptured: deliveryCapture.result },
    });
    expect(capturedFreeze.status).toBe('frozen');
    expect((await walkthroughPhotosDocBlock(sentEst, { knex: trx })).walkthroughPhotos.items[0].title).toBe('Updated turf caption');

    await trx('estimate_walkthrough_photos').where({ id: p2.id }).update({ visible_to_customer: false });
    expect((await walkthroughPhotosDocBlock(sentEst, { knex: trx })).walkthroughPhotos.items.map((i) => i.id)).toEqual([p1.id]);

    await trx('estimate_walkthrough_photos').where({ id: p1.id }).del();
    expect(await walkthroughPhotosDocBlock(sentEst, { knex: trx })).toEqual({});
  });

  test('blocks customer reassignment at the same address, enforces estimate-wide guarantee scope, and keeps first lead conversion', async () => {
    const custA = await seedCustomer('Synthetic', 'Alpha');
    const custB = await seedCustomer('Synthetic', 'Bravo');
    const estA = await seedEstimate({
      customer_id: custA,
      address: '100 Test Oak Ln, Bradenton, FL 34212',
    });
    await seedPhoto(estA, { customer_id: custA, service_key: 'general', title: 'Customer A yard' });

    // Reassign estimate at the SAME address to Customer B and re-send: Customer A's photo is refused!
    await trx('estimates').where({ id: estA.id }).update({ customer_id: custB });
    const reassignedEst = await trx('estimates').where({ id: estA.id }).first();
    const sentAt = new Date('2026-12-18T15:00:00Z').toISOString();
    const freezeReassigned = await freezeWalkthroughPhotosForEstimate(reassignedEst, { deliveredAt: sentAt, knex: trx });
    expect(freezeReassigned).toEqual({
      status: 'cleared',
      publishedCount: 0,
      skippedCount: 1,
      skippedReasons: ['different_customer'],
    });
    expect(await walkthroughPhotosDocBlock({ ...reassignedEst, estimate_data: JSON.stringify({ deliveryState: { lastDeliveredAt: sentAt } }) }, { knex: trx })).toEqual({});

    // Lead estimate -> first customer conversion (customer_changes 0 -> 1 via DB trigger) keeps lead's photo; 2nd reassignment drops it.
    const leadEst = await seedEstimate({ customer_id: null });
    await seedPhoto(leadEst, { customer_id: null, lead_changes: 0, service_key: 'general', title: 'Lead walk photo' });
    await freezeWalkthroughPhotosForEstimate(leadEst, { deliveredAt: sentAt, knex: trx });

    await trx('estimates').where({ id: leadEst.id }).update({ customer_id: custA });
    const firstCustRow = await trx('estimates').where({ id: leadEst.id }).first();
    expect(firstCustRow.customer_changes).toBe(1);
    const firstCust = { ...firstCustRow, estimate_data: JSON.stringify({ deliveryState: { lastDeliveredAt: sentAt } }) };
    expect((await walkthroughPhotosDocBlock(firstCust, { knex: trx })).walkthroughPhotos.items).toHaveLength(1);

    await trx('estimates').where({ id: leadEst.id }).update({ customer_id: custB });
    const secondCustRow = await trx('estimates').where({ id: leadEst.id }).first();
    expect(secondCustRow.customer_changes).toBe(2);
    const secondCust = { ...secondCustRow, estimate_data: JSON.stringify({ deliveryState: { lastDeliveredAt: sentAt } }) };
    expect(await walkthroughPhotosDocBlock(secondCust, { knex: trx })).toEqual({});

    // Unlinking back to null (customer_changes = 3) must NOT resurrect lead photo from lead_changes = 0.
    await trx('estimates').where({ id: leadEst.id }).update({ customer_id: null });
    const unlinkedRow = await trx('estimates').where({ id: leadEst.id }).first();
    expect(unlinkedRow.customer_changes).toBe(3);
    expect(await walkthroughPhotosDocBlock({ ...unlinkedRow, estimate_data: JSON.stringify({ deliveryState: { lastDeliveredAt: sentAt } }) }, { knex: trx })).toEqual({});

    // Conflicting ZIP change hides photo whose own address_snapshot carried the original ZIP.
    const noZipEst = await seedEstimate({ address: '100 Test Oak Ln, Bradenton, FL' });
    await seedPhoto(noZipEst, { address_snapshot: '100 Test Oak Ln, Bradenton, FL 34212', title: 'Original ZIP yard' });
    await freezeWalkthroughPhotosForEstimate(noZipEst, { deliveredAt: sentAt, knex: trx });
    expect((await walkthroughPhotosDocBlock({
      ...noZipEst,
      address: '100 Test Oak Ln, Bradenton, FL 34205',
      estimate_data: JSON.stringify({ deliveryState: { lastDeliveredAt: sentAt } }),
    }, { knex: trx }))).toEqual({});

    // Estimate-wide guarantee scope blocks general free-callback caption on a termite estimate via authoritative classifier.
    const termiteEst = await seedEstimate({
      estimate_data: { result: { recurring: { services: [{ service: 'termite_bait' }] } } },
    });
    await seedPhoto(termiteEst, { service_key: 'general', finding: 'Free callbacks anytime between scheduled checks.' });
    const termiteFreeze = await freezeWalkthroughPhotosForEstimate(termiteEst, { deliveredAt: sentAt, knex: trx });
    expect(termiteFreeze).toEqual({
      status: 'cleared',
      publishedCount: 0,
      skippedCount: 1,
      skippedReasons: ['invalid_copy'],
    });
  });
});
