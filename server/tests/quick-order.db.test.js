// Quick order on the migrated PostgreSQL: two taps, the store's total, one order, inside the limits, no cart and no second look.
// Everything is in one transaction that is rolled back; the store is a stand-in and nothing is ever sent.
const { randomUUID } = require('crypto');
const knex = require('knex');

let mockTrx;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../models/db', () => new Proxy(function db() {}, {
  apply: (_target, _this, args) => mockTrx(...args),
  get: (_target, key) => mockTrx[key],
}));
const techCart = require('../services/procurement/tech-cart');
const inventoryOperations = require('../services/inventory-operations');
const { buildOrderCart } = require('../services/procurement/order-cart');
const { readQuickOrders, quickOrder, answeredQuickOrders } = require('../services/procurement/quick-order');
const { settleTechBuys } = require('../services/procurement/tech-auto-buy');
const { dispatchCartOrders } = require('../services/procurement/cart-order-dispatch');
const { _internals: { adapterKeyFor } } = require('../services/procurement/order-dispatch');
const { answerQuotes } = require('./helpers/cart-two-taps');

jest.setTimeout(60000);
const GATES = { AUTO_ORDER_MAX_PER_ORDER_CENTS: '35000', AUTO_ORDER_MAX_WEEKLY_CENTS: '50000', GATE_TECH_CART_ORDERS: 'true', GATE_OFFICE_CART_ORDERS: 'true', GATE_AUTO_ORDER: 'true', GATE_AUTO_ORDER_SITEONE: 'true', SITEONE_ORDER_RUNNER: 'mac', SITEONE_BOT_DRY_RUN: 'false', SITEONE_BRANCHES: '238|Lakewood Ranch;9|Sarasota|#9,Sarasota', SITEONE_APPROVED_STORE_ID: '9' };

