/**
 * IB price_store_order and buy_store_order on the migrated PostgreSQL (owner ruling 2026-12-24): the real cart, prices,
 * branches, limits and taps. Everything is in one transaction that is rolled back, and nothing is ever sent to a store.
 */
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
const { _internals: { adapterKeyFor } } = require('../services/procurement/order-dispatch');
const { executeStoreOrderTool, cardLines } = require('../services/intelligence-bar/store-order-tools');
const registry = require('../services/intelligence-bar/action-registry');
const gates = require('../services/intelligence-bar/write-gates');
const { answerQuotes } = require('./helpers/cart-two-taps');

jest.setTimeout(60000);
const GATES = {
  AUTO_ORDER_MAX_PER_ORDER_CENTS: '70000', AUTO_ORDER_MAX_MONTHLY_CENTS: '200000', GATE_OFFICE_CART_ORDERS: 'true', GATE_TECH_CART_ORDERS: 'true',
  GATE_AUTO_ORDER: 'true', GATE_AUTO_ORDER_SITEONE: 'true', SITEONE_ORDER_RUNNER: 'mac', GATE_IB_PLATFORM: 'true', GATE_IB_STORE_ORDERS: 'true',
};
const BRANCHES = { SITEONE_BRANCHES: '901|Northside|#901;902|Southside|#902', SITEONE_APPROVED_STORE_ID: '901' };

