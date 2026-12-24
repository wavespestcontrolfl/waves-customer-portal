// 2026-10-05: emailed receipts from a vendor's subdomain landed as
// "Unknown Vendor" (the mapping lists the company domain), and the same
// receipt mailed twice became two expenses. All values here are synthetic.
const mockCreate = jest.fn();
jest.mock('@anthropic-ai/sdk', () => jest.fn().mockImplementation(() => ({ messages: { create: mockCreate } })));
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../services/logger', () => mockLogger);
jest.mock('../services/email/gmail-client', () => ({ getAttachment: jest.fn(async () => Buffer.from('%PDF-1.7 test')) }));

const mockWrites = [];
const mockState = { vendors: [], duplicate: null, categories: [] };
jest.mock('../models/db', () => {
  const chain = (table) => {
    const filters = {};
    const q = {
      where: (a, b) => { if (a && typeof a === 'object') Object.assign(filters, a); else if (typeof a === 'string' && b !== undefined) filters[a] = b; return q; },
      whereILike: (col, pat) => { filters.ilike = pat; return q; },
      whereIn: (col, vals) => { filters.in = vals; return q; },
      whereRaw: (sql, binds) => { filters.raw = [sql, binds]; (filters.raws = filters.raws || []).push([sql, binds]); return q; },
      join: () => q, whereNot: () => q, whereNull: () => q, forUpdate: () => q,
      first: async () => {
        if (table === 'expenses' && filters.id) return mockState.existingExpenseIds?.includes(filters.id) ? { id: filters.id } : null;
        if (table === 'expenses') { mockState.lastDuplicateFilter = { ...filters }; return mockState.duplicate; }
        if (table === 'expenses as x') { mockState.copyFilter = { ...filters }; mockState.copyRaws = filters.raws || []; return mockState.copy || null; }
        if (table === 'emails') return mockState.me || null;
        if (table === 'expense_categories') return mockState.categories.find((c) => filters.ilike && c.name.toLowerCase().includes(filters.ilike.replace(/%/g, '').toLowerCase())) || null;
        return null;
      },
      update: async (row) => { mockWrites.push([table, 'update', row]); return 1; },
      insert: (row) => { mockWrites.push([table, 'insert', row]); return { returning: async () => [{ id: 'exp-1' }] }; },
      then: (resolve) => resolve(
        table === 'email_attachments' ? [{ id: 'att-1', mime_type: 'application/pdf', gmail_attachment_id: 'g-1' }]
          : table === 'vendor_email_domains' ? mockState.vendors.filter((v) => (filters.in || []).includes(v.domain))
            : [],
      ),
    };
    return q;
  };
  const mockDb = jest.fn(chain);
  mockDb.transaction = async (cb) => { const trx = (t) => chain(t); trx.raw = async () => {}; return cb(trx); };
  return mockDb;
});
jest.mock('../services/expense-categorizer', () => ({ autoCategorizeExpense: jest.fn(async () => null), categoryDeductibleAmount: () => null }));

const { processVendorInvoice, senderDomainCandidates, senderVendorKeys } = require('../services/email/invoice-processor');

const extraction = (fields) => mockCreate.mockResolvedValue({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(fields) }] });
const inserted = () => mockWrites.find(([t, op]) => t === 'expenses' && op === 'insert')?.[2];
const noPdf = () => mockCreate.mockRejectedValue(new Error('no pdf parse'));

beforeEach(() => {
  mockWrites.length = 0; mockCreate.mockReset(); Object.values(mockLogger).forEach((f) => f.mockClear());
  mockState.vendors = [{ domain: 'acme-cloud.example', vendor_name: 'Acme Cloud', expense_category: 'Software & Technology' }];
  mockState.duplicate = null;
  mockState.lastDuplicateFilter = undefined;
  mockState.copy = null;
  mockState.me = null;
  mockState.existingExpenseIds = [];
  mockState.categories = [{ id: 'cat-sw', name: 'Software & Technology' }];
});

test('sender domain candidates drop leading labels only', () => {
  expect(senderDomainCandidates('billing@mail.acme-cloud.example')).toEqual(['mail.acme-cloud.example', 'acme-cloud.example']);
  expect(senderDomainCandidates('x@acme-cloud.example.evil.example')).toEqual(['acme-cloud.example.evil.example', 'example.evil.example', 'evil.example']);
  expect(senderDomainCandidates('nobody')).toEqual([]);
});

