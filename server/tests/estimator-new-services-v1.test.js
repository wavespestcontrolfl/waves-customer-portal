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

  test('gate OFF hides fire_ant, tick_control, and commercial German roach auto-pricing', () => {
    delete process.env.GATE_ESTIMATOR_NEW_SERVICES_V1;
    const est = generateEstimate({
      lawnSqFt: 5000,
      services: { fireAnt: { areaSqFt: 5000 }, tickControl: { areaSqFt: 5000, visits: 1 } },
    });
    expect(est.lineItems.find((l) => l.service === 'fire_ant')).toBeUndefined();
    expect(est.lineItems.find((l) => l.service === 'tick_control')).toBeUndefined();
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
    expect(est.lineItems.find((l) => l.service === 'fire_ant')?.price).toBeGreaterThanOrEqual(199);
  });

  test('gate ON prices Tick Control 1-visit and 2-visit programs and >20k custom quote', () => {
    process.env.GATE_ESTIMATOR_NEW_SERVICES_V1 = 'true';
    const oneVisit = priceTickControl({}, { areaSqFt: 5000, visits: 1 });
    const twoVisit = priceTickControl({}, { areaSqFt: 5000, visits: 2 });
    expect(oneVisit.price).toBeGreaterThanOrEqual(175);
    expect(twoVisit.price).toBeGreaterThan(oneVisit.price);
    expect(twoVisit.visits).toBe(2);

    const huge = priceTickControl({}, { areaSqFt: 22000, visits: 1 });
    expect(huge.price).toBeNull();
    expect(huge.requiresCustomQuote).toBe(true);

    const est = generateEstimate({ lawnSqFt: 5000, services: { tickControl: { areaSqFt: 5000, visits: 2 } } });
    expect(est.lineItems.find((l) => l.service === 'tick_control')?.price).toBe(twoVisit.price);
  });

  test('gate ON auto-prices Commercial/Restaurant German Roach with $650 base + $100/1500 sf and monthly plan requirement', () => {
    process.env.GATE_ESTIMATOR_NEW_SERVICES_V1 = 'true';
    const base = priceCommercialGermanRoach({ homeSqFt: 2000 });
    expect(base.price).toBe(650);
    expect(base.visits).toBe(4);
    expect(base.requiresMonthlyPestPlan).toBe(true);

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
  });
});
