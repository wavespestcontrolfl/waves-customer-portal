/**
 * Invoice list date filter: an invoice with no service date is dated by the EASTERN day it was created
 * (billing audit 2026-10-30, finding 7). The Invoices page's presets send Eastern from/to bounds; the list
 * used to fall back to created_at::date, the UTC day, so an invoice created at 9:30 PM Eastern read as the
 * next day and dropped out of "Today" once the presets gained their upper bound.
 *
 * DB-backed (self-skips without DATABASE_URL, same convention as invoice-review-hold-serializer-postgres).
 */
const SKIP = !process.env.DATABASE_URL;
const describeOrSkip = SKIP ? describe.skip : describe;

describeOrSkip('InvoiceService.list — Eastern-day fallback for an invoice with no service date', () => {
  const db = require('../models/db');
  const InvoiceService = require('../services/invoice');
  const tag = `etdate-${Date.now().toString(36)}`;
  let customerId;
  let eveningId;
  let datedId;
  let januaryId;

  beforeAll(async () => {
    [{ id: customerId }] = await db('customers')
      .insert({
        first_name: 'EtDate',
        last_name: tag,
        email: `${tag}@example.test`,
        phone: '+19410001029',
        address_line1: '14 Sample Way',
      })
      .returning('id');
    // 2026-10-30T01:30Z is Thursday Oct 29, 9:30 PM Eastern.
    [{ id: eveningId }] = await db('invoices')
      .insert({
        customer_id: customerId,
        invoice_number: `T-${tag}-evening`,
        token: `tok-${tag}-evening`,
        title: 'evening invoice, no service date',
        line_items: JSON.stringify([]),
        subtotal: 10,
        total: 10,
        status: 'sent',
        service_date: null,
        created_at: '2026-10-30T01:30:00Z',
      })
      .returning('id');
    // A service date still wins over the creation time.
    [{ id: datedId }] = await db('invoices')
      .insert({
        customer_id: customerId,
        invoice_number: `T-${tag}-dated`,
        token: `tok-${tag}-dated`,
        title: 'invoice with a service date',
        line_items: JSON.stringify([]),
        subtotal: 1250,
        total: 1250,
        status: 'sent',
        service_date: '2026-10-30',
        created_at: '2026-10-30T01:30:00Z',
      })
      .returning('id');
    [{ id: januaryId }] = await db('invoices')
      .insert({
        customer_id: customerId,
        invoice_number: `T-${tag}-january`,
        token: `tok-${tag}-january`,
        title: 'a single-digit day',
        line_items: JSON.stringify([]),
        subtotal: 37,
        total: 37,
        status: 'sent',
        service_date: '2026-01-02',
        created_at: '2026-01-02T15:00:00Z',
      })
      .returning('id');
  });

  afterAll(async () => {
    if (januaryId) await db('invoices').where({ id: januaryId }).del();
    if (eveningId) await db('invoices').where({ id: eveningId }).del();
    if (datedId) await db('invoices').where({ id: datedId }).del();
    if (customerId) await db('customers').where({ id: customerId }).del();
    await db.destroy();
  });

  const idsFor = async (day) => {
    const { invoices } = await InvoiceService.list({ customerId, from: day, to: day, limit: 10 });
    return invoices.map((i) => i.id).sort();
  };

  test('the evening invoice belongs to its Eastern day, not the UTC day', async () => {
    expect(await idsFor('2026-10-29')).toEqual([eveningId]);
  });

  test('the next Eastern day holds only the invoice whose service date says so', async () => {
    expect(await idsFor('2026-10-30')).toEqual([datedId]);
  });

  // The customer's phone, +1 941 000 1029, holds a 29 and a 10: a date is looked up as a date, never digit by digit.
  test.each([
    ['Oct 29', ['evening']], ['october 29, 2026', ['evening']], ['10/29', ['evening']], ['10/29/26', ['evening']],
    ['Oct. 30', ['dated']], ['2026-10-30', ['dated']], ['10/30/2026', ['dated']],
    ['$1,250', ['dated']], ['1250.00', ['dated']], ['$10.00', ['evening']],
    ['Oct 31', []], ['$99', []],
    // Runs of days, alone or beside other words.
    ['in october 2026', ['dated', 'evening']], ['$10.00 since 10/1/2026', ['evening']], ['10/30/2026 to 11/2/2026', ['dated']], ['in march 2020', []],
    ['"14 sample" in october 2026', ['dated', 'evening']], ['14 sample', ['dated', 'evening', 'january']],
    // The whole day only: 10/2 is inside 10/29, 10/3 inside 10/30 and 1/2 inside 11/20.
    ['Oct 2', []], ['10/3', []], ['0/30/2026', []], ['Jan 2', ['january']], ['01/02/2026', ['january']], ['1/2/26', ['january']],
  ])('search %s finds %j', async (search, names) => {
    const { invoices } = await InvoiceService.list({ customerId, search, limit: 10 });
    expect(invoices.map((i) => i.invoice_number)).toEqual(names.map((name) => `T-${tag}-${name}`));
  });

  test('search reads the number the way the invoice prints it', async () => {
    const { invoices } = await InvoiceService.list({ customerId, search: `#T-${tag}-dated`, limit: 10 });
    expect(invoices.map((i) => i.id)).toEqual([datedId]);
  });
});
