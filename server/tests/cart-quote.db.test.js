// The two taps, on the migrated PostgreSQL: the store's own total first, then Buy at exactly that total. Everything is in one
// transaction that is rolled back; the store is a stand-in and nothing is ever sent.
const { randomUUID } = require('crypto');
const { withoutIds } = require('./helpers/without-ids');
const knex = require('knex');

let mockTrx;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../models/db', () => new Proxy(function db() {}, {
  apply: (_target, _this, args) => mockTrx(...args),
  get: (_target, key) => mockTrx[key],
}));
const techCart = require('../services/procurement/tech-cart');
const operations = require('../services/inventory-operations');
const { buildOrderCart } = require('../services/procurement/order-cart');
const { waitingQuotes } = require('../services/procurement/cart-quote');
const { _internals: { adapterKeyFor } } = require('../services/procurement/order-dispatch');
const { storeSays, answerQuotes } = require('./helpers/cart-two-taps');

jest.setTimeout(60000);
const ENV = { AUTO_ORDER_MAX_PER_ORDER_CENTS: '35000', AUTO_ORDER_MAX_WEEKLY_CENTS: '40000', GATE_TECH_CART_ORDERS: 'true', GATE_OFFICE_CART_ORDERS: 'true', GATE_AUTO_ORDER: 'true', GATE_AUTO_ORDER_SITEONE: 'true', SITEONE_ORDER_RUNNER: 'mac' };
const SKIP = !process.env.DATABASE_URL;
(SKIP ? describe.skip : describe)('price first, then Buy, on PostgreSQL', () => {
  let conn;
  let siteOne;
  const [admin, tech] = [randomUUID(), randomUUID()];
  const put = async (sku, price, { source = 'admin_order_screen', by = admin } = {}) => {
    const [id, productId] = [randomUUID(), randomUUID()];
    await mockTrx('products_catalog').insert({ id: productId, name: `Synthetic ${sku}`, active: true, tech_selectable: true, category: 'Synthetic', inventory_unit: 'fl_oz', container_size: '10 fl oz', inventory_on_hand: 1 });
    await mockTrx('vendor_pricing').insert({ id: randomUUID(), product_id: productId, vendor_id: siteOne.id, vendor_sku: sku, price, price_amount: price, shipping_cost: 0, tax_rate: 0, quantity: '10 fl oz', is_best_price: true, is_active: true, approval_status: 'approved' });
    await mockTrx('product_restock_requests').insert({ id, product_id: productId, status: 'open', source, requested_quantity: 10, unit: 'fl_oz', created_by: by, created_by_name: 'Sam Example' });
    return id;
  };
  const row = (id) => mockTrx('product_restock_requests').where({ id }).first();
  const quoteOf = async (id) => (await row(id)).metadata.quote;
  const two = async () => { const ids = [await put('A-1', 60), await put('B-2', 80)]; await techCart.orderOfficeCart({ requestIds: ids, shownCents: 14000 }); return ids; };
  const shown = async () => { const { lines } = await buildOrderCart(); return (await techCart.readOfficeOrders({ lines })).quotes[siteOne.id] || null; };
  const buy = async (id, totalCents, over = {}) => techCart.buyQuote({ quoteId: (await quoteOf(id)).id, totalCents, adminId: admin, ...over });
  const fails = (props) => ({ packagedQuantity: true, quoteOrder: jest.fn(async () => { throw Object.assign(new Error('stopped'), props); }) });

  beforeAll(async () => { conn = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  beforeEach(async () => {
    Object.assign(process.env, ENV);
    mockTrx = await conn.transaction();
    await mockTrx('technicians').insert([{ id: admin, name: 'Sam Example' }, { id: tech, name: 'Jo Example' }]);
    siteOne = (await mockTrx('vendors').select('id', 'name', 'code')).find((vendor) => adapterKeyFor(vendor) === 'siteone');
    await mockTrx('vendors').where({ id: siteOne.id }).update({ active: true });
  });
  afterEach(async () => { Object.keys(ENV).forEach((key) => { delete process.env[key]; }); await mockTrx.rollback(); });
  afterAll(() => conn?.destroy());

  test('the first tap buys nothing: the lines stay in the cart while the store is asked for all of them at once', async () => {
    const ids = await two();
    expect((await Promise.all(ids.map(row))).map((r) => r.source)).toEqual(['admin_order_screen', 'admin_order_screen']);
    expect(await techCart.waitingCartOrders(mockTrx)).toEqual([]);
    expect(await shown()).toMatchObject({ state: 'asked' });
    const adapter = { ...storeSays(15120), place: jest.fn() };
    await answerQuotes(mockTrx, 15120, { adapter });
    expect(adapter.quoteOrder.mock.calls.map(([args]) => args.lines)).toEqual([expect.arrayContaining([{ vendorSku: 'A-1', quantity: 1 }, { vendorSku: 'B-2', quantity: 1 }])]);
    expect(adapter.place).not.toHaveBeenCalled();
    expect(await shown()).toMatchObject({ state: 'ready', totalCents: 15120 });
    expect(await quoteOf(ids[1])).toMatchObject({ item: { vendorSku: 'B-2', quantity: 1 } }); // what that total is for
    expect(await answerQuotes(mockTrx, 99999)).toEqual([]); // answered once
  });

  test('Buy approves exactly the total on the button, shared over the lines, and only once', async () => {
    const ids = await two();
    await expect(buy(ids[0], 15120)).rejects.toMatchObject({ code: 'quote_changed' }); // not answered yet
    await expect(buy(ids[0], undefined)).rejects.toMatchObject({ code: 'quote_changed' }); // and no total is not a match
    await answerQuotes(mockTrx, 15120);
    await expect(buy(ids[0], 15119)).rejects.toMatchObject({ code: 'quote_changed' });
    const { id: quoteId } = await quoteOf(ids[0]);
    expect(await buy(ids[0], 15120)).toEqual({ state: 'approved' });
    expect((await Promise.all(ids.map(row))).map((r) => [r.source, r.metadata.cart.maxCents, r.metadata.quote])).toEqual([['cart_order', 6480, undefined], ['cart_order', 8640, undefined]]);
    await expect(techCart.buyQuote({ quoteId, totalCents: 15120, adminId: admin })).rejects.toMatchObject({ code: 'cart_changed' }); // another tab
  });

  test.each([
    ['an amount changed', async ([id]) => { await mockTrx('product_restock_requests').where({ id }).update({ requested_quantity: 20 }); }, {}],
    ['a line was taken off', async ([id]) => { await operations.updateRestockRequest(id, { action: 'cancel' }, { actorId: admin }); }, {}],
    ['another product came into the cart', async () => { await put('C-3', 10); }, {}],
    ['two hours passed', async () => {}, { now: new Date(Date.now() + 2 * 3600 * 1000 + 60000) }],
  ])('a price dies when %s', async (_what, change, over) => {
    const ids = await two();
    await answerQuotes(mockTrx, 15120);
    await change(ids);
    await expect(buy(ids[1], 15120, over)).rejects.toMatchObject({ code: 'quote_changed' });
    expect((await row(ids[1])).source).toBe('admin_order_screen');
  });

  test('a product added to the cart, or an amount changed, asks for a new price; an answer to the old one buys nothing', async () => {
    const ids = await two();
    await put('C-3', 10);
    expect(await shown()).toBeNull();
    const slow = { packagedQuantity: true, quoteOrder: async () => { await techCart.orderOfficeCart({ requestIds: ids, shownCents: 14000 }); return { totalCents: 15120 }; } };
    await answerQuotes(mockTrx, 0, { adapter: slow });
    expect(await quoteOf(ids[0])).toMatchObject({ state: 'asked' }); // tapped again meanwhile: the late answer is not its price
  });

  test('an item the store does not have is named, and nothing can be bought', async () => {
    const ids = await two();
    await answerQuotes(mockTrx, 0, { adapter: fails({ refuse: 'not_available', vendorSku: 'B-2' }) });
    expect(await shown()).toMatchObject({ state: 'stopped', why: 'Not in stock', name: 'Synthetic B-2', byHand: true });
    await expect(buy(ids[0], 15120)).rejects.toMatchObject({ code: 'quote_changed' });
  });

  test('a product the branch is short of is named before Buy, and can still be bought', async () => {
    const ids = await two();
    const adapter = { packagedQuantity: true, quoteOrder: async () => ({ totalCents: 15120, inStock: 1, short: ['B-2'] }) };
    await answerQuotes(mockTrx, 0, { adapter });
    expect(await shown()).toMatchObject({ state: 'ready', inStock: 1, short: ['Synthetic B-2'] });
    expect(await buy(ids[0], 15120)).toEqual({ state: 'approved' });
  });

  test('by request only: nothing can be bought, and the office is told which product until it is tapped again', async () => {
    const ids = await two();
    await answerQuotes(mockTrx, 0, { adapter: fails({ refuse: 'by_request', vendorSku: 'B-2' }) });
    expect(await shown()).toMatchObject({ state: 'stopped', why: 'Available by request only', name: 'Synthetic B-2' });
    const key = `cart-stopped:${(await quoteOf(ids[0])).id}`;
    const alerts = () => mockTrx('notifications').whereRaw("metadata->>'dedupeKey' = ?", [key]);
    expect(await alerts()).toHaveLength(1);
    expect(JSON.stringify((await alerts())[0])).toContain('Available by request only (Synthetic B-2)');
  });

  test('signed out or closed, the question waits for the next try; a full store cart is left for a person', async () => {
    const ids = await two();
    await expect(answerQuotes(mockTrx, 0, { adapter: fails({ runLevel: true }) })).rejects.toThrow('stopped');
    expect(await waitingQuotes(mockTrx)).toHaveLength(1);
    expect(await waitingQuotes(mockTrx, new Date(Date.now() + 3 * 3600 * 1000))).toEqual([]);
    await answerQuotes(mockTrx, 0, { adapter: fails({ runLevel: true, cartNotEmpty: true }) });
    expect(await quoteOf(ids[0])).toMatchObject({ state: 'stopped', why: 'cart_not_empty' });
  });

  test('the cart is told which stops a new Order fixes, and no others', async () => {
    const id = await put('A-1', 60);
    const after = async (why) => { await mockTrx('product_restock_requests').where({ id }).update({ metadata: JSON.stringify({ stop: { why } }) }); return (await shown()).byHand; };
    for (const why of ['switch_changed', 'dry_run', 'approval_expired', 'cart_changed', 'over_approved']) expect(await after(why)).toBe(false);
    for (const why of ['by_request', 'sku_not_found', 'no_price', 'over_weekly_cap', 'cart_not_empty', 'card_not_listed', 'payment_prompt', 'never seen']) expect(await after(why)).toBe(true);
  });

  test.each(['GATE_OFFICE_CART_ORDERS', 'GATE_AUTO_ORDER', 'GATE_AUTO_ORDER_SITEONE'])('%s switched off before the Mac came: the store is not opened', async (gate) => {
    const ids = await two();
    delete process.env[gate];
    const adapter = storeSays(15120);
    await answerQuotes(mockTrx, 15120, { adapter });
    expect(adapter.quoteOrder).not.toHaveBeenCalled();
    expect(await quoteOf(ids[0])).toMatchObject({ state: 'stopped', why: 'vendor_gated' });
  });

  test('a price check that left something in the store cart gives no Buy: the order would find it there', async () => {
    const ids = await two();
    await answerQuotes(mockTrx, 0, { adapter: { packagedQuantity: true, quoteOrder: async () => ({ totalCents: 15120, evidence: { cart_left_for_owner: true } }) } });
    expect(await shown()).toMatchObject({ state: 'stopped', why: 'Empty the store cart first' });
    await expect(buy(ids[0], 15120)).rejects.toMatchObject({ code: 'quote_changed' });
  });

  test('with no branch picked, the total is kept for the branch the Mac was at, and bought only there', async () => {
    const ids = await two();
    await answerQuotes(mockTrx, 15120, { env: { SITEONE_APPROVED_STORE_ID: '238' } });
    await buy(ids[0], 15120);
    expect((await row(ids[0])).metadata.branchStoreId).toBe('238');
  });

  test('an answer that could not be saved for every line is saved for none, and asked again', async () => {
    const ids = (await two()).sort();
    await mockTrx.raw(`create or replace function pg_temp.refuse_last() returns trigger as $$ begin if new.id = '${ids[1]}' then raise exception 'cut off'; end if; return new; end $$ language plpgsql`);
    await mockTrx.raw('create trigger refuse_last before update on product_restock_requests for each row execute function pg_temp.refuse_last()');
    await expect(answerQuotes(mockTrx, 15120)).rejects.toThrow('cut off');
    expect((await Promise.all(ids.map(quoteOf))).map((quote) => quote.state)).toEqual(['asked', 'asked']);
    expect(await waitingQuotes(mockTrx)).toHaveLength(1);
  });

  test("ordering switched off after the price: a technician's ask can still be approved, to buy by hand", async () => {
    const id = await put('A-1', 60, { source: 'tech_cart', by: tech });
    await techCart.orderCart({ requestIds: [id], techId: tech, techName: 'Jo Example' });
    await answerQuotes(mockTrx, 6420);
    process.env.GATE_AUTO_ORDER_SITEONE = 'false';
    expect(await techCart.readOfficeApprovals()).toMatchObject({ asked: [{ requestId: id, askKey: null }], quotes: {} });
    expect(await techCart.decideCart({ requestIds: [id], approve: true, adminId: admin })).toMatchObject({ state: 'approved' });
    expect((await row(id)).source).toBe('tech_order_ask');
  });

  test("one product of a technician's ask is being bought already: no Buy that would be refused, the whole ask goes on by hand", async () => {
    const ids = [await put('A-1', 60, { source: 'tech_cart', by: tech }), await put('B-2', 80, { source: 'tech_cart', by: tech })];
    await techCart.orderCart({ requestIds: ids, techId: tech, techName: 'Jo Example' });
    await answerQuotes(mockTrx, 15120);
    const { product_id: productId } = await row(ids[0]);
    await mockTrx('product_restock_requests').insert({ id: randomUUID(), product_id: productId, status: 'open', source: 'admin_order_screen', requested_quantity: 10, unit: 'fl_oz', created_by: admin, created_by_name: 'Sam Example' });
    await expect(buy(ids[0], 15120)).rejects.toMatchObject({ code: 'on_order' });
    const { asked, quotes } = await techCart.readOfficeApprovals();
    expect([asked.map((line) => line.askKey), quotes]).toEqual([[null, null], {}]);
    expect(new Set(asked.map((line) => line.askedAt)).size).toBe(1); // still one ask on the screen
    expect(await techCart.decideCart({ requestIds: ids, approve: true, adminId: admin })).toEqual({ state: 'approved' });
    expect((await Promise.all(ids.map(row))).map((r) => r.source)).toEqual(['tech_order_ask', 'tech_order_ask']);
  });

  test('a total over a limit is shown without Buy, and refused when it is tapped anyway', async () => {
    const ids = await two();
    await answerQuotes(mockTrx, 35001);
    expect(await shown()).toMatchObject({ state: 'blocked', totalCents: 35001, why: 'Over the limit for one order', byHand: true });
    await expect(buy(ids[0], 35001)).rejects.toMatchObject({ code: 'over_per_order_cap' });
    process.env.AUTO_ORDER_MAX_PER_ORDER_CENTS = '90000';
    expect(await shown()).toMatchObject({ state: 'ready' });
    process.env.AUTO_ORDER_MAX_WEEKLY_CENTS = '35000';
    expect(await shown()).toMatchObject({ state: 'blocked', why: 'Over the limit for this week' });
    await expect(buy(ids[0], 35001)).rejects.toMatchObject({ code: 'over_weekly_cap' }); // the office cannot buy past it either
    delete process.env.AUTO_ORDER_MAX_WEEKLY_CENTS;
    expect(await shown()).toMatchObject({ state: 'blocked', why: 'No spending limit is set' });
  });

  test("a technician's Ask is priced for the office, who buys it; the office then sees it on order, and for whom", async () => {
    const id = await put('A-1', 60, { source: 'tech_cart', by: tech });
    expect(await techCart.orderCart({ requestIds: [id], techId: tech, techName: 'Jo Example' })).toEqual({ state: 'asked', why: null });
    await answerQuotes(mockTrx, 6420);
    const { asked, quotes } = await techCart.readOfficeApprovals();
    expect(quotes[asked[0].askKey]).toMatchObject({ state: 'ready', totalCents: 6420 });
    expect(withoutIds(await techCart.readTechCart({ techId: tech }))).not.toMatch(/cents|quote|6420/i);
    delete process.env.GATE_TECH_CART_ORDERS;
    await expect(buy(id, 6420)).rejects.toMatchObject({ code: 'switched_off' });
    process.env.GATE_TECH_CART_ORDERS = 'true';
    await buy(id, 6420);
    expect((await techCart.readOfficeOrders({ lines: [] })).sent).toMatchObject([{ requestId: id, state: 'ordering', forName: 'Sam Example' }]);
  });
});
