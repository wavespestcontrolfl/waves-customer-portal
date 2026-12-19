const migration = require('../models/migrations/20261219071000_catalog_use_site_rates_and_working_gaps');

const {
  ACTION_PREFIX,
  VALID_MIX_ORDER,
  PRODUCT_UPDATES,
  NON_RESIDENTIAL_RULES,
  DEFERRED_DEC_HERBICIDE_WARNINGS,
  MIXING_ORDER_BACKFILL,
  NET_BAG_WEIGHTS_LB,
  MIX_RULES_SEED,
} = migration._CONSTANTS;

const VALID_BASES = new Set([
  'per_gallon', 'per_1000', 'pct_tank_volume', 'per_100_bed', 'per_dbh_in', 'per_shrub_ft', 'direct',
]);

describe('20261219071000_catalog_use_site_rates_and_working_gaps static safety invariants', () => {
  test('every audit_log action string fits within varchar(96)', () => {
    for (const step of ['force', 'rate_pair', 'rate_1k', 'fill', 'verify', 'mix_ord', 'bag_wt', 'nonres_warn', 'hide_nonres', 'burn_warn', 'mix_rule']) {
      expect(`${ACTION_PREFIX}:${step}`.length).toBeLessThanOrEqual(96);
    }
  });

  test('every ppe_text fits <= 118 chars and every mixing_order_category matches DB CHECK', () => {
    for (const entry of PRODUCT_UPDATES) {
      const ppe = entry.fillNull?.ppe_text;
      if (ppe) expect(ppe.length).toBeLessThanOrEqual(118);
      const moc = entry.fillNull?.mixing_order_category;
      if (moc) expect(VALID_MIX_ORDER.has(moc)).toBe(true);
    }
    for (const [name, moc] of Object.entries(MIXING_ORDER_BACKFILL)) {
      expect(name.length).toBeGreaterThan(0);
      expect(VALID_MIX_ORDER.has(moc)).toBe(true);
    }
  });

  test('every use_site_rates row has a site label, valid basis, non-empty serviceLines, and zero mL units for sprays', () => {
    let totalSites = 0;
    for (const entry of PRODUCT_UPDATES) {
      const sites = entry.fillNull?.use_site_rates;
      if (!sites) continue;
      expect(Array.isArray(sites)).toBe(true);
      expect(sites.length).toBeGreaterThan(0);
      for (const site of sites) {
        totalSites += 1;
        expect(site.site).toBeTruthy();
        expect(site.siteLabel).toBeTruthy();
        expect(Array.isArray(site.serviceLines) && site.serviceLines.length > 0).toBe(true);
        expect(VALID_BASES.has(site.basis)).toBe(true);
        expect(String(site.unit || '').toLowerCase()).not.toMatch(/\bml\b|milliliter/);
      }
    }
    expect(totalSites).toBeGreaterThanOrEqual(30);
  });

  test('lawn protocol parity (20261208120000): Nutra-TECH max <= 9 (default 6), 44-0-0 is May, K-Acetate is not default Aug/Sep', () => {
    const nt = PRODUCT_UPDATES.find((p) => p.name.includes('Nutra-TECH T&O Micronutrient'));
    expect(nt.fillNull.use_site_rates).toHaveLength(1);
    expect(nt.fillNull.use_site_rates[0].defaultRate).toBe(6);
    expect(nt.fillNull.use_site_rates[0].rateMax).toBeLessThanOrEqual(9);

    const p44 = PRODUCT_UPDATES.find((p) => p.name.includes('44-0-0'));
    expect(p44.fillNull.use_site_rates[0].siteLabel).toMatch(/May/i);
    expect(p44.fillNull.use_site_rates[0].note).not.toMatch(/April/i);

    const k20 = PRODUCT_UPDATES.find((p) => p.name.includes('0-0-20 K-Acetate'));
    expect(k20.fillNull.use_site_rates[0].note).toMatch(/not in default Aug\/Sep/i);
  });

  test('Fusilade II keeps bare default_rate_per_1000 unset and SUPERthrive guards exact legacy rate+unit before converting', () => {
    const fusilade = PRODUCT_UPDATES.find((p) => p.name.startsWith('Fusilade II'));
    expect(fusilade).toBeTruthy();
    expect(fusilade.per1000Rate).toBeUndefined();
    expect(fusilade.fillNull.default_rate_per_1000).toBeUndefined();
    expect(fusilade.fillNull.use_site_rates.map((r) => r.site)).toEqual([
      'bermuda_removal_tank_mix', 'ornamental_beds', 'zoysia_alone',
    ]);

    const superthrive = PRODUCT_UPDATES.find((p) => p.name.startsWith('SUPERthrive'));
    expect(superthrive.forceIf).toEqual({ default_rate: '1.25-5', default_unit: 'ml/gal' });
    expect(superthrive.forceSet.default_unit).toBe('fl_oz/gal');
  });

  test('ALOFT LC G converts unspecified formulation to granular with 30 lb bag weight and atomic per-1k rate', () => {
    const aloft = PRODUCT_UPDATES.find((p) => p.name === 'ALOFT LC G INSECTICIDE');
    expect(aloft.forceIf).toEqual({ formulation: 'unspecified' });
    expect(aloft.forceSet).toEqual({ formulation: 'granular' });
    expect(aloft.per1000Rate).toMatchObject({ defaultRate: 2.0, unit: 'lb', maxAnnual: 3.6 });
    expect(NET_BAG_WEIGHTS_LB['ALOFT LC G INSECTICIDE']).toBe(30);
  });

  test('non-residential rules hide Kontos and Talus 70 DF while keeping LESCO Manicure 6FL warned only', () => {
    const byName = Object.fromEntries(NON_RESIDENTIAL_RULES.map((r) => [r.name, r]));
    expect(byName['Kontos Insecticide/Miticide'].hideFromTech).toBe(true);
    expect(byName['Talus 70 DF IGR'].hideFromTech).toBe(true);
    expect(byName['LESCO Manicure 6FL Contact Fungicide'].hideFromTech).toBe(false);
    expect(byName['LESCO Manicure 6FL Contact Fungicide'].warning).toMatch(/prohibits use on home lawns/i);
  });

  test('all 14 zero-stock Dec herbicides carry burn/site warnings and are never marked label_verified_at', () => {
    expect(DEFERRED_DEC_HERBICIDE_WARNINGS).toHaveLength(14);
    const verifiedNames = new Set(PRODUCT_UPDATES.filter((p) => p.verify).map((p) => p.name));
    for (const [name, warning] of DEFERRED_DEC_HERBICIDE_WARNINGS) {
      expect(warning.length).toBeGreaterThan(30);
      expect(verifiedNames.has(name)).toBe(false);
    }
  });

  test('Atticus Sertay, Certainty, and Celsius + Surf-AC 910 mix rules are explicit NIS-only cautions within 200 chars', () => {
    expect(MIX_RULES_SEED).toHaveLength(5);
    expect(MIX_RULES_SEED.some((r) => r.a === 'Celsius WG' && r.b === 'Surf-AC 910 Nonionic Surfactant')).toBe(true);
    for (const rule of MIX_RULES_SEED) {
      expect(rule.verdict).toBe('caution');
      expect(rule.reason.length).toBeLessThanOrEqual(200);
      expect(rule.a).not.toBe(rule.b);
    }
  });

  test('every net_bag_weight_lb entry is a positive number (3 to 50 lb)', () => {
    expect(Object.keys(NET_BAG_WEIGHTS_LB).length).toBeGreaterThanOrEqual(45);
    for (const lb of Object.values(NET_BAG_WEIGHTS_LB)) {
      expect(lb).toBeGreaterThan(0);
      expect(lb).toBeLessThanOrEqual(50);
    }
  });
});
