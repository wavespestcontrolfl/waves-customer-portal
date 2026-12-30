// Every saved price is checked every day, and corrected only when it is surely the same thing. On a real database, in a
// transaction that is rolled back; every product, store and price here is made up.
const SKIP = !process.env.DATABASE_URL;
const d = SKIP ? describe.skip : describe;
jest.setTimeout(60000);

jest.mock('../services/admin-alert-episodes', () => ({ raiseAdminAlertWithReopen: jest.fn(async () => ({})), closeAdminAlertKeys: jest.fn(async () => 1) }));

d('the saved prices, checked every day', () => {
  const NOW = new Date('2026-12-30T11:20:00Z'); // 6:20 AM ET
  const ROLLBACK = new Error('rollback');
  const PAGE = 'https://zorvex-store.example/p/zorvex-sc-78-oz';
  const { raiseAdminAlertWithReopen: raise, closeAdminAlertKeys: close } = require('../services/admin-alert-episodes');
  const gate = process.env.GATE_PRICE_CORRECTIONS;
  let db; let saved; let scoreVendorRows;

  beforeAll(() => {
    db = require('../models/db');
    saved = require('../services/price-scan/saved-prices');
    ({ scoreVendorRows } = require('../routes/admin-inventory'));
  });
  beforeEach(() => { jest.clearAllMocks(); process.env.GATE_PRICE_CORRECTIONS = 'true'; });
  afterAll(async () => {
    if (gate === undefined) delete process.env.GATE_PRICE_CORRECTIONS; else process.env.GATE_PRICE_CORRECTIONS = gate;
    await db.destroy();
  });

  // One product at one store, saved at $100 for 78 oz a month ago, unless the test says otherwise.
  const seeded = ({ row = {}, product = {}, store = 'Zorvex Store' }, fn) => expect(db.transaction(async (trx) => {
    await trx('vendor_pricing').update({ is_active: false });
    await trx('system_settings').where({ key: saved.STATE_KEY }).del();
    const vendor = await trx('vendors').whereRaw('LOWER(name) = LOWER(?)', [store]).first('id')
      || (await trx('vendors').insert({ name: store, website: 'https://zorvex-store.example' }).returning('id'))[0];
    const [item] = await trx('products_catalog').insert({
      name: 'Zorvex SC', category: 'Insecticide', active_ingredient: 'x', epa_reg_number: '9-9', formulation: 'SC', active: true, container_size: '78 oz', unit_size_oz: 78, ...product,
    }).returning('*');
    const [listed] = await trx('vendor_pricing').insert({
      product_id: item.id, vendor_id: vendor.id, price: 100, price_amount: 100, quantity: '78 oz', unit_normalized: 'oz', normalized_unit_price: 1.2821, price_per_oz: 1.2821,
      landed_unit_price: 1.2821, landed_cost: 100, source_type: 'manual', vendor_product_url: PAGE, is_active: true, approval_status: 'approved', availability: 'In stock',
      availability_status: 'in_stock', last_checked_at: new Date('2026-11-30T17:00:00Z'), ...row,
    }).returning('*');
    const offer = (extra) => ({ name: item.name, price: 110, quantity: '78 oz', source_url: PAGE, availability: 'in_stock', price_type: 'public', ...extra });
    // The row as the scan picks it, before it reads the pages.
    const pick = async (now = NOW) => (await saved.savedSpecs(trx, [{ id: vendor.id, name: store }], { now, isOnHost: () => true })).find(({ product: one }) => one.savedRowId === listed.id)?.product;
    const run = async (scan, now = NOW, conn = trx, picked = null) => saved.checkSavedPrices({ conn, now, found: scan ? [{ product: picked || await pick(now), scan }] : [] });
    const read = (extra) => run({ verified: [offer(extra)], skipped: [] });
    const now = () => trx('vendor_pricing').where({ id: listed.id }).first();
    const history = () => trx('price_history').where({ product_id: item.id });
    const reading = (extra) => trx('siteone_price_readings').insert({ source: 'account', item_number: 'Z100', title: 'Zorvex SC 78 oz', price: 110, uom: 'EA', status: 'priced', read_on: '2026-12-30', ...extra });
    await fn({ trx, item, listed, vendor, pick, offer, run, read, now, history, reading });
    throw ROLLBACK;
  })).rejects.toBe(ROLLBACK);
  const told = () => raise.mock.calls.map(([, headline, why, { detail }]) => ({ headline, why, detail }));

  test('a new price of the same thing replaces the saved one, with its history, its best price and its snapshot; stock stays', () => seeded({}, async ({ trx, item, listed, read, now, history }) => {
    expect(await read()).toEqual({ checked: 1, corrected: 1, waiting: 0 });
    const row = await now();
    expect(row).toMatchObject({ source_type: 'price_check', availability: 'In stock', availability_status: 'in_stock', last_checked_at: listed.last_checked_at, vendor_product_url: PAGE, quantity: '78 oz', expires_at: null });
    expect([row.price, row.price_amount, row.previous_price, row.normalized_unit_price, row.landed_unit_price, row.landed_cost].map(Number)).toEqual([110, 110, 100, 1.4103, 1.4103, 110]);
    expect(await history()).toEqual([expect.objectContaining({ source: 'price_check', price: '100.00' })]);
    expect(Number((await trx('products_catalog').where({ id: item.id }).first('best_price')).best_price)).toBe(110);
    const snapshot = await trx('price_snapshots').where({ id: row.latest_snapshot_id }).first();
    expect(snapshot).toMatchObject({ source_type: 'price_check', requires_approval: false, source_url: PAGE, captured_at: NOW, metadata: expect.objectContaining({ automatic: true, before: 100 }) });
    expect(raise).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
    expect(await read()).toEqual({ checked: 1, corrected: 0, waiting: 0 }); // the next day nothing changes
    expect(await history()).toHaveLength(1);
  }));

  test('a corrected price is still ranked with the store\'s shipping, as the one typed by hand was', () => seeded({}, async ({ read, now }) => {
    const ranked = (row) => scoreVendorRows([{ ...row, vendor_name: 'Zorvex Store' }], { unit_size_oz: 78 }).pool[0];
    const before = ranked(await now());
    await read();
    const after = ranked(await now());
    expect(before.shipping).not.toBeNull();
    expect(after.shipping?.basis).toBe(before.shipping.basis);
  }));

  test('the saved shipping stays part of the delivered cost', () => seeded({ row: { shipping_cost: 12, shipping_estimate: 12, landed_cost: 112, landed_unit_price: 1.4359 } }, async ({ read, now }) => {
    await read();
    const row = await now();
    expect([row.shipping_cost, row.landed_cost, row.landed_unit_price].map(Number)).toEqual([12, 122, 1.5641]);
  }));

  test('with the gate off nothing is changed, and the difference is told', () => seeded({}, async ({ read, now, history }) => {
    delete process.env.GATE_PRICE_CORRECTIONS;
    expect(await read()).toEqual({ checked: 1, corrected: 0, waiting: 1 });
    expect(Number((await now()).price)).toBe(100);
    expect(await history()).toEqual([]);
    expect(told()).toEqual([{ headline: 'Inventory — check 1 saved price', why: 'Zorvex SC is $110.00 at Zorvex Store, saved at $100.00.', detail: 'Zorvex SC is $110.00 at Zorvex Store, saved at $100.00. Automatic corrections are off.' }]);
  }));

  test.each([
    ['a rise over 25%', {}, { price: 125.01 }, 'over 25%'],
    ['a drop over 25%', {}, { price: 74.99 }, 'over 25%'],
    ['a product that sets customer quotes', { product: { name: 'Taurus SC' } }, {}, 'sets customer quotes'],
    ['a product quotes only follow upwards', { product: { name: 'Bora-Care' } }, {}, 'sets customer quotes'],
    ['another size', {}, { quantity: '64 oz' }, 'another item or size'],
    ['a count against a weight', { row: { quantity: '12 count', normalized_unit_price: null, landed_unit_price: null }, product: { container_size: '12 count', unit_size_oz: null } }, { quantity: '12 oz' }, 'another item or size'],
    ['one piece against our box of 12', { row: { quantity: '12 count', normalized_unit_price: null, landed_unit_price: null }, product: { container_size: '12 count', unit_size_oz: null } }, { quantity: '1 count' }, 'another item or size'],
    ['another page', {}, { source_url: 'https://zorvex-store.example/p/zorvex-wp' }, 'another item or size'],
    ['two prices for one size', {}, { competing_same_size: true }, 'two prices'],
    ['another seller', {}, { seller_name: 'Somebody Else' }, 'Another seller'],
    ['a price our rep agreed', { row: { price_type: 'quote' } }, {}, 'agreed'],
    ['a public price against our account price', { row: { price_type: 'account' } }, {}, 'account price'],
    ['a saved price per ounce of another size', { row: { normalized_unit_price: 0.5, landed_unit_price: null } }, {}, 'size is not clear'],
    ['a delivery cost only inside the total', { row: { landed_unit_price: 1.5 } }, {}, 'delivery cost'],
  ])('%s is only listed', (_name, setup, extra, reason) => seeded(setup, async ({ read, now, history }) => {
    const before = await now();
    expect(await read(extra)).toEqual({ checked: 1, corrected: 0, waiting: 1 });
    expect(await now()).toEqual(before);
    expect(await history()).toEqual([]);
    expect(told()[0].detail).toContain(reason);
  }));

  test('a price per piece is corrected per piece', () => seeded({
    row: { quantity: '12 count', normalized_unit_price: null, landed_unit_price: null, unit_normalized: null, price_per_oz: null }, product: { container_size: '12 count', unit_size_oz: null },
  }, async ({ read, now }) => {
    expect(await read({ quantity: '12 count' })).toMatchObject({ corrected: 1 });
    expect(await now()).toMatchObject({ price: '110.00', quantity: '12 count', unit_normalized: null, normalized_unit_price: null });
  }));

  test.each([['another price', { price: 115, price_amount: 115 }], ['the same price, confirmed', { last_checked_at: new Date('2026-12-30T11:10:00Z') }]])('a row staff saved while the pages were read stays: %s', (_name, edit) => seeded({}, async ({ trx, listed, pick, offer, run, now, history }) => {
    const picked = await pick();
    await trx('vendor_pricing').where({ id: listed.id }).update(edit);
    expect(await run({ verified: [offer()], skipped: [] }, NOW, trx, picked)).toEqual({ checked: 1, corrected: 0, waiting: 0 });
    expect(Number((await now()).price)).toBe(edit.price || 100);
    expect(await history()).toEqual([]);
  }));

  test('a row without its own size keeps its price per ounce, from the catalog\'s size', () => seeded({ row: { quantity: 'Each (1)' } }, async ({ read, now }) => {
    expect(await read()).toEqual({ checked: 1, corrected: 1, waiting: 0 });
    const row = await now();
    expect(row.quantity).toBe('Each (1)');
    expect([row.normalized_unit_price, row.price_per_oz, row.landed_unit_price].map(Number)).toEqual([1.4103, 1.4103, 1.4103]);
  }));

  test('exactly 25% is corrected, and less than a cent is no difference', () => seeded({}, async ({ read, now }) => {
    expect(await read({ price: 100.004 })).toMatchObject({ corrected: 0, waiting: 0 });
    expect(await read({ price: 125 })).toMatchObject({ corrected: 1 });
    expect(Number((await now()).price)).toBe(125);
  }));

  test('sold out is told, changes no stock, and is not told again once the row says so', () => seeded({}, async ({ trx, listed, read, now }) => {
    const before = await now();
    expect(await read({ availability: 'out_of_stock' })).toMatchObject({ corrected: 0, waiting: 1 });
    expect(await now()).toEqual(before);
    expect(told()[0].why).toBe('Zorvex SC is sold out at Zorvex Store.');
    await trx('vendor_pricing').where({ id: listed.id }).update({ availability_status: 'out_of_stock' });
    expect(await read({ availability: 'out_of_stock' })).toMatchObject({ waiting: 0 });
  }));

  test('a store that blocks us is counted, changes nothing and keeps what the owner was told', () => seeded({}, async ({ trx, run, read, now }) => {
    await read({ price: 200 });
    expect(await run({ verified: [], skipped: [{ reason: 'blocked' }] })).toEqual({ checked: 0, corrected: 0, waiting: 1 });
    expect(Number((await now()).price)).toBe(100);
    expect(await saved.savedPriceLines({ conn: trx, now: NOW })).toEqual(['', 'Saved prices we could not check:', 'Zorvex Store: 1']);
    await trx('vendor_pricing').where({ is_active: true }).update({ price: 200, price_amount: 200 }); // the owner entered it
    expect(await run(null)).toMatchObject({ waiting: 0 });
  }));

  test.each([
    ['price', { price: 105, price_amount: 105 }], ['pack', { quantity: '2.5 gal' }], ['approval', { approval_status: 'rejected' }],
  ])('a row whose %s somebody changed while it was compared is left alone', (_name, change) => seeded({}, async ({ trx, listed, run, now, history }) => {
    const edit = () => trx('vendor_pricing').where({ id: listed.id }).update(change);
    // The change lands after the list was read and before the lock.
    const conn = new Proxy(trx, { get: (target, key) => (key === 'transaction' ? async (fn) => { await edit(); return target.transaction(fn); } : target[key]) });
    const scan = { verified: [{ name: 'Zorvex SC', price: 110, quantity: '78 oz', source_url: PAGE, availability: 'in_stock', price_type: 'public' }] };
    expect(await run(scan, NOW, conn)).toMatchObject({ corrected: 0 });
    expect(Number((await now()).price)).toBe(Number(change.price ?? 100));
    expect(await history()).toEqual([]);
  }));

  describe('SiteOne, from our signed-in reads', () => {
    const SITEONE = { store: 'SiteOne', row: { vendor_sku: 'Z100', vendor_product_url: 'https://www.siteone.com/en/z100-zorvex-sc-78-oz/p/1' } };

    test('a newer price of the same listing is entered, dated the day it was read', () => seeded(SITEONE, async ({ trx, run, reading, now }) => {
      await reading();
      expect(await run(null)).toMatchObject({ corrected: 1 });
      const row = await now();
      expect(Number(row.price)).toBe(110);
      expect((await trx('price_snapshots').where({ id: row.latest_snapshot_id }).first()).captured_at).toEqual(new Date('2026-12-30T17:00:00Z'));
    }));

    test.each([
      ['a case', { uom: 'CS' }, 1], ['another size', { title: 'Zorvex SC 20 oz' }, 1], ['another item under the number', { title: 'Quellin Granules 78 oz' }, 1],
      ['on request', { status: 'by_request', price: null }, 0], ['taken down', { status: 'not_sold', price: null, title: null }, 1],
      ['a read from three days ago', { read_on: '2026-12-27' }, 0],
    ])('%s changes nothing', (_name, extra, waiting) => seeded(SITEONE, async ({ run, reading, now }) => {
      await reading(extra);
      expect(await run(null)).toMatchObject({ corrected: 0, waiting });
      expect(Number((await now()).price)).toBe(100);
    }));

    test('the price of one trap never replaces the price of our box of 12', () => seeded({
      store: 'SiteOne', product: { name: 'Zorvex Trap', container_size: '12 count', unit_size_oz: null },
      row: { vendor_sku: 'Z100', vendor_product_url: 'https://www.siteone.com/en/z100-zorvex-trap/p/1', quantity: '12 count', normalized_unit_price: null, landed_unit_price: null, price: 3, price_amount: 3 },
    }, async ({ run, reading, now }) => {
      await reading({ title: 'Zorvex Trap', price: 2.6 }); // close enough to pass for a small drop
      expect(await run(null)).toMatchObject({ corrected: 0, waiting: 1 });
      expect(Number((await now()).price)).toBe(3);
    }));

    test.each([
      ['one trap of our box of 12', { name: 'Zorvex Trap', container_size: '12 count', unit_size_oz: null }, '12 count', 31.25, { title: 'Zorvex Trap' }, [[2.6, 0], [2.9, 1], [2.6, 1, { title: 'Quellin Snap Trap' }], [2.6, 1, { uom: 'CS' }], [2.6, 1, { uom: null }]]],
      ['a bag of 30 lb we save by the pound', { name: 'Zorvex Dust', container_size: '1 lb', unit_size_oz: 16 }, '1 lb', 25.21, { title: 'Zorvex Dust 30 lb' }, [[756.42, 0], [800, 1], [756.42, 1, { title: 'Quellin Granules 30 lb' }], [756.42, 1, { uom: 'CS' }], [756.42, 1, { uom: null }]]],
    ])('%s is listed only when the price per piece or pound changed, or the product or selling unit differs', async (_name, product, quantity, price, listing, cases) => {
      for (const [shown, waiting, other] of cases) {
        await seeded({
          store: 'SiteOne', product,
          row: { vendor_sku: 'Z100', vendor_product_url: `https://www.siteone.com/en/z100-${listing.title.toLowerCase().replaceAll(' ', '-')}/p/1`, quantity, normalized_unit_price: null, landed_unit_price: null, price, price_amount: price },
        }, async ({ run, reading, now }) => {
          await reading({ ...listing, price: shown, ...other });
          expect(await run(null)).toMatchObject({ corrected: 0, waiting });
          expect(Number((await now()).price)).toBe(price);
        });
      }
    });

    test('a price saved after the read stands', () => seeded({ ...SITEONE, row: { ...SITEONE.row, last_checked_at: new Date('2026-12-30T15:00:00Z') } }, async ({ run, reading, now }) => {
      await reading();
      expect(await run(null)).toEqual({ checked: 1, corrected: 0, waiting: 0 });
      expect(Number((await now()).price)).toBe(100);
    }));
  });

  test('the Monday note tells each corrected price once, from what it was at the start of the week', () => seeded({}, async ({ trx, read }) => {
    await read({ price: 110 });
    await trx('price_history').where({ source: 'price_check' }).update({ recorded_at: new Date('2026-12-29T11:00:00Z') });
    await read({ price: 120 });
    expect(await saved.savedPriceLines({ conn: trx, now: new Date('2026-12-31T11:00:00Z') })).toEqual(['', 'Prices corrected in Inventory:', 'Zorvex SC at Zorvex Store: $100.00, now $120.00']);
  }));

  test('the pages to read: only a link on the store\'s own site, one store after the other', () => seeded({}, async ({ trx, vendor, listed }) => {
    const [second] = await trx('vendors').insert({ name: 'Quellin Store', website: 'https://quellin.example' }).returning('id');
    const add = async (name, vendorId, url) => {
      const [item] = await trx('products_catalog').insert({ name, category: 'Insecticide', active: true, container_size: '12 count' }).returning('id');
      await trx('vendor_pricing').insert({ product_id: item.id, vendor_id: vendorId, price: 10, quantity: 'Each (1)', vendor_product_url: url, is_active: true, approval_status: 'approved' });
    };
    await add('Zorvex AA', vendor.id, 'https://zorvex-store.example/aa');
    await add('Zorvex AB', vendor.id, 'https://elsewhere.example/ab');
    await add('Quellin A', second.id, 'https://quellin.example/a');
    const { isOnHost } = require('../services/price-scan/weekly-scan');
    const vendors = [{ id: vendor.id, name: 'Zorvex Store', website: 'https://zorvex-store.example' }, { id: second.id, name: 'Quellin Store', website: 'https://quellin.example' }];
    const specs = await saved.savedSpecs(trx, vendors, { now: NOW, isOnHost });
    expect(specs.map((spec) => [spec.product.name, spec.product.quantity, spec.vendors.length])).toEqual([['Quellin A', '12 count', 1], ['Zorvex AA', '12 count', 1], ['Zorvex SC', '78 oz', 1]]);
    expect(specs[2]).toMatchObject({ pauseMs: 2000, product: { savedRowId: listed.id, baseline: null }, vendors: [{ url: PAGE }] });
  }));

  test('every catalog price the pricing engine reads is on the list that waits for the owner', async () => {
    const bridge = require('../services/pricing-engine/db-bridge');
    const asked = new Set();
    const listen = ({ sql, bindings }) => {
      if (/from "products_catalog"/.test(sql) && /best_price/.test(sql)) bindings.filter((value) => typeof value === 'string').forEach((value) => asked.add(value.toLowerCase()));
    };
    db.on('query', listen);
    try { expect(await bridge.syncConstantsFromDB(db)).toBe(true); } finally { db.removeListener('query', listen); }
    const quoted = await bridge.quotedProductNames(db);
    expect(asked.size).toBeGreaterThan(5);
    expect([...asked].filter((name) => !quoted.has(name))).toEqual([]);
  });
});
