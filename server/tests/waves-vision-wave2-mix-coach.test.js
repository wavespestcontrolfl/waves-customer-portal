'use strict';

const mockBuildRouteMixPlan = jest.fn();

jest.mock('../services/tech-mix-plan', () => {
  const actual = jest.requireActual('../services/tech-mix-plan');
  return {
    ...actual,
    buildRouteMixPlan: (...args) => mockBuildRouteMixPlan(...args),
  };
});

const { getMixCoach } = require('../services/intelligence-bar/mix-coach-tools');

const TECH_A = '11111111-1111-4111-8111-111111111111';
const TECH_B = '22222222-2222-4222-8222-222222222222';

beforeEach(() => {
  jest.clearAllMocks();
});

describe('get_mix_coach (Waves Vision Wave 2B)', () => {
  test('route_plan pins technician to own techId, surfaces missing lawn sq ft explicitly, and returns zero customer PII or prices', async () => {
    mockBuildRouteMixPlan.mockResolvedValueOnce({
      date: '2026-12-19',
      stopCount: 6,
      counts: { lawn: 4, tree_shrub: 1, pest: 1, mosquito: 0, termite: 0, other: 0 },
      totalLawnSqft: 15000,
      missingLawnSqftStops: 2,
      estimatedRigLoads: {
        tank_110_1: { gallons: 30, fullTanks: 0.27, carrierGalPer1000: 2.0 },
        tank_110_2: { gallons: null, fullTanks: null, carrierGalPer1000: 4.0, treeShrubStops: 1 },
        flowzone_4_gal: { gallons: 1.5, fills: 1 },
        bg_1_gal: { gallons: 0.25, fills: 1 },
      },
      routeWarnings: ['2 lawn stop(s) have no recorded turf sq ft — Tank #1 load excludes unmeasured lawns.'],
      mixSafety: null,
    });

    const out = await getMixCoach(
      { calc: 'route_plan', date: '2026-12-19', technician_id: TECH_B },
      { techId: TECH_A, technician: true },
    );

    expect(mockBuildRouteMixPlan).toHaveBeenCalledWith(expect.anything(), {
      technicianId: TECH_A,
      date: '2026-12-19',
      productIds: [],
    });
    expect(out.missing_lawn_sqft_stops).toBe(2);
    expect(out.speak).toContain('30 gallons');
    expect(out.speak).toContain('2 lawn stop(s) have no lawn size on file');
    expect(out.speak).toContain('1 tree and shrub stop(s)');
    expect(JSON.stringify(out)).not.toMatch(/price|cost|phone|address/i);
  });

  test('route_plan fails closed when technician has no linked techId', async () => {
    const out = await getMixCoach({ calc: 'route_plan' }, { techId: null, technician: true });
    expect(out.error).toMatch(/not linked/i);
    expect(mockBuildRouteMixPlan).not.toHaveBeenCalled();
  });

  test('top_off blocks 65-gallon fresh-water tank and retired 2-gallon Pro-Trade sprayer', async () => {
    const freshByCap = await getMixCoach({
      calc: 'top_off',
      current_gal: 20,
      target_gal: 60,
      rate_per_1000: 0.085,
      tank_capacity_gal: 65,
    });
    expect(freshByCap.blocked).toBe(true);
    expect(freshByCap.code).toBe('fresh_water_tank_only');
    expect(freshByCap.speak).toMatch(/65-gallon tank is fresh water only/i);

    const freshByName = await getMixCoach({ calc: 'top_off', rig_id: '65-gal fresh water' });
    expect(freshByName.blocked).toBe(true);
    expect(freshByName.code).toBe('fresh_water_tank_only');

    const retired = await getMixCoach({ calc: 'top_off', rig_id: 'Pro-Trade 2-gal' });
    expect(retired.blocked).toBe(true);
    expect(retired.code).toBe('retired_rig');
  });

  test('top_off computes deterministic partial top-off using Tank 1 rig defaults and echoes inputs', async () => {
    const out = await getMixCoach({
      calc: 'top_off',
      rig_id: 'tank_110_1',
      current_gal: 30,
      target_gal: 80,
      rate_per_1000: 0.1,
      rate_unit: 'oz',
    });
    expect(out.error).toBeUndefined();
    expect(out.inputs.tankCapacityGal).toBe(110);
    expect(out.inputs.carrierGalPer1000).toBe(2.0);
    expect(out.result.waterToAddGal).toBe(50);
    expect(out.result.productToAdd).toBe(2.5);
    expect(out.speak).toContain('add 50 gallons of clean water and 2.5 oz of product');
  });

  test('spreader, palm_canopy, bed_granular, soil_drench, and rigs_and_order return deterministic label-table answers', async () => {
    const spread = await getMixCoach({ calc: 'spreader', total_sqft: 7500, product_name: 'LESCO 10-0-22', rate_lb_per_1000: 5 });
    expect(spread.result.totalLb).toBe(37.5);
    expect(spread.result.wholeBags).toBe(1);
    expect(spread.speak).toContain('37.5 lb total');

    const palm = await getMixCoach({ calc: 'palm_canopy', canopy_width_ft: 14, season: 'summer' });
    expect(palm.result.amountLb).toBe(1.8);
    expect(palm.speak).toContain('1.8 lb');
    expect(palm.speak).toContain('0-0-16');

    const bed = await getMixCoach({ calc: 'bed_granular', bed_sqft: 400, product_key: '13-0-13' });
    expect(bed.result.amountLb).toBe(3);
    expect(bed.speak).toContain('3 lb');

    const zylamBad = await getMixCoach({ calc: 'soil_drench', product_key: 'zylam', tree_dbh_in: 12 });
    expect(zylamBad.error).toMatch(/never by trunk diameter/i);

    const merit = await getMixCoach({ calc: 'soil_drench', product_key: 'merit_2f', tree_dbh_in: 18 });
    expect(merit.result.amount).toBe(1.8);
    expect(merit.result.amountMax).toBe(3.6);
    expect(merit.speak).toContain('1.8 to 3.6 fl oz');
    expect(merit.speak).toMatch(/>=15 in DBH/);

    const rigs = await getMixCoach({ calc: 'rigs_and_order' });
    expect(rigs.active_rigs).toHaveLength(4);
    expect(rigs.wales_order).toHaveLength(7);
    expect(rigs.speak).toContain('WALES');
  });
});
