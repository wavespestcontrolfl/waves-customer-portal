const {
  formatMeasure,
  tankAmountsForSite,
  buildLawnCalendar,
  extractProgramMixRows,
  buildTreeShrubGuide,
  buildGranularRows,
  buildInventoryMixRows,
  buildQuarantineAndWarnings,
} = require('../services/truck-cards-data');
const fs = require('fs');
const path = require('path');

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

  test('withholds tank doses when per_1000 carrier volume is unknown instead of guessing 2 gal/1k', () => {
    const unknownCarrier = tankAmountsForSite({ basis: 'per_1000', defaultRate: 3, unit: 'fl oz', carrierGalPer1000: null }, false);
    expect(unknownCarrier.gal1).toMatch(/verify carrier/i);
    expect(unknownCarrier.gal4).toBe('—');
    expect(unknownCarrier.gal100).toBe('—');

    const known5Gal = tankAmountsForSite({ basis: 'per_1000', defaultRate: 3, unit: 'fl oz', carrierGalPer1000: 5 }, false);
    expect(known5Gal.gal1).toBe('0.6 fl oz');
    expect(known5Gal.gal4).toBe('2.4 fl oz');
  });

  test('preserves all tree & shrub limits, returns sprayVolume alongside limit, strips legacy prices, and filters active mix rules', () => {
    const guide = buildTreeShrubGuide();
    const f13 = guide.products.find((p) => /13-0-13/i.test(p.name));
    expect(f13.limitsList.length).toBeGreaterThanOrEqual(3);
    expect(f13.limits).toMatch(/June|September|blackout/i);

    const pest = extractProgramMixRows('pest', 'Pest');
    const navigator = pest.find((r) => /Navigator/i.test(r.product));
    expect(navigator.sprayVolume).toMatch(/160 linear ft/i);
    expect(navigator.limit).toMatch(/year/i);

    const termite = extractProgramMixRows('termite', 'Termite');
    const termidor = termite.find((r) => /Termidor/i.test(r.product));
    expect(termidor.gal100).toBe('78 fl oz');

    const mainspring = guide.products.find((p) => /Mainspring/i.test(p.name));
    expect(mainspring.rates.length).toBeGreaterThan(0);
    expect(mainspring.summary).toBeTruthy();

    const origGate = process.env.GATE_LAWN_V13;
    process.env.GATE_LAWN_V13 = 'false';
    try {
      const legacyCal = buildLawnCalendar();
      expect(JSON.stringify(legacyCal)).not.toMatch(/\$\d/);
    } finally {
      if (origGate === undefined) delete process.env.GATE_LAWN_V13;
      else process.env.GATE_LAWN_V13 = origGate;
    }

    const src = fs.readFileSync(path.join(__dirname, '../services/truck-cards-data.js'), 'utf8');
    expect(src).toMatch(/\.where\('r\.active',\s*true\)/);

    const dryAndLegacy = [
      { id: 20, name: 'Advion Insect Granule', formulation: 'granular bait', default_rate_per_1000: 3, rate_unit: 'lb', tech_selectable: true },
      { id: 21, name: 'Bloom City Clean Kelp', default_rate: '5-10', default_unit: 'ml/gal', tech_selectable: true },
    ];
    expect(buildGranularRows(dryAndLegacy, { firstUseRule: 'Weigh test.' }).map((g) => g.name)).toEqual(['Advion Insect Granule']);
    const legacyMix = buildInventoryMixRows(dryAndLegacy);
    expect(legacyMix.map((m) => m.name)).toEqual(['Bloom City Clean Kelp']);
    expect(legacyMix[0].tank.gal1).not.toMatch(/\bml\b/i);
    expect(legacyMix[0].tank.gal1).toMatch(/tsp.*\/gal/i);
  });
});
