'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const {
  MAX_STOPS_PER_RUN,
  MAX_NEIGHBORS_PER_STOP,
  addressMatchKey,
  parseApprovedSubdivisions,
  isApprovedSubdivision,
  isSingleFamilyResidentialParcel,
  loadExcludedAddressKeys,
  selectNeighborsForAnchor,
  anchorPriceParityWarning,
  priceNeighborParcel,
  persistNeighborBatch,
  persistNeighborProspect,
  loadBatchForReprint,
  buildNeighborBlitzPlan,
  buildOfficeReviewCsv,
  buildTechRouteSheetMarkdown,
  buildAvery22805ManifestCsv,
} = require('../services/mail/neighbor-parcel-blitz');
const { parseArgs, resolveAnchorCoordinates, ensurePrivateOutputDir } = require('../../ops/agents/neighbor-blitz-pilot');
const { mailHomePageLive, mailNeighborBlitzLive } = require('../config/feature-gates');

describe('PR 4: Neighbor-Parcel Pest-Only Blitz Engine & HOA/Suppression/Privacy Guards', () => {
  const anchor = {
    addressLine1: '100 Palm Breeze Way',
    city: 'Parrish',
    zip: '34219',
    county: 'Manatee',
    lat: 27.58,
    lng: -82.42,
    anchorMonthlyRate: 49,
  };

  const sampleParcels = [
    // Anchor house itself — must be skipped
    { parcelId: 'P000', situsAddress: '100 PALM BREEZE WAY', situsCity: 'PARRISH', situsZip: '34219', subdivision: 'SILVERLEAF', livingAreaSqft: 2100, lotSqft: 6500, stories: 1, landUseDescription: 'SINGLE FAMILY', distanceFeet: 0 },
    // Same-street approved single-family neighbor (eligible)
    { parcelId: 'P001', situsAddress: '104 PALM BREEZE WAY', situsCity: 'PARRISH', situsZip: '34219', subdivision: 'SILVERLEAF PHASE 2', livingAreaSqft: 2200, lotSqft: 6800, stories: 1, landUseDescription: 'SINGLE FAMILY RESIDENTIAL', distanceFeet: 85 },
    // Cross-street closer neighbor with DOR 0100 (approved, ranked AFTER same-street!)
    { parcelId: 'P002', situsAddress: '201 OAK CREST LN', situsCity: 'PARRISH', situsZip: '34219', subdivision: 'SILVERLEAF', livingAreaSqft: 1950, lotSqft: 6000, stories: 2, dorUseCode: '0100', distanceFeet: 60 },
    // Unapproved HOA subdivision — MUST be denied
    { parcelId: 'P003', situsAddress: '108 PALM BREEZE WAY', situsCity: 'PARRISH', situsZip: '34219', subdivision: 'RESTRICTED PRIVATE HOA', livingAreaSqft: 2400, lotSqft: 7200, stories: 2, landUseDescription: 'SINGLE FAMILY', distanceFeet: 90 },
    // Unapproved prefix-collision subdivision ("SILVERLEAF ESTATES" != "SILVERLEAF") — MUST be denied
    { parcelId: 'P003B', situsAddress: '110 PALM BREEZE WAY', situsCity: 'PARRISH', situsZip: '34219', subdivision: 'SILVERLEAF ESTATES', livingAreaSqft: 2400, lotSqft: 7200, stories: 1, landUseDescription: 'SINGLE FAMILY', distanceFeet: 92 },
    // Blank subdivision — MUST be denied (deny-by-default)
    { parcelId: 'P004', situsAddress: '112 PALM BREEZE WAY', situsCity: 'PARRISH', situsZip: '34219', subdivision: '', livingAreaSqft: 2100, lotSqft: 6200, stories: 1, landUseDescription: 'SINGLE FAMILY', distanceFeet: 95 },
    // Existing or former customer (different street suffix spelling: "116 Palm Breeze Wy" / "Road" vs "RD") — MUST be suppressed
    { parcelId: 'P005', situsAddress: '116 TEST RD', situsCity: 'PARRISH', situsZip: '34219', subdivision: 'SILVERLEAF', livingAreaSqft: 2150, lotSqft: 6400, stories: 1, landUseDescription: 'SINGLE FAMILY', distanceFeet: 110 },
    // Vacant lot / missing living sqft — MUST be skipped
    { parcelId: 'P006', situsAddress: '120 PALM BREEZE WAY', situsCity: 'PARRISH', situsZip: '34219', subdivision: 'SILVERLEAF', livingAreaSqft: 0, lotSqft: 6400, stories: 1, landUseDescription: 'SINGLE FAMILY', distanceFeet: 120 },
    // Sarasota condo DOR 0405 — MUST be rejected (P1 fix!)
    { parcelId: 'P007', situsAddress: '124 PALM BREEZE WAY', situsCity: 'SARASOTA', situsZip: '34231', subdivision: 'SILVERLEAF', livingAreaSqft: 2000, lotSqft: 6400, stories: 1, dorUseCode: '0405', distanceFeet: 125 },
    // Sarasota parcel with null stories — MUST be rejected (P0 fix: never default stories to 1!)
    { parcelId: 'P008', situsAddress: '128 PALM BREEZE WAY', situsCity: 'SARASOTA', situsZip: '34231', subdivision: 'SILVERLEAF', livingAreaSqft: 3600, lotSqft: 8000, stories: null, dorUseCode: '0100', distanceFeet: 130 },
  ];

  test('subdivision allowlist distinguishes base-plat approval from phase-specific approval and blocks prefix collisions', () => {
    expect(isApprovedSubdivision('SILVERLEAF', parseApprovedSubdivisions(''))).toBe(false);

    const baseAllow = parseApprovedSubdivisions('Silverleaf, Example');
    expect(isApprovedSubdivision('SILVERLEAF', baseAllow)).toBe(true);
    expect(isApprovedSubdivision('SILVERLEAF PHASE 2', baseAllow)).toBe(true);
    expect(isApprovedSubdivision('SILVERLEAF PH IIE PB81/164', baseAllow)).toBe(true);
    expect(isApprovedSubdivision('SILVERLEAF ESTATES', baseAllow)).toBe(false);
    expect(isApprovedSubdivision('EXAMPLE ESTATES', baseAllow)).toBe(false);
    expect(isApprovedSubdivision('RESTRICTED PRIVATE HOA', baseAllow)).toBe(false);
    expect(isApprovedSubdivision('', baseAllow)).toBe(false);

    // Phase-specific approval MUST NOT authorize other phases or the base plat
    const phaseAllow = parseApprovedSubdivisions('SILVERLEAF PHASE 1');
    expect(isApprovedSubdivision('SILVERLEAF PHASE 1', phaseAllow)).toBe(true);
    expect(isApprovedSubdivision('SILVERLEAF PHASE 2', phaseAllow)).toBe(false);
    expect(isApprovedSubdivision('SILVERLEAF', phaseAllow)).toBe(false);
  });

  test('single-family classifier requires positive SFR proof and verified stories, and rejects Sarasota condo 0405 and null stories', async () => {
    expect(isSingleFamilyResidentialParcel(sampleParcels[1])).toBe(true); // SINGLE FAMILY RESIDENTIAL + stories 1
    expect(isSingleFamilyResidentialParcel(sampleParcels[2])).toBe(true); // DOR 0100 + stories 2
    expect(isSingleFamilyResidentialParcel(sampleParcels[8])).toBe(false); // DOR 0405 condo
    expect(isSingleFamilyResidentialParcel(sampleParcels[9])).toBe(false); // null stories

    // Direct priceNeighborParcel guard also refuses null stories without calling pricing engine
    const spy = jest.fn();
    const res = await priceNeighborParcel(sampleParcels[9], { priceHomeFn: spy });
    expect(res).toEqual({ ok: false, reason: 'no_stories' });
    expect(spy).not.toHaveBeenCalled();

    // P0 regression: fractional stories (e.g. 1.5) MUST be preserved, never rounded to 2!
    const fractionalSpy = jest.fn(async (_row, facts) => ({
      status: 'priced',
      priceAnnual: facts.stories === 1.5 ? 456 : 432,
      priceSetupFee: 0,
      priceDigest: 'dig-frac',
    }));
    const fracQuoted = await priceNeighborParcel(
      { ...sampleParcels[1], livingAreaSqft: 3600, stories: 1.5 },
      { priceHomeFn: fractionalSpy },
    );
    expect(fracQuoted).toMatchObject({ ok: true, priceAnnual: 456 });
    expect(fracQuoted.facts.stories).toBe(1.5);
    expect(fractionalSpy).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({ stories: 1.5 }), expect.any(Object));
  });

  test('canonical address keys match Road vs RD, strip comma-free locality tails, and fail-closed suppression aborts on DB error', async () => {
    expect(addressMatchKey('116 Test Road', '34219')).toBe(addressMatchKey('116 TEST RD', '34219-1234'));
    expect(addressMatchKey('101 Main St Bradenton FL 34211', null)).toBe(addressMatchKey('101 MAIN ST', '34211'));

    const brokenConn = jest.fn(() => { throw new Error('db unavailable'); });
    await expect(loadExcludedAddressKeys(brokenConn)).rejects.toThrow('db unavailable');
  });

  test('selects same-street-first approved single-family neighbors, preserves numbered streets, deduplicates addresses, and suppresses canonical variants', () => {
    const allow = parseApprovedSubdivisions('SILVERLEAF');
    const excluded = new Set([addressMatchKey('116 Test Road', '34219')]);

    const withDup = [
      ...sampleParcels,
      // Duplicate canonical street address with different parcelId — must NOT receive a second hanger
      { ...sampleParcels[1], parcelId: 'P001_DUP', situsAddress: '  104  Palm  Breeze  Way  ' },
    ];
    const { selected, skipped } = selectNeighborsForAnchor({
      anchor,
      parcels: withDup,
      approvedSubdivisions: allow,
      excludedKeys: excluded,
      perStop: 5,
    });

    expect(selected.map((p) => p.parcelId)).toEqual(['P001', 'P002']);
    expect(selected[0].sameStreet).toBe(true);
    expect(selected[1].sameStreet).toBe(false);
    expect(skipped).toEqual(expect.arrayContaining([
      { parcelId: 'P001_DUP', reason: 'duplicate_address_in_stop' },
      { parcelId: 'P003', reason: 'subdivision_not_approved' },
      { parcelId: 'P003B', reason: 'subdivision_not_approved' },
      { parcelId: 'P004', reason: 'subdivision_not_approved' },
      { parcelId: 'P005', reason: 'existing_or_excluded_contact' },
      { parcelId: 'P006', reason: 'not_single_family_or_missing_facts' },
      { parcelId: 'P007', reason: 'not_single_family_or_missing_facts' },
      { parcelId: 'P008', reason: 'not_single_family_or_missing_facts' },
    ]));

    // Numbered streets (21st Ave E vs 31st Ave E) must NOT collapse to the same street
    const numRes = selectNeighborsForAnchor({
      anchor: { ...anchor, addressLine1: '100 21st Ave E' },
      parcels: [
        { ...sampleParcels[1], parcelId: 'N1', situsAddress: '104 31st Ave E', distanceFeet: 50 },
        { ...sampleParcels[1], parcelId: 'N2', situsAddress: '108 21st Ave E', distanceFeet: 90 },
      ],
      approvedSubdivisions: allow,
      excludedKeys: new Set(),
      perStop: 5,
    });
    expect(numRes.selected.map((p) => p.parcelId)).toEqual(['N2', 'N1']);
    expect(numRes.selected[0].sameStreet).toBe(true);
    expect(numRes.selected[1].sameStreet).toBe(false);
  });

  test('persistNeighborBatch locks parcel, rechecks cooldown in-tx, inserts immutable snapshot rows, and loadBatchForReprint guards retired rows & parity warnings', async () => {
    const retired = [];
    const inserted = [];
    const rawCalls = [];
    const makeTxMock = (recentHit = null) => {
      const fn = jest.fn((table) => ({
        where: jest.fn(function () { return this; }),
        orWhere: jest.fn(function () { return this; }),
        whereNull: jest.fn(function () { return this; }),
        whereNotNull: jest.fn(function () { return this; }),
        whereIn: jest.fn(function () { return this; }),
        first: jest.fn(async () => (table === 'mail_prospects' ? recentHit : null)),
        select: jest.fn(async () => []),
        update: jest.fn(async (patch) => { retired.push(patch); return 1; }),
        insert: jest.fn((row) => {
          inserted.push(row);
          return { returning: jest.fn(async () => [{ id: `mp-${inserted.length}`, page_token: row.page_token }]) };
        }),
      }));
      fn.raw = jest.fn(async (sql, bindings) => { rawCalls.push({ sql, bindings }); return { rows: [] }; });
      return fn;
    };
    const fakeTrx = makeTxMock(null);
    const fakeConn = Object.assign(jest.fn(), {
      transaction: jest.fn(async (fn) => fn(fakeTrx)),
    });
    const now = new Date('2026-12-18T12:00:00Z');
    const res = await persistNeighborProspect(fakeConn, {
      parcelId: 'P001',
      addressLine1: '104 PALM BREEZE WAY',
      city: 'PARRISH',
      zip: '34219',
      subdivision: 'SILVERLEAF',
      facts: { homeSqft: 2200, stories: 1.5, lotSqft: 6800 },
      priceAnnual: 512.06,
      priceSetupFee: 0,
      priceDigest: 'dig-new',
    }, { routeDate: '2026-12-22', batchName: 'nb-20261222-test', now });

    expect(fakeConn.transaction).toHaveBeenCalledTimes(1);
    expect(rawCalls[0]).toMatchObject({ bindings: ['neighbor-blitz-parcel', 'P001'] });
    expect(res).toMatchObject({ id: 'mp-1', mailBatch: 'nb-20261222-test', reused: false });
    expect(retired).toHaveLength(1);
    expect(retired[0]).toEqual({ status: 'not_eligible', reason: 'reissued_after_cooldown', updated_at: now });
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({
      list_key: 'neighbor_blitz',
      source_ref: 'P001:2026-12-22',
      mail_batch: 'nb-20261222-test',
      mailed_at: now,
      stories: 1.5,
      home_stories: 1.5,
      price_annual: 512.06,
    });
    const snap = JSON.parse(inserted[0].mailed_price);
    expect(snap).toMatchObject({ plan: 'pest_quarterly', annual: 512.06, monthly: 42.67, setupFee: 0 });

    // Concurrent run inside cooldown is skipped inside the lock without retiring the freshly issued row
    const concurrentTrx = makeTxMock({ id: 'mp-fresh' });
    const concurrentConn = Object.assign(jest.fn(), { transaction: jest.fn(async (fn) => fn(concurrentTrx)) });
    const skippedRes = await persistNeighborProspect(concurrentConn, {
      parcelId: 'P001',
      addressLine1: '104 PALM BREEZE WAY',
      city: 'PARRISH',
      zip: '34219',
      subdivision: 'SILVERLEAF',
      facts: { homeSqft: 2200, stories: 1.5, lotSqft: 6800 },
      priceAnnual: 512.06,
      priceSetupFee: 0,
      priceDigest: 'dig-new',
    }, { routeDate: '2026-12-23', batchName: 'nb-20261223-test', now });
    expect(skippedRes).toMatchObject({ skippedAtCommit: true, id: null });
    expect(retired).toHaveLength(1); // still 1 — concurrent run did NOT retire the fresh row!

    // Locks acquire in deterministic sorted pin order while preserving route item insertion order
    const orderRaw = [];
    const orderIns = [];
    const orderTrx = jest.fn(() => ({
      where: jest.fn(function () { return this; }),
      orWhere: jest.fn(function () { return this; }),
      whereNull: jest.fn(function () { return this; }),
      whereNotNull: jest.fn(function () { return this; }),
      whereIn: jest.fn(function () { return this; }),
      first: jest.fn(async () => null),
      select: jest.fn(async () => []),
      update: jest.fn(async () => 0),
      insert: jest.fn((row) => {
        orderIns.push(row.parcel_pin);
        return { returning: jest.fn(async () => [{ id: `mp-o-${orderIns.length}`, page_token: row.page_token }]) };
      }),
    }));
    orderTrx.raw = jest.fn(async (_sql, bindings) => { orderRaw.push(bindings[1]); return { rows: [] }; });
    const orderConn = Object.assign(jest.fn(), { transaction: jest.fn(async (fn) => fn(orderTrx)) });
    const baseItem = {
      addressLine1: '104 PALM BREEZE WAY', city: 'PARRISH', zip: '34219', subdivision: 'SILVERLEAF',
      facts: { homeSqft: 2200, stories: 1.5, lotSqft: 6800 }, priceAnnual: 512.06, priceSetupFee: 0, priceDigest: 'dig-o',
    };
    await persistNeighborBatch(orderConn, [
      { ...baseItem, parcelId: 'P009' },
      { ...baseItem, parcelId: 'P001' },
    ], { routeDate: '2026-12-22', batchName: 'nb-20261222-ord', now });
    expect(orderRaw).toEqual(['P001', 'P009']);
    expect(orderIns).toEqual(['P009', 'P001']);

    // Reprint reads live eligible rows, normalizes pg Date objects (local midnight) to YYYY-MM-DD, marks parity as REPRINT_REVIEW_REQUIRED, and refuses retired rows
    const liveReprintRow = {
      id: 'mp-1', status: 'eligible', parcel_pin: 'P001', recorded_date: new Date(2026, 11, 22, 0, 0, 0),
      address_line1: '104 PALM BREEZE WAY', city: 'PARRISH', zip: '34219', subdivision: 'SILVERLEAF',
      home_sqft: 2200, home_stories: 1.5, lot_sqft: 6800, page_token: inserted[0].page_token,
      price_status: 'priced', price_annual: 512.06, price_setup_fee: 0, priced_at: now,
      mailed_at: now, mailed_price: inserted[0].mailed_price,
    };
    const reprintConn = jest.fn(() => ({
      where: jest.fn(function () { return this; }),
      orderBy: jest.fn(function () { return this; }),
      select: jest.fn(async () => [liveReprintRow]),
    }));
    const reprinted = await loadBatchForReprint(reprintConn, 'nb-20261222-test');
    expect(reprinted.ok).toBe(true);
    expect(reprinted.routeDate).toBe('2026-12-22');
    expect(reprinted.totalNeighbors).toBe(1);
    expect(buildOfficeReviewCsv(reprinted)).toContain('REPRINT_REVIEW_REQUIRED');
    const reprintAvery = buildAvery22805ManifestCsv(reprinted, 'https://portal.wavespestcontrol.com');
    expect(reprintAvery).toContain('$128.02 per application');
    expect(reprintAvery).toContain('$42.67 a month average');

    const retiredReprintConn = jest.fn(() => ({
      where: jest.fn(function () { return this; }),
      orderBy: jest.fn(function () { return this; }),
      select: jest.fn(async () => [{ ...liveReprintRow, status: 'not_eligible' }]),
    }));
    expect(await loadBatchForReprint(retiredReprintConn, 'nb-20261222-test')).toMatchObject({
      ok: false, error: 'batch_contains_retired_rows', retiredCount: 1,
    });
  });

  test('refuses empty allowlist, enforces 15-stop cap, zero owner PII, zero prices on tech sheet, and compliant per-application print copy', async () => {
    const refused = await buildNeighborBlitzPlan({
      anchors: [anchor],
      approvedSubdivisions: '',
      routeDate: '2026-12-22',
    });
    expect(refused).toMatchObject({ ok: false, error: 'approved_subdivisions_required', totalNeighbors: 0 });

    const manyAnchors = Array.from({ length: 22 }, (_, i) => ({
      ...anchor,
      addressLine1: `${100 + i * 2} Palm Breeze Way`,
    }));
    const lookupSpy = jest.fn(async () => ({ parcels: sampleParcels.slice(0, 3) }));
    const priceSpy = jest.fn(async (row) => ({
      status: 'priced',
      priceAnnual: row.address_line1.includes('104') ? 540 : 624,
      priceSetupFee: row.address_line1.includes('104') ? 0 : 49,
      priceDigest: 'digest-1',
    }));

    const insertedRows = [];
    const fakeTrx = jest.fn(() => ({
      where: jest.fn(function () { return this; }),
      orWhere: jest.fn(function () { return this; }),
      whereNull: jest.fn(function () { return this; }),
      whereNotNull: jest.fn(function () { return this; }),
      whereIn: jest.fn(function () { return this; }),
      first: jest.fn(async () => null),
      select: jest.fn(async () => []),
      update: jest.fn(async () => 0),
      insert: jest.fn((row) => {
        insertedRows.push(row);
        return { returning: jest.fn(async () => [{ id: `mp-${insertedRows.length}`, page_token: row.page_token }]) };
      }),
    }));
    fakeTrx.raw = jest.fn(async () => ({ rows: [] }));
    const fakeConn = Object.assign(jest.fn(), {
      transaction: jest.fn(async (fn) => fn(fakeTrx)),
    });

    const plan = await buildNeighborBlitzPlan({
      conn: fakeConn,
      anchors: manyAnchors,
      approvedSubdivisions: 'SILVERLEAF',
      routeDate: '2026-12-22',
      maxStops: 99,
      perStop: MAX_NEIGHBORS_PER_STOP,
      execute: true,
      deps: {
        excludedKeys: new Set(),
        lookupNearbyCountyParcels: lookupSpy,
        priceHome: priceSpy,
      },
    });

    expect(plan.ok).toBe(true);
    expect(plan.batchName).toMatch(/^nb-20261222-[0-9a-f]{6}$/);
    expect(fakeConn.transaction).toHaveBeenCalledTimes(1);
    expect(plan.stops).toHaveLength(MAX_STOPS_PER_RUN);
    expect(lookupSpy).toHaveBeenCalledTimes(MAX_STOPS_PER_RUN);
    expect(insertedRows.length).toBeGreaterThan(0);
    for (const row of insertedRows) {
      expect(row.list_key).toBe('neighbor_blitz');
      expect(row.recipient_names).toBe('[]');
      expect(row.seller_names).toBe('[]');
      expect(row.source_customer_id).toBeUndefined();
      expect(row.page_token).toMatch(/^[0-9a-f]{32}$/);
      expect(row.mailed_at).toBeInstanceOf(Date);
      expect(row.mail_batch).toBe(plan.batchName);
    }

    const officeCsv = buildOfficeReviewCsv(plan);
    expect(officeCsv).toContain('REVIEW_BELOW_ANCHOR');
    expect(officeCsv).toContain('104 PALM BREEZE WAY');

    const techMd = buildTechRouteSheetMarkdown(plan);
    expect(techMd).toContain('104 PALM BREEZE WAY');
    expect(techMd).toContain('Never place anything in or on a mailbox');
    expect(techMd).not.toMatch(/\$/);

    const averyCsv = buildAvery22805ManifestCsv(plan, 'https://portal.wavespestcontrol.com');
    expect(averyCsv).toContain('https://portal.wavespestcontrol.com/h/');
    expect(averyCsv).toContain('$135 per application');
    expect(averyCsv).toContain('$45 a month average');
    expect(averyCsv).toContain('$49 setup fee');
    expect(averyCsv).not.toContain('/mo');
  });

  test('CLI enforces --execute/--reprint-batch, skips secondary-property anchors missing coords, and preserves existing out-dir permissions', () => {
    expect(parseArgs(['--route-date', '2026-12-22', '--allow-subdivisions', 'SILVERLEAF'])).toMatchObject({ execute: false });
    expect(parseArgs(['--route-date', '2026-12-22', '--allow-subdivisions', 'SILVERLEAF', '--execute'])).toMatchObject({ execute: true });
    expect(parseArgs(['--reprint-batch', 'nb-20261222-abc123'])).toMatchObject({ reprintBatch: 'nb-20261222-abc123' });
    expect(() => parseArgs(['--write'])).toThrow(/Unknown argument/);

    // Divergent secondary property via stamped address OR via prop_address_line1 MUST NOT fall back to primary coords
    expect(resolveAnchorCoordinates({
      lat: null, lng: null,
      prop_latitude: null, prop_longitude: null,
      service_address_line1: '999 Second Home Dr', service_address_city: 'Sarasota', service_address_zip: '34231',
      address_line1: '100 Primary St', city: 'Parrish', zip: '34219',
      latitude: 27.58, longitude: -82.42,
    })).toBeNull();
    expect(resolveAnchorCoordinates({
      lat: null, lng: null,
      prop_latitude: null, prop_longitude: null,
      service_address_line1: null, service_address_city: null, service_address_zip: null,
      prop_address_line1: '999 Second Home Dr', prop_city: 'Sarasota', prop_zip: '34231',
      address_line1: '100 Primary St', city: 'Parrish', zip: '34219',
      latitude: 27.58, longitude: -82.42,
    })).toBeNull();
    // Stale property link whose address disagrees with stamped visit address MUST NOT supply property coords
    expect(resolveAnchorCoordinates({
      lat: null, lng: null,
      prop_latitude: 27.44, prop_longitude: -82.55,
      prop_address_line1: '100 Old Stale Property St', prop_city: 'Parrish', prop_zip: '34219',
      service_address_line1: '999 Actual Visit Dr', service_address_city: 'Sarasota', service_address_zip: '34231',
      address_line1: '100 Primary St', city: 'Parrish', zip: '34219',
      latitude: 27.58, longitude: -82.42,
    })).toBeNull();
    // Non-divergent primary address MAY fall back to primary coords
    expect(resolveAnchorCoordinates({
      lat: null, lng: null,
      prop_latitude: null, prop_longitude: null,
      service_address_line1: '100 Primary Street', service_address_city: 'Parrish', service_address_zip: '34219',
      address_line1: '100 Primary St', city: 'Parrish', zip: '34219',
      latitude: 27.58, longitude: -82.42,
    })).toEqual({ lat: 27.58, lng: -82.42 });

    // Existing caller-supplied directory permissions are preserved (never chmod'd) while runDir gets 0700; world-writable dirs rejected
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'waves-nb-test-'));
    try {
      fs.chmodSync(tmpBase, 0o755);
      const runDir = ensurePrivateOutputDir(tmpBase, '2026-12-22', 'preview');
      expect(fs.statSync(tmpBase).mode & 0o777).toBe(0o755);
      expect(fs.statSync(runDir).mode & 0o777).toBe(0o700);
      fs.chmodSync(tmpBase, 0o777);
      expect(() => ensurePrivateOutputDir(tmpBase, '2026-12-22', 'preview')).toThrow(/world-writable/);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  test('anchorPriceParityWarning flags only when neighbor monthly price is strictly lower than anchor customer rate', () => {
    expect(anchorPriceParityWarning(540, 49)).toBe(true);
    expect(anchorPriceParityWarning(588, 49)).toBe(false);
    expect(anchorPriceParityWarning(624, 49)).toBe(false);
    expect(anchorPriceParityWarning(540, null)).toBe(false);
  });

  test('GATE_MAIL_NEIGHBOR_BLITZ stays dark by default and toggles independently from GATE_MAIL_HOME_PAGE', () => {
    const prevHome = process.env.GATE_MAIL_HOME_PAGE;
    const prevBlitz = process.env.GATE_MAIL_NEIGHBOR_BLITZ;
    try {
      delete process.env.GATE_MAIL_HOME_PAGE;
      delete process.env.GATE_MAIL_NEIGHBOR_BLITZ;
      expect(mailHomePageLive()).toBe(false);
      expect(mailNeighborBlitzLive()).toBe(false);

      process.env.GATE_MAIL_HOME_PAGE = 'true';
      expect(mailHomePageLive()).toBe(true);
      expect(mailNeighborBlitzLive()).toBe(false);

      delete process.env.GATE_MAIL_HOME_PAGE;
      process.env.GATE_MAIL_NEIGHBOR_BLITZ = 'true';
      expect(mailHomePageLive()).toBe(false);
      expect(mailNeighborBlitzLive()).toBe(true);
    } finally {
      if (prevHome === undefined) delete process.env.GATE_MAIL_HOME_PAGE;
      else process.env.GATE_MAIL_HOME_PAGE = prevHome;
      if (prevBlitz === undefined) delete process.env.GATE_MAIL_NEIGHBOR_BLITZ;
      else process.env.GATE_MAIL_NEIGHBOR_BLITZ = prevBlitz;
    }
  });
});
