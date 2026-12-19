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
    expect(sedgePlusNis.warnings).toEqual([expect.objectContaining({ code: 'sedgehammer_plus_extra_surfactant', severity: 'warning' })]);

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

  test('loadCloseoutDosageHints falls back to property service_area_measurements.estimateSizing when no estimate row exists', async () => {
    const fakeDb = (table) => {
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
              id: 'p1',
              customer_id: 'c1',
              address_line1: '100 Main St',
              city: 'Bradenton',
              state: 'FL',
              zip: '34205',
              service_area_measurements: {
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

    const hints = await loadCloseoutDosageHints(
      fakeDb,
      { id: 'svc-1', customer_id: 'c1', property_id: 'p1' },
      { deps: { getCachedLookup: async () => null } },
    );
    expect(hints).toMatchObject({
      homeSqft: 2200,
      homeSqftSource: 'estimate_sizing',
      lawnSqft: 4500,
      lawnSqftEstimated: true,
      mosquitoAreaSqft: 5800,
      mosquitoAreaEstimated: true,
    });
  });
});