const SKIP = !process.env.DATABASE_URL;
(SKIP ? describe.skip : describe)('quick order, on PostgreSQL', () => {
  let conn;
  let siteOne;
  const office = { isAdmin: true, id: randomUUID(), name: 'Al Example' };
  const tech = { isAdmin: false, id: randomUUID(), name: 'Jo Example' };
  const put = async ({ price = 60, sku = `Q-${randomUUID().slice(0, 6)}`, vendorId = siteOne.id } = {}) => {
    const id = randomUUID();
    await mockTrx('products_catalog').insert({ id, name: `Synthetic ${id.slice(0, 6)}`, active: true, tech_selectable: true, category: 'Synthetic', inventory_unit: 'fl_oz', container_size: '10 fl oz', inventory_on_hand: 1 });
    if (price) await mockTrx('vendor_pricing').insert({ id: randomUUID(), product_id: id, vendor_id: vendorId, vendor_sku: sku, price, price_amount: price, shipping_cost: 0, tax_rate: 0, quantity: '10 fl oz', is_best_price: true, is_active: true, approval_status: 'approved' });
    return id;
  };
  const offer = async (id, person = office) => (await readQuickOrders({ productIds: [id], person })).products[id];
  // Both taps: what the button showed, then the order.
  const tap = async (id, person = office, change = {}) => {
    const { order, sizeKey, quantity, cents } = await offer(id, person);
    return quickOrder({ body: { productId: id, sizeKey, quantity, cents, buy: order === 'buy', ...change }, person, inventoryOperations, withoutOrderDetails: (err) => { throw err; } });
  };
  const row = (id) => mockTrx('product_restock_requests').where({ product_id: id }).orderBy('created_at').first();
  const inCart = async (id) => (await buildOrderCart()).lines.some((line) => line.productId === id);
  const stopped = async () => (await mockTrx('notifications').whereRaw("starts_with(metadata->>'dedupeKey', 'cart-stopped:')").select('title', 'body')).map(({ body }) => body);
  const store = (total) => jest.fn(async ({ beforeSubmit }) => {
    for (const what of ['cart total', 'final claim check']) {
      const verdict = await beforeSubmit(total, what);
      if (!verdict.ok) throw Object.assign(new Error(verdict.message), { refuse: verdict.reason, cents: total, clicked: false });
    }
    return { externalOrderNumber: 'TEST-77', amountCents: total, evidence: {} };
  });
  const run = (place) => dispatchCartOrders({
    conn: mockTrx, env: GATES, notify: async () => ({ id: randomUUID() }), onlyAdapters: ['siteone'],
    registry: { siteone: { key: 'siteone', configured: () => true, quotesAtPlace: true, packagedQuantity: true, preSubmitTotal: 'vendor', place } },
  });
  const settled = async (totalCents) => { await answerQuotes(mockTrx, totalCents, { env: GATES }); await settleTechBuys(); };
  const backInCart = async (id, why) => {
    const { status, source, metadata } = await row(id);
    expect({ status, source, quick: metadata.quick, why: metadata.stop?.why, inCart: await inCart(id) }).toEqual({ status: 'open', source: 'admin_order_screen', quick: undefined, why, inCart: true });
    const place = store(100);
    await settleTechBuys();
    await run(place);
    expect(place).not.toHaveBeenCalled();
  };

  beforeAll(() => { conn = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  beforeEach(async () => {
    Object.assign(process.env, GATES);
    mockTrx = await conn.transaction();
    await mockTrx('technicians').insert([{ id: office.id, name: office.name, supply_store: 'SiteOne Sarasota' }, { id: tech.id, name: tech.name, active: true, supply_store: 'SiteOne Sarasota' }]);
    siteOne = (await mockTrx('vendors').select('id', 'name', 'code')).find((vendor) => adapterKeyFor(vendor) === 'siteone');
    await mockTrx('vendors').where({ id: siteOne.id }).update({ active: true });
    await mockTrx('job_health').insert({ job_name: 'siteone-mac-listener', last_status: 'success', updated_at: new Date() }).onConflict('job_name').merge();
  });
  afterEach(async () => { Object.keys(GATES).forEach((key) => { delete process.env[key]; }); await mockTrx.rollback(); });
  afterAll(() => conn?.destroy());

  test('two taps buy one container once, at the store total, though it is more than the price shown', async () => {
    const id = await put();
    const other = await put();
    await tap(other, office, { buy: false }); // already in the cart: it holds up nothing and is not bought
    expect(await offer(id)).toMatchObject({ order: 'buy', cents: 6000, quantity: 10, onList: null });
    expect(await tap(id)).toEqual({ state: 'ordered' });
    expect([await inCart(id), await offer(id)]).toEqual([false, expect.objectContaining({ onList: 'Ordering' })]);
    expect((await techCart.readOfficeOrders({ lines: [] })).sent).toMatchObject([{ productId: id, state: 'ordering' }]);
    expect(await tap(id)).toEqual({ state: 'listed', why: 'Ordering' });
    expect(await answeredQuickOrders(mockTrx)).toEqual([]);
    await answerQuotes(mockTrx, 7999, { env: GATES });
    expect((await answeredQuickOrders(mockTrx)).map((quick) => quick.row.product_id)).toEqual([id]); // the Mac's listener keeps at it until it is decided
    await settleTechBuys();
    expect((await row(id)).metadata).toMatchObject({ cart: { state: 'approved', by: office.id, maxCents: 7999, office: true, test: false }, branchStoreId: '9' });
    expect((await row(id)).metadata).not.toHaveProperty('quick');
    const place = store(7999);
    expect(await run(place)).toMatchObject([{ status: 'placed', amountCents: 7999 }]);
    for (let i = 0; i < 2; i += 1) { await settleTechBuys(); await run(place); }
    expect(place).toHaveBeenCalledTimes(1);
    expect([(await row(id)).status, (await row(other)).status, await inCart(other), await stopped()]).toEqual(['ordered', 'open', true, []]);
  });

  test.each([
    ['one order', 35001, 0, 'over_per_order_cap', /^Over the limit for one order/],
    ['the week', 6420, 45000, 'over_weekly_cap', /^Over the limit for this week/],
  ])('a store total over the limit for %s is not bought: back in the cart, and one alert says why', async (_name, total, spent, why, said) => {
    const id = await put();
    await tap(id);
    const [earlier] = await mockTrx('product_restock_requests').insert({ id: randomUUID(), product_id: await put(), status: 'ordered', source: 'admin_order_screen', requested_quantity: 10, unit: 'fl_oz' }).returning('id');
    if (spent) await mockTrx('vendor_orders').insert({ restock_request_id: earlier.id, vendor_id: siteOne.id, adapter: 'siteone', status: 'placed', amount_cents: spent, placed_at: new Date() });
    await settled(total);
    await backInCart(id, why);
    expect(await stopped()).toEqual([expect.stringMatching(said)]);
  });

  test('a price over a limit already, no price, or another store: the button says Add, and it goes in the cart', async () => {
    const [vendor] = await mockTrx('vendors').insert({ id: randomUUID(), name: 'Synthetic store', active: true }).returning('id');
    const ids = [await put({ price: 351 }), await put({ price: null }), await put({ vendorId: vendor.id || vendor })];
    for (const id of ids) {
      expect(await offer(id)).toMatchObject({ order: 'add' });
      expect(await tap(id)).toEqual({ state: 'cart' });
      expect([await inCart(id), (await row(id)).metadata?.quote]).toEqual([true, undefined]);
    }
    expect(await tap(ids[0], office, { buy: true, cents: 35100 })).toMatchObject({ state: 'cart', why: expect.any(String) });
    expect((await row(ids[0])).metadata?.quote).toBeUndefined();
  });

  test('a price that moved since the button showed it is seen first', async () => {
    const id = await put();
    await expect(tap(id, office, { cents: 5999 })).rejects.toMatchObject({ statusCode: 409, code: 'offer_changed' });
    await expect(tap(id, office, { quantity: 20 })).rejects.toMatchObject({ code: 'offer_changed' });
    expect(await row(id)).toBeUndefined();
  });

  test('the Mac is off, or there is no item number: it says so and nothing is asked of the store', async () => {
    const [id, noSku] = [await put(), await put({ sku: null })];
    expect(await tap(noSku)).toEqual({ state: 'cart', why: 'No item number on file' });
    await mockTrx('job_health').where({ job_name: 'siteone-mac-listener' }).update({ updated_at: new Date(Date.now() - 3600000) });
    expect(await tap(id)).toEqual({ state: 'cart', why: 'The Mac is not running' });
    for (const each of [id, noSku]) expect([await inCart(each), (await row(each)).metadata?.quote]).toEqual([true, undefined]);
  });

  test('changed, taken off, tapped in a test run, or not answered in two hours: nothing is bought', async () => {
    const [changed, off, inTest, late] = [await put(), await put(), await put(), await put()];
    for (const id of [changed, off, late]) await tap(id);
    process.env.SITEONE_BOT_DRY_RUN = 'true';
    await tap(inTest);
    process.env.SITEONE_BOT_DRY_RUN = 'false';
    await mockTrx('product_restock_requests').where({ product_id: changed }).update({ requested_quantity: 20 });
    await mockTrx('product_restock_requests').where({ product_id: off }).update({ status: 'cancelled' });
    await mockTrx('product_restock_requests').where({ product_id: late }).update({ metadata: mockTrx.raw("jsonb_set(metadata, '{quote,at}', to_jsonb(?::text))", [new Date(Date.now() - 3 * 3600000).toISOString()]) });
    await settled(6420);
    await backInCart(inTest, 'switch_changed');
    await backInCart(late, 'approval_expired');
    await backInCart(changed, 'approval_expired');
    expect((await row(off)).metadata.cart).toBeUndefined();
  });

  test('an invoice that already brought it in stops it before the tap, before the price is approved, and at the store', async () => {
    const cameIn = async (id) => mockTrx('product_restock_requests').where({ product_id: id }).update({ metadata: mockTrx.raw('metadata || ?::jsonb', [JSON.stringify({ cameIn: { quantity: 10, unit: 'fl_oz', on: '2026-12-28', enough: true } })]) });
    const [before, waiting, approved] = [await put(), await put(), await put()];
    await tap(before, office, { buy: false });
    await cameIn(before);
    expect(await tap(before)).toEqual({ state: 'cart', why: expect.stringMatching(/invoice already brought it in/) });
    expect((await row(before)).metadata?.quote).toBeUndefined();
    await tap(waiting);
    await cameIn(waiting);
    await settled(6420);
    await backInCart(waiting, 'came_in');
    await tap(approved);
    await settled(6420);
    await cameIn(approved);
    const place = store(6420);
    expect(await run(place)).toMatchObject([{ reason: 'came_in' }]);
    expect(place).not.toHaveBeenCalled();
  });

  test('the office Buy never takes a quick order, and a quick order stopped once waits for a person', async () => {
    const id = await put();
    await tap(id);
    await answerQuotes(mockTrx, 6420, { env: GATES });
    const { quote } = (await row(id)).metadata;
    await expect(techCart.buyQuote({ quoteId: quote.id, totalCents: 6420, adminId: office.id })).rejects.toMatchObject({ code: 'cart_changed' });
    await settleTechBuys();
    expect(await run(store(9000))).toMatchObject([{ status: 'returned', reason: 'over_approved' }]); // the total went up since
    expect((await row(id)).metadata).toMatchObject({ stop: { why: 'over_approved' }, quote: { state: 'asked' } });
    await settled(9000);
    expect([(await row(id)).source, (await row(id)).metadata.quick]).toEqual(['admin_order_screen', undefined]);
  });

  test('a technician sees no price; allowed to buy alone it is ordered at their branch, else the office is asked', async () => {
    const [alone, asks] = [await put(), await put()];
    await mockTrx('technicians').where({ id: tech.id }).update({ can_buy_supplies_at: new Date(), can_buy_supplies_by: office.id });
    expect(await offer(alone, tech)).toEqual({ order: 'buy', onList: null, sizeKey: expect.any(String), quantity: 10, amountText: expect.any(String) });
    expect(await tap(alone, tech)).toEqual({ state: 'ordered' });
    await settled(6420);
    expect((await row(alone)).metadata).toMatchObject({ cart: { state: 'approved', bySetting: expect.any(Object), maxCents: 6420 }, branchStoreId: '9' });
    const shown = await offer(asks, tech);
    await mockTrx('technicians').where({ id: tech.id }).update({ can_buy_supplies_at: null, can_buy_supplies_by: null });
    expect(await offer(asks, tech)).toMatchObject({ order: 'add' });
    const late = await quickOrder({ body: { productId: asks, ...shown, buy: true }, person: tech, inventoryOperations, withoutOrderDetails: (err) => { throw err; } });
    expect(late).toEqual({ state: 'cart', why: 'The portal cannot order from this store' });
    expect((await row(asks)).source).toBe('tech_cart');
  });
});
