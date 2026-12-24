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
const { dispatchRestockOrder, _internals: { adapterKeyFor } } = require('../services/procurement/order-dispatch');

jest.setTimeout(60000);
const HOUR = 3600 * 1000;
const GATES = { GATE_OFFICE_CART_ORDERS: 'true', GATE_AUTO_ORDER: 'true', GATE_AUTO_ORDER_SITEONE: 'true', SITEONE_ORDER_RUNNER: 'mac' };
const env = { ...GATES, AUTO_ORDER_MAX_PER_ORDER_CENTS: '40000', AUTO_ORDER_MAX_MONTHLY_CENTS: '90000' };
const SKIP = !process.env.DATABASE_URL;
(SKIP ? describe.skip : describe)("Order in the office's cart, on PostgreSQL", () => {
  let conn;
  let siteOne;
  const admin = randomUUID();
  const put = async (price = 100, { product = null, source = 'admin_order_screen', store = siteOne.id, metadata = {} } = {}) => {
    const productId = product || randomUUID();
    if (!product) {
      await mockTrx('products_catalog').insert({ id: productId, name: `Synthetic ${productId}`, active: true, tech_selectable: true, category: 'Synthetic', inventory_unit: 'fl_oz', container_size: '10 fl oz', inventory_on_hand: 1 });
      if (price) await mockTrx('vendor_pricing').insert({ id: randomUUID(), product_id: productId, vendor_id: store, vendor_sku: 'SKU1', price, price_amount: price, shipping_cost: 0, tax_rate: 0, quantity: '10 fl oz', is_best_price: true, is_active: true, approval_status: 'approved' });
    }
    const id = randomUUID();
    await mockTrx('product_restock_requests').insert({ id, product_id: productId, status: 'open', source, requested_quantity: 20, unit: 'fl_oz', created_by: admin, created_by_name: 'Sam Example', metadata: JSON.stringify(metadata) });
    return id;
  };
  const row = (id) => mockTrx('product_restock_requests').where({ id }).first();
  const order = (requestIds, shownCents = 20000 * requestIds.length) => techCart.orderOfficeCart({ requestIds, shownCents, adminId: admin });
  const sent = async (id) => (await techCart.readOfficeOrders({ lines: [] })).sent.find((line) => line.requestId === id);
  const notify = jest.fn(async () => ({ id: randomUUID() }));
  const mac = (id, { total = 21400, using = env, now = new Date(), place = null } = {}) => {
    const buy = place || jest.fn(async ({ beforeSubmit }) => {
      const verdict = await beforeSubmit(total);
      if (!verdict.ok) throw Object.assign(new Error(verdict.message), { refuse: verdict.reason });
      return { externalOrderNumber: 'TEST-1', amountCents: total, evidence: {} };
    });
    const adapters = { siteone: { key: 'siteone', configured: () => true, quotesAtPlace: true, packagedQuantity: true, preSubmitTotal: 'vendor', place: buy } };
    return dispatchRestockOrder(id, { conn: mockTrx, adapters, env: using, notify, now }).then((result) => ({ result, buy }));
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

  test('two lines are sent at the total shown, leave the cart, and are bought once each', async () => {
    const ids = [await put(), await put()];
    expect((await techCart.readOfficeOrders({ lines: (await buildOrderCart()).lines })).orderStores).toContain(siteOne.id);
    expect(await order(ids)).toEqual({ state: 'approved' });
    expect((await row(ids[0])).metadata).toMatchObject({ vendorId: siteOne.id, cart: { office: true, by: admin, cents: 20000, maxCents: 24000 } });
    expect((await row(ids[0])).metadata.technicianId).toBeUndefined();
    expect((await buildOrderCart()).lines.filter((line) => ids.includes(line.requestId))).toEqual([]);
    expect(await sent(ids[0])).toMatchObject({ state: 'ordering' });
    await expect(order(ids)).rejects.toMatchObject({ code: 'cart_changed' }); // a second tap
    const { result, buy } = await mac(ids[0]);
    expect(result.status).toBe('placed');
    expect(buy).toHaveBeenCalledTimes(1);
    expect(await sent(ids[0])).toMatchObject({ state: 'ordered', orderNumber: 'TEST-1', paidCents: 21400 });
  });

  test('a changed price, no price, or a store the portal cannot order from is refused and stays in the cart', async () => {
    const id = await put();
    await expect(order([id], 19900)).rejects.toMatchObject({ code: 'cart_changed' });
    await expect(order([await put(null)])).rejects.toMatchObject({ code: 'no_price' });
    process.env.GATE_AUTO_ORDER_SITEONE = 'false';
    await expect(order([id])).rejects.toMatchObject({ code: 'store_by_hand' });
    expect((await row(id)).source).toBe('admin_order_screen');
  });

  test('a product already approved for a technician is not ordered a second time', async () => {
    const theirs = await put(100, { source: 'cart_order', metadata: { vendorId: siteOne.id, cart: { state: 'approved', at: new Date().toISOString() } } });
    const mine = await put(100, { product: (await row(theirs)).product_id });
    await expect(order([mine])).rejects.toMatchObject({ code: 'on_order' });
  });

  test("the office's orders never use up a technician's week or show in their cart; a technician's line stays theirs", async () => {
    const id = await put();
    await order([id]);
    expect((await techCart.readOfficeApprovals()).spent).toEqual([]);
    expect((await techCart.readTechCart({ techId: admin })).lines).toEqual([]);
    const approved = await put(100, { source: 'tech_order_ask', metadata: { cart: { state: 'approved', at: new Date().toISOString(), cents: 20000, maxCents: 24000 } } });
    await order([approved]);
    expect((await row(approved)).metadata.technicianId).toBe(admin);
    expect((await techCart.readOfficeApprovals()).spent).toMatchObject([{ cents: 20000 }]);
  });

  test('switched off, the office is told to buy it, and switching it back on never buys it too', async () => {
    const id = await put();
    await order([id]);
    const off = await mac(id, { using: { ...env, GATE_OFFICE_CART_ORDERS: 'false', GATE_TECH_CART_ORDERS: 'true' } });
    expect(off.result).toMatchObject({ skipped: 'vendor_gated', belled: true });
    expect(await sent(id)).toMatchObject({ state: 'stopped' });
    const on = await mac(id);
    expect(on.result.skipped).toBe('handed_to_office');
    expect([off.buy, on.buy].every((buy) => !buy.mock.calls.length)).toBe(true);
  });

  test('a test run buys nothing, and a tap older than 36 hours is never bought for real', async () => {
    const id = await put();
    await order([id]);
    await mac(id, { place: async () => ({ dryRun: true, amountCents: 21400, evidence: {} }) });
    expect(await sent(id)).toMatchObject({ state: 'test' });
    const late = await mac(id, { now: new Date(Date.now() + 37 * HOUR) });
    expect(late.result.skipped).toBe('approval_expired');
    expect(late.buy).not.toHaveBeenCalled();
  });

  test('checkout above what was approved stops with the reason, and can then be bought by hand', async () => {
    const id = await put();
    await order([id]);
    await mac(id, { total: 24100 });
    expect(await sent(id)).toMatchObject({ state: 'stopped', why: 'Over the order limit' });
    await operations.updateRestockRequest(id, { action: 'mark_ordered' }, { actorId: admin });
    expect(await sent(id)).toMatchObject({ state: 'ordered' });
  });

  test('an order the store may have cannot be bought or removed by hand', async () => {
    const id = await put();
    await order([id]);
    await mac(id, { place: async ({ beforeSubmit }) => { await beforeSubmit(21400); throw Object.assign(new Error('no answer'), { ambiguous: true }); } });
    expect(await sent(id)).toMatchObject({ state: 'check' });
    await expect(operations.updateRestockRequest(id, { action: 'mark_ordered' }, { actorId: admin })).rejects.toMatchObject({ code: 'auto_order_out' });
  });

  test('a line still waiting can be removed, and the Mac then leaves it alone', async () => {
    const id = await put();
    await order([id]);
    await operations.updateRestockRequest(id, { action: 'cancel' }, { actorId: admin });
    const { result, buy } = await mac(id);
    expect(result.skipped).toBe('not_open_auto_request');
    expect(buy).not.toHaveBeenCalled();
  });

  test('a waiting line is what the Mac looks for; tried, removed or handed over, it is not', async () => {
    const [tested, handed, removed, waits] = [await put(), await put(), await put(), await put()];
    await order([tested, handed, removed, waits]);
    const waiting = async () => (await techCart.waitingCartOrders(mockTrx)).filter((id) => [tested, handed, removed, waits].includes(id));
    expect((await waiting()).sort()).toEqual([tested, handed, removed, waits].sort());
    await mac(tested, { place: async () => ({ dryRun: true, amountCents: 21400, evidence: {} }) });
    await mac(handed, { using: { ...env, GATE_OFFICE_CART_ORDERS: 'false' } });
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

  test("a line that sat in the cart for days still gets the Mac's full time from the tap", async () => {
    const id = await put();
    await mockTrx('product_restock_requests').where({ id }).update({ created_at: new Date(Date.now() - 72 * HOUR) });
    await order([id]);
    const server = (now) => dispatchRestockOrder(id, { conn: mockTrx, adapters: { siteone: { remoteRunner: 'mac' } }, env, notify, now });
    expect(await server(new Date())).toEqual({ requestId: id, skipped: 'remote_runner' });
    expect((await row(id)).metadata.macHandedOffAt).toBeUndefined();
    expect(await server(new Date(Date.now() + 31 * HOUR))).toMatchObject({ macHandedOff: true });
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
    await mac(id);
    expect(await sent(id)).toMatchObject({ state: 'ordered', store: { id: siteOne.id }, url: null });
  });

  describe('with two SiteOne branches', () => {
    const { branchEnvs } = require('../services/procurement/siteone-branches');
    const branched = { ...env, SITEONE_APPROVED_STORE_ID: '238', SITEONE_CDP_URL: 'http://127.0.0.1:9222', SITEONE_BRANCHES: '238|Lakewood Ranch;9|Sarasota|Sarasota,9|http://127.0.0.1:9223' };
    beforeEach(() => { process.env.SITEONE_BRANCHES = branched.SITEONE_BRANCHES; });
    afterEach(() => { delete process.env.SITEONE_BRANCHES; });
    const pass = (id, using) => {
      const place = jest.fn(async ({ beforeSubmit }) => { await beforeSubmit(21400); return { externalOrderNumber: 'TEST-1', amountCents: 21400, evidence: {} }; });
      const adapters = { siteone: { key: 'siteone', configured: () => true, quotesAtPlace: true, packagedQuantity: true, preSubmitTotal: 'vendor', place } };
      return dispatchRestockOrder(id, { conn: mockTrx, adapters, env: using, notify, now: new Date(), onlyAdapters: ['siteone'] }).then((result) => result.skipped || result.status);
    };

    test('an order is bought only at the branch that was picked, and the cart says which', async () => {
      const [far, near] = [await put(), await put()];
      expect((await techCart.readOfficeOrders({ lines: (await buildOrderCart()).lines })).pickup).toEqual({ storeId: siteOne.id, usual: '238', branches: [{ id: '238', name: 'Lakewood Ranch' }, { id: '9', name: 'Sarasota' }] });
      await techCart.orderOfficeCart({ requestIds: [far], shownCents: 20000, adminId: admin, branchId: '9' });
      await techCart.orderOfficeCart({ requestIds: [near], shownCents: 20000, adminId: admin, branchId: '238' });
      expect(await sent(far)).toMatchObject({ state: 'ordering', branch: 'Sarasota' });
      const [own, other] = branchEnvs(branched);
      expect([await pass(far, own), await pass(near, other)]).toEqual(['out_of_scope', 'out_of_scope']);
      expect([await pass(far, other), await pass(near, own)]).toEqual(['placed', 'placed']);
    });

    test('no branch, or one that is gone, is refused and stays in the cart', async () => {
      const id = await put();
      await expect(order([id])).rejects.toMatchObject({ code: 'branch_unknown' });
      await expect(techCart.orderOfficeCart({ requestIds: [id], shownCents: 20000, adminId: admin, branchId: '1037' })).rejects.toMatchObject({ code: 'branch_unknown' });
      expect((await row(id)).source).toBe('admin_order_screen');
    });

    test('a picked branch is never dropped: refused when the choice is gone, kept when the store is bought by hand', async () => {
      const [office, tech] = [await put(), await put(100, { source: 'tech_cart' })];
      const ask = () => techCart.orderCart({ requestIds: [tech], techId: admin, techName: 'Sam Example', branchId: '9' });
      delete process.env.SITEONE_BRANCHES;
      await expect(techCart.orderOfficeCart({ requestIds: [office], shownCents: 20000, adminId: admin, branchId: '9' })).rejects.toMatchObject({ code: 'branch_unknown' });
      await expect(ask()).rejects.toMatchObject({ code: 'branch_unknown' });
      process.env.SITEONE_BRANCHES = branched.SITEONE_BRANCHES;
      delete process.env.GATE_AUTO_ORDER_SITEONE;
      await ask();
      expect((await row(tech)).metadata.branchStoreId).toBe('9');
    });

    test("a technician starts on their own branch, and the office's Approve keeps what they picked", async () => {
      await mockTrx('technicians').where({ id: admin }).update({ supply_store: 'SiteOne Sarasota' });
      const id = await put(600, { source: 'tech_cart' });
      expect((await techCart.readTechCart({ techId: admin })).pickup).toMatchObject({ usual: '9' });
      expect(await techCart.orderCart({ requestIds: [id], techId: admin, techName: 'Sam Example', branchId: '9' })).toMatchObject({ state: 'asked', why: 'over_limit' });
      expect((await techCart.readOfficeApprovals()).asked.find((line) => line.requestId === id)).toMatchObject({ branch: 'Sarasota' });
      await techCart.decideCart({ requestIds: [id], approve: true, adminId: admin });
      expect(await row(id)).toMatchObject({ source: 'cart_order', metadata: { branchStoreId: '9' } });
    });
  });
});
