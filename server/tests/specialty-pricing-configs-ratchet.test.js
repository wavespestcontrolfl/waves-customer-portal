'use strict';

const { syncConstantsFromDB } = require('../services/pricing-engine/db-bridge');
const constants = require('../services/pricing-engine/constants');
const { priceFoamDrill, pricePlugging, priceTopDressing, priceDethatching } = require('../services/pricing-engine/service-pricing');

function makeDb(pricingRows, catalogRows = []) {
  const fn = (table) => {
    if (table === 'pricing_config') return { select: () => Promise.resolve(pricingRows) };
    if (table === 'products_catalog') {
      return {
        whereIn: () => ({
          where: () => ({
            whereNotNull: () => ({
              select: () => Promise.resolve(catalogRows),
            }),
          }),
        }),
        select: () => Promise.resolve(catalogRows),
      };
    }
    return {
      where: () => ({
        whereIn: () => ({
          select: () => Promise.resolve([]),
        }),
        select: () => Promise.resolve([]),
      }),
      select: () => Promise.resolve([]),
    };
  };
  fn.schema = { hasTable: async (t) => t === 'pricing_config' || (t === 'products_catalog' && catalogRows.length > 0) };
  return fn;
}

describe('Specialty one-time pricing_config sync & Bora-Care/Foam ratchet', () => {
  afterEach(async () => {
    await syncConstantsFromDB(makeDb([{ config_key: 'onetime_boracare', data: { gal_cost: 91.98 } }]));
  });

  test('syncs onetime_foam, onetime_plugging, onetime_topdress, and onetime_dethatch and resets when removed', async () => {
    await syncConstantsFromDB(makeDb([
      {
        config_key: 'onetime_foam',
        data: { can_cost: 45, bits_cost: 10, floor: 100, margin_divisor: 0.5, recurring_multipliers: { quarterly: 0.88 } },
      },
      {
        config_key: 'onetime_plugging',
        data: { cost_per_plug: 2.0, plugs_per_tray: 50, labor_per_plugs: 120, margin_divisor: 0.5, floor: 300 },
      },
      {
        config_key: 'onetime_topdress',
        data: { eighth_sand_rate: 5.0, eighth_delivery_rate: 3.0, quarter_sand_rate: 5.5, quarter_floor: 500 },
      },
      {
        config_key: 'onetime_dethatch',
        data: { floor: 175, margin_divisor: 0.42, material_per_1k: 2.5, equip_cost: 35 },
      },
    ]));

    expect(constants.SPECIALTY.foamDrill.canCost).toBe(45);
    expect(constants.SPECIALTY.foamDrill.bitsCost).toBe(10);
    expect(constants.SPECIALTY.foamDrillRecurring.cadenceMultipliers.quarterly).toBe(0.88);
    expect(constants.SPECIALTY.plugging.costPerPlug).toBe(2.0);
    expect(constants.SPECIALTY.topDressing.eighth.sandRate).toBe(5.0);
    expect(constants.SPECIALTY.topDressing.quarter.floor).toBe(500);
    expect(constants.SPECIALTY.dethatching.equipCost).toBe(35);

    expect(priceFoamDrill(5).price).toBeGreaterThan(0);
    // Exact plugging assertions: minimum-priced job hits configured $300 floor,
    // larger job uses configured costPerPlug ($2.00) and marginDivisor (0.50).
    expect(pricePlugging(50, 12).price).toBe(300);
    expect(pricePlugging(500, 12).price).toBe(Math.round((500 * 2.0 + (500 / 120) * constants.GLOBAL.LABOR_RATE) / 0.5));
    expect(priceTopDressing(3000, 'eighth', true).price).toBeGreaterThan(0);
    expect(priceDethatching(3000, { grassType: 'bermuda' }).price).toBeGreaterThan(0);

    // Removing overrides restores defaults
    await syncConstantsFromDB(makeDb([{ config_key: 'onetime_boracare', data: { gal_cost: 91.98 } }]));
    expect(constants.SPECIALTY.foamDrill.canCost).toBe(39.08);
    expect(constants.SPECIALTY.plugging.costPerPlug).toBeCloseTo(109.76 / 64, 4);
    expect(constants.SPECIALTY.topDressing.eighth.sandRate).toBe(4.09);
    expect(constants.SPECIALTY.dethatching.equipCost).toBe(27.91);
  });

  test('upward-only catalog ratchet raises Bora-Care and Termidor Foam costs on vendor spikes and ignores lower or out-of-band prices', async () => {
    // Catalog higher within 2.5x band -> ratchets upward
    const makeRatchetDb = (rows, catalogRows) => {
      const makeChain = (data) => {
        const chain = {
          select: () => chain,
          whereIn: () => chain,
          where: () => chain,
          whereRaw: () => chain,
          whereNull: () => chain,
          orWhere: () => chain,
          orWhereNull: () => chain,
          whereNotNull: () => chain,
          join: () => chain,
          andWhere: () => chain,
          then: (res) => Promise.resolve(data).then(res),
        };
        return chain;
      };
      const approvedVp = catalogRows.map((c) => ({ id: c.best_vendor_pricing_id, price: c.best_price, is_active: true, approval_status: 'approved' }));
      const fn = (table) => {
        if (table === 'pricing_config') return { select: () => Promise.resolve(rows) };
        if (table === 'products_catalog') return makeChain(catalogRows);
        if (table === 'vendor_pricing') return makeChain(approvedVp);
        return makeChain([]);
      };
      fn.schema = { hasTable: async (t) => ['pricing_config', 'products_catalog', 'vendor_pricing'].includes(t) };
      return fn;
    };

    await syncConstantsFromDB(makeRatchetDb(
      [
        { config_key: 'onetime_boracare', data: { gal_cost: 91.98 } },
        { config_key: 'onetime_foam', data: { can_cost: 39.08 } },
      ],
      [
        { name: 'Bora-Care', best_price: 105.50, unit_size_oz: 128, best_vendor_pricing_id: 'vp1' },
        { name: 'Termidor Foam', best_price: 44.25, unit_size_oz: 21, best_vendor_pricing_id: 'vp2' },
      ],
    ));
    expect(constants.SPECIALTY.boraCare.galCost).toBe(105.50);
    expect(constants.SPECIALTY.foamDrill.canCost).toBe(44.25);

    // Consecutive refresh with a new live DB catalog price ($98 / $42, still above config floor)
    // deterministically matches DB across all workers and restarts
    await syncConstantsFromDB(makeRatchetDb(
      [
        { config_key: 'onetime_boracare', data: { gal_cost: 91.98 } },
        { config_key: 'onetime_foam', data: { can_cost: 39.08 } },
      ],
      [
        { name: 'Bora-Care', best_price: 98.00, unit_size_oz: 128, best_vendor_pricing_id: 'vp1' },
        { name: 'Termidor Foam', best_price: 42.00, unit_size_oz: 21, best_vendor_pricing_id: 'vp2' },
      ],
    ));
    expect(constants.SPECIALTY.boraCare.galCost).toBe(98.00);
    expect(constants.SPECIALTY.foamDrill.canCost).toBe(42.00);

    // Transient catalog lookup failure retains last synced costs ($98 / $42) and sync still succeeds
    const failingDb = (table) => {
      if (table === 'pricing_config') {
        return {
          select: () => Promise.resolve([
            { config_key: 'onetime_boracare', data: { gal_cost: 91.98 } },
            { config_key: 'onetime_foam', data: { can_cost: 39.08 } },
          ]),
        };
      }
      if (table === 'products_catalog') {
        throw new Error('catalog timeout');
      }
      return { select: () => Promise.resolve([]) };
    };
    failingDb.schema = { hasTable: async (t) => ['pricing_config', 'products_catalog', 'vendor_pricing'].includes(t) };
    const ok = await syncConstantsFromDB(failingDb);
    expect(ok).toBe(true);
    expect(constants.SPECIALTY.boraCare.galCost).toBe(98.00);
    expect(constants.SPECIALTY.foamDrill.canCost).toBe(42.00);

    // Disabling link clears the retained ratchet and restores configured cost;
    // 2-can foam pack ($75 for 42 oz -> $37.50/can) does NOT misprice 1 can as $75
    await syncConstantsFromDB(makeRatchetDb(
      [
        { config_key: 'onetime_boracare', data: { gal_cost: 91.98, link_container_costs_to_catalog: false } },
        { config_key: 'onetime_foam', data: { can_cost: 39.08, link_container_costs_to_catalog: false } },
      ],
      [
        { name: 'Bora-Care', best_price: 115.00, unit_size_oz: 128, best_vendor_pricing_id: 'vp1' },
        { name: 'Termidor Foam', best_price: 75.00, unit_size_oz: 42, best_vendor_pricing_id: 'vp2' },
      ],
    ));
    expect(constants.SPECIALTY.boraCare.galCost).toBe(91.98);
    expect(constants.SPECIALTY.foamDrill.canCost).toBe(39.08);

    // Re-enabling link with 2-can pack ($75 for 42 oz = $37.50/can) and boolean margin_divisor
    await syncConstantsFromDB(makeRatchetDb(
      [
        { config_key: 'onetime_boracare', data: { gal_cost: 91.98 } },
        { config_key: 'onetime_foam', data: { can_cost: 39.08, margin_divisor: true } },
      ],
      [
        { name: 'Bora-Care', best_price: 88.75, unit_size_oz: 128, best_vendor_pricing_id: 'vp1' },
        { name: 'Termidor Foam', best_price: 75.00, unit_size_oz: 42, best_vendor_pricing_id: 'vp2' },
      ],
    ));
    expect(constants.SPECIALTY.boraCare.galCost).toBe(91.98);
    expect(constants.SPECIALTY.foamDrill.canCost).toBe(39.08);
    expect(constants.SPECIALTY.foamDrill.marginDivisor).toBe(0.45);
  });
});
