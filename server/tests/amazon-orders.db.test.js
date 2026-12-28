// Ordering from Amazon (services/procurement/amazon-orders.js) on the migrated PostgreSQL, against a stand-in for Amazon.
// Everything is in one transaction that is rolled back, except the two-taps test, which needs two real connections.
const { randomUUID, createHash } = require('crypto');
const knex = require('knex');

let mockTrx;
let mockBeforeNext = null; // runs once, right before the service's next transaction
let mockAfterNext = null; // runs once, right after the next transaction the service commits
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../models/db', () => new Proxy(function db() {}, {
  apply: (_target, _this, args) => mockTrx(...args),
  get: (_target, key) => (key === 'transaction' && (mockBeforeNext || mockAfterNext) ? async (fn) => {
    const [before, after] = [mockBeforeNext, mockAfterNext];
    [mockBeforeNext, mockAfterNext] = [null, null];
    await before?.();
    const out = await mockTrx.transaction(fn);
    await after?.();
    return out;
  } : typeof mockTrx[key] === 'function' ? mockTrx[key].bind(mockTrx) : mockTrx[key]),
}));
jest.mock('../services/admin-alert-compose', () => ({ ...jest.requireActual('../services/admin-alert-compose'), raiseAdminAlert: jest.fn(async () => ({ id: null })) }));
const { raiseAdminAlert } = require('../services/admin-alert-compose');
const amazon = require('../services/procurement/amazon-orders');
const { monthlySpentCents } = require('../services/procurement/order-dispatch');