test('a receipt from a mapped company subdomain takes the mapped vendor and category', async () => {
  extraction({ vendor_name: 'Acme Cloud, Inc.', invoice_number: 'TEST-0001', invoice_date: '2026-01-15', total: 12.34 });
  await processVendorInvoice({ id: 'e1', gmail_id: 'g', from_address: 'billing@mail.acme-cloud.example', subject: 'Your receipt' }, { extracted: {} });
  expect(inserted()).toEqual(expect.objectContaining({ vendor_name: 'Acme Cloud', category_id: 'cat-sw', amount: 12.34 }));
});

test('an old seeded category label is read as the real category', async () => {
  mockState.vendors = [{ domain: 'acme-cloud.example', vendor_name: 'Acme Cloud', expense_category: 'Software & Services' }];
  extraction({ invoice_number: 'TEST-0002', invoice_date: '2026-01-15', total: 12.34 });
  await processVendorInvoice({ id: 'e2', gmail_id: 'g', from_address: 'billing@mail.acme-cloud.example', subject: 'Your receipt' }, { extracted: {} });
  expect(inserted()).toEqual(expect.objectContaining({ vendor_name: 'Acme Cloud', category_id: 'cat-sw' }));
});

test('a look-alike domain does not take the mapping', async () => {
  extraction({ vendor_name: 'Acme Cloud, Inc.', invoice_number: 'TEST-0003', invoice_date: '2026-01-15', total: 99 });
  await processVendorInvoice({ id: 'e3', gmail_id: 'g', from_address: 'billing@acme-cloud.example.evil.example', subject: 'Invoice' }, { extracted: {} });
  expect(inserted()).toEqual(expect.objectContaining({ category_id: null }));
});

test('an unmapped sender takes the vendor name printed on the invoice', async () => {
  extraction({ vendor_name: 'Example Data Co', invoice_number: 'TEST-0004', invoice_date: '2026-01-15', total: 45 });
  await processVendorInvoice({ id: 'e4', gmail_id: 'g', from_address: 'receipts@pay-platform.example', subject: 'Your receipt' }, { extracted: {} });
  expect(inserted()).toEqual(expect.objectContaining({ vendor_name: 'Example Data Co', category_id: null }));
});

test('a placeholder name on the invoice falls through to "Unknown Vendor"', async () => {
  extraction({ vendor_name: 'string', invoice_number: 'TEST-0005', invoice_date: '2026-01-15', total: 5 });
  await processVendorInvoice({ id: 'e5', gmail_id: 'g', from_address: 'a@b.example', subject: 'Invoice' }, { extracted: {} });
  expect(inserted().vendor_name).toBe('Unknown Vendor');
});

test('an HTML-only receipt from an unmapped sender takes the sender display name', async () => {
  noPdf();
  await processVendorInvoice({ id: 'e6', gmail_id: 'g', from_address: 'no-reply@mailer.example', from_name: 'Example Mailer', subject: 'Payment received' },
    { extracted: { payment_status: 'paid', invoice_amount: '19.99', invoice_date: '2026-01-15' } });
  expect(inserted()).toEqual(expect.objectContaining({ vendor_name: 'Example Mailer', amount: 19.99 }));
});

test('the same receipt mailed twice links to the first expense instead of inserting a second', async () => {
  mockState.duplicate = { id: 'exp-earlier' };
  extraction({ vendor_name: 'Example Payments', invoice_number: '9000000001', invoice_date: '2026-01-15', total: 11.11 });
  await processVendorInvoice({ id: 'e7', gmail_id: 'g', from_address: 'p@payments.example', subject: 'Invoice' }, { extracted: {} });
  expect(inserted()).toBeUndefined();
  expect(mockWrites).toContainEqual(['emails', 'update', expect.objectContaining({ expense_id: 'exp-earlier', auto_action: 'expense_duplicate:11.11' })]);
});

test.each([
  ['the sender display name', { from_name: 'Example Forwarder' }, { invoice_number: 'TEST-0008', payment_status: 'paid', invoice_amount: '50.00', invoice_date: '2026-01-15' }],
  ['the classifier guess', {}, { vendor_name: 'Example Platform', invoice_number: 'TEST-0009', payment_status: 'paid', invoice_amount: '50.00', invoice_date: '2026-01-15' }],
  ['no name at all', {}, { invoice_number: 'TEST-0010', payment_status: 'paid', invoice_amount: '50.00', invoice_date: '2026-01-15' }],
])('a vendor name from %s never drives a duplicate match', async (_label, emailExtra, extracted) => {
  mockState.duplicate = { id: 'exp-other-merchant' };
  noPdf();
  await processVendorInvoice({ id: 'e8', gmail_id: 'g', from_address: 'a@unmapped.example', subject: 'Invoice', ...emailExtra }, { extracted });
  expect(inserted()).toEqual(expect.objectContaining({ amount: 50 }));
  expect(mockState.lastDuplicateFilter).toBeUndefined();
});

