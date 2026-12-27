// One tap in the cart is one store order, on the migrated PostgreSQL: claimed, bought and settled together. Everything is in
// one transaction that is rolled back; the store is a stand-in and nothing is ever sent.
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
const { answerQuotes, priceAndBuy } = require('./helpers/cart-two-taps');
const { shareOut, dispatchCartOrders, returnDeadOrders } = require('../services/procurement/cart-order-dispatch');
const { withLiveSwitches } = require('../scripts/siteone-mac-order-run');
const { dispatchRestockOrder, monthlySpentCents, recoverStalePlacing, _internals: { adapterKeyFor } } = require('../services/procurement/order-dispatch');
const { revokeOrder } = require('../services/procurement/order-revoke');
const { purchaseOrderMatches } = require('../services/purchase-receipts/siteone-request-close');

jest.setTimeout(60000);
const HOUR = 3600 * 1000;
const FINAL = 'final claim check';
const GATES = { AUTO_ORDER_MAX_PER_ORDER_CENTS: '35000', AUTO_ORDER_MAX_MONTHLY_CENTS: '40000', GATE_OFFICE_CART_ORDERS: 'true', GATE_AUTO_ORDER: 'true', GATE_AUTO_ORDER_SITEONE: 'true', SITEONE_ORDER_RUNNER: 'mac' };
const env = { ...GATES };

test('the parts of a total always add up to it', () => {
  for (const [total, weights] of [[15120, [3000, 5000, 6000]], [100, [1, 1, 1]], [33333, [7, 11, 13, 17]], [500, [500]]]) {
    const parts = shareOut(total, weights);
    expect(parts.reduce((sum, part) => sum + part, 0)).toBe(total);
    expect(Math.min(...parts)).toBeGreaterThan(0);
  }
});

