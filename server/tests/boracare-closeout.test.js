const {
  isBoraCareFastCompleteProfile,
  buildBoraCareDosageHints,
  sanitizeBoraCareSubmission,
  applyBoraCareCompletionFields,
} = require('../services/boracare-closeout');

describe('boracare-closeout pure hints & completion guards (owner 2026-12-19)', () => {
  test('identifies Bora-Care Fast Complete eligibility without project-backed, typed, or companion profiles', () => {
    expect(isBoraCareFastCompleteProfile({ serviceKey: 'bora_care', projectBacked: false, requiresProject: false, findingsType: null, companions: [] }, 'Bora-Care Wood Treatment Service')).toBe(true);
    expect(isBoraCareFastCompleteProfile({ serviceKey: 'bora_care', projectBacked: true }, 'Bora-Care Wood Treatment Service')).toBe(false);
    expect(isBoraCareFastCompleteProfile({ serviceKey: 'bora_care', findingsType: 'termite_treatment' }, 'Bora-Care Wood Treatment Service')).toBe(false);
    expect(isBoraCareFastCompleteProfile({ serviceKey: 'bora_care', companions: [{ type: 'rodent_bait' }] }, 'Bora-Care Wood Treatment Service')).toBe(false);
    expect(isBoraCareFastCompleteProfile({ serviceKey: 'wdo_inspection' }, 'WDO Inspection')).toBe(false);
    expect(isBoraCareFastCompleteProfile({ serviceKey: 'pre_slab_termiticide' }, 'Pre-Slab Termiticide')).toBe(false);
  });

  test('extracts accepted curative Bora-Care estimate attic sq ft and exact calculated concentrate (NOT jug-rounded gallons)', () => {
    const hints = buildBoraCareDosageHints({
      profile: { serviceKey: 'bora_care' },
      svc: { service_type: 'Bora-Care Wood Treatment Service', source_estimate_id: 'est-1' },
      scopedEstimateRows: [
        {
          id: 'est-1',
          status: 'accepted',
          estimate_data: {
            engineResult: {
              lineItems: [
                {
                  service: 'bora_care',
                  atticSqFt: 1554,
                  finishedGallons: 13.6,
                  gallons: 7, // jug-rounded purchase quantity — must NOT be suggested as applied concentrate
                  treatmentType: 'curative',
                },
              ],
            },
          },
        },
      ],
      lookupDims: { estimatedAtticSqFt: 1490 },
    });

    expect(hints).toEqual({
      atticFloorSqFt: 1554,
      atticSource: 'accepted_estimate',
      estimatedConcentrateGal: 6.8,
      estimatedFinishedGal: 13.6,
      estimatedPurchaseGallons: 7,
      mixGalPerAtticSqFt: 13.6 / 1554,
      dilutionLabel: '1:1 mix',
      treatmentType: 'curative',
      linkedEstimateId: 'est-1',
      linkedEstimateStatus: 'accepted',
      unacceptedEstimateAtticSqFt: null,
    });
  });

  test('uses preventative 6-part (5:1) divisor and propagates 5:1 dilution for preventative estimates', () => {
    const hints = buildBoraCareDosageHints({
      profile: { serviceKey: 'bora_care' },
      svc: { service_type: 'Bora-Care Wood Treatment Service', source_estimate_id: 'est-prev' },
      scopedEstimateRows: [
        {
          id: 'est-prev',
          status: 'accepted',
          estimate_data: {
            engineResult: {
              lineItems: [
                {
                  service: 'bora_care',
                  atticSqFt: 1800,
                  finishedGallons: 12,
                  gallons: 3,
                  treatmentType: 'preventative',
                  pricingKnobs: { solutionPartsCurative: 2, solutionPartsPreventative: 6 },
                },
              ],
            },
          },
        },
      ],
      lookupDims: {},
    });

    expect(hints.estimatedConcentrateGal).toBe(2);
    expect(hints.estimatedFinishedGal).toBe(12);
    expect(hints.dilutionLabel).toBe('5:1 mix');
    expect(hints.treatmentType).toBe('preventative');
  });

  test('never silently adopts an unsigned/unaccepted estimate scope or concentrate gallons; falls back to property lookup for attic only', () => {
    const hints = buildBoraCareDosageHints({
      profile: { serviceKey: 'bora_care' },
      svc: { service_type: 'Bora-Care Wood Treatment Service', source_estimate_id: null },
      scopedEstimateRows: [
        {
          id: 'est-viewed',
          status: 'viewed',
          estimate_data: {
            engineResult: {
              lineItems: [
                { service: 'bora_care', atticSqFt: 1521, finishedGallons: 13.32, gallons: 7, treatmentType: 'curative' },
              ],
            },
          },
        },
      ],
      lookupDims: { estimatedAtticSqFt: 1500 },
    });

    expect(hints.atticFloorSqFt).toBe(1500);
    expect(hints.atticSource).toBe('property_lookup');
    expect(hints.estimatedConcentrateGal).toBeNull();
    expect(hints.estimatedFinishedGal).toBeNull();
    expect(hints.linkedEstimateStatus).toBe('viewed');
    expect(hints.unacceptedEstimateAtticSqFt).toBe(1521);
  });

  test('validates concentrate agreement against verified catalog Bora-Care products and derives concentrate when omitted', () => {
    const catalogById = new Map([
      ['bc-1', { id: 'bc-1', name: 'Bora-Care', epa_reg_number: '64405-1' }],
      ['other-1', { id: 'other-1', name: 'Demand CS', epa_reg_number: '100-1066' }],
    ]);

    // Matching fl_oz quantity (6.8 gal = 870.4 fl_oz) passes cleanly
    const clean = sanitizeBoraCareSubmission({
      atticFloorSqFt: 1554.4,
      concentrateAppliedGal: 6.8,
      dilutionLabel: '1:1',
      applicationMethod: 'wood_spray',
      targetOrganism: 'Drywood termites',
      treatedAreas: ['Attic trusses & rafters', 'Top plates & decking'],
      exclusions: ['Painted or sealed wood'],
      noticeLocation: 'Attic access hatch',
    }, {
      products: [{ productId: 'bc-1', totalAmount: 870.4, amountUnit: 'fl_oz' }],
      catalogById,
    });
    expect(clean.boraCare).toMatchObject({
      atticFloorSqFt: 1554,
      concentrateAppliedGal: 6.8,
      dilutionLabel: '1:1 mix',
      finishedSolutionGal: 13.6,
    });

    // Mismatched concentrate vs verified product quantity fails closed (400)
    expect(() => sanitizeBoraCareSubmission(
      { atticFloorSqFt: 1554, concentrateAppliedGal: 6.8, dilutionLabel: '1:1 mix' },
      { products: [{ productId: 'bc-1', totalAmount: 4, amountUnit: 'gal' }], catalogById },
    )).toThrow(/does not match applied product quantity/);

    // Concentrate without ANY verified Bora-Care product application fails closed (400)
    expect(() => sanitizeBoraCareSubmission(
      { atticFloorSqFt: 1554, concentrateAppliedGal: 6.8, dilutionLabel: '1:1 mix' },
      { products: [{ productId: 'other-1', totalAmount: 1.5, amountUnit: 'fl_oz' }], catalogById },
    )).toThrow(/without a Bora-Care product application/);

    // Omitted concentrateAppliedGal derives from verified catalog product quantity
    const derived = sanitizeBoraCareSubmission(
      { atticFloorSqFt: 1554, dilutionLabel: '5:1 mix' },
      { products: [{ productId: 'bc-1', totalAmount: 8, amountUnit: 'qt' }], catalogById },
    );
    expect(derived.boraCare.concentrateAppliedGal).toBe(2);
    expect(derived.boraCare.finishedSolutionGal).toBe(12);
  });

  test('keeps the gallons of mix that were tapped; ones the concentrate does not come to are worked out instead', () => {
    const catalogById = new Map([['bc-1', { id: 'bc-1', name: 'Bora-Care', epa_reg_number: '64405-1' }]]);
    const at = (finishedSolutionGal) => sanitizeBoraCareSubmission(
      { concentrateAppliedGal: 1.33, finishedSolutionGal, dilutionLabel: '5:1 mix' },
      { products: [{ productId: 'bc-1', totalAmount: 1.333, amountUnit: 'gal' }], catalogById },
    ).boraCare.finishedSolutionGal;
    expect([at(8), at(20), at(undefined), at('x')]).toEqual([8, 7.98, 7.98, 7.98]);
  });

  test('with no accepted estimate the gallons per attic foot are the pricing engine\'s wood at the label\'s coverage', () => {
    const hints = buildBoraCareDosageHints({ profile: { serviceKey: 'bora_care' }, svc: {}, scopedEstimateRows: [], lookupDims: { estimatedAtticSqFt: 1800 } });
    expect(hints).toMatchObject({ atticFloorSqFt: 1800, atticSource: 'property_lookup', mixGalPerAtticSqFt: 3.5 / 400 });
  });

  test('never adopts direct raw-wood estimate sq ft as attic floor area while keeping the concentrate hint', () => {
    const hints = buildBoraCareDosageHints({
      profile: { serviceKey: 'bora_care' },
      svc: { service_type: 'Bora-Care Wood Treatment Service', source_estimate_id: 'est-raw' },
      scopedEstimateRows: [
        {
          id: 'est-raw',
          status: 'accepted',
          estimate_data: {
            engineInputs: { rawWoodSqFt: 3200 },
            engineResult: {
              lineItems: [
                {
                  service: 'bora_care',
                  atticSqFt: 3200,
                  atticSqFtSource: 'property_alias',
                  woodSurfaceSqFt: 3200,
                  finishedGallons: 8,
                  gallons: 4,
                  treatmentType: 'curative',
                },
              ],
            },
          },
        },
      ],
      lookupDims: { estimatedAtticSqFt: 1400 },
    });

    // Falls back to property lookup for attic floor instead of adopting 3,200 raw-wood sq ft
    expect(hints.atticFloorSqFt).toBe(1400);
    expect(hints.atticSource).toBe('property_lookup');
    // Still preserves the accepted estimate's calculated concentrate hint (8 / 2 = 4 gal)
    expect(hints.estimatedConcentrateGal).toBe(4);
    // Those gallons are the job's: the attic size on file never works out others.
    expect(hints.estimatedFinishedGal).toBe(8);
    expect(hints.mixGalPerAtticSqFt).toBeNull();
  });

  test('screens free-text treatment fields through customer-copy and access-code guards while allowing clean text and chips', () => {
    expect(() => sanitizeBoraCareSubmission({
      atticFloorSqFt: 1521,
      noticeLocation: 'Pet-safe treatment sticker at attic hatch',
    })).toThrow(/not allowed/i);

    expect(() => sanitizeBoraCareSubmission({
      atticFloorSqFt: 1521,
      noticeLocation: 'Garage hatch — gate code #4821',
    })).toThrow(/gate or access codes/i);

    expect(() => sanitizeBoraCareSubmission({
      atticFloorSqFt: 1521,
      treatedAreas: ['EPA-approved framing'],
    })).toThrow(/not allowed/i);

    const ok = sanitizeBoraCareSubmission({
      atticFloorSqFt: 1521,
      noticeLocation: 'Center vertical truss post at attic access opening',
    });
    expect(ok.boraCare.noticeLocation).toBe('Center vertical truss post at attic access opening');
  });

  test('applyBoraCareCompletionFields writes serviceData.boraCare and area_serviced_sqft only for Bora-Care visits', () => {
    const catalogById = new Map([
      ['bc-1', { id: 'bc-1', name: 'Bora-Care', epa_reg_number: '64405-1' }],
    ]);
    const serviceData = {};
    const recordInsert = {};
    applyBoraCareCompletionFields({
      serviceData,
      recordInsert,
      serviceRecordCols: { area_serviced_sqft: true },
      rawBoraCare: { atticFloorSqFt: 1521, concentrateAppliedGal: 6.66, noticeLocation: 'Attic truss post at hatch' },
      products: [{ productId: 'bc-1', totalAmount: 6.66, amountUnit: 'gal' }],
      catalogById,
      profile: { serviceKey: 'bora_care' },
      serviceType: 'Bora-Care Wood Treatment Service',
    });
    expect(serviceData.boraCare).toMatchObject({
      atticFloorSqFt: 1521,
      concentrateAppliedGal: 6.66,
      dilutionLabel: '1:1 mix',
      finishedSolutionGal: 13.32,
      noticeLocation: 'Attic truss post at hatch',
    });
    expect(recordInsert.area_serviced_sqft).toBe(1521);

    // Non-Bora-Care visit ignores stray boraCare payload completely
    const nonBcData = {};
    const nonBcInsert = {};
    applyBoraCareCompletionFields({
      serviceData: nonBcData,
      recordInsert: nonBcInsert,
      serviceRecordCols: { area_serviced_sqft: true },
      rawBoraCare: { atticFloorSqFt: 1521, concentrateAppliedGal: 6.66 },
      products: [],
      catalogById,
      profile: { serviceKey: 'general_pest_control' },
      serviceType: 'Quarterly Pest Control',
    });
    expect(nonBcData.boraCare).toBeUndefined();
    expect(nonBcInsert.area_serviced_sqft).toBeUndefined();
  });
});
