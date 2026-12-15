/**
 * Estimate view — the treatable lawn area next to the lawn price (owner ask
 * 2026-08-12: "showcase the estimated treatable area by the price, because
 * this dictates how much solution and what we charge per application").
 *
 * The number already existed on the estimate (show-your-work AI card); this
 * surfaces it on the lawn PriceCard itself. Invariants:
 *
 *   - measuredBasisForSection takes the RESOLVED estResult — the same object
 *     the price ladder is built from — never raw estData. ui-verify caught
 *     the card showing 3,410 sq ft beside a price computed from 4,793 when
 *     the two reads used different objects.
 *   - lawn_care + commercial_lawn only; never the synthetic 'bundle' card.
 *   - engine-backed shape ({engineResult.lineItems}) is read when lawnMeta
 *     is absent (codex #3376 r1); slim wizard lines fall through to null.
 *   - a county seed is county, never satellite; a PARCEL-CAPPED vision
 *     figure keeps turfBasis 'estimatedTurfSf' but must NOT claim satellite
 *     (codex #3376 r1 — the cap rides on fieldVerify/property.turfFlags).
 *   - no verify-on-first-visit wording anywhere (owner ruling 2026-08-12 —
 *     it writes a work order for the field tech).
 */

const estimatePublic = require('../routes/estimate-public');

const {
  measuredBasisForSection,
  attachMeasuredBasis,
  stampTreeShrubPalmCount,
  buildPricingBundle,
} = estimatePublic;
const { setEstimatePricingCache, clearAllEstimatePricingCache } = require('../services/estimate-pricing-cache');

const v1Result = (lawnMeta, extra = {}) => ({ results: { lawnMeta }, ...extra });
const tsV1Result = (tsMeta, extra = {}) => ({ results: { tsMeta }, ...extra });