const SKIP = !process.env.DATABASE_URL;
(SKIP ? describe.skip : describe)('one tap, one store order, on PostgreSQL', () => {
  let conn;
  let siteOne;
  const admin = randomUUID();
  const notify = jest.fn(async () => ({ id: randomUUID() }));
  const put = async (sku, price = 100) => {
    const [id, productId] = [randomUUID(), randomUUID()];
    await mockTrx('products_catalog').insert({ id: productId, name: `Synthetic ${sku}`, active: true, tech_selectable: true, category: 'Synthetic', inventory_unit: 'fl_oz', container_size: '10 fl oz', inventory_on_hand: 1 });
    await mockTrx('vendor_pricing').insert({ id: randomUUID(), product_id: productId, vendor_id: siteOne.id, vendor_sku: sku, price, price_amount: price, shipping_cost: 0, tax_rate: 0, quantity: '10 fl oz', is_best_price: true, is_active: true, approval_status: 'approved' });
    await mockTrx('product_restock_requests').insert({ id, product_id: productId, status: 'open', source: 'admin_order_screen', requested_quantity: 10, unit: 'fl_oz', created_by: admin, created_by_name: 'Sam Example' });
    return id;
  };
  const row = (id) => mockTrx('product_restock_requests').where({ id }).first();
  const ledger = (ids) => mockTrx('vendor_orders').whereIn('restock_request_id', ids).orderBy('amount_cents');
  // Both taps: ours is `shownCents`, the store says `totalCents`.
  const tap = async (requestIds, shownCents, totalCents = shownCents) => { await techCart.orderOfficeCart({ requestIds, shownCents }); return priceAndBuy(mockTrx, { requestId: requestIds[0], totalCents, adminId: admin }); };
  // A store that asks at the cart, on the review page and right before the click, like the real one.
  const store = (total, { atClick = null } = {}) => jest.fn(async ({ beforeSubmit }) => {
    for (const what of ['cart total', 'order', FINAL]) {
      const verdict = await beforeSubmit(total, what);
      if (!verdict.ok) throw Object.assign(new Error(verdict.message), { refuse: verdict.reason, cents: total, clicked: false });
    }
    if (atClick) throw atClick;
    return { externalOrderNumber: 'TEST-77', amountCents: total, evidence: {} };
  });
  const stopAlerts = () => mockTrx('notifications').whereRaw("starts_with(metadata->>'dedupeKey', 'cart-stopped:')").orderBy('created_at').select('title', 'body', 'metadata');
  const failure = (message, props) => Object.assign(new Error(message), props);
  const run = (place, { now = new Date(), using = env, onlyAdapters = ['siteone'] } = {}) => dispatchCartOrders({
    conn: mockTrx, env: using, notify, clock: typeof now === 'function' ? now : () => now, onlyAdapters,
    registry: { siteone: place ? { key: 'siteone', configured: () => true, quotesAtPlace: true, packagedQuantity: true, preSubmitTotal: 'vendor', place } : { remoteRunner: 'mac' } },
  });
  const three = async () => { const ids = [await put('A-1', 30), await put('B-2', 50), await put('C-3', 60)]; await tap(ids, 14000, 15120); return ids; };
  const expectBackInCart = async (ids, stop) => {
    for (const id of ids) {
      const { source, status, metadata } = await row(id);
      expect({ source, status, cart: metadata.cart }).toEqual({ source: 'admin_order_screen', status: 'open', cart: undefined });
      expect(metadata.stop).toMatchObject(stop);
    }
    expect(await ledger(ids)).toEqual([]);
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
    [...Object.keys(GATES), 'GATE_TECH_CART_ORDERS'].forEach((gate) => { delete process.env[gate]; });
    await mockTrx.rollback();
  });
  afterAll(() => conn?.destroy());

  test('three products are bought in one order: one PO, one number, and shares that add up to the total', async () => {
    const ids = await three();
    const place = store(15120);
    expect(await run(place)).toMatchObject([{ status: 'placed', externalOrderNumber: 'TEST-77', amountCents: 15120 }]);
    expect(place).toHaveBeenCalledTimes(1);
    const { lines, poNumber } = place.mock.calls[0][0];
    expect(lines.map(({ vendorSku }) => vendorSku).sort()).toEqual(['A-1', 'B-2', 'C-3']);
    expect(poNumber).toMatch(/^WAVES-[A-F0-9]{8}$/);
    const rows = await ledger(ids);
    expect(rows.map((r) => [r.status, r.external_order_number, r.amount_cents, r.request_payload.poNumber])).toEqual([3240, 5400, 6480].map((cents) => ['placed', 'TEST-77', cents, poNumber]));
    expect(rows.every((r) => purchaseOrderMatches(r, poNumber))).toBe(true);
    expect((await Promise.all(ids.map(row))).map((r) => r.status)).toEqual(['ordered', 'ordered', 'ordered']);
    await run(place);
    expect(place).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
  });

  test.each([
    ['the adapter says it may have gone out', { ambiguous: true, clicked: true }],
    ['the adapter does not say it never clicked', {}],
    ['a run-level failure that does not say it never clicked', { runLevel: true }],
  ])('after the last check, when %s, every line says check with the store and it is never tried again', async (_what, props) => {
    const ids = await three();
    const place = store(15120, { atClick: failure('no answer', props) });
    expect(await run(place)).toMatchObject([{ status: 'needs_review', reason: 'ambiguous_after_submit' }]);
    const rows = await ledger(ids);
    expect(rows.map((r) => [r.status, r.amount_cents, Boolean(r.placed_at)])).toEqual([3240, 5400, 6480].map((cents) => ['needs_review', cents, true]));
    expect((await techCart.readOfficeOrders({ lines: [] })).sent.filter((line) => ids.includes(line.requestId)).map((line) => line.state)).toEqual(['check', 'check', 'check']);
    await run(place);
    expect(place).toHaveBeenCalledTimes(1);
    await expect(operations.updateRestockRequest(ids[0], { action: 'mark_ordered' }, { actorId: admin })).rejects.toMatchObject({ code: 'auto_order_out' });
    expect(rows.map((r) => r.evidence.bell.title)).toEqual(['A-1', 'B-2', 'C-3'].map((sku) => expect.stringContaining(`Synthetic ${sku}`))); // each is settled on its own
  });

  test('a second run, or a second tap, while the first is at the store buys nothing', async () => {
    const ids = await three();
    const second = store(15120);
    const first = jest.fn(async (args) => {
      expect(await run(second)).toEqual([]);
      await expect(tap(ids, 14000)).rejects.toMatchObject({ code: 'cart_changed' });
      return store(15120)(args);
    });
    expect(await run(first)).toMatchObject([{ status: 'placed' }]);
    expect(second).not.toHaveBeenCalled();
  });

  test('while it is at the store, each line holds only its share, so a run that dies there counts the order once', async () => {
    const ids = await three();
    let held;
    await run(jest.fn(async (args) => { const order = await store(15120)(args); held = await ledger(ids); return order; }));
    expect(held.map((r) => [r.status, r.amount_cents, Boolean(r.evidence.armedAt)])).toEqual([3240, 5400, 6480].map((cents) => ['placing', cents, true]));
  });

  test('one item the store does not have: nothing is bought, all lines are back in the cart, and it names the item', async () => {
    const ids = await three();
    const place = jest.fn(async () => { throw failure('sold out', { refuse: 'not_available', vendorSku: 'B-2', clicked: false }); });
    expect(await run(place)).toMatchObject([{ status: 'returned', reason: 'not_available' }]);
    await expectBackInCart(ids, { why: 'not_available', requestId: ids[1] });
    expect(notify).not.toHaveBeenCalled();
    expect(await stopAlerts()).toMatchObject([{ metadata: { restockRequestIds: expect.arrayContaining(ids) } }]);
    await tap(ids, 14000, 15120); // and it can be ordered again, which settles the alert
    expect((await stopAlerts())[0].metadata.autoCleared).toBe(true);
    expect((await row(ids[0])).metadata.stop).toBeUndefined();
    expect(await run(store(15120))).toMatchObject([{ status: 'placed' }]);
  });

  test('the limits count the whole order, once', async () => {
    const big = [await put('A-1', 150), await put('B-2', 150)];
    await tap(big, 30000, 35000);
    expect(await run(store(35001))).toMatchObject([{ reason: 'over_per_order_cap' }]);
    await expectBackInCart(big, { why: 'over_per_order_cap', cents: 35001 });
    await tap(big, 30000, 32000);
    expect(await run(store(32000))).toMatchObject([{ status: 'placed' }]); // three checks of $320 are still $320 of the $400
    const more = [await put('C-3', 40), await put('D-4', 40)];
    process.env.AUTO_ORDER_MAX_MONTHLY_CENTS = '50000'; // the month filled up after the tap
    await tap(more, 8000, 8001);
    process.env.AUTO_ORDER_MAX_MONTHLY_CENTS = '40000';
    expect(await run(store(8001))).toMatchObject([{ reason: 'over_monthly_cap' }]);
    await tap(more, 8000);
    expect(await run(store(8000))).toMatchObject([{ status: 'placed' }]);
  });

  test('a store total above what was approved is not bought', async () => {
    const ids = await three();
    expect(await run(store(15121))).toMatchObject([{ reason: 'over_approved' }]); // approved: exactly 151.20
    await expectBackInCart(ids, { why: 'over_approved', cents: 15121 });
    expect((await row(ids[0])).metadata.quote).toMatchObject({ state: 'asked', count: 3 }); // the new total, for a fresh tap
    expect(await run(store(1))).toEqual([]);
  });

  test.each([['the item number', { vendor_sku: 'C-9' }], ['the size, so another count of packages', { quantity: '5 fl oz' }]])('our price list changed %s since the total was read: nothing is bought', async (_what, change) => {
    const ids = await three();
    await mockTrx('vendor_pricing').where({ vendor_sku: 'C-3', vendor_id: siteOne.id }).update(change);
    const place = store(15120);
    expect(await run(place)).toMatchObject([{ reason: 'item_changed' }]);
    expect(place).not.toHaveBeenCalled();
    await expectBackInCart(ids, { why: 'item_changed', requestId: ids[2] });
  });

  test('a price on file that is out of date does not stop a total the office approved', async () => {
    const id = await put('A-1', 30);
    await tap([id], 3000, 9000);
    expect(await run(store(9000))).toMatchObject([{ status: 'placed' }]);
  });

  test('a line taken off after the tap stops the whole order', async () => {
    const [gone, ...rest] = await three();
    await operations.updateRestockRequest(gone, { action: 'cancel' }, { actorId: admin });
    const place = store(12000);
    expect(await run(place)).toMatchObject([{ reason: 'cart_changed' }]);
    expect(place).not.toHaveBeenCalled();
    await expectBackInCart(rest, { why: 'cart_changed' });
  });

  test('a line is never bought on its own, outside its order', async () => {
    const [id] = await three();
    const place = store(3000);
    const adapters = { siteone: { key: 'siteone', configured: () => true, quotesAtPlace: true, packagedQuantity: true, preSubmitTotal: 'vendor', place } };
    expect(await dispatchRestockOrder(id, { conn: mockTrx, adapters, env, notify })).toMatchObject({ skipped: 'cart_order' });
    expect(place).not.toHaveBeenCalled();
  });

  test('two hours after the tap it is not bought: the lines go back, whichever machine looks', async () => {
    const ids = await three();
    const place = store(15120);
    expect(await run(null, { onlyAdapters: null })).toEqual([]); // the server leaves a fresh order to the Mac
    expect(await run(null, { onlyAdapters: null, now: new Date(Date.now() + 2 * HOUR + 60000) })).toMatchObject([{ reason: 'approval_expired' }]);
    await expectBackInCart(ids, { why: 'approval_expired' });
    expect(await run(place)).toEqual([]);
    expect(place).not.toHaveBeenCalled();
  });

  test.each([['GATE_AUTO_ORDER'], ['GATE_AUTO_ORDER_SITEONE'], ['GATE_OFFICE_CART_ORDERS']])('switched off by %s, nothing is bought and the lines go back', async (gate) => {
    const ids = await three();
    process.env[gate] = 'false';
    const place = store(15120);
    expect(await run(place, { using: { ...env, [gate]: 'false' } })).toMatchObject([{ reason: 'vendor_gated' }]);
    expect(place).not.toHaveBeenCalled();
    await expectBackInCart(ids, { why: 'vendor_gated' });
  });

  test('a closed Chrome leaves the order waiting, with nothing claimed, for the next try', async () => {
    const ids = await three();
    await expect(run(jest.fn(async () => { throw failure('Chrome is not reachable', { runLevel: true, clicked: false }); }))).rejects.toThrow('Chrome is not reachable');
    expect(await ledger(ids)).toEqual([]);
    expect((await techCart.waitingCartOrders(mockTrx)).filter((id) => ids.includes(id))).toHaveLength(3);
    expect(await run(store(15120))).toMatchObject([{ status: 'placed' }]);
  });

  test('a confirmation with another total counts what the store charged, on every line', async () => {
    const ids = await three();
    await run(store(15120, { atClick: failure('the total differs', { ambiguous: true, clicked: true, cents: 28000 }) }));
    expect((await ledger(ids)).map((r) => [r.status, r.amount_cents])).toEqual([6000, 10000, 12000].map((cents) => ['needs_review', cents]));
  });

  test('an approval that gets too old while the checkout is walked is not bought', async () => {
    const ids = await three();
    const clicked = jest.fn();
    let wait = 0;
    const slow = jest.fn(async ({ beforeSubmit }) => {
      expect(await beforeSubmit(15120, 'order')).toEqual({ ok: true });
      wait = 2 * HOUR;
      const verdict = await beforeSubmit(15120, FINAL);
      if (!verdict.ok) throw failure(verdict.message, { refuse: verdict.reason, clicked: false });
      clicked();
      return { externalOrderNumber: 'TEST-77', amountCents: 15120, evidence: {} };
    });
    expect(await run(slow, { now: () => new Date(Date.now() + wait) })).toMatchObject([{ reason: 'approval_expired' }]);
    expect(clicked).not.toHaveBeenCalled();
    await expectBackInCart(ids, { why: 'approval_expired' });
  });

  test('a run that found the order too old leaves it alone when the Mac claimed it meanwhile', async () => {
    const ids = await three();
    const old = { onlyAdapters: null, clock: () => new Date(Date.now() + 2 * HOUR + 60000) };
    let claimed;
    const seen = Object.assign(function late(...args) { return mockTrx(...args); }, { raw: (...args) => mockTrx.raw(...args) });
    // The scan is over, and before this run takes its locks the Mac claims every line.
    seen.transaction = async (work) => { if (!claimed) { claimed = true; for (const id of ids) await mockTrx('vendor_orders').insert({ id: randomUUID(), restock_request_id: id, vendor_id: siteOne.id, adapter: 'siteone', status: 'placing' }); } return mockTrx.transaction(work); };
    expect(await dispatchCartOrders({ conn: seen, env, notify, registry: { siteone: { remoteRunner: 'mac' } }, ...old })).toMatchObject([{ skipped: 'already_claimed' }]);
    expect((await Promise.all(ids.map(row))).map((r) => r.source)).toEqual(['cart_order', 'cart_order', 'cart_order']);
    expect(await ledger(ids)).toHaveLength(3);
  });

  test('a run that died before the last check gives the lines back; one that may have clicked does not', async () => {
    const staleBefore = new Date(Date.now() + 60000);
    const died = async (what) => { // the claims a run leaves behind when the Mac stops at `what`
      const ids = await three();
      let left;
      await run(jest.fn(async ({ beforeSubmit }) => { await beforeSubmit(15120, what); left = await ledger(ids); throw failure('gone', { refuse: 'x', clicked: false }); }));
      for (const [i, id] of ids.entries()) {
        await mockTrx('product_restock_requests').where({ id }).update({ source: 'cart_order', metadata: JSON.stringify({ ...(await row(id)).metadata, vendorId: siteOne.id, cart: { at: new Date().toISOString(), cents: 1, maxCents: 1, order: { id: left[0].request_payload.orderId, count: 3 }, before: { source: 'admin_order_screen', cart: null } } }) });
        await mockTrx('vendor_orders').insert({ ...left[i], request_payload: JSON.stringify(left[i].request_payload), evidence: JSON.stringify(left[i].evidence) });
      }
      return ids;
    };
    const armed = await died(FINAL);
    expect(await returnDeadOrders({ conn: mockTrx, staleBefore })).toEqual([]);
    expect((await ledger(armed)).map((r) => r.status)).toEqual(['placing', 'placing', 'placing']);
    const unsent = await died('order');
    expect(await returnDeadOrders({ conn: mockTrx, staleBefore: new Date(Date.now() - HOUR) })).toEqual([]); // still beating
    // If giving it back failed, the sweep that says "check with the store" still leaves it alone: only the armed order is parked.
    await recoverStalePlacing({ conn: mockTrx, notify, now: new Date(Date.now() + 24 * HOUR) });
    const statuses = async (own) => [...new Set((await ledger(own)).map((r) => r.status))];
    expect([await statuses(armed), await statuses(unsent)]).toEqual([['needs_review'], ['placing']]);
    expect(await returnDeadOrders({ conn: mockTrx, staleBefore })).toMatchObject([{ reason: 'run_died' }]);
    await expectBackInCart(unsent, { why: 'run_died' });
  });

  test('more products than one order can hold are refused at the tap', async () => {
    const ids = [];
    for (let i = 0; i < 21; i += 1) ids.push(await put(`N-${i}`, 1));
    await expect(tap(ids, 2100)).rejects.toMatchObject({ code: 'too_many' });
    expect((await row(ids[0])).source).toBe('admin_order_screen');
  });

  test('one product of an order canceled at the store: the whole order still counts until all of it is', async () => {
    const ids = await three();
    await run(store(15120));
    const spent = () => monthlySpentCents(mockTrx);
    const cancel = async (id) => revokeOrder(await mockTrx('vendor_orders').where({ restock_request_id: id }).first());
    const before = await spent();
    await cancel(ids[0]);
    await cancel(ids[1]);
    expect(await spent()).toBe(before); // our split of the total is not what the store gives back
    await cancel(ids[2]);
    expect(await spent()).toBe(before - 15120);
  });

  test('an alert that could not be sent is reported, whichever product it was about', async () => {
    const ids = await three();
    notify.mockResolvedValueOnce({ id: randomUUID() }).mockResolvedValueOnce(null);
    const [result] = await run(store(15120, { atClick: failure('no answer', { ambiguous: true }) }));
    const unsent = (await ledger(ids)).filter((r) => !r.evidence.bellAt).map((r) => r.id);
    expect(unsent).toHaveLength(1);
    expect(result.bellsPending).toEqual(unsent);
  });

  test('a switch changed while the store is walked, a test run turned live too: nothing is bought until a fresh tap', async () => {
    const ids = await three();
    const place = store(15120);
    const live = { GATE_AUTO_ORDER: 'true', GATE_AUTO_ORDER_SITEONE: 'true', SITEONE_ORDER_RUNNER: 'mac', SITEONE_BOT_DRY_RUN: 'false' };
    const watched = withLiveSwitches({ place }, { readLive: async () => live, launch: { ...live, SITEONE_BOT_DRY_RUN: 'true' } });
    await expect(run(watched.place)).rejects.toMatchObject({ runLevel: true });
    await expectBackInCart(ids, { why: 'switch_changed' });
    expect(await run(place)).toEqual([]);
  });

  test.each([['given in a test run', (cart) => cart], ['that does not say which it was', ({ testRun: _unknown, ...cart }) => cart]])('an approval %s, still waiting when ordering turns live, buys nothing', async (_what, stored) => {
    const ids = await three();
    await expect(run(jest.fn(async () => { throw failure('Chrome is not reachable', { runLevel: true, clicked: false }); }))).rejects.toThrow('Chrome is not reachable');
    for (const id of ids) { const { metadata } = await row(id); await mockTrx('product_restock_requests').where({ id }).update({ metadata: JSON.stringify({ ...metadata, cart: stored(metadata.cart) }) }); }
    const place = store(15120);
    const live = { ...env, SITEONE_BOT_DRY_RUN: 'false' };
    expect(await run(place, { using: live })).toMatchObject([{ reason: 'switch_changed' }]);
    expect(place).not.toHaveBeenCalled();
    await expectBackInCart(ids, { why: 'switch_changed' });
    process.env.SITEONE_BOT_DRY_RUN = 'false';
    try { await tap(ids, 14000, 15120); } finally { delete process.env.SITEONE_BOT_DRY_RUN; }
    expect(await run(place, { using: live })).toMatchObject([{ status: 'placed' }]); // a fresh tap, live
  });

  test('the way to pay that was shown is the one that buys: any other goes back to the cart, and an order paid by card is never tried twice', async () => {
    const CARD = 'Spark-4321';
    const withCard = { ...env, SITEONE_SAVED_CARD: CARD };
    const ids = [await put('A-1', 30), await put('B-2', 50)];
    const place = store(8600);
    const price = async (payCard) => {
      await techCart.orderOfficeCart({ requestIds: ids, shownCents: 8000 });
      await answerQuotes(mockTrx, 8600, { adapter: { packagedQuantity: true, quoteOrder: async () => ({ totalCents: 8600, inStock: 2, payCard }) } });
      return { quoteId: (await row(ids[0])).metadata.quote.id, totalCents: 8600, adminId: admin };
    };
    // Shown Pay at Branch, then the card was set; and the other way around.
    for (const [shown, using] of [[null, withCard], [CARD, env], [CARD, { ...env, SITEONE_SAVED_CARD: 'Other-8765' }]]) {
      await techCart.buyQuote({ ...await price(shown), payCard: shown });
      expect(await run(place, { using })).toMatchObject([{ reason: 'switch_changed' }]);
      await expectBackInCart(ids, { why: 'switch_changed' });
    }
    expect(place).not.toHaveBeenCalled();
    // The screen says which one Buy approves; a page from before cards says none.
    const quote = await price(CARD);
    for (const payCard of [undefined, 'Other-8765']) await expect(techCart.buyQuote({ ...quote, payCard })).rejects.toMatchObject({ code: 'quote_changed' });
    await techCart.buyQuote({ ...quote, payCard: CARD });
    const unclear = store(8600, { atClick: failure('declined?', { ambiguous: true }) });
    expect(await run(unclear, { using: withCard })).toMatchObject([{ status: 'needs_review', reason: 'ambiguous_after_submit' }]);
    await run(unclear, { using: withCard });
    expect(unclear).toHaveBeenCalledTimes(1);
    expect((await ledger(ids)).reduce((sum, r) => sum + r.amount_cents, 0)).toBe(8600);
  });

  test('declining what a technician asked for clears the alert that its order had stopped', async () => {
    process.env.GATE_TECH_CART_ORDERS = 'true'; // cleared with the others
    const id = await put('T-1', 100);
    await mockTrx('product_restock_requests').where({ id }).update({ source: 'tech_cart' });
    const asked = { requestIds: [id], adminId: admin };
    expect(await techCart.orderCart({ requestIds: [id], techId: admin, techName: 'Sam Example' })).toMatchObject({ state: 'asked' });
    await priceAndBuy(mockTrx, { requestId: id, totalCents: 10700, adminId: admin });
    expect(await run(store(10701))).toMatchObject([{ status: 'returned' }]);
    expect((await stopAlerts())[0].metadata.autoCleared).toBeUndefined();
    await techCart.decideCart({ ...asked, approve: false });
    expect((await stopAlerts())[0].metadata.autoCleared).toBe(true);
  });

  test('a test run buys nothing and says so', async () => {
    const ids = await three();
    expect(await run(jest.fn(async () => ({ dryRun: true, amountCents: 15120, evidence: {} })))).toMatchObject([{ reason: 'dry_run' }]);
    await expectBackInCart(ids, { why: 'dry_run', cents: 15120 });
    expect(await stopAlerts()).toMatchObject([{ body: 'Test run, nothing was bought, so the 3 products are back in the cart.' }]);
  });

  test('bought but not written down: every line says check, and it is never bought again', async () => {
    const ids = await three();
    await mockTrx.raw(`create or replace function pg_temp.refuse_placed() returns trigger as $$ begin if new.status = 'placed' then raise exception 'disk full'; end if; return new; end $$ language plpgsql`);
    await mockTrx.raw('create trigger refuse_placed before update on vendor_orders for each row execute function pg_temp.refuse_placed()');
    const place = store(15120);
    expect(await run(place)).toMatchObject([{ status: 'needs_review', reason: 'persist_after_placement', externalOrderNumber: 'TEST-77' }]);
    expect((await ledger(ids)).map((r) => [r.status, r.external_order_number, r.amount_cents])).toEqual([3240, 5400, 6480].map((cents) => ['needs_review', 'TEST-77', cents]));
    await run(place);
    expect(place).toHaveBeenCalledTimes(1);
  });
});
