// Lawn $55/application minimum (new quotes only, owner 2026-11-28) on a mapped (v1-shaped) pest + lawn estimate: an
// operator-authorized floor breach is honored on the saved selection only (codex P1 round 5 on #8920); every alternate
// cadence and lawn tier keeps the minimum.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/short-url', () => ({ shortenOrPassthrough: jest.fn() }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn() }));

const { buildPricingBundle } = require('../routes/estimate-public');
const { generateEstimate } = require('../services/pricing-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');

const quote = (manualDiscount) => generateEstimate({
  homeSqFt: 2000,
  stories: 1,
  lotSqFt: 10000,
  propertyType: 'single_family',
  features: { shrubs: 'moderate', trees: 'moderate', complexity: 'standard' },
  paymentMethod: 'card',
  measuredTurfSf: 1450,
  manualDiscount,
  services: { pest: { frequency: 'quarterly' }, lawn: { track: 'st_augustine', lawnFreq: 9 } },
});

let seq = 0;
const bundleFor = (engineResult) => buildPricingBundle({
  id: `breach-v1-${seq += 1}`,
  token: 't',
  status: 'draft',
  estimate_data: { engineResult, result: mapV1ToLegacyShape(engineResult) },
});
const lawnRow = (entry) => (entry.perServiceTreatments || []).find((r) => r.service === 'lawn_care');

describe('mapped pest + lawn bundle with an operator floor breach', () => {
  test('the authorized cadence matches the engine price and drops the minimum marker', async () => {
    const engine = quote({ type: 'FIXED', value: 500, floorBreachAcknowledged: true });
    expect(engine.summary.recurringAnnualAfterDiscount).toBeCloseTo(398.2, 2);
    const bundle = await bundleFor(engine);
    const quarterly = bundle.frequencies.find((f) => f.key === 'quarterly');
    // Monthly rounding: 33.18 × 12 sits within a few cents of the engine's exact annual.
    expect(Math.abs(quarterly.annual - engine.summary.recurringAnnualAfterDiscount)).toBeLessThan(0.12);
    expect(lawnRow(quarterly).minimumAfterDiscountApplied).toBeUndefined();
    const combo = bundle.serviceCadenceCombos.find((c) => c.key === 'lawn_care:enhanced|pest_control:quarterly');
    expect(combo.annual).toBe(quarterly.annual);
  });

  test('alternate pest cadences and lawn tiers keep the $55/application minimum', async () => {
    const breached = await bundleFor(quote({ type: 'FIXED', value: 500, floorBreachAcknowledged: true }));
    const unbreached = await bundleFor(quote({ type: 'FIXED', value: 500 }));
    for (const key of ['bi_monthly', 'monthly']) {
      const entry = breached.frequencies.find((f) => f.key === key);
      expect(entry.annual).toBe(unbreached.frequencies.find((f) => f.key === key).annual);
      expect(lawnRow(entry).minimumAfterDiscountApplied).toBe(true);
    }
    for (const combo of breached.serviceCadenceCombos) {
      if (combo.key === 'lawn_care:enhanced|pest_control:quarterly') continue;
      expect(combo.annual).toBe(unbreached.serviceCadenceCombos.find((c) => c.key === combo.key).annual);
    }
  });

  test('without a breach the saved cadence still holds the minimum', async () => {
    const bundle = await bundleFor(quote({ type: 'FIXED', value: 500 }));
    const quarterly = bundle.frequencies.find((f) => f.key === 'quarterly');
    expect(quarterly.annual).toBeGreaterThan(450);
    expect(lawnRow(quarterly).minimumAfterDiscountApplied).toBe(true);
  });
});