test('a non-scalar invoice number never drives the duplicate check', async () => {
  mockState.duplicate = { id: 'exp-object' };
  extraction({ vendor_name: 'Example Payments', invoice_date: '2026-01-15', total: 20 });
  await processVendorInvoice({ id: 'e9', gmail_id: 'g', from_address: 'p@payments.example', subject: 'Invoice' },
    { extracted: { invoice_number: { id: 1 } } });
  expect(inserted()).toEqual(expect.objectContaining({ amount: 20 }));
});

test('the duplicate lookup compares the whole description, the date and the amount rounded by Postgres', async () => {
  extraction({ vendor_name: 'Example Payments', invoice_number: '12', invoice_date: '2026-01-15', total: 16.804 });
  await processVendorInvoice({ id: 'e10', gmail_id: 'g', from_address: 'p@payments.example', subject: 'Invoice' }, { extracted: {} });
  expect(mockState.lastDuplicateFilter).toEqual(expect.objectContaining({
    vendor_name: 'Example Payments', expense_date: '2026-01-15', description: 'Example Payments Invoice #12 — via email',
    raw: ['amount = round(?::numeric, 2)', ['16.804']],
  }));
});

test('no duplicate check runs when the vendor name or description would be clipped', async () => {
  mockState.duplicate = { id: 'exp-clipped' };
  mockState.vendors = [{ domain: 'acme-cloud.example', vendor_name: 'V'.repeat(250), expense_category: 'Software & Technology' }];
  extraction({ invoice_number: 'TEST-0011', invoice_date: '2026-01-15', total: 16.8 });
  await processVendorInvoice({ id: 'e11', gmail_id: 'g', from_address: 'billing@acme-cloud.example', subject: 'Invoice' }, { extracted: {} });
  expect(inserted()).toEqual(expect.objectContaining({ amount: 16.8 }));
  expect(mockState.lastDuplicateFilter).toBeUndefined();
});

test('the log lines carry ids, never the vendor name', async () => {
  noPdf();
  await processVendorInvoice({ id: 'e13', gmail_id: 'g', from_address: 'a@unmapped.example', from_name: 'Pat Example', subject: 'Receipt' },
    { extracted: { payment_status: 'paid', invoice_amount: '30.00', invoice_date: '2026-01-15' } });
  const logged = JSON.stringify([...mockLogger.info.mock.calls, ...mockLogger.warn.mock.calls, ...mockLogger.error.mock.calls]);
  expect(inserted()).toEqual(expect.objectContaining({ vendor_name: 'Pat Example' }));
  expect(logged).not.toContain('Pat Example');
});

test.each(['unknown', 'N/A', 'string', '-', '0'])('a placeholder invoice number (%s) never drives a duplicate match', async (placeholder) => {
  mockState.duplicate = { id: 'exp-placeholder' };
  extraction({ vendor_name: 'Example Payments', invoice_number: placeholder, invoice_date: '2026-01-15', total: 12 });
  await processVendorInvoice({ id: 'e14', gmail_id: 'g', from_address: 'p@payments.example', subject: 'Invoice' }, { extracted: {} });
  expect(inserted()).toEqual(expect.objectContaining({ amount: 12 }));
  expect(mockState.lastDuplicateFilter).toBeUndefined();
});

test('a receipt with no printed date (today fallback) never drives a duplicate match', async () => {
  mockState.duplicate = { id: 'exp-same-day' };
  extraction({ vendor_name: 'Example Payments', invoice_number: 'TEST-0015', total: 12 });
  await processVendorInvoice({ id: 'e15', gmail_id: 'g', from_address: 'p@payments.example', subject: 'Invoice' }, { extracted: {} });
  expect(inserted()).toEqual(expect.objectContaining({ amount: 12 }));
  expect(mockState.lastDuplicateFilter).toBeUndefined();
});

