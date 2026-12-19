const migration = require('../models/migrations/20261219073000_catalog_use_site_rates_and_working_gaps');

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

describe('20261219073000_catalog_use_site_rates_and_working_gaps static safety invariants', () => {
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

  test('lawn protocol parity (20261208120000 & grass-warnings): Nutra-TECH 6/9 at 1 gal/1k, Atrazine St. Augustine-only, 44-0-0 May, K-Acetate supplemental', () => {
    const nt = PRODUCT_UPDATES.find((p) => p.name.includes('Nutra-TECH T&O Micronutrient'));
    expect(nt.fillNull.use_site_rates).toHaveLength(1);
    expect(nt.fillNull.use_site_rates[0]).toMatchObject({ defaultRate: 6, rateMax: 9, carrierGalPer1000: 1 });

    const atr = PRODUCT_UPDATES.find((p) => p.name === 'Atrazine 4L');
    expect(atr.fillNull.burn_or_site_warning).toMatch(/St\. Augustinegrass only per Waves policy/i);
    expect(atr.fillNull.burn_or_site_warning).not.toMatch(/dormant Bermuda|centipede/i);
    expect(atr.fillNull.use_site_rates[0].site).toBe('turf_st_augustine');
    expect(atr.fillNull.use_site_rates[0].siteLabel).not.toMatch(/centipede/i);

    const p44 = PRODUCT_UPDATES.find((p) => p.name.includes('44-0-0'));
    expect(p44.fillNull.use_site_rates[0].siteLabel).toMatch(/May/i);
    expect(p44.fillNull.use_site_rates[0].note).not.toMatch(/April/i);

    const k20 = PRODUCT_UPDATES.find((p) => p.name.includes('0-0-20 K-Acetate'));
    expect(k20.fillNull.use_site_rates[0].note).toMatch(/not in default Aug\/Sep/i);
  });

  test('multi-site products (Fusilade II, AzaMax, Surf-AC 910, Archer, Tomcat) keep global defaults unset and SUPERthrive uses foliar-safe range', () => {
    for (const prefix of ['Fusilade II', 'General Hydroponics AzaMax', 'Surf-AC 910', 'Syngenta Archer', 'Tomcat Bait Chunx']) {
      const entry = PRODUCT_UPDATES.find((p) => p.name.startsWith(prefix));
      expect(entry).toBeTruthy();
      expect(entry.displayRate).toBeUndefined();
      expect(entry.per1000Rate).toBeUndefined();
      expect(entry.expectNullDisplayRate).toBe(true);
      expect(entry.expectNullPer1000).toBe(true);
    }
    const tomcat = PRODUCT_UPDATES.find((p) => p.name.startsWith('Tomcat Bait Chunx'));
    expect(tomcat.fillNull.use_site_rates.map((r) => r.site)).toEqual(['rodent_mouse_station', 'rodent_rat_station']);
    expect(tomcat.fillNull.use_site_rates[0].defaultRate).toBe(1);

    const merit = PRODUCT_UPDATES.find((p) => p.name === 'Merit 2F');
    const meritTurf = merit.fillNull.use_site_rates.find((r) => r.site === 'turf_insect');
    expect(meritTurf.rateMax * 43.56).toBeLessThanOrEqual(25.6); // <= 1.6 pt/ac/yr annual cap
    expect(merit.fillNull.use_site_rates.map((r) => [r.site, r.basis])).toEqual([
      ['turf_insect', 'per_1000'], ['tree_drench', 'per_dbh_in'], ['shrub_drench', 'per_shrub_ft'],
    ]);

    const superthrive = PRODUCT_UPDATES.find((p) => p.name.startsWith('SUPERthrive'));
    expect(superthrive.forceIf).toEqual({ default_rate: '1.25-5', default_unit: 'ml/gal' });
    expect(superthrive.expectDisplayRate).toEqual({ rate: '0.042-0.083', unit: 'fl_oz/gal' });

    // Surf-AC 910 % v/v conversion parity: 1-2 pt/100 gal = 0.125-0.25% v/v, and pest perimeter parity with protocols.json:1954 (0.0625 fl oz/gal)
    const surfac = PRODUCT_UPDATES.find((p) => p.name.startsWith('Surf-AC 910'));
    const nis = surfac.fillNull.use_site_rates.find((r) => r.site === 'herbicide_nis_pct');
    expect((nis.rateMin / 100) * 100 * 8).toBeCloseTo(1, 5); // 1 pt / 100 gal
    expect((nis.rateMax / 100) * 100 * 8).toBeCloseTo(2, 5); // 2 pt / 100 gal
    const pestNis = surfac.fillNull.use_site_rates.find((r) => r.site === 'insecticide_fungicide_nis');
    const protocols = require('../config/protocols.json');
    const pestSurfLine = JSON.stringify(protocols.pest).match(/"generic":"Surf-AC 910"[^}]*"amount":([0-9.]+)/);
    expect(pestSurfLine).toBeTruthy();
    expect(pestNis.defaultRate).toBe(Number(pestSurfLine[1]));

    // Atticus Sertay conservative per-acre flooring: 0.0286 oz/1k <= 1.25 oz/ac and 0.0573 oz/1k/yr <= 2.50 oz/ac/yr
    const sertay = PRODUCT_UPDATES.find((p) => p.name === 'Atticus Sertay');
    expect(sertay.per1000Rate.defaultRate * 43.56).toBeLessThanOrEqual(1.25);
    expect(sertay.per1000Rate.maxAnnual * 43.56).toBeLessThanOrEqual(2.5);
    expect(sertay.fillNull.use_site_rates[0].rateMax * 43.56).toBeLessThanOrEqual(1.25);

    // Roundup QuikPro SC (EPA 432-1532, liquid fl oz) must be liquid_flowable_sc, not dry
    expect(MIXING_ORDER_BACKFILL['Roundup QuikPro SC']).toBe('liquid_flowable_sc');

    // Multi-use products must not stamp a single global application_method that misclassifies perimeter/drench recaps
    for (const name of ['LESCO Crosscheck Plus', 'Taurus SC', 'Merit 2F', 'Bifen XTS', 'Zylam Insecticide', 'General Hydroponics AzaMax (azadirachtin 1.2%)', 'Surf-AC 910 Nonionic Surfactant']) {
      const row = PRODUCT_UPDATES.find((p) => p.name === name);
      expect(row.fillNull.application_method).toBeUndefined();
    }

    // Fusilade II excludes standalone residential lawn use and never rounds ornamental ceiling above 24 fl oz/ac
    const fus = PRODUCT_UPDATES.find((p) => p.name.startsWith('Fusilade II'));
    expect(fus.fillNull.use_site_rates.map((r) => r.site)).toEqual(['bermuda_removal_tank_mix', 'ornamental_beds']);
    const beds = fus.fillNull.use_site_rates.find((r) => r.site === 'ornamental_beds');
    expect(beds.rateMax * 43.56).toBeLessThanOrEqual(24);
  });

  test('ALOFT LC G converts unspecified formulation to granular with 30 lb bag weight (EPA-guarded, not in name-only map)', () => {
    const aloft = PRODUCT_UPDATES.find((p) => p.name === 'ALOFT LC G INSECTICIDE');
    expect(aloft.forceIf).toEqual({ formulation: 'unspecified' });
    expect(aloft.forceSet).toEqual({ formulation: 'granular' });
    expect(aloft.per1000Rate).toMatchObject({ defaultRate: 2.0, unit: 'lb', maxAnnual: 3.6 });
    expect(aloft.fillNull.net_bag_weight_lb).toBe(30);
    expect(NET_BAG_WEIGHTS_LB['ALOFT LC G INSECTICIDE']).toBeUndefined();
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
    expect(Object.keys(NET_BAG_WEIGHTS_LB).length).toBeGreaterThanOrEqual(42);
    for (const lb of Object.values(NET_BAG_WEIGHTS_LB)) {
      expect(lb).toBeGreaterThan(0);
      expect(lb).toBeLessThanOrEqual(50);
    }
  });
});
