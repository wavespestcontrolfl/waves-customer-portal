'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const {
  MAX_STUDIO_RUNS,
  MAX_STUDIO_PINS,
  sanitizeExclusionStudioSnapshot,
  studioConfirmedScopeMatchesEstimate,
  preserveServerOwnedExclusionStudio,
  preserveExclusionStudioOnLockedWrite,
  exclusionStudioDocBlock,
  exclusionStudioForEditSource,
  freezeExclusionStudioForEstimate,
} = require('../services/exclusion-studio-snapshot');
const { signEstimateDocPin, verifyEstimateDocPin } = require('../services/pdf/estimate-doc-pdf');

const ADDRESS = '4120 Palm Breeze Ln, Bradenton, FL 34205';
const EST_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_EST_ID = '22222222-2222-4222-8222-222222222222';
const OWN_KEY = `service-photos/exclusion-studio/${EST_ID}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jpg`;
const OTHER_KEY = `service-photos/exclusion-studio/${OTHER_EST_ID}/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jpg`;
const fakeSigner = async (key) => `https://s3.example.test/${key}?sig=ok`;
const PRICED_EXCL = {
  inputs: { services: { exclusion: { barrelEaveFt: 60, meshSoftLF: 20, meshConcreteLF: 10, standardWireMeshPoints: 2, advancedWireMeshPoints: 2, standardBirdBoxes: 1, tileHighBirdBoxes: 1, customBirdBoxes: 1 } } },
  result: { oneTime: { items: [{ service: 'rodent_exclusion', price: 1495, sealScope: 'whole_home' }] } },
};

