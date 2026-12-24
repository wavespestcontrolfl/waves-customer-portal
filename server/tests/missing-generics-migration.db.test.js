// Migration 20261224060000 on real Postgres. Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('missing generics migration (real PG)', () => {
  const migration = require('../models/migrations/20261224060000_missing_generics');
  const { validateRule, rulesForTargets } = require('../services/service-report/lawn-watering-rule');
  const { calculateProductMix } = require('../services/product-use-rates');
  const { PRODUCTS } = migration;
  const VENDORS = { 'Solutions Pest & Lawn': 3, DoMyOwn: 4, 'Chemical Warehouse': 6, 'Intermountain Turf': 8, 'Keystone Pest Solutions': 9, 'DIY Pest Control': 13 };
  const NAMES = PRODUCTS.map((entry) => entry.row.name);
  const SECOND_NAMES = { 'D-Fense Dust': 'Delta Dust', 'Halo 75WDG Select': 'Sedgehammer Halosulfuron-methyl 75% Post Emergent Soluble Herbicide' };
  let db;
  // The migration loads the inventory routes, which takes longer than one test's limit.
  beforeAll(() => { db = require('../models/db'); require('../routes/admin-inventory'); }, 60000);
  afterAll(async () => { if (db) await db.destroy(); });

  const product = (trx, name) => trx('products_catalog').where({ name }).first();
  const prices = async (trx, name) => trx('vendor_pricing as vp').join('vendors as v', 'v.id', 'vp.vendor_id')
    .where({ product_id: (await product(trx, name)).id }).orderBy('v.code').select('vp.*', 'v.name as vendor', 'v.code');
  const seed = async (trx) => {
    // Migrated databases already hold some of these, with rows that point at them: set them aside, never delete.
    await trx('products_catalog').whereIn('name', [...NAMES, ...PRODUCTS.map((entry) => entry.brand.name)])
      .orWhereIn('epa_reg_number', PRODUCTS.map((entry) => entry.row.epa_reg_number))
      .update({ name: trx.raw("name || ' (set aside)'"), epa_reg_number: null });
    await trx('product_aliases').whereIn('alias_name', NAMES).update({ alias_name: trx.raw("alias_name || ' (set aside)'") });
    await trx('vendors').whereIn('name', [...Object.keys(VENDORS), 'MyPestWarehouse']).update({ name: trx.raw("name || ' (set aside)'"), code: null });
    await trx('vendors').insert(Object.entries(VENDORS).map(([name, code]) => ({ name, code, type: 'online', active: true })));
    await trx('products_catalog').insert(PRODUCTS.map(({ brand }) => ({
      name: brand.name, epa_reg_number: brand.epa, category: 'test', best_price: 500, best_vendor: 'SiteOne', container_size: '1 gal', unit_size_oz: 128,
    })));
    for (const [alias, brand] of Object.entries(SECOND_NAMES)) {
      await trx('product_aliases').insert({ product_id: (await product(trx, brand)).id, alias_name: alias });
    }
  };
  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => { await seed(trx); await work(trx); throw rollback; })).rejects.toBe(rollback);
  };

  test.each([
    ['Torocity Herbicide', 'Keystone Pest Solutions', 149.95],
    ['Azoxy 50WDG Select', 'MyPestWarehouse', 119],
    ['Fludioxonil SC Fungicide', 'Intermountain Turf', 474.25],
    ['Quali-Pro Mefenoxam 2 AQ', 'Intermountain Turf', 408.75],
    ['Bifenamite 2SC', 'Keystone Pest Solutions', 169.95],
    ['Quali-Pro T/I 2.5 G', 'Solutions Pest & Lawn', 108],
    // Cheapest once delivery is counted: the lower stickers ship at extra cost.
    ['D-Fense Dust', 'DIY Pest Control', 18.99],
    ['Halo 75WDG Select', 'DoMyOwn', 65.13],
  ])('%s is added, internal only, best price at %s', (name, vendor, price) => rolledBack(async (trx) => {
    await migration.up(trx);
    const row = await product(trx, name);
    expect(row).toMatchObject({
      best_vendor: vendor, best_price_status: 'current', needs_pricing: false, active: true, tech_selectable: true, restricted_use: false, bid_list: false,
      customer_visibility: 'internal_only', content_status: 'draft', approved_for_public_page: false, approved_for_service_report: false, approved_for_estimate_packet: false,
    });
    expect(Number(row.best_price)).toBeCloseTo(price, 2);
    const { row: spec, prices: listed } = PRODUCTS.find((entry) => entry.row.name === name);
    expect(row).toMatchObject({ epa_reg_number: spec.epa_reg_number, signal_word: spec.signal_word, label_url: spec.label_url, sds_url: spec.sds_url, service_lines: spec.service_lines });
    expect(row.post_application_watering).toEqual(spec.post_application_watering ?? null);
    const saved = await prices(trx, name);
    expect(saved.map((p) => [p.code, Number(p.price), p.vendor_product_url]).sort()).toEqual(listed.map((p) => [p.vendorCode, p.price, p.url]).sort());
    // Only a shipping cost the seller states is stored.
    for (const p of saved) expect(p.shipping_cost).toBe(listed.find((l) => l.vendorCode === p.code).free ? '0.00' : null);
    expect(await trx('price_history').where({ product_id: row.id })).toHaveLength(listed.length);
  }));

  test('no brand price moves; each brand shares the yearly-limit group of its generic', () => rolledBack(async (trx) => {
    await trx('products_catalog').where({ name: 'Medallion SC' }).update({ active_ingredient_cap_group: 'office choice' });
    await migration.up(trx);
    for (const { brand, cap, row } of PRODUCTS) {
      const saved = await product(trx, brand.name);
      expect(saved).toMatchObject({ best_price: '500.00', best_vendor: 'SiteOne', epa_reg_number: brand.epa });
      expect(saved.active_ingredient_cap_group).toBe(brand.name === 'Medallion SC' ? 'office choice' : cap ?? null);
      expect((await product(trx, row.name)).active_ingredient_cap_group).toBe(cap ?? null);
    }
  }));

  test('the two second names move from the brand to the new row, with the old owner in the audit log', () => rolledBack(async (trx) => {
    await migration.up(trx);
    for (const [name, brand] of Object.entries(SECOND_NAMES)) {
      const { id } = await product(trx, name);
      const aliases = await trx('product_aliases').where({ alias_name: name });
      expect(aliases).toEqual([expect.objectContaining({ product_id: id })]);
      const event = await trx('audit_log').where({ action: 'migration:20261224060000:second_name_moved', resource_id: String(aliases[0].id) }).first();
      expect(event.metadata).toMatchObject({ before: (await product(trx, brand)).id, after: id });
    }
  }));

  test('a product the office already added is left alone, under its name or its EPA number', () => rolledBack(async (trx) => {
    await trx('products_catalog').insert([{ name: 'halo 75wdg select', category: 'herbicide' }, { name: 'Office Torocity', category: 'herbicide', epa_reg_number: '91234-75' }]);
    await migration.up(trx);
    expect(await product(trx, 'Halo 75WDG Select')).toBeUndefined();
    expect(await product(trx, 'Torocity Herbicide')).toBeUndefined();
    const brand = await product(trx, SECOND_NAMES['Halo 75WDG Select']);
    expect(await trx('product_aliases').where({ alias_name: 'Halo 75WDG Select' })).toEqual([expect.objectContaining({ product_id: brand.id })]);
  }));

  test('a second run changes nothing', () => rolledBack(async (trx) => {
    const counts = async () => Promise.all(['products_catalog', 'vendor_pricing', 'price_history', 'vendors', 'audit_log'].map(async (t) => Number((await trx(t).count('* as n').first()).n)));
    await migration.up(trx);
    const before = await counts();
    await migration.up(trx);
    expect(await counts()).toEqual(before);
  }));

  test('a vendor code held by someone else stops the migration', () => rolledBack(async (trx) => {
    await trx('vendors').where({ code: 28 }).update({ code: null });
    await trx('vendors').insert({ name: 'Someone Else', type: 'online', code: 28 });
    await expect(migration.up(trx)).rejects.toThrow('already holds code 28');
  }));

  test('the mix calculator gives each product amounts its label allows', () => {
    const mix = (name, inputs) => calculateProductMix({ product: PRODUCTS.find((entry) => entry.row.name === name).row, ...inputs });
    // Bed and structural products never work from the lawn or a spreader.
    expect(mix('Quali-Pro T/I 2.5 G', { serviceLine: 'tree_shrub', bedSqft: 400 })).toMatchObject({ amount: 0.92, unit: 'lb', bedSqft: 400 });
    const dust = mix('D-Fense Dust', { serviceLine: 'pest', sqft: 10000 });
    expect(dust).toMatchObject({ direct: true, amount: 0, warnings: expect.not.arrayContaining([expect.stringMatching(/maximum|minimum/)]) });
    expect(dust.spreader).toBeUndefined();
    // Both labels allow 1 gallon of water per 1,000 sq ft.
    for (const name of ['Quali-Pro Mefenoxam 2 AQ', 'Halo 75WDG Select']) {
      expect(mix(name, { serviceLine: 'lawn', sqft: 1000, carrierGalPer1000: 1 }).warnings.filter((warning) => /gal/.test(warning))).toEqual([]);
    }
    expect(mix('Fludioxonil SC Fungicide', { serviceLine: 'lawn', sqft: 1000 }).warnings).toContainEqual(expect.stringContaining('75 ft'));
    expect(mix('Bifenamite 2SC', { serviceLine: 'tree_shrub', gallons: 4 })).toMatchObject({ amount: 0.16, unit: 'fl oz' });
  });

  test('a disease with its own label rate opens at that rate, and new seed gets its own watering rule', () => {
    const row = (name) => PRODUCTS.find((entry) => entry.row.name === name).row;
    const amount = (name, siteKey) => calculateProductMix({ product: row(name), siteKey, serviceLine: 'lawn', sqft: 1000 }).amount;
    expect([amount('Azoxy 50WDG Select', 'turf_disease'), amount('Azoxy 50WDG Select', 'turf_high_rate')]).toEqual([0.2, 0.4]);
    expect([amount('Fludioxonil SC Fungicide', 'turf_leaf_disease'), amount('Fludioxonil SC Fungicide', 'turf_summer_patch')]).toEqual([1, 2]);
    expect([amount('Fludioxonil SC Fungicide', 'turf_brown_patch_7d'), amount('Fludioxonil SC Fungicide', 'turf_brown_patch_14d')]).toEqual([1, 2]);
    const mefenoxam = row('Quali-Pro Mefenoxam 2 AQ');
    const modes = (targets) => rulesForTargets(mefenoxam.post_application_watering, targets, { labelTargets: mefenoxam.target_pests }).map((rule) => rule.mode);
    expect(modes(mefenoxam.target_pests.slice(0, 3))).toEqual(['hold']);
    expect(modes(['Pythium blight'])).toEqual(['hold']);
    expect(modes(['Pythium blight (newly seeded)'])).toEqual(['water_in']);
    expect(modes(['Pythium damping-off'])).toEqual(['water_in']);
  });

  test('label facts fit together: rates in range, watering rules valid, audit names short enough', () => {
    for (const { row } of PRODUCTS) {
      const [min, usual, max] = ['min_label_rate_per_1000', 'default_rate_per_1000', 'max_label_rate_per_1000'].map((key) => row[key]);
      if (usual != null) expect((min ?? usual) <= usual && usual <= max).toBe(true);
      if (row.post_application_watering) expect(validateRule(row.post_application_watering)).toMatchObject({ valid: true });
      // The completion form reads default_unit before rate_unit, so the two must agree; a per-gallon product carries its band in default_rate.
      const [band] = row.use_site_rates || [];
      if (row.default_rate_per_1000 != null) expect([undefined, row.rate_unit]).toContain(row.default_unit);
      else if (row.name === 'Torocity Herbicide') expect(row.default_rate).toBeUndefined(); // home lawns: spot sprays only, never a rate offered for the whole lawn
      else expect([row.default_rate, row.default_unit]).toEqual([`${band.rateMin}-${band.rateMax}`, `${band.unit.replace(' ', '_')}/gal`]);
      // Bed and shrub products never start on a lawn visit, where the amount would come from the whole lawn.
      for (const site of row.use_site_rates || []) if (/^ornamental/.test(site.site)) expect(row.service_lines).toEqual(['tree_shrub']);
      for (const site of row.use_site_rates || []) expect(site.rateMin <= site.defaultRate && site.defaultRate <= site.rateMax).toBe(true);
    }
    // The job card cuts PPE at 120 characters.
    for (const { row } of PRODUCTS) expect(row.ppe_text.length).toBeLessThanOrEqual(118);
    expect('migration:20261224060000:second_name_moved'.length).toBeLessThanOrEqual(96);
  });
});
