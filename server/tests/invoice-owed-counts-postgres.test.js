/**
 * "Outstanding" and "Overdue" on the Invoices page count delivered invoices only (owner ruling 2026-08-08, open-balance.js):
 * a past-due draft, scheduled or mid-send invoice is owed by nobody yet.
 *
 * DB-backed (self-skips without DATABASE_URL). getStats reads every invoice, so the suite works inside one rolled-back
 * transaction with a fixed snapshot: rows other suites add meanwhile never move its counts.
 */
const SKIP = !process.env.DATABASE_URL;
const describeOrSkip = SKIP ? describe.skip : describe;

jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});

describeOrSkip('InvoiceService — what counts as owed and overdue', () => {
  const db = require('../models/db');
  const InvoiceService = require('../services/invoice');
  const tag = `owed-${Date.now().toString(36)}`;
  let root;
  let customerId;

  beforeAll(async () => {
    root = jest.requireActual('../models/db');
    db.connection = await root.transaction(null, { isolationLevel: 'repeatable read' });
    [{ id: customerId }] = await db('customers')
      .insert({ first_name: 'Owed', last_name: tag, email: `${tag}@example.test`, phone: '+19410000000' })
      .returning('id');
  });

  afterAll(async () => {
    await db.connection?.rollback();
    await root?.destroy();
  });

  test('a past-due invoice counts only after it was delivered', async () => {
    const before = await InvoiceService.getStats();
    await db('invoices').insert(['draft', 'scheduled', 'sending', 'sent', 'viewed', 'overdue', 'paid'].map((status) => ({
      customer_id: customerId, invoice_number: `T-${tag}-${status}`, token: `tok-${tag}-${status}`, title: status,
      line_items: JSON.stringify([]), subtotal: 10, total: 10, status, due_date: '2026-01-15',
    })));

    const { invoices } = await InvoiceService.list({ customerId, status: 'overdue', limit: 20 });
    expect(invoices.map((row) => row.status).sort()).toEqual(['overdue', 'sent', 'viewed']);

    const after = await InvoiceService.getStats();
    const added = (key) => Math.round((Number(after[key]) - Number(before[key])) * 100) / 100;
    expect({ total: added('total'), outstanding: added('outstanding'), overdue: added('overdue'), owed: added('totalOutstanding') })
      .toEqual({ total: 7, outstanding: 3, overdue: 3, owed: 30 });
  });
});
