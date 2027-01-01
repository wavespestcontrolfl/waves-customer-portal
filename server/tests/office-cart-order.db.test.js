// Order in the office's cart on the migrated PostgreSQL: what is sent, what is refused, when it may no longer be bought, and
// what the office sees of it. Everything is in one transaction that is rolled back; nothing is ever sent to a store.
const { randomUUID } = require('crypto');
const knex = require('knex');

let mockTrx;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../models/db', () => new Proxy(function db() {}, {
  apply: (_target, _this, args) => mockTrx(...args),
  get: (_target, key) => mockTrx[key],
}));
jest.mock('../services/admin-alert-compose', () => ({ ...jest.requireActual('../services/admin-alert-compose'), raiseAdminAlert: jest.fn() }));
const techCart = require('../services/procurement/tech-cart');
const operations = require('../services/inventory-operations');
const { buildOrderCart } = require('../services/procurement/order-cart');
const { dispatchCartOrders } = require('../services/procurement/cart-order-dispatch');
const { _internals: { adapterKeyFor } } = require('../services/procurement/order-dispatch');
const { priceAndBuy } = require('./helpers/cart-two-taps');

jest.setTimeout(60000);
const GATES = { AUTO_ORDER_MAX_PER_ORDER_CENTS: '70000', AUTO_ORDER_MAX_WEEKLY_CENTS: '200000', GATE_TECH_CART_ORDERS: 'true', GATE_OFFICE_CART_ORDERS: 'true', GATE_AUTO_ORDER: 'true', GATE_AUTO_ORDER_SITEONE: 'true', SITEONE_ORDER_RUNNER: 'mac' };
const env = { ...GATES };
const SKIP = !process.env.DATABASE_URL;
(SKIP ? describe.skip : describe)("Order in the office's cart, on PostgreSQL", () => {
  let conn;
  let siteOne;
  const admin = randomUUID();
  const put = async (price = 100, { product = null, source = 'admin_order_screen', store = siteOne.id, metadata = {} } = {}) => {
    const productId = product || randomUUID();
    if (!product) {
      await mockTrx('products_catalog').insert({ id: productId, name: `Synthetic ${productId}`, active: true, tech_selectable: true, category: 'Synthetic', inventory_unit: 'fl_oz', container_size: '10 fl oz', inventory_on_hand: 1 });
      if (price) await mockTrx('vendor_pricing').insert({ id: randomUUID(), product_id: productId, vendor_id: store, vendor_sku: `SKU-${productId.slice(0, 8)}`, price, price_amount: price, shipping_cost: 0, tax_rate: 0, quantity: '10 fl oz', is_best_price: true, is_active: true, approval_status: 'approved' });
    }
    const id = randomUUID();
    await mockTrx('product_restock_requests').insert({ id, product_id: productId, status: 'open', source, requested_quantity: 20, unit: 'fl_oz', created_by: admin, created_by_name: 'Sam Example', metadata: JSON.stringify(metadata) });
    return id;
  };
  const row = (id) => mockTrx('product_restock_requests').where({ id }).first();
  const ask = (requestIds, shownCents = 20000 * requestIds.length, branchId = null) => techCart.orderOfficeCart({ requestIds, shownCents, branchId });
  // Both taps, at a store total 7% above ours.
  const order = async (requestIds) => { await ask(requestIds); return priceAndBuy(mockTrx, { requestId: requestIds[0], totalCents: 21400 * requestIds.length, adminId: admin, env }); };
  const sent = async (id) => (await techCart.readOfficeOrders({ lines: [] })).sent.find((line) => line.requestId === id);
  const notify = jest.fn(async () => ({ id: randomUUID() }));
  // The Mac's run, against a store that sells everything for `total`.
  const mac = (total, { using = env } = {}) => {
    const buy = jest.fn(async ({ beforeSubmit }) => {
      const verdict = await beforeSubmit(total, 'final claim check');
      if (!verdict.ok) throw Object.assign(new Error(verdict.message), { refuse: verdict.reason, clicked: false });
      return { externalOrderNumber: 'TEST-1', amountCents: total, evidence: {} };
    });
    const registry = { siteone: { key: 'siteone', configured: () => true, quotesAtPlace: true, place: buy } };
    return dispatchCartOrders({ conn: mockTrx, registry, env: using, notify, onlyAdapters: ['siteone'] }).then((results) => ({ results, buy }));
  };

  beforeAll(async () => { conn = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  beforeEach(async () => {
    notify.mockClear();
    Object.assign(process.env, GATES);
    mockTrx = await conn.transaction();
    await mockTrx('technicians').insert({ id: admin, name: 'Sam Example' });
    siteOne = (await mockTrx('vendors').select('id', 'name', 'code')).find((vendor) => adapterKeyFor(vendor) === 'siteone');
    await mockTrx('vendors').where({ id: siteOne.id }).update({ active: true });
  });
  afterEach(async () => {
    Object.keys(GATES).forEach((gate) => { delete process.env[gate]; });
    await mockTrx.rollback();
  });
  afterAll(() => conn?.destroy());

  test('two lines are bought at the store total, leave the cart, and are bought together', async () => {
    const ids = [await put(), await put()];
    expect((await techCart.readOfficeOrders({ lines: (await buildOrderCart()).lines })).orderStores).toContain(siteOne.id);
    expect(await order(ids)).toEqual({ state: 'approved' });
    expect((await row(ids[0])).metadata).toMatchObject({ vendorId: siteOne.id, cart: { office: true, by: admin, cents: 20000, maxCents: 21400 } });
    expect((await row(ids[0])).metadata.technicianId).toBeUndefined();
    expect((await buildOrderCart()).lines.filter((line) => ids.includes(line.requestId))).toEqual([]);
    expect(await sent(ids[0])).toMatchObject({ state: 'ordering' });
    await expect(ask(ids)).rejects.toMatchObject({ code: 'cart_changed' }); // a second tap
    const { results, buy } = await mac(42799);
    expect(results).toMatchObject([{ status: 'placed' }]);
    expect(buy).toHaveBeenCalledTimes(1);
    const lines = await Promise.all(ids.map(sent));
    expect(lines).toMatchObject([{ state: 'ordered', orderNumber: 'TEST-1' }, { state: 'ordered', orderNumber: 'TEST-1' }]);
    expect(lines[0].paidCents + lines[1].paidCents).toBe(42799);
  });

  test('a changed price, no price, or a store the portal cannot order from is refused and stays in the cart', async () => {
    const id = await put();
    await expect(ask([id], 19900)).rejects.toMatchObject({ code: 'cart_changed' });
    await expect(ask([await put(null)])).rejects.toMatchObject({ code: 'no_price' });
    process.env.GATE_AUTO_ORDER_SITEONE = 'false';
    await expect(ask([id])).rejects.toMatchObject({ code: 'store_by_hand' });
    expect((await row(id)).source).toBe('admin_order_screen');
  });

  test("the Inventory list says Order only on the lines Order in the cart would send", async () => {
    const [can, unpriced, sentAlready] = [await put(), await put(null), await put(100, { source: 'cart_order' })];
    const [other] = await mockTrx('vendors').insert({ name: 'Synthetic Supply', active: true }).returning('id');
    const byHand = await put(100, { store: other.id });
    const theirs = await put(100, { source: 'tech_cart' });
    const cameIn = await put();
    const all = [can, unpriced, sentAlready, byHand, theirs].map((id) => ({ id, status: 'open' })).concat({ id: cameIn, status: 'open', cameIn: { enough: true } }, { id: await put(), status: 'ordered' });
    expect(await techCart.portalOrderIds(all)).toEqual([can]);
    process.env.GATE_OFFICE_CART_ORDERS = 'false';
    expect(await techCart.portalOrderIds(all)).toEqual([]);
    Object.assign(process.env, { GATE_OFFICE_CART_ORDERS: 'true', GATE_AUTO_ORDER_SITEONE: 'false' });
    expect(await techCart.portalOrderIds(all)).toEqual([]);
  });

  test('the part of an order a store canceled is ordered again while the rest is on its way; anything else on order still stops it', async () => {
    const rest = await put(100, { source: 'auto_reorder', metadata: { lastManualAction: { action: 'mark_ordered' } } });
    await mockTrx('product_restock_requests').where({ id: rest }).update({ status: 'ordered' });
    const product = (await row(rest)).product_id;
    const [part, unrelated] = [await put(100, { product, metadata: { splitFrom: rest } }), await put(100, { product })];
    await expect(ask([part])).rejects.toMatchObject({ code: 'on_order' }); // `unrelated` is another request
    await mockTrx('product_restock_requests').where({ id: part }).update({ status: 'cancelled' });
    await expect(ask([unrelated])).rejects.toMatchObject({ code: 'on_order' }); // and it gets no pass from the link
    await mockTrx('product_restock_requests').where({ id: unrelated }).update({ status: 'cancelled' });
    await mockTrx('product_restock_requests').where({ id: part }).update({ status: 'open' });
    expect(await order([part])).toEqual({ state: 'approved' });
    expect((await mac(21400)).results).toMatchObject([{ status: 'placed' }]);
  });

  test('a product already approved for a technician is not ordered a second time', async () => {
    const theirs = await put(100, { source: 'cart_order', metadata: { vendorId: siteOne.id, cart: { state: 'approved', at: new Date().toISOString() } } });
    const mine = await put(100, { product: (await row(theirs)).product_id });
    await expect(ask([mine])).rejects.toMatchObject({ code: 'on_order' });
  });

  test("the office's orders never use up a technician's week or show in their cart; a technician's line stays theirs", async () => {
    const id = await put();
    await order([id]);
    expect((await techCart.readOfficeApprovals()).spent).toEqual([]);
    expect((await techCart.readTechCart({ techId: admin })).lines).toEqual([]);
    const approved = await put(100, { source: 'tech_order_ask', metadata: { cart: { state: 'approved', at: new Date().toISOString(), cents: 20000, maxCents: 23000 } } });
    await order([approved]);
    expect((await row(approved)).metadata.technicianId).toBe(admin);
    expect((await techCart.readOfficeApprovals()).spent).toMatchObject([{ cents: 21400 }]);
  });

  test('a line still waiting can be removed, and the Mac then leaves it alone', async () => {
    const id = await put();
    await order([id]);
    await operations.updateRestockRequest(id, { action: 'cancel' }, { actorId: admin });
    const { results, buy } = await mac(21400);
    expect(results).toEqual([]);
    expect(buy).not.toHaveBeenCalled();
  });

  test('a waiting line is what the Mac looks for; bought or removed, it is not', async () => {
    const waiting = async () => (await techCart.waitingCartOrders(mockTrx)).filter((id) => [bought, removed, waits].includes(id));
    const sentOne = async () => { const id = await put(); await order([id]); return id; };
    const bought = await sentOne();
    await mac(21400);
    const [removed, waits] = [await sentOne(), await sentOne()];
    expect((await waiting()).sort()).toEqual([removed, waits].sort());
    await operations.updateRestockRequest(removed, { action: 'cancel' }, { actorId: admin });
    expect(await waiting()).toEqual([waits]);
  });

  test('the cart says when the Mac is not listening or could not order', async () => {
    const trouble = async () => (await techCart.readOfficeOrders({ lines: [] })).mac;
    const stamp = (row) => mockTrx('job_health').insert({ job_name: techCart.LISTENER_JOB, ...row }).onConflict('job_name').merge();
    expect(await trouble()).toBe('offline');
    await stamp({ last_status: 'success', updated_at: new Date() });
    expect(await trouble()).toBeNull();
    await stamp({ last_status: 'failed', updated_at: new Date() });
    expect(await trouble()).toBe('failing');
    await stamp({ last_status: 'success', updated_at: new Date(Date.now() - 6 * 60 * 1000) });
    expect(await trouble()).toBe('offline');
  });

  test('the Mac hears a tap only when it commits', async () => {
    const ear = await conn.client.acquireRawConnection();
    const heard = [];
    ear.on('notification', ({ channel }) => heard.push(channel));
    await ear.query(`LISTEN ${techCart.ORDER_CHANNEL}`);
    await order([await put()]);
    await ear.query('SELECT 1');
    expect(heard).toEqual([]); // this test's transaction never commits
    await conn.raw('SELECT pg_notify(?, ?)', [techCart.ORDER_CHANNEL, '']);
    await ear.query('SELECT 1');
    expect(heard).toEqual([techCart.ORDER_CHANNEL]);
    await ear.end();
  });

  test('switched off, what was already sent still shows and nothing new can be ordered', async () => {
    const id = await put();
    await order([id]);
    await put();
    delete process.env.GATE_OFFICE_CART_ORDERS;
    const { lines } = await buildOrderCart();
    expect(lines.length).toBeGreaterThan(0);
    expect((await techCart.readOfficeOrders({ lines })).orderStores).toEqual([]);
    expect(await sent(id)).toMatchObject({ state: 'ordering' });
  });

  test('a sent line keeps the store it went to when the best price moves to another', async () => {
    const id = await put();
    await order([id]);
    const other = randomUUID();
    await mockTrx('vendors').insert({ id: other, name: `Synthetic store ${other}`, active: true });
    const product = (await row(id)).product_id;
    await mockTrx('vendor_pricing').where({ product_id: product }).update({ is_best_price: false });
    await mockTrx('vendor_pricing').insert({ id: randomUUID(), product_id: product, vendor_id: other, vendor_sku: 'SKU2', price: 50, price_amount: 50, shipping_cost: 0, tax_rate: 0, quantity: '10 fl oz', is_best_price: true, is_active: true, approval_status: 'approved', vendor_product_url: 'https://other.example.com/x' });
    expect(await sent(id)).toMatchObject({ store: { id: siteOne.id, name: siteOne.name }, url: null }); // while it waits
    await mac(21400);
    expect(await sent(id)).toMatchObject({ state: 'ordered', store: { id: siteOne.id }, url: null });
  });

  test('once SiteOne emails that it is ready, the line says so with that number, and then that it was picked up', async () => {
    const id = await put();
    await order([id]);
    await mac(21400);
    const soon = (minutes) => new Date(Date.now() + minutes * 60 * 1000);
    await mockTrx('emails').insert({
      gmail_id: randomUUID(), gmail_thread_id: randomUUID(), from_address: 'customersupport@ec.siteone.com', subject: 'Your SiteOne order #M900000001 is ready to go.', received_at: soon(1),
      authentication_results: 'mx.google.com; dkim=pass header.i=@ec.siteone.com',
    });
    expect(await sent(id)).toMatchObject({ state: 'ready', orderNumber: 'M900000001', paidCents: 21400 });
    await require('../services/procurement/siteone-ready').pickUp({ number: 'M900000001', now: soon(2), conn: mockTrx });
    expect(await sent(id)).toMatchObject({ state: 'picked_up', orderNumber: 'M900000001' });
  });

  describe('with two SiteOne branches', () => {
    const { branchEnvs } = require('../services/procurement/siteone-branches');
    const branched = { ...env, SITEONE_APPROVED_STORE_ID: '238', SITEONE_CDP_URL: 'http://127.0.0.1:9222', SITEONE_BRANCHES: '238|Lakewood Ranch;9|Sarasota|Sarasota,9' };
    beforeEach(() => { process.env.SITEONE_BRANCHES = branched.SITEONE_BRANCHES; });
    afterEach(() => { delete process.env.SITEONE_BRANCHES; });
    test('an order is bought only at the branch that was picked, and the cart says which', async () => {
      const far = await put();
      expect((await techCart.readOfficeOrders({ lines: (await buildOrderCart()).lines })).pickup).toEqual({ storeId: siteOne.id, usual: '238', branches: [{ id: '238', name: 'Lakewood Ranch' }, { id: '9', name: 'Sarasota' }] });
      const [own, other] = branchEnvs(branched);
      await ask([far], 20000, '9');
      await priceAndBuy(mockTrx, { requestId: far, totalCents: 21400, adminId: admin, env: other });
      const near = await put();
      await ask([near], 20000, '238');
      await priceAndBuy(mockTrx, { requestId: near, totalCents: 21400, adminId: admin, env: own });
      expect(await sent(far)).toMatchObject({ state: 'ordering', branch: 'Sarasota' });
      expect([(await mac(21400, { using: own })).buy.mock.calls.length, (await sent(near)).state, (await sent(far)).state]).toEqual([1, 'ordered', 'ordering']);
      expect([(await mac(21400, { using: other })).buy.mock.calls.length, (await sent(far)).state]).toEqual([1, 'ordered']);
    });

    test('no branch, or one that is gone, is refused and stays in the cart', async () => {
      const id = await put();
      await expect(ask([id])).rejects.toMatchObject({ code: 'branch_unknown' });
      await expect(ask([id], 20000, '1037')).rejects.toMatchObject({ code: 'branch_unknown' });
      expect((await row(id)).source).toBe('admin_order_screen');
    });

    test('a picked branch is never dropped: refused when the choice is gone, kept when the store is bought by hand', async () => {
      const [office, tech] = [await put(), await put(100, { source: 'tech_cart' })];
      const theyAsk = () => techCart.orderCart({ requestIds: [tech], techId: admin, techName: 'Sam Example', branchId: '9' });
      delete process.env.SITEONE_BRANCHES;
      await expect(ask([office], 20000, '9')).rejects.toMatchObject({ code: 'branch_unknown' });
      await expect(theyAsk()).rejects.toMatchObject({ code: 'branch_unknown' });
      process.env.SITEONE_BRANCHES = branched.SITEONE_BRANCHES;
      delete process.env.GATE_AUTO_ORDER_SITEONE;
      await theyAsk();
      expect((await row(tech)).metadata.branchStoreId).toBe('9');
    });

    test('what a technician asked for at a branch is not priced at another one when the list of branches is gone', async () => {
      const id = await put(100, { source: 'tech_cart' });
      await techCart.orderCart({ requestIds: [id], techId: admin, techName: 'Sam Example', branchId: '9' });
      const { quote } = (await row(id)).metadata;
      delete process.env.SITEONE_BRANCHES;
      await expect(techCart.decideCart({ requestIds: [id], approve: true, adminId: admin })).rejects.toMatchObject({ code: 'branch_unknown' });
      expect((await row(id)).metadata).toMatchObject({ branchStoreId: '9', quote: { id: quote.id, branchStoreId: '9' } });
    });

    test("a technician starts on their own branch, and the office buys at the one they picked", async () => {
      await mockTrx('technicians').where({ id: admin }).update({ supply_store: 'SiteOne Sarasota' });
      const id = await put(300, { source: 'tech_cart' });
      expect((await techCart.readTechCart({ techId: admin })).pickup).toMatchObject({ usual: '9' });
      expect(await techCart.orderCart({ requestIds: [id], techId: admin, techName: 'Sam Example', branchId: '9' })).toMatchObject({ state: 'asked', why: null });
      expect((await techCart.readOfficeApprovals()).asked.find((line) => line.requestId === id)).toMatchObject({ branch: 'Sarasota' });
      await priceAndBuy(mockTrx, { requestId: id, totalCents: 64200, adminId: admin, env: branchEnvs(branched)[1] });
      expect(await row(id)).toMatchObject({ source: 'cart_order', metadata: { branchStoreId: '9' } });
    });
  });
});