describe('measuredBasisForSection', () => {
  test('returns null for non-basis sections, bundle card, and tree_shrub without T&S basis data', () => {
    const result = v1Result({ lsf: 7500, turfBasis: 'estimatedTurfSf' });
    for (const key of ['pest_control', 'mosquito', 'termite_bait', 'tree_shrub', 'bundle']) {
      expect(measuredBasisForSection(key, result)).toBeNull();
    }
  });

  test('formats the priced area from v1 lawnMeta with a source label', () => {
    expect(measuredBasisForSection('lawn_care', v1Result({ lsf: 7500, turfBasis: 'estimatedTurfSf' }))).toEqual({
      label: 'Treatable lawn',
      value: '7,500 sq ft',
      source: 'AI satellite measurement',
    });
  });

  test('reads the flattened legacy shape (lawnMeta at top level)', () => {
    expect(measuredBasisForSection('lawn_care', { lawnMeta: { lsf: 6200, turfBasis: 'measuredTurfSf' } })).toEqual({
      label: 'Treatable lawn',
      value: '6,200 sq ft',
      source: 'On-file measurement',
    });
  });

  test('falls back to the engine-shape lawn line when lawnMeta is absent', () => {
    const engineShape = { lineItems: [{ service: 'lawn_care', lawnSqFt: 5100, turfBasis: 'estimatedTurfSf' }] };
    expect(measuredBasisForSection('lawn_care', engineShape)).toEqual({
      label: 'Treatable lawn',
      value: '5,100 sq ft',
      source: 'AI satellite measurement',
    });
  });

  test('commercial_lawn sections read the commercial line', () => {
    const engineShape = { lineItems: [{ service: 'commercial_lawn', lawnSqFt: 22000, turfBasis: 'measuredTurfSf' }] };
    expect(measuredBasisForSection('commercial_lawn', engineShape)).toEqual({
      label: 'Treatable lawn',
      value: '22,000 sq ft',
      source: 'On-file measurement',
    });
  });

  test('slim wizard lines (no lawnSqFt) yield no line at all', () => {
    const slim = { lineItems: [{ service: 'lawn_care', perApp: 65.33 }] };
    expect(measuredBasisForSection('lawn_care', slim)).toBeNull();
  });

  test('a parcel-capped vision figure does NOT claim a satellite measurement', () => {
    // computeTurfArea keeps turfBasis 'estimatedTurfSf' on a parcel clamp;
    // the flag rides on fieldVerify (v1) / property.turfFlags (engine).
    const capped = v1Result(
      { lsf: 4200, turfBasis: 'estimatedTurfSf' },
      { fieldVerify: ['TURF_CAPPED_TO_PARCEL'] }
    );
    expect(measuredBasisForSection('lawn_care', capped).source).toBe('Estimated from your property records');

    const cappedEngine = {
      lineItems: [{ service: 'lawn_care', lawnSqFt: 4200, turfBasis: 'estimatedTurfSf' }],
      property: { turfFlags: ['TURF_CAPPED_TO_PARCEL'] },
    };
    expect(measuredBasisForSection('lawn_care', cappedEngine).source).toBe('Estimated from your property records');
  });

  test('county seed is county, never satellite; unknown bases fall to the estimate family', () => {
    expect(measuredBasisForSection('lawn_care', v1Result({ lsf: 2721, turfBasis: 'countyPrior' })).source)
      .toBe('County records (estimated)');
    expect(measuredBasisForSection('lawn_care', v1Result({ lsf: 6000, turfBasis: 'someNewBasis' })).source)
      .toBe('Estimated from your property records');
  });

  test('no label anywhere promises tech verification (owner ruling 2026-08-12)', () => {
    for (const basis of ['measuredTurfSf', 'lawnSqFt', 'estimatedTurfSf', 'countyPrior', 'plausibleMaxTurfCap', 'lotFallback', 'legacyHardscapeEstimate', 'unknown']) {
      const out = measuredBasisForSection('lawn_care', v1Result({ lsf: 5000, turfBasis: basis }));
      expect(out.source).not.toMatch(/verify|verified|first visit|tech/i);
    }
  });

  test('zero or missing area yields no block (never a bare or guessed claim)', () => {
    expect(measuredBasisForSection('lawn_care', v1Result({ lsf: 0 }))).toBeNull();
    expect(measuredBasisForSection('lawn_care', v1Result({}))).toBeNull();
    expect(measuredBasisForSection('lawn_care', {})).toBeNull();
  });

  test('tree_shrub formats rounded plant beds and carries priced palmCount without repeating palms in value', () => {
    const out = measuredBasisForSection('tree_shrub', tsV1Result({
      eb: 620,
      palmCount: 8,
      palmCountSource: 'service_line',
    }));
    expect(out).toEqual({
      scope: 'tree_shrub',
      label: 'Plant beds',
      value: 'about 600 sq ft',
      source: 'Our estimate for your property',
      bedAreaSqFt: 620,
      palmCount: 8,
    });
    expect(out.value).not.toMatch(/palm/i);
    expect(out.source).not.toMatch(/verify|verified|first visit|tech|satellite/i);
  });

  test('tree_shrub rounds bed area to nearest 50 at/above 50 sq ft and preserves exact small beds', () => {
    expect(measuredBasisForSection('tree_shrub', tsV1Result({ eb: 575 })).value).toBe('about 600 sq ft');
    expect(measuredBasisForSection('tree_shrub', tsV1Result({ eb: 1230 })).value).toBe('about 1,250 sq ft');
    expect(measuredBasisForSection('tree_shrub', tsV1Result({ eb: 35 })).value).toBe('about 35 sq ft');
  });

  test('tree_shrub beds-only quote (zero or unpriced legacy palms) returns palmCount null', () => {
    const unpricedLegacy = tsV1Result({
      eb: 600,
      palmCount: 5,
      palmCountSource: 'property',
      pricingKnobs: { routinePalmCarePerPalmMonthly: 0 },
    });
    expect(measuredBasisForSection('tree_shrub', unpricedLegacy)).toEqual({
      scope: 'tree_shrub',
      label: 'Plant beds',
      value: 'about 600 sq ft',
      source: 'Our estimate for your property',
      bedAreaSqFt: 600,
      palmCount: null,
    });
  });

  test('tree_shrub mapped tsMeta is exclusive over stale raw lineItems (both palmCount and zero eb)', () => {
    const revisedNoPalms = {
      results: {
        tsMeta: {
          eb: 600,
          palmCount: 0,
          palmCountSource: 'none',
        },
      },
      lineItems: [{
        service: 'tree_shrub',
        bedArea: 600,
        palmCount: 7,
        palmCountSource: 'service_line',
      }],
    };
    expect(measuredBasisForSection('tree_shrub', revisedNoPalms).palmCount).toBeNull();

    const revisedPalmsOnly = {
      results: {
        tsMeta: {
          eb: 0,
          palmCount: 5,
          palmCountSource: 'service_line',
        },
      },
      lineItems: [{
        service: 'tree_shrub',
        bedArea: 900,
        palmCount: 5,
        palmCountSource: 'service_line',
      }],
    };
    expect(measuredBasisForSection('tree_shrub', revisedPalmsOnly)).toEqual({
      scope: 'tree_shrub',
      label: 'Palms',
      value: '5 palms',
      source: 'Our estimate for your property',
      bedAreaSqFt: null,
      palmCount: 5,
    });

    const revisedRecurringRow = {
      recurring: {
        services: [{ service: 'tree_shrub', bedArea: 600, palmCount: 3, palmCountSource: 'service_line' }],
      },
      lineItems: [{ service: 'tree_shrub', bedArea: 900, palmCount: 5, palmCountSource: 'service_line' }],
    };
    expect(measuredBasisForSection('tree_shrub', revisedRecurringRow)).toEqual({
      scope: 'tree_shrub',
      label: 'Plant beds',
      value: 'about 600 sq ft',
      source: 'Our estimate for your property',
      bedAreaSqFt: 600,
      palmCount: 3,
    });
  });

  test('tree_shrub falls back to Palms label only on palms-only quotes (zero bed area)', () => {
    expect(measuredBasisForSection('tree_shrub', {
      lineItems: [{ service: 'tree_shrub', bedArea: 0, palmCount: 5, palmCountSource: 'service_line' }],
    })).toEqual({
      scope: 'tree_shrub',
      label: 'Palms',
      value: '5 palms',
      source: 'Our estimate for your property',
      bedAreaSqFt: null,
      palmCount: 5,
    });
    expect(measuredBasisForSection('tree_shrub', {
      recurring: { services: [{ service: 'tree_shrub', bedArea: 0, palmCount: 1, palmCountSource: 'service_line' }] },
    })).toEqual({
      scope: 'tree_shrub',
      label: 'Palms',
      value: '1 palm',
      source: 'Our estimate for your property',
      bedAreaSqFt: null,
      palmCount: 1,
    });
  });

  test('tree_shrub returns null when quoteRequired or when neither beds nor priced palms exist', () => {
    expect(measuredBasisForSection('tree_shrub', {
      lineItems: [{ service: 'tree_shrub', bedArea: 900, palmCount: 6, palmCountSource: 'service_line', quoteRequired: true }],
    })).toBeNull();
    expect(measuredBasisForSection('tree_shrub', tsV1Result({ eb: 0, palmCount: 0 }))).toBeNull();
  });
});