jest.setTimeout(60000);
const env = {
  GATE_AMAZON_PUNCHOUT: 'true', AMAZON_PUNCHOUT_LOGIN: 'login-1', AMAZON_PUNCHOUT_SECRET: 'secret-1', AMAZON_PUNCHOUT_USER_EMAIL: 'buyer@example.com',
  AMAZON_PUNCHOUT_ORDER_URL: 'https://orders.amazonsedi.com/po', AMAZON_PUNCHOUT_MODE: 'test', AMAZON_PUNCHOUT_MAX_EXTRA_CENTS: '0', AUTO_ORDER_MAX_PER_ORDER_CENTS: '35000', AUTO_ORDER_MAX_WEEKLY_CENTS: '40000',
};
const SESSION = '135-4871846-5290837';
let carts = 0; // each cart is another one of Amazon's, unless a test says which
const cartXml = ({ cookie, session = `135-4871846-${String(1000000 + (carts += 1))}`, price = '100.00', quantity = 1, header = '<Tax><Money currency="USD">7.00</Money></Tax>', items = null }) => `<cXML><Message><PunchOutOrderMessage><BuyerCookie>${cookie}</BuyerCookie><PunchOutOrderMessageHeader>${header}</PunchOutOrderMessageHeader>${items ?? `<ItemIn quantity="${quantity}"><ItemID><SupplierPartID>B000EXMPL1</SupplierPartID><SupplierPartAuxiliaryID>${session},1</SupplierPartAuxiliaryID></ItemID><ItemDetail><UnitPrice><Money currency="USD">${price}</Money></UnitPrice><Description>Synthetic item</Description><UnitOfMeasure>EA</UnitOfMeasure><Classification>1</Classification></ItemDetail></ItemIn>`}</PunchOutOrderMessage></Message></cXML>`;
const says = (body, http = 200) => jest.fn(async () => ({ status: http, text: async () => body }));
const status = (code, http) => says(`<cXML><Response><Status code="${code}"/></Response></cXML>`, http);
const SKIP = !process.env.DATABASE_URL;
(SKIP ? describe.skip : describe)('ordering from Amazon, on PostgreSQL', () => {
  let conn;
  const admin = randomUUID();
  // Opens Amazon as the office does, and gives back what only Amazon's page would know.
  const open = async (over = {}) => {
    const fetchImpl = says('<cXML><Response><Status code="200"/><PunchOutSetupResponse><StartPage><URL>https://www.amazon.com/start</URL></StartPage></PunchOutSetupResponse></Response></cXML>');
    const { url } = await amazon.startShopping({ adminId: admin, env: { ...env, ...over }, fetchImpl });
    const [to, { body }] = fetchImpl.mock.calls[0];
    return { url, to, body, token: /amazon-cart\/([0-9a-f]{64})</.exec(body)[1], cookie: /<BuyerCookie>([^<]+)/.exec(body)[1] };
  };
  const waiting = async (cart = {}, over = {}) => {
    const { token, cookie } = await open(over);
    await amazon.receiveCart({ token, xml: cartXml({ cookie, ...cart }) });
    return mockTrx('amazon_carts').where({ buyer_cookie: cookie }).first();
  };
  const most = (cart, extra) => { const taxed = cart.item_cents + (cart.shipping_cents || 0) + Number(extra); return taxed + Math.max(cart.tax_cents || 0, Math.ceil(taxed * 0.1)); };
  const buy = (cart, fetchImpl, over = {}) => amazon.buyCart({ cartId: cart.id, totalCents: cart.total_cents, maxCents: over.maxCents ?? most(cart, over.AMAZON_PUNCHOUT_MAX_EXTRA_CENTS || 0), adminId: admin, env: { ...env, ...over }, fetchImpl });
  // What the office answers, about the order as it is now unless a test says otherwise.
  const say = async (cart, answer, version) => amazon.answerOrder({ cartId: cart.id, answer, version: version ?? (await order(cart)).updated_at.toISOString(), adminId: admin });
  const order = (cart) => mockTrx('vendor_orders').where({ amazon_cart_id: cart.id }).first();
  const shown = async (cart) => (await amazon.readAmazonCarts({ env })).carts.find(({ id }) => id === cart.id);

  beforeAll(() => { conn = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } }); });
  afterAll(() => conn.destroy());
  beforeEach(async () => {
    raiseAdminAlert.mockReset().mockResolvedValue({ id: null });
    mockTrx = await conn.transaction();
    await mockTrx('technicians').insert({ id: admin, name: 'Sam Example' });
  });
  afterEach(() => mockTrx.rollback());

  describe('opening Amazon and getting the cart back', () => {
    test('asks the address of its mode, and keeps only a hash of the token', async () => {
      const { url, to, token } = await open({ AMAZON_PUNCHOUT_MODE: 'test' });
      expect([url, to]).toEqual(['https://www.amazon.com/start', 'https://abintegrations.amazon.com/punchout/test']);
      expect((await open({ AMAZON_PUNCHOUT_MODE: 'live' })).to).toBe('https://abintegrations.amazon.com/punchout');
      const rows = await mockTrx('amazon_carts').where({ return_token_hash: createHash('sha256').update(token).digest('hex') });
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows)).not.toContain(token);
    });
    test.each([['the switch off', { GATE_AMAZON_PUNCHOUT: '1' }], ['no login saved', { AMAZON_PUNCHOUT_SECRET: '' }],
      ['an order address that is not Amazon', { AMAZON_PUNCHOUT_ORDER_URL: 'https://amazonsedi.com.example.com/po' }], ['an order address without https', { AMAZON_PUNCHOUT_ORDER_URL: 'http://orders.amazonsedi.com/po' }],
      ['no limit set on Amazon', { AMAZON_PUNCHOUT_MAX_EXTRA_CENTS: '' }], ['a mode with a slip in it', { AMAZON_PUNCHOUT_MODE: 'Live' }], ['no mode', { AMAZON_PUNCHOUT_MODE: undefined }]])('%s: Amazon is not asked', async (_, over) => {
      await expect(open(over)).rejects.toMatchObject({ code: 'switched_off' });
    });
    test('the address works once, and only for its own cart', async () => {
      const mine = await open();
      const other = await open();
      expect(await amazon.receiveCart({ token: mine.token, xml: cartXml({ cookie: other.cookie }) })).toBe(false);
      expect(await amazon.receiveCart({ token: mine.token, xml: cartXml({ cookie: mine.cookie }) })).toEqual({ empty: false });
      expect(await amazon.receiveCart({ token: mine.token, xml: cartXml({ cookie: mine.cookie, price: '1.00' }) })).toBe(false);
      expect(await mockTrx('amazon_carts').where({ buyer_cookie: mine.cookie }).first()).toMatchObject({ status: 'returned', total_cents: 10700, tax_cents: 700 });
      expect(await mockTrx('vendor_orders').whereNotNull('amazon_cart_id')).toHaveLength(0);
    });
    test('a message it cannot read is refused the same way for any token', async () => {
      const { token } = await open();
      for (const one of [token, 'f'.repeat(64)]) await expect(amazon.receiveCart({ token: one, xml: '<cXML>' })).rejects.toMatchObject({ badMessage: true });
    });
    test('too late, it stores nothing', async () => {
      const { token, cookie } = await open();
      expect(await amazon.receiveCart({ token, xml: cartXml({ cookie }), now: new Date(Date.now() + 2 * 3600 * 1000 + 1000) })).toBe(false);
    });
    test('an empty cart leaves the address open for the real one', async () => {
      const { token, cookie } = await open();
      expect(await amazon.receiveCart({ token, xml: cartXml({ cookie, items: '' }) })).toEqual({ empty: true });
      expect(await amazon.receiveCart({ token, xml: cartXml({ cookie }) })).toEqual({ empty: false });
    });
  });

  describe('Buy', () => {
    test('sends the cart once, writes who tapped, and counts it toward the limits', async () => {
      const before = await monthlySpentCents(mockTrx);
      const cart = await waiting({ session: SESSION });
      const fetchImpl = status(200);
      expect(await buy(cart, fetchImpl)).toEqual({ state: 'sent' });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const [to, { body, redirect }] = fetchImpl.mock.calls[0];
      expect([to, redirect]).toEqual([env.AMAZON_PUNCHOUT_ORDER_URL, 'error']);
      expect(body).toContain(`${SESSION},1</SupplierPartAuxiliaryID>`);
      expect(body).toContain('<Total><Money currency="USD">100.00</Money></Total>');
      expect(await order(cart)).toMatchObject({ status: 'placed', amount_cents: 11000, restock_request_id: null, request_payload: { boughtBy: admin, testMode: true } });
      expect(await monthlySpentCents(mockTrx)).toBe(before + 11000);
      await expect(buy(cart, fetchImpl)).rejects.toMatchObject({ code: 'cart_used' });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(await shown(cart)).toMatchObject({ state: 'sent' });
    });
    test('the claim is saved before Amazon is asked', async () => {
      const cart = await waiting();
      let seen;
      await buy(cart, jest.fn(async () => { seen = await order(cart); return { text: async () => '' }; }));
      expect(seen).toMatchObject({ status: 'placing', amount_cents: 11000 });
    });
    test.each([
      ['no answer', jest.fn(async () => { throw new Error('timeout'); })], ['an error page', says('<html>Bad gateway</html>')], ['a server error', status(500)], ['a code we do not know', status(409)],
      ['a yes on an error page', status(200, 502)], ['a no on an error page', status(401, 503)],
    ])('%s: never sent again, counted, the office is told, and nothing else is bought until a person answers', async (_, fetchImpl) => {
      const before = await monthlySpentCents(mockTrx);
      const cart = await waiting();
      const next = await waiting({ price: '10.00' });
      expect(await buy(cart, fetchImpl)).toEqual({ state: 'check' });
      await expect(buy(cart, fetchImpl)).rejects.toMatchObject({ code: 'cart_used' });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
      expect(await monthlySpentCents(mockTrx)).toBe(before + 11000);
      const later = status(200);
      await expect(buy(next, later)).rejects.toMatchObject({ code: 'order_unclear' });
      expect(later).not.toHaveBeenCalled();
      await say(cart, 'not_there');
      expect(await monthlySpentCents(mockTrx)).toBe(before);
      expect(await shown(cart)).toBeUndefined();
      expect(await buy(next, later)).toEqual({ state: 'sent' });
    });
    test('it did go through: it stays counted and shows as sent, and an old screen that says no changes nothing', async () => {
      const cart = await waiting();
      await buy(cart, status(503));
      await say(cart, 'there');
      expect(await shown(cart)).toMatchObject({ state: 'sent' });
      for (const answer of ['there', 'not_there']) await expect(say(cart, answer)).rejects.toMatchObject({ code: 'cart_used' });
    });
    test('sent, then refused by email: it stops counting, once, and the row says who said so', async () => {
      const before = await monthlySpentCents(mockTrx);
      const cart = await waiting();
      await buy(cart, status(200));
      await expect(say(cart, 'there')).rejects.toMatchObject({ code: 'cart_used' });
      await say(cart, 'refused');
      expect(await monthlySpentCents(mockTrx)).toBe(before);
      expect((await order(cart)).evidence).toMatchObject({ revokedBy: admin });
      await expect(say(cart, 'refused')).rejects.toMatchObject({ code: 'cart_used' });
    });
    test('a clear no: not counted, and the cart is not offered again', async () => {
      const before = await monthlySpentCents(mockTrx);
      const cart = await waiting();
      expect(await buy(cart, status(401))).toEqual({ state: 'stopped' });
      expect(await monthlySpentCents(mockTrx)).toBe(before);
      await expect(buy(cart, status(200))).rejects.toMatchObject({ code: 'cart_used' });
    });
    test('the portal stopped while it was sent: a person is asked, and it is not sent again', async () => {
      const cart = await waiting();
      await buy(cart, status(200));
      await mockTrx('vendor_orders').where({ amazon_cart_id: cart.id }).update({ status: 'placing', placed_at: null, updated_at: new Date(Date.now() - 11 * 60 * 1000) });
      expect(await amazon.markDeadOrders()).toBe(1);
      expect(await order(cart)).toMatchObject({ status: 'needs_review' });
      expect(await shown(cart)).toMatchObject({ state: 'check' });
    });
    test.each([
      ['over the limit for one order', { price: '340.00', header: '<Tax><Money currency="USD">23.80</Money></Tax>' }, {}, 'over_per_order_cap'],
      ['no tax given, and tax could take it over', { price: '330.00', header: '' }, {}, 'over_per_order_cap'],
      ['a tax of zero in the cart, and the real one could take it over', { price: '340.00', header: '<Tax><Money currency="USD">0.00</Money></Tax>' }, {}, 'over_per_order_cap'],
      ['over the limit for the week', {}, { AUTO_ORDER_MAX_WEEKLY_CENTS: '10999' }, 'over_weekly_cap'],
      ['no limit set', {}, { AUTO_ORDER_MAX_WEEKLY_CENTS: '' }, 'caps_unconfigured'],
      ['filled on the test connection, live now', {}, { AMAZON_PUNCHOUT_MODE: 'live' }, 'switch_changed'],
      ['what Amazon may add could take it over', { price: '320.00', header: '<Tax><Money currency="USD">22.40</Money></Tax>' }, { AMAZON_PUNCHOUT_MAX_EXTRA_CENTS: '1000' }, 'over_per_order_cap'],
      ['switched off', {}, { GATE_AMAZON_PUNCHOUT: '' }, 'switched_off'],
    ])('%s: nothing is sent', async (_, filled, over, code) => {
      await mockTrx('vendor_orders').whereNull('evidence').orWhereNotNull('evidence').update({ created_at: new Date(0) }); // an empty week
      const cart = await waiting(filled);
      const fetchImpl = status(200);
      await expect(buy(cart, fetchImpl, over)).rejects.toMatchObject({ code });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(await order(cart)).toBeUndefined();
    });
    test('another total than the one shown, or an old cart: nothing is sent', async () => {
      const cart = await waiting();
      const fetchImpl = status(200);
      await expect(buy({ ...cart, total_cents: 10699 }, fetchImpl)).rejects.toMatchObject({ code: 'cart_changed' });
      await mockTrx('amazon_carts').where({ id: cart.id }).update({ returned_at: new Date(Date.now() - 2 * 3600 * 1000 - 1000) });
      await expect(buy(cart, fetchImpl)).rejects.toMatchObject({ code: 'cart_expired' });
      expect(fetchImpl).not.toHaveBeenCalled();
    });
    test('the most it can cost is shown, and Buy needs exactly that one', async () => {
      const cart = await waiting({ header: '' });
      expect(await shown(cart)).toMatchObject({ totalCents: 10000, maxCents: 11000 });
      const fetchImpl = status(200);
      await expect(buy(cart, fetchImpl, { maxCents: 10000 })).rejects.toMatchObject({ code: 'cart_changed' });
      await expect(buy(cart, fetchImpl, { maxCents: 11000, AMAZON_PUNCHOUT_MAX_EXTRA_CENTS: '500' })).rejects.toMatchObject({ code: 'cart_changed' });
      expect(fetchImpl).not.toHaveBeenCalled();
    });
    test('what Amazon may add is counted with its tax', async () => {
      const cart = await waiting();
      await buy(cart, status(200), { AMAZON_PUNCHOUT_MAX_EXTRA_CENTS: '500' });
      expect((await order(cart)).amount_cents).toBe(11550);
    });
    test.each([[['there']], [['not_there']], [true], [undefined], [{}], ['toString']])('an answer that is not one of ours (%j) changes nothing', async (answer) => {
      const cart = await waiting();
      await buy(cart, status(503));
      await expect(say(cart, answer)).rejects.toMatchObject({ statusCode: 400 });
      expect((await order(cart)).evidence.revokedAt).toBeUndefined();
      expect(await shown(cart)).toMatchObject({ state: 'check' });
    });
    test('the same Amazon cart back through two sessions is ordered once', async () => {
      const [one, two] = [await waiting({ session: SESSION }), await waiting({ session: SESSION })];
      const fetchImpl = status(200);
      await buy(one, fetchImpl);
      expect((await shown(two)).why).toMatch('already sent');
      await expect(buy(two, fetchImpl)).rejects.toMatchObject({ code: 'cart_used' });
      await say(one, 'refused');
      await expect(buy(two, fetchImpl)).rejects.toMatchObject({ code: 'cart_used' });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });
    test('a late yes counts again even when the alert fails, and recovery raises it once', async () => {
      const before = await monthlySpentCents(mockTrx);
      const cart = await waiting();
      const slow = jest.fn(async () => {
        await amazon.markDeadOrders({ now: new Date(Date.now() + 11 * 60 * 1000) });
        await say(cart, 'not_there');
        raiseAdminAlert.mockReset().mockRejectedValueOnce(new Error('no bell')).mockResolvedValue({ id: null });
        return { status: 200, text: async () => '<cXML><Response><Status code="200"/></Response></cXML>' };
      });
      expect(await buy(cart, slow)).toEqual({ state: 'check' });
      expect(await monthlySpentCents(mockTrx)).toBe(before + 11000);
      expect(await shown(cart)).toMatchObject({ state: 'check' }); // reading the cart runs recovery
      await amazon.markDeadOrders();
      expect(raiseAdminAlert).toHaveBeenCalledTimes(2);
      expect((await order(cart)).evidence).not.toHaveProperty('alertDue');
    });
    test('an order that waits for a person never leaves the list, and a cart nobody bought does after a day', async () => {
      const [asked, left] = [await waiting(), await waiting()];
      await buy(asked, status(500));
      const at = (hours) => mockTrx('amazon_carts').whereIn('id', [asked.id, left.id]).update({ returned_at: new Date(Date.now() - hours * 3600 * 1000) });
      await at(23);
      expect((await shown(left)).why).toMatch('two hours');
      await at(25);
      expect(await shown(left)).toBeUndefined();
      expect(await shown(asked)).toMatchObject({ state: 'check' });
    });
    test.each([['a yes', '<cXML><Response><Status code="200"/></Response></cXML>'], ['no clear answer', '<html>busy</html>']])('%s that comes after a person said it is not there counts again and goes back to a person', async (_name, reply) => {
      const before = await monthlySpentCents(mockTrx);
      const cart = await waiting();
      raiseAdminAlert.mockImplementation(jest.requireActual('../services/admin-alert-compose').raiseAdminAlert); // the real alerts
      const alerts = () => mockTrx('notifications').whereRaw("metadata->>'dedupeKey' = ?", [`amazon-order:${cart.id}`]).orderBy('created_at');
      let asked;
      const slow = jest.fn(async () => {
        await amazon.markDeadOrders({ now: new Date(Date.now() + 11 * 60 * 1000) });
        asked = (await order(cart)).updated_at.toISOString();
        await say(cart, 'not_there', asked);
        expect(await monthlySpentCents(mockTrx)).toBe(before);
        return { status: 200, text: async () => reply };
      });
      expect(await buy(cart, slow)).toEqual({ state: 'check' });
      expect(await monthlySpentCents(mockTrx)).toBe(before + 11000);
      await expect(say(cart, 'not_there', asked)).rejects.toMatchObject({ code: 'cart_used' }); // the same request again
      expect(await monthlySpentCents(mockTrx)).toBe(before + 11000);
      expect(await shown(cart)).toMatchObject({ state: 'check', version: (await order(cart)).updated_at });
      const isOpen = ({ metadata, done_at: doneAt }) => !doneAt && !metadata.autoCleared;
      expect((await alerts()).filter(isOpen)).toHaveLength(1);
      expect(raiseAdminAlert).toHaveBeenCalledTimes(2);
    });
    test('an Amazon order takes its part of the one weekly limit, and the next cart says so before anybody taps', async () => {
      await mockTrx('vendor_orders').update({ created_at: new Date(0) }); // an empty week
      await buy(await waiting(), status(200));
      const next = await waiting();
      const fetchImpl = status(200);
      const week = { AUTO_ORDER_MAX_WEEKLY_CENTS: '21999' }; // one order is 110.00
      expect((await amazon.readAmazonCarts({ env: { ...env, ...week } })).carts.find((one) => one.id === next.id).why).toBe('Over the limit for this week');
      await expect(buy(next, fetchImpl, week)).rejects.toMatchObject({ code: 'over_weekly_cap' });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(await buy(next, fetchImpl, { AUTO_ORDER_MAX_WEEKLY_CENTS: '22000' })).toEqual({ state: 'sent' });
    });
    test('a sender that stood still until recovery took its order for lost sends nothing', async () => {
      const cart = await waiting();
      const fetchImpl = status(200);
      mockAfterNext = () => amazon.markDeadOrders({ now: new Date(Date.now() + 11 * 60 * 1000) });
      expect(await buy(cart, fetchImpl)).toEqual({ state: 'check' });
      expect(mockAfterNext).toBeNull();
      expect(fetchImpl).not.toHaveBeenCalled();
    });
    test('a sender that stood still for over a minute sends nothing, and the order does not count', async () => {
      const before = await monthlySpentCents(mockTrx);
      const cart = await waiting();
      const fetchImpl = status(200);
      mockAfterNext = () => mockTrx('vendor_orders').where({ amazon_cart_id: cart.id }).update({ updated_at: new Date(Date.now() - 61 * 1000) });
      expect(await buy(cart, fetchImpl)).toEqual({ state: 'stopped' });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect((await order(cart)).error).toMatch('not_sent');
      expect(await monthlySpentCents(mockTrx)).toBe(before);
      expect(raiseAdminAlert).not.toHaveBeenCalled();
    });
    test('a sender whose last look was answered late sends nothing', async () => {
      const cart = await waiting();
      const fetchImpl = status(200);
      const realNow = Date.now;
      let late = 0;
      const answered = () => { late = 61 * 1000; };
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + late);
      mockAfterNext = () => conn.once('query-response', answered);
      try {
        expect(await buy(cart, fetchImpl)).toEqual({ state: 'stopped' });
      } finally { clock.mockRestore(); conn.removeListener('query-response', answered); }
      expect(late).toBeGreaterThan(0);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect((await order(cart)).status).toBe('failed');
    });
    test('recovery leaves an order alone whose sender went on in the same moment', async () => {
      const cart = await waiting();
      await buy(cart, status(200));
      await mockTrx('vendor_orders').where({ amazon_cart_id: cart.id }).update({ status: 'placing', updated_at: new Date(Date.now() - 11 * 60 * 1000) });
      mockBeforeNext = () => mockTrx('vendor_orders').where({ amazon_cart_id: cart.id }).update({ updated_at: new Date() });
      await amazon.markDeadOrders();
      expect(mockBeforeNext).toBeNull();
      expect((await order(cart)).status).toBe('placing');
    });
    test('a removed cart cannot be bought', async () => {
      const cart = await waiting();
      await amazon.removeCart({ cartId: cart.id });
      await expect(buy(cart, status(200))).rejects.toMatchObject({ code: 'cart_used' });
    });
  });

  test.each([['the same cart', 1], ['two carts', 2]])('two taps at the same moment on two connections, %s: Amazon gets one order', async (_, count) => {
    const outer = mockTrx;
    mockTrx = conn; // real commits, cleaned up below
    const person = randomUUID();
    const row = (_one, i) => ({ status: 'returned', test_mode: true, started_by: person, buyer_cookie: randomUUID(), return_token_hash: randomUUID().replace(/-/g, '').repeat(2), return_expires_at: new Date(), returned_at: new Date(), lines: JSON.stringify([{ itemId: 'B000EXMPL1', auxiliaryId: `135-4871846-900000${i},1`, quantity: 1, unitCents: 100, name: 'x', unit: 'EA', classification: '1' }]), item_cents: 100, tax_cents: 0, total_cents: 100 });
    try {
      await conn('technicians').insert({ id: person, name: 'Sam Example' });
      const carts = await conn('amazon_carts').insert(Array.from({ length: count }, row)).returning('*');
      const fetchImpl = jest.fn(async () => { await new Promise((resolve) => { setTimeout(resolve, 200); }); return { text: async () => '<cXML><Response><Status code="200"/></Response></cXML>' }; });
      const taps = await Promise.allSettled([carts[0], carts[count - 1]].map((cart) => buy(cart, fetchImpl, { AUTO_ORDER_MAX_WEEKLY_CENTS: '99999999' })));
      expect(taps.map((tap) => tap.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      const mine = await conn('amazon_carts').where({ started_by: person }).pluck('id');
      await conn('vendor_orders').whereIn('amazon_cart_id', mine).delete();
      await conn('amazon_carts').whereIn('id', mine).delete();
      await conn('technicians').where({ id: person }).delete();
      mockTrx = outer;
    }
  });
});
