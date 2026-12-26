const { checkSprayerCompatibility } = require('../services/tech-mix-plan');
const { activeGrassProductRules } = require('../services/lawn-product-grass-warnings');
const { loadCloseoutDosageHints } = require('../services/closeout-dosage-hints');

describe('sprayer-mismatch, SedgeHammer+, Bahia, and estimateSizing fallback alerts', () => {
  test('checkSprayerCompatibility flags non-selective, herbicide-in-pest/TS, Fusilade alone, and SedgeHammer+ with NIS (warning-only)', () => {
    const nonSel = checkSprayerCompatibility('tank_110_1', [{ name: 'Ranger Pro Herbicide', category: 'herbicide' }]);
    expect(nonSel.ok).toBe(false);
    expect(nonSel.warnings).toEqual([expect.objectContaining({ code: 'non_selective_sprayer_mismatch', severity: 'warning' })]);

    const herbInPest = checkSprayerCompatibility('flowzone_4_gal', [{ name: 'Celsius WG', category: 'herbicide' }]);
    expect(herbInPest.warnings).toEqual([expect.objectContaining({ code: 'herbicide_in_non_herbicide_rig', severity: 'warning' })]);

    const fusiladeAlone = checkSprayerCompatibility('tank_110_1', [{ name: 'Fusilade II Post Emergent Liquid Herbicide', category: 'herbicide' }]);
    expect(fusiladeAlone.warnings).toEqual([expect.objectContaining({ code: 'fusilade_without_recognition', severity: 'warning' })]);

    const sedgePlusNis = checkSprayerCompatibility('tank_110_1', [
      { name: 'Sedgehammer Plus Halosulfuron-Methyl 5%', category: 'herbicide' },
      { name: 'Surf-AC 910 Nonionic Surfactant', category: 'adjuvant' },
    ]);
    expect(sedgePlusNis.warnings).toEqual([expect.objectContaining({ code: 'surfactant', severity: 'warning', message: expect.stringMatching(/already contains surfactant/) })]);

    const cleanPest = checkSprayerCompatibility('flowzone_4_gal', [
      { name: 'Taurus SC', category: 'insecticide' },
      { name: 'LESCO Crosscheck Plus', category: 'insecticide' },
    ]);
    expect(cleanPest).toMatchObject({ ok: true, warnings: [] });
  });

  test('activeGrassProductRules warns on SedgeHammer+ surfactant inclusion and keeps Bahia restrictions on Celsius and Blindside', () => {
    const bahia = activeGrassProductRules({ grassType: 'bahia' });
    const match = (name) => bahia.rules.filter((r) => new RegExp(r.pattern, 'i').test(name)).map((r) => r.message);
    expect(match('Sedgehammer Plus Halosulfuron-Methyl 5%')).toEqual([expect.stringMatching(/already includes surfactant/i)]);
    expect(match('Celsius WG')).toEqual([expect.stringMatching(/NOT labeled for Bahiagrass/i)]);
    expect(match('Blindside Herbicide')).toEqual([expect.stringMatching(/NOT labeled for Bahiagrass/i)]);
  });

  test('loadCloseoutDosageHints uses estimateSizing only when service_area_measurements.addressKey matches the current property address', async () => {
    const { addressKey } = require('../services/customer-properties');
    const propBase = { id: 'p1', customer_id: 'c1', address_line1: '100 Main St', city: 'Bradenton', state: 'FL', zip: '34205' };
    const makeDb = (storedAddressKey) => (table) => {
      const q = {
        where: () => q,
        whereNull: () => q,
        whereIn: () => q,
        orderBy: () => q,
        limit: () => q,
        first: async () => {
          if (table === 'customers') return { id: 'c1', address_line1: '100 Main St', city: 'Bradenton', state: 'FL', zip: '34205' };
          if (table === 'customer_properties') {
            return {
              ...propBase,
              service_area_measurements: {
                addressKey: storedAddressKey,
                estimateSizing: { homeSqFt: 2200, turfSqFt: 4500, mosquitoSqFt: 5800 },
              },
            };
          }
          return null;
        },
        select: async () => [],
      };
      return q;
    };

    const matched = await loadCloseoutDosageHints(
      makeDb(addressKey(propBase)),
      { id: 'svc-1', customer_id: 'c1', property_id: 'p1' },
      { deps: { getCachedLookup: async () => null } },
    );
    expect(matched).toMatchObject({
      homeSqft: 2200,
      homeSqftSource: 'estimate_sizing',
      lawnSqft: 4500,
      lawnSqftEstimated: true,
      mosquitoAreaSqft: 5800,
      mosquitoAreaEstimated: true,
    });

    // Stale addressKey from a previous address must be rejected cleanly
    const stale = await loadCloseoutDosageHints(
      makeDb('old-address-key-mismatch'),
      { id: 'svc-2', customer_id: 'c1', property_id: 'p1' },
      { deps: { getCachedLookup: async () => null } },
    );
    expect(stale).toMatchObject({
      homeSqft: null,
      homeSqftSource: null,
      lawnSqft: null,
      mosquitoAreaSqft: null,
    });
  });

  test('tech-mix-plan route and mix-coach tool wire rigId and sprayer_check into production callers', async () => {
    const techMixPlanRouter = require('../routes/tech-mix-plan');
    const mixPlan = require('../services/tech-mix-plan');
    const { getMixCoach } = require('../services/intelligence-bar/mix-coach-tools');

    const findHandler = (method, routePath) => {
      const layer = techMixPlanRouter.stack.find((l) => l.route && l.route.path === routePath && l.route.methods[method]);
      return layer.route.stack[layer.route.stack.length - 1].handle;
    };
    const makeRes = () => {
      const out = { statusCode: 200, body: null };
      out.status = (code) => { out.statusCode = code; return out; };
      out.json = (payload) => { out.body = payload; return out; };
      return out;
    };

    // POST /api/tech/mix-plan/calculate with kind: 'sprayer_check'
    const calcHandler = findHandler('post', '/calculate');
    const calcRes = makeRes();
    calcHandler({
      body: {
        kind: 'sprayer_check',
        rigId: 'tank_110_1',
        products: [{ name: 'Ranger Pro Herbicide', category: 'herbicide' }],
      },
    }, calcRes);
    expect(calcRes.statusCode).toBe(200);
    expect(calcRes.body.kind).toBe('sprayer_check');
    expect(calcRes.body.result.ok).toBe(false);
    expect(calcRes.body.result.warnings).toEqual([expect.objectContaining({ code: 'non_selective_sprayer_mismatch' })]);

    // GET /api/tech/mix-plan forwards rigId and getMixCoach forwards rig_id and speaks warnings
    const spy = jest.spyOn(mixPlan, 'buildRouteMixPlan').mockResolvedValue({
      date: '2026-12-19',
      stopCount: 1,
      counts: { lawn: 1, tree_shrub: 0, pest: 0 },
      totalLawnSqft: 5000,
      missingLawnSqftStops: 0,
      estimatedRigLoads: {
        tank_110_1: { gallons: 10, fullTanks: 0.1 },
        flowzone_4_gal: { gallons: 0, fills: 0 },
        bg_1_gal: { gallons: 0 },
      },
      routeWarnings: [],
      mixSafety: null,
      sprayerCompatibility: {
        ok: false,
        rigId: 'tank_110_1',
        rigName: '110-gal Tank #1 (Lawn)',
        warnings: [{ code: 'non_selective_sprayer_mismatch', severity: 'warning', message: 'Non-selective herbicide does not belong in 110-gal Tank #1 (Lawn).' }],
      },
    });
    try {
      const getHandler = findHandler('get', '/');
      const routeRes = makeRes();
      await getHandler({ technicianId: 'tech-1', query: { rigId: 'tank_110_1', productIds: 'p-ranger' } }, routeRes, (err) => { throw err; });
      expect(routeRes.statusCode).toBe(200);
      expect(spy).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ rigId: 'tank_110_1', productIds: ['p-ranger'] }));
      expect(routeRes.body.sprayerCompatibility.warnings).toHaveLength(1);

      const coach = await getMixCoach(
        { calc: 'route_plan', rig_id: 'tank_110_1', product_ids: ['p-ranger'] },
        { techId: '11111111-1111-4111-8111-111111111111', technician: true },
      );
      expect(spy).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ rigId: 'tank_110_1', productIds: ['p-ranger'] }));
      expect(coach.sprayer_compatibility.warnings).toHaveLength(1);
      expect(coach.speak).toMatch(/Non-selective herbicide does not belong/);
    } finally {
      spy.mockRestore();
    }
  });

  test('Vendra II is for landscape beds only: a lawn rig says so with or without Recognition, and never asks for Recognition', () => {
    const rigId = require('../services/tech-mix-plan').ACTIVE_CHEMICAL_RIGS.find((r) => r.role === 'lawn').id;
    const vendra = { name: 'Vendra II Herbicide', category: 'herbicide', active_ingredient: 'Fluazifop-P-butyl 24.5%' };
    const recognition = { name: 'Recognition Post Emergent Herbicide', category: 'herbicide', active_ingredient: 'Trifloxysulfuron-sodium' };
    const codes = (products) => require('../services/tech-mix-plan').checkSprayerCompatibility(rigId, products).warnings.map((w) => w.code);
    expect(codes([vendra])).toEqual(['vendra_beds_only']);
    // Recognition's own label asks for a surfactant, so the tank says so until one is in it.
    const nis = { name: 'LESCO 90/10 Nonionic Surfactant', category: 'adjuvant' };
    expect(codes([vendra, recognition])).toEqual(['vendra_beds_only', 'surfactant']);
    expect(codes([vendra, recognition, nis])).toEqual(['vendra_beds_only']);
    const fusilade = { ...vendra, name: 'Fusilade II Post Emergent Liquid Herbicide' };
    expect(codes([fusilade])).toEqual(['fusilade_without_recognition']);
    expect(codes([fusilade, recognition])).toEqual(['surfactant']);
    expect(codes([fusilade, recognition, nis])).toEqual([]);
  });
});
