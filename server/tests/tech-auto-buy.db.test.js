// A technician who buys on their own, on the migrated PostgreSQL: one tap, the store's total, one order, inside the limits.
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
const operations = require('../services/inventory-operations');
const { settleTechBuys, answeredTaps } = require('../services/procurement/tech-auto-buy');
const { dispatchCartOrders } = require('../services/procurement/cart-order-dispatch');
const { weeklyCapRefusal, monthlySpentCents, _internals: { adapterKeyFor } } = require('../services/procurement/order-dispatch');
const { closeRequestCoveredByLine } = require('../services/purchase-receipts/siteone-request-close');
const { answerQuotes } = require('./helpers/cart-two-taps');

jest.setTimeout(60000);
const HOUR = 3600 * 1000;
const FINAL = 'final claim check';
const GATES = { AUTO_ORDER_MAX_PER_ORDER_CENTS: '35000', AUTO_ORDER_MAX_WEEKLY_CENTS: '50000', GATE_TECH_CART_ORDERS: 'true', GATE_OFFICE_CART_ORDERS: 'true', GATE_AUTO_ORDER: 'true', GATE_AUTO_ORDER_SITEONE: 'true', SITEONE_ORDER_RUNNER: 'mac', SITEONE_BOT_DRY_RUN: 'false', SITEONE_BRANCHES: '238|Lakewood Ranch;9|Sarasota|#9,Sarasota', SITEONE_APPROVED_STORE_ID: '9' };

