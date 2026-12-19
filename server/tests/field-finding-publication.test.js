'use strict';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/waveguard-existing-services', () => ({
  ...jest.requireActual('../services/waveguard-existing-services'),
  loadOwnedRecurringServiceKeys: jest.fn(async () => []),
}));

const featureGates = require('../config/feature-gates');
const pub = require('../services/field-finding-publication');
const { loadOwnedRecurringServiceKeys } = require('../services/waveguard-existing-services');
const { documentInputProjection } = require('../services/estimate-email-pdf');
const { noVisitLineFor } = require('../services/estimate-no-visit-line');
const { _copy: MIGRATION_COPY } = require('../models/migrations/20261218140000_yard_finding_estimate_templates');
const secondLook = require('../services/estimate-second-look');
const { basicLeadWinbackBlock } = require('../services/lead-followup-queue');

const VALID_PHOTO_ID = '11111111-2222-4333-8444-555555555555';
const VALID_PHOTO_KEY = `service-photos/field-findings/visit-42/${VALID_PHOTO_ID}.jpg`;

function makeEstimate(overrides = {}) {
  const baseData = {
    fieldSpotFlag: {
      leadId: 'lead-1',
      serviceId: 'visit-42',
      serviceDate: '2026-12-15', // Tuesday
      serviceKey: 'lawn_care',
      serviceLabel: 'Lawn Care',
      observationKey: 'spreading_weeds',
      observationLabel: 'Weeds spreading in lawn',
      photoId: VALID_PHOTO_ID,
      photoKey: VALID_PHOTO_KEY,
      showPhotoToCustomer: false,
      note: 'Internal tech note: dog in backyard',
      spottedBy: 'Adam',
    },
    ...(overrides.data || {}),
  };
  return {
    id: 'est-1',
    token: 'tok-1',
    status: 'sent',
    source: 'field_spot_flag',
    category: 'RESIDENTIAL',
    customer_id: 'cust-1',
    customer_phone: '(941) 555-0199',
    customer_email: 'homeowner@example.com',
    address: '100 Main St, Bradenton, FL 34205',
    expires_at: new Date(Date.now() + 7 * 86400000).toISOString(),
    archived_at: null,
    estimate_data: JSON.stringify(baseData),
    ...overrides,
  };
}

function makeMockKnex(handlers = {}) {
  const fn = (table) => {
    const chain = {};
    for (const m of ['where', 'whereRaw', 'whereNull', 'whereNotIn', 'whereIn', 'leftJoin', 'join', 'forUpdate', 'select', 'orderBy', 'limit', 'count', 'modify']) {
      chain[m] = () => chain;
    }
    chain.first = async (...cols) => {
      if (handlers.onSelect) handlers.onSelect(table, cols);
      if (typeof handlers[table] === 'function') return handlers[table](cols);
      if (handlers[table] !== undefined) return handlers[table];
      if (table === 'customers as c' && Array.isArray(handlers['customers as c_list'])) return handlers['customers as c_list'].find((r) => r.id === 'cust-1') || handlers['customers as c_list'][0] || null;
      return null;
    };
    chain.update = async (patch) => {
      if (handlers.onUpdate) handlers.onUpdate(table, patch);
      return 1;
    };
    chain.then = (resolve) => Promise.resolve(typeof handlers[`${table}_list`] === 'function' ? handlers[`${table}_list`]() : (handlers[`${table}_list`] ?? [])).then(resolve);
    return chain;
  };
  fn.fn = { now: () => new Date() };
  fn.raw = (sql) => ({ toString: () => sql });
  fn.transaction = async (cb) => cb(fn);
  return fn;
}

