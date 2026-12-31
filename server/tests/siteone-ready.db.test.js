'use strict';
// SiteOne's "ready to go" emails against a real database (rolled back). Every order number, name and address here is made up, but for
// SiteOne's own two streets.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

const { randomUUID } = require('node:crypto');
const knex = require('knex');

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const { readyOrders, keptUntil, pickUp, endCollectedStops, readyLines, loadReady, SITEONE_READY_KIND } = require('../services/procurement/siteone-ready');
const { lockStore } = require('../services/truck-stops');

jest.setTimeout(30000);

const PASS = 'mx.google.com; dkim=pass header.i=@ec.siteone.com header.s=s1; spf=pass smtp.mailfrom=bounce@ec.siteone.com; dmarc=pass header.from=ec.siteone.com';
// Friday, January 8, 2027: SiteOne is open that day and the Fridays around it.
const NOW = new Date('2027-01-08T15:00:00Z');
const at = (time) => new Date(`2027-01-${time}Z`);

postgres('SiteOne orders ready to pick up', () => {
  let database;
  let trx;
  let sam;

  const insert = async (table, row) => { const id = randomUUID(); await trx(table).insert({ id, ...row }); return id; };
  const email = (subject, receivedAt, over = {}) => insert('emails', {
    gmail_id: randomUUID(), gmail_thread_id: randomUUID(), from_address: 'customersupport@ec.siteone.com', subject, received_at: receivedAt, authentication_results: PASS, body_html: '<p>Your order is ready.</p>', ...over,
  });
  const ready = (number, receivedAt, over) => email(`Your SiteOne order #${number} is ready to go.`, receivedAt, over);
  const sent = (receivedAt) => email('Your order has been submitted.', receivedAt);
  const invoice = (number, receivedAt) => email(`SiteOne Confirmation : Invoice #${number}`, receivedAt, {
    from_address: 'bradenton@siteone.com', authentication_results: 'mx.google.com; dkim=pass header.i=@siteone.com',
  });
  const read = async (now = NOW) => readyOrders({ conn: trx, now });
  const waiting = async (now) => (await read(now)).filter((order) => order.waiting).map((order) => order.number);

  async function portalOrder(placedAt, { names = ['Synthetic Granules'], branch = null, payload = {}, ...ledger } = {}) {
    const orderId = randomUUID();
    const requests = [];
    for (const name of names) {
      const productId = await insert('products_catalog', { name: `${name} ${randomUUID()}`, display_name: name, active: true, category: 'Synthetic', inventory_unit: 'lb', container_size: '50 lb' });
      const requestId = await insert('product_restock_requests', { product_id: productId, status: 'ordered', source: 'cart_order', requested_quantity: 100, unit: 'lb', metadata: JSON.stringify(branch ? { branchStoreId: branch } : {}) });
      await insert('vendor_orders', { restock_request_id: requestId, adapter: 'siteone', status: 'placed', placed_at: placedAt, request_payload: JSON.stringify({ orderId, ...payload }), ...ledger });
      requests.push(requestId);
    }
    return requests;
  }
  const stop = (over = {}) => insert('calendar_reminders', {
    kind: 'reminder', title: 'Stop at SiteOne (Lakewood Ranch)', reminder_date: '2027-01-08', reminder_time: '13:00', duration_minutes: 15, assigned_to_id: sam, created_by_id: sam, status: 'active', stop_key: 'siteone:238', lat: 27.4, lng: -82.4, created_at: at('08T12:00:00'), ...over,
  });
  const statusesOf = async (...ids) => {
    const rows = await trx('calendar_reminders').whereIn('id', ids).select('id', 'status');
    return ids.map((id) => rows.find((row) => row.id === id).status);
  };

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = process.env.WAVES_DATABASE_ENVIRONMENT === 'test' && /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) && !privateQa) throw new Error('Use an isolated local/CI database or labeled private QA database');
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL });
  });
  beforeEach(async () => {
    trx = await database.transaction();
    await trx('emails').where({ from_address: 'customersupport@ec.siteone.com' }).delete();
    sam = await insert('technicians', { name: 'Sam Sample', email: `${randomUUID()}@example.invalid`, role: 'technician', active: true });
  });
  afterEach(() => trx.rollback());
  afterAll(() => database.destroy());

  test('only a "ready to go" email with an order number that Gmail confirmed says an order is ready', async () => {
    await ready('M900000001', at('08T14:00:00'));
    await email('Part of your order is ready to go.  Order #M900000002.', at('08T14:05:00'));
    await email('Your SiteOne shopping cart is ready to go.', at('08T14:06:00'));
    await sent(at('08T13:00:00'));
    await ready('M900000003', at('08T14:07:00'), { authentication_results: 'mx.google.com; dkim=fail header.i=@ec.siteone.com; spf=fail smtp.mailfrom=x@attacker.example' });
    await ready('M900000004', at('08T14:08:00'), { from_address: 'customersupport@siteone.example' });
    expect(await waiting()).toEqual(['M900000001', 'M900000002']);
  });

  test('it is kept for 7 days, to a day SiteOne is open, and then it is not waiting any more', async () => {
    await ready('M900000001', at('08T14:00:00'));
    expect((await read())[0]).toMatchObject({ by: '2027-01-15', waiting: true });
    expect(await waiting(at('15T22:00:00'))).toEqual(['M900000001']);
    expect(await waiting(at('16T15:00:00'))).toEqual([]);
    await ready('M900000002', at('09T14:00:00')); // ready on a Saturday: the 7th day is a Saturday, so the Friday before it
    expect((await read(at('09T15:00:00'))).map((order) => order.by)).toEqual(['2027-01-15', '2027-01-15']);
  });

  test.each([
    ['Picked up', () => pickUp({ number: 'M900000001', technicianId: sam, now: at('08T14:30:00'), conn: trx }), 'It was picked up'],
    ['Done on the stop at its branch', () => stop({ status: 'completed', completed_at: at('08T14:30:00') }), 'It was picked up'],
    ['its invoice', () => invoice('900000001-002', at('08T14:30:00')), 'SiteOne sent the invoice'],
  ])('%s ends the wait, one from before the email does not, and the rest of the order opens it again', async (_what, end, reason) => {
    await ready('M900000005', at('08T12:00:00'), { body_html: '<p>6055 Clark Center Ave</p>' });
    await stop({ status: 'completed', completed_at: at('08T13:00:00') });
    await invoice('900000001-001', at('08T13:00:00'));
    await ready('M900000001', at('08T14:00:00'));
    await ready('M900000006', at('08T14:05:00'), { body_html: '<p>6055 Clark Center Ave</p>' }); // at the other branch
    await invoice('900000005-001', at('08T14:10:00')); // another order's
    expect(await waiting()).toEqual(['M900000001', 'M900000006']);
    await end();
    expect((await read())[1]).toMatchObject({ number: 'M900000001', ended: reason, waiting: false });
    expect(await waiting()).toEqual(['M900000006']);
    await ready('M900000001', at('08T14:45:00'));
    expect(await waiting()).toEqual(['M900000001', 'M900000006']);
  });

  test('the branch is the one street the email names, else the one the order was sent to, else the usual one', async () => {
    await ready('M900000001', at('08T14:00:00'), { body_html: '<table><tr><td>6055 Clark&nbsp;Center Ave</td></tr></table>'.replace('&nbsp;', ' ') });
    await ready('M900000002', at('08T14:01:00'), { body_html: '<p>5115 Lena Rd</p><p>6055 Clark Center Ave</p>' });
    expect((await read()).map(({ stopKey, branch }) => [stopKey, branch])).toEqual([['siteone:9', 'Sarasota'], ['siteone:238', 'Lakewood Ranch']]);
    await portalOrder(at('08T14:02:00'), { branch: '9' });
    await ready('M900000003', at('08T14:30:00'));
    expect((await read())[2]).toMatchObject({ stopKey: 'siteone:9', branch: 'Sarasota' });
    await portalOrder(at('08T14:31:00'), { branch: '9' });
    await ready('M900000004', at('08T14:40:00'), { body_html: '<p>5115 Lena Rd</p>' }); // SiteOne moved it
    expect((await read())[3]).toMatchObject({ requestIds: [expect.any(String)], stopKey: 'siteone:238' });
  });

  test('our own order is known by its PO, with its products and amounts and no price; an older email keeps the number alone', async () => {
    const other = await portalOrder(at('08T12:00:00'), { names: ['Other Granules'] });
    const [granules, spray] = await portalOrder(at('08T12:30:00'), { names: ['Synthetic Granules', 'Synthetic Spray'], payload: { poNumber: 'WAVES-1A2B3C4D' } });
    await ready('M900000001', at('08T13:00:00'));
    await ready('M900000002', at('08T14:00:00'), { body_html: '<div>PO Number: WAVES-1A2B3C4D</div>' });
    const [unknown, known] = await read();
    expect(known.requestIds).toEqual([granules, spray]);
    expect(known.products.map(({ name, amountText }) => [name, amountText])).toEqual([['Synthetic Granules', '2 × 50 lb'], ['Synthetic Spray', '2 × 50 lb']]);
    expect(Object.keys(known.products[0]).sort()).toEqual(['amountText', 'name', 'productId']);
    // The only other one out is then the one the other email is about.
    expect(unknown.requestIds).toEqual(other);
  });

  test('without its PO in the email, ours is known only when no other order can be out', async () => {
    const [first] = await portalOrder(at('07T14:00:00'));
    await sent(at('07T14:00:30'));
    await ready('M900000001', at('07T16:00:00'));
    expect((await read())[0].requestIds).toEqual([first]);
    const [second] = await portalOrder(at('08T12:00:00'));
    await sent(at('08T12:00:30'));
    await ready('M900000002', at('08T14:00:00')); // the first one has its email
    expect((await read()).map(({ requestIds }) => requestIds)).toEqual([[first], [second]]);
    await ready('M900000001', at('08T14:05:00')); // said again, it is still the same order
    expect((await read()).map(({ requestIds }) => requestIds)).toEqual([[first], [second]]);
    await portalOrder(at('08T14:10:00'));
    await sent(at('08T14:10:30'));
    await sent(at('08T14:20:00')); // one placed on siteone.com, still out
    await ready('M900000003', at('08T14:40:00'));
    expect((await read())[2]).toMatchObject({ requestIds: [], products: [], waiting: true });
  });

  test('an order placed on siteone.com in the four days before leaves ours unknown, whatever else came ready since', async () => {
    await sent(at('04T13:00:00')); // on siteone.com, before those four days, and ready within them
    await ready('M900000001', at('05T14:00:00'));
    await portalOrder(at('06T14:00:00'));
    await sent(at('06T14:00:30'));
    await sent(at('07T14:00:00')); // on siteone.com: this one can be the next to be ready
    await ready('M900000002', at('08T14:00:00'));
    expect((await read()).map(({ requestIds }) => requestIds)).toEqual([[], []]);
  });

  test.each([
    ['one from longer ago than any order took', '04T09:59:00', true],
    ['one within those days, though our own email never came', '04T10:01:00', false],
  ])('ours and %s on siteone.com: known is %s', async (_what, elsewhere, known) => {
    await sent(at(elsewhere));
    const [ours] = await portalOrder(at('08T08:00:00'));
    await ready('M900000001', at('08T10:00:00'));
    expect((await read())[0].requestIds).toEqual(known ? [ours] : []);
  });

  test('the billing copy of the first invoice, in after the rest of the order is ready, does not end the wait for it', async () => {
    const billing = (number, receivedAt) => email('Your Invoice From SiteOne', receivedAt, {
      from_address: 'siteoneus@billtrust.com', authentication_results: 'mx.google.com; dkim=pass header.i=@billtrust.com', body_html: `<table><tr><td>${number}</td><td>$10.00</td></tr></table>`,
    });
    for (const [number, firstReady] of [['900000001', '07T13:00:00'], ['900000002', null]]) { // the second had no email for its first part
      if (firstReady) await email(`Part of your order is ready to go.  Order #M${number}.`, at(firstReady));
      await invoice(`${number}-001`, at('07T14:00:00'));
      await ready(`M${number}`, at('07T20:00:00'));
      await billing(`${number}-001`, at('08T10:00:00'));
    }
    expect(await waiting()).toEqual(['M900000001', 'M900000002']);
    await billing('900000001-002', at('08T10:05:00')); // the rest was handed over
    expect(await waiting()).toEqual(['M900000002']);
  });

  test('two of ours out at once, one called off, and one that is only partly ready name no products', async () => {
    await portalOrder(at('08T12:00:00'), { evidence: JSON.stringify({ revokedAt: '2027-01-08T12:30:00Z' }) });
    await ready('M900000001', at('08T13:00:00'));
    expect((await read())[0].products).toEqual([]);
    const [only] = await portalOrder(at('08T13:10:00'));
    await email('Part of your order is ready to go.  Order #M900000002.', at('08T13:30:00'));
    expect((await read())[1]).toMatchObject({ requestIds: [only], products: [], waiting: true });
    expect((await readyLines({ conn: trx, now: NOW })).get(only)).toEqual({ state: 'ordered', orderNumber: 'M900000002' });
    await portalOrder(at('08T13:40:00'));
    await portalOrder(at('08T13:41:00'));
    await ready('M900000003', at('08T14:00:00'));
    expect((await read())[2].requestIds).toEqual([]);
  });

  test('the carts say Ready with its number, then Picked up, and Ordered again once its last day is over', async () => {
    const [line] = await portalOrder(at('08T12:00:00'));
    await ready('M900000001', at('08T13:00:00'));
    const stateOn = async (now) => (await readyLines({ conn: trx, now })).get(line);
    expect(await stateOn(NOW)).toEqual({ state: 'ready', orderNumber: 'M900000001' });
    expect(await stateOn(at('16T15:00:00'))).toEqual({ state: 'ordered', orderNumber: 'M900000001' });
    await pickUp({ number: 'M900000001', technicianId: sam, now: NOW, conn: trx });
    expect(await stateOn(NOW)).toEqual({ state: 'picked_up', orderNumber: 'M900000001' });
  });

  test('Picked up saves who and when, once; a number nobody said is ready is refused', async () => {
    await ready('M900000001', at('08T14:00:00'));
    await pickUp({ number: 'M900000001', technicianId: sam, now: NOW, conn: trx });
    await pickUp({ number: 'M900000001', now: at('08T16:00:00'), conn: trx });
    expect(await trx('siteone_pickups').select('order_number', 'picked_up_at', 'picked_up_by')).toEqual([{ order_number: 'M900000001', picked_up_at: NOW, picked_up_by: sam }]);
    await expect(pickUp({ number: 'M900000009', now: NOW, conn: trx })).rejects.toMatchObject({ status: 404, isOperational: true });
    await expect(pickUp({ number: undefined, now: NOW, conn: trx })).rejects.toMatchObject({ status: 404 });
  });

  test('the last order picked up at a branch ends the stops there, today\'s as done, and touches nothing else', async () => {
    const [today, later, other, reminder] = [await stop(), await stop({ reminder_date: '2027-01-11', created_at: at('08T15:00:00.400') }), await stop({ stop_key: 'siteone:9' }), await stop({ stop_key: null, title: 'Call the printer' })]; // the second was added while the tap was on its way
    const all = () => statusesOf(today, later, other, reminder);
    await ready('M900000001', at('08T14:00:00'));
    await ready('M900000002', at('08T14:01:00'));
    await pickUp({ number: 'M900000001', technicianId: sam, now: NOW, conn: trx });
    expect(await all()).toEqual(['active', 'active', 'active', 'active']);
    await pickUp({ number: 'M900000002', technicianId: sam, now: NOW, conn: trx });
    expect(await all()).toEqual(['completed', 'dismissed', 'active', 'active']);
  });

  test('the invoice of the last order at a branch ends the stops there too, as of when it came; one added since stays', async () => {
    await ready('M900000001', at('08T14:00:00'));
    await ready('M900000002', at('08T14:01:00'));
    const [today, later, since, other, gas] = [await stop(), await stop({ reminder_date: '2027-01-11' }), await stop({ reminder_date: '2027-01-12', created_at: at('08T14:41:00') }), await stop({ stop_key: 'siteone:9' }), await stop({ stop_key: 'gas' })];
    const passed = async () => { await endCollectedStops({ conn: trx, now: NOW }); return statusesOf(today, later, since, other, gas); };
    expect(await passed()).toEqual(['active', 'active', 'active', 'active', 'active']);
    await invoice('900000001-001', at('08T14:30:00'));
    expect(await passed()).toEqual(['active', 'active', 'active', 'active', 'active']);
    await invoice('900000002-001', at('08T14:40:00'));
    await stop({ status: 'completed', completed_at: at('08T14:45:00') }); // Done on a stop after it says nothing new
    expect(await passed()).toEqual(['completed', 'dismissed', 'active', 'active', 'active']);
    expect(await trx('calendar_reminders').where({ id: today }).first('completed_at')).toEqual({ completed_at: at('08T14:40:00') });
  });

  test('Picked up, tapped once the invoice is in, ends the stop at once, and not one added since', async () => {
    await ready('M900000001', at('08T14:00:00'));
    const added = await stop();
    await invoice('900000001-001', at('08T14:30:00'));
    await pickUp({ number: 'M900000001', technicianId: sam, now: at('08T14:32:00'), conn: trx });
    expect(await statusesOf(added)).toEqual(['completed']);
    const since = await stop({ created_at: at('08T14:31:00') });
    await pickUp({ number: 'M900000001', technicianId: sam, now: NOW, conn: trx });
    expect([await statusesOf(since), await trx('siteone_pickups').select('order_number')]).toEqual([['active'], []]);
  });

  test('a pass that cannot read ends nothing and never throws', async () => {
    expect(await endCollectedStops({ conn: () => { throw new Error('down'); } })).toBeUndefined();
  });

  test('Done on a stop after the last day says nothing of an order SiteOne no longer keeps', async () => {
    const [line] = await portalOrder(at('08T12:00:00'));
    await ready('M900000001', at('08T14:00:00'));
    await stop({ reminder_date: '2027-01-18', status: 'completed', completed_at: at('18T15:00:00') });
    expect((await read(at('18T16:00:00')))[0]).toMatchObject({ ended: null, waiting: false });
    expect((await readyLines({ conn: trx, now: at('18T16:00:00') })).get(line).state).toBe('ordered');
  });

  test('an order at a branch we have no address for ends no reminder', async () => {
    const reminder = await stop({ stop_key: null, title: 'Call the printer' });
    await portalOrder(at('08T12:00:00'), { branch: '77' });
    await ready('M900000001', at('08T14:00:00'));
    expect((await read())[0]).toMatchObject({ stopKey: null, branch: null, waiting: true });
    await pickUp({ number: 'M900000001', technicianId: sam, now: NOW, conn: trx });
    expect(await statusesOf(reminder)).toEqual(['active']);
  });

  test('a stop is of use up to the first last day at that store, and any day where nothing waits', async () => {
    await ready('M900000001', at('07T14:00:00'));
    await ready('M900000002', at('08T14:00:00'));
    const until = (stopKey) => keptUntil(stopKey, { conn: trx, now: NOW });
    expect([await until('siteone:238'), await until('siteone:9')]).toEqual(['2027-01-14', null]);
    await pickUp({ number: 'M900000001', now: NOW, conn: trx });
    expect(await until('siteone:238')).toBe('2027-01-15');
  });

  test('a stop asked for an order that is gone, or waits at another store, is refused', async () => {
    await ready('M900000001', at('08T14:00:00'));
    await ready('M900000002', at('08T14:00:00'));
    const forOrder = (number, stopKey = 'siteone:238') => keptUntil(stopKey, { number, conn: trx, now: NOW });
    expect(await forOrder('M900000001')).toBe('2027-01-15');
    await pickUp({ number: 'M900000001', now: NOW, conn: trx });
    const gone = { message: 'The order is not there any more.', status: 409, isOperational: true };
    await expect(forOrder('M900000001')).rejects.toMatchObject(gone);
    await expect(forOrder('M900000002', 'siteone:9')).rejects.toMatchObject(gone);
    expect(await forOrder('M900000002')).toBe('2027-01-15');
  });

  test('a notice stays when the last day is over: only a pickup or the invoice settles it', async () => {
    const daysAgo = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    await ready('M900000001', daysAgo(10));
    const settled = async () => [...await SITEONE_READY_KIND.settled(trx, ['M900000001'])];
    expect([await settled(), await loadReady({ conn: trx })]).toEqual([[], []]);
    await invoice('900000001-001', daysAgo(1));
    expect(await settled()).toEqual([['M900000001', 'SiteOne sent the invoice']]);
  });

  test('the office is told where and until when', async () => {
    const { composeAdminAlert } = require('../services/admin-alert-compose');
    await ready('M900000001', at('08T14:00:00'));
    const [{ id, spec }, ...more] = await loadReady({ conn: trx, now: NOW });
    expect([id, more]).toEqual(['M900000001', []]);
    expect(composeAdminAlert(spec)).toMatchObject({ headline: 'Inventory — pick up the SiteOne order', why: 'Ready at Lakewood Ranch until Fri, Jan 15.', link: '/admin/dispatch?tab=truck' });
  });
});

