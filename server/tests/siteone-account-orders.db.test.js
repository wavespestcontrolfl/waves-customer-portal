'use strict';
// Our SiteOne orders as the account lists them, on the migrated PostgreSQL (rolled back). Every number and name here is made up.
const { randomUUID } = require('crypto');
const knex = require('knex');

let mockTrx;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../models/db', () => new Proxy(function db() {}, {
  apply: (_target, _this, args) => mockTrx(...args),
  get: (_target, key) => mockTrx[key],
}));
jest.mock('../services/admin-alert-compose', () => ({ ...jest.requireActual('../services/admin-alert-compose'), raiseAdminAlert: jest.fn() }));
const { raiseAdminAlert, composeAdminAlert } = require('../services/admin-alert-compose');
const logger = require('../services/logger');
const { READ_JOB, orderReadDue, saveOrders, readAccountOrders, accountOrders } = require('../services/procurement/siteone-account-orders');
const { readyOrders, openOrders, readyLines, endCollectedStops } = require('../services/procurement/siteone-ready');
const { returnCanceledOrders } = require('../services/procurement/siteone-canceled');
const { readPickups } = require('../services/truck-day');
const { buildOrderCart } = require('../services/procurement/order-cart');

jest.setTimeout(60000);
const PASS = 'mx.google.com; dkim=pass header.i=@ec.siteone.com header.s=s1; spf=pass smtp.mailfrom=bounce@ec.siteone.com; dmarc=pass header.from=ec.siteone.com';
// Friday, January 8, 2027, 10 in the morning in Florida.
const NOW = new Date('2027-01-08T15:00:00Z');
const at = (time) => new Date(`2027-01-${time}Z`);
const SKIP = !process.env.DATABASE_URL;
(SKIP ? describe.skip : describe)('SiteOne orders from the account', () => {
  let database;
  const insert = async (table, row) => { const id = randomUUID(); await mockTrx(table).insert({ id, ...row }); return id; };
  const email = (subject, time) => insert('emails', {
    gmail_id: randomUUID(), gmail_thread_id: randomUUID(), from_address: 'customersupport@ec.siteone.com', subject, received_at: time, created_at: time, authentication_results: PASS, body_html: '<p>Your order is ready.</p>',
  });
  const ready = (number, time) => email(`Your SiteOne order #${number} is ready to go.`, time);
  const order = (number, { status = 'Processing', items = null, poNumber = null, pickupOn = null, ...more } = {}) => ({
    number, placedOn: '2027-01-07', totalCents: 24845, status, branchStoreId: '9', details: items && { items, poNumber, pickupOn }, ...more,
  });
  const item = (sku, quantity = 2, title = 'Synthetic Granules from SiteOne') => ({ sku, title, quantity });
  const seen = (number) => order(number, { items: [item('SKU-C')] });
  const save = (orders, now = NOW) => saveOrders([order('M900000000', { status: 'Closed' }), ...orders], { conn: mockTrx, now });
  const row = (number) => mockTrx('siteone_orders').where({ order_number: number }).first();
  const lastLook = (time, over = {}) => mockTrx('job_health').insert({ job_name: READ_JOB, last_started_at: time, last_status: 'success', consecutive_failures: 0, ...over });
  const due = (now = NOW) => orderReadDue({ conn: mockTrx, now });
  const pass = (now = NOW) => returnCanceledOrders({ conn: mockTrx, now });
  let vendorId;
  async function product(sku) {
    const id = await insert('products_catalog', { name: `Synthetic ${randomUUID()}`, display_name: 'Synthetic Granules', active: true, category: 'Synthetic', inventory_unit: 'lb', container_size: '50 lb', inventory_on_hand: 5 });
    await insert('vendor_pricing', { product_id: id, vendor_id: vendorId, vendor_sku: sku, price: 10, price_amount: 10, quantity: '50 lb', is_active: true, is_best_price: true, approval_status: 'approved' });
    return id;
  }
  // Ordered by the portal from the office's cart, or from a technician's (`before`).
  async function portalOrder(productId, po, before = { source: 'admin_order_screen', cart: null }) {
    const requestId = await insert('product_restock_requests', { product_id: productId, status: 'ordered', source: 'cart_order', requested_quantity: 100, unit: 'lb', created_by_name: 'Sam Sample', metadata: JSON.stringify({ cart: { state: 'approved', before } }) });
    const ledgerId = await insert('vendor_orders', { restock_request_id: requestId, vendor_id: vendorId, adapter: 'siteone', status: 'placed', placed_at: at('08T12:00:00'), created_at: at('08T12:00:00'), request_payload: JSON.stringify({ orderId: randomUUID(), poNumber: po }) });
    return { requestId, ledgerId };
  }
  const requestsFor = (productId) => mockTrx('product_restock_requests').where({ product_id: productId }).orderBy('created_at').select('id', 'status', 'source', 'requested_quantity', 'unit', 'metadata');

  // The day stands still: a look started on this fixed day and ended on the real one took longer than its column holds, from
  // February 2, 2027.
  beforeAll(() => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'performance', 'hrtime'] });
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL });
  });
  afterAll(() => { jest.useRealTimers(); });
  beforeEach(async () => {
    jest.clearAllMocks();
    mockTrx = await database.transaction();
    for (const table of ['siteone_orders', 'bank_transactions']) await mockTrx(table).delete();
    await mockTrx('emails').where({ from_address: 'customersupport@ec.siteone.com' }).delete();
    await mockTrx('job_health').where({ job_name: READ_JOB }).delete();
    await mockTrx('product_restock_requests').where({ status: 'ordered' }).update({ status: 'received' });
    vendorId = (await mockTrx('vendors').whereRaw("lower(name) = 'siteone'").first('id'))?.id || await insert('vendors', { name: 'SiteOne', active: true });
  });
  afterEach(() => mockTrx.rollback());
  afterAll(() => database.destroy());

  test('the Mac looks the first time, on each signal once, every four hours while an order is open, and never at night', async () => {
    expect(await due()).toBe('first');
    await lastLook(at('08T14:00:00'));
    expect(await due()).toBeNull();
    await email('Your SiteOne shopping cart is waiting.', at('08T14:30:00'));
    expect(await due()).toBeNull();
    await save([order('M900000001')], at('08T14:00:00'));
    expect([await due(at('08T17:59:00')), await due(at('08T18:00:00'))]).toEqual([null, 'open']);
    await save([order('M900000001', { status: 'Closed' })]);
    expect(await due(at('08T18:00:00'))).toBeNull();
    await ready('M900000002', at('08T14:30:00'));
    expect(await due()).toBe('email');
    expect([await due(at('08T10:59:00')), await due(at('09T02:00:00'))]).toEqual([null, null]); // before 6 AM and from 9 PM
  });

  test('a card charge at SiteOne is a signal only when no order we know has that total', async () => {
    await lastLook(at('08T14:00:00'));
    await save([]);
    const charge = (amount, over) => insert('bank_transactions', { account_label: 'card', account_type: 'card', txn_date: '2027-01-08', description: 'SITEONE LANDSCAPE SUPP', amount, direction: 'debit', row_hash: randomUUID(), created_at: at('08T14:30:00'), ...over });
    await charge(248.45);
    await charge(10, { direction: 'credit' });
    await charge(10, { description: 'HARDWARE STORE' });
    await charge(10, { created_at: at('08T13:00:00') });
    expect(await due()).toBeNull();
    await charge(99.01);
    expect(await due()).toBe('charge');
  });

  test('an order the portal placed is a signal', async () => {
    await lastLook(at('08T11:00:00'));
    await portalOrder(await product('SKU-A'), 'WAVES-1A2B3C4D');
    expect(await due()).toBe('order');
  });

  test('a look that failed is tried three more times, an hour apart, then waits for the next signal', async () => {
    await lastLook(at('08T14:00:00'), { last_status: 'failed', consecutive_failures: 3 });
    expect([await due(at('08T14:59:00')), await due(at('08T15:00:00'))]).toEqual([null, 'retry']);
    await mockTrx('job_health').where({ job_name: READ_JOB }).update({ consecutive_failures: 4 });
    expect(await due(at('08T20:00:00'))).toBeNull();
    await ready('M900000001', at('08T20:01:00'));
    expect(await due(at('08T20:02:00'))).toBe('email');
  });

  test('a look opens the pages of open orders and of a ready one with no products yet; a failed one throws nothing and says why', async () => {
    await ready('M900000002', at('08T14:00:00'));
    const wanted = jest.fn();
    const readPages = async ({ wants }) => {
      const listed = [order('M900000001'), order('M900000002', { status: 'Closed' }), order('M900000003', { status: 'Closed' }), order('M900000004', { placedOn: '2026-11-01' })];
      wanted(await wants(listed));
      return listed;
    };
    expect(await readAccountOrders({ conn: mockTrx, now: NOW, readPages })).toBe(4);
    expect(wanted).toHaveBeenCalledWith(['M900000001', 'M900000002']);
    expect(await mockTrx('job_health').where({ job_name: READ_JOB }).first('last_status', 'last_started_at')).toEqual({ last_status: 'success', last_started_at: NOW });
    expect(await readAccountOrders({ conn: mockTrx, now: NOW, readPages: () => { throw new Error('not due'); } })).toBeNull();
    const later = at('08T19:30:00');
    expect(await readAccountOrders({ conn: mockTrx, now: later, readPages: async () => { throw new Error('SiteOne answered 403'); } })).toBeNull();
    expect(await mockTrx('job_health').where({ job_name: READ_JOB }).first('last_status', 'last_error')).toEqual({ last_status: 'failed', last_error: 'SiteOne answered 403' });
  });

  test('with more open orders than one look takes, the ones never read come first', async () => {
    const all = Array.from({ length: 8 }, (_, index) => order(`M90000000${index + 1}`));
    await save(all.slice(0, 6).map((one) => ({ ...one, details: { items: [item('SKU-A')], poNumber: null, pickupOn: null } })));
    let wanted;
    await readAccountOrders({ conn: mockTrx, now: NOW, readPages: async ({ wants }) => { wanted = await wants(all); return all; } });
    expect(wanted).toEqual(['M900000007', 'M900000008', 'M900000001', 'M900000002', 'M900000003', 'M900000004']);
  });

  test('one placed on siteone.com is ready with its real products and branch; what we do not carry has its own name; nothing says a price', async () => {
    const productId = await product('SKU-A');
    await ready('M900000001', at('08T14:00:00'));
    expect((await readyOrders({ conn: mockTrx, now: NOW }))[0]).toMatchObject({ branch: 'Lakewood Ranch', products: [] });
    await save([order('M900000001', { items: [item('SKU-A'), item('SKU-B', 1, 'Synthetic Gasket')] })]);
    const products = [{ productId, name: 'Synthetic Granules', amountText: '2 × 50 lb' }, { productId: null, name: 'Synthetic Gasket', amountText: 'Quantity 1' }];
    expect(await readPickups({ conn: mockTrx, now: NOW })).toEqual([{ name: 'SiteOne', stopKey: 'siteone:9', branch: 'Sarasota', ready: { number: 'M900000001', by: '2027-01-15', products } }]);
    expect(JSON.stringify([...(await accountOrders(mockTrx, NOW)).values()])).not.toMatch(/cents|24845/i);
  });

  test('the PO on the account ties an order to ours, where the emails alone could not', async () => {
    const [first, second] = [await portalOrder(await product('SKU-A'), 'WAVES-AAAAAAAA'), await portalOrder(await product('SKU-B'), 'WAVES-BBBBBBBB')];
    await ready('M900000001', at('08T14:00:00'));
    expect((await readyOrders({ conn: mockTrx, now: NOW }))[0].requestIds).toEqual([]);
    await save([order('M900000001', { items: [item('SKU-B')], poNumber: 'WAVES-BBBBBBBB' })]);
    expect((await readyOrders({ conn: mockTrx, now: NOW }))[0].requestIds).toEqual([second.requestId]);
    expect((await readyLines({ conn: mockTrx, now: NOW })).get(first.requestId)).toBeUndefined();
  });

  test('an order still being made has one card, with its number and products, instead of its store; once ready, or beside one that is, it is not said twice', async () => {
    const productId = await product('SKU-A');
    await portalOrder(productId, 'WAVES-AAAAAAAA');
    await save([order('M900000001', { items: [item('SKU-A')], poNumber: 'WAVES-AAAAAAAA' })]);
    const cards = async () => (await readPickups({ conn: mockTrx, now: NOW })).map((card) => [card.stopKey, card.ready?.number || card.order?.number || null]);
    expect(await readPickups({ conn: mockTrx, now: NOW })).toEqual([{ name: 'SiteOne', stopKey: 'siteone:9', branch: 'Sarasota', order: { number: 'M900000001', products: [{ productId, name: 'Synthetic Granules', amountText: '2 × 50 lb' }] } }]);
    await ready('M900000001', at('08T14:00:00'));
    await save([order('M900000001'), order('M900000002'), order('M900000003', { branchStoreId: '238' })]);
    expect(await cards()).toEqual([['siteone:9', 'M900000001'], ['siteone:238', 'M900000003']]);
    expect((await openOrders({ conn: mockTrx, now: NOW })).map(({ number }) => number)).toEqual(['M900000002', 'M900000003']);
  });

  describe('canceled', () => {
    const alerts = () => raiseAdminAlert.mock.calls.map(([, spec, options]) => ({ action: spec.action, why: spec.why, ids: options.metadata.restockRequestIds }));

    test('one of ours leaves Truck, its product is back in the cart it came from, the office hears once, and nothing is ordered', async () => {
      const productId = await product('SKU-A');
      const { requestId, ledgerId } = await portalOrder(productId, 'WAVES-AAAAAAAA');
      await save([order('M900000001', { items: [item('SKU-A')], poNumber: 'WAVES-AAAAAAAA' })]);
      await ready('M900000001', at('08T14:30:00'));
      await save([order('M900000001', { status: 'Canceled', items: [item('SKU-A', 0)] })], at('08T14:10:00')); // read before SiteOne still emailed "ready"
      expect((await readyOrders({ conn: mockTrx, now: NOW }))[0]).toMatchObject({ waiting: false, ended: 'SiteOne canceled it' });
      expect((await readyLines({ conn: mockTrx, now: NOW })).get(requestId).state).toBe('ordered'); // never Picked up
      await pass();
      await pass();
      expect(logger.error).not.toHaveBeenCalled();
      expect(await readPickups({ conn: mockTrx, now: NOW })).toEqual([]);
      const [was, again, ...others] = await requestsFor(productId);
      expect(others).toEqual([]);
      expect(was).toMatchObject({ id: requestId, status: 'cancelled' });
      expect(again).toMatchObject({ status: 'open', source: 'admin_order_screen', requested_quantity: '100.0000', unit: 'lb', metadata: { stop: { why: 'store_canceled' } } });
      expect((await buildOrderCart()).lines.map((line) => line.requestId)).toContain(again.id);
      expect((await mockTrx('vendor_orders').where({ id: ledgerId }).first('evidence')).evidence.revokedAt).toBeTruthy();
      expect(alerts()).toEqual([{ action: 'SiteOne canceled order M900000001', why: 'Synthetic Granules is back in the cart, and nothing was ordered again.', ids: [again.id] }]);
      expect(() => composeAdminAlert(raiseAdminAlert.mock.calls[0][1])).not.toThrow();
      expect(await mockTrx('products_catalog').where({ id: productId }).first('inventory_on_hand')).toEqual({ inventory_on_hand: '5.0000' });
    });

    test("a technician's line goes back to waiting for the office, as it was before it was bought", async () => {
      const productId = await product('SKU-A');
      await portalOrder(productId, 'WAVES-AAAAAAAA', { source: 'tech_cart', cart: { state: 'asked', at: '2027-01-08T11:00:00Z' } });
      await save([order('M900000001', { status: 'Canceled', items: [item('SKU-A', 0)], poNumber: 'WAVES-AAAAAAAA' })]);
      await mockTrx('siteone_orders').update({ cancel_handled_at: null }); // first look
      await pass();
      expect((await requestsFor(productId))[1]).toMatchObject({ source: 'tech_cart', metadata: { cart: { state: 'asked' }, stop: { why: 'store_canceled' } } });
    });

    test('from siteone.com: what we carry comes back in the amount read while it was open; one marked as bought by hand opens again', async () => {
      const [fresh, byHand] = [await product('SKU-A'), await product('SKU-B')];
      const marked = await insert('product_restock_requests', { product_id: byHand, status: 'ordered', source: 'auto_reorder', requested_quantity: 50, unit: 'lb', metadata: JSON.stringify({ lastManualAction: { action: 'mark_ordered', recordedAt: '2027-01-07T15:00:00Z' } }) });
      await save([order('M900000001', { items: [item('SKU-A'), item('SKU-B', 1), item('SKU-C', 1, 'Synthetic Gasket')] })]);
      await save([order('M900000001', { status: 'Canceled', items: [item('SKU-A', 0), item('SKU-B', 0), item('SKU-C', 0)] })]);
      await pass();
      expect(await requestsFor(fresh)).toMatchObject([{ status: 'open', requested_quantity: '100.0000', source: 'admin_order_screen' }]);
      expect(await requestsFor(byHand)).toMatchObject([{ id: marked, status: 'open', source: 'admin_order_screen', requested_quantity: '50.0000' }]);
      expect(alerts()[0].why).toBe('Its 2 products are back in the cart, and nothing was ordered again.');
    });

    test('what comes back counts the pack size checked for the store, not the one in the catalog', async () => {
      const productId = await product('SKU-A');
      await mockTrx('products_catalog').where({ id: productId }).update({ inventory_unit: 'each', container_size: null });
      const connection = await insert('vendor_connections', { vendor_id: vendorId, connection_type: 'api' });
      await insert('distributor_product_map', { product_id: productId, vendor_id: vendorId, vendor_connection_id: connection, distributor_sku: 'SKU-A', mapping_status: 'verified', verified_at: NOW, active: true, pack_size: '25 sachets', package_size_value: 25, package_size_unit: 'each', purchase_uom: 'each' });
      await save([order('M900000001', { items: [item('SKU-A')] })]);
      await save([order('M900000001', { status: 'Canceled' })]);
      await pass();
      expect(await requestsFor(productId)).toMatchObject([{ status: 'open', requested_quantity: '50.0000', unit: 'each' }]);
    });

    test('one whose page was not read waits for it, looked for each hour; after four hours the office hears without it', async () => {
      const productId = await product('SKU-A');
      await portalOrder(productId, 'WAVES-AAAAAAAA');
      await save([]);
      await save([order('M900000001', { status: 'Canceled' })]);
      await pass();
      expect(alerts()).toEqual([]);
      await lastLook(at('08T14:00:00'));
      expect([await due(at('08T14:59:00')), await due(at('08T15:00:00'))]).toEqual([null, 'canceled']);
      await save([order('M900000001', { status: 'Canceled', items: [item('SKU-A', 0)], poNumber: 'WAVES-AAAAAAAA' })]);
      await pass();
      expect((await requestsFor(productId)).map(({ status }) => status).sort()).toEqual(['cancelled', 'open']);
      expect(alerts()).toHaveLength(1);
      await save([order('M900000002', { status: 'Canceled' })]);
      await pass();
      expect(alerts()).toHaveLength(1);
      await pass(new Date(NOW.getTime() + 4 * 3600000));
      expect(alerts()).toHaveLength(2);
    });

    test('one marked as bought after an automatic try that failed comes back as a new line, which the cart can show', async () => {
      const productId = await product('SKU-A');
      const { requestId, ledgerId } = await portalOrder(productId, 'WAVES-AAAAAAAA');
      await mockTrx('vendor_orders').where({ id: ledgerId }).update({ status: 'failed', placed_at: null, error: 'sku_not_found' });
      await mockTrx('product_restock_requests').where({ id: requestId }).update({ metadata: JSON.stringify({ lastManualAction: { action: 'mark_ordered', recordedAt: '2027-01-08T12:30:00Z' } }) });
      await save([order('M900000001', { items: [item('SKU-A')] })]);
      await save([order('M900000001', { status: 'Canceled' })]);
      await pass();
      const lines = await requestsFor(productId);
      expect(lines.find(({ id }) => id === requestId).status).toBe('cancelled');
      const fresh = lines.find(({ id }) => id !== requestId);
      expect(fresh).toMatchObject({ status: 'open', source: 'admin_order_screen', requested_quantity: '100.0000' });
      expect(alerts()[0].ids).toEqual([fresh.id]);
    });

    test('nothing of ours in it: one notice says what it was, and the cart stays as it is', async () => {
      await save([order('M900000001', { items: [item('SKU-C', 1, 'Synthetic Gasket')] })]);
      await save([order('M900000001', { status: 'Cancelled' })]);
      await pass();
      expect(alerts()).toEqual([{ action: 'SiteOne canceled order M900000001', why: 'Synthetic Gasket is not in the cart, so order again if you still need it.', ids: [] }]);
      expect(() => composeAdminAlert(raiseAdminAlert.mock.calls[0][1])).not.toThrow();
    });

    test('a product already on its way again, or already in a cart, is not asked for twice', async () => {
      const productId = await product('SKU-A');
      const cart = await insert('product_restock_requests', { product_id: productId, status: 'open', source: 'admin_order_screen', requested_quantity: 50, unit: 'lb', metadata: '{}' });
      await save([order('M900000001', { items: [item('SKU-A')] })]);
      await save([order('M900000001', { status: 'Canceled' })]);
      await pass();
      expect(await requestsFor(productId)).toMatchObject([{ id: cart, requested_quantity: '50.0000' }]);
      expect(alerts()[0].ids).toEqual([cart]);
    });

    test('the stop added at its branch goes, unless something else waits there', async () => {
      const sam = await insert('technicians', { name: 'Sam Sample', email: `${randomUUID()}@example.invalid`, role: 'technician', active: true });
      const stop = await insert('calendar_reminders', { kind: 'reminder', title: 'Stop at SiteOne (Sarasota)', reminder_date: '2027-01-11', reminder_time: '13:00', duration_minutes: 15, assigned_to_id: sam, created_by_id: sam, status: 'active', stop_key: 'siteone:9', lat: 27.4, lng: -82.4, created_at: at('08T12:00:00') });
      const status = async () => (await mockTrx('calendar_reminders').where({ id: stop }).first('status')).status;
      await save([seen('M900000001'), seen('M900000002')]);
      await save([order('M900000001', { status: 'Canceled' }), order('M900000002')]);
      await pass();
      expect(await status()).toBe('active');
      await save([order('M900000002', { status: 'Canceled' })]);
      await pass();
      expect(await status()).toBe('dismissed');
    });

    test('a canceled one that had been ready does not end the stop of another still being made there, in the order the pass runs', async () => {
      const sam = await insert('technicians', { name: 'Sam Sample', email: `${randomUUID()}@example.invalid`, role: 'technician', active: true });
      const stop = await insert('calendar_reminders', { kind: 'reminder', title: 'Stop at SiteOne (Sarasota)', reminder_date: '2027-01-11', reminder_time: '13:00', duration_minutes: 15, assigned_to_id: sam, created_by_id: sam, status: 'active', stop_key: 'siteone:9', lat: 27.4, lng: -82.4, created_at: at('08T12:00:00') });
      const both = async () => { await endCollectedStops({ conn: mockTrx, now: NOW }); await pass(); return (await mockTrx('calendar_reminders').where({ id: stop }).first('status')).status; };
      await ready('M900000001', at('08T13:00:00'));
      await save([seen('M900000001'), seen('M900000002')]);
      await save([order('M900000001', { status: 'Canceled' }), order('M900000002')]);
      expect(await both()).toBe('active');
      await save([order('M900000002', { status: 'Canceled' })]);
      expect(await both()).toBe('dismissed');
    });

    test('what was canceled before the first look is old news, and a pass that fails is done again', async () => {
      await saveOrders([order('M900000009', { status: 'Canceled' })], { conn: mockTrx, now: NOW });
      await pass();
      expect(raiseAdminAlert).not.toHaveBeenCalled();
      await save([seen('M900000001')]);
      await save([order('M900000001', { status: 'Canceled' })]);
      raiseAdminAlert.mockRejectedValueOnce(new Error('no alert'));
      await pass();
      expect((await row('M900000001')).cancel_handled_at).toBeNull();
      await pass();
      expect((await row('M900000001')).cancel_handled_at).toEqual(NOW);
      expect(await returnCanceledOrders({ conn: () => { throw new Error('down'); } })).toBeUndefined();
    });
  });
});
