// Migration 20261224142700 on real Postgres. Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

// Eight products with their prices run on every up(), which can pass the usual five seconds on a busy machine.
jest.setTimeout(30000);

(SKIP ? describe.skip : describe)('generics get their own rows (real PG)', () => {
  const migration = require('../models/migrations/20261224142700_generics_own_rows');
  const { validateRule, rulesForTargets } = require('../services/service-report/lawn-watering-rule');
  const { calculateProductMix, resolveProductUseSites } = require('../services/product-use-rates');
  const { etDateString } = require('../utils/datetime-et');
  const { PRODUCTS } = migration;
  const VENDORS = { SiteOne: 1, Amazon: 2, 'Solutions Pest & Lawn': 3, DoMyOwn: 4, 'Chemical Warehouse': 6, 'Intermountain Turf': 8, 'DIY Pest Control': 13 };
  const BRANDS = PRODUCTS.flatMap(({ brand, alsoOn = [] }) => [brand, ...alsoOn.map((name) => ({ name }))]);
  const NAMES = PRODUCTS.flatMap((entry) => entry.names);
  let db;
  // The migration loads the inventory routes, which takes longer than one test's limit.
  beforeAll(() => { db = require('../models/db'); require('../routes/admin-inventory'); }, 60000);
  afterAll(async () => { if (db) await db.destroy(); });

  const product = (trx, name) => trx('products_catalog').where({ name }).first();
  const seed = async (trx) => {
    // Migrated databases already hold some of these, with rows that point at them: set them aside, never delete.
    await trx('products_catalog').whereIn('name', [...BRANDS.map((b) => b.name), ...PRODUCTS.map((entry) => entry.row.name)])
      .orWhereIn('epa_reg_number', PRODUCTS.map((entry) => entry.row.epa_reg_number))
      .update({ name: trx.raw("name || ' (set aside)'"), epa_reg_number: null });
    await trx('product_aliases').whereIn('alias_name', [...NAMES, 'Imidacloprid 2F Select']).update({ alias_name: trx.raw("alias_name || ' (set aside)'") });
    await trx('vendors').whereIn('name', Object.keys(VENDORS)).orWhereIn('code', Object.values(VENDORS)).update({ name: trx.raw("name || ' (set aside)'"), code: null });
    await trx('vendors').insert(Object.entries(VENDORS).map(([name, code]) => ({ name, code, type: 'online', active: true })));
    await trx('products_catalog').insert(BRANDS.map(({ name, epa }) => ({
      name, epa_reg_number: epa || null, category: 'test', best_price: 500, best_vendor: 'SiteOne', container_size: '1 gal', unit_size_oz: 128,
      active_ingredient_cap_group: name === 'Merit 2F' ? 'imidacloprid_2f' : null,
    })));
    for (const { brand, names } of PRODUCTS) {
      const { id } = await product(trx, brand.name);
      await trx('product_aliases').insert(names.map((alias_name) => ({ product_id: id, alias_name })));
    }
    // Another maker's generic stays where it is.
    await trx('product_aliases').insert({ product_id: (await product(trx, 'Merit 2F')).id, alias_name: 'Imidacloprid 2F Select' });
    await trx('approved_product_generics').whereIn('generic_name', NAMES).update({ generic_product_id: null, active: true });
  };
  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => { await seed(trx); await work(trx); throw rollback; })).rejects.toBe(rollback);
  };

  test.each([
    ['Asenra Insecticide', 'SiteOne', 612.79],
    ['Defiance IGR', 'Intermountain Turf', 230.67],
    ['LESCO Bandit 2F', 'SiteOne', 49.53],
    ['Sulfentrazone 4SC Select', 'Intermountain Turf', 125.31],
    ['Quali-Pro Prodiamine 4L', 'Solutions Pest & Lawn', 196],
    ['Quali-Pro Abamectin 0.15 EC', 'Intermountain Turf', 66.94],
    ['Quali-Pro Myclobutanil 20EW T&O', 'Solutions Pest & Lawn', 140.24],
    ['Vendra II Herbicide', 'DoMyOwn', 84.98],
    ['JT Eaton Bait Block 2G', 'SiteOne', 95.19],
  ])('%s is added, internal only, best price at %s', (name, vendor, price) => rolledBack(async (trx) => {
    await migration.up(trx);
    const { row: spec, prices: listed, names } = PRODUCTS.find((entry) => entry.row.name === name);
    const row = await product(trx, name);
    expect(row).toMatchObject({
      best_vendor: vendor, needs_pricing: false, active: true, tech_selectable: true, restricted_use: false, bid_list: false,
      customer_visibility: 'internal_only', content_status: 'draft', approved_for_public_page: false, approved_for_service_report: false, approved_for_estimate_packet: false,
      epa_reg_number: spec.epa_reg_number, signal_word: spec.signal_word, label_url: spec.label_url, sds_url: spec.sds_url, service_lines: spec.service_lines,
    });
    expect(Number(row.best_price)).toBeCloseTo(price, 2);
    expect(row.post_application_watering).toEqual(spec.post_application_watering ?? null);
    const saved = await trx('vendor_pricing as vp').join('vendors as v', 'v.id', 'vp.vendor_id').where({ product_id: row.id }).select('vp.*', 'v.code');
    expect(saved.map((p) => [p.code, Number(p.price), p.vendor_product_url]).sort()).toEqual(listed.map((p) => [p.vendorCode, p.price, p.url]).sort());
    // The day the seller's page was read, never the day this ran.
    for (const p of saved) expect(etDateString(p.last_checked_at)).toBe(listed.find((l) => l.vendorCode === p.code).checked || '2026-12-23');
    for (const p of saved) expect(p.shipping_cost).toBe(listed.find((l) => l.vendorCode === p.code).free ? '0.00' : null);
    // Its names, and no one else's, now land on it.
    const aliases = await trx('product_aliases').where({ product_id: row.id }).pluck('alias_name');
    expect(aliases.sort()).toEqual([...names].sort());
  }));

  test('no brand price moves, the brand shares the yearly-limit group, and other second names stay', () => rolledBack(async (trx) => {
    await migration.up(trx);
    for (const { brand, alsoOn = [], cap, row } of PRODUCTS) {
      for (const name of [brand.name, ...alsoOn]) {
        expect(await product(trx, name)).toMatchObject({ best_price: '500.00', best_vendor: 'SiteOne', active_ingredient_cap_group: cap ?? null });
      }
      expect((await product(trx, row.name)).active_ingredient_cap_group).toBe(cap ?? null);
    }
    const merit = await product(trx, 'Merit 2F');
    expect(await trx('product_aliases').where({ product_id: merit.id }).pluck('alias_name')).toEqual(['Imidacloprid 2F Select']);
    const prodiamine = await product(trx, 'Quali-Pro Prodiamine 4L');
    expect(await trx('product_limits').where({ product_id: prodiamine.id })).toEqual([expect.objectContaining({
      match_type: 'active_ingredient', match_value: 'prodiamine', limit_type: 'annual_max_rate', limit_value: '1.1000', limit_unit: 'fl oz/1000sf/year', severity: 'hard_block',
    })]);
    expect(await trx('audit_log').where({ action: 'migration:20261224142700:second_name_moved' })).toHaveLength(NAMES.length);
  }));

  test('the Price Match list points at the new products, and what is all right to buy does not change', () => rolledBack(async (trx) => {
    const pairs = () => trx('approved_product_generics as g').leftJoin('products_catalog as p', 'p.id', 'g.generic_product_id').orderBy('g.id').select('g.*', 'p.name as linked');
    if (!await trx('products_catalog').where({ name: 'Navigator SC' }).first('id')) await trx('products_catalog').insert({ name: 'Navigator SC', category: 'termiticide', epa_reg_number: '93182-23' });
    await trx('approved_product_generics').where({ generic_name: 'Navigator SC' }).update({ generic_product_id: null });
    const before = await pairs();
    await migration.up(trx);
    const after = await pairs();
    for (const { row, names } of PRODUCTS) {
      const own = after.filter((pair) => names.includes(pair.generic_name));
      expect(own.length).toBeGreaterThan(0);
      for (const pair of own) expect(pair.linked).toBe(row.name);
    }
    expect(after.filter((pair) => pair.generic_name === 'Navigator SC').map((pair) => pair.linked)).toEqual(['Navigator SC']);
    const rest = (rows) => rows.map(({ generic_product_id: _id, linked: _linked, updated_at: _at, ...pair }) => pair);
    // Vendra II is for beds only, so it is no longer a swap for Fusilade II.
    expect(before.filter((pair) => pair.generic_name === 'Atticus Vendra II').map((pair) => pair.active)).toEqual([true]);
    expect(rest(after)).toEqual(rest(before).map((pair) => (pair.generic_name === 'Atticus Vendra II' ? { ...pair, active: false } : pair)));
    const others = (rows) => rows.filter((pair) => ![...NAMES, 'Navigator SC'].includes(pair.generic_name)).map((pair) => pair.linked);
    expect(others(after)).toEqual(others(before));
  }));

  test('a product the office already added is left alone, and a second run changes nothing', () => rolledBack(async (trx) => {
    await trx('products_catalog').insert([{ name: 'defiance igr', category: 'igr' }, { name: 'Office Bandit', category: 'insecticide', epa_reg_number: '432-1312' }, { name: 'Office Vendra', category: 'herbicide', epa_reg_number: '91234-309' }]);
    const counts = async () => Promise.all(['products_catalog', 'vendor_pricing', 'price_history', 'product_limits', 'audit_log'].map(async (t) => Number((await trx(t).count('* as n').first()).n)));
    await migration.up(trx);
    expect(await product(trx, 'Defiance IGR')).toBeUndefined();
    expect(await product(trx, 'LESCO Bandit 2F')).toBeUndefined();
    // The office's own Vendra row stays, and it still stops being a swap for Fusilade II.
    expect(await product(trx, 'Vendra II Herbicide')).toBeUndefined();
    expect(await trx('approved_product_generics').where({ generic_name: 'Atticus Vendra II' }).pluck('active')).toEqual([false]);
    const merit = await product(trx, 'Merit 2F');
    expect(await trx('product_aliases').where({ product_id: merit.id })).toHaveLength(4);
    const before = await counts();
    await migration.up(trx);
    expect(await counts()).toEqual(before);
  }));

  test('the mix calculator gives each product amounts its label allows', () => {
    const mix = (name, inputs) => calculateProductMix({ product: PRODUCTS.find((entry) => entry.row.name === name).row, ...inputs });
    expect(mix('Asenra Insecticide', { serviceLine: 'lawn', siteKey: 'turf_caterpillars', sqft: 10000 })).toMatchObject({ amount: 0.5, unit: 'fl oz' });
    expect(mix('Asenra Insecticide', { serviceLine: 'lawn', siteKey: 'turf_grubs', sqft: 10000 })).toMatchObject({ amount: 1.84 });
    expect(mix('LESCO Bandit 2F', { serviceLine: 'lawn', siteKey: 'turf_grubs', sqft: 10000 })).toMatchObject({ amount: 4.6 });
    expect(PRODUCTS.find((entry) => entry.row.name === 'LESCO Bandit 2F').row.target_pests.join()).not.toMatch(/mole cricket|chinch/i);
    // Rats and mice take different amounts, so the bait opens with none.
    expect(PRODUCTS.find((entry) => entry.row.name === 'JT Eaton Bait Block 2G').row.default_rate).toBeUndefined();
    // A whole acre stays inside the 25.6 fl oz a year.
    expect(mix('LESCO Bandit 2F', { serviceLine: 'lawn', siteKey: 'turf_mole_crickets', sqft: 43560 }).amount).toBeLessThanOrEqual(25.6);
    expect(mix('LESCO Bandit 2F', { serviceLine: 'tree_shrub', siteKey: 'tree_drench', dbhIn: 10 })).toMatchObject({ amount: 1 });
    expect(mix('LESCO Bandit 2F', { serviceLine: 'tree_shrub', siteKey: 'shrub_drench', shrubHeightFt: 4 })).toMatchObject({ amount: 0.4 });
    expect(resolveProductUseSites({ ...PRODUCTS.find((entry) => entry.row.name === 'Quali-Pro Abamectin 0.15 EC').row, label_verified_at: '2026-12-23' }, { serviceLine: 'tree_shrub' }).sites).toEqual([]);
    // Vendra II: a bed amount. A lawn visit gets no amount; the bed rate picked on purpose comes with a warning.
    const vendra = { ...PRODUCTS.find((entry) => entry.row.name === 'Vendra II Herbicide').row, label_verified_at: '2026-12-23' };
    expect(mix('Vendra II Herbicide', { serviceLine: 'tree_shrub', siteKey: 'ornamental_beds', sqft: 2000 })).toMatchObject({ amount: 0.9, unit: 'fl oz' });
    expect(resolveProductUseSites(vendra, { serviceLine: 'lawn' }).sites.map((s) => [s.site, s.matchesServiceLine])).toEqual([['ornamental_beds', false]]);
    const onLawn = mix('Vendra II Herbicide', { serviceLine: 'lawn', sqft: 2000 });
    expect(onLawn).toMatchObject({ site: null, rateNote: expect.stringMatching(/No rate on file for this kind of visit/) });
    expect(onLawn.amount).toBeUndefined();
    expect(mix('Vendra II Herbicide', { serviceLine: 'lawn', siteKey: 'ornamental_beds', sqft: 2000 }).warnings.join(' ')).toMatch(/never a lawn[\s\S]*outside this visit's lawn service line/);
    expect(vendra.default_rate_per_1000).toBeUndefined();
    expect(mix('Defiance IGR', { serviceLine: 'tree_shrub', gallons: 10 })).toMatchObject({ amount: 0.6, unit: 'fl oz' });
    expect(mix('Quali-Pro Prodiamine 4L', { serviceLine: 'lawn', sqft: 5000 })).toMatchObject({ amount: 2.5 });
    expect(mix('Quali-Pro Myclobutanil 20EW T&O', { serviceLine: 'lawn', siteKey: 'turf_disease', sqft: 1000 })).toMatchObject({ amount: 1.2 });
  });

  test('label facts fit together: rates in range, watering rules valid, one watering rule for the opening targets', () => {
    // An acre at either end of a range stays inside the acre figures its label gives.
    const acre = (name, siteKey) => { const s = PRODUCTS.find((entry) => entry.row.name === name).row.use_site_rates.find((r) => r.site === siteKey); return [s.rateMin * 43.56, s.rateMax * 43.56]; };
    for (const [name, siteKey, low, high] of [['Asenra Insecticide', 'turf_grubs', 8, 16], ['Asenra Insecticide', 'turf_caterpillars', 2, 4], ['Sulfentrazone 4SC Select', 'turf_sedge_spot', 8, 12], ['Vendra II Herbicide', 'ornamental_beds', 16, 24]]) {
      expect(acre(name, siteKey)[0]).toBeGreaterThanOrEqual(low);
      expect(acre(name, siteKey)[1]).toBeLessThanOrEqual(high);
    }
    for (const { row } of PRODUCTS) {
      const [min, usual, max] = ['min_label_rate_per_1000', 'default_rate_per_1000', 'max_label_rate_per_1000'].map((key) => row[key]);
      if (usual != null) expect(min <= usual && usual <= max).toBe(true);
      for (const site of row.use_site_rates || []) {
        expect(site.rateMin <= site.defaultRate && site.defaultRate <= site.rateMax).toBe(true);
        // Bed and shrub products never start on a lawn visit, where the amount would come from the whole lawn.
        if (/^ornamental/.test(site.site)) expect(row.service_lines).toEqual(['tree_shrub']);
      }
      if (row.post_application_watering) expect(validateRule(row.post_application_watering)).toMatchObject({ valid: true });
      // The job card cuts PPE at 120 characters.
      expect(row.ppe_text.length).toBeLessThanOrEqual(118);
      expect(row.label_url).toMatch(/^https:\/\/www3\.epa\.gov\/pesticides\/chem_search\/ppls\/\d{6}-\d{5}-\d{8}\.pdf$/);
    }
    const asenra = PRODUCTS[0].row;
    const modes = (targets) => rulesForTargets(asenra.post_application_watering, targets, { labelTargets: asenra.target_pests }).map((rule) => rule.mode);
    expect(modes(asenra.target_pests.slice(0, 3))).toEqual(['hold']);
    expect(modes(['White grubs'])).toEqual(['water_in']);
  });
});
