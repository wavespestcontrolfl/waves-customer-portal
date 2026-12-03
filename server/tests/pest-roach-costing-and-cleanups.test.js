'use strict';

const {
  costLineFromUsage,
  parseMultipackItemCount,
  parsePackCount,
} = require('../services/product-costing');
const {
  pricePestControl,
  pricePestInitialRoach,
  priceGermanRoach,
} = require('../services/pricing-engine/service-pricing');
const { PEST } = require('../services/pricing-engine/constants');
const migration = require('../models/migrations/20261202234500_pest_spu_taurus_and_retire_german_roach_initial');

describe('PR 2: General Pest & Cockroach $0 cleanups (2026-12-02 all rec)', () => {
  test('Advion 1-tube multipack costing prices 4 x 30 g @ $29.85 at $7.46/tube without breaking parsePackCount', () => {
    expect(parsePackCount('4 x 30g tubes')).toBeNull();
    expect(parseMultipackItemCount('4 x 30 g')).toEqual({ count: 4, unit: 'each' });
    expect(parseMultipackItemCount('4 x 30g tubes')).toEqual({ count: 4, unit: 'tube' });
    expect(parseMultipackItemCount('4 tubes / 30 g')).toEqual({ count: 4, unit: 'tube' });

    const advionEvo = costLineFromUsage({
      product_name: 'Advion Evolution Cockroach Gel Bait',
      usage_amount: 1,
      usage_unit: 'tube',
      best_price: 29.85,
      container_size: '4 x 30 g',
      unit_size_oz: 4.23,
      cost_per_unit: null,
      cost_unit: null,
    });
    expect(advionEvo.source).toBe('best_price_multipack_count');
    expect(Math.round(advionEvo.cost * 100) / 100).toBe(7.46);

    const advionStandard = costLineFromUsage({
      product_name: 'Advion Cockroach Gel Bait',
      usage_amount: 1,
      usage_unit: 'tube',
      best_price: 28.94,
      container_size: '4 x 30g tubes',
      unit_size_oz: 4.23,
      cost_per_unit: null,
      cost_unit: null,
    });
    expect(Math.round(advionStandard.cost * 100) / 100).toBe(7.24);

    // Mismatched item noun and container nouns are refused (cost stays 0 with warning)
    const mismatched = costLineFromUsage({
      product_name: 'Advion Cockroach Gel Bait',
      usage_amount: 1,
      usage_unit: 'station',
      best_price: 28.94,
      container_size: '4 x 30g tubes',
    });
    expect(mismatched.cost).toBe(0);
    expect(mismatched.warning).toBeTruthy();

    const containerUsage = costLineFromUsage({
      product_name: 'Advion Evolution Cockroach Gel Bait',
      usage_amount: 1,
      usage_unit: 'case',
      best_price: 29.85,
      container_size: '4 x 30 g',
    });
    expect(containerUsage.cost).toBe(0);
    expect(containerUsage.warning).toBeTruthy();

    // Unrecognized count units like "application" must NOT divide a multipack price
    const unknownUsage = costLineFromUsage({
      product_name: 'Advion Evolution Cockroach Gel Bait',
      usage_amount: 1,
      usage_unit: 'application',
      best_price: 29.85,
      container_size: '4 x 30 g',
    });
    expect(unknownUsage.cost).toBe(0);
    expect(unknownUsage.warning).toBeTruthy();
  });

  test('pestVisitCostModel uses real $6.75 house mix + 7.8% callback reserve + indoor time/chem while keeping customer prices & floor untouched', () => {
    expect(PEST.floor).toBe(89); // in-code default unchanged (prod DB pricing_config keeps $79 untouched)
    expect(PEST.enforceFloorPostDiscount).toBe(false);

    const ext = pricePestControl({ homeSqFt: 2500, lotSqFt: 9000 }, { frequency: 'quarterly' });
    expect([ext.perApp, ext.annual, ext.monthly]).toEqual([115, 460, 38.33]);
    expect(ext.costs.materialPerVisit).toBe(6.75);
    expect(ext.costs.callbackReservePerVisit).toBeGreaterThan(0);
    expect(ext.costs.fullyAllocatedCost).toBeCloseTo(
      ext.costs.directServiceCost + ext.costs.driveLaborCost + ext.costs.callbackReservePerVisit,
      1,
    );

    const withIndoor = pricePestControl(
      { homeSqFt: 2500, lotSqFt: 9000, features: { indoor: true } },
      { frequency: 'quarterly' },
    );
    expect(withIndoor.perApp).toBe(130);
    expect(withIndoor.costs.materialPerVisit).toBe(10.75); // $6.75 + $4.00 indoor
    expect(withIndoor.costs.onSiteLaborCost).toBeGreaterThan(ext.costs.onSiteLaborCost);
    expect(withIndoor.costs.callbackReservePerVisit).toBeGreaterThan(ext.costs.callbackReservePerVisit);
  });

  test('pricePestInitialRoach standalone 2-visit costing includes full 2-visit labor, drive, and materials with zero price change', () => {
    const standalone = pricePestInitialRoach({ homeSqFt: 2000 }, { roachType: 'regular', standalone: true });
    const addOn = pricePestInitialRoach({ homeSqFt: 2000 }, { roachType: 'regular', standalone: false });
    expect(standalone.treatments).toBe(2);
    expect(standalone.price).toBe(239); // in-code default unchanged ($0 price change)
    expect(standalone.costs.driveLaborMin).toBeGreaterThan(0);
    expect(standalone.costs.extraLaborMin).toBe(45); // 30m visit 1 + 15m follow-up
    expect(standalone.costs.totalCost).toBeGreaterThan(addOn.costs.incrementalCost);
    expect(standalone.margin).toBeGreaterThan(0);
    expect(standalone.margin).toBeLessThan(1);
  });

  test('priceGermanRoach emits multi-visit cleanout costs and margin without changing prices', () => {
    const light = priceGermanRoach({ homeSqFt: 2000 }, { severity: 'light' });
    const mod = priceGermanRoach({ homeSqFt: 2000 }, { severity: 'moderate' });
    const heavy = priceGermanRoach({ homeSqFt: 2000 }, { severity: 'heavy' });
    expect([light.price, mod.price, heavy.price]).toEqual([350, 450, 550]); // in-code defaults unchanged ($0 price change)
    expect([light.visits, mod.visits, heavy.visits]).toEqual([2, 3, 4]);
    for (const r of [light, mod, heavy]) {
      expect(r.costs.totalCost).toBeGreaterThan(0);
      expect(r.costs.materialCost).toBeGreaterThan(0);
      expect(r.costs.onSiteLaborCost).toBeGreaterThan(0);
      expect(r.costs.driveLaborCost).toBeGreaterThan(0);
      expect(r.margin).toBeGreaterThan(0);
      expect(r.margin).toBeLessThan(1);
      expect(typeof r.marginFloorOk).toBe('boolean');
    }
    expect(heavy.costs.totalCost).toBeGreaterThan(mod.costs.totalCost);
    expect(mod.costs.totalCost).toBeGreaterThan(light.costs.totalCost);
  });

  test('migration updates Quarterly Pest Control Taurus SC SPU 4.0 -> 1.6 fl oz (keeping surfactant) and hides german_roach_initial', async () => {
    const spuUpdates = [];
    const svcUpdates = [];
    const mockKnex = (table) => {
      const state = { table, where: {}, whereIn: null };
      const chain = {
        whereRaw: () => chain,
        where: (w) => { Object.assign(state.where, w); return chain; },
        whereIn: (col, vals) => { state.whereIn = { col, vals }; return chain; },
        select: async () => (table === 'products_catalog' ? [{ id: 'taurus-1' }] : []),
        update: async (patch) => {
          if (table === 'service_product_usage') spuUpdates.push({ where: state.where, whereIn: state.whereIn, patch });
          if (table === 'services') svcUpdates.push({ where: state.where, patch });
          return 1;
        },
      };
      return chain;
    };
    mockKnex.schema = { hasTable: async () => true };

    await migration.up(mockKnex);
    expect(spuUpdates[0]).toMatchObject({
      where: { service_type: 'Quarterly Pest Control', usage_unit: 'fl_oz' },
      whereIn: { col: 'product_id', vals: ['taurus-1'] },
      patch: { usage_amount: 1.6 },
    });
    expect(spuUpdates[0].patch.notes).toContain('Taurus SC 1.6 fl oz');
    expect(spuUpdates[0].patch.notes).toContain('Surfactant 0.25 fl oz');
    expect(svcUpdates[0]).toEqual({
      where: { service_key: 'german_roach_initial' },
      patch: { customer_visible: false },
    });

    spuUpdates.length = 0;
    svcUpdates.length = 0;
    await migration.down(mockKnex);
    expect(spuUpdates[0].patch.usage_amount).toBe(4.0);
    expect(svcUpdates[0].patch).toEqual({ customer_visible: true });
  });
});