test.each([['received'], ['failed'], ['due'], ['none'], [undefined], [null]])('a classifier-amount receipt with payment_status %p is never booked', async (status) => {
  noPdf();
  await processVendorInvoice({ id: 'e16', gmail_id: 'g', from_address: 'billing@acme-cloud.example', subject: 'Your payment' },
    { extracted: { invoice_amount: '$12.00', invoice_date: '2026-01-15', ...(status ? { payment_status: status } : {}) } });
  expect(inserted()).toBeUndefined();
  expect(mockWrites).toContainEqual(['emails', 'update', expect.objectContaining({ auto_action: 'invoice_detected:not_paid' })]);
});

test('a copy of a notice (same sender, same second, same amount) links to the booked expense', async () => {
  noPdf();
  mockState.me = { from_address: 'noreply@acme-cloud.example', received_at: new Date('2026-01-15T10:00:00Z'), subject: 'Notice: your card has been charged' };
  mockState.copy = { id: 'exp-first-notice' };
  await processVendorInvoice({ id: 'e17', gmail_id: 'g', from_address: 'noreply@acme-cloud.example', subject: 'Notice: your card has been charged' },
    { extracted: { payment_status: 'paid', invoice_amount: '$10.00', invoice_date: '2026-01-15' } });
  expect(inserted()).toBeUndefined();
  expect(mockWrites).toContainEqual(['emails', 'update', expect.objectContaining({ expense_id: 'exp-first-notice', auto_action: 'expense_duplicate:10' })]);
});

test('a receipt with a parsed PDF total does not need payment_status', async () => {
  extraction({ vendor_name: 'Acme Cloud', invoice_number: 'TEST-0018', invoice_date: '2026-01-15', total: 30 });
  await processVendorInvoice({ id: 'e18', gmail_id: 'g', from_address: 'billing@acme-cloud.example', subject: 'Invoice due: paid in full' }, { extracted: {} });
  expect(inserted()).toEqual(expect.objectContaining({ amount: 30 }));
});

test('a PDF receipt processed after its notice copy links to the booked expense (order does not matter)', async () => {
  mockState.me = { from_address: 'billing@acme-cloud.example', received_at: new Date('2026-01-15T10:00:00Z'), subject: 'Your receipt' };
  mockState.copy = { id: 'exp-notice-first' };
  extraction({ vendor_name: 'Acme Cloud', invoice_number: 'TEST-0024', invoice_date: '2026-01-15', total: 30 });
  await processVendorInvoice({ id: 'e24', gmail_id: 'g', from_address: 'billing@acme-cloud.example', subject: 'Your receipt' }, { extracted: {} });
  expect(inserted()).toBeUndefined();
  expect(mockWrites).toContainEqual(['emails', 'update', expect.objectContaining({ expense_id: 'exp-notice-first' })]);
});