describe('attachMeasuredBasis', () => {
  const sections = () => ([
    { key: 'lawn_care', intelligence: { metrics: [], chips: [] } },
    { key: 'tree_shrub', intelligence: { metrics: [], chips: [] } },
    { key: 'pest_control', intelligence: { metrics: [], chips: [] } },
    { key: 'bundle', intelligence: { metrics: [], chips: [] } },
  ]);

  test('stamps lawn and tree_shrub independently, never pest_control or bundle', () => {
    const services = sections();
    attachMeasuredBasis(services, {
      results: {
        lawnMeta: { lsf: 7500, turfBasis: 'estimatedTurfSf' },
        tsMeta: { eb: 620, palmCount: 8, palmCountSource: 'service_line' },
      },
    });
    expect(services[0].intelligence.measuredBasis.value).toBe('7,500 sq ft');
    expect(services[1].intelligence.measuredBasis).toMatchObject({
      scope: 'tree_shrub',
      label: 'Plant beds',
      value: 'about 600 sq ft',
      palmCount: 8,
    });
    expect(services[2].intelligence.measuredBasis).toBeUndefined();
    expect(services[3].intelligence.measuredBasis).toBeUndefined();
  });

  test('skips tree_shrub when section is marked quoteRequired', () => {
    const services = [{ key: 'tree_shrub', quoteRequired: true, intelligence: { metrics: [], chips: [] } }];
    attachMeasuredBasis(services, tsV1Result({ eb: 600, palmCount: 4, palmCountSource: 'service_line' }));
    expect(services[0].intelligence.measuredBasis).toBeUndefined();
  });

  test('stampTreeShrubPalmCount synchronizes measuredBasis.palmCount and strips stale palms-only basis', () => {
    const bedsBundle = {
      services: [{
        key: 'tree_shrub',
        frequencies: [{ key: 'bi_monthly', perServiceTreatments: [{ service: 'tree_shrub', perTreatment: 85 }] }],
        intelligence: {
          measuredBasis: {
            scope: 'tree_shrub',
            label: 'Plant beds',
            value: 'about 600 sq ft',
            source: 'Our estimate for your property',
            bedAreaSqFt: 600,
            palmCount: 3,
          },
        },
      }],
    };
    const synced = stampTreeShrubPalmCount(bedsBundle, 8);
    expect(synced.services[0].intelligence.measuredBasis.palmCount).toBe(8);
    expect(synced.services[0].frequencies[0].perServiceTreatments[0].palmCount).toBe(8);

    const palmsOnlyBundle = {
      services: [{
        key: 'tree_shrub',
        frequencies: [{ key: 'bi_monthly', perServiceTreatments: [{ service: 'tree_shrub', perTreatment: 85, palmCount: 5 }] }],
        intelligence: {
          measuredBasis: {
            scope: 'tree_shrub',
            label: 'Palms',
            value: '5 palms',
            source: 'Our estimate for your property',
            bedAreaSqFt: null,
            palmCount: 5,
          },
        },
      }],
    };
    const cleared = stampTreeShrubPalmCount(palmsOnlyBundle, null);
    expect(cleared.services[0].intelligence.measuredBasis).toBeUndefined();

    const snapshotOnlyBundle = {
      services: [{
        key: 'tree_shrub',
        frequencies: [{ key: 'bi_monthly', perServiceTreatments: [{ service: 'tree_shrub', perTreatment: 85, palmCount: 4 }] }],
        intelligence: { metrics: [], chips: [] },
      }],
    };
    const synthesized = stampTreeShrubPalmCount(snapshotOnlyBundle, 4, { synthesizePalmsBasis: true });
    expect(synthesized.services[0].intelligence.measuredBasis).toEqual({
      scope: 'tree_shrub',
      label: 'Palms',
      value: '4 palms',
      source: 'Our estimate for your property',
      bedAreaSqFt: null,
      palmCount: 4,
    });
  });

  test('cache-hit replay keeps the engine-anchored Tree & Shrub palmCount (including null) over stale stored estData', async () => {
    clearAllEstimatePricingCache();
    const staleStoredEstData = {
      result: {
        recurring: {
          services: [{ service: 'tree_shrub', name: 'Tree & Shrub Care', pa: 90, mo: 45, ann: 540, v: 6 }],
        },
        results: {
          ts: [{ tier: 'standard', v: 6, pa: 90, mo: 45, ann: 540 }],
          tsMeta: { eb: 600, palmCount: 8, palmCountSource: 'service_line' },
        },
      },
    };
    const estimate = {
      id: 'est-cache-anchor-1',
      updated_at: '2026-12-15T05:00:00.000Z',
      estimate_data: JSON.stringify(staleStoredEstData),
    };
    const cachedAnchorBundle = {
      source: 'engine_invocation',
      waveGuardTier: 'Bronze',
      frequencies: [{
        key: 'standard',
        label: 'Standard',
        monthly: 45,
        annual: 540,
        perTreatment: 90,
        visitsPerYear: 6,
        serviceCategory: 'tree_shrub',
        palmCount: 3,
        perServiceTreatments: [{ service: 'tree_shrub', label: 'Tree & Shrub Care', perTreatment: 90, displayPrice: 90, monthly: 45, visitsPerYear: 6, palmCount: 3 }],
      }],
      measuredBasisAnchor: {
        lawn_care: null,
        commercial_lawn: null,
        tree_shrub: {
          scope: 'tree_shrub',
          label: 'Plant beds',
          value: 'about 600 sq ft',
          source: 'Our estimate for your property',
          bedAreaSqFt: 600,
          palmCount: 3,
        },
      },
    };
    setEstimatePricingCache(estimate, cachedAnchorBundle);
    const replayed = await buildPricingBundle(estimate);
    const tsSection = replayed.services.find((s) => s.key === 'tree_shrub');
    expect(tsSection.intelligence.measuredBasis.palmCount).toBe(3);
    expect(tsSection.frequencies[0].perServiceTreatments[0].palmCount).toBe(3);

    // Explicit null palmCount in the engine anchor also outranks stale stored 8 palms.
    const estimateNull = { ...estimate, id: 'est-cache-anchor-null' };
    setEstimatePricingCache(estimateNull, {
      ...cachedAnchorBundle,
      measuredBasisAnchor: {
        ...cachedAnchorBundle.measuredBasisAnchor,
        tree_shrub: { ...cachedAnchorBundle.measuredBasisAnchor.tree_shrub, palmCount: null },
      },
    });
    const replayedNull = await buildPricingBundle(estimateNull);
    const tsSectionNull = replayedNull.services.find((s) => s.key === 'tree_shrub');
    expect(tsSectionNull.intelligence.measuredBasis.palmCount).toBeNull();
    expect(tsSectionNull.frequencies[0].perServiceTreatments[0].palmCount).toBeUndefined();
    clearAllEstimatePricingCache();
  });

  test('residential lawn + Tree & Shrub + termite anchor never emits commercial_lawn key', async () => {
    clearAllEstimatePricingCache();
    const resEstimate = {
      id: 'est-res-lawn-ts-termite',
      updated_at: '2026-12-15T05:05:00.000Z',
      estimate_data: JSON.stringify({
        engineInputs: {
          sqft: 2200,
          lotSize: 10000,
          measuredTurfSf: 4500,
          bedArea: 600,
          services: {
            lawn: { enabled: true, tier: 'standard' },
            treeShrub: { enabled: true, tier: 'standard', palmCount: 4 },
            termiteBait: { enabled: true, linearFeet: 200 },
          },
        },
      }),
    };
    const bundle = await buildPricingBundle(resEstimate);
    expect(bundle.measuredBasisAnchor).toBeTruthy();
    expect(bundle.measuredBasisAnchor.lawn_care).toBeTruthy();
    expect(bundle.measuredBasisAnchor.tree_shrub).toBeTruthy();
    expect(Object.prototype.hasOwnProperty.call(bundle.measuredBasisAnchor, 'commercial_lawn')).toBe(false);
    expect(JSON.stringify(bundle.measuredBasisAnchor)).not.toContain('commercial_');
    clearAllEstimatePricingCache();
  });

  test('quote-required Tree & Shrub line never receives a synthesized measuredBasis through buildPricingBundle', async () => {
    clearAllEstimatePricingCache();
    const qrEstimate = {
      id: 'est-qr-ts-1',
      updated_at: '2026-12-15T05:10:00.000Z',
      monthly_total: 45,
      annual_total: 540,
      estimate_data: JSON.stringify({
        result: {
          recurring: {
            services: [{
              service: 'tree_shrub',
              name: 'Tree & Shrub Care',
              bedArea: 0,
              palmCount: 6,
              palmCountSource: 'service_line',
              quoteRequired: true,
              pa: 90,
              mo: 45,
              ann: 540,
              v: 6,
            }],
          },
          lineItems: [{
            service: 'tree_shrub',
            bedArea: 0,
            palmCount: 6,
            palmCountSource: 'service_line',
            quoteRequired: true,
          }],
        },
      }),
    };
    const bundle = await buildPricingBundle(qrEstimate);
    const tsSection = (bundle.services || []).find((s) => s.key === 'tree_shrub');
    expect(tsSection).toBeTruthy();
    expect(tsSection.intelligence.measuredBasis).toBeUndefined();

    // Replaying the sendSnapshot of that same quote-required row must NOT restore a palms-only basis.
    const qrSnapshotEstimate = {
      ...qrEstimate,
      id: 'est-qr-ts-snap',
      status: 'sent',
      estimate_data: JSON.stringify({
        ...JSON.parse(qrEstimate.estimate_data),
        sendSnapshot: { version: 1, pricingBundle: bundle },
      }),
    };
    const replayedQr = await buildPricingBundle(qrSnapshotEstimate);
    const replayedQrSection = (replayedQr.services || []).find((s) => s.key === 'tree_shrub');
    expect(replayedQrSection?.intelligence?.measuredBasis).toBeUndefined();

    // Replaying an older 6-palm snapshot against revised tsMeta with explicit 0 or unpriced property palms
    // must NOT resurrect the stale 6 palms in the basis or bullet.
    for (const tsMeta of [
      { eb: 600, palmCount: 0, palmCountSource: 'none' },
      { eb: 600, palmCount: 6, palmCountSource: 'property', pricingKnobs: { routinePalmCarePerPalmMonthly: 0 } },
    ]) {
      const staleSnapEst = {
        id: `est-stale-snap-${tsMeta.palmCountSource}`,
        status: 'sent',
        updated_at: '2026-12-15T05:15:00.000Z',
        estimate_data: JSON.stringify({
          result: {
            recurring: { services: [{ service: 'tree_shrub', name: 'Tree & Shrub Care', pa: 90, mo: 45, ann: 540, v: 6 }] },
            results: { ts: [{ tier: 'standard', v: 6, pa: 90, mo: 45, ann: 540 }], tsMeta },
          },
          sendSnapshot: {
            version: 1,
            pricingBundle: {
              source: 'v1_engine_shape',
              waveGuardTier: 'Bronze',
              frequencies: [{
                key: 'standard',
                label: 'Standard',
                monthly: 45,
                annual: 540,
                perTreatment: 90,
                visitsPerYear: 6,
                serviceCategory: 'tree_shrub',
                palmCount: 6,
                perServiceTreatments: [{ service: 'tree_shrub', label: 'Tree & Shrub Care', perTreatment: 90, displayPrice: 90, monthly: 45, visitsPerYear: 6, palmCount: 6 }],
              }],
            },
          },
        }),
      };
      const replayed = await buildPricingBundle(staleSnapEst);
      const sec = replayed.services.find((s) => s.key === 'tree_shrub');
      expect(sec.intelligence.measuredBasis.palmCount).toBeNull();
      expect(sec.frequencies[0].perServiceTreatments[0].palmCount).toBeUndefined();
    }

    // Direct stampTreeShrubPalmCount strips an existing basis when a treatment row is quoteRequired
    // and respects an explicit null anchor.
    const stampedQrRow = stampTreeShrubPalmCount({
      services: [{
        key: 'tree_shrub',
        quoteRequired: false,
        frequencies: [{ key: 'standard', perServiceTreatments: [{ service: 'tree_shrub', perTreatment: 85, quoteRequired: true }] }],
        intelligence: {
          measuredBasis: { scope: 'tree_shrub', label: 'Plant beds', value: 'about 600 sq ft', source: 'Our estimate for your property', bedAreaSqFt: 600, palmCount: 6 },
        },
      }],
    }, 6, { synthesizePalmsBasis: true });
    expect(stampedQrRow.services[0].intelligence.measuredBasis).toBeUndefined();

    // Slim recurring rows without palm evidence must NOT erase a frozen snapshot's priced palm count.
    const slimSnapEst = {
      id: 'est-slim-snap-palms',
      status: 'sent',
      updated_at: '2026-12-15T05:16:00.000Z',
      estimate_data: JSON.stringify({
        result: {
          recurring: { services: [{ service: 'tree_shrub', name: 'Tree & Shrub Care', pa: 90, mo: 45, ann: 540, v: 6 }] },
        },
        sendSnapshot: {
          version: 1,
          pricingBundle: {
            source: 'v1_engine_shape',
            waveGuardTier: 'Bronze',
            frequencies: [{
              key: 'standard',
              label: 'Standard',
              monthly: 45,
              annual: 540,
              perTreatment: 90,
              visitsPerYear: 6,
              serviceCategory: 'tree_shrub',
              palmCount: 4,
              perServiceTreatments: [{ service: 'tree_shrub', label: 'Tree & Shrub Care', perTreatment: 90, displayPrice: 90, monthly: 45, visitsPerYear: 6, palmCount: 4 }],
            }],
          },
        },
      }),
    };
    const slimReplayed = await buildPricingBundle(slimSnapEst);
    const slimSec = slimReplayed.services.find((s) => s.key === 'tree_shrub');
    expect(slimSec.intelligence.measuredBasis).toMatchObject({ label: 'Palms', value: '4 palms', palmCount: 4 });
    expect(slimSec.frequencies[0].perServiceTreatments[0].palmCount).toBe(4);

    // Mixed shape (slim result + authoritative engineResult.lineItems) keeps engineResult's 3 palms over stale 6-palm snapshot.
    const mixedSnapEst = {
      ...slimSnapEst,
      id: 'est-mixed-snap-palms',
      estimate_data: JSON.stringify({
        result: { recurring: { services: [{ service: 'tree_shrub', name: 'Tree & Shrub Care', pa: 90, mo: 45, ann: 540, v: 6 }] } },
        engineResult: { lineItems: [{ service: 'tree_shrub', bedArea: 600, palmCount: 3, palmCountSource: 'service_line' }] },
        sendSnapshot: {
          version: 1,
          pricingBundle: {
            source: 'v1_engine_shape',
            waveGuardTier: 'Bronze',
            frequencies: [{
              key: 'standard',
              label: 'Standard',
              monthly: 45,
              annual: 540,
              perTreatment: 90,
              visitsPerYear: 6,
              serviceCategory: 'tree_shrub',
              palmCount: 6,
              perServiceTreatments: [{ service: 'tree_shrub', label: 'Tree & Shrub Care', perTreatment: 90, displayPrice: 90, monthly: 45, visitsPerYear: 6, palmCount: 6 }],
            }],
          },
        },
      }),
    };
    const mixedReplayed = await buildPricingBundle(mixedSnapEst);
    const mixedSec = mixedReplayed.services.find((s) => s.key === 'tree_shrub');
    expect(mixedSec.intelligence.measuredBasis).toMatchObject({ label: 'Palms', value: '3 palms', palmCount: 3 });
    expect(mixedSec.frequencies[0].perServiceTreatments[0].palmCount).toBe(3);

    // Commercial lawn fallback section ('lawn_care') still resolves a commercial_lawn line item.
    expect(measuredBasisForSection('lawn_care', {
      lineItems: [{ service: 'commercial_lawn', turfSf: 22000, turfBasis: 'measuredTurfSf' }],
    })).toEqual({
      label: 'Treatable lawn',
      value: '22,000 sq ft',
      source: 'On-file measurement',
    });

    const stampedNullAnchor = stampTreeShrubPalmCount({
      measuredBasisAnchor: { tree_shrub: null },
      services: [{
        key: 'tree_shrub',
        quoteRequired: false,
        frequencies: [{ key: 'standard', perServiceTreatments: [{ service: 'tree_shrub', perTreatment: 85 }] }],
        intelligence: { metrics: [], chips: [] },
      }],
    }, 6, { synthesizePalmsBasis: true });
    expect(stampedNullAnchor.services[0].intelligence.measuredBasis).toBeUndefined();
    clearAllEstimatePricingCache();
  });

  test('is a no-op on malformed input rather than throwing', () => {
    expect(() => attachMeasuredBasis([null, {}, { key: 'lawn_care' }], v1Result({ lsf: 5000 }))).not.toThrow();
    expect(() => attachMeasuredBasis([], {})).not.toThrow();
    expect(() => attachMeasuredBasis(undefined, {})).not.toThrow();
  });
});
