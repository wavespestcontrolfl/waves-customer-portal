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
const { TECH_TOOLS } = require('../services/intelligence-bar/tech-tools');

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
        tank_110_2: { gallons: null, fullTanks: null, carrierGalPer1000: 4.0 },
        flowzone_4_gal: { gallons: 1.5, fills: 1 },
        bg_1_gal: { gallons: 0.25, fills: 1 },
      },
      routeWarnings: [
        '1 North Port lawn stop(s) on today\'s route — check Apr 1–Sep 30 nitrogen/phosphorus fertilizer blackout rules.',
        '2 lawn stop(s) have no recorded turf sq ft — Tank #1 load excludes unmeasured lawns.',
        '1 Tree & Shrub stop(s) scheduled — bring FlowZone #2 or #3 (never #1), no 110-gal tank unless it is a separately quoted tree job.',
      ],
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
    expect(out.speak).toContain('North Port lawn stop(s)');
    expect(out.speak).not.toContain('no recorded turf sq ft');
    expect(out.speak).toContain('1 tree and shrub stop(s): bring FlowZone 2 or 3, never 1, and no 110-gallon tank unless it is a separately quoted tree job.');
    expect(out.speak).not.toMatch(/Tank #?2/);
    expect(JSON.stringify(out)).not.toMatch(/price|cost|phone|address/i);
  });

  test('route_plan fails closed when technician has no linked techId', async () => {
    const out = await getMixCoach({ calc: 'route_plan' }, { techId: null, technician: true });
    expect(out.error).toMatch(/not linked/i);
    expect(mockBuildRouteMixPlan).not.toHaveBeenCalled();
  });

  test('top_off blocks the 50-gallon fresh-water tank, by its old 65 too, and retired 2-gallon Pro-Trade sprayer', async () => {
    const freshByCap = await getMixCoach({
      calc: 'top_off',
      current_gal: 20,
      target_gal: 60,
      rate_per_1000: 0.085,
      tank_capacity_gal: 50,
    });
    expect(freshByCap.blocked).toBe(true);
    expect(freshByCap.code).toBe('fresh_water_tank_only');
    expect(freshByCap.speak).toMatch(/50-gallon tank is fresh water only/i);

    const freshByName = await getMixCoach({ calc: 'top_off', rig_id: '65-gal fresh water' });
    expect(freshByName.blocked).toBe(true);
    expect(freshByName.code).toBe('fresh_water_tank_only');

    const freshByOldCap = await getMixCoach({ calc: 'top_off', tank_capacity_gal: 65 });
    expect(freshByOldCap.code).toBe('fresh_water_tank_only');

    const retired = await getMixCoach({ calc: 'top_off', rig_id: 'Pro-Trade 2-gal' });
    expect(retired.blocked).toBe(true);
    expect(retired.code).toBe('retired_rig');
  });

  test('top_off on the FlowZone says its default is the pest mix, unless the carrier was given', async () => {
    const ask = { calc: 'top_off', rig_id: 'flowzone_4_gal', current_gal: 0, target_gal: 4, rate_per_1000: 2 };
    for (const [rig_id, target_gal] of [['flowzone_4_gal', 4], ['bg_1_gal', 1]]) {
      expect((await getMixCoach({ ...ask, rig_id, target_gal })).speak).toMatch(/^Pest mix only.*For tree and shrub, ask again at 4 gallons per 1,000 sq ft\. Top off/);
    }
    const shrub = await getMixCoach({ ...ask, carrier_gal_per_1000: 4 });
    expect(shrub.speak).not.toContain('Pest mix');
    expect(shrub.result.productToAdd).toBe(2);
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

  test('route_plan speaks mixSafety pair verdicts (never/caution/jar-test) and catalog do-not-mix notes verbatim', async () => {
    mockBuildRouteMixPlan.mockResolvedValueOnce({
      date: '2026-12-19',
      stopCount: 3,
      counts: { lawn: 3, tree_shrub: 0, pest: 0, mosquito: 0, termite: 0, other: 0 },
      totalLawnSqft: 9000,
      missingLawnSqftStops: 0,
      estimatedRigLoads: {
        tank_110_1: { gallons: 18, fullTanks: 0.16, carrierGalPer1000: 2.0 },
        tank_110_2: { gallons: null, fullTanks: null, carrierGalPer1000: 4.0 },
        flowzone_4_gal: { gallons: 0, fills: 0 },
        bg_1_gal: { gallons: 0, fills: 0 },
      },
      routeWarnings: [],
      mixSafety: {
        products: [
          { id: 'p1', name: 'TriTek Oil', found: true },
          { id: 'p2', name: 'Sulfur DF', found: true },
          { id: 'p3', name: 'Propiconazole', found: true },
        ],
        pairs: [
          { productAId: 'p1', productAName: 'TriTek Oil', productBId: 'p2', productBName: 'Sulfur DF', verdict: 'never', reason: 'Oil + sulfur causes severe phytotoxicity.', jarTestRequired: false },
          { productAId: 'p2', productAName: 'Sulfur DF', productBId: 'p3', productBName: 'Propiconazole', verdict: 'caution', reason: 'Check pH before tank mixing.', jarTestRequired: true },
        ],
        catalogNotes: [
          { verdict: 'caution', reason: 'TriTek Oil label: do not tank mix with Captan', source: 'catalog', field: 'do_not_tank_mix_with' },
        ],
      },
    });

    const out = await getMixCoach({ calc: 'route_plan', technician_id: TECH_B, product_ids: ['p1', 'p2', 'p3'] }, { techId: null, technician: false });
    expect(mockBuildRouteMixPlan).toHaveBeenCalledWith(expect.anything(), {
      technicianId: TECH_B,
      date: null,
      productIds: ['p1', 'p2', 'p3'],
    });
    expect(out.speak).toContain('STOP — do not mix TriTek Oil and Sulfur DF: Oil + sulfur causes severe phytotoxicity.');
    expect(out.speak).toContain('Caution mixing Sulfur DF and Propiconazole: Check pH before tank mixing. Jar test first.');
    expect(out.speak).toContain('TriTek Oil label: do not tank mix with Captan');
  });

  test('spreader speech preserves calibration and weigh-test warnings from spreaderSetting()', async () => {
    const estimated = await getMixCoach({ calc: 'spreader', total_sqft: 5000, product_name: 'LESCO 24-0-11', rate_lb_per_1000: 3.1 });
    expect(estimated.result.spreader.text).toMatch(/weigh test/i);
    expect(estimated.speak).toContain(estimated.result.spreader.text);

    const unmatchedRate = await getMixCoach({ calc: 'spreader', total_sqft: 5000, product_name: 'LESCO 10-0-22', rate_lb_per_1000: 99 });
    expect(unmatchedRate.result.spreader.setting).toBeNull();
    expect(unmatchedRate.speak).toContain(unmatchedRate.result.spreader.text);
  });

  test('get_mix_coach schema exposes technician_id for admin lookups and rejects invalid UUIDs', async () => {
    const tool = TECH_TOOLS.find((t) => t.name === 'get_mix_coach');
    expect(tool.input_schema.properties.technician_id).toBeDefined();

    const invalid = await getMixCoach({ calc: 'route_plan', technician_id: 'not-a-uuid' }, { techId: null, technician: false });
    expect(invalid.error).toMatch(/valid UUID/i);
    expect(mockBuildRouteMixPlan).not.toHaveBeenCalled();
  });
});
