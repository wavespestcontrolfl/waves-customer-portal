'use strict';

process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';

const integrityPhase3 = require('../services/data-hygiene/integrity-phase3');
const { indexServicesForSchedule } = require('../routes/admin-customers')._private;

const TIER_DISCOUNTS = {
  available: true,
  rates: {
    bronze: { discount: 0 },
    silver: { discount: 0.1 },
    gold: { discount: 0.15 },
    platinum: { discount: 0.2 },
  },
};

function makeCatalogIndex() {
  return indexServicesForSchedule([
    {
      id: 'svc-pest',
      service_key: 'pest_control_quarterly',
      name: 'Quarterly Pest Control Service',
      short_name: 'Pest Control',
      category: 'pest_control',
      billing_type: 'recurring',
      frequency: 'quarterly',
      visits_per_year: 4,
      default_duration_minutes: 45,
    },
    {
      id: 'svc-lawn',
      service_key: 'lawn_care_6week',
      name: 'Lawn Care',
      short_name: 'Lawn Care',
      category: 'lawn_care',
      billing_type: 'recurring',
      frequency: 'every_6_weeks',
      visits_per_year: 9,
      default_duration_minutes: 30,
    },
  ]);
}

function makeBronzePestEstimate(overrides = {}) {
  return {
    id: 'est-bronze-pest',
    customer_id: 'cust-gold',
    property_id: 'prop-gold',
    status: 'accepted',
    waveguard_tier: 'Bronze',
    annual_total: 512,
    monthly_total: 42.67,
    onetime_total: 99,
    estimate_data: {
      result: {
        recurring: {
          tier: 'Bronze',
          waveGuardTier: 'Bronze',
          discount: 0,
          services: [{
            service: 'pest_control',
            name: 'Pest Control',
            visitsPerYear: 4,
            perTreatment: 128,
            basePrice: 128,
            annualBeforeDiscount: 512,
            annualAfterDiscount: 512,
            waveGuardDiscountEligible: true,
          }],
        },
      },
    },
    ...overrides,
  };
}

function makeBronzeLawnEstimate({ savedMin = 55, costFloorArmed = false } = {}) {
  return {
    id: 'est-bronze-lawn',
    customer_id: 'cust-silver',
    property_id: 'prop-silver',
    status: 'accepted',
    waveguard_tier: 'Bronze',
    annual_total: 495,
    estimate_data: {
      result: {
        pricingMetadata: {
          ...(savedMin != null ? { lawnMinimumPerVisitAfterDiscount: savedMin } : {}),
          lawnCostFloorArmed: costFloorArmed,
        },
        recurring: {
          tier: 'Bronze',
          waveGuardTier: 'Bronze',
          discount: 0,
          services: [{
            service: 'lawn_care',
            name: 'Lawn Care',
            visitsPerYear: 9,
            perTreatment: 55,
            basePrice: 55,
            annualBeforeDiscount: 495,
            annualAfterDiscount: 495,
            waveGuardDiscountEligible: true,
          }],
        },
      },
    },
  };
}

const BASE_PEST_VISIT = {
  id: 'visit-gold-1',
  customer_id: 'cust-gold',
  property_id: 'prop-gold',
  service_id: 'svc-pest',
  service_key: 'pest_control_quarterly',
  service_key_snapshot: 'pest_control_quarterly',
  service_type: 'Quarterly Pest Control Service',
  recurring_pattern: 'quarterly',
  is_recurring: true,
  scheduled_date: '2027-02-05',
  billing_mode: 'per_application',
  waveguard_tier: 'Gold',
  source_estimate_id: 'est-bronze-pest',
};

const BASE_LAWN_VISIT = {
  id: 'visit-silver-lawn',
  customer_id: 'cust-silver',
  property_id: 'prop-silver',
  service_id: 'svc-lawn',
  service_key: 'lawn_care_6week',
  service_key_snapshot: 'lawn_care_6week',
  service_type: 'Lawn Care',
  recurring_pattern: 'lawn_rounds_9',
  is_recurring: true,
  scheduled_date: '2027-02-05',
  billing_mode: 'per_application',
  waveguard_tier: 'Silver',
  source_estimate_id: 'est-bronze-lawn',
};

