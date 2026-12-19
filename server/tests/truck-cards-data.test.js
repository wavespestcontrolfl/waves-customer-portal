const {
  formatMeasure,
  tankAmountsForSite,
  buildGranularRows,
  buildInventoryMixRows,
  buildQuarantineAndWarnings,
} = require('../services/truck-cards-data');

describe('truck-cards-data service', () => {
  test('never outputs mL for sprays and converts fl oz / % v/v cleanly while keeping mL only for injections', () => {
    expect(formatMeasure(15, 'mL')).not.toMatch(/ml/i);
    expect(formatMeasure(15, 'mL', { allowMl: true })).toBe('15 mL');
    expect(formatMeasure(0.32, 'fl oz')).toMatch(/tsp/);
    expect(formatMeasure(128, 'fl oz')).toMatch(/1 gal/);

    const nis = tankAmountsForSite({ basis: 'pct_tank_volume', defaultRate: 0.25, unit: '% v/v' }, false);
    expect(nis.gal1).toMatch(/0\.32 fl oz/);
    expect(nis.gal4).toBe('1.28 fl oz');
    expect(nis.gal100).toBe('32 fl oz');
  });

  test('hides office-only products (tech_selectable=false) and excludes AzProp from active sheets while surfacing quarantines', () => {
    const activeRows = [
      { id: 1, name: 'Kontos Insecticide/Miticide', epa_reg_number: '101563-130', tech_selectable: false, burn_or_site_warning: 'Non-residential greenhouse only' },
      { id: 2, name: 'AzProp Select', epa_reg_number: '89442-41', tech_selectable: true, inventory_on_hand: 2, inventory_unit: 'qt' },
      { id: 3, name: 'LESCO 10-0-22 50% PolyPlus OPTI45', formulation: 'granular', application_method: 'granular_broadcast', default_rate_per_1000: 4.5, rate_unit: 'lb', net_bag_weight_lb: 50, tech_selectable: true, inventory_on_hand: 10, inventory_unit: 'bags' },
      { id: 4, name: 'Quali-Pro Strobe Pro SC', epa_reg_number: '53883-418', default_rate_per_1000: 3, rate_unit: 'fl oz', tech_selectable: true, inventory_on_hand: 4, inventory_unit: 'qt', label_verified_at: '2026-12-19T00:00:00Z' },
    ];

    const granulars = buildGranularRows(activeRows, { firstUseRule: 'Weigh test first use.' });
    expect(granulars.map((g) => g.name)).toEqual(['LESCO 10-0-22 50% PolyPlus OPTI45']);
    expect(granulars[0].bagWeightLb).toBe(50);

    const mixes = buildInventoryMixRows(activeRows);
    expect(mixes.map((m) => m.name)).toEqual(['Quali-Pro Strobe Pro SC']);

    const warnings = buildQuarantineAndWarnings(activeRows);
    expect(warnings.permanentQuarantines.some((q) => /AzProp Select/i.test(q.name))).toBe(true);
    expect(warnings.officeOnly.map((o) => o.name)).toEqual(['Kontos Insecticide/Miticide']);
  });
});
