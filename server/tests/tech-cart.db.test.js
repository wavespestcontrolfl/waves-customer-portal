// A technician's cart on the migrated PostgreSQL: what goes through on their own tap, what waits for the office, and what
// counts toward the week. Everything is written in one transaction that is rolled back; nothing is ever sent to a store.
const { randomUUID } = require('crypto');
const knex = require('knex');

let mockTrx;
const mockStores = new Set();
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../models/db', () => new Proxy(function db() {}, {
  apply: (_target, _this, args) => mockTrx(...args),
  get: (_target, key) => mockTrx[key],
}));
jest.mock('../services/admin-alert-compose', () => ({ ...jest.requireActual('../services/admin-alert-compose'), raiseAdminAlert: jest.fn() }));
jest.mock('../services/procurement/order-dispatch', () => ({
  ...jest.requireActual('../services/procurement/order-dispatch'), canAutoOrder: jest.fn(async ({ vendorId }) => mockStores.has(vendorId)),
}));
const { raiseAdminAlert } = require('../services/admin-alert-compose');
const techCart = require('../services/procurement/tech-cart');
const { buildOrderCart } = require('../services/procurement/order-cart');
const { dispatchCartOrders } = require('../services/procurement/cart-order-dispatch');

jest.setTimeout(60000);
const SKIP = !process.env.DATABASE_URL;
(SKIP ? describe.skip : describe)('the technician cart, on PostgreSQL', () => {
  let conn;
  const tech = randomUUID();
  const other = randomUUID();
  const auto = randomUUID();
  const byHand = randomUUID();
  const put = async (price, { store = auto, by = tech, containers = 1 } = {}) => {
    const productId = randomUUID();
    const id = randomUUID();
    await mockTrx('products_catalog').insert({ id: productId, name: `Synthetic ${productId}`, active: true, tech_selectable: true, category: 'Synthetic', inventory_unit: 'fl_oz', container_size: '10 fl oz', inventory_on_hand: 1 });
    if (price) await mockTrx('vendor_pricing').insert({ id: randomUUID(), product_id: productId, vendor_id: store, price, price_amount: price, shipping_cost: 0, tax_rate: 0, quantity: '10 fl oz', is_best_price: true, is_active: true, approval_status: 'approved' });
    await mockTrx('product_restock_requests').insert({ id, product_id: productId, status: 'open', source: 'tech_cart', requested_quantity: 10 * containers, unit: 'fl_oz', created_by: by, created_by_name: 'Sam Example' });
    return id;
  };
  const row = (id) => mockTrx('product_restock_requests').where({ id }).first();
  const spentBy = async (id) => (await techCart.readOfficeApprovals()).spent.find((s) => s.techId === id)?.cents;
  const order = (...requestIds) => techCart.orderCart({ requestIds, techId: tech, techName: 'Sam Example' });

  beforeAll(async () => { conn = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  beforeEach(async () => {
    raiseAdminAlert.mockClear();
    mockTrx = await conn.transaction();
    mockStores.clear();
    mockStores.add(auto);
    await mockTrx('technicians').insert([{ id: tech, name: 'Sam Example' }, { id: other, name: 'Jo Example' }]);
    await mockTrx('vendors').insert([{ id: auto, name: 'Synthetic Auto', active: true }, { id: byHand, name: 'Synthetic Hand', active: true }]);
  });
  afterEach(() => mockTrx.rollback());
  afterAll(() => conn?.destroy());

  test('inside the limit it goes to the order robot, with the store and the most it may cost', async () => {
    const id = await put(100, { containers: 2 });
    expect(await order(id)).toEqual({ state: 'approved', why: null });
    expect(await row(id)).toMatchObject({ source: 'cart_order', status: 'open', metadata: { vendorId: auto, technicianId: tech, cart: { state: 'approved', cents: 20000, maxCents: 23000, by: tech } } });
    expect(raiseAdminAlert).not.toHaveBeenCalled();
    expect(await techCart.readTechCart({ techId: tech })).toMatchObject({ lines: [{ requestId: id, state: 'approved' }] });
    expect(await spentBy(tech)).toBe(20000);
  });

  test('exactly $500 goes through; one more dollar waits for the office with one alert', async () => {
    const whole = [await put(300), await put(200)];
    expect((await order(...whole)).state).toBe('approved');
    // No room above the limit at checkout: the two may not come to more than $500 together.
    expect((await Promise.all(whole.map(row))).map((r) => r.metadata.cart.maxCents)).toEqual([30000, 20000]);
    const over = await put(1);
    expect(await order(over)).toEqual({ state: 'asked', why: 'over_limit' });
    expect(await row(over)).toMatchObject({ source: 'tech_cart', metadata: { cart: { state: 'asked' } } });
    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
  });

  test('until an order is placed, the most it may cost is what counts toward the limit', async () => {
    const first = await put(300);
    await order(first);
    expect(await spentBy(tech)).toBe(30000);
    const second = await put(160);
    expect((await techCart.readTechCart({ techId: tech })).lines.find((l) => l.requestId === second).why).toBe('over_limit'); // 345 + 160
    await mockTrx('vendor_orders').insert({ restock_request_id: first, vendor_id: auto, adapter: 'siteone', status: 'placed', amount_cents: 32100, placed_at: new Date() });
    expect((await order(second)).state).toBe('approved'); // 321 + 160
    expect((await row(second)).metadata.cart.maxCents).toBe(17900);
  });

  test('fertilizer a technician orders in July keeps its price and goes through', async () => {
    const id = await put(50);
    await mockTrx('products_catalog').where({ id: (await row(id)).product_id }).update({ category: 'fertilizer', analysis_n: 24 });
    const now = new Date('2027-07-06T15:00:00Z');
    expect(await techCart.orderCart({ requestIds: [id], techId: tech, techName: 'Sam Example', now })).toEqual({ state: 'approved', why: null });
    expect((await row(id)).metadata.cart.cents).toBe(5000);
  });

  test('no price, or a store the portal cannot order from, waits for the office', async () => {
    expect((await order(await put(null))).why).toBe('no_price');
    expect((await order(await put(20, { store: byHand }))).why).toBe('store_by_hand');
  });

  test('last week, a declined line and another technician do not use up the limit; a placed order counts what it cost', async () => {
    const lastWeek = await put(400);
    await order(lastWeek);
    await mockTrx.raw("update product_restock_requests set metadata = jsonb_set(metadata, '{cart,at}', to_jsonb((now() - interval '8 days')::text)) where id = ?", [lastWeek]);
    const placed = await put(100);
    await order(placed);
    await mockTrx('vendor_orders').insert({ restock_request_id: placed, vendor_id: auto, adapter: 'siteone', status: 'placed', amount_cents: 10700, placed_at: new Date() });
    await techCart.orderCart({ requestIds: [await put(450, { by: other })], techId: other, techName: 'Jo Example' });
    expect(await spentBy(tech)).toBe(10700);
  });

  test('the technician sees why a store says Ask, and never a price', async () => {
    const lineFor = async (id) => (await techCart.readTechCart({ techId: tech })).lines.find((l) => l.requestId === id);
    const [cheap, hand] = [await put(100), await put(20, { store: byHand })];
    expect([(await lineFor(cheap)).why, (await lineFor(hand)).why]).toEqual([null, 'store_by_hand']);
    await put(450);
    expect((await lineFor(cheap)).why).toBe('over_limit');
    expect(JSON.stringify(await techCart.readTechCart({ techId: tech }))).not.toMatch(/cents|cost|price|shipping/i);
  });

  test('approve sends it on, or to the office cart when the store is bought by hand; decline takes it off', async () => {
    const [big, hand, no] = [await put(600), await put(20, { store: byHand }), await put(700)];
    for (const id of [big, hand, no]) await order(id);
    expect((await buildOrderCart()).lines.filter((l) => [big, hand, no].includes(l.requestId))).toEqual([]);
    expect((await techCart.readOfficeApprovals()).asked.map((l) => l.requestId).sort()).toEqual([big, hand, no].sort());
    await techCart.decideCart({ requestIds: [big], approve: true, adminId: other });
    await techCart.decideCart({ requestIds: [hand], approve: true, adminId: other });
    await techCart.decideCart({ requestIds: [no], approve: false, adminId: other });
    // The office approved them, and they are still the technician's purchases.
    expect([(await row(big)).metadata.technicianId, (await row(hand)).metadata.technicianId]).toEqual([tech, tech]);
    expect([(await row(big)).source, (await row(hand)).source, (await row(no)).status]).toEqual(['cart_order', 'tech_order_ask', 'cancelled']);
    expect((await buildOrderCart()).lines.map((l) => l.requestId)).toContain(hand);
    expect((await techCart.readTechCart({ techId: tech })).lines.find((l) => l.requestId === hand)).toMatchObject({ state: 'approved' });
    expect((await techCart.readOfficeApprovals()).spent).toEqual([{ techId: tech, name: 'Sam Example', cents: 62000 }]);
  });

  test('a line nobody sent yet does not stop anyone else; once sent, a second order of it waits for the office', async () => {
    const { findLiveRestockRequest } = require('../services/procurement/live-restock-request');
    const { orderStateFor, listRestockRequests, countActiveRestockRequests } = require('../services/inventory-restock-queue');
    const before = await countActiveRestockRequests();
    const mine = await put(50);
    const listed = async () => (await listRestockRequests({ requestId: mine })).requests.length;
    expect([await listed(), await countActiveRestockRequests()]).toEqual([0, before]);
    const productId = (await row(mine)).product_id;
    expect(await findLiveRestockRequest(mockTrx, productId)).toBeUndefined();
    expect(await findLiveRestockRequest(mockTrx, productId, { preferActorId: other })).toBeUndefined();
    expect((await findLiveRestockRequest(mockTrx, productId, { preferActorId: tech })).id).toBe(mine);
    expect((await orderStateFor([productId], { isAdmin: false, actorId: other })).get(productId)).toMatchObject({ onList: null, request: null });
    const theirs = randomUUID();
    await mockTrx('product_restock_requests').insert({ id: theirs, product_id: productId, status: 'open', source: 'tech_cart', requested_quantity: 10, unit: 'fl_oz', created_by: other, created_by_name: 'Jo Example' });
    expect((await order(mine)).state).toBe('approved');
    expect([await listed(), await countActiveRestockRequests()]).toEqual([1, before + 1]);
    expect((await findLiveRestockRequest(mockTrx, productId)).id).toBe(mine);
    expect(await techCart.orderCart({ requestIds: [theirs], techId: other, techName: 'Jo Example' })).toEqual({ state: 'asked', why: 'on_order' });
    const comingOf = async () => (await techCart.readOfficeApprovals()).asked.find((line) => line.requestId === theirs).coming;
    expect(await comingOf()).toBe(true);
    await mockTrx('product_restock_requests').where({ id: mine }).update({ status: 'cancelled' });
    expect(await comingOf()).toBe(false);
    await mockTrx('product_restock_requests').where({ id: mine }).update({ status: 'open' });
    expect(await techCart.decideCart({ requestIds: [theirs], approve: true, adminId: tech })).toEqual({ state: 'approved', byPortal: false });
  });

  test('rows are locked in the order a count change locks them, and the store is checked outside the transaction', async () => {
    const { canAutoOrder } = require('../services/procurement/order-dispatch');
    const ids = [await put(50), await put(700)];
    const locks = [];
    mockTrx.on('query', ({ sql }) => { if (/for update/.test(sql)) locks.push(/from "(\w+)"/.exec(sql)[1]); });
    const taken = async (run) => { locks.length = 0; await run(); return locks.filter((table) => /requests|catalog/.test(table)); };
    canAutoOrder.mockClear();
    const inOrder = ['product_restock_requests', 'products_catalog'];
    expect(await taken(() => techCart.changeTechLine({ requestId: ids[0], techId: tech, count: 1, sizeKey: 'pack:10:fl_oz', expectedQuantity: 10 }))).toEqual(inOrder);
    expect(await taken(() => order(ids[0]))).toEqual(inOrder);
    await order(ids[1]);
    expect(await taken(() => techCart.decideCart({ requestIds: [ids[1]], approve: true, adminId: other }))).toEqual(inOrder);
    expect(canAutoOrder.mock.calls).toHaveLength(3);
    expect(canAutoOrder.mock.calls.every(([given]) => given.conn === undefined)).toBe(true);
  });

  test("a second tap, someone else's line, or a mix of stores is refused", async () => {
    const id = await put(50);
    await order(id);
    await expect(order(id)).rejects.toMatchObject({ code: 'cart_changed' });
    await expect(order(await put(50, { by: other }))).rejects.toMatchObject({ code: 'cart_changed' });
    await expect(order(await put(50), await put(50, { store: byHand }))).rejects.toMatchObject({ code: 'one_store' });
  });

  test('a technician steps and removes only a line still in their own cart', async () => {
    const id = await put(50);
    const change = (fields) => techCart.changeTechLine({ requestId: id, techId: tech, sizeKey: 'pack:10:fl_oz', expectedQuantity: 10, ...fields });
    await expect(change({ techId: other, count: 2 })).rejects.toMatchObject({ code: 'cart_changed' });
    await change({ count: 2 });
    expect(Number((await row(id)).requested_quantity)).toBe(20);
    await order(await put(500)); // the limit is used up, so the next one waits for the office
    await order(id);
    await expect(change({ count: 3, expectedQuantity: 20 })).rejects.toMatchObject({ code: 'cart_changed' });
    await expect(change({ count: 0, expectedQuantity: 20 })).rejects.toMatchObject({ code: 'cart_changed' });
    const taken = await put(50);
    await change({ requestId: taken, count: 0 });
    expect((await row(taken)).status).toBe('cancelled');
  });

  test('one alert for several products stays until the last is decided', async () => {
    const ids = [await put(600), await put(700)];
    await order(...ids);
    const alert = randomUUID();
    await mockTrx('notifications').insert({ id: alert, recipient_type: 'admin', category: 'alert', title: 'Synthetic', body: 'Synthetic', metadata: JSON.stringify({ dedupeKey: `tech-cart:${[...ids].sort()[0]}`, restockRequestIds: ids }) });
    const closed = async () => (await mockTrx('notifications').where({ id: alert }).first('metadata')).metadata.autoCleared === true;
    await techCart.decideCart({ requestIds: [[...ids].sort()[0]], approve: true, adminId: other });
    expect(await closed()).toBe(false);
    await techCart.decideCart({ requestIds: [[...ids].sort()[1]], approve: false, adminId: other });
    expect(await closed()).toBe(true);
  });

  // The real dispatcher with a stand-in store: how the order is placed once the lines left the cart.
  describe('placing it', () => {
    const env = { GATE_TECH_CART_ORDERS: 'true', AUTO_ORDER_MAX_PER_ORDER_CENTS: '40000', AUTO_ORDER_MAX_MONTHLY_CENTS: '90000' };
    const gates = ['GATE_AUTO_ORDER', 'GATE_AUTO_ORDER_SITEONE'];
    beforeEach(() => gates.forEach((gate) => { process.env[gate] = 'true'; }));
    afterEach(() => gates.forEach((gate) => { delete process.env[gate]; }));
    const checkout = async (totalCents, { before = async () => {}, using = env, now } = {}) => {
      const { _internals: { adapterKeyFor } } = require('../services/procurement/order-dispatch');
      const siteOne = (await mockTrx('vendors').select('id', 'name', 'code')).find((vendor) => adapterKeyFor(vendor) === 'siteone');
      mockStores.add(siteOne.id);
      const id = await put(100, { store: siteOne.id, containers: 2 });
      await mockTrx('vendor_pricing').where({ vendor_id: siteOne.id, product_id: (await row(id)).product_id }).update({ vendor_sku: 'SKU1' });
      await order(id);
      await before(id);
      const notify = jest.fn(async () => ({ id: randomUUID() }));
      const place = jest.fn(async ({ beforeSubmit }) => {
        const verdict = await beforeSubmit(totalCents, 'final claim check');
        if (!verdict.ok) throw Object.assign(new Error(verdict.message), { refuse: verdict.reason, clicked: false });
        return { externalOrderNumber: 'TEST-1', amountCents: totalCents, evidence: {} };
      });
      const adapters = { siteone: { key: 'siteone', configured: () => true, quotesAtPlace: true, packagedQuantity: true, preSubmitTotal: 'vendor', place } };
      const [result] = await dispatchCartOrders({ conn: mockTrx, registry: adapters, env: using, notify, onlyAdapters: ['siteone'], ...(now ? { clock: () => now } : {}) });
      return { id, place, notify, result, ledger: await mockTrx('vendor_orders').where({ restock_request_id: id }).first() };
    };

    test('two containers are ordered once, and the store total counts toward the week', async () => {
      const { id, place, result, ledger } = await checkout(21400);
      expect(result.status).toBe('placed');
      expect(place).toHaveBeenCalledTimes(1);
      expect(place.mock.calls[0][0]).toMatchObject({ lines: [{ vendorSku: 'SKU1', quantity: 2 }] });
      expect(ledger).toMatchObject({ status: 'placed', external_order_number: 'TEST-1', amount_cents: 21400 });
      expect((await row(id)).status).toBe('ordered');
      expect(await spentBy(tech)).toBe(21400);
    });

    test('a store whose total only comes from a past order never gets a cart line', async () => {
      const { _internals: { adapterKeyFor } } = require('../services/procurement/order-dispatch');
      const siteOne = (await mockTrx('vendors').select('id', 'name', 'code')).find((vendor) => adapterKeyFor(vendor) === 'siteone');
      mockStores.add(siteOne.id);
      const id = await put(100, { store: siteOne.id });
      await order(id);
      const place = jest.fn();
      const adapters = { siteone: { key: 'siteone', configured: () => true, bindingQuote: jest.fn(), place } };
      expect(await dispatchCartOrders({ conn: mockTrx, registry: adapters, env, onlyAdapters: ['siteone'] })).toMatchObject([{ status: 'returned', reason: 'vendor_gated' }]);
      expect(place).not.toHaveBeenCalled();
      expect(adapters.siteone.bindingQuote).not.toHaveBeenCalled();
      expect(await mockTrx('vendor_orders').where({ restock_request_id: id })).toEqual([]);
    });

    test('another technician asking for the same product does not stop it, even once the office approves that too', async () => {
      const second = async (id) => {
        const theirs = randomUUID();
        await mockTrx('product_restock_requests').insert({ id: theirs, product_id: (await row(id)).product_id, status: 'open', source: 'tech_cart', requested_quantity: 10, unit: 'fl_oz', created_by: other, created_by_name: 'Jo Example' });
        expect(await techCart.orderCart({ requestIds: [theirs], techId: other, techName: 'Jo Example' })).toEqual({ state: 'asked', why: 'on_order' });
        return theirs;
      };
      expect((await checkout(21400, { before: second })).result.status).toBe('placed');
      const both = async (id) => techCart.decideCart({ requestIds: [await second(id)], approve: true, adminId: other });
      const { result, place } = await checkout(21400, { before: both });
      expect(result.status).toBe('placed');
      expect(place).toHaveBeenCalledTimes(1);
    });

    test('switched off, too late, or above what was approved: nothing is bought, it is back in their cart, and the week is free again', async () => {
      const off = await checkout(21400, { using: { ...env, GATE_TECH_CART_ORDERS: 'false' } });
      const late = await checkout(21400, { now: new Date(Date.now() + 3 * 3600 * 1000) });
      const over = await checkout(24100);
      expect([off, late, over].map(({ result }) => result.reason)).toEqual(['vendor_gated', 'approval_expired', 'over_approved']);
      expect([off, late, over].map(({ place }) => place.mock.calls.length)).toEqual([0, 0, 1]);
      for (const { id, ledger, notify } of [off, late, over]) {
        expect(ledger).toBeUndefined();
        expect(notify).not.toHaveBeenCalled();
        expect(await row(id)).toMatchObject({ source: 'tech_cart', status: 'open' });
      }
      expect(await spentBy(tech)).toBeUndefined();
    });

    test('what was asked for at two branches is two store orders, even when it is approved in one tap', async () => {
      const ids = [await put(300), await put(250)];
      await order(...ids);
      for (const [i, branchStoreId] of ['238', '9'].entries()) {
        await mockTrx('product_restock_requests').where({ id: ids[i] }).update({ metadata: JSON.stringify({ ...(await row(ids[i])).metadata, branchStoreId }) });
      }
      expect(await techCart.decideCart({ requestIds: ids, approve: true, adminId: other })).toEqual({ state: 'approved', byPortal: true });
      const orders = (await Promise.all(ids.map(row))).map((r) => r.metadata.cart.order);
      expect(orders.map((o) => o.count)).toEqual([1, 1]);
      expect(orders[0].id).not.toBe(orders[1].id);
    });

    test('the most products one order can hold is counted per branch, not over the whole approval', async () => {
      const ids = [];
      for (const branchStoreId of ['238', '9']) {
        const own = [];
        for (let i = 0; i < 11; i += 1) own.push(await put(50));
        await order(...own);
        for (const id of own) await mockTrx('product_restock_requests').where({ id }).update({ metadata: JSON.stringify({ ...(await row(id)).metadata, branchStoreId }) });
        ids.push(...own);
      }
      expect(await techCart.decideCart({ requestIds: ids, approve: true, adminId: other })).toEqual({ state: 'approved', byPortal: true });
      const tooMany = [];
      for (let i = 0; i < 21; i += 1) tooMany.push(await put(50));
      await expect(order(...tooMany)).rejects.toMatchObject({ code: 'too_many' }); // told at the Ask, not after the office approved
    });
  });
});
