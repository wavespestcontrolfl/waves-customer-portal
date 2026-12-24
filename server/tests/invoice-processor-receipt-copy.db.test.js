/**
 * One payment emailed to two of our inboxes books one expense; two payments book two (live Postgres). The mocked suite
 * (invoice-processor-vendor-name.test.js) cannot run the comparison itself. Made-up emails, deleted after.
 */
const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
// The real one can call a paid model for a vendor nobody mapped.
jest.mock('../services/expense-categorizer', () => ({ autoCategorizeExpense: jest.fn(async () => null), categoryDeductibleAmount: () => null }));

maybeDescribe('a receipt sent to two inboxes (live Postgres)', () => {
  let db;
  let processVendorInvoice;
  let serial = 0;
  const sender = 'receipts@fixture-pay.example';
  const clean = async () => {
    const rows = await db('emails').where({ from_address: sender }).select('expense_id');
    await db('emails').where({ from_address: sender }).del();
    await db('expenses').whereIn('id', rows.map((row) => row.expense_id).filter(Boolean)).del();
  };
  beforeAll(() => { db = require('../models/db'); ({ processVendorInvoice } = require('../services/email/invoice-processor')); });
  beforeEach(clean);
  afterAll(async () => { await clean(); await db.destroy(); });

  async function book({ text, html, number, second = 0 }) {
    serial += 1;
    const [email] = await db('emails').insert({
      gmail_id: `fixture-receipt-${Date.now()}-${serial}`, gmail_thread_id: `fixture-thread-${serial}`, from_address: sender, from_name: 'Fixture Pay', subject: 'Payment received',
      received_at: new Date(Date.UTC(2026, 0, 15, 15, 0, second)), body_text: text, body_html: html, snippet: 'Payment received', has_attachments: false,
    }).returning('*');
    await processVendorInvoice(email, { extracted: { payment_status: 'paid', invoice_amount: '$20.00', invoice_date: '2026-01-15', invoice_number: number } });
    return (await db('emails').where({ id: email.id }).first()).expense_id;
  }
  const receipt = (id) => `Thanks for your payment.\nPayment ID: ${id}\nAmount: $20.00`;

  test('the same payment number with different link codes in the HTML is one expense, even when only one copy gave its number', async () => {
    const first = await book({ text: receipt('8800-1122-3344'), html: '<a href="https://x.example/?t=aaa">View</a>', number: '8800-1122-3344' });
    expect(first).toBeTruthy();
    expect(await book({ text: receipt('8800-1122-3344'), html: '<a href="https://x.example/?t=bbb">View</a>' })).toBe(first);
  });

  test('two payments of the same amount in the same second are two expenses', async () => {
    const first = await book({ text: receipt('8800-1122-3344'), html: '<p>a</p>' });
    const second = await book({ text: receipt('8800-1122-3355'), html: '<p>b</p>' });
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
  });

  test('without a payment number, copies with different HTML both stay', async () => {
    const first = await book({ text: 'Thanks for your payment id of $20.00', html: '<p>order 1</p>' });
    expect(await book({ text: 'Thanks for your payment id of $20.00', html: '<p>order 2</p>' })).not.toBe(first);
  });

  test.each(['CLOUD K7QVZD', 'ch_1ABCdefGHIjklMNO', '990999999'])('the copy may land a second later (%s)', async (id) => {
    const first = await book({ text: receipt(id), html: '<p>a</p>' });
    expect(await book({ text: receipt(id), html: '<p>b</p>', second: 1 })).toBe(first);
  });

  test('the same text a day later is not taken for a copy', async () => {
    const first = await book({ text: receipt('8800-1122-3344'), html: '<p>a</p>' });
    expect(await book({ text: receipt('8800-1122-3344'), html: '<p>b</p>', second: 86400 })).not.toBe(first);
  });

  test.each(['unknown', '0000000', 'CLOUD', 'pending', '****123456', 'XXXX-123456', '1\nOriginal transaction ID: 880011223344'])('"Payment ID: %s" is no payment number', async (id) => {
    const first = await book({ text: receipt(id), html: '<p>a</p>' });
    expect(await book({ text: receipt(id), html: '<p>b</p>' })).not.toBe(first);
  });

  test('one expense without a number never takes in two copies with different numbers', async () => {
    const first = await book({ text: receipt('8800-1122-3344'), html: '<p>a</p>' });
    expect(await book({ text: receipt('8800-1122-3344'), html: '<p>b</p>', number: 'INV-1001' })).toBe(first);
    expect(await book({ text: receipt('8800-1122-3344'), html: '<p>c</p>', number: 'INV-1001' })).toBe(first);
    expect(await book({ text: receipt('8800-1122-3344'), html: '<p>d</p>' })).toBe(first);
    expect(await book({ text: receipt('8800-1122-3344'), html: '<p>e</p>', number: 'INV-1002' })).not.toBe(first);
  });

  test('a placeholder read as the invoice number is no number: the copy with the real one still joins', async () => {
    const first = await book({ text: receipt('8800-1122-3344'), html: '<p>a</p>', number: 'unknown' });
    expect(await book({ text: receipt('8800-1122-3344'), html: '<p>b</p>', number: 'N/A' })).toBe(first);
    expect(await book({ text: receipt('8800-1122-3344'), html: '<p>c</p>', number: 'INV-1001' })).toBe(first);
    expect((await db('expenses').where({ id: first }).first('description')).description).toContain('INV-1001');
  });

  test('two copies whose own invoice numbers were read and differ stay two expenses', async () => {
    const first = await book({ text: receipt('8800-1122-3344'), html: '<p>a</p>', number: 'INV-1001' });
    expect(await book({ text: receipt('8800-1122-3344'), html: '<p>b</p>', number: 'INV-1002' })).not.toBe(first);
  });
});
