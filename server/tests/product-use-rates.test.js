'use strict';

const {
  ACTIVE_SPRAYER_PRESETS,
  formatFieldAmount,
  resolveProductUseSites,
  calculateProductMix,
} = require('../services/product-use-rates');

describe('product-use-rates and All-Inventory Mix Calculator', () => {
  test('never outputs mL for sprays and formats sub-quarter fl oz in teaspoons', () => {
    expect(formatFieldAmount(0.042, 'fl oz')).toBe('1/4 tsp (0.042 fl oz)');
    expect(formatFieldAmount(0.167, 'fl oz')).toBe('1 tsp (0.167 fl oz)');
    expect(formatFieldAmount(0.32, 'fl oz')).toBe('0.32 fl oz');
    expect(formatFieldAmount(128, 'fl oz')).toBe('1 gal (128 fl oz)');
    expect(formatFieldAmount(0.0287, 'oz')).toMatch(/0\.0287 oz \(0\.81 g\)/);
    expect(formatFieldAmount(5, 'ml')).toBe('');
    expect(ACTIVE_SPRAYER_PRESETS.some((p) => /65/.test(p.label))).toBe(false);
  });

  test('preselects service-line site, warns on site switch, and fails closed for dual-use products lacking use_site_rates', () => {
    const taurus = {
      name: 'Taurus SC',
      label_verified_at: '2026-12-19T00:00:00Z',
      use_site_rates: [
        { site: 'pest_003', siteLabel: 'Exterior perimeter (0.03%)', serviceLines: ['pest'], basis: 'per_gallon', rateMin: 0.4, rateMax: 0.4, defaultRate: 0.4, unit: 'fl oz' },
        { site: 'termite_006', siteLabel: 'Termite trench (0.06%)', serviceLines: ['termite'], basis: 'per_gallon', rateMin: 0.8, rateMax: 0.8, defaultRate: 0.8, unit: 'fl oz' },
      ],
    };
    const termiteResolved = resolveProductUseSites(taurus, { serviceLine: 'termite' });
    expect(termiteResolved.defaultSite.site).toBe('termite_006');

    const switched = calculateProductMix({ product: taurus, siteKey: 'termite_006', serviceLine: 'pest', gallons: 4 });
    expect(switched.amount).toBe(3.2);
    expect(switched.warnings.some((w) => /outside this visit's pest service line/i.test(w))).toBe(true);

    const dualUnmapped = {
      name: 'Fusilade II',
      label_verified_at: '2026-12-19T00:00:00Z',
      default_rate_per_1000: 0.5,
      rate_unit: 'fl oz',
      service_lines: ['lawn', 'tree_shrub'],
    };
    expect(resolveProductUseSites(dualUnmapped).sites).toEqual([]);
    expect(resolveProductUseSites(dualUnmapped).rateNote).toMatch(/Multiple use sites/i);
  });

  test('computes pct_tank_volume surfactant math and per_1000 spray carrier math', () => {
    const surfac = {
      name: 'Surf-AC 910 Nonionic Surfactant',
      label_verified_at: '2026-12-19T00:00:00Z',
      use_site_rates: [{ site: 'nis', siteLabel: 'Herbicide NIS', serviceLines: ['lawn'], basis: 'pct_tank_volume', rateMin: 0.25, rateMax: 0.5, defaultRate: 0.25, unit: '% v/v' }],
    };
    const nis4 = calculateProductMix({ product: surfac, gallons: 4 });
    expect(nis4.amount).toBe(1.28);
    expect(nis4.formattedAmount).toBe('1.28 fl oz');

    const strobe = {
      name: 'Quali-Pro Strobe Pro SC',
      label_verified_at: '2026-12-19T00:00:00Z',
      use_site_rates: [{ site: 'spot', siteLabel: 'Handheld spot', serviceLines: ['lawn'], basis: 'per_1000', rateMin: 0.75, rateMax: 3, defaultRate: 3, unit: 'fl oz', carrierGalPer1000: 5 }],
    };
    const spot4 = calculateProductMix({ product: strobe, gallons: 4 });
    expect(spot4.amount).toBe(2.4);
    expect(spot4.coverageSqft).toBe(800);
    const lowCarrier = calculateProductMix({ product: strobe, gallons: 4, carrierGalPer1000: 2 });
    expect(lowCarrier.warnings.some((w) => /at least 5 gal\/1,000/i.test(w))).toBe(true);
  });

  test('enforces Zylam height-only guard and surfaces office-only + burn warnings', () => {
    const zylam = {
      name: 'Zylam Insecticide',
      label_verified_at: '2026-12-19T00:00:00Z',
      use_site_rates: [{ site: 'shrub', siteLabel: 'Shrub drench', serviceLines: ['tree_shrub'], basis: 'per_shrub_ft', rateMin: 0.18, rateMax: 0.4, defaultRate: 0.25, unit: 'fl oz' }],
    };
    expect(calculateProductMix({ product: zylam, dbhIn: 10 }).error).toMatch(/never by trunk diameter/i);
    expect(calculateProductMix({ product: zylam, shrubHeightFt: 8 }).amount).toBe(2);

    const kontos = { name: 'Kontos Insecticide/Miticide', tech_selectable: false, burn_or_site_warning: 'Office only — greenhouse only.' };
    const out = calculateProductMix({ product: kontos });
    expect(out.warnings.some((w) => /Office-only product/i.test(w))).toBe(true);
    expect(out.warnings.some((w) => /greenhouse only/i.test(w))).toBe(true);

    // Granular product with no net_bag_weight_lb returns total lb without crashing
    const granNoBag = {
      name: 'Unweighted Granular Sample',
      label_verified_at: '2026-12-19T00:00:00Z',
      default_rate_per_1000: 3,
      rate_unit: 'lb',
    };
    const granRes = calculateProductMix({ product: granNoBag, sqft: 5000 });
    expect(granRes).toMatchObject({ amount: 15, unit: 'lb', bagWeightLb: null, wholeBags: null, leftoverLb: null });

    // Explicitly requested unknown siteKey must be rejected rather than silently substituting defaultSite
    const badSite = calculateProductMix({ product: zylam, siteKey: 'shrub_typo', shrubHeightFt: 8 });
    expect(badSite.error).toMatch(/Unknown use site "shrub_typo"/i);

    // Custom rate below site.rateMin emits a below-minimum warning
    const lowRate = calculateProductMix({ product: zylam, customRate: 0.1, shrubHeightFt: 8 });
    expect(lowRate.warnings.some((w) => /below the site label minimum/i.test(w))).toBe(true);
  });

  test("another service's rate is never handed back as this visit's", () => {
    const product = { name: 'Test Spray', label_verified_at: '2026-01-01', use_site_rates: [{ site: 'turf', siteLabel: 'Lawn', basis: 'per_1000', unit: 'fl oz', rateMin: 1, rateMax: 2, defaultRate: 1, serviceLines: ['lawn'] }] };
    expect(resolveProductUseSites(product, { serviceLine: 'pest' }).defaultSite).toBeNull();
    expect(calculateProductMix({ product, serviceLine: 'pest', sqft: 1000 })).toMatchObject({ site: null });
    expect(calculateProductMix({ product, serviceLine: 'pest', sqft: 1000 }).amount).toBeUndefined();
    // Asked for by name it still comes back, with a warning.
    expect(calculateProductMix({ product, serviceLine: 'pest', siteKey: 'turf', sqft: 1000 }).warnings.join()).toMatch(/outside this visit's pest service line/);
    for (const serviceLine of ['lawn', null]) expect(resolveProductUseSites(product, { serviceLine }).defaultSite.site).toBe('turf');
  });
});

test('a bait under a pound is in ounces and is never rounded to nothing', () => {
  const [, yard] = require('../config/target-rates')['Extinguish Plus'];
  const amount = (sqft) => calculateProductMix({ product: { name: 'Extinguish Plus', label_verified_at: '2026-12-28', use_site_rates: [yard] }, siteKey: yard.site, sqft }).formattedAmount;
  expect([100, 1000, 43560].map(amount)).toEqual(['0.0544 oz (1.54 g)', '0.55 oz', '1.5 lb']);
});