describe('WaveGuard bundle tier-upgrade price-fix guard', () => {
  const serviceIndex = makeCatalogIndex();
  const bronzePest = makeBronzePestEstimate();

  test('stays silent at Gold $108.80, flags $10 typo at exact $108.80, fails closed without pricing_config, and preserves downgrade checks', async () => {
    const mockDb = () => ({
      where: () => ({ first: async () => null }),
    });

    const silentRes = await integrityPhase3.processVisitPriceFix(
      { ...BASE_PEST_VISIT, estimated_price: 108.8 },
      { estByCust: new Map([['cust-gold', [bronzePest]]]), invByCust: new Map(), serviceIndex, tierDiscounts: TIER_DISCOUNTS, database: mockDb, dryRun: true },
    );
    expect(silentRes).toBe('skip');

    const typoProof = integrityPhase3._private.acceptedEstimateProof(
      bronzePest,
      { ...BASE_PEST_VISIT, estimated_price: 10 },
      serviceIndex,
      TIER_DISCOUNTS,
    );
    expect(typoProof).toMatchObject({ amount: 108.8, proof_source: 'accepted_estimate' });

    const noCfgRes = await integrityPhase3.processVisitPriceFix(
      { ...BASE_PEST_VISIT, estimated_price: 108.8 },
      { estByCust: new Map([['cust-gold', [bronzePest]]]), invByCust: new Map(), serviceIndex, tierDiscounts: { available: false, rates: {} }, database: mockDb, dryRun: true },
    );
    expect(noCfgRes).toBe('skip');

    const goldEst = makeBronzePestEstimate({ id: 'est-gold-1', waveguard_tier: 'Gold', annual_total: 435.2 });
    const downgradeProof = integrityPhase3._private.acceptedEstimateProof(
      goldEst,
      { ...BASE_PEST_VISIT, waveguard_tier: 'Bronze', estimated_price: 10, source_estimate_id: 'est-gold-1' },
      serviceIndex,
      TIER_DISCOUNTS,
    );
    expect(downgradeProof?.blocked).not.toBe(true);
    expect(downgradeProof?.amount).toBeGreaterThan(0);
  });

  test('bounds suppression by accepted Bronze list price: $110 stays silent without reverting to $128, while $1,280 overcharge is flagged', () => {
    const aboveTier = integrityPhase3._private.acceptedEstimateProof(
      bronzePest,
      { ...BASE_PEST_VISIT, estimated_price: 110 },
      serviceIndex,
      TIER_DISCOUNTS,
    );
    expect(aboveTier).toEqual({ blocked: true });

    const overcharge = integrityPhase3._private.acceptedEstimateProof(
      bronzePest,
      { ...BASE_PEST_VISIT, estimated_price: 1280 },
      serviceIndex,
      TIER_DISCOUNTS,
    );
    expect(overcharge).toMatchObject({ amount: 108.8, proof_source: 'accepted_estimate' });
  });

  test('honors saved lawn minimum ($55) on Silver upgrade and refuses to underprice to $49.50 or bypass missing floor metadata', () => {
    const lawnWithSavedMin = makeBronzeLawnEstimate({ savedMin: 55 });
    const typoAtSavedMin = integrityPhase3._private.acceptedEstimateProof(
      lawnWithSavedMin,
      { ...BASE_LAWN_VISIT, estimated_price: 10 },
      serviceIndex,
      TIER_DISCOUNTS,
    );
    expect(typoAtSavedMin).toMatchObject({ amount: 55, proof_source: 'accepted_estimate' });

    const validAtSavedMin = integrityPhase3._private.acceptedEstimateProof(
      lawnWithSavedMin,
      { ...BASE_LAWN_VISIT, estimated_price: 55 },
      serviceIndex,
      TIER_DISCOUNTS,
    );
    expect(validAtSavedMin).toEqual({ blocked: true, tierValid: true });

    const lawnWithoutSavedMin = makeBronzeLawnEstimate({ savedMin: null });
    const refusedBelowFloor = integrityPhase3._private.acceptedEstimateProof(
      lawnWithoutSavedMin,
      { ...BASE_LAWN_VISIT, estimated_price: 10 },
      serviceIndex,
      TIER_DISCOUNTS,
    );
    expect(refusedBelowFloor).toEqual({ blocked: true });

    const lawnCostFloorArmed = makeBronzeLawnEstimate({ savedMin: 55, costFloorArmed: true });
    const refusedArmedFloor = integrityPhase3._private.acceptedEstimateProof(
      lawnCostFloorArmed,
      { ...BASE_LAWN_VISIT, estimated_price: 10 },
      serviceIndex,
      TIER_DISCOUNTS,
    );
    expect(refusedArmedFloor).toEqual({ blocked: true });

    // Saved floor metadata under estimate_data.engineResult is honored identically
    const engineResultLawn = {
      id: 'est-engine-result-lawn',
      customer_id: 'cust-silver',
      property_id: 'prop-silver',
      status: 'accepted',
      waveguard_tier: 'Bronze',
      annual_total: 900,
      estimate_data: {
        engineResult: {
          pricingMetadata: { lawnMinimumPerVisitAfterDiscount: 95, lawnCostFloorArmed: false },
          recurring: {
            tier: 'Bronze',
            waveGuardTier: 'Bronze',
            discount: 0,
            services: [{
              service: 'lawn_care',
              name: 'Lawn Care',
              visitsPerYear: 9,
              perTreatment: 100,
              basePrice: 100,
              annualBeforeDiscount: 900,
              annualAfterDiscount: 900,
              waveGuardDiscountEligible: true,
            }],
          },
        },
      },
    };
    const clampedEngineResult = integrityPhase3._private.acceptedEstimateProof(
      engineResultLawn,
      { ...BASE_LAWN_VISIT, estimated_price: 10, source_estimate_id: 'est-engine-result-lawn' },
      serviceIndex,
      TIER_DISCOUNTS,
    );
    expect(clampedEngineResult).toMatchObject({ amount: 95, proof_source: 'accepted_estimate' });

    const armedEngineResult = {
      ...engineResultLawn,
      estimate_data: {
        engineResult: {
          ...engineResultLawn.estimate_data.engineResult,
          pricingMetadata: { lawnMinimumPerVisitAfterDiscount: 95, lawnCostFloorArmed: true },
        },
      },
    };
    expect(integrityPhase3._private.acceptedEstimateProof(
      armedEngineResult,
      { ...BASE_LAWN_VISIT, estimated_price: 10, source_estimate_id: 'est-engine-result-lawn' },
      serviceIndex,
      TIER_DISCOUNTS,
    )).toEqual({ blocked: true });
  });

  test('never double-discounts an already-discounted Bronze net ($128 -> $100 without named summary discount)', () => {
    const discountedBronze = makeBronzePestEstimate({
      id: 'est-bronze-net-100',
      annual_total: 400,
      estimate_data: {
        result: {
          recurring: {
            tier: 'Bronze',
            waveGuardTier: 'Bronze',
            discount: 0,
            services: [{
              service: 'pest_control',
              name: 'Pest Control',
              visitsPerYear: 4,
              perTreatment: 128,
              basePrice: 128,
              priceAfterDiscount: 100,
              annualBeforeDiscount: 512,
              annualAfterDiscount: 400,
              waveGuardDiscountEligible: true,
            }],
          },
        },
      },
    });
    const proof = integrityPhase3._private.acceptedEstimateProof(
      discountedBronze,
      { ...BASE_PEST_VISIT, estimated_price: 10, source_estimate_id: 'est-bronze-net-100' },
      serviceIndex,
      TIER_DISCOUNTS,
    );
    expect(proof).toEqual({ blocked: true });
  });

  test('auto-retires stale pending Bronze proposals when tier price is proved valid, reactivates auto-retired rows if mismatch recurs, and preserves human rejections', async () => {
    const updates = [];
    const makeRetireDb = () => (table) => ({
      where(cond) {
        return {
          whereNot() { return this; },
          whereNull() { return this; },
          update(patch) {
            updates.push({ table, cond, patch });
            return { returning: async () => [{ id: 'p-1' }] };
          },
          first: async () => null,
        };
      },
    });

    // Missing pricing_config must NOT retire pending proposals
    await integrityPhase3.processVisitPriceFix(
      { ...BASE_PEST_VISIT, estimated_price: 108.8 },
      { estByCust: new Map([['cust-gold', [bronzePest]]]), invByCust: new Map(), serviceIndex, tierDiscounts: { available: false, rates: {} }, database: makeRetireDb(), dryRun: false },
    );
    expect(updates).toHaveLength(0);

    // Valid Gold price retires stale pending Bronze proposal with reviewed_via = 'auto'
    await integrityPhase3.processVisitPriceFix(
      { ...BASE_PEST_VISIT, estimated_price: 108.8 },
      { estByCust: new Map([['cust-gold', [bronzePest]]]), invByCust: new Map(), serviceIndex, tierDiscounts: TIER_DISCOUNTS, database: makeRetireDb(), dryRun: false },
    );
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      table: 'data_hygiene_proposals',
      cond: { resource_id: 'visit-gold-1', status: 'pending' },
      patch: expect.objectContaining({ status: 'stale', reviewed_via: 'auto' }),
    });

    // Dry-run sees an auto-retired row as 'would_create', while a human-rejected row stays 'duplicate'
    const autoRetiredDb = () => ({
      where: () => ({ first: async () => ({ id: 'p-1', status: 'stale', reviewed_via: 'auto', reviewer_id: null, reviewed_at: null }) }),
    });
    const humanRejectedDb = () => ({
      where: () => ({ first: async () => ({ id: 'p-2', status: 'rejected', reviewed_via: 'ui', reviewer_id: 'admin-1', reviewed_at: '2026-12-19T00:00:00Z' }) }),
    });
    const recurringAgain = await integrityPhase3.processVisitPriceFix(
      { ...BASE_PEST_VISIT, estimated_price: 10 },
      { estByCust: new Map([['cust-gold', [bronzePest]]]), invByCust: new Map(), serviceIndex, tierDiscounts: TIER_DISCOUNTS, database: autoRetiredDb, dryRun: true },
    );
    expect(recurringAgain).toBe('would_create');

    const staysRejected = await integrityPhase3.processVisitPriceFix(
      { ...BASE_PEST_VISIT, estimated_price: 10 },
      { estByCust: new Map([['cust-gold', [bronzePest]]]), invByCust: new Map(), serviceIndex, tierDiscounts: TIER_DISCOUNTS, database: humanRejectedDb, dryRun: true },
    );
    expect(staysRejected).toBe('duplicate');
  });

  test('approval lock path loads pricing_config with FOR SHARE', async () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '../services/data-hygiene/integrity-phase3.js'), 'utf8');
    expect(src).toMatch(/safeLoadTierDiscounts\(trx,\s*\{\s*forShare:\s*true\s*\}\)/);
  });
});
