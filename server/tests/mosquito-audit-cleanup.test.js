jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { priceMosquito } = require('../services/pricing-engine/service-pricing');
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

  test('priceMosquito exposes size-scaled diagnostic labor/margin without mutating costs or manualReviewReasons', () => {
    const small = priceMosquito({ lotSqFt: 8000, homeSqFt: 1800 });
    // The reported cost uses the owner's standard minutes; the diagnostic uses scheduling's. Both add the drive reports use.
    expect(small.costs.laborPerVisit).toBe(round2(GLOBAL.LABOR_RATE * (25 + GLOBAL.REPORTING_DRIVE_MINUTES) / 60));
    expect(small.diagnosticEstimatedMinutes).toBe(27);
    expect(small.diagnosticLaborPerVisit).toBe(round2(GLOBAL.LABOR_RATE * (27 + GLOBAL.REPORTING_DRIVE_MINUTES) / 60));
    expect(small.diagnosticMargin).toBeLessThan(small.margin);

    const large = priceMosquito({ lotSqFt: 87120, homeSqFt: 3000 });
    expect(large.costs.laborPerVisit).toBe(round2(GLOBAL.LABOR_RATE * ((190 + 8 * 195) / 9 + GLOBAL.REPORTING_DRIVE_MINUTES) / 60));
    expect(large.diagnosticEstimatedMinutes).toBeGreaterThan(30);
    expect(large.diagnosticLaborPerVisit).toBe(round2(GLOBAL.LABOR_RATE * (large.diagnosticEstimatedMinutes + GLOBAL.REPORTING_DRIVE_MINUTES) / 60));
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
        whereRaw() { return chain; },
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

  test('calcProductsCost recovers unpriced usage per application when the same product has both priced and unpriced movements', async () => {
    const movements = [
      {
        product_id: 101,
        service_product_id: 1,
        quantity: 12,
        unit: 'fl_oz',
        unit_cost: 0.5,
        cost_used: 6,
        stock_after: 50,
        product_name: 'Talstar Pro',
      },
      {
        product_id: 101,
        service_product_id: 2,
        quantity: 8,
        unit: 'fl_oz',
        unit_cost: null,
        cost_used: null,
        stock_after: 42,
        product_name: 'Talstar Pro',
      },
      {
        product_id: 202,
        service_product_id: null,
        quantity: 10,
        unit: 'fl_oz',
        unit_cost: 1.0,
        cost_used: 10,
        stock_after: 30,
        product_name: 'Legacy Product',
      },
    ];
    const history = [
      { product_id: 101, service_product_id: 1, quantity_applied: 12, quantity_unit: 'fl_oz' },
      { product_id: 101, service_product_id: 2, quantity_applied: 8, quantity_unit: 'fl_oz' },
      // Unpriced 4 oz row appears BEFORE the priced 10 oz row; quantity matching skips the 10 oz row and prices the 4 oz row.
      { product_id: 202, service_product_id: 3, quantity_applied: 4, quantity_unit: 'fl_oz' },
      { product_id: 202, service_product_id: 4, quantity_applied: 10, quantity_unit: 'fl_oz' },
    ];
    const catalog = {
      101: { id: 101, name: 'Talstar Pro', inventory_unit: 'fl_oz', cost_per_unit: 0.5 },
      202: { id: 202, name: 'Legacy Product', inventory_unit: 'fl_oz', cost_per_unit: 1.0 },
    };

    const db = (table) => {
      let whereObj = null;
      const chain = {
        leftJoin() { return chain; },
        whereRaw() { return chain; },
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

    const result = await calcProductsCost(db, 1000);
    // Product 101: $6.00 movement (sp 1) + $4.00 fallback (sp 2) = $10.00
    // Product 202: $10.00 legacy movement (10 fl_oz) + $4.00 fallback (4 fl_oz) = $14.00
    expect(result.productsCost).toBe(24);
    expect(result.breakdown).toHaveLength(4);
    expect(result.breakdown.map((b) => ({ id: b.product_id, qty: b.qty, line: b.line }))).toEqual([
      { id: 101, qty: 12, line: 6 },
      { id: 202, qty: 10, line: 10 },
      { id: 101, qty: 8, line: 4 },
      { id: 202, qty: 4, line: 4 },
    ]);
  });

  test('calcProductsCost matches legacy movements in equivalent units (128 fl oz vs 1 gal) without suppressing earlier unpriced rows', async () => {
    const movements = [
      {
        product_id: 303,
        service_product_id: null,
        quantity: 128,
        unit: 'fl_oz',
        unit_cost: 0.5,
        cost_used: 64,
        stock_after: 100,
        product_name: 'Bulk Concentrate',
      },
    ];
    const history = [
      { product_id: 303, service_product_id: 10, quantity_applied: 4, quantity_unit: 'fl_oz' },
      { product_id: 303, service_product_id: 11, quantity_applied: 1, quantity_unit: 'gal' },
    ];
    const catalog = {
      303: { id: 303, name: 'Bulk Concentrate', inventory_unit: 'fl_oz', cost_per_unit: 0.5 },
    };

    const db = (table) => {
      let whereObj = null;
      const chain = {
        leftJoin() { return chain; },
        whereRaw() { return chain; },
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

    const result = await calcProductsCost(db, 1001);
    // 128 fl_oz movement ($64.00) matches the 1 gal row; only the 4 fl_oz row ($2.00) falls back.
    expect(result.productsCost).toBe(66);
    expect(result.breakdown).toHaveLength(2);
    expect(result.breakdown.map((b) => ({ qty: b.qty, unit: b.unit, line: b.line }))).toEqual([
      { qty: 128, unit: 'fl_oz', line: 64 },
      { qty: 4, unit: 'fl_oz', line: 2 },
    ]);
  });

  test('calcProductsCost does not suppress a ledger row when a legacy movement has a different known quantity', async () => {
    const movements = [
      {
        product_id: 404,
        service_product_id: null,
        quantity: 10,
        unit: 'fl_oz',
        unit_cost: 0.5,
        cost_used: 5,
        stock_after: 50,
        product_name: 'Mismatched Legacy Product',
      },
    ];
    const history = [
      { product_id: 404, service_product_id: 20, quantity_applied: 4, quantity_unit: 'fl_oz' },
    ];
    const catalog = {
      404: { id: 404, name: 'Mismatched Legacy Product', inventory_unit: 'fl_oz', cost_per_unit: 0.5 },
    };

    const db = (table) => {
      let whereObj = null;
      const chain = {
        leftJoin() { return chain; },
        whereRaw() { return chain; },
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

    const result = await calcProductsCost(db, 1002);
    // 10 fl_oz movement ($5.00) does not suppress the separate 4 fl_oz ledger row ($2.00) -> $7.00.
    expect(result.productsCost).toBe(7);
    expect(result.breakdown).toHaveLength(2);
  });

  test('calcProductsCost does not let a 0.001 gal movement match a separate 0.3 fl oz application', async () => {
    const movements = [
      {
        product_id: 505,
        service_product_id: null,
        quantity: 0.001,
        unit: 'gal',
        unit_cost: 128,
        cost_used: 0.13,
        stock_after: 5,
        product_name: 'Tiny Gal Concentrate',
      },
    ];
    const history = [
      { product_id: 505, service_product_id: 30, quantity_applied: 0.3, quantity_unit: 'fl_oz' },
    ];
    const catalog = {
      505: { id: 505, name: 'Tiny Gal Concentrate', inventory_unit: 'fl_oz', cost_per_unit: 1.0 },
    };

    const db = (table) => {
      let whereObj = null;
      const chain = {
        leftJoin() { return chain; },
        whereRaw() { return chain; },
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

    const result = await calcProductsCost(db, 1003);
    // 0.001 gal ($0.13) does not match 0.3 fl oz (0.002344 gal, $0.30 fallback) -> $0.43.
    expect(result.productsCost).toBe(0.43);
    expect(result.breakdown).toHaveLength(2);
  });

  test('calcProductsCost reconciles partial legacy coverage in an unconvertible unit once without double-counting', async () => {
    const movements = [
      {
        product_id: 606,
        service_product_id: null,
        quantity: 1,
        unit: 'bottle',
        unit_cost: 5,
        cost_used: 5,
        stock_after: 2,
        product_name: 'Legacy Bottle Product',
      },
    ];
    const history = [
      { product_id: 606, service_product_id: 40, quantity_applied: 10, quantity_unit: 'fl_oz' },
      { product_id: 606, service_product_id: 41, quantity_applied: 4, quantity_unit: 'fl_oz' },
    ];
    const catalog = {
      606: { id: 606, name: 'Legacy Bottle Product', inventory_unit: 'fl_oz', cost_per_unit: 0.5 },
    };

    const db = (table) => {
      let whereObj = null;
      const chain = {
        leftJoin() { return chain; },
        whereRaw() { return chain; },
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

    const result = await calcProductsCost(db, 1004);
    // 1 legacy bottle movement ($5.00) reconciles 1 row; only the remaining row ($2.00) falls back -> $7.00.
    expect(result.productsCost).toBe(7);
    expect(result.breakdown).toHaveLength(2);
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
