const {
  baseQuantityUnit,
  convertInventoryQuantity,
  describeInventoryConversion,
  isValidRateUnit,
} = require('../services/inventory-units');
const { calculateInventoryCost } = require('../services/inventory-cost');
const { costLineWithBlockWeight } = require('../services/product-costing');

describe('rodent bait block unit_weight_oz conversion and costing', () => {
  // Production Contrac Blox row: 18 lb pail = 288 one-oz blocks at $107.09.
  // PG returns numeric columns as strings ("1.0000").
  const CONTRAC_BLOX = {
    id: 'contrac-1',
    name: 'Contrac Blox',
    container_size: '18 lb',
    unit_size_oz: '288.00',
    unit_weight_oz: '1.0000',
    best_price: '107.09',
    cost_per_unit: null,
    inventory_unit: 'lb',
  };

  // Production Tomcat Bait Chunx row: 4.25 lb pail = 68 one-oz chunks at $43.09.
  const TOMCAT_CHUNX = {
    id: 'tomcat-1',
    name: 'Tomcat Bait Chunx with Bromethalin',
    container_size: '4.25 lb',
    unit_size_oz: '68.00',
    unit_weight_oz: '1.0000',
    best_price: '43.09',
    cost_per_unit: null,
    inventory_unit: 'lb',
  };

  test('the Product usage cost of blocks is their share of the pail, and unknown without a block weight', () => {
    const usage = { product_name: 'Bait', usage_amount: '6.0000', usage_unit: 'blocks' };
    expect(costLineWithBlockWeight({ ...TOMCAT_CHUNX, ...usage })).toMatchObject({ source: 'best_price_unit_size', usageAmount: 6, cost: expect.closeTo(3.802, 3) });
    expect(costLineWithBlockWeight({ ...CONTRAC_BLOX, ...usage, usage_amount: '8.0000' }).cost).toBeCloseTo(2.975, 3);
    expect(costLineWithBlockWeight({ ...TOMCAT_CHUNX, ...usage, unit_weight_oz: undefined })).toMatchObject({ cost: 0, warning: expect.any(String) });
    // A pail is not a block: its weight is not the block's.
    expect(costLineWithBlockWeight({ ...TOMCAT_CHUNX, ...usage, usage_unit: 'pails' }).cost).toBe(0);
  });

  test('converts each <-> lb only when product carries a positive unitWeightOz (tolerating PG strings)', () => {
    expect(convertInventoryQuantity(16, 'each', 'lb', { unitWeightOz: '1.0000' })).toBe(1);
    expect(convertInventoryQuantity(8, 'each', 'lb', { unitWeightOz: 1 })).toBe(0.5);
    expect(convertInventoryQuantity(1, 'lb', 'each', { unitWeightOz: '1.0000' })).toBe(16);
    expect(describeInventoryConversion(16, 'each', 'lb', { unitWeightOz: '1.0000' })).toMatchObject({
      convertible: true,
      confidence: 'converted_unit_weight',
      amount: 1,
      unit: 'lb',
    });
  });

  test('refuses cross-dimension count conversions when unitWeightOz is absent, zero, or target is volume', () => {
    expect(convertInventoryQuantity(16, 'each', 'lb')).toBeNull();
    expect(convertInventoryQuantity(16, 'each', 'lb', { unitWeightOz: null })).toBeNull();
    expect(convertInventoryQuantity(16, 'each', 'lb', { unitWeightOz: 0 })).toBeNull();
    expect(convertInventoryQuantity(16, 'each', 'fl_oz', { unitWeightOz: 1 })).toBeNull();
    expect(convertInventoryQuantity(16, 'each', 'gal', { unitWeightOz: 1 })).toBeNull();
  });

  test('prices Contrac Blox and Tomcat Chunx bait placements accurately from lb stock', () => {
    const deductedContrac = convertInventoryQuantity(16, 'each', 'lb', { unitWeightOz: CONTRAC_BLOX.unit_weight_oz });
    expect(deductedContrac).toBe(1);
    const contracCost = calculateInventoryCost({
      product: CONTRAC_BLOX,
      deductedAmount: deductedContrac,
      inventoryUnit: 'lb',
      amount: 16,
      amountUnit: 'each',
    });
    expect(contracCost.costUsed).toBeCloseTo(5.9494, 4);

    const deductedTomcat = convertInventoryQuantity(8, 'each', 'lb', { unitWeightOz: TOMCAT_CHUNX.unit_weight_oz });
    expect(deductedTomcat).toBe(0.5);
    const tomcatCost = calculateInventoryCost({
      product: TOMCAT_CHUNX,
      deductedAmount: deductedTomcat,
      inventoryUnit: 'lb',
      amount: 8,
      amountUnit: 'each',
    });
    expect(tomcatCost.costUsed).toBeCloseTo(5.0694, 4);
  });

  test('refuses to price a count amount with unit_weight_oz against a fluid volume package', () => {
    const fluidJug = {
      name: 'Liquid Bug Spray',
      container_size: '1 gal',
      unit_size_oz: 128,
      unit_weight_oz: '1.0000',
      best_price: 64,
      cost_per_unit: null,
      inventory_unit: 'fl_oz',
    };
    expect(calculateInventoryCost({
      product: fluidJug,
      deductedAmount: 1,
      inventoryUnit: 'fl_oz',
      amount: 4,
      amountUnit: 'each',
    })).toEqual({ unitCost: null, costUsed: null });
  });

  test('lb/palm is accepted in shared/rate-units.json and strips to lb base quantity unit', () => {
    expect(isValidRateUnit('lb/palm')).toBe(true);
    expect(baseQuantityUnit('lb/palm')).toBe('lb');
  });

  test('SedgeHammer+ and Certainty post-migration g default_unit converts cleanly to g stock for deduction and costing', () => {
    const sedgehammerPlus = {
      name: 'Sedgehammer Plus Halosulfuron-Methyl 5% Post Emergent Soluble Herbicide',
      container_size: '13.5 g',
      unit_size_oz: '0.48',
      best_price: '10.00',
      cost_per_unit: null,
      inventory_unit: 'g',
      default_rate_per_1000: 13.5,
      rate_unit: 'g',
      default_rate: '13.5',
      default_unit: 'g',
    };
    const deducted = convertInventoryQuantity(13.5, baseQuantityUnit(sedgehammerPlus.default_unit), sedgehammerPlus.inventory_unit);
    expect(deducted).toBe(13.5);
    const cost = calculateInventoryCost({
      product: sedgehammerPlus,
      deductedAmount: deducted,
      inventoryUnit: 'g',
      amount: 13.5,
      amountUnit: baseQuantityUnit(sedgehammerPlus.default_unit),
    });
    expect(cost.costUsed).toBeCloseTo(9.9208, 4);
  });

  test('seeded rodent bait service_product_usage row with usage_unit=blocks prices against lb stock via unit_weight_oz', async () => {
    const { _internals } = require('../services/job-costing');
    const fakeDb = () => ({
      join: () => ({
        where: () => ({
          select: async () => [{
            product_id: 'contrac-1',
            usage_amount: 16,
            usage_unit: 'blocks',
            name: 'Contrac Blox',
            inventory_unit: 'lb',
            unit_size_oz: '288.00',
            unit_weight_oz: '1.0000',
            cost_unit: null,
            cost_per_unit: null,
            best_price: '107.09',
          }],
        }),
      }),
    });
    const out = await _internals.calcDefaultRodentUsageCost(fakeDb, { serviceKey: 'rodent_bait_station' });
    expect(out.total).toBeCloseTo(5.95, 2);
  });
});
