/**
 * purchase-receipts/sweep.js — the two gates (GATE_PURCHASE_RECEIPT_RESTOCK
 * + a strict PURCHASE_RECEIPT_SINCE), sender authentication (P0: from/subject
 * are spoofable — only an aligned SPF/DKIM pass earns any processing), the
 * per-email hook path, the bells, and the ~15-min sweep's aggregation.
 *
 * receipt-processor's own matching/sizing/idempotency logic is covered in
 * purchase-receipts-processor.test.js — here it is mocked so this suite
 * tests only sweep.js's own orchestration. hasAlignedAuth/domainFromAddress
 * and gateEnvTimestamp are the REAL functions.
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const mockState = { outcomes: [], emails: [], whereCalls: [], siteOneEmails: [], siteOneInvoice: null, otherCopy: undefined, copyBeforeCutoff: undefined, closePassError: null };
// Like the real processor, a recorded outcome's bell is rung through the
// ringBell callback on the line's transaction ('trx-stub' here).
// raiseAdminAlert (the unmatched-unverified bell) rings through the real
// notification service, required at call time; every other bell here goes
// through the notifier each test injects.
const mockNotifyAdmin = jest.fn(async () => ({ id: 'n1' }));
jest.mock('../services/notification-service', () => ({
  notifyAdmin: (...args) => mockNotifyAdmin(...args),
  _private: { openToCloser: (query) => query, doneColumns: (args) => args },
}));
jest.mock('../services/purchase-receipts/receipt-processor', () => ({
  // The pure title parsers the sweep's own unit check reads stay real.
  parseMultipack: jest.requireActual('../services/purchase-receipts/receipt-processor').parseMultipack,
  PACK_CLAIM_RE: jest.requireActual('../services/purchase-receipts/receipt-processor').PACK_CLAIM_RE,
  processReceiptLine: jest.fn(async (params) => {
    const outcome = mockState.outcomes.shift();
    if (outcome?.status) await params.ringBell(outcome, 'trx-stub');
    return outcome;
  }),
}));
// Which emails are invoices and what their PDFs say are covered in
// purchase-receipts-siteone.test.js; here only what the sweep records.
jest.mock('../services/purchase-receipts/siteone-invoices', () => ({
  ...jest.requireActual('../services/purchase-receipts/siteone-invoices'),
  findSiteOneInvoiceEmails: jest.fn(async () => mockState.siteOneEmails),
  readSiteOneInvoice: jest.fn(async () => mockState.siteOneInvoice),
  copyReceivedBefore: jest.fn(async () => mockState.copyBeforeCutoff),
}));
// Covered against Postgres in purchase-receipts-postgres.test.js; here only
// its place in the sweep.
jest.mock('../services/purchase-receipts/undelivered-shipments', () => ({
  alertUndeliveredShipments: jest.fn(async () => ({ undelivered: [], errors: [] })),
  closeDeliveredUndeliveredBells: jest.fn(async () => 0),
}));
// The alert's own raise/refresh/close logic is covered in purchase-receipts-failed-lines-alert.test.js.
jest.mock('../services/purchase-receipts/failed-lines-alert', () => ({
  ...jest.requireActual('../services/purchase-receipts/failed-lines-alert'),
  reconcileFailedLineAlert: jest.fn(async ({ failed }) => failed.length),
}));
jest.mock('../models/db', () => {
  // Only runPurchaseReceiptRestockSweep's own emails query touches db in
  // this file — processReceiptEmail takes an already-fetched row.
  const q = {};
  for (const m of ['whereRaw', 'orderBy', 'select', 'whereNot']) q[m] = () => q;
  q.where = (...args) => { mockState.whereCalls.push(args); return q; };
  q.first = async () => mockState.otherCopy; // another copy of a SiteOne invoice already recorded
  q.then = (resolve, reject) => Promise.resolve(mockState.emails).then(resolve, reject);
  // The close pass's read of open logged bells (its SQL runs against
  // Postgres in purchase-receipts-postgres.test.js): none open, or it fails.
  const bells = {};
  for (const m of ['where', 'whereNull', 'whereRaw']) bells[m] = () => bells;
  bells.select = () => (mockState.closePassError ? Promise.reject(mockState.closePassError) : Promise.resolve([]));
  const fn = jest.fn((table) => (table === 'notifications' ? bells : q));
  fn.raw = (sql) => sql;
  return fn;
});

const { processReceiptEmail, runPurchaseReceiptRestockSweep, amazonEmailLines, summarize } = require('../services/purchase-receipts/sweep');
const { processReceiptLine } = require('../services/purchase-receipts/receipt-processor');
const { alertUndeliveredShipments } = require('../services/purchase-receipts/undelivered-shipments');
const { reconcileFailedLineAlert } = require('../services/purchase-receipts/failed-lines-alert');
const logger = require('../services/logger');

// The shape a genuine Amazon delivery email carries (every
// order-update@amazon.com email since 2026-08-05 has an aligned DKIM pass).
const ALIGNED_AMAZON_AUTH = 'dkim=pass header.i=@amazon.com; spf=pass smtp.mailfrom=amazon.com';

const deliveredEmail = {
  id: 'e1', from_address: 'order-update@amazon.com', subject: 'Delivered: 2 "Taurus SC..."',
  body_text: 'Order # 900-1000001-1000001\n\n* Taurus SC Termiticide 78 oz Quantity: 2\n* Chromebook Quantity: 1\n',
  received_at: new Date('2026-09-27T15:00:00Z'), authentication_results: ALIGNED_AMAZON_AUTH,
};
const taurus = { id: 'p1', name: 'Taurus SC' };
const loggedTaurus = (extra = {}) => ({ status: 'logged', product: taurus, receivedQty: 156, receivedUnit: 'fl_oz', hasOpenRestockRequest: false, lineId: 'line-1', ...extra });
const unmatched = { status: 'unmatched', inserted: true, product: null, lineId: 'line-2' };

function openGates() {
  process.env.GATE_PURCHASE_RECEIPT_RESTOCK = 'true';
  process.env.PURCHASE_RECEIPT_SINCE = '2026-09-26T05:49:45Z';
}

beforeEach(() => {
  mockNotifyAdmin.mockClear();
  mockState.outcomes = [];
  mockState.emails = [];
  mockState.whereCalls = [];
  mockState.siteOneEmails = [];
  mockState.siteOneInvoice = null;
  mockState.otherCopy = undefined;
  mockState.copyBeforeCutoff = undefined;
  mockState.closePassError = null;
  processReceiptLine.mockClear();
  alertUndeliveredShipments.mockClear();
  logger.warn.mockClear();
  delete process.env.GATE_PURCHASE_RECEIPT_RESTOCK;
  delete process.env.PURCHASE_RECEIPT_SINCE;
});

// The Amazon line builder processReceiptEmail records from, shared with the
// read-only replay tool.
describe('amazonEmailLines', () => {
  test('each item goes through amazonLine: an unreadable quantity or no order number holds it', () => {
    expect(amazonEmailLines({ subject: 'Delivered: 2 items' }, { orderNumber: '111-2222222-3333333', items: [
      { title: 'Taurus SC Termiticide 78 oz', quantity: 2 },
      { title: 'Bifen XTS Insecticide 96 oz', quantity: null },
    ] })).toEqual([
      { item: { title: 'Taurus SC Termiticide 78 oz', quantity: 2 }, holdAs: undefined },
      { item: { title: 'Bifen XTS Insecticide 96 oz', quantity: 0 }, holdAs: 'unverified' },
    ]);
    expect(amazonEmailLines({ subject: 'x' }, { orderNumber: null, items: [{ title: 'Taurus SC Termiticide 78 oz', quantity: 1 }] }))
      .toEqual([{ item: { title: 'Taurus SC Termiticide 78 oz', quantity: 1 }, holdAs: 'no_order_number' }]);
  });

  test('an itemless Delivered email is one no_items placeholder titled with its subject', () => {
    expect(amazonEmailLines({ subject: 'Delivered: 2 Lawn & Garden items' }, { orderNumber: '111-2222222-3333333', items: [] }))
      .toEqual([{ item: { title: 'Delivered: 2 Lawn & Garden items', quantity: 1 }, forcedStatus: 'no_items' }]);
  });
});

describe('gating', () => {
  test('gate off -> skipped before anything else, for both entry points', async () => {
    process.env.PURCHASE_RECEIPT_SINCE = '2026-09-26T05:49:45Z';
    expect(await processReceiptEmail(deliveredEmail)).toEqual({ skipped: 'gated' });
    expect(await runPurchaseReceiptRestockSweep()).toEqual({ skipped: 'gated' });
    expect(processReceiptLine).not.toHaveBeenCalled();
    expect(alertUndeliveredShipments).not.toHaveBeenCalled();
  });

  test.each([
    [undefined],
    ['2026-09-26T05:49:45'], // no offset: Railway would read it as UTC, hours off
    ['2026-09-26'], // bare date
    ['Sat Sep 26 2026 01:49:45 GMT-0400'], // locale string
    ['2026-02-30T05:49:45Z'], // impossible date
  ])('gate on but PURCHASE_RECEIPT_SINCE=%s is no cutoff at all -> skipped, nothing read or written', async (since) => {
    process.env.GATE_PURCHASE_RECEIPT_RESTOCK = 'true';
    if (since !== undefined) process.env.PURCHASE_RECEIPT_SINCE = since;
    expect(await processReceiptEmail(deliveredEmail)).toEqual({ skipped: 'no_since' });
    expect(await runPurchaseReceiptRestockSweep()).toEqual({ skipped: 'no_since' });
    expect(processReceiptLine).not.toHaveBeenCalled();
  });

  test('an explicit non-UTC offset is honored: 01:49:45-04:00 is the same instant as 05:49:45Z', async () => {
    process.env.GATE_PURCHASE_RECEIPT_RESTOCK = 'true';
    process.env.PURCHASE_RECEIPT_SINCE = '2026-09-26T01:49:45-04:00';
    const justBefore = { ...deliveredEmail, received_at: new Date('2026-09-26T05:49:44Z') };
    expect(await processReceiptEmail(justBefore)).toEqual({ skipped: 'before_since' });
  });

  test.each([
    [new Date('2026-09-01T00:00:00Z')],
    [null],
    ['not a date'],
  ])('an email received before PURCHASE_RECEIPT_SINCE (or with no readable time: %s) is skipped', async (receivedAt) => {
    openGates();
    expect(await processReceiptEmail({ ...deliveredEmail, received_at: receivedAt })).toEqual({ skipped: 'before_since' });
    expect(processReceiptLine).not.toHaveBeenCalled();
  });

  test('a non-delivery email from the same sender is skipped', async () => {
    openGates();
    expect(await processReceiptEmail({ ...deliveredEmail, subject: 'Shipped: your order' })).toEqual({ skipped: 'not_a_delivery_email' });
  });
});

describe('sender authentication (P0: from/subject are spoofable)', () => {
  beforeEach(openGates);

  test('no Authentication-Results at all -> refused, no processing, no DB write', async () => {
    expect(await processReceiptEmail({ ...deliveredEmail, authentication_results: null })).toEqual({ skipped: 'unauthenticated' });
    expect(processReceiptLine).not.toHaveBeenCalled();
  });

  test('DKIM passes but for a DIFFERENT domain -> refused (from_address claims amazon.com, auth says otherwise)', async () => {
    const spoofed = { ...deliveredEmail, authentication_results: 'dkim=pass header.i=@evil-spoofer.example; spf=fail' };
    expect(await processReceiptEmail(spoofed)).toEqual({ skipped: 'unauthenticated' });
    expect(processReceiptLine).not.toHaveBeenCalled();
  });

  test('an aligned DKIM pass for amazon.com is accepted and processing proceeds', async () => {
    mockState.outcomes = [loggedTaurus(), unmatched];
    const result = await processReceiptEmail(deliveredEmail, { notify: jest.fn(async () => ({})) });
    expect(result.skipped).toBeUndefined();
    expect(processReceiptLine).toHaveBeenCalledTimes(2);
  });
});

describe('processReceiptEmail', () => {
  beforeEach(openGates);

  test('a plain logged line writes no notification at all; an unmatched line writes none either', async () => {
    mockState.outcomes = [loggedTaurus(), unmatched];
    const notify = jest.fn(async () => ({}));
    const result = await processReceiptEmail(deliveredEmail, { notify });

    expect(processReceiptLine.mock.calls[0][0]).toMatchObject({ orderNumber: '900-1000001-1000001', shipmentKey: 'e1', item: { title: 'Taurus SC Termiticide 78 oz', quantity: 2 }, lineNo: 1 });
    expect(processReceiptLine.mock.calls[1][0]).toMatchObject({ shipmentKey: 'e1', item: { title: 'Chromebook', quantity: 1 }, lineNo: 2 });
    // The stock change still lands in the result (and, for real, the line and the movement).
    expect(result.logged).toEqual([{ title: 'Taurus SC Termiticide 78 oz', productId: 'p1', receivedQty: 156, receivedUnit: 'fl_oz' }]);
    expect(result.unmatched).toEqual([{ title: 'Chromebook', productId: null, receivedQty: null, receivedUnit: null }]);
    expect(notify).not.toHaveBeenCalled();
    expect(mockNotifyAdmin).not.toHaveBeenCalled();
  });

  test('a logged line with an open restock request raises a needs-you alert to cancel the request, keyed by the line', async () => {
    mockState.outcomes = [loggedTaurus({ hasOpenRestockRequest: true }), unmatched];
    const notify = jest.fn(async () => ({}));
    await processReceiptEmail(deliveredEmail, { notify });
    // Raised through raiseAdminAlert, not the lane's injected notifier.
    expect(notify).not.toHaveBeenCalled();
    expect(mockNotifyAdmin).toHaveBeenCalledTimes(1);
    const [category, title, body, options] = mockNotifyAdmin.mock.calls[0];
    expect([category, title]).toEqual(['inventory', 'Inventory — check the restock request for Taurus SC']);
    expect(body).toBe('Amazon delivery added Taurus SC; an open restock request may cover it.');
    expect(options).toMatchObject({
      bell: true, dedupeKey: 'purchase-receipt:line-1', trx: 'trx-stub', link: '/admin/inventory?tab=products',
      // Close as already counted, never receive: receiving the request would add the delivery a second time.
      detail: 'Amazon delivery logged: Taurus SC +156 fl oz (2 × 78 fl oz) A restock request for Taurus SC is still open. If this delivery covers it, choose Close, already counted on the Order tab (or ask the Intelligence Bar to close it as already counted); receiving it would add the stock again. Cancel it only if the vendor cancelled the order.',
      metadata: {
        emailId: 'e1', productId: 'p1', receivedQty: 156, receivedUnit: 'fl_oz', area: 'Inventory', severity: 'needs-you', who: 'person',
        subject: { type: 'check', id: 'purchase-receipt:line-1' }, doneWhen: 'restock_request_closed',
      },
    });
  });

  test('a long product name is cut to fit the headline, and the whole name stays in detail', async () => {
    const long = { id: 'p2', name: 'Gentrol IGR Insect Growth Regulator Concentrate' };
    mockState.outcomes = [loggedTaurus({ product: long, hasOpenRestockRequest: true }), unmatched];
    await processReceiptEmail(deliveredEmail, { notify: jest.fn() });
    const [, title, body, options] = mockNotifyAdmin.mock.calls[0];
    expect(title).toBe('Inventory — check the restock request for Gentrol IGR…');
    expect(title.length).toBeLessThanOrEqual(60);
    expect(body.length).toBeLessThanOrEqual(110);
    expect(options.detail).toContain('Gentrol IGR Insect Growth Regulator Concentrate +156 fl oz');
  });

  test.each([
    ['possible_duplicate', 'possibleDuplicate', 'A manual restock or count was logged around the same time, so check the count.',
      'check the count for the Amazon delivery', 'A manual restock or count was logged around then, so check the count.', 'count_checked'],
    ['size_mismatch', 'sizeMismatch', "The listing's size or pack count doesn't match the catalog container size, so log it by hand.",
      'log the Amazon delivery by hand', 'The listing size or pack count does not match the catalog, so log it by hand.', 'line_logged_by_hand'],
    ['needs_size', 'needsSize', 'The product has no container size in the catalog, so log it by hand.',
      'log the Amazon delivery by hand', 'The product has no container size in the catalog, so log it by hand.', 'line_logged_by_hand'],
    ['no_order_number', 'noOrderNumber', "The email's order number couldn't be read, so log it by hand.",
      'log the Amazon delivery by hand', 'The order number could not be read, so log it by hand.', 'line_logged_by_hand'],
  ])('a %s line is held with one bell saying why', async (status, bucket, reason, action, why, doneWhen) => {
    mockState.outcomes = [{ status, product: taurus, inserted: true, lineId: 'line-9' }, unmatched];
    const notify = jest.fn(async () => ({}));
    const result = await processReceiptEmail(deliveredEmail, { notify });
    expect(result[bucket]).toEqual([{ title: 'Taurus SC Termiticide 78 oz', productId: 'p1', receivedQty: null, receivedUnit: null }]);
    expect(result.logged).toEqual([]);
    expect(notify).toHaveBeenCalledTimes(1);
    const [, title, body, opts] = notify.mock.calls[0];
    // Raised through raiseAdminAlert (alert step E2): same bell tag, dedupe key and link; the old text rides in detail.
    expect(title).toBe(`Inventory — ${action}`);
    expect(body).toBe(why);
    expect(opts.detail).toBe(`Amazon delivery: Taurus SC ×2 wasn't added. ${reason}`);
    expect(opts).toMatchObject({
      bell: true, dedupeKey: 'purchase-receipt:line-9', trx: 'trx-stub', link: '/admin/inventory?tab=products',
      metadata: { emailId: 'e1', productId: 'p1', status, area: 'Inventory', severity: 'needs-you', who: 'person', doneWhen, subject: { type: 'check', id: 'purchase-receipt:line-9' } },
    });
  });

  test('a bell that can\'t be saved fails its line: recorded as an error, and (rolled back) retried next sweep', async () => {
    mockState.outcomes = [{ status: 'possible_duplicate', product: taurus, inserted: true, lineId: 'line-9' }, unmatched];
    const result = await processReceiptEmail(deliveredEmail, { notify: jest.fn(async () => { throw new Error('admin notification insert failed'); }) });
    expect(result.logged).toEqual([]);
    expect(result.errors).toEqual([{ title: 'Taurus SC Termiticide 78 oz', message: 'admin notification insert failed' }]);
    expect(result.unmatched).toHaveLength(1); // the other line is unaffected
  });

  test('a per-item failure is recorded and does not stop the other items on the same email', async () => {
    processReceiptLine.mockImplementationOnce(async () => { throw new Error('inventory-operations boom'); });
    processReceiptLine.mockImplementationOnce(async () => unmatched);
    const result = await processReceiptEmail(deliveredEmail, { notify: jest.fn() });
    expect(result.errors).toEqual([{ title: 'Taurus SC Termiticide 78 oz', message: 'inventory-operations boom' }]);
    expect(result.unmatched).toHaveLength(1);
    // The failed line is also kept with its table key, so the alert can carry it past the 7-day lookback.
    expect(result.failedLines).toEqual([expect.objectContaining({
      key: 'amazon|900-1000001-1000001|e1|1', title: 'Taurus SC Termiticide 78 oz', reason: 'inventory-operations boom',
      receivedAt: '2026-09-27T15:00:00.000Z',
    })]);
  });

  test('items with no readable Order # are passed down to be held (no_order_number), never logged', async () => {
    mockState.outcomes = [{ status: 'no_order_number', product: taurus, inserted: true, lineId: 'line-5' }];
    await processReceiptEmail({ ...deliveredEmail, body_text: '* Taurus SC Termiticide 78 oz\n  Quantity: 2\n' }, { notify: jest.fn(async () => ({})) });
    expect(processReceiptLine.mock.calls[0][0]).toMatchObject({ vendor: 'amazon', orderNumber: null, holdAs: 'no_order_number' });
  });

  test('an item whose explicit quantity couldn\'t be read is recorded as 0 and held, never guessed', async () => {
    mockState.outcomes = [{ status: 'unverified', product: taurus, inserted: true, lineId: 'line-6' }];
    const notify = jest.fn(async () => ({}));
    await processReceiptEmail({ ...deliveredEmail, body_text: 'Order # 900-1000001-1000001\n\n* Taurus SC Termiticide 78 oz\n  Quantity: unknown\n' }, { notify });
    expect(processReceiptLine.mock.calls[0][0]).toMatchObject({ item: { title: 'Taurus SC Termiticide 78 oz', quantity: 0 }, holdAs: 'unverified' });
    expect(notify.mock.calls[0][3].detail).toBe("Amazon delivery: Taurus SC wasn't added. Its quantity, numbers or unit of measure couldn't be checked, so log it by hand.");
  });

  test('an already-processed line lands in alreadyProcessed with no bell', async () => {
    mockState.outcomes = [{ skipped: true, reason: 'already_processed' }, unmatched];
    const notify = jest.fn(async () => ({}));
    const result = await processReceiptEmail(deliveredEmail, { notify });
    expect(result.alreadyProcessed).toEqual([{ title: 'Taurus SC Termiticide 78 oz', reason: 'already_processed' }]);
    expect(notify).not.toHaveBeenCalled();
  });

  test('an itemless Delivered email ("N Lawn & Garden item(s)") records one no_items line and rings a bell to check it', async () => {
    const itemless = {
      id: 'e4', from_address: 'order-update@amazon.com', subject: 'Delivered: 2 Lawn & Garden items',
      body_text: 'Order # 900-7000007-7000007\n\nTrack your package: https://www.amazon.com/x\n',
      received_at: new Date('2026-09-27T15:00:00Z'), authentication_results: ALIGNED_AMAZON_AUTH,
    };
    mockState.outcomes = [{ status: 'no_items', inserted: true, product: null, lineId: 'line-4' }];
    const notify = jest.fn(async () => ({}));
    const result = await processReceiptEmail(itemless, { notify });

    expect(processReceiptLine).toHaveBeenCalledTimes(1);
    expect(processReceiptLine.mock.calls[0][0]).toMatchObject({
      orderNumber: '900-7000007-7000007', item: { title: 'Delivered: 2 Lawn & Garden items', quantity: 1 }, lineNo: 1, forcedStatus: 'no_items',
    });
    expect(result.noItems).toEqual([{ title: 'Delivered: 2 Lawn & Garden items', productId: null, receivedQty: null, receivedUnit: null }]);
    expect(notify.mock.calls[0][3].detail).toBe('Amazon delivery "2 Lawn & Garden items" wasn\'t added. The email doesn\'t name the item. If it\'s stock, log it by hand.');
  });
});

describe('runPurchaseReceiptRestockSweep', () => {
  beforeEach(openGates);
  afterEach(() => jest.restoreAllMocks());

  test.each([
    ['an old cutoff is bounded to the last 7 days', '2026-09-01T00:00:00Z', '2026-09-20T12:00:00.000Z'],
    ['a recent cutoff is used as-is', '2026-09-26T05:49:45Z', '2026-09-26T05:49:45.000Z'],
  ])('%s', async (_label, since, floor) => {
    process.env.PURCHASE_RECEIPT_SINCE = since;
    jest.spyOn(Date, 'now').mockReturnValue(new Date('2026-09-27T12:00:00Z').getTime());
    await runPurchaseReceiptRestockSweep({ notify: jest.fn() });
    const [column, op, value] = mockState.whereCalls.find(([col]) => col === 'received_at');
    expect([column, op, value.toISOString()]).toEqual(['received_at', '>=', floor]);
  });

  test('aggregates outcomes across every scanned email, tagged with the email id', async () => {
    mockState.emails = [deliveredEmail, { ...deliveredEmail, id: 'e2', body_text: 'Order # 900-8000008-8000008\n\n* Southern Ag Thuricide BT Concentrate\n' }];
    mockState.outcomes = [loggedTaurus(), unmatched, unmatched];
    const result = await runPurchaseReceiptRestockSweep({ notify: jest.fn(async () => ({})) });
    expect(result.emailsScanned).toBe(2);
    expect(result.logged).toEqual([{ title: 'Taurus SC Termiticide 78 oz', productId: 'p1', receivedQty: 156, receivedUnit: 'fl_oz', emailId: 'e1' }]);
    expect(result.unmatched.map((row) => row.emailId)).toEqual(['e1', 'e2']);
  });

  test('failed lines are counted for the alert with the sweep floor; the run itself still returns normally', async () => {
    mockState.emails = [deliveredEmail];
    processReceiptLine.mockImplementationOnce(async () => { throw new Error('inventory-operations boom'); });
    processReceiptLine.mockImplementationOnce(async () => unmatched);
    const result = await runPurchaseReceiptRestockSweep({ notify: jest.fn(async () => ({})) });
    // The other line recorded an outcome: its key is the alert's evidence that a failed one is over. The failed one is not.
    expect(reconcileFailedLineAlert).toHaveBeenCalledWith({
      failed: [expect.objectContaining({ emailId: 'e1', title: 'Taurus SC Termiticide 78 oz' })],
      settled: [{ key: 'amazon|900-1000001-1000001|e1|2', emailId: 'e1' }],
      since: new Date('2026-09-26T05:49:45Z'), // PURCHASE_RECEIPT_SINCE, so the alert retires entries the count already includes
    });
    expect(result.unappliedFailedLines).toBe(1);
    expect(summarize(result)).toMatchObject({ errors: 1, unappliedFailedLines: 1 });
  });

  test('a failed-lines alert that cannot be written fails the run after every line was processed (job_health failed, retried next tick)', async () => {
    mockState.emails = [deliveredEmail];
    processReceiptLine.mockImplementationOnce(async () => { throw new Error('boom'); });
    processReceiptLine.mockImplementationOnce(async () => unmatched);
    reconcileFailedLineAlert.mockRejectedValueOnce(new Error('alert write timed out'));
    await expect(runPurchaseReceiptRestockSweep({ notify: jest.fn(async () => ({})) })).rejects.toThrow('alert write timed out');
    expect(processReceiptLine).toHaveBeenCalledTimes(2); // both lines were processed before the alert write
  });

  test('a close pass that fails is logged and never fails the sweep or changes what it returns', async () => {
    mockState.emails = [deliveredEmail];
    mockState.outcomes = [loggedTaurus(), unmatched];
    mockState.closePassError = new Error('notifications read timed out');
    const result = await runPurchaseReceiptRestockSweep({ notify: jest.fn(async () => ({})) });
    expect(logger.warn).toHaveBeenCalledWith('[purchase-receipts] close pass failed: notifications read timed out');
    expect(result.emailsScanned).toBe(1);
    expect(result.logged).toHaveLength(1);
  });

  test('after the Delivered pass, runs the undelivered-shipment check and folds its results in', async () => {
    mockState.emails = [deliveredEmail];
    mockState.outcomes = [loggedTaurus(), unmatched];
    alertUndeliveredShipments.mockResolvedValueOnce({
      undelivered: [{ shipmentId: 'SHIPTEST02', emailId: 'e9' }], errors: [{ title: 'Shipped: x', message: 'boom', emailId: 'e8' }],
    });
    const result = await runPurchaseReceiptRestockSweep({ notify: jest.fn(async () => ({})) });
    expect(alertUndeliveredShipments).toHaveBeenCalledWith({ since: new Date('2026-09-26T05:49:45Z'), now: expect.any(Number), notifyAdmin: expect.any(Function) });
    // Delivered emails first, so a delivery whose email did come is settled before the check.
    expect(processReceiptLine.mock.invocationCallOrder[0]).toBeLessThan(alertUndeliveredShipments.mock.invocationCallOrder[0]);
    expect(result.undelivered).toEqual([{ shipmentId: 'SHIPTEST02', emailId: 'e9' }]);
    expect(result.errors).toEqual([{ title: 'Shipped: x', message: 'boom', emailId: 'e8' }]);
  });

  test('an unauthenticated candidate email in the same sweep is skipped and never touches processReceiptLine', async () => {
    mockState.emails = [{ ...deliveredEmail, authentication_results: null }];
    const result = await runPurchaseReceiptRestockSweep({ notify: jest.fn() });
    expect(result.emailsScanned).toBe(1);
    expect(processReceiptLine).not.toHaveBeenCalled();
    expect(result.logged).toEqual([]);
  });
});

describe('SiteOne invoices in the sweep', () => {
  beforeEach(openGates);
  const siteOneEmail = {
    id: 's1', from_address: 'AB00000@siteone.com', subject: 'SiteOne Confirmation : Invoice #900000001-001',
    received_at: new Date('2026-09-27T12:00:00Z'), authentication_results: 'dkim=pass header.i=@siteone.com; spf=pass smtp.mailfrom=siteone.com',
  };
  const lines = [
    { title: 'CSI-Pest Taurus SC Broad Spectrum Liquid Concentrate Termiticide/Insecticide 78 fl oz. Bottle (QGCY)', quantity: 1, lineNo: 1, uom: 'EA' },
    { title: 'Flowzone Cyclone 3 Variable Pressure 18V Battery Powered Sprayer (4-Gallon)', quantity: 0, lineNo: 2, uom: 'EA' },
    { title: 'LESCO 18V Variable Flow Zero Pump 4 gal. Battery Powered Backpack Sprayer', quantity: -1, lineNo: 3, uom: 'EA' },
  ];
  const run = () => runPurchaseReceiptRestockSweep({ notify: jest.fn(async () => ({})) });

  test('a reconciled invoice records its lines by invoice number: zero lines skipped, returns held', async () => {
    mockState.siteOneEmails = [siteOneEmail];
    mockState.siteOneInvoice = { number: '900000001-001', problem: null, lines, purchaseOrder: 'WAVES-AB12CD34', purchasedOn: '2026-09-26' };
    mockState.outcomes = [
      { status: 'logged', product: taurus, receivedQty: 78, receivedUnit: 'fl_oz', hasOpenRestockRequest: false, lineId: 'line-s1' },
      { status: 'unmatched', inserted: true, product: null, lineId: 'line-s3' },
    ];
    const notify = jest.fn(async () => ({}));
    const result = await runPurchaseReceiptRestockSweep({ notify });
    const calls = processReceiptLine.mock.calls.map(([params]) => params);
    expect(calls.map(({ vendor, orderNumber, shipmentKey, lineNo, holdAs }) => ({ vendor, orderNumber, shipmentKey, lineNo, holdAs }))).toEqual([
      { vendor: 'siteone', orderNumber: '900000001-001', shipmentKey: '900000001-001', lineNo: 1, holdAs: undefined },
      { vendor: 'siteone', orderNumber: '900000001-001', shipmentKey: '900000001-001', lineNo: 3, holdAs: 'returned' },
    ]);
    // The invoice's printed PO and day ride on every line, for the restock-request close.
    expect(calls.map(({ purchaseOrder, purchasedOn }) => [purchaseOrder, purchasedOn])).toEqual([['WAVES-AB12CD34', '2026-09-26'], ['WAVES-AB12CD34', '2026-09-26']]);
    // A plain logged line is information only: no notification.
    expect(notify).not.toHaveBeenCalled();
    expect(mockNotifyAdmin).not.toHaveBeenCalled();
    expect(result.logged).toEqual([expect.objectContaining({ productId: 'p1', emailId: 's1' })]);
  });

  test('an invoice whose numbers don\'t reconcile holds every stocked line as unverified', async () => {
    mockState.siteOneEmails = [siteOneEmail];
    mockState.siteOneInvoice = { number: '900000001-001', problem: 'line_math', lines: [lines[0]] };
    mockState.outcomes = [{ status: 'unverified', product: taurus, inserted: true, lineId: 'line-s1' }];
    const notify = jest.fn(async () => ({}));
    await runPurchaseReceiptRestockSweep({ notify });
    expect(processReceiptLine.mock.calls[0][0]).toMatchObject({ holdAs: 'unverified' });
    expect(notify.mock.calls[0][3].detail).toBe("SiteOne invoice 900000001-001: Taurus SC ×1 wasn't added. Its quantity, numbers or unit of measure couldn't be checked, so log it by hand.");
  });

  test('on an invoice that doesn\'t reconcile, a 0 line is kept (it may be the misread) and held', async () => {
    mockState.siteOneEmails = [siteOneEmail];
    mockState.siteOneInvoice = { number: '900000001-001', problem: 'line_math', lines: [{ ...lines[0], quantity: 0 }] };
    mockState.outcomes = [{ status: 'unverified', product: taurus, inserted: true, lineId: 'line-s1' }];
    const notify = jest.fn(async () => ({}));
    await runPurchaseReceiptRestockSweep({ notify });
    expect(processReceiptLine.mock.calls[0][0]).toMatchObject({ lineNo: 1, holdAs: 'unverified' });
    expect(notify.mock.calls[0][3].detail).toBe("SiteOne invoice 900000001-001: Taurus SC wasn't added. Its quantity, numbers or unit of measure couldn't be checked, so log it by hand.");
  });

  test.each([
    ['no unit of measure', null],
    ['sold by the case', 'CS'],
  ])('a reconciled line with %s is held unverified, never counted as containers', async (_label, uom) => {
    mockState.siteOneEmails = [siteOneEmail];
    mockState.siteOneInvoice = { number: '900000001-001', problem: null, lines: [{ ...lines[0], uom }] };
    mockState.outcomes = [{ status: 'unverified', product: taurus, inserted: true, lineId: 'line-s1' }];
    await run();
    expect(processReceiptLine.mock.calls[0][0]).toMatchObject({ lineNo: 1, holdAs: 'unverified' });
  });

  test.each([
    ['a title that names one bag', 'LESCO Dimension 0.21% 18-0-10 Pre-Emergent Granular Herbicide Plus Fertilizer 50 LB. BAG', undefined],
    ['a title that names no bag', 'LESCO Dimension 0.21% 18-0-10 Pre-Emergent Granular Herbicide Plus Fertilizer 50 LB.', 'unverified'],
    ['a title that names several bags', 'LESCO Dimension 0.21% 18-0-10 Pre-Emergent 4 Bags 50 LB. BAG', 'unverified'],
    ['a number right before a singular bag', 'LESCO Dimension 0.21% 18-0-10 Pre-Emergent 2 BAG 50 LB BAG', 'unverified'],
    ['a hyphenated bag count', 'LESCO Dimension 0.21% 18-0-10 Pre-Emergent 2-Bag 50 LB BAG', 'unverified'],
    ['a title with a pack marker', 'LESCO Dimension 0.21% 18-0-10 Pre-Emergent 2-Pack 50 LB. BAG', 'unverified'],
    ['a title with count wording', 'LESCO Dimension 0.21% 18-0-10 Pre-Emergent 50 LB. BAG (2)', 'unverified'],
    ['a description that also says UOM:BG', 'LESCO Dimension 0.21% 18-0-10 Pre-Emergent 50 LB. BAG UOM:BG', undefined],
  ])('a reconciled line sold by the bag (BG) on %s', async (_label, title, holdAs) => {
    mockState.siteOneEmails = [siteOneEmail];
    mockState.siteOneInvoice = { number: '900000001-001', problem: null, lines: [{ title, quantity: 3, lineNo: 1, uom: 'BG' }] };
    mockState.outcomes = [{ status: 'unmatched', product: null, inserted: true, lineId: 'line-s1' }];
    await run();
    expect(processReceiptLine.mock.calls[0][0].holdAs).toBe(holdAs);
  });

  test('an unverified line no catalog product matches still rings a bell that names it', async () => {
    mockState.siteOneEmails = [siteOneEmail];
    mockState.siteOneInvoice = { number: '900000001-001', problem: null, lines: [{ title: 'Some Granular Herbicide Plus Fertilizer', quantity: 3, lineNo: 1, uom: 'CS' }] };
    mockState.outcomes = [{ status: 'unmatched', product: null, inserted: true, lineId: 'line-s1', unmatchedHold: 'unverified' }];
    const notify = jest.fn(async () => ({}));
    await runPurchaseReceiptRestockSweep({ notify });
    // Raised through raiseAdminAlert, not the lane's injected notifier.
    expect(notify).not.toHaveBeenCalled();
    expect(mockNotifyAdmin).toHaveBeenCalledTimes(1);
    const [category, title, body, options] = mockNotifyAdmin.mock.calls[0];
    expect([category, title]).toEqual(['inventory', 'Inventory — log a SiteOne invoice line by hand']);
    expect(body).toBe('3 × Some Granular Herbicide Plus Fertilizer matched no catalog product and its unit could not be checked.');
    expect(options).toMatchObject({
      bell: true, dedupeKey: 'purchase-receipt:line-s1', trx: 'trx-stub', link: '/admin/inventory?tab=products',
      detail: expect.stringContaining('SiteOne invoice 900000001-001: "Some Granular Herbicide Plus Fertilizer" ×3 wasn\'t added.'),
      metadata: {
        status: 'unmatched', unmatchedHold: 'unverified', area: 'Inventory', severity: 'needs-you', who: 'person',
        subject: { type: 'check', id: 'purchase-receipt:line-s1' }, doneWhen: 'line_logged_by_hand',
      },
    });
  });

  test('a title that would break the one-sentence rule names the invoice instead, and keeps the title in detail', async () => {
    const title = 'LESCO DIMENSION 0.21% 18-0-10 50% POLYPLUS OPTI45 MOP PRE-EMERGENT GRANULAR HERBICIDE PLUS FERTILIZER 50 LB. BAG';
    mockState.siteOneEmails = [siteOneEmail];
    mockState.siteOneInvoice = { number: '900000001-001', problem: null, lines: [{ title: '50 LB. BAG Granular Herbicide', quantity: 1, lineNo: 1, uom: 'CS' }, { title, quantity: 3, lineNo: 2, uom: 'CS' }] };
    mockState.outcomes = [
      { status: 'unmatched', product: null, inserted: true, lineId: 'line-s1', unmatchedHold: 'unverified' },
      { status: 'unmatched', product: null, inserted: true, lineId: 'line-s2', unmatchedHold: 'unverified' },
    ];
    await runPurchaseReceiptRestockSweep({ notify: jest.fn(async () => ({})) });
    expect(mockNotifyAdmin.mock.calls[0][2]).toBe('A line on SiteOne invoice 900000001-001 matched no catalog product and its unit could not be checked.');
    expect(mockNotifyAdmin.mock.calls[1][2]).toMatch(/^3 × LESCO DIMENSION 0\.21% 18-0-10 50% POLYPLUS.* matched no catalog product and its unit could not be checked\.$/);
    expect(mockNotifyAdmin.mock.calls[1][2].length).toBeLessThanOrEqual(110);
    expect(mockNotifyAdmin.mock.calls[1][3].detail).toContain(`"${title}" ×3`);
  });

  test('an unmatched Amazon item with an unreadable quantity stays silent', async () => {
    mockState.outcomes = [{ status: 'unmatched', product: null, inserted: true, lineId: 'line-a1', unmatchedHold: 'unverified' }];
    const notify = jest.fn(async () => ({}));
    await processReceiptEmail({ ...deliveredEmail, body_text: 'Order # 900-1000001-1000001\n\n* Desk Lamp\n  Quantity: unknown\n' }, { notify });
    expect(processReceiptLine.mock.calls[0][0]).toMatchObject({ holdAs: 'unverified' });
    expect(notify).not.toHaveBeenCalled();
    expect(mockNotifyAdmin).not.toHaveBeenCalled();
  });

  test.each([
    ['an unmatched line with no hold', undefined],
    ['an unmatched return', 'returned'],
  ])('%s rings nothing', async (_label, unmatchedHold) => {
    mockState.siteOneEmails = [siteOneEmail];
    mockState.siteOneInvoice = { number: '900000001-001', problem: null, lines: [{ title: 'Nitrile Gloves', quantity: 1, lineNo: 1, uom: 'EA' }] };
    mockState.outcomes = [{ status: 'unmatched', product: null, inserted: true, lineId: 'line-s1', ...(unmatchedHold ? { unmatchedHold } : {}) }];
    const notify = jest.fn(async () => ({}));
    await runPurchaseReceiptRestockSweep({ notify });
    expect(notify).not.toHaveBeenCalled();
    expect(mockNotifyAdmin).not.toHaveBeenCalled();
  });

  test('an invoice never read into lines gets one unreadable placeholder and a bell', async () => {
    mockState.siteOneEmails = [siteOneEmail];
    mockState.siteOneInvoice = { number: '900000001-001', problem: 'unreadable', lines: [] };
    mockState.outcomes = [{ status: 'unreadable', product: null, inserted: true, lineId: 'line-s1' }];
    const notify = jest.fn(async () => ({}));
    await runPurchaseReceiptRestockSweep({ notify });
    expect(processReceiptLine.mock.calls[0][0]).toMatchObject({ lineNo: 1, forcedStatus: 'unreadable' });
    expect(notify.mock.calls[0][3].detail).toBe("SiteOne invoice 900000001-001 wasn't added. The invoice couldn't be read. If it has stock, log it by hand.");
  });

  test('one invoice that can\'t be read is recorded as an error and never stops the next', async () => {
    const siteOne = require('../services/purchase-receipts/siteone-invoices');
    mockState.siteOneEmails = [siteOneEmail, { ...siteOneEmail, id: 's2' }];
    siteOne.readSiteOneInvoice.mockImplementationOnce(async () => { throw new Error('extraction row locked'); });
    mockState.siteOneInvoice = { number: '900000002-001', problem: null, lines: [lines[0]] };
    mockState.outcomes = [{ status: 'logged', product: taurus, receivedQty: 78, receivedUnit: 'fl_oz', hasOpenRestockRequest: false, lineId: 'line-s2' }];
    const result = await run();
    expect(result.errors).toEqual([{ title: siteOneEmail.subject, message: 'extraction row locked', emailId: 's1' }]);
    expect(result.logged).toEqual([expect.objectContaining({ emailId: 's2' })]);
  });

  test('an invoice email that could not be read is a failed email entry; a later read that does not throw settles it', async () => {
    const siteOne = require('../services/purchase-receipts/siteone-invoices');
    mockState.siteOneEmails = [siteOneEmail];
    siteOne.readSiteOneInvoice.mockImplementationOnce(async () => { throw new Error('extraction row locked'); });
    await run();
    expect(reconcileFailedLineAlert).toHaveBeenLastCalledWith({
      failed: [expect.objectContaining({ kind: 'email', key: 'email|siteone|s1', vendor: 'siteone', emailId: 's1', receivedAt: '2026-09-27T12:00:00.000Z' })],
      settled: [], since: expect.any(Date),
    });
    mockState.siteOneInvoice = { pending: true };
    await run();
    expect(reconcileFailedLineAlert).toHaveBeenLastCalledWith({ failed: [], settled: [{ key: 'email|siteone|s1', emailId: 's1' }], since: expect.any(Date) });
  });

  test.each([
    ['still being read', () => { mockState.siteOneInvoice = { pending: true }; }],
    ['the other copy of the invoice already recorded', () => { mockState.otherCopy = { id: 'line-from-store-copy' }; }],
    ['already in the physical count (its other copy came before the cutoff)', () => { mockState.copyBeforeCutoff = { id: 'store-copy-email' }; }],
    ['unauthenticated', () => { mockState.siteOneEmails = [{ ...siteOneEmail, authentication_results: 'dkim=pass header.i=@evil.example' }]; }],
  ])('nothing is recorded when the invoice is %s', async (_label, arrange) => {
    mockState.siteOneEmails = [siteOneEmail];
    mockState.siteOneInvoice = { number: '900000001-001', problem: null, lines };
    arrange();
    await run();
    expect(processReceiptLine).not.toHaveBeenCalled();
  });
});

describe('processReceiptEmail (extra vendors)', () => {
  beforeEach(() => {
    process.env.GATE_PURCHASE_RECEIPT_RESTOCK = 'true';
    process.env.PURCHASE_RECEIPT_SINCE = '2026-09-26T05:49:45Z';
  });

  const dmoAuth = 'mx.google.com; dkim=pass header.i=@domyown.com; dmarc=pass header.from=domyown.com';
  const dmoShipped = {
    id: 'dmo-s1',
    from_address: 'support@domyown.com',
    subject: 'Your Order has Shipped!',
    received_at: '2026-12-05T15:00:00Z',
    authentication_results: dmoAuth,
    body_text: '*Order ID:* 20570287 *Shipment ID:* 57273462\n*This shipment contains:*\nAntapex WSG Insecticide - CASE (4 x 200g Jars)\nOther Items That May Interest You',
  };
  const dmoConf = {
    id: 'dmo-c1',
    from_address: 'support@domyown.com',
    subject: 'Order Confirmation',
    received_at: '2026-12-04T15:00:00Z',
    authentication_results: dmoAuth,
    body_text: 'Order Confirmation #20570287\nShipment 1 of 1: *Free Standard Shipping*\nAntapex WSG Insecticide - CASE (4 x 200g Jars)\n*2 x case (4 x 200g jars)*\n',
  };

  test('skips pre-cutoff extra-vendor emails so older orders are never replayed', async () => {
    const preCutoff = { ...dmoShipped, received_at: '2026-11-30T23:00:10Z' };
    expect(await processReceiptEmail(preCutoff, { notify: jest.fn(), companions: [dmoConf] })).toEqual({ skipped: 'before_since' });
    expect(processReceiptLine).not.toHaveBeenCalled();
  });

  test('refuses unauthenticated extra-vendor emails', async () => {
    const spoofed = { ...dmoShipped, authentication_results: 'dkim=pass header.i=@evil.example' };
    expect(await processReceiptEmail(spoofed, { notify: jest.fn(), companions: [dmoConf] })).toEqual({ skipped: 'unauthenticated' });
    expect(processReceiptLine).not.toHaveBeenCalled();
  });

  test('logs authenticated DoMyOwn shipment with paired confirmation quantity', async () => {
    mockState.outcomes = [loggedTaurus()];
    const result = await processReceiptEmail(dmoShipped, { notify: jest.fn(), companions: [dmoConf] });
    expect(result.logged).toHaveLength(1);
    expect(processReceiptLine).toHaveBeenCalledWith(expect.objectContaining({
      vendor: 'domyown',
      orderNumber: '20570287',
      shipmentKey: '57273462',
      item: { title: 'Antapex WSG Insecticide - CASE (4 x 200g Jars)', quantity: 2 },
    }));
  });

  test('ignores spoofed companion confirmation and holds quantity as unverified', async () => {
    mockState.outcomes = [{ status: 'unverified' }];
    const spoofedConf = { ...dmoConf, authentication_results: 'dkim=fail header.i=@evil.example' };
    const result = await processReceiptEmail(dmoShipped, { notify: jest.fn(), companions: [spoofedConf] });
    expect(result.unverified).toHaveLength(1);
    expect(processReceiptLine).toHaveBeenCalledWith(expect.objectContaining({
      vendor: 'domyown',
      holdAs: 'unverified',
      item: { title: 'Antapex WSG Insecticide - CASE (4 x 200g Jars)', quantity: 0 },
    }));
  });

  test('records authenticated Sprayer Depot shipment as no_items placeholder and refuses spoofed sender', async () => {
    const sdAuth = 'mx.google.com; dkim=pass header.i=@sprayerdepot.com header.s=maqlh40fkp; dmarc=pass header.from=sprayerdepot.com';
    const sdShipped = {
      id: 'sd-s1',
      gmail_id: 'gmail-sd-s1',
      from_address: 'sales@sprayerdepot.com',
      subject: 'Your Order #SO754890 Has Shipped!',
      received_at: '2026-12-18T15:00:00Z',
      authentication_results: sdAuth,
      body_text: '',
      body_html: '<BODY>Your Order Number: SO754890<br />Delivery Method: UPS Ground<br />Shipment Tracking Number: <a href="http://wwwapps.ups.com/WebTracking/track?track=yes&trackNums=1Z0JH9100319923705">1Z0JH9100319923705</a></BODY>',
    };
    const spoofed = { ...sdShipped, authentication_results: 'mx.google.com; dkim=pass header.i=@evil.example' };
    expect(await processReceiptEmail(spoofed, { notify: jest.fn() })).toEqual({ skipped: 'unauthenticated' });
    expect(processReceiptLine).not.toHaveBeenCalled();

    mockState.outcomes = [{ status: 'no_items' }];
    const result = await processReceiptEmail(sdShipped, { notify: jest.fn() });
    expect(result.noItems).toHaveLength(1);
    expect(processReceiptLine).toHaveBeenCalledWith(expect.objectContaining({
      vendor: 'sprayerdepot',
      orderNumber: 'SO754890',
      shipmentKey: '1Z0JH9100319923705',
      forcedStatus: 'no_items',
      item: { title: 'Your Order #SO754890 Has Shipped!', quantity: 1 },
    }));
  });
});
