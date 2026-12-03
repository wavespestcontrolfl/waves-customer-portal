'use strict';

const { generateEstimate } = require('../services/pricing-engine');
const { priceDethatching } = require('../services/pricing-engine/service-pricing');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { beforeYouBookBlock } = require('../services/estimate-before-you-book');
const { areaAddOnReplayOverrides } = require('../services/estimate-area-addon-knob-replay');
const { deriveTotalsFromEstimateData } = require('../services/admin-estimate-persistence');
const { _test: copilotTest } = require('../services/live-call-copilot');
const cleanupMigration = require('../models/migrations/20261203043000_turf_specialties_catalog_cleanup');
const quikproMigration = require('../models/migrations/20261203044500_deactivate_discontinued_quikpro_vendor_quote');

const MEASURED = {
  homeSqFt: 2000,
  stories: 1,
  lotSqFt: 10000,
  measuredTurfSf: 5000,
  propertyType: 'single_family',
  zone: 'A',
  features: { shrubs: 'moderate', trees: 'moderate', complexity: 'moderate' },
};

describe('Turf Specialties & Area Add-Ons PR 1 zero-price bug fixes', () => {
  const prevAreaGate = process.env.GATE_AREA_ADDONS;
  const prevNewV1Gate = process.env.GATE_ESTIMATOR_NEW_SERVICES_V1;

  beforeEach(() => {
    process.env.GATE_AREA_ADDONS = 'true';
    process.env.GATE_ESTIMATOR_NEW_SERVICES_V1 = 'true';
  });

  afterEach(() => {
    if (prevAreaGate === undefined) delete process.env.GATE_AREA_ADDONS;
    else process.env.GATE_AREA_ADDONS = prevAreaGate;
    if (prevNewV1Gate === undefined) delete process.env.GATE_ESTIMATOR_NEW_SERVICES_V1;
    else process.env.GATE_ESTIMATOR_NEW_SERVICES_V1 = prevNewV1Gate;
  });

  test('Top Dressing quote-only lines never leak formula totals into summary.oneTimeTotal or year1Total', () => {
    const estimate = generateEstimate({
      ...MEASURED,
      services: { topDressing: { depth: 'eighth' } },
    });
    const td = estimate.lineItems.find((line) => line.service === 'top_dressing');
    expect(td.requiresCustomQuote).toBe(true);
    expect(td.customQuoteReason).toBe('top_dressing_quote_only');
    expect(estimate.summary.oneTimeTotal).toBe(0);
    expect(estimate.summary.year1Total).toBe(0);

    const mapped = mapV1ToLegacyShape(estimate);
    expect(mapped.oneTime.total).toBe(0);

    // Persistence (deriveTotalsFromEstimateData) must not add Top Dressing's formula back
    // when paired with manager-approved St. Augustine dethatching (even if baseEstimatePrice is present).
    const combined = generateEstimate({
      ...MEASURED,
      services: {
        topDressing: { depth: 'eighth' },
        dethatching: {
          lawnSqFt: 5000,
          grassType: 'st_augustine',
          managerApproved: true,
          managerApprovalReason: 'manager_override',
        },
      },
    });
    const combinedMapped = mapV1ToLegacyShape(combined);
    const dethatchRow = combinedMapped.oneTime.items.find((row) => row.service === 'dethatching');
    expect(dethatchRow.price).toBeGreaterThan(0);
    const tdMappedRow = combinedMapped.oneTime.specItems.find((row) => row.service === 'top_dressing');
    expect(tdMappedRow.price).toBeNull();
    expect(tdMappedRow.quoteRequired).toBe(true);
    tdMappedRow.baseEstimatePrice = 420;
    const derived = deriveTotalsFromEstimateData({ result: combinedMapped, engineResult: combined });
    expect(derived.onetimeTotal).toBe(dethatchRow.price);

    // Priced low-confidence turf services (requiresCustomQuote without quoteRequired) still sum into oneTimeTotal.
    const lowConfidenceLawnPest = generateEstimate({
      homeSqFt: 2000,
      lotSqFt: 10000,
      stories: 1,
      services: { lawnPestControl: {} },
    });
    const lawnPestLine = lowConfidenceLawnPest.lineItems.find((line) => line.service === 'one_time_lawn');
    expect(lawnPestLine.price).toBeGreaterThanOrEqual(115);
    expect(lowConfidenceLawnPest.summary.oneTimeTotal).toBeGreaterThanOrEqual(lawnPestLine.price);
  });

  test('Dethatching with 0 sq ft fails closed with missing_dethatching_area_sqft measurement hold', () => {
    const line = priceDethatching(0, { grassType: 'bermuda' });
    expect(line).toMatchObject({
      service: 'dethatching',
      lawnSqFt: 0,
      price: null,
      estimatedPrice: null,
      quoteRequired: true,
      requiresMeasurement: true,
      requiresManualReview: true,
      requiresCustomQuote: true,
      manualReviewReasons: ['missing_dethatching_area_sqft'],
      customQuoteReason: 'missing_dethatching_area_sqft',
    });

    const est = generateEstimate({
      homeSqFt: 2000,
      lotSqFt: 0,
      lawnSqFt: 0,
      services: { dethatching: { lawnSqFt: 0, grassType: 'bermuda' } },
    });
    const estLine = est.lineItems.find((item) => item.service === 'dethatching');
    expect(estLine.price).toBeNull();
    expect(estLine.quoteRequired).toBe(true);
    expect(est.summary.oneTimeTotal).toBe(0);
  });

  test('Standalone Fire Ant + Area Add-On shares one drive and one $8 admin charge (no double-charge)', () => {
    const viaAreaAddOns = generateEstimate({
      ...MEASURED,
      services: {
        areaAddOns: [
          { key: 'fire_ant_yard', areaSqFt: 5000 },
          { key: 'bed_pre_emergent', areaSqFt: 1000 },
        ],
        areaAddOnVisit: 'standalone',
      },
    });
    const mixedStandalone = generateEstimate({
      ...MEASURED,
      services: {
        fireAnt: { areaSqFt: 5000 },
        areaAddOns: [{ key: 'bed_pre_emergent', areaSqFt: 1000 }],
        areaAddOnVisit: 'standalone',
      },
    });
    const mixedSameTrip = generateEstimate({
      ...MEASURED,
      services: {
        fireAnt: { areaSqFt: 5000 },
        areaAddOns: [{ key: 'bed_pre_emergent', areaSqFt: 1000 }],
        areaAddOnVisit: 'sameTripAddOn',
      },
    });

    expect(viaAreaAddOns.summary.oneTimeTotal).toBe(178);
    expect(mixedStandalone.summary.oneTimeTotal).toBe(178);
    expect(mixedSameTrip.summary.oneTimeTotal).toBe(178);

    const bedStandalone = mixedStandalone.lineItems.find((line) => line.addOnKey === 'bed_pre_emergent');
    expect(bedStandalone.carriesVisitDrive).toBe(false);
    expect(bedStandalone.carriesJobAdmin).toBe(false);
    expect(bedStandalone.price).toBe(49);
    expect(mixedStandalone.pricingMetadata.shareFireAntVisitCharges).toBe(true);

    // Post-change saved estimate replays at the shared $178 total.
    const savedNew = { result: mapV1ToLegacyShape(mixedStandalone), engineResult: mixedStandalone };
    const replayedNew = generateEstimate({
      ...MEASURED,
      services: {
        fireAnt: { areaSqFt: 5000 },
        areaAddOns: [{ key: 'bed_pre_emergent', areaSqFt: 1000 }],
        areaAddOnVisit: 'standalone',
      },
      ...areaAddOnReplayOverrides(savedNew),
    });
    expect(replayedNew.summary.oneTimeTotal).toBe(178);

    // Pre-change saved estimate (no shareFireAntVisitCharges stamp, bed add-on carried drive/admin at $99)
    // preserves its original $228 quoted total on replay.
    const savedLegacy = JSON.parse(JSON.stringify(savedNew));
    delete savedLegacy.result.pricingMetadata.shareFireAntVisitCharges;
    delete savedLegacy.engineResult.pricingMetadata.shareFireAntVisitCharges;
    for (const row of savedLegacy.result.oneTime.items) {
      if (row.addOnKey === 'bed_pre_emergent') {
        row.price = 99;
        row.carriesVisitDrive = true;
        row.carriesJobAdmin = true;
      }
    }
    const replayedLegacy = generateEstimate({
      ...MEASURED,
      services: {
        fireAnt: { areaSqFt: 5000 },
        areaAddOns: [{ key: 'bed_pre_emergent', areaSqFt: 1000 }],
        areaAddOnVisit: 'standalone',
      },
      ...areaAddOnReplayOverrides(savedLegacy),
    });
    expect(replayedLegacy.summary.oneTimeTotal).toBe(228);
    expect(replayedLegacy.lineItems.find((line) => line.addOnKey === 'bed_pre_emergent').price).toBe(99);
  });

  test('Fire Ant routes as lawn_care / L&O across commercial checks, before-you-book, and live-call-copilot', () => {
    const commercial = generateEstimate({
      homeSqFt: 4000,
      lotSqFt: 15000,
      isCommercial: true,
      propertyType: 'commercial',
      services: { fireAnt: { areaSqFt: 5000 } },
    });
    expect(commercial.lineItems[0]).toMatchObject({
      service: 'commercial_lawn',
      quoteRequired: true,
    });

    const faEngine = generateEstimate({ ...MEASURED, services: { fireAnt: { areaSqFt: 5000 } } });
    const faMapped = mapV1ToLegacyShape(faEngine);
    const byb = beforeYouBookBlock({
      status: 'sent',
      expires_at: new Date(Date.now() + 86400000).toISOString(),
      onetime_total: faEngine.summary.oneTimeTotal,
      estimate_data: {
        category: 'RESIDENTIAL',
        result: faMapped,
        engineResult: faEngine,
      },
    }).beforeYouBook;
    expect(byb.sections.some((section) => section.key === 'lawn')).toBe(true);
    expect(byb.sections.some((section) => section.key === 'pest')).toBe(false);

    const copilotMatch = copilotTest.matchCatalogMatches('We have fire ant mounds all over the yard.', []);
    expect(copilotMatch.cueLines).toEqual(['lawn']);
  });

  test('catalog cleanup migration updates all 5 targets idempotently and has no-op down()', async () => {
    const updates = [];
    const fakeKnex = Object.assign(
      (table) => {
        const filters = [];
        const chain = {
          where(cond) {
            filters.push(cond);
            return chain;
          },
          andWhere(col, val) {
            filters.push({ [col]: val });
            return chain;
          },
          async update(payload) {
            updates.push({ table, filters, payload });
            return 1;
          },
        };
        return chain;
      },
      {
        schema: {
          hasTable: async () => true,
        },
        fn: {
          now: () => 'NOW()',
        },
      },
    );

    await cleanupMigration.up(fakeKnex);

    expect(updates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        table: 'services',
        filters: [{ service_key: 'top_dressing' }],
        payload: expect.objectContaining({
          public_quote_selectable: false,
          base_price: null,
          price_range_min: null,
          price_range_max: null,
        }),
      }),
      expect.objectContaining({
        table: 'services',
        filters: [{ service_key: 'plugging' }, { base_price: 2443 }],
        payload: expect.objectContaining({
          base_price: 250.00,
          price_range_min: 250.00,
        }),
      }),
      expect.objectContaining({
        table: 'services',
        filters: [{ service_key: 'fire_ant' }],
        payload: expect.objectContaining({
          tax_service_key: 'lawn_care',
          license_category: 'L&O',
        }),
      }),
      expect.objectContaining({
        table: 'products_catalog',
        filters: [{
          name: 'Nufarm Arena 0.25G Clothianidin 0.25 Systemic Granular Insecticide',
          active: true,
        }],
        payload: expect.objectContaining({ active: false }),
      }),
      expect.objectContaining({
        table: 'products_catalog',
        filters: [{ name: 'Roundup QuikPro SC' }],
        payload: expect.objectContaining({ needs_pricing: true }),
      }),
      expect.objectContaining({
        table: 'vendor_pricing',
        filters: [{ vendor_sku: '89149037-NLA' }],
        payload: expect.objectContaining({
          availability: 'discontinued',
          availability_status: 'out_of_stock',
        }),
      }),
    ]));

    await expect(cleanupMigration.down(fakeKnex)).resolves.toBeUndefined();
  });

  test('discontinued QuikPro follow-up migration deactivates SKU 89149037-NLA and recalculates best price', async () => {
    const updates = [];
    const recalculated = [];
    const fakeKnex = Object.assign(
      (table) => {
        const filters = [];
        const chain = {
          where(cond) {
            filters.push(cond);
            return chain;
          },
          async select() {
            return [{ id: 'vp-1', product_id: 'prod-quikpro' }];
          },
          async update(payload) {
            updates.push({ table, filters, payload });
            return 1;
          },
        };
        return chain;
      },
      {
        schema: { hasTable: async () => true },
        fn: { now: () => 'NOW()' },
      },
    );

    await quikproMigration.up(fakeKnex, {
      recalcBestPrice: async (productId) => { recalculated.push(productId); },
    });

    expect(updates).toEqual([
      expect.objectContaining({
        table: 'vendor_pricing',
        filters: [{ vendor_sku: '89149037-NLA' }],
        payload: expect.objectContaining({
          is_active: false,
          is_best_price: false,
          availability: 'discontinued',
          availability_status: 'out_of_stock',
        }),
      }),
    ]);
    expect(recalculated).toEqual(['prod-quikpro']);
    await expect(quikproMigration.down(fakeKnex)).resolves.toBeUndefined();
  });
});
