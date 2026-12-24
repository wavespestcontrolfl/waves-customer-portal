'use strict';

/**
 * Beside pest, a service sold on one schedule used to list the PEST schedules on its own card, all at one price. The
 * page moves every card that has the picked key, so a pick there changed pest and the yearly total.
 */
jest.mock('../models/db', () => {
  const chain = new Proxy(() => {}, {
    get: (_t, key) => {
      if (key === 'then') return (resolve) => resolve([]);
      if (key === 'first') return async () => null;
      return () => chain;
    },
  });
  const db = () => chain;
  db.raw = async () => ({ rows: [] });
  db.fn = { now: () => new Date() };
  db.schema = { hasColumn: async () => true, hasTable: async () => true };
  return db;
});

const { buildPricingBundle } = require('../routes/estimate-public');
const { generateEstimate } = require('../services/pricing-engine');

const HOME = { homeSqFt: 2000, stories: 1, lotSqFt: 8000, propertyType: 'single_family', measuredTurfSf: 4500, bedArea: 1500, treeCount: 5 };
const cardsFor = async (services) => {
  const engineInputs = { ...HOME, services };
  const engineResult = generateEstimate(JSON.parse(JSON.stringify(engineInputs)));
  const { summary } = engineResult;
  const bundle = await buildPricingBundle({
    id: JSON.stringify(services), token: 'example', status: 'sent',
    annual_total: summary.recurringAnnualAfterDiscount, monthly_total: summary.recurringMonthlyAfterDiscount,
    estimate_data: { engineInputs, engineResult },
  }, { monthlyBilled: false });
  return { bundle, engineResult, pest: bundle.services.find((s) => s.key === 'pest_control'), others: bundle.services.filter((s) => s.key !== 'pest_control') };
};

describe('a service sold on one schedule, quoted beside pest', () => {
  test.each([
    ['rodent stations', 'rodent_bait', { rodentBait: {} }],
    ['recurring foam', 'foam_recurring', { foamRecurring: { points: 5, frequency: 'quarterly' } }],
    ['lawn with no cadence combos', 'lawn_care', { lawn: { track: 'st_augustine', tier: 'enhanced' } }],
    ['mosquito', 'mosquito', { mosquito: { tier: 'monthly12' } }],
  ])('%s shows one choice, and no pick on it can move pest', async (_name, key, service) => {
    const { bundle, engineResult, pest, others } = await cardsFor({ pest: { frequency: 'quarterly' }, ...service });
    expect(others.map((card) => card.key)).toEqual([key]);
    const [card] = others;
    expect(card.frequencies).toHaveLength(1);
    expect(pest.frequencies.map((f) => f.key)).toEqual(['quarterly', 'bi_monthly', 'monthly']);
    expect(pest.frequencies.map((f) => f.key)).not.toContain(card.frequencies[0].key);

    // No price moves: the card is what the engine sold, and each pest choice still adds up to the total for it.
    const line = engineResult.lineItems.find((item) => item.service === key);
    expect(card.frequencies[0].annual).toBeCloseTo(line.annualAfterDiscount ?? line.annual, 0);
    for (const choice of pest.frequencies) {
      const total = bundle.frequencies.find((f) => f.key === choice.key).annual;
      expect(Math.abs(choice.annual + card.frequencies[0].annual - total)).toBeLessThan(0.1);
    }
  });
});
