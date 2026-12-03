jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { priceMosquito, laborCost } = require('../services/pricing-engine/service-pricing');
const { GLOBAL } = require('../services/pricing-engine/constants');
const { computePublicPricingRanges } = require('../services/pricing-engine/public-ranges');
const { calcProductsCost } = require('../services/job-costing');

function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}

describe('mosquito & misting audit cleanup', () => {
  test('priceMosquito handles lotSqFt: 0 without throwing and resolves SMALL', () => {
    const res = priceMosquito({ lotSqFt: 0, homeSqFt: 0 });
    expect(res.lotCategory).toBe('SMALL');
    expect(res.recommendedProgram).toBe('seasonal9');
    expect(res.perVisit).toBeGreaterThan(0);
    expect(res.missingAreaData).toBe(true);
  });

  test('priceMosquito exposes calibrated diagnostic labor/margin above 15k sq ft without mutating costs or manualReviewReasons', () => {
    const small = priceMosquito({ lotSqFt: 8000, homeSqFt: 1800 });
    expect(small.diagnosticEstimatedMinutes).toBe(30);
    expect(small.diagnosticLaborPerVisit).toBe(small.costs.laborPerVisit);
    expect(small.diagnosticMargin).toBe(small.margin);

    const large = priceMosquito({ lotSqFt: 87120, homeSqFt: 3000 });
    expect(large.costs.laborPerVisit).toBe(round2(laborCost(30)));
    expect(large.diagnosticEstimatedMinutes).toBeGreaterThan(30);
    expect(large.diagnosticLaborPerVisit).toBeGreaterThan(large.costs.laborPerVisit);
    expect(large.diagnosticAnnualCost).toBeGreaterThan(large.costs.annualCost);
    expect(large.diagnosticMargin).toBeLessThan(large.margin);
    expect(large.diagnosticMarginFloorOk).toBe(large.diagnosticMargin >= GLOBAL.MARGIN_FLOOR);
    expect(large.manualReviewReasons).not.toContain('margin_below_floor');
  });

  test('calcProductsCost skips null/broken zero-cost movements so application history fallback prices the product', async () => {
    const movements = [
      {
        product_id: 101,
        quantity: 12,
        unit: 'fl_oz',
        unit_cost: null,
        cost_used: null,
        stock_after: 50,
        product_name: 'Talstar Pro',
      },
      {
        product_id: 102,
        quantity: 8,
        unit: 'fl_oz',
        unit_cost: null,
        cost_used: 0,
        stock_after: 40,
        product_name: 'Tekko Pro',
      },
    ];
    const history = [
      { product_id: 101, service_product_id: 1, quantity_applied: 12, quantity_unit: 'fl_oz' },
      { product_id: 102, service_product_id: 2, quantity_applied: 8, quantity_unit: 'fl_oz' },
    ];
    const catalog = {
      101: { id: 101, name: 'Talstar Pro', inventory_unit: 'fl_oz', cost_per_unit: 0.5 },
      102: { id: 102, name: 'Tekko Pro', inventory_unit: 'fl_oz', cost_per_unit: 1.25 },
    };

    const db = (table) => {
      let whereObj = null;
      const chain = {
        leftJoin() { return chain; },
        where(obj) { whereObj = obj; return chain; },
        whereNull() { return chain; },
        select() {
          if (table.startsWith('product_inventory_movements')) return Promise.resolve(movements);
          if (table === 'property_application_history') return Promise.resolve(history);
          return Promise.resolve([]);
        },
        async first() {
          if (table === 'products_catalog' && whereObj?.id) return catalog[whereObj.id] || null;
          return null;
        },
      };
      return chain;
    };

    const result = await calcProductsCost(db, 999);
    // 12 * $0.50 = $6.00 plus 8 * $1.25 = $10.00 -> $16.00
    expect(result.productsCost).toBe(16);
    expect(result.breakdown).toHaveLength(2);
    expect(result.breakdown.map((b) => b.line)).toEqual([6, 10]);
  });

  test('public pricing ranges hides losing recurring station/dunk add-ons while keeping one-time add-ons', () => {
    const payload = computePublicPricingRanges({ refresh: true });
    const recurring = payload.services.find((s) => s.key === 'mosquito_program');
    const oneTime = payload.services.find((s) => s.key === 'one_time_mosquito');
    expect(recurring).toBeDefined();
    expect(recurring.notes).not.toMatch(/\$39|\$4/);
    expect(oneTime).toBeDefined();
    expect(oneTime.notes).toContain('$75');
    expect(oneTime.notes).toContain('$15');
  });
});
