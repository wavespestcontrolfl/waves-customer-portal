// A line on the order list comes off by itself once the supplier's invoices cover it (order-list-close.js), on
// PostgreSQL (CI's DB-gated pass; locally set DATABASE_URL to a migrated scratch database). Fixture tables are LIKE
// copies in a unique schema that is dropped after the suite. The real invoice lane, stock write, request writer and
// office notice run. Fixtures are synthetic.
const SKIP = !process.env.DATABASE_URL;
const knex = require('knex');
const { randomUUID } = require('crypto');

let mockConn;
jest.mock('../models/db', () => {
  const proxy = (...args) => mockConn(...args);
  proxy.raw = (...args) => mockConn.raw(...args);
  proxy.transaction = (...args) => mockConn.transaction(...args);
  proxy.schema = { hasTable: (...args) => mockConn.schema.hasTable(...args) };
  return proxy;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const inventory = require('../services/inventory-operations');
const { processReceiptLine, logQueuedLine } = require('../services/purchase-receipts/receipt-processor');
const { listRestockRequests } = require('../services/inventory-restock-queue');

const TABLES = ['products_catalog', 'product_aliases', 'product_inventory_movements', 'product_restock_requests', 'vendor_orders', 'purchase_receipt_lines', 'notifications', 'emails', 'email_attachments'];
const TITLE = 'Control Solutions Taurus SC Termiticide 78 oz';
const DEC_1_MORNING = new Date('2026-12-01T15:00:00Z');

jest.setTimeout(30000);
(SKIP ? describe.skip : describe)('invoices take lines off the order list, on PostgreSQL', () => {
  const schema = `order_list_close_${randomUUID().replaceAll('-', '')}`;
  let taurus;
  let invoices;

  beforeAll(async () => {
    mockConn = knex({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema, 'public'], pool: { min: 0, max: 4 } });
    await mockConn.raw('CREATE SCHEMA ??', [schema]);
    for (const table of TABLES) await mockConn.raw('CREATE TABLE ??.?? (LIKE public.?? INCLUDING ALL)', [schema, table, table]);
  });
  beforeEach(async () => {
    invoices = 0;
    [taurus] = await mockConn('products_catalog').insert({
      name: 'Taurus SC', active: true, container_size: '78 fl oz', inventory_unit: 'fl_oz', inventory_on_hand: 0,
    }).returning('*');
  });
  afterEach(async () => {
    for (const table of TABLES) await mockConn.raw('TRUNCATE TABLE ??.??', [schema, table]);
  });
  afterAll(async () => {
    await mockConn.raw('DROP SCHEMA ?? CASCADE', [schema]);
    await mockConn.destroy();
  });

  // One line on the list: `bottles` of 78 fl oz, asked for on December 1 unless told otherwise.
  const ask = (bottles, rest = {}) => mockConn('product_restock_requests').insert({
    product_id: taurus.id, status: 'open', source: 'tech_order_ask', requested_quantity: bottles * 78, unit: 'fl_oz', created_at: DEC_1_MORNING, ...rest,
  }).returning('*').then(([row]) => row);
  // One SiteOne invoice line through the real lane. `on` is the day printed on the invoice.
  const invoice = (bottles, on, rest = {}) => {
    invoices += 1;
    const number = `90000000${invoices}-001`;
    return processReceiptLine({
      vendor: 'siteone', email: { id: randomUUID(), received_at: new Date('2026-12-21T05:00:00Z') }, orderNumber: number, shipmentKey: number,
      item: { title: TITLE, quantity: bottles }, lineNo: 1, purchasedOn: on, ...rest,
    });
  };
  const tapBought = (id) => inventory.updateRestockRequest(id, { action: 'mark_ordered' }, { actorId: null });
  const row = (id) => mockConn('product_restock_requests').where({ id }).first();
  const status = async (id) => (await row(id)).status;
  const movements = () => mockConn('product_inventory_movements').where({ product_id: taurus.id });
  const stock = async () => Number((await mockConn('products_catalog').where({ id: taurus.id }).first()).inventory_on_hand);
  const shown = async (id) => (await listRestockRequests({ status: 'all', requestId: id })).requests[0];

  test('a purchase on a later day closes the line: the stock is added once, and the office notice is done', async () => {
    const { restockRequest } = await inventory.createRestockRequest(taurus.id, { requestedQuantity: 156, unit: 'fl_oz', priority: 'normal' },
      { actorName: 'Sam Fixture', source: 'tech_order_ask', notifyAdminOnTechAsk: true });
    await mockConn('product_restock_requests').where({ id: restockRequest.id }).update({ created_at: DEC_1_MORNING });
    const notice = () => mockConn('notifications').whereRaw("metadata->>'dedupeKey' = ?", [`tech-restock-ask:${restockRequest.id}`]).first();
    expect((await notice()).done_at).toBeNull();

    const outcome = await invoice(2, '2026-12-02');
    expect(outcome).toMatchObject({ status: 'logged', hasOpenRestockRequest: false });
    const closed = await row(restockRequest.id);
    expect(closed).toMatchObject({ status: 'received', closed_by: null });
    expect(closed.closed_at).not.toBeNull();
    expect(closed.metadata.closedByReceipt).toMatchObject({ quantity: 156, unit: 'fl_oz', on: '2026-12-02', orderNumber: '900000001-001', movementId: outcome.movement.id });
    expect(await stock()).toBe(156);
    expect(await movements()).toHaveLength(1);
    expect((await notice()).done_at).not.toBeNull();
  });

  test.each([
    ['the day before the ask', '2026-11-30'],
    ['no readable day', null],
  ])('an invoice from %s never closes the line; a person is asked to look', async (_label, on) => {
    const line = await ask(1);
    expect(await invoice(1, on)).toMatchObject({ status: 'logged', hasOpenRestockRequest: true });
    expect(await row(line.id)).toMatchObject({ status: 'open', closed_at: null });
    expect((await shown(line.id)).cameIn).toBeNull();
    expect(await stock()).toBe(78);
  });

  test('a purchase on the day of the ask waits for Bought, which then closes the line and adds no stock', async () => {
    const line = await ask(1);
    expect(await invoice(1, '2026-12-01')).toMatchObject({ status: 'logged', hasOpenRestockRequest: false });
    expect(await status(line.id)).toBe('open');
    expect((await shown(line.id)).cameIn).toEqual({ amountText: '1 × 78 fl oz', on: '2026-12-01', enough: true });

    expect((await inventory.previewRestockAction(line.id, { action: 'mark_ordered' })).new_status).toBe('received');
    const { request, movement } = await tapBought(line.id);
    expect(request.status).toBe('received');
    expect(request.closed_at).not.toBeNull();
    expect(movement).toBeUndefined();
    expect(await stock()).toBe(78);
    expect(await movements()).toHaveLength(1);
  });

  test('changing how many are asked for judges what came in again', async () => {
    const line = await ask(1);
    await invoice(1, '2026-12-01');
    const setCount = (count, bottles) => inventory.changeRestockCount(line.id, { count, sizeKey: 'pack:78:fl_oz', expectedQuantity: bottles * 78 }, { actorId: null });
    await setCount(2, 1);
    expect((await shown(line.id)).cameIn).toEqual({ amountText: '1 × 78 fl oz', on: '2026-12-01', enough: false });
    expect((await inventory.previewRestockAction(line.id, { action: 'mark_ordered' })).new_status).toBe('ordered');
    await setCount(1, 2);
    expect((await shown(line.id)).cameIn).toMatchObject({ enough: true });
    expect(await status(line.id)).toBe('open');
  });

  test('Bought first, then the invoice of that same day: the invoice closes the line', async () => {
    const line = await ask(1);
    expect((await tapBought(line.id)).request).toMatchObject({ status: 'ordered', closed_at: null });
    await invoice(1, '2026-12-01');
    expect(await status(line.id)).toBe('received');
    expect(await stock()).toBe(78);
  });

  test('the day of the ask is the Florida day, not the UTC one', async () => {
    // 10:30 PM on December 1 in Florida is already December 2 in UTC.
    const late = await ask(1, { created_at: new Date('2026-12-02T03:30:00Z') });
    await invoice(1, '2026-12-02');
    expect(await status(late.id)).toBe('received');
  });

  test('a short purchase stays on the list and says what came in; a second trip completes it', async () => {
    const line = await ask(3);
    expect(await invoice(1, '2026-12-02')).toMatchObject({ hasOpenRestockRequest: false });
    expect(await status(line.id)).toBe('open');
    expect((await shown(line.id)).cameIn).toEqual({ amountText: '1 × 78 fl oz', on: '2026-12-02', enough: false });
    // Bought on a line that is still short: it is bought, not done.
    expect((await tapBought(line.id)).request.status).toBe('ordered');

    await invoice(2, '2026-12-04');
    const closed = await shown(line.id);
    expect(closed).toMatchObject({ status: 'received', cameIn: null });
    expect((await row(line.id)).metadata.closedByReceipt).toMatchObject({ quantity: 234, on: '2026-12-04' });
    expect(await stock()).toBe(234);
    expect(await movements()).toHaveLength(2);
  });

  test('a receipt that was undone no longer counts', async () => {
    const line = await ask(2);
    const { movement } = await invoice(1, '2026-12-02');
    await mockConn('product_inventory_movements').insert({
      product_id: taurus.id, movement_type: 'correction', quantity: -78, unit: 'fl_oz', created_at: new Date('2026-12-02T12:00:00Z'),
      metadata: { source: 'inventory_agent_undo', undoOfMovementId: movement.id },
    });
    await invoice(1, '2026-12-03');
    expect(await status(line.id)).toBe('open');
    expect((await shown(line.id)).cameIn).toMatchObject({ amountText: '1 × 78 fl oz', on: '2026-12-03' });
  });

  test('an invoice that took one line off is used up: the next line waits for its own', async () => {
    const first = await ask(1);
    await invoice(1, '2026-12-02');
    expect(await status(first.id)).toBe('received');

    // Asked again within the hour, on the day printed on that invoice.
    const again = await ask(1, { created_at: new Date('2026-12-02T15:00:00Z') });
    expect((await tapBought(again.id)).request).toMatchObject({ status: 'ordered', closed_at: null });
    await invoice(1, '2026-12-02');
    expect(await status(again.id)).toBe('received');
    expect((await row(again.id)).metadata.closedByReceipt).toMatchObject({ quantity: 78, orderNumber: '900000002-001' });
    expect(await stock()).toBe(156);
  });

  test('amounts are compared in the unit of the ask, with the last decimals forgiven', async () => {
    const gallons = await ask(0, { requested_quantity: 0.6094, unit: 'gal' });
    await invoice(1, '2026-12-02');
    expect(await status(gallons.id)).toBe('received');
  });

  test.each([
    ['a unit that cannot be compared', { requested_quantity: 5, unit: 'lb' }],
    ['no amount', { requested_quantity: null }],
  ])('an ask with %s is left to a person', async (_label, rest) => {
    const line = await ask(1, rest);
    expect(await invoice(1, '2026-12-02')).toMatchObject({ status: 'logged', hasOpenRestockRequest: true });
    expect(await status(line.id)).toBe('open');
  });

  test('two live requests for one product: neither closes, by the invoice or by Bought', async () => {
    const [first, second] = [await ask(1), await ask(1)];
    expect(await invoice(1, '2026-12-02')).toMatchObject({ hasOpenRestockRequest: true });
    expect((await tapBought(first.id)).request.status).toBe('ordered');
    expect([await status(first.id), await status(second.id)]).toEqual(['ordered', 'open']);
  });

  test('a request with an automatic order behind it is not the list\'s to close', async () => {
    const line = await ask(1, { status: 'ordered', source: 'auto_reorder' });
    await mockConn('vendor_orders').insert({ restock_request_id: line.id, adapter: 'siteone', status: 'placed', placed_at: DEC_1_MORNING });
    expect(await invoice(1, '2026-12-02')).toMatchObject({ hasOpenRestockRequest: true });
    expect(await status(line.id)).toBe('ordered');
  });

  test('a line someone is changing right now rolls the invoice line back, stock too; the next sweep closes it', async () => {
    const line = await ask(1);
    let release;
    let locked;
    const ready = new Promise((resolve) => { locked = resolve; });
    const held = new Promise((resolve) => { release = resolve; });
    const holder = mockConn.transaction(async (trx) => {
      await trx('product_restock_requests').where({ id: line.id }).forUpdate().first('id');
      locked();
      await held;
    });
    await ready;
    // The invoice line has to give up at once. A wait here is the deadlock, so it fails the test instead of hanging it.
    const waited = new Promise((resolve) => { setTimeout(() => resolve('waited for the held request'), 5000).unref(); });
    const attempt = invoice(1, '2026-12-02', { orderNumber: '900000050-001', shipmentKey: '900000050-001' }).catch((err) => err);
    const failure = await Promise.race([attempt, waited]);
    release();
    await Promise.all([holder, attempt]);
    expect(failure).toMatchObject({ code: 'RESTOCK_REQUEST_HELD' });
    expect(await stock()).toBe(0);
    expect(await movements()).toHaveLength(0);

    await invoice(1, '2026-12-02', { orderNumber: '900000050-001', shipmentKey: '900000050-001' });
    expect(await status(line.id)).toBe('received');
    expect(await stock()).toBe(78);
  });

  test('a line the inventory agent posts later keeps the day of its stored invoice', async () => {
    const line = await ask(1);
    const [email] = await mockConn('emails').insert({
      gmail_id: `gm-${randomUUID()}`, gmail_thread_id: 'thread', from_address: 'AB00000@siteone.com', subject: 'SiteOne Confirmation : Invoice #900000060-001',
      authentication_results: 'dkim=pass header.i=@siteone.com', received_at: new Date('2026-12-02T18:00:00Z'),
    }).returning('*');
    await mockConn('email_attachments').insert({
      email_id: email.id, filename: 'invoice.pdf', mime_type: 'application/pdf', is_invoice: true,
      extracted_data: JSON.stringify({
        invoice_number: '900000060-001', invoice_date: '2026-12-02', subtotal: 25, tax: 0, total: 25,
        line_items: [{ description: TITLE, quantity: 1, unit_price: 25, total: 25, uom: 'EA' }],
      }),
    });
    const [queued] = await mockConn('purchase_receipt_lines').insert({
      vendor: 'siteone', order_number: '900000060-001', shipment_key: '900000060-001', line_no: 1, email_id: email.id, raw_title: TITLE, quantity: 1, status: 'agent_pending',
    }).returning('*');
    await mockConn.transaction((trx) => logQueuedLine(trx, { line: queued, email }));
    expect(await status(line.id)).toBe('received');
    expect(await stock()).toBe(78);
  });
});
