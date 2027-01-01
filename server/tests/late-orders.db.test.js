'use strict';
// Orders that are late, Amazon's canceled ones, and "on the way" on a product below zero, on the migrated PostgreSQL (rolled back).
// The email text is shaped as Amazon writes it; every number and name here is made up.
const { randomUUID } = require('crypto');
const knex = require('knex');

let mockTrx;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../models/db', () => new Proxy(function db() {}, {
  apply: (_target, _this, args) => mockTrx(...args),
  get: (_target, key) => mockTrx[key],
}));
const logger = require('../services/logger');
const { composeAdminAlert } = require('../services/admin-alert-compose');
const { loadLate, ORDER_LATE_KIND, incomingOrders } = require('../services/procurement/late-orders');
const { returnCanceledAmazonOrders } = require('../services/procurement/amazon-order-emails');
const { returnCanceledOrders } = require('../services/procurement/siteone-canceled');
const { runAttentionBells } = require('../services/attention-bells');
const { refreshShortfalls } = require('../services/procurement/stock-shortfall-alert');
const { notifyOfficeOfStockShortfalls } = require('../services/complete-scheduled-service');

jest.setTimeout(60000);
const NUMBER = '114-9000001-9000001';
const NOW = new Date();
const ago = (days, hours = 0) => new Date(NOW.getTime() - (days * 24 + hours) * 3600000);
const dayOf = (at) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(at);
const SKIP = !process.env.DATABASE_URL;
(SKIP ? describe.skip : describe)('orders that are not here yet', () => {
  let database;
  let name;
  let productId;
  const insert = async (table, row) => { const id = randomUUID(); await mockTrx(table).insert({ id, ...row }); return id; };
  const body = (head, title = name) => `\nYour Orders\n\n${head}\n\nSam Sample - SAMPLETOWN, FL\n\nOrder #\n${NUMBER}\n\nView or edit order\nhttps://www.amazon.com/x\n\n* ${title}\n Quantity: 2\n 67.67 USD\n`;
  const amazon = (subject, at, text, { from = 'no-reply@amazon.com', auth = 'mx.google.com; dkim=pass header.i=@amazon.com; spf=pass smtp.mailfrom=bounces.amazon.com; dmarc=pass header.from=amazon.com' } = {}) => insert('emails', {
    gmail_id: randomUUID(), gmail_thread_id: randomUUID(), from_address: from, subject, received_at: at, created_at: at, authentication_results: auth, body_text: text,
  });
  const delayed = (at = ago(2), title) => amazon(`Delay in shipping your order \u200e#${NUMBER}\u200e`, at, body("Your Shipment is Delayed\nWe're encountering a delay in delivering your order.", title));
  const newDay = (at = ago(1)) => amazon(`Delivery estimate update for your Amazon order \u200e#${NUMBER}\u200e`, at, body('Your Shipment is Delayed\nWe will write when it ships.\n\nNow Arriving Tuesday, November 17, 2026 at 3:00 am - Wednesday, November 18, 2026 at 3:00 am'));
  const shipped = (at, title) => amazon('Shipped: "Synthetic"', at, body('Your package was shipped!', title), { from: 'shipment-tracking@amazon.com' });
  const canceled = (at = ago(0, 1), title) => amazon('Items cancelled successfully: \u20662\u2069 "Synthetic..."', at, body('Your items were cancelled\n\nCancelled\n\nYour order was cancelled.', title), { from: 'order-update@amazon.com' });
  const late = () => loadLate({ conn: mockTrx, now: NOW });
  const siteOne = (number, placedDaysAgo, over = {}) => mockTrx('siteone_orders').insert({
    order_number: number, placed_on: dayOf(ago(placedDaysAgo)), status: 'Processing', total_cents: 1000, branch_store_id: '9', items: JSON.stringify([{ sku: 'S-1', title: 'Synthetic Gasket', quantity: 1 }]), first_read_at: NOW, read_at: NOW, ...over,
  });
  const request = (over = {}) => insert('product_restock_requests', { product_id: productId, status: 'ordered', source: 'auto_reorder', requested_quantity: 2, unit: 'lb', metadata: JSON.stringify({ lastManualAction: { action: 'mark_ordered', recordedAt: ago(3).toISOString() } }), ...over });
  const notices = (prefix) => mockTrx('notifications').whereRaw("metadata->>'dedupeKey' like ?", [`${prefix}%`]).orderBy('created_at').select('title', 'body', 'read_at', 'done_at');

  beforeAll(() => { database = knex({ client: 'pg', connection: process.env.DATABASE_URL }); });
  beforeEach(async () => {
    jest.clearAllMocks();
    mockTrx = await database.transaction();
    await mockTrx('siteone_orders').delete();
    await mockTrx('emails').whereRaw("from_address like '%amazon.com' or from_address like '%siteone.com'").delete();
    await mockTrx('notifications').whereRaw("metadata->>'dedupeKey' ~ '^(order-late|cart-stopped|stock-shortfall):'").delete();
    name = `Zyxquon ${randomUUID().slice(0, 8)} Granules`;
    productId = await insert('products_catalog', { name, active: true, category: 'Synthetic', inventory_unit: 'lb', container_size: '50 lb', inventory_on_hand: -3 });
  });
  afterEach(() => mockTrx.rollback());
  afterAll(() => database.destroy());

  test('SiteOne: late after the day it was asked for and the days any order took; a day with the wrong year is not believed', async () => {
    await siteOne('M900000001', 3);
    await siteOne('M900000002', 4);
    await siteOne('M900000003', 4, { pickup_on: dayOf(ago(-2)) });
    await siteOne('M900000004', 4, { pickup_on: dayOf(ago(-365)) });
    await siteOne('M900000005', 4, { status: 'Closed' });
    await siteOne('M900000006', 4, { status: 'Canceled', canceled_at: NOW });
    const found = await late();
    expect(found.map(({ id }) => id)).toEqual(['siteone-M900000002', 'siteone-M900000004']);
    expect(found[0].spec).toMatchObject({ action: 'SiteOne order M900000002 is late', why: expect.stringMatching(/^Synthetic Gasket ordered \w{3}, \w{3} \d+, still not ready at Sarasota\.$/) });
    expect(() => composeAdminAlert(found[0].spec)).not.toThrow();
  });

  test('Amazon: late with the new day once there is one, until it ships, comes or is canceled', async () => {
    await delayed();
    expect((await late()).map(({ id, spec }) => [id, spec.why])).toEqual([[`amazon-${NUMBER}`, `${name} has no new date yet.`]]);
    await newDay();
    const [found] = await late();
    expect(found.spec).toMatchObject({ action: `Amazon order ${NUMBER} is late`, why: `${name} should now come by Wed, Nov 18.` });
    expect(() => composeAdminAlert(found.spec)).not.toThrow();
    expect(await loadLate({ conn: mockTrx, now: ago(-50) })).toHaveLength(1); // Amazon said nothing more
    await shipped(ago(0, 3));
    expect(await late()).toEqual([]);
    await newDay(ago(0, 2));
    expect(await late()).toHaveLength(1);
    await canceled();
    expect(await late()).toEqual([]);
  });

  test('Amazon: another box of the same order changes nothing for what is still late', async () => {
    const other = `Qwervane ${randomUUID().slice(0, 8)} Concentrate`;
    await insert('products_catalog', { name: other, active: true, category: 'Synthetic', inventory_unit: 'oz', container_size: '32 oz', inventory_on_hand: 1 });
    const words = async () => (await late()).map(({ spec }) => spec.why);
    await delayed(ago(3));
    await delayed(ago(2), other);
    await shipped(ago(1, 5), 'Round Duster Head, 9 Inch');
    expect(await words()).toEqual(['2 products have no new date yet.']);
    await shipped(ago(1, 4), other);
    expect(await words()).toEqual([`${name} has no new date yet.`]);
    await canceled(ago(1, 3), other);
    expect(await words()).toHaveLength(1);
    // Amazon's short email, which names no product: it may be this one.
    await amazon('Delivered: 1 Lawn & Garden item', ago(1, 2), `Your package was delivered!\n\nOrder #\n${NUMBER}\n`, { from: 'order-update@amazon.com' });
    expect(await words()).toEqual([]);
  });

  test('a product we do not stock, and an email Gmail could not confirm, say nothing', async () => {
    await delayed(ago(2), 'Round Duster Head, 9 Inch');
    expect(await late()).toEqual([]);
    await amazon(`Delay in shipping your order #${NUMBER}`, ago(1), body('Your Shipment is Delayed'), { auth: 'mx.google.com; dkim=fail' });
    expect(await late()).toEqual([]);
  });

  test('the office gets one notice: the new day changes its words without ringing, and it closes itself', async () => {
    const pass = () => runAttentionBells({ kinds: [{ ...ORDER_LATE_KIND, load: late }] });
    await delayed();
    await pass();
    await mockTrx('notifications').whereRaw("metadata->>'dedupeKey' like 'order-late:%'").update({ read_at: NOW });
    await newDay();
    await pass();
    await pass();
    expect(await notices('order-late:')).toEqual([{ title: `Inventory — Amazon order ${NUMBER} is late`, body: `${name} should now come by Wed, Nov 18.`, read_at: NOW, done_at: null }]);
    await shipped(ago(0, 1));
    await pass();
    expect((await notices('order-late:'))[0].done_at).not.toBeNull();
  });

  test('Amazon canceled what staff marked as ordered: it is back in the cart once, with one notice', async () => {
    const id = await request();
    await canceled();
    const locks = [];
    mockTrx.on('query', ({ sql }) => { if (/from "product_restock_requests".*for update/.test(sql)) locks.push(/ nowait$/.test(sql)); });
    await returnCanceledAmazonOrders({ conn: mockTrx, now: NOW });
    expect(locks).toEqual([true]); // staff lock the request before the product, so waiting for it here could deadlock
    expect(await mockTrx('product_restock_requests').where({ id }).first('status', 'source', 'metadata')).toMatchObject({ status: 'open', source: 'admin_order_screen', metadata: { stop: { why: 'store_canceled' } } });
    // Marked as ordered again, from anywhere: the next pass leaves it.
    await mockTrx('product_restock_requests').where({ id }).update({ status: 'ordered', metadata: JSON.stringify({ lastManualAction: { action: 'mark_ordered', recordedAt: NOW.toISOString() } }) });
    await returnCanceledAmazonOrders({ conn: mockTrx, now: NOW });
    expect((await mockTrx('product_restock_requests').where({ id }).first('status')).status).toBe('ordered');
    expect(await notices('cart-stopped:')).toMatchObject([{ title: `Inventory — Amazon order ${NUMBER} was canceled`, body: `${name} is back in the cart, and nothing was ordered again.` }]);
    expect(logger.error).not.toHaveBeenCalled();
  });

  test.each([
    ['marked as ordered after the email', { metadata: JSON.stringify({ lastManualAction: { action: 'mark_ordered', recordedAt: NOW.toISOString() } }) }],
    ['ordered from another store', { vendor: 'SiteOne' }],
  ])('one %s stays ordered, and the notice says it is not in the cart', async (_what, over) => {
    const id = await request(over);
    await canceled();
    await returnCanceledAmazonOrders({ conn: mockTrx, now: NOW });
    expect((await mockTrx('product_restock_requests').where({ id }).first('status')).status).toBe('ordered');
    expect((await notices('cart-stopped:')).map(({ body: why }) => why)).toEqual([`${name} is not in the cart, so order again if you still need it.`]);
  });

  test('one marked as bought after an automatic try that failed comes back as a new line, which the cart can show', async () => {
    const id = await request();
    const vendorId = await insert('vendors', { name: `Synthetic ${randomUUID()}`, active: true });
    await insert('vendor_orders', { restock_request_id: id, vendor_id: vendorId, adapter: 'amazon', status: 'failed', error: 'sku_not_found', request_payload: '{}' });
    await canceled();
    await returnCanceledAmazonOrders({ conn: mockTrx, now: NOW });
    const lines = await mockTrx('product_restock_requests').where({ product_id: productId }).select('id', 'status');
    expect(lines.find((line) => line.id === id).status).toBe('cancelled');
    expect(lines.filter((line) => line.id !== id)).toMatchObject([{ status: 'open' }]);
    expect((await notices('cart-stopped:')).map(({ body: why }) => why)).toEqual([`${name} is back in the cart, and nothing was ordered again.`]);
  });

  test.each([['one order', null], ['one the portal had tried to order', 'tried']])('Amazon canceled two of three containers of %s: two are in the cart, and one is still on its way', async (_name, tried) => {
    const id = await request({ requested_quantity: 150 });
    if (tried) await insert('vendor_orders', { restock_request_id: id, vendor_id: (await mockTrx('vendors').first('id')).id, adapter: 'amazon', status: 'failed', error: 'sku_not_found', request_payload: '{}' });
    await canceled();
    await returnCanceledAmazonOrders({ conn: mockTrx, now: NOW });
    const lines = await mockTrx('product_restock_requests').where({ product_id: productId }).orderBy('requested_quantity').select('status', 'source', 'requested_quantity');
    expect((await mockTrx('product_restock_requests').where({ product_id: productId, status: 'open' }).first('metadata')).metadata.splitFrom).toBe(id);
    expect(lines.map(({ requested_quantity: amount, ...line }) => ({ ...line, amount: Number(amount) }))).toEqual([
      { status: 'ordered', source: 'auto_reorder', amount: 50 }, { status: 'open', source: 'admin_order_screen', amount: 100 },
    ]);
    expect(logger.error).not.toHaveBeenCalled();
  });

  test('a canceled order of something we do not stock says nothing, and a pass that cannot read never throws', async () => {
    await canceled(ago(0, 1), 'Round Duster Head, 9 Inch');
    await returnCanceledAmazonOrders({ conn: mockTrx, now: NOW });
    expect(await notices('cart-stopped:')).toEqual([]);
    expect(await returnCanceledAmazonOrders({ conn: () => { throw new Error('down'); } })).toBeUndefined();
  });

  describe('below zero', () => {
    const shortfall = async () => {
      const record = { id: randomUUID(), structured_notes: { inventoryDeductions: [{ productId, productName: 'Taurus SC', status: 'deducted_insufficient_stock', stockAfter: -3, deductedAmount: 4, inventoryUnit: 'fl_oz' }] } };
      await notifyOfficeOfStockShortfalls({ svc: { id: randomUUID(), service_type: 'Tree & Shrub Care' }, record, database: mockTrx });
      return (await notices('stock-shortfall:')).map(({ title, body: why }) => [title, why]);
    };

    test('with an order out, the alert says it is on the way, and from where', async () => {
      await request({ vendor: 'SiteOne' });
      expect(await shortfall()).toEqual([['Inventory — Taurus SC is on the way', 'Taurus SC went below zero after a tree & shrub visit, and more is coming from SiteOne.']]);
    });

    test('bought by hand after an automatic try failed: it comes from where staff bought it', async () => {
      const id = await request({ vendor: 'Amazon' });
      const vendorId = await insert('vendors', { name: `Synthetic ${randomUUID()}`, active: true });
      await insert('vendor_orders', { restock_request_id: id, vendor_id: vendorId, adapter: 'siteone', status: 'failed', error: 'sku_not_found', request_payload: '{}' });
      expect(await incomingOrders(NOW)(mockTrx, productId)).toBe('Amazon');
    });

    test('its words follow the order: one placed since is on the way, quietly; one that came and was not enough rings as restock', async () => {
      const standing = async () => (await notices('stock-shortfall:')).map(({ title, read_at: read }) => [title, Boolean(read)]);
      const seen = () => mockTrx('notifications').whereRaw("metadata->>'dedupeKey' like 'stock-shortfall:%'").update({ read_at: NOW });
      await shortfall();
      await seen();
      const id = await request({ vendor: 'SiteOne' });
      await refreshShortfalls({ conn: mockTrx });
      expect(await standing()).toEqual([['Inventory — Taurus SC is on the way', true]]);
      await refreshShortfalls({ conn: mockTrx });
      await mockTrx('product_restock_requests').where({ id }).update({ status: 'received' });
      await refreshShortfalls({ conn: mockTrx });
      expect(await standing()).toEqual([['Inventory — restock Taurus SC', false]]);
      await seen();
      await refreshShortfalls({ conn: mockTrx });
      expect(await standing()).toEqual([['Inventory — restock Taurus SC', true]]);
    });

    test('orders that cannot be read leave the standing alert alone; a visit says restock', async () => {
      await request({ vendor: 'SiteOne' });
      await shortfall();
      const [title] = (await shortfall())[0];
      const broken = new Proxy(mockTrx, {
        get: (target, key) => (key !== 'transaction' ? target[key] : (work) => target.transaction((trx) => work(new Proxy(trx, {
          get: (inner, name) => (name === 'transaction' ? async () => { throw new Error('down'); } : inner[name]),
        })))),
      });
      await refreshShortfalls({ conn: broken });
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('not refreshed: down'));
      expect((await notices('stock-shortfall:'))[0].title).toBe(title);
      expect(title).toBe('Inventory — Taurus SC is on the way');
    });

    test('the SiteOne account is read once, however many products ask', async () => {
      const reads = jest.fn();
      mockTrx.on('query', ({ sql }) => { if (/from "siteone_orders"/.test(sql)) reads(); });
      const comingFrom = incomingOrders(NOW);
      for (let asked = 0; asked < 3; asked += 1) expect(await comingFrom(mockTrx, productId)).toBeNull();
      expect(reads).toHaveBeenCalledTimes(1);
    });

    test('with nothing out, it still says restock', async () => {
      await request({ status: 'received' });
      expect(await shortfall()).toEqual([['Inventory — restock Taurus SC', 'Taurus SC went below zero in stock after a tree & shrub visit.']]);
    });

    test('one placed on siteone.com counts while it is open; canceled, its alert gives way to the notice about that', async () => {
      const vendorId = (await mockTrx('vendors').whereRaw("lower(name) = 'siteone'").first('id'))?.id || await insert('vendors', { name: 'SiteOne', active: true });
      await insert('vendor_pricing', { product_id: productId, vendor_id: vendorId, vendor_sku: 'S-1', price: 10, price_amount: 10, quantity: '50 lb', is_active: true, is_best_price: true, approval_status: 'approved' });
      await siteOne('M900000001', 1);
      expect(await incomingOrders(NOW)(mockTrx, productId)).toBe('SiteOne');
      expect((await shortfall())[0][0]).toBe('Inventory — Taurus SC is on the way');
      await mockTrx('siteone_orders').update({ status: 'Canceled', canceled_at: NOW });
      await returnCanceledOrders({ conn: mockTrx, now: NOW });
      expect((await notices('stock-shortfall:'))[0].done_at).not.toBeNull();
      expect(await notices('cart-stopped:')).toMatchObject([{ body: `${name} is back in the cart, and nothing was ordered again.`, done_at: null }]);
      expect(await incomingOrders(NOW)(mockTrx, productId)).toBeNull();
    });

    test('orders that cannot be read leave the alert as it was', async () => {
      await mockTrx.raw('alter table siteone_orders rename to siteone_orders_away');
      expect(await shortfall()).toEqual([['Inventory — restock Taurus SC', expect.any(String)]]);
    });
  });
});