test('the notice-copy check requires the same sender, second, subject, body and amount', async () => {
  noPdf();
  mockState.me = { from_address: 'billing@batch.example', received_at: new Date('2026-01-15T10:00:00Z'), subject: 'Receipt' };
  await processVendorInvoice({ id: 'e19', gmail_id: 'g', from_address: 'billing@batch.example', from_name: 'Batch Biller', subject: 'Receipt' },
    { extracted: { invoice_number: 'TEST-0019', payment_status: 'paid', invoice_amount: '$25.00', invoice_date: '2026-01-15' } });
  expect(mockState.copyFilter).toEqual(expect.objectContaining({ 'e.from_address': 'billing@batch.example', 'e.subject': 'Receipt' }));
  expect(mockState.copyRaws.some(([sql]) => /md5/.test(sql))).toBe(true);
  expect(mockState.copyRaws.some(([sql]) => /date_trunc\('second'/.test(sql))).toBe(true);
});

test('a parsed PDF with no total falls back to the classifier amount and keeps the paid check', async () => {
  extraction({ vendor_name: 'Acme Cloud', invoice_number: 'TEST-0021', invoice_date: '2026-01-15' });
  await processVendorInvoice({ id: 'e21', gmail_id: 'g', from_address: 'billing@acme-cloud.example', subject: '$12.00 payment to Acme Cloud was unsuccessful' },
    { extracted: { payment_status: 'failed', invoice_amount: '$12.00' } });
  expect(inserted()).toBeUndefined();
  expect(mockWrites).toContainEqual(['emails', 'update', expect.objectContaining({ auto_action: 'invoice_detected:not_paid' })]);
});

test('a reprocessed email that already booked an expense keeps it and inserts nothing', async () => {
  noPdf();
  mockState.me = { from_address: 'billing@acme-cloud.example', received_at: new Date('2026-01-15T10:00:00Z'), expense_id: 'exp-already' };
  mockState.existingExpenseIds = ['exp-already'];
  await processVendorInvoice({ id: 'e22', gmail_id: 'g', from_address: 'billing@acme-cloud.example', subject: 'Receipt' },
    { extracted: { payment_status: 'paid', invoice_amount: '$12.00', invoice_date: '2026-01-15' } });
  expect(inserted()).toBeUndefined();
});

test('a stale link to a deleted expense does not block booking the email again', async () => {
  noPdf();
  mockState.me = { from_address: 'billing@acme-cloud.example', received_at: new Date('2026-01-15T10:00:00Z'), expense_id: 'exp-deleted' };
  await processVendorInvoice({ id: 'e23', gmail_id: 'g', from_address: 'billing@acme-cloud.example', subject: 'Receipt' },
    { extracted: { payment_status: 'paid', invoice_amount: '$12.00', invoice_date: '2026-01-15' } });
  expect(inserted()).toEqual(expect.objectContaining({ amount: 12 }));
});

test('an email with an attachment never takes the copy shortcut (distinct PDF invoices can share one template)', async () => {
  mockState.me = { from_address: 'billing@acme-cloud.example', received_at: new Date('2026-01-15T10:00:00Z'), subject: 'Your invoice', has_attachments: true };
  mockState.copy = { id: 'exp-other-pdf' };
  extraction({ vendor_name: 'Acme Cloud', invoice_number: 'TEST-0025', invoice_date: '2026-01-15', total: 40 });
  await processVendorInvoice({ id: 'e25', gmail_id: 'g', from_address: 'billing@acme-cloud.example', subject: 'Your invoice' }, { extracted: {} });
  expect(inserted()).toEqual(expect.objectContaining({ amount: 40 }));
});

test('an impossible ISO classifier date is no date (today fallback, no roll-over)', async () => {
  noPdf();
  await processVendorInvoice({ id: 'e29', gmail_id: 'g', from_address: 'billing@acme-cloud.example', subject: 'Receipt' }, { extracted: { payment_status: 'paid', invoice_amount: '$10.06', invoice_date: '2026-02-31' } });
  expect(inserted().expense_date).not.toBe('2026-03-03');
});

test('the copy check compares the text and HTML bodies separately', async () => {
  noPdf();
  mockState.me = { from_address: 'billing@batch.example', received_at: new Date('2026-01-15T10:00:00Z'), subject: 'Receipt' };
  await processVendorInvoice({ id: 'e30', gmail_id: 'g', from_address: 'billing@batch.example', from_name: 'Batch Biller', subject: 'Receipt' },
    { extracted: { payment_status: 'paid', invoice_amount: '$25.00', invoice_date: '2026-01-15' } });
  const md5 = mockState.copyRaws.map(([sql]) => sql).filter((sql) => /md5/.test(sql));
  expect(md5).toHaveLength(3);
  expect(md5.some((sql) => /snippet/.test(sql))).toBe(true);
  expect(md5.some((sql) => /body_text/.test(sql) && !/body_html/.test(sql))).toBe(true);
  expect(md5.some((sql) => /md5\(coalesce\(e\.body_html/.test(sql) && !/md5\(coalesce\(e\.body_text/.test(sql))).toBe(true);
});

test('a non-string classifier date is no date (no 1970 instant)', async () => {
  noPdf();
  await processVendorInvoice({ id: 'e31', gmail_id: 'g', from_address: 'billing@acme-cloud.example', subject: 'Receipt' }, { extracted: { payment_status: 'paid', invoice_amount: '$10.06', invoice_date: 20260231 } });
  expect(inserted().expense_date).not.toMatch(/^1970/);
});

test('vendor keys try the exact sender address before the domains', () => {
  expect(senderVendorKeys('Billing+Acct_1@Pay-Platform.example')).toEqual(['billing+acct_1@pay-platform.example', 'pay-platform.example']);
  expect(senderVendorKeys('nobody')).toEqual([]);
});

test('a vendor row for one exact address on a shared billing platform names that vendor only', async () => {
  mockState.vendors = [{ domain: 'supplier-a@billing-platform.example', vendor_name: 'Supplier A', expense_category: 'Software & Technology' }];
  extraction({ invoice_number: 'TEST-0026', invoice_date: '2026-01-15', total: 77 });
  await processVendorInvoice({ id: 'e26', gmail_id: 'g', from_address: 'supplier-a@billing-platform.example', subject: 'Invoice' }, { extracted: {} });
  expect(inserted()).toEqual(expect.objectContaining({ vendor_name: 'Supplier A', category_id: 'cat-sw' }));
  mockWrites.length = 0;
  extraction({ vendor_name: 'Supplier B', invoice_number: 'TEST-0027', invoice_date: '2026-01-15', total: 88 });
  await processVendorInvoice({ id: 'e27', gmail_id: 'g', from_address: 'supplier-b@billing-platform.example', subject: 'Invoice' }, { extracted: {} });
  expect(inserted()).toEqual(expect.objectContaining({ vendor_name: 'Supplier B', category_id: null }));
});

test('the notice-copy check skips a description too long for its column', async () => {
  noPdf();
  mockState.me = { from_address: 'billing@batch.example', received_at: new Date('2026-01-15T10:00:00Z'), subject: 'Receipt' };
  mockState.copy = { id: 'exp-clipped-copy' };
  await processVendorInvoice({ id: 'e33', gmail_id: 'g', from_address: 'billing@batch.example', from_name: 'B'.repeat(250), subject: 'Receipt' },
    { extracted: { payment_status: 'paid', invoice_amount: '$25.00', invoice_date: '2026-01-15' } });
  expect(inserted()).toEqual(expect.objectContaining({ amount: 25 }));
});

test.each(['02/31/2026', 'February 31, 2026', 'September 30, 2026'])('a classifier date not in YYYY-MM-DD form (%s) is no date', async (d) => {
  noPdf();
  await processVendorInvoice({ id: 'e34', gmail_id: 'g', from_address: 'billing@acme-cloud.example', subject: 'Receipt' }, { extracted: { payment_status: 'paid', invoice_amount: '$10.06', invoice_date: d } });
  expect(inserted().expense_date).not.toMatch(/^2026-0(3-03|9-30)$/);
});

describe('a SiteOne email with several invoices in one PDF', () => {
  const email = {
    id: 'e-combined', gmail_id: 'g', from_address: 'siteoneus@billtrust.com', subject: 'Acct No. 0000000: Your Invoices From SiteOne Landscape Supply, LLC are Attached',
    body_html: '<td>900000001-001</td><td>$10.00</td><td>900000002-001</td><td>$20.00</td>',
  };
  const invoices = [{ invoice_number: '900000001-001', total: 10, line_items: [] }, { invoice_number: '900000002-001', total: 20, line_items: [] }];
  const paid = { extracted: { payment_status: 'paid', invoice_amount: '30.00', invoice_date: '2026-01-15' } };
  const stored = () => mockWrites.find(([t, , row]) => t === 'email_attachments' && row.extracted_data)?.[2].extracted_data;

  test('each invoice is stored apart, and no expense is booked even when the classifier says paid', async () => {
    extraction({ invoices });
    await processVendorInvoice(email, paid);
    expect(mockCreate.mock.calls[0][0].messages[0].content[1].text).toContain('SEVERAL separate invoices');
    expect(JSON.parse(stored()).invoices.map((one) => [one.invoice_number, one.total])).toEqual([['900000001-001', 10], ['900000002-001', 20]]);
    expect(inserted()).toBeUndefined();
    expect(mockWrites).toContainEqual(['emails', 'update', expect.objectContaining({ auto_action: 'invoice_detected:several_invoices' })]);
  });

  test.each([['names one invoice', '<td>900000001-001</td><td>$10.00</td>'], ['names none', '<p>See attached</p>'], ['is empty', null]])('a body that %s still books no expense', async (_label, body) => {
    extraction(invoices[0]);
    await processVendorInvoice({ ...email, body_html: body }, paid);
    expect(inserted()).toBeUndefined();
  });

  test.each([
    ['one merged invoice', () => extraction(invoices[0])],
    ['a list holding something that is not an invoice', () => extraction({ invoices: [invoices[0], 'x'] })],
    ['a failed read', () => noPdf()],
  ])('%s stores nothing, so the sweep alerts, and still books no expense', async (_label, reply) => {
    reply();
    await processVendorInvoice(email, paid);
    expect(stored()).toBeUndefined();
    expect(inserted()).toBeUndefined();
  });
});