// The loop that rings and closes reads through its own connection, so these rows are saved and deleted after.
postgres('the office notice of a ready SiteOne order', () => {
  const db = require('../models/db');
  const { runAttentionBells } = require('../services/attention-bells');
  const { KINDS } = require('../services/attention-bell-kinds');
  const number = `M9${String(Date.now()).slice(-8)}`;
  const say = (order) => db('emails').insert({ gmail_id: randomUUID(), gmail_thread_id: randomUUID(), from_address: 'customersupport@ec.siteone.com', subject: `Your SiteOne order #${order} is ready to go.`, received_at: new Date(), authentication_results: PASS });
  const notices = () => db('notifications').whereRaw("metadata->>'dedupeKey' = ?", [`siteone-ready:${number}`]).select('title', 'category', 'resolution', db.raw('done_at IS NOT NULL AS done'));
  const run = () => runAttentionBells({ kinds: KINDS.filter((kind) => kind === SITEONE_READY_KIND).map((kind) => ({ ...kind, load: async () => (await kind.load()).filter(({ id }) => id === number) })) });

  afterAll(async () => {
    await db('notifications').whereRaw("metadata->>'dedupeKey' = ?", [`siteone-ready:${number}`]).del();
    await db('siteone_pickups').whereLike('order_number', `${number}%`).del();
    await db('emails').whereLike('subject', `%${number}%`).del();
    await db.destroy();
  });

  test('rings once while the order waits, and closes itself with why', async () => {
    await say(number);
    await run();
    await run();
    const notice = { title: 'Inventory — pick up the SiteOne order', category: 'inventory' };
    expect(await notices()).toEqual([{ ...notice, resolution: null, done: false }]);
    await pickUp({ number });
    await run();
    expect(await notices()).toEqual([{ ...notice, resolution: 'It was picked up', done: true }]);
  });

  test('a stop asked for while someone else collects the order waits for that, and is then refused', async () => {
    const order = `${number}1`;
    await say(order);
    const collecting = await db.transaction();
    await pickUp({ number: order, conn: collecting });
    const adding = db.transaction(async (trx) => { await lockStore(trx, 'siteone:238'); return keptUntil('siteone:238', { number: order, conn: trx }); });
    const settled = adding.then(() => 'added', (err) => err.message);
    expect(await Promise.race([settled, new Promise((done) => { setTimeout(done, 300, 'waits'); })])).toBe('waits');
    await collecting.commit();
    expect(await settled).toBe('The order is not there any more.');
  });
});