(process.env.DATABASE_URL ? describe : describe.skip)('store orders from the bar, on PostgreSQL', () => {
  let conn; let siteOne; let owner;
  const put = async (price = 100, { source = 'admin_order_screen', store = siteOne.id } = {}) => {
    const productId = randomUUID();
    await mockTrx('products_catalog').insert({ id: productId, name: `Synthetic ${productId.slice(0, 8)}`, active: true, tech_selectable: true, category: 'Synthetic', inventory_unit: 'fl_oz', container_size: '10 fl oz', inventory_on_hand: 1 });
    if (price) await mockTrx('vendor_pricing').insert({ id: randomUUID(), product_id: productId, vendor_id: store, vendor_sku: `SKU-${productId.slice(0, 8)}`, price, price_amount: price, shipping_cost: 0, tax_rate: 0, quantity: '10 fl oz', is_best_price: true, is_active: true, approval_status: 'approved' });
    const id = randomUUID();
    await mockTrx('product_restock_requests').insert({ id, product_id: productId, status: 'open', source, requested_quantity: 20, unit: 'fl_oz', created_by: owner.technicianId, created_by_name: 'Sam Example' });
    return { id, name: `Synthetic ${productId.slice(0, 8)}` };
  };
  const row = (id) => mockTrx('product_restock_requests').where({ id }).first();
  const run = (tool, input = {}, context = owner) => executeStoreOrderTool(tool, input, context);
  const confirm = (tool, card, input = {}, context = {}) => run(tool, { ...input, confirmed: true, _verified_store_order_version: card._version }, { ...owner, confirmed: true, ...context });
  const words = (card) => cardLines(card).map((line) => line.text).join('\n');
  // The first step, confirmed, and the store's answer.
  const priced = async (totalCents, options) => {
    const card = await run('price_store_order');
    expect(await confirm('price_store_order', card)).toMatchObject({ success: true });
    await answerQuotes(mockTrx, totalCents, options);
    return run('buy_store_order');
  };

  beforeAll(() => { conn = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  beforeEach(async () => {
    Object.assign(process.env, GATES);
    mockTrx = await conn.transaction();
    owner = { fullAccess: true, isAdmin: true, technicianId: randomUUID() };
    await mockTrx('technicians').insert({ id: owner.technicianId, name: 'Sam Example' });
    siteOne = (await mockTrx('vendors').select('id', 'name', 'code')).find((vendor) => adapterKeyFor(vendor) === 'siteone');
    await mockTrx('vendors').where({ id: siteOne.id }).update({ active: true });
    // Only this test's lines are in the cart.
    await mockTrx('product_restock_requests').where({ status: 'open' }).update({ status: 'cancelled' });
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    [...Object.keys(GATES), ...Object.keys(BRANCHES)].forEach((key) => { delete process.env[key]; });
    await mockTrx.rollback();
  });
  afterAll(() => conn?.destroy());

  test('two cards: the first buys nothing, the second buys every line at the store total', async () => {
    const [a, b, unpriced] = [await put(), await put(), await put(null)];
    await mockTrx('products_catalog').where({ name: unpriced.name }).update({ auto_reorder_vendor_id: siteOne.id });
    const card = await run('price_store_order', { store: 'siteone' });
    expect(words(card)).toContain('for its total on 2 products. This buys nothing');
    expect(words(card)).toContain('About $400.00 on our prices');
    expect(words(card)).toContain(`${a.name}, `);
    expect(words(card)).toContain(`Not included, no full price: ${unpriced.name}`);
    expect(words(card)).toContain('The order Mac is not running');
    expect((await row(a.id)).metadata?.quote).toBeUndefined();
    expect(await confirm('price_store_order', card, { store: 'siteone' })).toMatchObject({ success: true, note: expect.stringContaining('Nothing was bought') });
    expect(await run('buy_store_order')).toMatchObject({ code: 'price_pending' });
    expect(await run('price_store_order')).toMatchObject({ code: 'price_pending' });

    await answerQuotes(mockTrx, 42800);
    expect(await run('price_store_order')).toMatchObject({ code: 'already_priced' });
    const buy = await run('buy_store_order');
    expect(words(buy)).toContain('Buy 2 products from SiteOne for $428.00');
    expect(words(buy)).toContain(`${b.name}, `);
    expect((await row(a.id)).source).toBe('admin_order_screen');
    const bought = await confirm('buy_store_order', buy);
    expect(bought).toMatchObject({ success: true, amount: '$428.00', note: expect.stringContaining('has not confirmed it yet') });
    const rows = await Promise.all([row(a.id), row(b.id)]);
    expect(rows.map((r) => r.source)).toEqual(['cart_order', 'cart_order']);
    expect(rows.reduce((sum, r) => sum + r.metadata.cart.maxCents, 0)).toBe(42800);
    expect(rows[0].metadata.cart).toMatchObject({ office: true, by: owner.technicianId });
    expect((await row(unpriced.id)).source).toBe('admin_order_screen');
    // A second press buys nothing more.
    expect((await confirm('buy_store_order', buy)).success).toBeUndefined();
  });

  test('a cart or a total that changed after the card is not ordered', async () => {
    const line = await put();
    const card = await run('price_store_order');
    await mockTrx('product_restock_requests').where({ id: line.id }).update({ requested_quantity: 30 });
    expect(await confirm('price_store_order', card)).toMatchObject({ code: 'preview_changed' });
    const buy = await priced(32100);
    await mockTrx('product_restock_requests').where({ id: line.id }).update({ metadata: mockTrx.raw("jsonb_set(metadata, '{quote,totalCents}', '40000')") });
    expect(await confirm('buy_store_order', buy)).toMatchObject({ code: 'preview_changed' });
    await put();
    expect(await confirm('buy_store_order', buy)).toMatchObject({ code: 'not_priced', preview_changed: true });
    expect((await row(line.id)).source).toBe('admin_order_screen');
  });

  test('a limit, a stopped check, and a product the store is short of are said', async () => {
    const line = await put();
    expect(await priced(70001)).toMatchObject({ code: 'over_limit', error: expect.stringContaining('Over the limit for one order') });
    await mockTrx('product_restock_requests').where({ id: line.id }).update({ metadata: '{}' });
    const stops = { packagedQuantity: true, quoteOrder: async () => { throw Object.assign(new Error('x'), { refuse: 'not_available' }); } };
    expect(await priced(1, { adapter: stops })).toMatchObject({ code: 'price_stopped', error: expect.stringContaining('Not in stock') });
    const { vendor_sku: sku } = await mockTrx('vendor_pricing').where({ product_id: (await row(line.id)).product_id }).first();
    const short = await priced(1, { adapter: { packagedQuantity: true, quoteOrder: async () => ({ totalCents: 21400, inStock: 0, short: [sku] }) } });
    expect(words(short)).toContain(`The store does not show enough of: ${line.name}. It is still ordered`);
    expect(words(short)).not.toContain('Charged online');
    await mockTrx('product_restock_requests').where({ id: line.id }).update({ metadata: '{}' });
    const card = await priced(1, { adapter: { packagedQuantity: true, quoteOrder: async () => ({ totalCents: 21400, inStock: 1, payCard: 'Spark-4321' }) } });
    expect(words(card)).toContain('Charged online to the card saved at the store, Spark-4321');
    expect(await confirm('buy_store_order', card)).toMatchObject({ success: true });
    expect((await row(line.id)).metadata.cart).toMatchObject({ payCard: 'Spark-4321' });
  });

  test('a store or a branch is asked for, never picked', async () => {
    await put();
    const [other] = await mockTrx('vendors').insert({ name: 'Synthetic Supply', active: true }).returning('id');
    await put(100, { store: other.id });
    expect(await run('price_store_order', { store: 'Synthetic Supply' })).toMatchObject({ code: 'store_by_hand' });
    expect(await run('price_store_order', { store: 'Nowhere' })).toMatchObject({ code: 'choose_store', stores: expect.arrayContaining([{ name: 'Synthetic Supply', portal_can_order: false }]) });
    expect(await run('price_store_order', { branch: 'Northside' })).toMatchObject({ code: 'no_branch_choice' });
    // Two stores the portal could order from, and none named.
    const both = jest.spyOn(techCart, 'readOfficeOrders').mockResolvedValue({ mac: null, orderStores: [siteOne.id, other.id], quotes: {}, pickup: null, sent: [] });
    expect(await run('price_store_order')).toMatchObject({ code: 'choose_store' });
    expect(await run('buy_store_order')).toMatchObject({ code: 'choose_store' });
    both.mockRestore();
    Object.assign(process.env, BRANCHES);
    expect(await run('price_store_order')).toMatchObject({ code: 'choose_branch', branches: ['Northside', 'Southside'] });
    const card = await run('price_store_order', { branch: 'southside' });
    expect(words(card)).toContain('Ask SiteOne Southside for its total');
    await confirm('price_store_order', card, { branch: 'southside' });
    await answerQuotes(mockTrx, 21400, { env: { ...BRANCHES, SITEONE_APPROVED_STORE_ID: '902' } });
    expect(words(await run('buy_store_order'))).toContain('from SiteOne Southside for $214.00');
    // Another branch needs its own total.
    expect(await run('price_store_order', { branch: 'Northside' })).toMatchObject({ preview: true, branch: 'Northside' });
  });

  test('an empty cart, only unpriced products, the cart switched off, and a technician’s cart make no card', async () => {
    await put(100, { source: 'tech_cart' });
    expect(await run('price_store_order')).toMatchObject({ code: 'cart_empty' });
    const line = await put(null);
    await mockTrx('products_catalog').where({ name: line.name }).update({ auto_reorder_vendor_id: siteOne.id });
    expect(await run('price_store_order')).toMatchObject({ code: 'no_price' });
    delete process.env.GATE_OFFICE_CART_ORDERS;
    expect(await run('price_store_order')).toMatchObject({ code: 'cart_orders_off' });
  });

  test('a product that is already coming is refused by the tap, and an unclear failure is unknown', async () => {
    const line = await put();
    const card = await run('price_store_order');
    await mockTrx('product_restock_requests').insert({ id: randomUUID(), product_id: (await row(line.id)).product_id, status: 'ordered', source: 'tech_order_ask', requested_quantity: 10, unit: 'fl_oz' });
    expect(await confirm('price_store_order', card)).toMatchObject({ failed: true, code: 'on_order', error: expect.stringContaining('Nothing was done') });
    jest.spyOn(techCart, 'orderOfficeCart').mockRejectedValue(new Error('connection lost'));
    const lost = await confirm('price_store_order', card);
    expect(lost).toMatchObject({ outcome_unknown: true });
    expect(lost.failed).toBeUndefined();
  });

  test('owner login only, only while its gate is on, never without a card', async () => {
    const line = await put();
    const card = await run('price_store_order');
    for (const tool of ['price_store_order', 'buy_store_order']) {
      const action = registry.actions.get(tool);
      expect(registry.allowed(action, { role: 'admin', context: 'dashboard', fullAccess: true })).toBe(true);
      expect(registry.allowed(action, { role: 'admin', context: 'dashboard', fullAccess: false })).toBe(false);
      expect(registry.allowed(action, { role: 'technician', context: 'tech' })).toBe(false);
      expect(gates.WRITE_TWO_STEP_TOOL_NAMES.has(tool)).toBe(true);
      expect(await run(tool, {}, { ...owner, fullAccess: false })).toMatchObject({ code: 'permission_denied' });
      expect(await run(tool, { confirmed: true })).toMatchObject({ code: 'approval_required' });
      expect(await confirm(tool, card, {}, { technicianId: null })).toMatchObject({ code: 'permission_denied' });
    }
    delete process.env.GATE_IB_STORE_ORDERS;
    expect(registry.allowed(registry.actions.get('buy_store_order'), { role: 'admin', context: 'dashboard', fullAccess: true })).toBe(false);
    expect(await confirm('price_store_order', card)).toMatchObject({ code: 'gate_off' });
    expect((await row(line.id)).metadata?.quote).toBeUndefined();
  });
});
