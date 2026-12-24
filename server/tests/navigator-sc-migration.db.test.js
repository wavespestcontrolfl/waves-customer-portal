// Migration 20261224110000 on real Postgres. Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;
// It locks and rewrites catalog rows inside its transaction, so it only ever runs against a database on this machine.
if (!SKIP && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('This test requires a local database');

(SKIP ? describe.skip : describe)('Navigator SC migration (real PG)', () => {
  const migration = require('../models/migrations/20261224110000_navigator_sc');
  const { COUNTED_PRODUCTS } = require('../../shared/taurus-concentration.cjs');
  const { labelRainRuleFor } = require('../config/label-rain-rules');
  const { PRODUCT, PRICES } = migration;
  const LONG_NAME = 'NAVIGATOR SC Termiticide/Insecticide 78 oz. (QGCY)';
  const VENDORS = { SiteOne: 1, 'Solutions Pest & Lawn': 3, 'DIY Pest Control': 13 };
  let db;
  // The migration loads the inventory routes, which takes longer than one test's limit.
  beforeAll(() => { db = require('../models/db'); require('../routes/admin-inventory'); }, 60000);
  afterAll(async () => { if (db) await db.destroy(); });

  const product = (trx, name) => trx('products_catalog').where({ name }).first();
  const seed = async (trx) => {
    // Migrated databases already hold some of these, with rows that point at them: set them aside, never delete.
    await trx('products_catalog').whereIn('name', ['Taurus SC', PRODUCT.name]).orWhereIn('epa_reg_number', ['53883-279', PRODUCT.epa_reg_number])
      .update({ name: trx.raw("name || ' (set aside)'"), epa_reg_number: null });
    await trx('product_aliases').whereIn('alias_name', [PRODUCT.name, LONG_NAME, 'Taurus 78']).update({ alias_name: trx.raw("alias_name || ' (set aside)'") });
    await trx('vendors').whereIn('name', Object.keys(VENDORS)).orWhereIn('code', Object.values(VENDORS)).update({ name: trx.raw("name || ' (set aside)'"), code: null });
    const vendors = await trx('vendors').insert(Object.entries(VENDORS).map(([name, code]) => ({ name, code, type: 'online', active: true }))).returning(['id', 'name']);
    const [taurus] = await trx('products_catalog').insert({
      name: 'Taurus SC', epa_reg_number: '53883-279', category: 'termiticide / insecticide', container_size: '78 fl oz', unit_size_oz: 78,
      best_price: 86.63, best_vendor: 'SiteOne', inventory_on_hand: 139.158, auto_reorder_enabled: true,
    }).returning('*');
    const siteOne = vendors.find((v) => v.name === 'SiteOne').id;
    await trx('vendor_pricing').insert({ product_id: taurus.id, vendor_id: siteOne, price: 86.63, quantity: '78 fl oz', vendor_sku: '13752' });
    await trx('product_aliases').insert([PRODUCT.name, LONG_NAME, 'Taurus 78'].map((alias_name) => ({ product_id: taurus.id, alias_name })));
  };
  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => { await seed(trx); await work(trx); throw rollback; })).rejects.toBe(rollback);
  };

  test('adds the row, internal only, with its label data and best price at SiteOne', () => rolledBack(async (trx) => {
    await migration.up(trx);
    const row = await product(trx, 'Navigator SC');
    expect(row).toMatchObject({
      epa_reg_number: '93182-23', signal_word: 'Caution', best_vendor: 'SiteOne', best_price_status: 'current', needs_pricing: false,
      label_url: PRODUCT.label_url, sds_url: PRODUCT.sds_url, service_lines: ['termite', 'pest'], target_pests: PRODUCT.target_pests,
      active: true, tech_selectable: true, bid_list: false, auto_reorder_enabled: false, customer_visibility: 'internal_only',
      approved_for_public_page: false, approved_for_service_report: false, approved_for_estimate_packet: false,
    });
    expect(Number(row.best_price)).toBeCloseTo(86.63, 2);
    const saved = await trx('vendor_pricing').where({ product_id: row.id });
    expect(saved.map((p) => [Number(p.price), p.vendor_product_url]).sort()).toEqual(PRICES.map((p) => [p.price, p.url]).sort());
    expect(await trx('price_history').where({ product_id: row.id })).toHaveLength(PRICES.length);
  }));

  test('Taurus SC keeps its price, stock and reorder, though SiteOne sells both rows under one item number', () => rolledBack(async (trx) => {
    const before = await product(trx, 'Taurus SC');
    const priceBefore = await trx('vendor_pricing').where({ product_id: before.id });
    await migration.up(trx);
    expect(await product(trx, 'Taurus SC')).toEqual(before);
    expect(await trx('vendor_pricing').where({ product_id: before.id })).toEqual(priceBefore);
  }));

  test('the two Navigator names move from Taurus; its own other names stay', () => rolledBack(async (trx) => {
    await migration.up(trx);
    const [taurus, navigator] = [await product(trx, 'Taurus SC'), await product(trx, 'Navigator SC')];
    const owners = Object.fromEntries((await trx('product_aliases').whereIn('alias_name', [PRODUCT.name, LONG_NAME, 'Taurus 78'])).map((a) => [a.alias_name, a.product_id]));
    expect(owners).toEqual({ [PRODUCT.name]: navigator.id, [LONG_NAME]: navigator.id, 'Taurus 78': taurus.id });
    const events = await trx('audit_log').where({ action: 'migration:20261224110000:second_name_moved' }).whereRaw("metadata->>'after' = ?", [navigator.id]);
    expect(events.map((e) => e.metadata.before)).toEqual([taurus.id, taurus.id]);
  }));

  test.each([[{ name: 'navigator sc' }, 0], [{ name: 'Office Navigator', epa_reg_number: '93182-23' }, 2]])('a row the office already added is left alone; only one with the EPA number takes the second names: %j', (office, moved) => rolledBack(async (trx) => {
    const [row] = await trx('products_catalog').insert({ category: 'insecticide', ...office }).returning('*');
    await migration.up(trx);
    expect(await trx('products_catalog').where({ id: row.id }).first()).toEqual(row);
    expect(await trx('vendor_pricing').where({ product_id: row.id })).toEqual([]);
    expect(await trx('product_aliases').where({ product_id: row.id })).toHaveLength(moved);
    expect(await product(trx, 'Navigator SC')).toBeUndefined();
    const taurus = await product(trx, 'Taurus SC');
    expect(await trx('product_aliases').where({ product_id: taurus.id })).toHaveLength(3 - moved);
  }));

  test('the slab volume is added to the termite line once, and an office note stays', () => rolledBack(async (trx) => {
    const slab = require('../models/migrations/20261224111000_navigator_sc_slab_volume');
    const note = async () => (await product(trx, 'Navigator SC')).use_site_rates.find((s) => s.site === 'termite_trench_006').note;
    await slab.up(trx); // no Navigator row yet: nothing to do
    await migration.up(trx);
    await slab.up(trx);
    const once = await note();
    expect(once).toMatch(/trench or rod 4 gal\/10 linear ft per ft depth; slab 1-1\.5 gal\/10 sq ft\./);
    await slab.up(trx);
    expect(await note()).toBe(once);
    const { id, use_site_rates: sites } = await product(trx, 'Navigator SC');
    await trx('products_catalog').where({ id }).update({ use_site_rates: JSON.stringify(sites.map((s) => ({ ...s, note: 'Office note' }))) });
    await slab.up(trx);
    expect(await note()).toBe('Office note');
  }));

  test('a second run changes nothing', () => rolledBack(async (trx) => {
    const counts = async () => Promise.all(['products_catalog', 'vendor_pricing', 'price_history', 'audit_log'].map(async (t) => Number((await trx(t).count('* as n').first()).n)));
    await migration.up(trx);
    const before = await counts();
    await migration.up(trx);
    expect(await counts()).toEqual(before);
  }));

  test('the row is one the yearly count and the rain rule know', () => {
    expect(COUNTED_PRODUCTS).toContainEqual(expect.objectContaining({ name: PRODUCT.name, epa: PRODUCT.epa_reg_number }));
    expect(labelRainRuleFor(PRODUCT)).toMatchObject({ product: 'Navigator SC', duringRain: { page: 19 } });
    // The job card cuts PPE at 120 characters.
    expect(PRODUCT.ppe_text.length).toBeLessThanOrEqual(118);
  });
});