describe('GATE_FIELD_FINDING_ESTIMATE_PHOTOS & yard-finding publication guards', () => {
  let prevGate;
  beforeEach(() => {
    prevGate = process.env.GATE_FIELD_FINDING_ESTIMATE_PHOTOS;
    delete process.env.GATE_FIELD_FINDING_ESTIMATE_PHOTOS;
    loadOwnedRecurringServiceKeys.mockResolvedValue([]);
  });
  afterEach(() => {
    if (prevGate === undefined) delete process.env.GATE_FIELD_FINDING_ESTIMATE_PHOTOS;
    else process.env.GATE_FIELD_FINDING_ESTIMATE_PHOTOS = prevGate;
  });

  test('gate defaults to off (dark), pilot restricts capture bar to admin, true opens to all techs', () => {
    expect(featureGates.fieldFindingEstimatePhotosMode()).toBe('off');
    expect(featureGates.fieldFindingEstimatePhotosLive()).toBe(false);
    expect(featureGates.fieldFindingBarAllowedForRole('admin')).toBe(true);
    expect(featureGates.fieldFindingBarAllowedForRole('technician')).toBe(false);

    process.env.GATE_FIELD_FINDING_ESTIMATE_PHOTOS = 'pilot';
    expect(featureGates.fieldFindingEstimatePhotosMode()).toBe('pilot');
    expect(featureGates.fieldFindingEstimatePhotosLive()).toBe(true);
    expect(featureGates.fieldFindingBarAllowedForRole('admin')).toBe(true);
    expect(featureGates.fieldFindingBarAllowedForRole('technician')).toBe(false);

    process.env.GATE_FIELD_FINDING_ESTIMATE_PHOTOS = 'true';
    expect(featureGates.fieldFindingEstimatePhotosMode()).toBe('true');
    expect(featureGates.fieldFindingBarAllowedForRole('technician')).toBe(true);

    // Unrecognized values (including 'live') fail closed to 'off'
    process.env.GATE_FIELD_FINDING_ESTIMATE_PHOTOS = 'live';
    expect(featureGates.fieldFindingEstimatePhotosMode()).toBe('off');
    expect(featureGates.fieldFindingEstimatePhotosLive()).toBe(false);
  });

  test('kill switch OFF hides customer yard photo even on already-sent estimates with frozen photo', async () => {
      const est = makeEstimate({
      data: {
        fieldSpotFlag: {
          serviceId: 'visit-42', serviceDate: '2026-12-15', serviceKey: 'lawn_care',
          photoId: VALID_PHOTO_ID, photoKey: VALID_PHOTO_KEY, showPhotoToCustomer: true,
        },
        fieldFindingPhotoFrozen: {
          version: 1, photoId: VALID_PHOTO_ID, photoKey: VALID_PHOTO_KEY,
          serviceId: 'visit-42', serviceDate: '2026-12-15', serviceKey: 'lawn_care',
          serviceLabel: 'Lawn Care', observationKey: 'spreading_weeds', observationLabel: 'Weeds spreading in lawn',
          customerId: 'cust-1', address: '100 Main St, Bradenton, FL 34205',
          deliveredAt: new Date().toISOString(),
        },
      },
    });
    const signPhotoKey = jest.fn(async () => 'https://signed.example/yard.jpg');

    // Gate OFF -> hidden immediately (instant kill switch)
    expect(await pub.fieldFindingPhotoDocBlock(est, { signPhotoKey })).toEqual({});
    expect(signPhotoKey).not.toHaveBeenCalled();

    // Gate PILOT -> visible with 20-min presigned URL and zero raw photoKey or tech note
    process.env.GATE_FIELD_FINDING_ESTIMATE_PHOTOS = 'pilot';
    const block = await pub.fieldFindingPhotoDocBlock(est, { signPhotoKey });
    expect(block.fieldFindingPhoto).toEqual({
      photoId: VALID_PHOTO_ID,
      photoUrl: 'https://signed.example/yard.jpg',
      serviceKey: 'lawn_care',
      serviceLabel: 'Lawn Care',
      observationLabel: 'Weeds spreading in lawn',
      serviceDate: '2026-12-15',
      visitWeekday: 'Tuesday',
    });
    expect(block.fieldFindingPhoto.photoKey).toBeUndefined();
    expect(block.fieldFindingPhoto.note).toBeUndefined();

    // Property or customer drift, staff unchecking showPhotoToCustomer, OR newer lastDeliveredAt after failed freeze hides frozen photo immediately
    expect(await pub.fieldFindingPhotoDocBlock({ ...est, address: '999 Other Rd, Sarasota, FL 34236' }, { signPhotoKey })).toEqual({});
    expect(await pub.fieldFindingPhotoDocBlock({ ...est, customer_id: 'cust-other' }, { signPhotoKey })).toEqual({});
    const staleFreezeData = JSON.parse(est.estimate_data);
    staleFreezeData.deliveryState = { lastDeliveredAt: new Date(Date.now() + 60000).toISOString() };
    expect(await pub.fieldFindingPhotoDocBlock({ ...est, estimate_data: JSON.stringify(staleFreezeData) }, { signPhotoKey })).toEqual({});
    const uncheckedData = JSON.parse(est.estimate_data);
    uncheckedData.fieldSpotFlag.showPhotoToCustomer = false;
    expect(await pub.fieldFindingPhotoDocBlock({ ...est, estimate_data: JSON.stringify(uncheckedData) }, { signPhotoKey })).toEqual({});
  });

  test('default OFF showPhotoToCustomer never freezes or renders customer photo', async () => {
    process.env.GATE_FIELD_FINDING_ESTIMATE_PHOTOS = 'pilot';
    const est = makeEstimate(); // showPhotoToCustomer: false
    const signPhotoKey = jest.fn(async () => 'https://signed.example/yard.jpg');
    expect(await pub.fieldFindingPhotoDocBlock(est, { signPhotoKey, staffPreview: true })).toEqual({});
    expect(signPhotoKey).not.toHaveBeenCalled();

    let savedPatch = null;
    const knex = makeMockKnex({
      estimates: { id: 'est-1', estimate_data: est.estimate_data },
      onUpdate: (_t, patch) => { savedPatch = patch; },
    });
    const outcome = await pub.freezeFieldFindingPhotoForEstimate(est, { deliveredAt: new Date().toISOString(), knex });
    expect(outcome).toBe('cleared');
    expect(JSON.parse(savedPatch.estimate_data).fieldFindingPhotoFrozen).toBeUndefined();

    // Even if locked DB row was toggled ON mid-flight after delivery started, unapproved claimed snapshot never freezes photo
    const midFlightRow = JSON.parse(est.estimate_data);
    midFlightRow.fieldSpotFlag.showPhotoToCustomer = true;
    midFlightRow.fieldSpotFlag.boundCustomerId = 'cust-1';
    midFlightRow.fieldSpotFlag.boundAddress = '100 Main St, Bradenton, FL 34205';
    let midFlightPatch = null;
    const midKnex = makeMockKnex({
      estimates: { id: 'est-1', customer_id: 'cust-1', address: '100 Main St, Bradenton, FL 34205', estimate_data: JSON.stringify(midFlightRow) },
      onUpdate: (_t, patch) => { midFlightPatch = patch; },
    });
    expect(await pub.freezeFieldFindingPhotoForEstimate(est, { deliveredAt: new Date().toISOString(), knex: midKnex })).toBe('cleared');
    expect(JSON.parse(midFlightPatch.estimate_data).fieldFindingPhotoFrozen).toBeUndefined();
  });

  test('admin toggle blocks while gate OFF, rejects non-preset captions, and post-send removePhoto hides immediately', async () => {
    const est = makeEstimate({
      data: {
        fieldSpotFlag: {
          serviceId: 'visit-42', serviceDate: '2026-12-15', serviceKey: 'termite',
          photoId: VALID_PHOTO_ID, photoKey: VALID_PHOTO_KEY, showPhotoToCustomer: true,
        },
        fieldFindingPhotoFrozen: {
          version: 1, photoId: VALID_PHOTO_ID, photoKey: VALID_PHOTO_KEY,
          serviceId: 'visit-42', serviceDate: '2026-12-15', serviceKey: 'termite',
          serviceLabel: 'Termite Control', deliveredAt: new Date().toISOString(),
        },
      },
    });
    let currentData = est.estimate_data;
    const knex = makeMockKnex({
      estimates: () => ({ id: 'est-1', estimate_data: currentData }),
      onUpdate: (_t, patch) => { currentData = patch.estimate_data; },
    });

    // Gate OFF blocks enabling customer visibility
    const dark = await pub.updateFieldFindingPhotoSettings(knex, 'est-1', { showPhotoToCustomer: true });
    expect(dark).toMatchObject({ ok: false, status: 403, code: 'GATE_DARK' });

    // Gate PILOT rejects arbitrary termite diagnosis captions (FL WDO guard)
    process.env.GATE_FIELD_FINDING_ESTIMATE_PHOTOS = 'pilot';
    const badObs = await pub.updateFieldFindingPhotoSettings(knex, 'est-1', { observationKey: 'active_termite_infestation' });
    expect(badObs).toMatchObject({ ok: false, status: 400, code: 'INVALID_OBSERVATION' });

    const okObs = await pub.updateFieldFindingPhotoSettings(knex, 'est-1', { observationKey: 'wood_moisture_check' });
    expect(okObs).toMatchObject({ ok: true, fieldFinding: { observationKey: 'wood_moisture_check', observationLabel: 'Exterior area to inspect' } });

    // Temporary uncheck (showPhotoToCustomer: false) hides frozen photo immediately without permanently locking out re-approval
    const unchecked = await pub.updateFieldFindingPhotoSettings(makeMockKnex({
      estimates: () => ({ id: 'est-1', customer_id: 'cust-1', address: '100 Main St, Bradenton, FL 34205', estimate_data: currentData }),
      onUpdate: (_t, patch) => { currentData = patch.estimate_data; },
    }), 'est-1', { showPhotoToCustomer: false });
    expect(unchecked).toMatchObject({ ok: true, fieldFinding: { showPhotoToCustomer: false, photoRemoved: false } });
    expect(JSON.parse(currentData).fieldFindingPhotoFrozen).toBeUndefined();
    expect(await pub.fieldFindingPhotoDocBlock({ ...est, estimate_data: currentData }, { signPhotoKey: async () => 'https://signed.example/yard.jpg' })).toEqual({});

    // Re-checking showPhotoToCustomer: true before resending restores preview cleanly (not stuck behind removed: true)
    const rechecked = await pub.updateFieldFindingPhotoSettings(makeMockKnex({
      estimates: () => ({ id: 'est-1', customer_id: 'cust-1', address: '100 Main St, Bradenton, FL 34205', estimate_data: currentData }),
      onUpdate: (_t, patch) => { currentData = patch.estimate_data; },
    }), 'est-1', { showPhotoToCustomer: true });
    expect(rechecked).toMatchObject({ ok: true, fieldFinding: { showPhotoToCustomer: true, photoRemoved: false } });
    const rePreview = await pub.fieldFindingPhotoDocBlock({ ...est, estimate_data: currentData }, { staffPreview: true, signPhotoKey: async () => 'https://signed.example/yard.jpg' });
    expect(rePreview.fieldFindingPhoto?.photoUrl).toBe('https://signed.example/yard.jpg');

    // Post-send permanent takedown hides frozen photo immediately and blocks re-enabling
    const removed = await pub.updateFieldFindingPhotoSettings(knex, 'est-1', { removePhoto: true, actor: 'adam' });
    expect(removed).toMatchObject({ ok: true, fieldFinding: { showPhotoToCustomer: false, photoRemoved: true } });
    const afterRemove = await pub.fieldFindingPhotoDocBlock({ ...est, estimate_data: currentData }, { signPhotoKey: async () => 'https://signed.example/yard.jpg' });
    expect(afterRemove).toEqual({});
    const cannotReenable = await pub.updateFieldFindingPhotoSettings(makeMockKnex({
      estimates: () => ({ id: 'est-1', customer_id: 'cust-1', address: '100 Main St, Bradenton, FL 34205', estimate_data: currentData }),
    }), 'est-1', { showPhotoToCustomer: true });
    expect(cannotReenable).toMatchObject({ ok: false, status: 400, code: 'PHOTO_UNAVAILABLE' });
  });

  test('expired, declined, and voided estimates stop issuing image URLs; PDF render fails closed on S3 sign failure', async () => {
    process.env.GATE_FIELD_FINDING_ESTIMATE_PHOTOS = 'pilot';
    const frozen = {
      version: 1, photoId: VALID_PHOTO_ID, photoKey: VALID_PHOTO_KEY,
      serviceId: 'visit-42', serviceDate: '2026-12-15', serviceKey: 'lawn_care',
      serviceLabel: 'Lawn Care', deliveredAt: new Date().toISOString(),
    };
    const signPhotoKey = jest.fn(async () => 'https://signed.example/yard.jpg');

    for (const status of ['expired', 'declined', 'voided']) {
      const est = makeEstimate({ status, data: { fieldFindingPhotoFrozen: frozen } });
      expect(await pub.fieldFindingPhotoDocBlock(est, { signPhotoKey })).toEqual({});
    }
    const pastExpiry = makeEstimate({ status: 'sent', expires_at: new Date(Date.now() - 3600000).toISOString(), data: { fieldFindingPhotoFrozen: frozen } });
    expect(await pub.fieldFindingPhotoDocBlock(pastExpiry, { signPhotoKey })).toEqual({});
    expect(signPhotoKey).not.toHaveBeenCalled();

    // PDF pass sign failure throws fail-closed server-side error (never ships PDF missing promised photo)
    const activeEst = makeEstimate({
      data: {
        fieldSpotFlag: { serviceId: 'visit-42', serviceDate: '2026-12-15', serviceKey: 'lawn_care', photoId: VALID_PHOTO_ID, photoKey: VALID_PHOTO_KEY, showPhotoToCustomer: true, boundCustomerId: 'cust-1', boundAddress: '100 Main St, Bradenton, FL 34205' },
        fieldFindingPhotoFrozen: { ...frozen, customerId: 'cust-1', address: '100 Main St, Bradenton, FL 34205' },
      },
    });
    await expect(pub.fieldFindingPhotoDocBlock(activeEst, { isPdfRenderPass: true, signPhotoKey: async () => null })).rejects.toMatchObject({ code: 'YARD_FINDING_PHOTO_SIGN_FAILED' });
  });

  test('SMS and email wording obey copy guards: omit photo mention when unchecked, zero today/WaveGuard/attached/prices', () => {
    process.env.GATE_FIELD_FINDING_ESTIMATE_PHOTOS = 'pilot';
    const noPhotoEst = makeEstimate();
    const withPhotoEst = makeEstimate({
      data: {
        fieldSpotFlag: {
          serviceId: 'visit-42', serviceDate: '2026-12-15', serviceKey: 'termite',
          photoId: VALID_PHOTO_ID, photoKey: VALID_PHOTO_KEY, showPhotoToCustomer: true,
          boundCustomerId: 'cust-1', boundAddress: '100 Main St, Bradenton, FL 34205',
        },
      },
    });

    // PR 2B ships customer Web+PDF renderers so with-photo copy is active when photo is approved
    expect(pub.CUSTOMER_PHOTO_RENDERER_READY).toBe(true);
    expect(pub.yardFindingSmsSpec(noPhotoEst)).toEqual({
      key: 'estimate_sent_yard_finding',
      withPhoto: false,
      vars: { visit_day_phrase: 'on Tuesday', finding_phrase: 'lawn care needs' },
    });
    expect(pub.yardFindingEmailVariables(noPhotoEst).yard_finding_photo_note).toBe('');
    expect(pub.yardFindingSmsSpec(withPhotoEst)).toEqual({
      key: 'estimate_sent_yard_finding_photo',
      withPhoto: true,
      vars: { visit_day_phrase: 'on Tuesday', finding_phrase: 'an exterior area to inspect' },
    });
    expect(pub.yardFindingEmailVariables(withPhotoEst).yard_finding_photo_note).toContain('photo');

    // Explicit rendererReady: false fallback still suppresses photo-claim copy cleanly
    expect(pub.yardFindingSmsSpec(withPhotoEst, { rendererReady: false }).withPhoto).toBe(false);
    expect(pub.yardFindingEmailVariables(withPhotoEst, { rendererReady: false }).yard_finding_photo_note).toBe('');

    // Verify seeded SMS templates against copy rules
    const noPhotoBody = MIGRATION_COPY.SMS_TEMPLATES.find((t) => t.template_key === 'estimate_sent_yard_finding').body;
    const withPhotoBody = MIGRATION_COPY.SMS_TEMPLATES.find((t) => t.template_key === 'estimate_sent_yard_finding_photo').body;
    expect(noPhotoBody.toLowerCase()).not.toContain('photo');
    expect(withPhotoBody.toLowerCase()).toContain('photo');
    for (const body of [noPhotoBody, withPhotoBody]) {
      expect(body).toContain("it's Waves");
      expect(body).toContain('Reply STOP to opt out.');
      expect(body).not.toMatch(/\b(today|waveguard|attached|adam|benetti|termite)\b/i);
      expect(body).not.toContain('$');
    }

    // Verify email template blocks carry zero prices and omit photo note when unchecked
    const emailVarsNoPhoto = pub.yardFindingEmailVariables(noPhotoEst, { rendererReady: true });
    expect(emailVarsNoPhoto.yard_finding_photo_note).toBe('');
    const emailVarsPhoto = pub.yardFindingEmailVariables(withPhotoEst, { rendererReady: true });
    expect(emailVarsPhoto.yard_finding_photo_note).toContain('photo');
    const serializedEmailBlocks = JSON.stringify(MIGRATION_COPY.EMAIL_BLOCKS);
    expect(serializedEmailBlocks).not.toContain('price_summary');
    expect(serializedEmailBlocks).not.toMatch(/\b(today|waveguard|adam)\b/i);
  });

  test('nextEligibleYardFindingSendAt defaults to next 9:00 AM ET and skips Big-6 holidays', () => {
    // Tuesday afternoon -> Wednesday 9:00 AM ET
    const tueAfternoon = new Date('2026-12-15T19:30:00Z'); // 2:30 PM EST
    const nextWed = pub.nextEligibleYardFindingSendAt(tueAfternoon);
    expect(nextWed.toISOString()).toBe('2026-12-16T14:00:00.000Z'); // 9:00 AM EST

    // Christmas Eve afternoon -> skips Christmas Day (Dec 25) -> Dec 26 9:00 AM ET
    const xmasEve = new Date('2026-12-24T19:00:00Z');
    const afterXmas = pub.nextEligibleYardFindingSendAt(xmasEve);
    expect(afterXmas.toISOString()).toBe('2026-12-26T14:00:00.000Z');

    // New Year's Eve afternoon -> skips Jan 1 -> Jan 2 9:00 AM ET
    const nye = new Date('2026-12-31T18:00:00Z');
    const afterNyd = pub.nextEligibleYardFindingSendAt(nye);
    expect(afterNyd.toISOString()).toBe('2027-01-02T14:00:00.000Z');
  });

  test('send-time guards enforce marketing SMS consent, Florida 3/24h cap, holiday defer, stale fence, visit & customer status', async () => {
    process.env.GATE_FIELD_FINDING_ESTIMATE_PHOTOS = 'pilot';
    const est = makeEstimate({ scheduled_at: '2026-12-16T14:00:00Z' });

    // 1. Quiet hours on scheduled run -> defers to next 9 AM ET
    const nightKnex = makeMockKnex({});
    const night = await pub.evaluateYardFindingSendGuards(nightKnex, est, {
      sendMethod: 'both', now: new Date('2026-12-16T02:00:00Z'), isScheduledRun: true, // 9:00 PM EST
    });
    expect(night).toMatchObject({ ok: false, code: 'YARD_FINDING_DEFERRED_WINDOW' });
    expect(night.deferTo).toBeInstanceOf(Date);

    // 2. Stale >24h past original scheduled_at (even if deferred) -> blocks replay; commercial proposal mode -> refused
    const stale = await pub.evaluateYardFindingSendGuards(nightKnex, est, {
      sendMethod: 'both', now: new Date('2026-12-18T15:00:00Z'), isScheduledRun: true,
    });
    expect(stale).toMatchObject({ ok: false, code: 'YARD_FINDING_STALE_SCHEDULE' });
    const deferredPastOriginal = makeEstimate({
      scheduled_at: '2026-12-18T14:00:00Z',
      data: { manualSendAttempts: [{ scheduleReview: { scheduledAt: '2026-12-18T14:00:00.000Z', originalScheduledAt: '2026-12-16T14:00:00.000Z' } }] },
    });
    expect(await pub.evaluateYardFindingSendGuards(nightKnex, deferredPastOriginal, {
      sendMethod: 'both', now: new Date('2026-12-18T14:05:00Z'), isScheduledRun: true,
    })).toMatchObject({ ok: false, code: 'YARD_FINDING_STALE_SCHEDULE' });
    const proposalYardEst = makeEstimate({ data: { proposal: { enabled: true } } });
    expect(await pub.evaluateYardFindingSendGuards(nightKnex, proposalYardEst, {
      sendMethod: 'email', now: new Date('2026-12-16T14:05:00Z'),
    })).toMatchObject({ ok: false, code: 'YARD_FINDING_PROPOSAL_UNSUPPORTED' });

    // 3. Reopened/undone source visit, missing serviceId, OR unscoped multi-property visit -> blocks
    const reopenedKnex = makeMockKnex({
      customers: { id: 'cust-1', deleted_at: null, active: true, pipeline_stage: 'active_customer', address_line1: '100 Main St', city: 'Bradenton', zip: '34205' },
      scheduled_services: { id: 'visit-42', customer_id: 'cust-1', status: 'scheduled' },
    });
    const reopened = await pub.evaluateYardFindingSendGuards(reopenedKnex, est, {
      sendMethod: 'both', now: new Date('2026-12-16T14:05:00Z'), isScheduledRun: true,
    });
    expect(reopened).toMatchObject({ ok: false, code: 'YARD_FINDING_VISIT_NOT_COMPLETED' });

    const missingVisitEst = makeEstimate({ data: { fieldSpotFlag: { serviceId: null, serviceKey: 'lawn_care' } } });
    expect(await pub.evaluateYardFindingSendGuards(reopenedKnex, missingVisitEst, {
      sendMethod: 'email', now: new Date('2026-12-16T14:05:00Z'),
    })).toMatchObject({ ok: false, code: 'YARD_FINDING_VISIT_NOT_COMPLETED' });

    const unscopedVisitKnex = makeMockKnex({
      customers: { id: 'cust-1', deleted_at: null, active: true, pipeline_stage: 'active_customer', address_line1: '100 Main St', city: 'Bradenton', zip: '34205' },
      scheduled_services: { id: 'visit-42', customer_id: 'cust-1', status: 'completed' },
    });
    expect(await pub.evaluateYardFindingSendGuards(unscopedVisitKnex, est, {
      sendMethod: 'email', now: new Date('2026-12-16T14:05:00Z'),
      deps: { customerHasOnlyPrimaryPremises: async () => false },
    })).toMatchObject({ ok: false, code: 'YARD_FINDING_PROPERTY_MISMATCH' });
    expect(await pub.evaluateYardFindingSendGuards(unscopedVisitKnex, est, {
      sendMethod: 'email', now: new Date('2026-12-16T14:05:00Z'),
      deps: { customerHasOnlyPrimaryPremises: async () => true },
    })).toMatchObject({ ok: true });

    // Multi-property grouped send containing a yard-finding estimate -> refused cleanly
    expect(await pub.evaluateYardFindingSendGuards(reopenedKnex, { ...est, estimate_group_id: 'grp-1' }, {
      sendMethod: 'both', now: new Date('2026-12-16T14:05:00Z'),
    })).toMatchObject({ ok: false, code: 'YARD_FINDING_GROUPED_UNSUPPORTED' });

    // 4. Customer already owns the quoted service -> blocks (and passes property streetScope; fails closed on lookup error)
    const selectedCols = [];
    loadOwnedRecurringServiceKeys.mockResolvedValueOnce(['lawn_care']);
    const ownedKnex = makeMockKnex({
      onSelect: (t, cols) => selectedCols.push([t, cols]),
      scheduled_services: { id: 'visit-42', customer_id: 'cust-1', status: 'completed', service_address_line1: '100 Main St', service_address_city: 'Bradenton', service_address_zip: '34205' },
      customers: { id: 'cust-1', deleted_at: null, active: true, pipeline_stage: 'active_customer', address_line1: '100 Main St', city: 'Bradenton', zip: '34205' },
    });
    const owned = await pub.evaluateYardFindingSendGuards(ownedKnex, est, {
      sendMethod: 'both', now: new Date('2026-12-16T14:05:00Z'), isScheduledRun: true,
    });
    expect(owned).toMatchObject({ ok: false, code: 'YARD_FINDING_ALREADY_OWNED' });
    // Verify real DB columns only (no nonexistent customers.status; includes has_multi_home)
    const custCols = selectedCols.find(([t]) => t === 'customers')[1];
    expect(custCols).toContain('active');
    expect(custCols).toContain('has_multi_home');
    expect(custCols).not.toContain('status');
    expect(loadOwnedRecurringServiceKeys.mock.calls.at(-1)[2]).toMatchObject({ streetScope: expect.objectContaining({ estimateStreet: expect.any(String) }) });

    // Ownership lookup failure fails closed (never permits send)
    loadOwnedRecurringServiceKeys.mockRejectedValueOnce(new Error('db timeout'));
    const ownErr = await pub.evaluateYardFindingSendGuards(ownedKnex, est, {
      sendMethod: 'both', now: new Date('2026-12-16T14:05:00Z'), isScheduledRun: true,
    });
    expect(ownErr).toMatchObject({ ok: false, code: 'YARD_FINDING_OWNERSHIP_UNAVAILABLE' });

    // Inactive / former / dormant / lead customers are rejected (whereLiveCustomer stages only)
    for (const badCust of [
      { id: 'cust-1', deleted_at: null, active: false, pipeline_stage: 'active_customer' },
      { id: 'cust-1', deleted_at: null, active: true, pipeline_stage: 'past_customer' },
      { id: 'cust-1', deleted_at: null, active: true, pipeline_stage: 'dormant' },
      { id: 'cust-1', deleted_at: null, active: true, pipeline_stage: 'new_lead' },
    ]) {
      const badKnex = makeMockKnex({ scheduled_services: { id: 'visit-42', customer_id: 'cust-1', status: 'completed' }, customers: badCust });
      expect(await pub.evaluateYardFindingSendGuards(badKnex, est, { sendMethod: 'email', now: new Date('2026-12-16T14:05:00Z') })).toMatchObject({ ok: false, code: 'YARD_FINDING_CUSTOMER_INACTIVE' });
    }

    // 5. Missing marketing SMS consent, blank channel, stale owner phone (even if another account opted in on old phone!) -> blocks SMS leg
    const noConsentKnex = makeMockKnex({
      scheduled_services: { id: 'visit-42', customer_id: 'cust-1', status: 'completed', service_address_line1: '100 Main St', service_address_city: 'Bradenton', service_address_zip: '34205' },
      customers: { id: 'cust-1', deleted_at: null, active: true, pipeline_stage: 'active_customer', address_line1: '100 Main St', city: 'Bradenton', zip: '34205' },
      'customers as c_list': [{ id: 'cust-1', phone: '(941) 555-0199', sms_enabled: true, marketing_offers: true, marketing_channel: '', marketing_sms_consent_phone: '(941) 555-0199' }],
    });
    const noConsent = await pub.evaluateYardFindingSendGuards(noConsentKnex, est, {
      sendMethod: 'both', now: new Date('2026-12-16T14:05:00Z'), isScheduledRun: true,
    });
    expect(noConsent).toMatchObject({ ok: true, smsBlocked: { ok: false, code: 'NO_MARKETING_SMS_CONSENT' } });

    const stolenPhoneKnex = makeMockKnex({
      scheduled_services: { id: 'visit-42', customer_id: 'cust-1', status: 'completed', service_address_line1: '100 Main St', service_address_city: 'Bradenton', service_address_zip: '34205' },
      customers: { id: 'cust-1', deleted_at: null, active: true, pipeline_stage: 'active_customer', address_line1: '100 Main St', city: 'Bradenton', zip: '34205' },
      'customers as c_list': [
        { id: 'cust-1', phone: '(941) 555-9999', sms_enabled: true, marketing_offers: true, marketing_channel: 'sms', marketing_sms_consent_phone: '(941) 555-9999' },
        { id: 'cust-other-owner', phone: '(941) 555-0199', sms_enabled: true, marketing_offers: true, marketing_channel: 'sms', marketing_sms_consent_phone: '(941) 555-0199' },
      ],
    });
    expect(await pub.evaluateYardFindingSendGuards(stolenPhoneKnex, est, { sendMethod: 'both', now: new Date('2026-12-16T14:05:00Z') })).toMatchObject({ ok: true, smsBlocked: { ok: false, code: 'NO_MARKETING_SMS_CONSENT' } });

    // Cross-account phone opt-out (another customer sharing the destination phone opted out) blocks SMS leg
    const siblingOptOutKnex = makeMockKnex({
      scheduled_services: { id: 'visit-42', customer_id: 'cust-1', status: 'completed', service_address_line1: '100 Main St', service_address_city: 'Bradenton', service_address_zip: '34205' },
      customers: { id: 'cust-1', deleted_at: null, active: true, pipeline_stage: 'active_customer', address_line1: '100 Main St', city: 'Bradenton', zip: '34205' },
      'customers as c_list': [
        { id: 'cust-1', phone: '(941) 555-0199', sms_enabled: true, marketing_offers: true, marketing_channel: 'sms', marketing_sms_consent_phone: '(941) 555-0199' },
        { id: 'cust-2', phone: '(941) 555-0199', sms_enabled: true, marketing_offers: false, marketing_channel: 'email', marketing_sms_consent_phone: null },
      ],
    });
    expect(await pub.evaluateYardFindingSendGuards(siblingOptOutKnex, est, { sendMethod: 'both', now: new Date('2026-12-16T14:05:00Z') })).toMatchObject({ ok: true, smsBlocked: { ok: false, code: 'NO_MARKETING_SMS_CONSENT' } });

    // Promotional email opt-out (notification_prefs OR newsletter unsubscribe / suppression) blocks email leg
    const emailOptOutKnex = makeMockKnex({
      scheduled_services: { id: 'visit-42', customer_id: 'cust-1', status: 'completed', service_address_line1: '100 Main St', service_address_city: 'Bradenton', service_address_zip: '34205' },
      customers: { id: 'cust-1', deleted_at: null, active: true, pipeline_stage: 'active_customer', address_line1: '100 Main St', city: 'Bradenton', zip: '34205' },
      'notification_prefs as np': { customer_id: 'cust-sibling-same-email' },
    });
    expect(await pub.evaluateYardFindingSendGuards(emailOptOutKnex, est, { sendMethod: 'email', now: new Date('2026-12-16T14:05:00Z') })).toMatchObject({ ok: true, emailBlocked: { ok: false, code: 'NO_MARKETING_EMAIL_CONSENT' } });
    const unsubKnex = makeMockKnex({
      scheduled_services: { id: 'visit-42', customer_id: 'cust-1', status: 'completed', service_address_line1: '100 Main St', service_address_city: 'Bradenton', service_address_zip: '34205' },
      customers: { id: 'cust-1', deleted_at: null, active: true, pipeline_stage: 'active_customer', address_line1: '100 Main St', city: 'Bradenton', zip: '34205' },
      newsletter_subscribers: { id: 'unsub-1' },
    });
    expect(await pub.evaluateYardFindingSendGuards(unsubKnex, est, { sendMethod: 'email', now: new Date('2026-12-16T14:05:00Z') })).toMatchObject({ ok: true, emailBlocked: { ok: false, code: 'NO_MARKETING_EMAIL_CONSENT' } });

    // 6. Florida 3-texts/24h cap reached -> blocks SMS leg cleanly
    const cappedKnex = makeMockKnex({
      scheduled_services: { id: 'visit-42', customer_id: 'cust-1', status: 'completed', service_address_line1: '100 Main St', service_address_city: 'Bradenton', service_address_zip: '34205' },
      customers: { id: 'cust-1', deleted_at: null, active: true, pipeline_stage: 'active_customer', address_line1: '100 Main St', city: 'Bradenton', zip: '34205' },
      'customers as c_list': [{ id: 'cust-1', phone: '(941) 555-0199', sms_enabled: true, marketing_offers: true, marketing_channel: 'both', marketing_sms_consent_phone: '(941) 555-0199' }],
      sms_log: { cnt: 3 },
    });
    const capped = await pub.evaluateYardFindingSendGuards(cappedKnex, est, {
      sendMethod: 'both', now: new Date('2026-12-16T14:05:00Z'), isScheduledRun: true,
    });
    expect(capped).toMatchObject({ ok: true, smsBlocked: { ok: false, code: 'FLORIDA_3_PER_24H_CAP' } });

    // 7. Under cap + phone-bound marketing opt-in -> allowed with marketing consentBasis
    const okKnex = makeMockKnex({
      scheduled_services: { id: 'visit-42', customer_id: 'cust-1', status: 'completed', service_address_line1: '100 Main St', service_address_city: 'Bradenton', service_address_zip: '34205' },
      customers: { id: 'cust-1', deleted_at: null, active: true, pipeline_stage: 'active_customer', address_line1: '100 Main St', city: 'Bradenton', zip: '34205' },
      'customers as c_list': [{ id: 'cust-1', phone: '(941) 555-0199', sms_enabled: true, marketing_offers: true, marketing_channel: 'sms', marketing_sms_consent_phone: '(941) 555-0199' }],
      sms_log: { cnt: 2 },
    });
    const allowed = await pub.evaluateYardFindingSendGuards(okKnex, est, {
      sendMethod: 'both', now: new Date('2026-12-16T14:05:00Z'), isScheduledRun: true,
    });
    expect(allowed).toMatchObject({ ok: true, smsConsentBasis: { status: 'opted_in', phoneBound: true }, matchedCustomerIds: ['cust-1'] });
    expect(allowed.smsBlocked).toBeUndefined();

    // Locked SMS handoff overrides wire withSmsHandoff + logInHandoff + providerPreSendCheck rechecking cap & lock-set on held dbi
    const overrides = pub.yardFindingSmsSendOverrides(okKnex, est, allowed);
    expect(overrides).toMatchObject({ purpose: 'marketing', entryPoint: 'yard_finding_estimate_send', logInHandoff: true });
    expect(typeof overrides.withSmsHandoff).toBe('function');
    expect(typeof overrides.providerPreSendCheck).toBe('function');
    expect(await overrides.providerPreSendCheck({ dbi: okKnex })).toEqual({ ok: true });
    expect(await overrides.providerPreSendCheck({ dbi: cappedKnex })).toMatchObject({ ok: false, code: 'FLORIDA_3_PER_24H_CAP' });
    const driftedKnex = makeMockKnex({
      scheduled_services: { id: 'visit-42', customer_id: 'cust-1', status: 'completed', service_address_line1: '100 Main St', service_address_city: 'Bradenton', service_address_zip: '34205' },
      customers: { id: 'cust-1', deleted_at: null, active: true, pipeline_stage: 'active_customer', address_line1: '100 Main St', city: 'Bradenton', zip: '34205' },
      'customers as c_list': [
        { id: 'cust-1', phone: '(941) 555-0199', sms_enabled: true, marketing_offers: true, marketing_channel: 'sms', marketing_sms_consent_phone: '(941) 555-0199' },
        { id: 'cust-new-race', phone: '(941) 555-0199', sms_enabled: true, marketing_offers: true, marketing_channel: 'sms', marketing_sms_consent_phone: '(941) 555-0199' },
      ],
      sms_log: { cnt: 0 },
    });
    expect(await overrides.providerPreSendCheck({ dbi: driftedKnex })).toMatchObject({ ok: false, code: 'YARD_FINDING_LOCK_SET_CHANGED', retryable: true });
    const reopenedMidFlightKnex = makeMockKnex({
      scheduled_services: { id: 'visit-42', customer_id: 'cust-1', status: 'in_progress' },
      customers: { id: 'cust-1', deleted_at: null, active: true, pipeline_stage: 'active_customer', address_line1: '100 Main St', city: 'Bradenton', zip: '34205' },
    });
    expect(await overrides.providerPreSendCheck({ dbi: reopenedMidFlightKnex })).toMatchObject({ ok: false, code: 'YARD_FINDING_VISIT_NOT_COMPLETED' });

    // 8. Turning gate OFF refuses reviewed/scheduled yard-finding sends (never bypasses consent)
    delete process.env.GATE_FIELD_FINDING_ESTIMATE_PHOTOS;
    expect(await pub.evaluateYardFindingSendGuards(okKnex, est, {
      sendMethod: 'both', now: new Date('2026-12-16T14:05:00Z'), isScheduledRun: true,
      reviewedMessages: { smsTemplate: 'estimate_sent_yard_finding_photo', email: { yardFinding: true } },
    })).toMatchObject({ ok: false, code: 'YARD_FINDING_GATE_OFF' });

    // 9. Third-party payer & rental occupancy/relationship/contact_role warning + CC & boundary email block
    const payerKnex = makeMockKnex({
      customers: { id: 'cust-1', payer_id: null, property_type: 'single_family', contact_role: 'owner' },
      scheduled_services: { id: 'visit-42', payer_id: 'payer-9', self_pay_override: false, property_id: 'prop-1' },
      customer_properties: { id: 'prop-1', occupancy_type: 'owner_occupied', relationship: 'own_home' },
    });
    expect(await pub.detectThirdPartyPayerWarning(payerKnex, est)).toMatch(/Different payer or rental/i);
    const rentalPropKnex = makeMockKnex({
      customers: { id: 'cust-1', payer_id: null, property_type: 'single_family', contact_role: 'owner' },
      scheduled_services: { id: 'visit-42', payer_id: null, self_pay_override: false, property_id: 'prop-2' },
      customer_properties: { id: 'prop-2', occupancy_type: 'rental_investment', relationship: 'rental_owned' },
    });
    expect(await pub.detectThirdPartyPayerWarning(rentalPropKnex, est)).toMatch(/Different payer or rental/i);
    const errKnex = makeMockKnex({ customers: () => { throw new Error('db err'); } });
    expect(await pub.detectThirdPartyPayerWarning(errKnex, est)).toMatch(/Could not verify third-party payer/i);

    // CC recipients are refused on yard-finding promotional emails, estimate_sent automation is excluded, and boundary fence rechecks opt-out
    expect(pub.shouldEnrollEstimateSentFollowup(est)).toBe(false);
    expect(pub.shouldEnrollEstimateSentFollowup({ id: 'est-normal', source: 'admin', customer_email: 'a@b.com', estimate_data: '{}' })).toBe(true);
    expect(pub.emailChannelPreBlock(est, { yardFindingGuard: { isYardFinding: true }, ccEmails: ['other@example.com'] })).toMatchObject({ ok: false, blocked: true, code: 'YARD_FINDING_CC_UNSUPPORTED' });
    const okFence = pub.wrapYardFindingEmailFence({ withProviderHandoff: (fn) => fn(okKnex, null) }, { estimate: est, yardFinding: true });
    await expect(okFence.withProviderHandoff(async (_db, check) => check())).resolves.toBeUndefined();
    const optOutFence = pub.wrapYardFindingEmailFence({ withProviderHandoff: (fn) => fn(emailOptOutKnex, null) }, { estimate: est, yardFinding: true });
    await expect(optOutFence.withProviderHandoff(async (_db, check) => check())).rejects.toMatchObject({ providerBoundaryBlocked: true, code: 'NO_MARKETING_EMAIL_CONSENT' });
    const reopenedEmailFence = pub.wrapYardFindingEmailFence({ withProviderHandoff: (fn) => fn(reopenedMidFlightKnex, null) }, { estimate: est, yardFinding: true });
    await expect(reopenedEmailFence.withProviderHandoff(async (_db, check) => check())).rejects.toMatchObject({ providerBoundaryBlocked: true, code: 'YARD_FINDING_VISIT_NOT_COMPLETED' });
  });

  test('yard-finding estimates are excluded from noVisitLine, weekly Second-Look/Win-Back drips, and PDF fingerprint excludes expiring URL', () => {
    const est = makeEstimate({ status: 'expired', sent_at: new Date(Date.now() - 10 * 86400000).toISOString() });
    expect(noVisitLineFor(est)).toBe('');

    // Second-Look weekly drip exclusion
    const sl = secondLook._private.checkSyncEligibility(est, new Date(Date.now() - 90 * 86400000));
    expect(sl).toMatchObject({ ok: false, reason: 'field_spot_flag_excluded' });

    // Win-Back lead drip exclusion
    const wbReason = basicLeadWinbackBlock(
      { id: 'lead-1', lead_type: 'tech_spot_flag', status: 'new', created_at: new Date(Date.now() - 30 * 86400000).toISOString() },
      'homeowner@example.com',
      new Date(),
    );
    expect(wbReason).toBe('tech_spot_flag_excluded');

    // PDF documentInputProjection hashes immutable photo fields and excludes expiring photoUrl
    const p1 = documentInputProjection({
      estimate: { id: 'est-1' },
      fieldFindingPhoto: { photoId: VALID_PHOTO_ID, photoUrl: 'https://signed.example/a?sig=1', serviceKey: 'lawn_care', serviceLabel: 'Lawn Care', observationLabel: 'Weeds spreading in lawn', serviceDate: '2026-12-15' },
    });
    const p2 = documentInputProjection({
      estimate: { id: 'est-1' },
      fieldFindingPhoto: { photoId: VALID_PHOTO_ID, photoUrl: 'https://signed.example/a?sig=2', serviceKey: 'lawn_care', serviceLabel: 'Lawn Care', observationLabel: 'Weeds spreading in lawn', serviceDate: '2026-12-15' },
    });
    expect(p1.fieldFindingPhoto.photoUrl).toBeUndefined();
    expect(p1).toEqual(p2);
  });

  test('pre-push regressions: renewed PDF expiry, edited quoted service ownership, SMS lookup error catch, dark-gate schedule, and unreviewed 24h deferral', async () => {
    process.env.GATE_FIELD_FINDING_ESTIMATE_PHOTOS = 'pilot';
    const signPhotoKey = jest.fn(async () => 'https://signed.example/yard.jpg');

    // 1. Renewed expired estimate in delivery PDF render honors docRenderPin.validThrough
    const renewingExpired = makeEstimate({
      status: 'sending',
      expires_at: new Date(Date.now() - 86400000).toISOString(),
      data: {
        fieldSpotFlag: {
          serviceId: 'visit-42', serviceDate: '2026-12-15', serviceKey: 'lawn_care',
          photoId: VALID_PHOTO_ID, photoKey: VALID_PHOTO_KEY, showPhotoToCustomer: true,
          boundCustomerId: 'cust-1', boundAddress: '100 Main St, Bradenton, FL 34205',
        },
      },
    });
    const renewedDoc = await pub.fieldFindingPhotoDocBlock(renewingExpired, {
      isPdfRenderPass: true,
      docRenderPin: { validThrough: new Date(Date.now() + 14 * 86400000).toISOString(), deliveryRender: true },
      signPhotoKey,
    });
    expect(renewedDoc.fieldFindingPhoto?.photoUrl).toBe('https://signed.example/yard.jpg');

    // 2. Edited estimate checks current quoted recurring services against ownership (not only flag.serviceKey)
    loadOwnedRecurringServiceKeys.mockResolvedValueOnce(['mosquito']);
    const editedEst = makeEstimate({
      data: {
        fieldSpotFlag: { serviceId: 'visit-42', serviceDate: '2026-12-15', serviceKey: 'lawn_care', showPhotoToCustomer: false },
        engineInputs: { services: { mosquito: {} } },
      },
    });
    const baseKnex = makeMockKnex({
      scheduled_services: { id: 'visit-42', customer_id: 'cust-1', status: 'completed', service_address_line1: '100 Main St', service_address_city: 'Bradenton', service_address_zip: '34205' },
      customers: { id: 'cust-1', deleted_at: null, active: true, pipeline_stage: 'active_customer', address_line1: '100 Main St', city: 'Bradenton', zip: '34205' },
      'customers as c_list': [{ id: 'cust-1', phone: '(941) 555-0199', sms_enabled: true, marketing_offers: true, marketing_channel: 'both', marketing_sms_consent_phone: '(941) 555-0199' }],
      sms_log: { cnt: 0 },
    });
    expect(await pub.evaluateYardFindingSendGuards(baseKnex, editedEst, { sendMethod: 'both', now: new Date('2026-12-16T14:05:00Z') }))
      .toMatchObject({ ok: false, code: 'YARD_FINDING_ALREADY_OWNED' });

    // 3. SMS eligibility DB failure is caught and returned as a clean channel pre-block (never throws uncertain send)
    const brokenSmsKnex = makeMockKnex({ 'customers as c_list': () => { throw new Error('db timeout'); } });
    const smsBlock = await pub.smsChannelPreBlock(brokenSmsKnex, makeEstimate(), { yardFindingGuard: { isYardFinding: true } });
    expect(smsBlock).toMatchObject({ ok: false, blocked: true, code: 'MARKETING_SMS_CHECK_FAILED' });

    // 4. Unreviewed deferred schedule respects yardFindingScheduleMeta.originalScheduledAt 24h cutoff
    const staleDeferred = makeEstimate({
      scheduled_at: '2026-12-17T14:00:00Z',
      data: {
        fieldSpotFlag: { serviceId: 'visit-42', serviceDate: '2026-12-15', serviceKey: 'lawn_care', showPhotoToCustomer: false },
        yardFindingScheduleMeta: { scheduledWhileGateLive: true, originalScheduledAt: '2026-12-16T13:00:00Z' },
      },
    });
    expect(await pub.evaluateYardFindingSendGuards(baseKnex, staleDeferred, { sendMethod: 'both', now: new Date('2026-12-17T14:05:00Z'), isScheduledRun: true }))
      .toMatchObject({ ok: false, code: 'YARD_FINDING_STALE_SCHEDULE' });

    // 5. Schedule-time validation rejects grouped/proposal/CC schedules and preserves gate-OFF standard schedules
    delete process.env.GATE_FIELD_FINDING_ESTIMATE_PHOTOS;
    const rawEst = makeEstimate();
    const darkSchedJson = await pub.prepareYardFindingScheduleData(baseKnex, rawEst, { lockedData: JSON.parse(rawEst.estimate_data), scheduledAtIso: '2026-12-16T14:00:00Z' });
    expect(JSON.parse(darkSchedJson).yardFindingScheduleMeta).toEqual({ scheduledWhileGateLive: false, originalScheduledAt: '2026-12-16T14:00:00Z' });
    const darkScheduledEst = { ...rawEst, scheduled_at: '2026-12-16T14:00:00Z', estimate_data: darkSchedJson };
    const darkRun = await pub.evaluateYardFindingSendGuards(baseKnex, darkScheduledEst, { sendMethod: 'both', now: new Date('2026-12-16T14:05:00Z'), isScheduledRun: true });
    expect(darkRun.ok).toBe(true);
    await expect(pub.prepareYardFindingScheduleData(baseKnex, makeEstimate({ estimate_group_id: 'grp-1' }), {}))
      .rejects.toMatchObject({ code: 'YARD_FINDING_GROUPED_UNSUPPORTED', statusCode: 409 });
    await expect(pub.prepareYardFindingScheduleData(baseKnex, rawEst, { ccEmails: ['x@example.com'] }))
      .rejects.toMatchObject({ code: 'YARD_FINDING_CC_UNSUPPORTED', statusCode: 409 });

    // 6. Operational delivery stamps never alter estimateOfferVersion, and stale expectedEditVersion blocks photo toggle
    const { estimateOfferVersion } = require('../services/estimate-offer-version');
    const vBefore = estimateOfferVersion(rawEst);
    const stamped = { ...rawEst, estimate_data: JSON.stringify({ ...JSON.parse(rawEst.estimate_data), fieldFindingPhotoFrozen: { version: 1 }, yardFindingScheduleMeta: { scheduledWhileGateLive: true } }) };
    expect(estimateOfferVersion(stamped)).toBe(vBefore);
    process.env.GATE_FIELD_FINDING_ESTIMATE_PHOTOS = 'pilot';
    const staleToggle = await pub.updateFieldFindingPhotoSettings(makeMockKnex({ estimates: rawEst }), 'est-1', { showPhotoToCustomer: true, expectedEditVersion: 'wrong-version' });
    expect(staleToggle).toMatchObject({ ok: false, status: 409, code: 'ESTIMATE_REVIEW_STALE' });
  });
});