describe('exclusion-studio-snapshot: sanitization, hide/unhide, locked reuse, scope guard, delivery PDF pin, and S3 presign', () => {
  test('strips staff profit, unconfirmed items, cross-estimate photoKeys, raw photoUrls, access codes, and untrusted labels', () => {
    const clean = sanitizeExclusionStudioSnapshot({
      address: ADDRESS,
      imageUrl: 'https://www.mymanatee.org/gisimg/rest/services/2026/AERIAL_2026_RGB/ImageServer/exportImage?f=image',
      imageYear: 2026,
      imageLabel: 'Untrusted custom banner with $500 leak',
      routeProfit: { netMargin: 1850, stopEquivalents: 27.4 },
      starterFootprint: { kind: 'starter_wall_outline', autoBillable: false, points: [{ x: 0.2, y: 0.2 }] },
      aiSuggestions: [{ x: 0.5, y: 0.5, type: 'roof_returns' }],
      runs: [
        { id: 'r1', kind: 'barrel_eave', confirmed: true, measuredFeet: 38.4, manualFeet: 40, points: [{ x: 0.2, y: 0.2 }, { x: 0.7, y: 0.2 }] },
        { id: 'r2', kind: 'mesh_soft', confirmed: false, measuredFeet: 25, points: [{ x: 0.2, y: 0.6 }, { x: 0.6, y: 0.6 }] },
      ],
      pins: [
        { x: 0.3, y: 0.4, category: 'roof_high_point', confirmed: true, label: 'Seal roof return gap above front garage', photoKey: OWN_KEY },
        { x: 0.4, y: 0.5, category: 'standard_point', confirmed: true, label: 'Side gate code 1234', photoKey: OTHER_KEY },
        { x: 0.5, y: 0.5, category: 'advisory', confirmed: true, label: 'Tree branch touching rear fascia', photoUrl: 'https://evil.example/a.jpg' },
        { x: 0.6, y: 0.6, category: 'standard_point', confirmed: false, label: 'Unconfirmed AI suggestion' },
      ],
    }, { estimateId: EST_ID });

    expect(clean.routeProfit).toBeUndefined();
    expect(clean.starterFootprint).toBeUndefined();
    expect(clean.aiSuggestions).toBeUndefined();
    expect(clean.imageLabel).toBeNull();
    expect(clean.runs).toHaveLength(1);
    expect(clean.runs[0]).toEqual(expect.objectContaining({ id: 'r1', kind: 'barrel_eave', feet: 40, source: 'tape_laser' }));
    expect(clean.pins).toHaveLength(3);
    expect(clean.pins[0]).toEqual(expect.objectContaining({ n: 1, label: 'Seal roof return gap above front garage', photoKey: OWN_KEY }));
    expect(clean.pins[1].label).toBe('Confirmed exclusion entry point');
    expect(clean.pins[1].photoKey).toBeUndefined();
    expect(clean.pins[2].photoUrl).toBeUndefined();
  });

  test('filters confirmed runs and pins BEFORE applying the 40-item cap', () => {
    const unconfirmedRuns = Array.from({ length: MAX_STUDIO_RUNS + 5 }, (_, i) => ({
      id: `u-${i}`, kind: 'barrel_eave', confirmed: false, measuredFeet: 10, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.1 }],
    }));
    const unconfirmedPins = Array.from({ length: MAX_STUDIO_PINS + 5 }, () => ({ x: 0.1, y: 0.1, category: 'standard_point', confirmed: false }));
    const clean = sanitizeExclusionStudioSnapshot({
      address: ADDRESS,
      runs: [...unconfirmedRuns, { id: 'real-1', kind: 'barrel_eave', confirmed: true, measuredFeet: 28, points: [{ x: 0.2, y: 0.2 }, { x: 0.5, y: 0.2 }] }],
      pins: [...unconfirmedPins, { x: 0.4, y: 0.4, category: 'tile_high_bird_box', confirmed: true, label: 'Install tile bird box' }],
    }, { estimateId: EST_ID });
    expect(clean.runs).toHaveLength(1);
    expect(clean.runs[0].id).toBe('real-1');
    expect(clean.pins).toHaveLength(1);
  });

  test('P0 REGRESSION: hiding preserves saved work for unhide, and lead-draft reuse / locked revise preserves omitted drafts', () => {
    const storedDraft = {
      exclusionStudio: {
        address: ADDRESS,
        runs: [{ id: 'r1', kind: 'barrel_eave', confirmed: true, measuredFeet: 40, points: [{ x: 0.1, y: 0.2 }, { x: 0.6, y: 0.2 }] }],
        pins: [{ x: 0.3, y: 0.4, category: 'roof_high_point', confirmed: true, label: 'Seal garage roof return', photoKey: OWN_KEY }],
      },
    };
    preserveServerOwnedExclusionStudio(storedDraft, null, EST_ID);

    // Hiding keeps runs, pins, and photoKey intact alongside hideOnEstimate: true
    const hiddenSave = { exclusionStudio: { hideOnEstimate: true } };
    preserveServerOwnedExclusionStudio(hiddenSave, storedDraft, EST_ID);
    expect(hiddenSave.exclusionStudio.hideOnEstimate).toBe(true);
    expect(hiddenSave.exclusionStudio.runs).toHaveLength(1);
    expect(hiddenSave.exclusionStudio.pins[0].photoKey).toBe(OWN_KEY);

    // Unhiding restores the saved work without data loss
    const unhiddenSave = { exclusionStudio: { hideOnEstimate: false } };
    preserveServerOwnedExclusionStudio(unhiddenSave, hiddenSave, EST_ID);
    expect(unhiddenSave.exclusionStudio.hideOnEstimate).toBeUndefined();
    expect(unhiddenSave.exclusionStudio.runs).toHaveLength(1);

    // Lead-draft reuse (locked write) where incoming body omits exclusionStudio keeps stored work
    const reuseTarget = { inputs: { homeSqFt: 2200 } };
    preserveExclusionStudioOnLockedWrite(reuseTarget, storedDraft, { estimateData: { inputs: { homeSqFt: 2200 } } }, EST_ID);
    expect(reuseTarget.exclusionStudio.runs).toHaveLength(1);

    // Explicit clear sentinel deletes draft cleanly when no frozen copy exists; keeps hideOnEstimate tombstone when frozen copy exists so clearing never republishes hidden photos
    const explicitClear = { inputs: { homeSqFt: 2200 } };
    preserveExclusionStudioOnLockedWrite(explicitClear, storedDraft, { estimateData: { exclusionStudio: null } }, EST_ID);
    expect(explicitClear.exclusionStudio).toBeUndefined();

    const clearHiddenWithFrozen = { inputs: { homeSqFt: 2200 } };
    preserveExclusionStudioOnLockedWrite(clearHiddenWithFrozen, { ...hiddenSave, exclusionStudioFrozen: storedDraft.exclusionStudio }, { estimateData: { exclusionStudio: null } }, EST_ID);
    expect(clearHiddenWithFrozen.exclusionStudio).toEqual({ hideOnEstimate: true });
  });

  test('P1 REGRESSION: suppresses/clears diagram when exclusion is removed or priced scope is lower than studio quantities', async () => {
    const snap = sanitizeExclusionStudioSnapshot({
      address: ADDRESS,
      runs: [{ id: 'r1', kind: 'barrel_eave', confirmed: true, measuredFeet: 40, points: [{ x: 0.1, y: 0.2 }, { x: 0.6, y: 0.2 }] }],
      pins: [],
    }, { estimateId: EST_ID });
    expect(studioConfirmedScopeMatchesEstimate(snap, PRICED_EXCL)).toBe(true);
    // Removed exclusion from estimate
    expect(studioConfirmedScopeMatchesEstimate(snap, { result: { oneTime: { items: [{ service: 'general_pest', price: 150 }] } } })).toBe(false);
    // Priced exclusion only covers 20 ft of barrel eave, not 40 ft
    expect(studioConfirmedScopeMatchesEstimate(snap, { inputs: { services: { exclusion: { barrelEaveFt: 20 } } }, result: PRICED_EXCL.result })).toBe(false);
    // Admin EstimateToolViewV2 engineRequest.options shape: 10 ft priced soft mesh rejects 40 ft studio soft mesh, accepts 10 ft
    const softSnap = sanitizeExclusionStudioSnapshot({
      address: ADDRESS,
      runs: [{ id: 's1', kind: 'mesh_soft', confirmed: true, measuredFeet: 40, points: [{ x: 0.1, y: 0.2 }, { x: 0.6, y: 0.2 }] }],
      pins: [],
    }, { estimateId: EST_ID });
    expect(studioConfirmedScopeMatchesEstimate(softSnap, { engineRequest: { selectedServices: ['EXCLUSION'], options: { exclMeshSoftLF: 10 } }, result: PRICED_EXCL.result })).toBe(false);
    expect(studioConfirmedScopeMatchesEstimate(softSnap, { engineRequest: { selectedServices: ['EXCLUSION'], options: { exclMeshSoftLF: 40 } }, result: PRICED_EXCL.result })).toBe(true);
    // Deselecting EXCLUSION from engineRequest.selectedServices suppresses diagram even if stale form inputs remain
    expect(studioConfirmedScopeMatchesEstimate(softSnap, { engineRequest: { selectedServices: ['GENERAL_PEST'], options: { exclMeshSoftLF: 40 } }, inputs: { exclMeshSoftLF: 40 }, result: { oneTime: { items: [{ service: 'general_pest', price: 150 }] } } })).toBe(false);
    // Unrecognized carrier with billable studio items fails closed even when an exclusion row exists
    expect(studioConfirmedScopeMatchesEstimate(softSnap, { result: PRICED_EXCL.result })).toBe(false);
  });

  test('save -> freeze (including grouped claimed snapshot) -> public read presigns photoKey without leaking it', async () => {
    const draftPayload = {
      ...PRICED_EXCL,
      exclusionStudio: {
        address: ADDRESS, imageLabel: 'Manatee County 2026 (3-inch)',
        runs: [{ id: 'r1', kind: 'barrel_eave', confirmed: true, measuredFeet: 38, manualFeet: 40, points: [{ x: 0.1, y: 0.2 }, { x: 0.6, y: 0.2 }] }],
        pins: [{ x: 0.3, y: 0.4, category: 'roof_high_point', confirmed: true, label: 'Seal garage roof return', photoKey: OWN_KEY }],
      },
    };
    preserveServerOwnedExclusionStudio(draftPayload, null, EST_ID);
    const T1 = '2026-12-15T18:00:00.000Z';
    // Simulate post-handoff edit on row while claimedEstimateData holds the sent draft
    const postHandoffEdit = { ...PRICED_EXCL, exclusionStudio: { address: ADDRESS, runs: [{ id: 'post', kind: 'barrel_eave', confirmed: true, measuredFeet: 55, points: [{ x: 0.1, y: 0.1 }, { x: 0.8, y: 0.1 }] }], pins: [] } };
    let stored = { id: EST_ID, address: ADDRESS, estimate_data: JSON.stringify(postHandoffEdit) };
    const fakeTrx = () => ({
      where: () => ({
        forUpdate: () => ({ first: async () => ({ ...stored }) }),
        update: async (patch) => { stored = { ...stored, ...patch }; return 1; },
      }),
    });
    fakeTrx.raw = async () => ({});
    expect(await freezeExclusionStudioForEstimate({ id: EST_ID }, { deliveredAt: T1, claimedEstimateData: draftPayload, knex: { transaction: async (fn) => fn(fakeTrx) } })).toBe('frozen');

    const estRow = { id: EST_ID, address: ADDRESS, status: 'sent', estimate_data: { ...JSON.parse(stored.estimate_data), deliveryState: { lastDeliveredAt: T1 } } };
    const pub = await exclusionStudioDocBlock(estRow, { signPhotoKey: fakeSigner });
    expect(pub.exclusionStudio.runs[0]).toEqual(expect.objectContaining({ id: 'r1', feet: 40, source: 'tape_laser' }));
    expect(pub.exclusionStudio.pins[0]).toEqual(expect.objectContaining({ n: 1, photoUrl: `https://s3.example.test/${OWN_KEY}?sig=ok` }));
    expect(pub.exclusionStudio.pins[0].photoKey).toBeUndefined();
  });

  test('public /:token/pdf & follow-up pins NEVER leak unpublished draft; deliveryRender pin serves pending draft or empty when cleared', async () => {
    const T1 = '2026-12-15T18:00:00.000Z';
    const frozenOld = { version: 1, address: ADDRESS, deliveredAt: T1, runs: [{ id: 'old', kind: 'barrel_eave', confirmed: true, feet: 25, measuredFeet: 25, points: [{ x: 0.1, y: 0.1 }, { x: 0.4, y: 0.1 }] }], pins: [] };
    const draftNew = { address: ADDRESS, runs: [{ id: 'new', kind: 'barrel_eave', confirmed: true, measuredFeet: 50, points: [{ x: 0.2, y: 0.2 }, { x: 0.7, y: 0.2 }] }], pins: [] };
    const sentWithPendingEdit = { id: EST_ID, address: ADDRESS, status: 'sent', estimate_data: { ...PRICED_EXCL, deliveryState: { lastDeliveredAt: T1 }, exclusionStudioFrozen: frozenOld, exclusionStudio: draftNew } };

    const ordinaryPin = { validThrough: '2099-01-01T00:00:00.000Z', staffPreview: false };
    expect((await exclusionStudioDocBlock(sentWithPendingEdit, { isPdfRenderPass: true, docRenderPin: ordinaryPin, signPhotoKey: fakeSigner })).exclusionStudio.runs[0].id).toBe('old');

    const deliveryPin = { validThrough: '2099-01-01T00:00:00.000Z', staffPreview: false, deliveryRender: true };
    expect((await exclusionStudioDocBlock({ ...sentWithPendingEdit, status: 'sending' }, { isPdfRenderPass: true, docRenderPin: deliveryPin, signPhotoKey: fakeSigner })).exclusionStudio.runs[0].id).toBe('new');
    expect(await exclusionStudioDocBlock({ id: EST_ID, address: ADDRESS, status: 'sending', estimate_data: { ...PRICED_EXCL, deliveryState: { lastDeliveredAt: T1 }, exclusionStudioFrozen: frozenOld } }, { isPdfRenderPass: true, docRenderPin: deliveryPin, signPhotoKey: fakeSigner })).toEqual({});

    const prevSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = prevSecret || 'test-doc-pin-secret';
    try {
      const token = 'a'.repeat(64);
      expect(verifyEstimateDocPin(signEstimateDocPin(token), token)).toEqual({ validThrough: null, staffPreview: false });
      expect(verifyEstimateDocPin(signEstimateDocPin(token, { deliveryRender: true }), token)).toEqual({ validThrough: null, staffPreview: false, deliveryRender: true });
    } finally {
      if (prevSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = prevSecret;
    }
  });

  test('exclusionStudioForEditSource preserves photoKey alongside presigned photoUrl and hideOnEstimate state', async () => {
    const estData = {
      exclusionStudio: {
        address: ADDRESS,
        hideOnEstimate: true,
        runs: [{ id: 'r1', kind: 'barrel_eave', confirmed: true, measuredFeet: 45, points: [{ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.1 }] }],
        pins: [{ n: 1, x: 0.3, y: 0.4, category: 'standard_point', confirmed: true, label: 'Gable gap', photoKey: OWN_KEY }],
      },
    };
    const hydrated = await exclusionStudioForEditSource(estData, EST_ID, { signPhotoKey: fakeSigner });
    expect(hydrated.hideOnEstimate).toBe(true);
    expect(hydrated.pins[0]).toEqual(expect.objectContaining({ photoKey: OWN_KEY, photoUrl: `https://s3.example.test/${OWN_KEY}?sig=ok` }));
    expect(await exclusionStudioForEditSource({ exclusionStudio: { hideOnEstimate: true } }, EST_ID, { signPhotoKey: fakeSigner })).toEqual({ hideOnEstimate: true });
    expect(await exclusionStudioForEditSource({}, EST_ID, { signPhotoKey: fakeSigner })).toBeNull();
  });
});
