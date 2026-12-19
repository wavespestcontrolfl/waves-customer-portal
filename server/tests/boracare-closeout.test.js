const {
  isBoraCareFastCompleteProfile,
  buildBoraCareDosageHints,
  normalizeBoraCareSubmittedProducts,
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

  test('extracts accepted Bora-Care estimate attic sq ft and exact calculated concentrate (NOT jug-rounded gallons)', () => {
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
      dilutionLabel: '1:1 mix',
      treatmentType: 'curative',
      linkedEstimateId: 'est-1',
      linkedEstimateStatus: 'accepted',
      unacceptedEstimateAtticSqFt: null,
    });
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

  test('normalizes Bora-Care product rows to concentrate gallons (gal), never gal/gal, and computes 1:1 mixed solution without altering concentrate inventory deduction', () => {
    const submitted = [
      { productId: 'bc-1', name: 'Bora-Care', epaReg: '64405-1', totalAmount: 6.8, amountUnit: 'gal/gal' },
      { productId: 'other-1', name: 'Demand CS', totalAmount: 1.5, amountUnit: 'fl_oz' },
    ];
    const normalized = normalizeBoraCareSubmittedProducts(submitted, { concentrateAppliedGal: 6.8 });
    expect(normalized[0]).toMatchObject({ totalAmount: 6.8, amountUnit: 'gal' });
    expect(normalized[1]).toMatchObject({ totalAmount: 1.5, amountUnit: 'fl_oz' });

    const clean = sanitizeBoraCareSubmission({
      atticFloorSqFt: 1554.4,
      concentrateAppliedGal: 6.8,
      dilutionLabel: '1:1',
      applicationMethod: 'wood_spray',
      targetOrganism: 'Drywood termites',
      treatedAreas: ['Attic trusses & rafters', 'Top plates & decking'],
      exclusions: ['Painted or sealed wood'],
      noticeLocation: 'Attic access hatch',
    }, submitted);

    expect(clean.boraCare).toEqual({
      atticFloorSqFt: 1554,
      concentrateAppliedGal: 6.8,
      dilutionLabel: '1:1 mix',
      finishedSolutionGal: 13.6,
      applicationMethod: 'wood_spray',
      targetOrganism: 'Drywood termites',
      treatedAreas: ['Attic trusses & rafters', 'Top plates & decking'],
      exclusions: ['Painted or sealed wood'],
      noticeLocation: 'Attic access hatch',
    });
    expect(clean.atticFloorSqFt).toBe(1554);
  });

  test('applyBoraCareCompletionFields writes serviceData.boraCare and area_serviced_sqft only for Bora-Care visits', () => {
    const serviceData = {};
    const recordInsert = {};
    applyBoraCareCompletionFields({
      serviceData,
      recordInsert,
      serviceRecordCols: { area_serviced_sqft: true },
      rawBoraCare: { atticFloorSqFt: 1521, concentrateAppliedGal: 6.66, noticeLocation: 'Attic truss post at hatch' },
      products: [{ name: 'Bora-Care', totalAmount: 6.66, amountUnit: 'gal' }],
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

    // Non-Bora-Care visit ignores stray boraCare payload
    const nonBcData = {};
    const nonBcInsert = {};
    applyBoraCareCompletionFields({
      serviceData: nonBcData,
      recordInsert: nonBcInsert,
      serviceRecordCols: { area_serviced_sqft: true },
      rawBoraCare: { atticFloorSqFt: 1521, concentrateAppliedGal: 6.66 },
      products: [],
      profile: { serviceKey: 'general_pest_control' },
      serviceType: 'Quarterly Pest Control',
    });
    expect(nonBcData.boraCare).toBeUndefined();
    expect(nonBcInsert.area_serviced_sqft).toBeUndefined();
  });
});
