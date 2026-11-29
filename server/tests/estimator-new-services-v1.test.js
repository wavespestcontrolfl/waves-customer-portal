'use strict';

const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
const {
  priceStandaloneFireAnt,
  priceTickControl,
  priceCommercialGermanRoach,
} = require('../services/pricing-engine/service-pricing');
const { estimatorNewServicesV1Live } = require('../config/feature-gates');

describe('Estimator New Services V1 (GATE_ESTIMATOR_NEW_SERVICES_V1)', () => {
  const prevGate = process.env.GATE_ESTIMATOR_NEW_SERVICES_V1;

  afterEach(() => {
    if (prevGate === undefined) delete process.env.GATE_ESTIMATOR_NEW_SERVICES_V1;
    else process.env.GATE_ESTIMATOR_NEW_SERVICES_V1 = prevGate;
  });

  test('gate reader is strict === "true" and dark by default', () => {
    delete process.env.GATE_ESTIMATOR_NEW_SERVICES_V1;
    expect(estimatorNewServicesV1Live()).toBe(false);
    process.env.GATE_ESTIMATOR_NEW_SERVICES_V1 = '1';
    expect(estimatorNewServicesV1Live()).toBe(false);
    process.env.GATE_ESTIMATOR_NEW_SERVICES_V1 = 'true';
    expect(estimatorNewServicesV1Live()).toBe(true);
  });

  test('gate OFF rejects fire_ant and tick_control instead of silently dropping them', () => {
    delete process.env.GATE_ESTIMATOR_NEW_SERVICES_V1;
    expect(() => generateEstimate({
      lawnSqFt: 5000,
      services: { fireAnt: { areaSqFt: 5000 } },
    })).toThrow(/disabled/i);
    expect(() => generateEstimate({
      lawnSqFt: 5000,
      services: { tickControl: { areaSqFt: 5000, visits: 1 } },
    })).toThrow(/disabled/i);
  });

  test('gate ON prices standalone Fire Ant Yard Treatment cleanly with $199 floor and >20k custom quote', () => {
    process.env.GATE_ESTIMATOR_NEW_SERVICES_V1 = 'true';
    const small = priceStandaloneFireAnt({}, { areaSqFt: 3000 });
    expect(small.price).toBe(199);
    expect(small.quoteRequired).toBe(false);

    const large = priceStandaloneFireAnt({}, { areaSqFt: 15000 });
    expect(large.price).toBeGreaterThan(199);

    const huge = priceStandaloneFireAnt({}, { areaSqFt: 25000 });
    expect(huge.price).toBeNull();
    expect(huge.requiresCustomQuote).toBe(true);

    const est = generateEstimate({ lawnSqFt: 5000, services: { fireAnt: { areaSqFt: 5000 } } });
    const row = est.lineItems.find((l) => l.service === 'area_addon_fire_ant_yard');
    expect(row?.price).toBeGreaterThanOrEqual(199);
    expect(row?.total).toBeUndefined();
  });

  test('gate ON prices Tick Control 1-visit and 2-visit programs, scales up to 20k sq ft, and >20k custom quote', () => {
    process.env.GATE_ESTIMATOR_NEW_SERVICES_V1 = 'true';
    const oneVisit = priceTickControl({}, { areaSqFt: 5000, visits: 1 });
    const twoVisit = priceTickControl({}, { areaSqFt: 5000, visits: 2 });
    const largeTwoVisit = priceTickControl({}, { areaSqFt: 20000, visits: 2 });
    expect(oneVisit.price).toBeGreaterThanOrEqual(175);
    expect(twoVisit.price).toBeGreaterThan(oneVisit.price);
    expect(largeTwoVisit.price).toBeGreaterThan(275);
    expect(twoVisit.visits).toBe(2);
    expect(twoVisit.total).toBeUndefined();

    const huge = priceTickControl({}, { areaSqFt: 22000, visits: 1 });
    expect(huge.price).toBeNull();
    expect(huge.requiresCustomQuote).toBe(true);

    const est = generateEstimate({ lawnSqFt: 5000, services: { tickControl: { areaSqFt: 5000, visits: 2 } } });
    expect(est.lineItems.find((l) => l.service === 'tick_control')?.price).toBe(twoVisit.price);
  });

  test('gate ON auto-prices Commercial/Restaurant German Roach with $650 base + $100/1500 sf, requires verified building size, stamps commercialPricingMode, and uses commercial copy', () => {
    process.env.GATE_ESTIMATOR_NEW_SERVICES_V1 = 'true';
    const unmeasured = priceCommercialGermanRoach({});
    expect(unmeasured.price).toBeNull();
    expect(unmeasured.quoteRequired).toBe(true);
    expect(unmeasured.requiresMeasurement).toBe(true);

    const unverified = priceCommercialGermanRoach({ homeSqFt: 2000, buildingSizeMeasured: false });
    expect(unverified.price).toBeNull();
    expect(unverified.quoteRequired).toBe(true);

    const base = priceCommercialGermanRoach({ homeSqFt: 2000 });
    expect(base.price).toBe(650);
    expect(base.visits).toBe(4);
    expect(base.commercialPricingMode).toBe('auto_estimate');
    expect(base.requiresMonthlyPestPlan).toBe(true);

    const { resolveOneTimeServiceCopy } = require('../services/estimate-one-time-copy');
    const copy = resolveOneTimeServiceCopy(base);
    expect(copy.key).toBe('commercial_german_roach');
    expect(copy.summary).toMatch(/monthly commercial pest plan/i);
    expect(copy.summary).not.toMatch(/every room/i);

    const bigger = priceCommercialGermanRoach({ homeSqFt: 4000 });
    expect(bigger.price).toBe(750);

    const huge = priceCommercialGermanRoach({ homeSqFt: 12000 });
    expect(huge.price).toBeNull();
    expect(huge.requiresCustomQuote).toBe(true);

    const est = generateEstimate({
      isCommercial: true,
      homeSqFt: 2500,
      services: { germanRoach: { severity: 'heavy' } },
    });
    const row = est.lineItems.find((l) => l.service === 'german_roach');
    expect(row).toBeTruthy();
    expect(row.price).toBe(650);
    expect(row.isCommercial).toBe(true);
    expect(row.commercialPricingMode).toBe('auto_estimate');
  });
});