const SKIP = !process.env.DATABASE_URL;
(SKIP ? describe.skip : describe)('a technician buys on their own, on PostgreSQL', () => {
  let conn;
  let siteOne;
  const [owner, tech, admin] = [randomUUID(), randomUUID(), randomUUID()];
  const put = async (sku, price = 60) => {
    const [id, productId] = [randomUUID(), randomUUID()];
    await mockTrx('products_catalog').insert({ id: productId, name: `Synthetic ${sku}`, active: true, tech_selectable: true, category: 'Synthetic', inventory_unit: 'fl_oz', container_size: '10 fl oz', inventory_on_hand: 1 });
    await mockTrx('vendor_pricing').insert({ id: randomUUID(), product_id: productId, vendor_id: siteOne.id, vendor_sku: sku, price, price_amount: price, shipping_cost: 0, tax_rate: 0, quantity: '10 fl oz', is_best_price: true, is_active: true, approval_status: 'approved' });
    await mockTrx('product_restock_requests').insert({ id, product_id: productId, status: 'open', source: 'tech_cart', requested_quantity: 10, unit: 'fl_oz', created_by: tech, created_by_name: 'Jo Example' });
    return id;
  };
  const setting = (on) => mockTrx('technicians').where({ id: tech }).update({ can_buy_supplies_at: on ? new Date() : null, can_buy_supplies_by: on ? owner : null });
  const spend = (cents, fields = {}) => mockTrx('vendor_orders').insert({ restock_request_id: fields.request, vendor_id: siteOne.id, adapter: 'siteone', status: 'placed', amount_cents: cents, placed_at: new Date(), created_at: fields.at || new Date() });
  const row = (id) => mockTrx('product_restock_requests').where({ id }).first();
  const seen = (requestIds) => ({ storeId: siteOne.id, quantities: Object.fromEntries(requestIds.map((id) => [id, 10])) });
  const tap = (...requestIds) => techCart.orderCart({ requestIds, techId: tech, techName: 'Jo Example', branchId: '9', buy: seen(requestIds) });
  const alerts = (prefix) => mockTrx('notifications').whereRaw("starts_with(metadata->>'dedupeKey', ?)", [prefix]).orderBy('created_at').select('title', 'body', 'metadata');
  // The store, asked at the cart and right before the click. `between` runs before the last check.
  const store = (total, { between = async () => {}, atClick = null } = {}) => jest.fn(async ({ beforeSubmit }) => {
    for (const what of ['cart total', FINAL]) {
      if (what === FINAL) await between();
      const verdict = await beforeSubmit(total, what);
      if (!verdict.ok) throw Object.assign(new Error(verdict.message), { refuse: verdict.reason, cents: total, clicked: false });
    }
    if (atClick) await atClick();
    return { externalOrderNumber: 'TEST-77', amountCents: total, evidence: {} };
  });
  const run = (place, env = GATES) => dispatchCartOrders({
    conn: mockTrx, env, notify: async () => ({ id: randomUUID() }), onlyAdapters: ['siteone'],
    registry: { siteone: { key: 'siteone', configured: () => true, quotesAtPlace: true, packagedQuantity: true, preSubmitTotal: 'vendor', place } },
  });
  // The tap, the store's total, and the decision about it.
  const tapped = async (totalCents = 6420, price = 60) => {
    const id = await put(`S-${randomUUID().slice(0, 6)}`, price);
    await tap(id);
    await answerQuotes(mockTrx, totalCents, { env: GATES });
    await settleTechBuys();
    return id;
  };
  const expectWithOffice = async (id, why, said) => {
    const { source, status, metadata } = await row(id);
    expect({ source, status, state: metadata.cart.state, why: metadata.cart.why, auto: metadata.cart.auto }).toEqual({ source: 'tech_cart', status: 'open', state: 'asked', why, auto: undefined });
    expect((await alerts('tech-cart:')).map(({ body }) => body)).toEqual([expect.stringMatching(said)]);
    const place = store(6420);
    await settleTechBuys(); // decided once
    expect([await run(place), place.mock.calls.length]).toEqual([[], 0]);
    expect(await alerts('tech-cart:')).toHaveLength(1);
  };

  beforeAll(async () => { conn = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  beforeEach(async () => {
    Object.assign(process.env, GATES);
    mockTrx = await conn.transaction();
    await mockTrx('technicians').insert([{ id: owner, name: 'Sam Example' }, { id: admin, name: 'Al Example' }, { id: tech, name: 'Jo Example', active: true }]);
    await setting(true);
    siteOne = (await mockTrx('vendors').select('id', 'name', 'code')).find((vendor) => adapterKeyFor(vendor) === 'siteone');
    await mockTrx('vendors').where({ id: siteOne.id }).update({ active: true });
    await mockTrx('job_health').insert({ job_name: 'siteone-mac-listener', last_status: 'success', updated_at: new Date() }).onConflict('job_name').merge();
  });
  afterEach(async () => { Object.keys(GATES).forEach((key) => { delete process.env[key]; }); await mockTrx.rollback(); });
  afterAll(() => conn?.destroy());

  test('one tap buys once at the store total, with no office tap, and the office hears who, what, how much and where', async () => {
    const id = await put('A-1');
    expect(await techCart.readTechCart({ techId: tech })).toMatchObject({ buys: true, lines: [{ why: null }] });
    expect(await tap(id)).toEqual({ state: 'asked', why: null });
    expect(await alerts('tech-cart:')).toEqual([]);
    expect(await techCart.readTechCart({ techId: tech })).toMatchObject({ lines: [{ state: 'approved' }] });
    expect((await techCart.readOfficeApprovals()).asked).toMatchObject([{ requestId: id, auto: true }]);
    await answerQuotes(mockTrx, 6420, { env: GATES });
    expect((await answeredTaps(mockTrx)).map(({ rows }) => rows[0].id)).toEqual([id]); // the Mac's listener keeps at it until it is decided
    await settleTechBuys();
    const { cart } = (await row(id)).metadata;
    expect(cart).toMatchObject({ state: 'approved', test: false, bySetting: { since: expect.any(String) }, by: owner, maxCents: 6420 });
    expect(cart).not.toHaveProperty('testRun'); // a Mac on older code compares this one, and hands the order back
    expect(await answeredTaps(mockTrx)).toEqual([]);
    const place = store(6420);
    expect(await run(place)).toMatchObject([{ status: 'placed', amountCents: 6420 }]);
    for (let i = 0; i < 2; i += 1) { await settleTechBuys(); await run(place); }
    expect(place).toHaveBeenCalledTimes(1);
    await expect(tap(id)).rejects.toMatchObject({ code: 'cart_changed' });
    const [bought, ...more] = await alerts('tech-bought:');
    expect([bought.title, bought.body, more]).toEqual([expect.stringMatching(/Jo bought Synthetic A-1$/), expect.stringMatching(/^\$64\.20 from .+, for pickup at Sarasota\.$/), []]);
  });

  test('the alert about a purchase stays until everything on it came in', async () => {
    const ids = [await put('A-1'), await put('B-2')];
    await tap(...ids);
    await answerQuotes(mockTrx, 12840, { env: GATES });
    await settleTechBuys();
    await run(store(12840));
    await settleTechBuys();
    const open = [];
    const { request_payload: { poNumber } } = await mockTrx('vendor_orders').where({ restock_request_id: ids[0] }).first();
    const invoice = async (requestId) => closeRequestCoveredByLine(mockTrx, {
      vendor: 'siteone', productId: (await row(requestId)).product_id, product: { inventory_unit: 'fl_oz' }, email: { id: randomUUID(), received_at: new Date(Date.now() + HOUR) },
      purchaseOrder: poNumber, orderNumber: 'TEST-77', lineNo: 1, receivedQty: 10, receivedUnit: 'fl_oz',
    });
    for (const id of ids) {
      expect(await invoice(id)).toBe(id); // the store's own invoice closes the line
      open.push((await alerts('tech-bought:')).map(({ metadata }) => metadata.autoCleared !== true));
    }
    expect(open).toEqual([[true], [false]]);
  });

  test('a page that said Ask never buys, and Order buys only the amounts and the store it showed', async () => {
    const id = await put('A-1');
    const order = (buy) => techCart.orderCart({ requestIds: [id], techId: tech, techName: 'Jo Example', branchId: '9', buy });
    for (const buy of [{ storeId: siteOne.id, quantities: { [id]: 20 } }, { storeId: randomUUID(), quantities: { [id]: 10 } }, { storeId: siteOne.id }, true]) await expect(order(buy)).rejects.toMatchObject({ code: 'cart_changed' });
    await order(undefined);
    await answerQuotes(mockTrx, 6420, { env: GATES });
    await settleTechBuys();
    expect([(await row(id)).source, (await alerts('tech-cart:')).length]).toEqual(['tech_cart', 1]);
    expect(await run(store(6420))).toEqual([]);
  });

  test('while it is being bought the Inventory list sends the office to the cart, not to the store', async () => {
    const [mine, asked] = [await put('A-1'), await put('B-2')];
    await tap(mine);
    await techCart.orderCart({ requestIds: [asked], techId: tech, techName: 'Jo Example', branchId: '9' });
    const listed = () => techCart.portalOrderIds([mine, asked].map((id) => ({ id, status: 'open' })));
    expect(await listed()).toEqual([mine]);
    await answerQuotes(mockTrx, 6420, { env: GATES });
    await settleTechBuys();
    expect((await row(mine)).metadata.cart).toMatchObject({ state: 'approved', bySetting: {} });
    expect(await listed()).toEqual([mine]); // approved, and the Mac has not taken it yet
  });

  test('tapped on Sunday night and bought on Monday, it is in the same week for the limit and for what they spent', async () => {
    const id = await tapped();
    await run(store(6420));
    const spent = async () => (await techCart.readOfficeApprovals()).spent.map(({ cents }) => cents);
    await mockTrx.raw("update product_restock_requests set metadata = jsonb_set(metadata, '{cart,at}', to_jsonb((now() - interval '8 days')::text)) where id = ?", [id]);
    expect(await spent()).toEqual([6420]);
    await mockTrx('vendor_orders').where({ restock_request_id: id }).update({ created_at: new Date(Date.now() - 8 * 24 * HOUR) });
    expect(await spent()).toEqual([]);
  });

  test('told late, after everything already came in: the alert is there and closed', async () => {
    const id = await tapped();
    await run(store(6420));
    await mockTrx('product_restock_requests').where({ id }).update({ status: 'received' });
    await settleTechBuys();
    expect((await alerts('tech-bought:')).map(({ metadata }) => metadata.autoCleared)).toEqual([true]);
  });

  test('a product taken off the technicians\' list after the tap: the office decides', async () => {
    const id = await put('A-1');
    await tap(id);
    await mockTrx('products_catalog').where({ id: (await row(id)).product_id }).update({ tech_selectable: false });
    await answerQuotes(mockTrx, 6420, { env: GATES });
    await settleTechBuys();
    await expectWithOffice(id, 'not_for_techs', /not a product technicians order\.$/);
    const later = await tapped();
    const hide = async () => mockTrx('products_catalog').where({ id: (await row(later)).product_id }).update({ tech_selectable: false });
    expect(await run(store(6420, { between: hide }))).toMatchObject([{ status: 'returned', reason: 'not_for_techs' }]); // also at the checkout
  });

  test('a product switched off while the Mac is at the checkout is not bought', async () => {
    const id = await tapped();
    const off = async () => mockTrx('products_catalog').where({ id: (await row(id)).product_id }).update({ active: false });
    expect(await run(store(6420, { between: off }))).toMatchObject([{ status: 'returned', reason: 'not_for_techs' }]);
  });

  test('an invoice brought it in after the tap: nothing is bought again, the office decides', async () => {
    const cameIn = async (id) => mockTrx.raw("update product_restock_requests set metadata = metadata || ? where id = ?", [JSON.stringify({ cameIn: { quantity: 10, unit: 'fl_oz', on: '2026-12-28', enough: true } }), id]);
    const before = await put('A-1');
    await tap(before);
    await answerQuotes(mockTrx, 6420, { env: GATES });
    await cameIn(before);
    await settleTechBuys();
    await expectWithOffice(before, 'came_in', /an invoice already brought it in\.$/);
    const approved = await tapped();
    await cameIn(approved);
    const place = store(6420);
    expect(await run(place)).toMatchObject([{ reason: 'came_in' }]);
    expect(place).not.toHaveBeenCalled();
  });

  test('one purchase alert that cannot be saved does not hold up the next one', async () => {
    const compose = require('../services/admin-alert-compose');
    const [first, second] = [await tapped(), await tapped()];
    await run(store(6420));
    const real = compose.raiseAdminAlert;
    let failing = null;
    const spy = jest.spyOn(compose, 'raiseAdminAlert').mockImplementation(async (type, alert, options) => {
      failing ??= options.dedupeKey;
      return options.dedupeKey === failing ? null : real(type, alert, options);
    });
    try { await expect(settleTechBuys()).rejects.toThrow('was not saved'); } finally { spy.mockRestore(); }
    expect(await alerts('tech-bought:')).toHaveLength(1);
    await settleTechBuys();
    expect((await alerts('tech-bought:')).flatMap(({ metadata }) => metadata.restockRequestIds).sort()).toEqual([first, second].sort());
  });

  test('the Mac stopped after it read the total: the office decides', async () => {
    const id = await put('A-1');
    await tap(id);
    await answerQuotes(mockTrx, 6420, { env: GATES });
    await mockTrx('job_health').where({ job_name: 'siteone-mac-listener' }).update({ updated_at: new Date(Date.now() - HOUR) });
    await settleTechBuys();
    await expectWithOffice(id, 'mac_offline', /the Mac is not running\.$/);
  });

  test('two hours after the tap nothing is bought any more, however late the store answered', async () => {
    const id = await put('A-1');
    await tap(id);
    const { at } = (await row(id)).metadata.cart;
    await answerQuotes(mockTrx, 6420, { env: GATES });
    const late = new Date(new Date(at).getTime() + 1.9 * HOUR);
    await mockTrx('job_health').where({ job_name: 'siteone-mac-listener' }).update({ updated_at: late });
    await settleTechBuys({ now: late });
    expect((await row(id)).metadata.cart).toMatchObject({ state: 'approved', at });
    const place = store(6420);
    expect(await dispatchCartOrders({ conn: mockTrx, env: GATES, notify: async () => ({ id: randomUUID() }), onlyAdapters: ['siteone'], clock: () => new Date(new Date(at).getTime() + 2.1 * HOUR), registry: { siteone: { key: 'siteone', configured: () => true, quotesAtPlace: true, packagedQuantity: true, preSubmitTotal: 'vendor', place } } })).toMatchObject([{ status: 'returned', reason: 'approval_expired' }]);
    expect(place).not.toHaveBeenCalled();
  });

  test('off and on again before anyone looked: an order from before is not bought, asked or approved', async () => {
    const again = async () => { await setting(false); await mockTrx('technicians').where({ id: tech }).update({ can_buy_supplies_at: new Date(Date.now() + 5000), can_buy_supplies_by: owner }); };
    const approved = await tapped();
    await again();
    const place = store(6420);
    expect(await run(place)).toMatchObject([{ status: 'returned', reason: 'buying_off' }]);
    expect(place).not.toHaveBeenCalled();
    await techCart.decideCart({ requestIds: [approved], approve: false, adminId: admin });
    await setting(true);
    const waiting = await put('B-2');
    await tap(waiting);
    await again();
    await answerQuotes(mockTrx, 6420, { env: GATES });
    await settleTechBuys();
    expect((await row(waiting)).metadata.cart).toMatchObject({ state: 'asked', why: 'buying_off' });
  });

  test('without the setting nothing is ever bought by itself, also when the setting was never signed by anyone', async () => {
    for (const off of [{ can_buy_supplies_at: null, can_buy_supplies_by: owner }, { can_buy_supplies_at: new Date(), can_buy_supplies_by: null }, { can_buy_supplies_at: new Date(), can_buy_supplies_by: owner, active: false }]) {
      await mockTrx('technicians').where({ id: tech }).update({ active: true, ...off });
      expect((await techCart.readTechCart({ techId: tech })).buys).toBe(false);
      const id = await tapped();
      expect((await row(id))).toMatchObject({ source: 'tech_cart', metadata: { cart: { state: 'asked' }, quote: { state: 'ready' } } });
      const place = store(6420);
      expect([await run(place), place.mock.calls.length]).toEqual([[], 0]);
    }
    expect(await alerts('tech-cart:')).toHaveLength(3); // the office is asked, as before
  });

  test('only the owner login turns the setting on or off, and it says who did', async () => {
    const { updateTechnician, listTechnicians } = require('../routes/admin-timetracking')._handlers;
    await mockTrx('technicians').where({ id: tech }).update({ email: 'jo@example.com', role: 'technician' });
    const call = async (handler, req) => {
      const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
      await handler({ params: { id: tech }, query: {}, headers: {}, ...req }, res, (err) => { throw err; });
      return res;
    };
    const as = (id, email) => ({ technicianId: id, techRole: 'admin', technician: { id, role: 'admin', email } });
    const [theOwner, office] = [as(owner, 'contact@wavespestcontrol.com'), as(admin, 'office@example.com')];
    const saved = async () => { const { at, by } = await mockTrx('technicians').where({ id: tech }).first('can_buy_supplies_at as at', 'can_buy_supplies_by as by'); return { can_buy_supplies: Boolean(at), can_buy_supplies_by: by }; };
    await setting(false);
    for (const who of [office, { ...theOwner, techRole: 'technician' }]) expect((await call(updateTechnician, { ...who, body: { canBuySupplies: true } })).statusCode).toBe(403);
    expect((await call(updateTechnician, { ...theOwner, body: { canBuySupplies: 'yes' } })).statusCode).toBe(400);
    expect(await saved()).toEqual({ can_buy_supplies: false, can_buy_supplies_by: null });
    expect((await call(updateTechnician, { ...theOwner, body: { canBuySupplies: true } })).statusCode).toBe(200);
    expect(await saved()).toEqual({ can_buy_supplies: true, can_buy_supplies_by: owner });
    expect((await call(updateTechnician, { ...office, body: { name: 'Jo Example' } })).statusCode).toBe(200); // the office's own edits leave it alone
    expect(await saved()).toEqual({ can_buy_supplies: true, can_buy_supplies_by: owner });
    const shown = async (who) => (await call(listTechnicians, who)).body.technicians.find((row) => row.id === tech).can_buy_supplies;
    expect([await shown(theOwner), await shown(office), await shown({ ...theOwner, techRole: 'technician' })]).toEqual([true, undefined, undefined]);
    await call(updateTechnician, { ...theOwner, body: { canBuySupplies: false } });
    expect(await saved()).toEqual({ can_buy_supplies: false, can_buy_supplies_by: null });
    expect(await mockTrx('audit_log').where({ action: 'team.can_buy_supplies_changed', resource_id: tech })).toHaveLength(2);
  });

  test('the setting turned off while the store is asked: the office decides', async () => {
    const id = await put('A-1');
    await tap(id);
    await setting(false);
    await answerQuotes(mockTrx, 6420, { env: GATES });
    await settleTechBuys();
    await expectWithOffice(id, 'buying_off', /^\$64 from .+, buying on their own was turned off\.$/);
  });

  test.each([['before the Mac takes it', true], ['while the Mac is at the checkout', false]])('the setting turned off %s: a waiting order is not bought, and the office has it', async (_when, before) => {
    const id = await tapped();
    if (before) await setting(false);
    const place = store(6420, { between: () => setting(false) });
    expect(await run(place)).toMatchObject([{ status: 'returned', reason: 'buying_off' }]);
    expect(place).toHaveBeenCalledTimes(before ? 0 : 1);
    expect(await mockTrx('vendor_orders').where({ restock_request_id: id })).toEqual([]);
    await setting(true); // on again does not bring the old tap back
    await answerQuotes(mockTrx, 6420, { env: GATES });
    await settleTechBuys();
    expect(await run(place)).toEqual([]);
    expect((await row(id)).metadata.cart).toMatchObject({ state: 'asked' });
    expect((await alerts('cart-stopped:')).map(({ body }) => body)).toEqual([expect.stringMatching(/^Buying on their own was turned off/)]);
  });

  test('a total that went up at the checkout is priced again for the office, never bought by itself', async () => {
    const id = await tapped();
    expect(await run(store(6421))).toMatchObject([{ reason: 'over_approved' }]);
    await answerQuotes(mockTrx, 6421, { env: GATES });
    await settleTechBuys();
    expect((await row(id))).toMatchObject({ source: 'tech_cart', metadata: { quote: { state: 'ready', totalCents: 6421 } } });
    expect(await run(store(6421))).toEqual([]);
  });

  test('nobody knows if the store took it: never tried again, by a new run or by the setting', async () => {
    const id = await tapped();
    const place = store(6420, { atClick: async () => { throw Object.assign(new Error('no answer'), { ambiguous: true }); } });
    expect(await run(place)).toMatchObject([{ status: 'needs_review', reason: 'ambiguous_after_submit' }]);
    await settleTechBuys();
    await run(place);
    expect(place).toHaveBeenCalledTimes(1);
    expect(await mockTrx('vendor_orders').where({ restock_request_id: id }).first()).toMatchObject({ amount_cents: 6420 }); // counted, with no month limit set
    expect(await alerts('tech-bought:')).toEqual([]);
  });

  test('the click took so long that the claim was already parked: the order number is still written down, with no month limit set', async () => {
    const id = await tapped();
    const mine = () => mockTrx('vendor_orders').where({ restock_request_id: id });
    const atClick = async () => {
      await mine().update({ status: 'needs_review', error: 'stale_claim: parked meanwhile' });
      throw Object.assign(new Error('no answer'), { ambiguous: true, externalOrderNumber: 'TEST-99' });
    };
    await run(store(6420, { atClick }));
    expect(await mine().first()).toMatchObject({ external_order_number: 'TEST-99', amount_cents: 6420 });
  });

  test('over the week goes to the office at the tap, or once the store has said its total', async () => {
    const theirs = await put('OLD');
    await spend(44000, { request: theirs });
    await mockTrx('product_restock_requests').where({ id: theirs }).update({ status: 'ordered', source: 'auto_inventory', created_by: admin }); // the full-auto estimator's own order
    const known = await put('A-1', 61);
    expect(await tap(known)).toEqual({ state: 'asked', why: 'over_limit' });
    expect((await alerts('tech-cart:')).map(({ body }) => body)).toEqual([expect.stringMatching(/over the weekly limit\.$/)]);
    await techCart.decideCart({ requestIds: [known], approve: false, adminId: admin });
    await mockTrx('notifications').whereRaw("starts_with(metadata->>'dedupeKey', 'tech-cart:')").delete();
    const id = await tapped(6420, 60); // $60 on our prices still fits, $64.20 with tax does not
    await expectWithOffice(id, 'over_weekly_cap', /^\$64 from .+, over the limit for this week\.$/);
    const { quote } = (await row(id)).metadata;
    await expect(techCart.buyQuote({ quoteId: quote.id, totalCents: 6420, adminId: admin })).rejects.toMatchObject({ code: 'over_weekly_cap' }); // nor can the office
  });

  test('the week filled up after the approval: stopped at the last check', async () => {
    await tapped();
    const other = await put('OLD');
    const place = store(6420, { between: () => spend(44000, { request: other }) });
    expect(await run(place)).toMatchObject([{ status: 'returned', reason: 'over_weekly_cap' }]);
  });

  test.each([['unset', undefined], ['blank', ' '], ['not a number', 'five hundred']])('a weekly limit that is %s buys nothing: at the approval and at the checkout', async (_what, value) => {
    const waiting = await tapped();
    const env = { ...GATES, AUTO_ORDER_MAX_WEEKLY_CENTS: value };
    expect(await run(store(6420), env)).toMatchObject([{ reason: 'caps_unconfigured' }]);
    expect((await row(waiting)).source).toBe('tech_cart');
    if (value === undefined) delete process.env.AUTO_ORDER_MAX_WEEKLY_CENTS; else process.env.AUTO_ORDER_MAX_WEEKLY_CENTS = value;
    await expectWithOffice(await tapped(), 'caps_unconfigured', /no spending limit is set\.$/);
  });

  test('tapped in a test run and priced once ordering is live, the store never answering, or a product by request only: the office decides', async () => {
    process.env.SITEONE_BOT_DRY_RUN = 'true';
    const test = await put('A-1');
    await tap(test);
    process.env.SITEONE_BOT_DRY_RUN = 'false';
    await answerQuotes(mockTrx, 6420, { env: GATES });
    const silent = await put('B-2');
    await tap(silent);
    await settleTechBuys();
    expect((await row(silent)).metadata.cart.auto).toBeTruthy(); // still being asked
    await settleTechBuys({ now: new Date(Date.now() + 2 * HOUR + 60000) });
    const asked = await put('C-3');
    await tap(asked);
    await answerQuotes(mockTrx, 0, { env: GATES, adapter: { packagedQuantity: true, quoteOrder: async () => { throw Object.assign(new Error('stopped'), { refuse: 'by_request' }); } } });
    await settleTechBuys();
    expect(await Promise.all([test, silent, asked].map(async (id) => { const { cart } = (await row(id)).metadata; return [cart.why, cart.auto]; }))).toEqual([['switch_changed', undefined], ['approval_expired', undefined], ['by_request', undefined]]);
    expect(await alerts('tech-cart:')).toHaveLength(2);
    const about = [...await alerts('cart-stopped:'), ...await alerts('tech-cart:')].filter(({ metadata }) => metadata.restockRequestIds.includes(asked));
    expect(about).toHaveLength(1); // by request only: one alert, not two
    expect(await run(store(6420))).toEqual([]);
  });

  test('the office steps in: what it declines or asks the store about again is never bought by the setting', async () => {
    const [no, again] = [await put('A-1'), await put('B-2')];
    await tap(no);
    await tap(again);
    await techCart.decideCart({ requestIds: [no], approve: false, adminId: admin });
    expect(await techCart.decideCart({ requestIds: [again], approve: true, adminId: admin })).toEqual({ state: 'checking' });
    await answerQuotes(mockTrx, 6420, { env: GATES });
    await settleTechBuys();
    expect((await Promise.all([no, again].map(row))).map((r) => [r.status, r.source])).toEqual([['cancelled', 'tech_cart'], ['open', 'tech_cart']]);
    expect(await run(store(6420))).toEqual([]);
  });

  test('with the Mac not running the tap is an ordinary Ask: the office hears about it now', async () => {
    await mockTrx('job_health').where({ job_name: 'siteone-mac-listener' }).update({ updated_at: new Date(Date.now() - HOUR) });
    const id = await put('A-1');
    expect((await techCart.readTechCart({ techId: tech })).buys).toBe(false);
    await tap(id);
    expect([(await row(id)).metadata.cart.auto, (await alerts('tech-cart:')).length]).toEqual([undefined, 1]);
  });

  test('the week is Monday to Sunday Eastern, also when the clocks change in it, and counts an order with no restock request', async () => {
    const env = { AUTO_ORDER_MAX_WEEKLY_CENTS: '500' };
    // Not the real schema yet: another store's orders will have no request (Amazon). The transaction puts the rule back.
    await mockTrx.raw('ALTER TABLE vendor_orders ALTER COLUMN restock_request_id DROP NOT NULL');
    const left = async (now) => { let cents = 0; while (!(await weeklyCapRefusal(mockTrx, { cents: cents + 100, now: new Date(now), env }))) cents += 100; return cents; };
    // Clocks go forward on Sunday 2030-03-10 and back on Sunday 2030-11-03.
    await spend(100, { at: new Date('2030-03-04T04:59:59Z') }); // Sunday 11:59:59 PM, the week before
    await spend(200, { at: new Date('2030-03-04T05:00:00Z') }); // Monday midnight
    await spend(100, { at: new Date('2030-03-11T03:59:59Z') }); // Sunday 11:59:59 PM, an hour earlier in UTC
    await spend(400, { at: new Date('2030-03-11T04:00:00Z') }); // the next Monday
    expect([await left('2030-03-04T04:59:59Z'), await left('2030-03-06T12:00:00Z'), await left('2030-03-11T03:59:59Z'), await left('2030-03-11T04:00:00Z')]).toEqual([400, 200, 200, 100]);
    await spend(300, { at: new Date('2030-11-04T04:59:59Z') }); // Sunday 11:59:59 PM, an hour later in UTC
    expect([await left('2030-10-28T04:00:00Z'), await left('2030-11-04T05:00:00Z')]).toEqual([200, 500]);
    expect(await monthlySpentCents(mockTrx, { now: new Date('2030-03-20T12:00:00Z') })).toBe(800);
    await mockTrx('vendor_orders').where({ amount_cents: 300 }).update({ evidence: JSON.stringify({ revokedAt: '2030-11-04' }) });
    expect(await left('2030-10-30T12:00:00Z')).toBe(500); // canceled at the store
  });
});
