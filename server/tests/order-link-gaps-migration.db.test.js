// Migration 20261224040000 on real Postgres. Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('order link gaps migration (real PG)', () => {
  const migration = require('../models/migrations/20261224040000_order_link_gaps');
  const PRODUCTS = {
    'SUPERthrive Foliage-Pro 9-3-6': { container_size: '1 gal', unit_size_oz: 128, inventory_unit: 'fl_oz' },
    'PGF Complete 16-4-8': { container_size: '40 lb', unit_size_oz: 640, inventory_unit: 'lb' },
    'Suprado Insecticide': { container_size: '1 gal', unit_size_oz: 128, inventory_unit: 'fl_oz' },
    'Vulcan Blue Nitrile Gloves (box)': { container_size: '1 box', inventory_unit: 'each' },
  };
  const VENDORS = { Amazon: 2, 'Chemical Warehouse': 6, 'Walmart Business': 26 };
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  const seed = async (trx) => {
    // Migrated databases already hold some of these, with rows that point at them: set them aside, never delete.
    await trx('products_catalog').whereIn('name', Object.keys(PRODUCTS)).update({ name: trx.raw("name || ' (set aside)'") });
    await trx('vendors').whereIn('name', [...Object.keys(VENDORS), 'Costco']).update({ name: trx.raw("name || ' (set aside)'"), code: null });
    await trx('vendors').insert(Object.entries(VENDORS).map(([name, code]) => ({ name, code, type: 'online', active: true })));
    await trx('products_catalog').insert(Object.entries(PRODUCTS).map(([name, size]) => ({ name, category: 'test', ...size })));
    const amazon = await trx('vendors').where({ name: 'Amazon' }).first();
    const old = async (name, price, quantity, asin) => trx('vendor_pricing').insert({
      product_id: (await product(trx, name)).id, vendor_id: amazon.id, price, price_amount: price, quantity,
      vendor_product_url: `https://www.amazon.com/dp/${asin}`, shipping_cost: 9, hazmat_fee_estimate: 4, rebate_estimate: 5, available_quantity: 3, branch_name: 'Old branch', tax_rate: 0.07, expires_at: new Date('2026-10-01'), approval_status: 'approved', is_active: true, source_type: 'manual',
    });
    await old('SUPERthrive Foliage-Pro 9-3-6', 69.99, '1 gal', 'B00816TIC6');
    await old('PGF Complete 16-4-8', 59.88, '18 lb', 'B09TLBRQBK');
  };
  const product = (trx, name) => trx('products_catalog').where({ name }).first();
  const rows = async (trx, name) => trx('vendor_pricing').where({ product_id: (await product(trx, name)).id }).orderBy('price');
  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => { await seed(trx); await work(trx); throw rollback; })).rejects.toBe(rollback);
  };

  test.each([
    ['SUPERthrive Foliage-Pro 9-3-6', 'Amazon', 57.48, 'https://www.amazon.com/dp/B01FGDZFXM', '1 gal'],
    ['PGF Complete 16-4-8', 'Walmart Business', 99.88, 'https://www.walmart.com/ip/1468689449', '40 lb'],
    ['Suprado Insecticide', 'Chemical Warehouse', 299.95, 'https://chemicalwarehouse.com/products/suprado', '1 gal'],
    ['Vulcan Blue Nitrile Gloves (box)', 'Costco', 12.99, 'https://www.costco.com/p/-/vulcan-nitrile-gloves-xl-indigo/4000361814', '1 box'],
  ])('%s is priced and linked at %s', (name, vendor, price, url, quantity) => rolledBack(async (trx) => {
    await migration.up(trx);
    const saved = await product(trx, name);
    expect(saved).toMatchObject({ best_vendor: vendor, best_price_status: 'current', needs_pricing: false });
    expect(Number(saved.best_price)).toBeCloseTo(price, 2);
    const active = (await rows(trx, name)).filter((row) => row.is_active);
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({ id: saved.best_vendor_pricing_id, vendor_product_url: url, quantity, approval_status: 'approved', shipping_cost: null, tax_rate: null, expires_at: null,
      hazmat_fee_estimate: null, rebate_estimate: null, available_quantity: null, branch_name: null });
  }));

  test('the dead 18 lb page is turned off without its link, not deleted, and the old SUPERthrive price stays in history', () => rolledBack(async (trx) => {
    await migration.up(trx);
    expect((await rows(trx, 'PGF Complete 16-4-8'))[0]).toMatchObject({ price: '59.88', is_active: false, vendor_product_url: null });
    const { id } = await product(trx, 'SUPERthrive Foliage-Pro 9-3-6');
    expect(await trx('price_history').where({ product_id: id })).toEqual([expect.objectContaining({ price: '69.99', quantity: '1 gal' })]);
    const event = await trx('audit_log').where({ action: 'migration:20261224040000:link_replaced' }).orderBy('created_at', 'desc').first();
    expect(event.metadata.before).toMatchObject({
      vendor_product_url: 'https://www.amazon.com/dp/B00816TIC6', price: '69.99', branch_name: 'Old branch', approval_status: 'approved',
    });
    expect(Number(event.metadata.before.rebate_estimate)).toBe(5);
  }));

  test('prices the office already changed or added are left alone', () => rolledBack(async (trx) => {
    const foliage = await product(trx, 'SUPERthrive Foliage-Pro 9-3-6');
    await trx('vendor_pricing').where({ product_id: foliage.id }).update({ price: 61, price_amount: 61 });
    const suprado = await product(trx, 'Suprado Insecticide');
    const warehouse = await trx('vendors').where({ name: 'Chemical Warehouse' }).first();
    await trx('vendor_pricing').insert({ product_id: suprado.id, vendor_id: warehouse.id, price: 280, quantity: '1 gal' });
    await migration.up(trx);
    expect(await rows(trx, foliage.name)).toEqual([expect.objectContaining({ price: '61.00', vendor_product_url: 'https://www.amazon.com/dp/B00816TIC6' })]);
    expect(await rows(trx, suprado.name)).toEqual([expect.objectContaining({ price: '280.00' })]);
  }));

  test('a second run changes nothing', () => rolledBack(async (trx) => {
    await migration.up(trx);
    const count = async () => Number((await trx('price_history').count('* as n').first()).n);
    const before = await count();
    await migration.up(trx);
    expect(await count()).toBe(before);
    expect(await trx('vendors').where({ code: 27 })).toHaveLength(1);
  }));

  test('a Costco the office added by hand gets the code; no second one is made', () => rolledBack(async (trx) => {
    await trx('vendors').insert({ name: 'Costco', type: 'online' });
    await migration.up(trx);
    expect(await trx('vendors').where({ name: 'Costco' })).toEqual([expect.objectContaining({ code: 27 })]);
  }));

  test('refuses a vendor code another vendor holds', () => rolledBack(async (trx) => {
    await trx('vendors').insert([{ name: 'Costco', type: 'online' }, { name: 'Synthetic vendor', code: 27, type: 'online' }]);
    await expect(migration.up(trx)).rejects.toThrow(/already holds code 27/);
  }));
});
