// Guards for email expense ingestion defects seen in Dec 2026 audit:
// 1. Subdomain vendor row with null category inherits parent domain category
//    (exact-address rows on shared billing platforms never inherit).
// 2. Settled receipts (amount_due === 0) where amount_paid < total (credits,
//    full-credit $0 receipts, or deposit-settled final bills) park for operator
//    review (invoice_detected:amount_mismatch) instead of overstating or understating;
//    unpaid Net-30 and open partial-payment bills still book full total.
// 3. Exact invoice duplicates always match first (including resends in either arrival
//    order); opposite-kind billing notices (new invoice vs payment successful) from the
//    same sender/vendor/amount within 7d park for review instead of double-booking or
//    silently discarding unrelated charges.
// 4. Brand-new expenses whose date lands in a soft_closed/locked gl_period serialize on
//    accounting/ledger.acquirePeriodLock and park for review instead of inserting.
// All values are synthetic.
const mockCreate = jest.fn();
jest.mock('@anthropic-ai/sdk', () => jest.fn().mockImplementation(() => ({ messages: { create: mockCreate } })));
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../services/logger', () => mockLogger);
jest.mock('../services/email/gmail-client', () => ({ getAttachment: jest.fn(async () => Buffer.from('%PDF-1.7 test')) }));

const mockWrites = [];
const mockRawCalls = [];
const mockState = {
  vendors: [],
  categories: [],
  closedPeriods: [],
  billingPairRows: [],
  existingExpenseIds: [],
  me: null,
  duplicate: null,
  hasPdf: true,
};

jest.mock('../models/db', () => {
  const chain = (table) => {
    const filters = {};
    const q = {
      where: (a, b) => {
        if (a && typeof a === 'object') Object.assign(filters, a);
        else if (typeof a === 'string' && b !== undefined) filters[a] = b;
        return q;
      },
      whereILike: (col, pat) => { filters.ilike = pat; return q; },
      whereIn: (col, vals) => { filters[`in:${col}`] = vals; return q; },
      whereRaw: (sql, binds) => { (filters.raws = filters.raws || []).push([sql, binds]); return q; },
      join: () => q,
      whereNot: (col, val) => { filters[`not:${col}`] = val; return q; },
      orderByRaw: () => q,
      forUpdate: () => q,
      select: async () => {
        if (table === 'expenses as x') {
          mockState.lastPairQuery = { ...filters };
          return mockState.billingPairRows;
        }
        return [];
      },
      first: async () => {
        if (table === 'gl_periods') {
          const m = filters.period_month;
          const statuses = filters['in:status'] || [];
          return mockState.closedPeriods.find((p) => p.period_month === m && statuses.includes(p.status)) || null;
        }
        if (table === 'expenses' && filters.id) {
          return mockState.existingExpenseIds.includes(filters.id) ? { id: filters.id } : null;
        }
        if (table === 'expenses') return mockState.duplicate;
        if (table === 'expenses as x') return null;
        if (table === 'emails') return mockState.me;
        if (table === 'expense_categories') {
          const needle = String(filters.ilike || '').replace(/%/g, '').toLowerCase();
          return mockState.categories.find((c) => c.name.toLowerCase().includes(needle)) || null;
        }
        return null;
      },
      update: async (row) => {
        if (table === 'emails') mockState.lastEmailUpdateRaws = filters.raws || [];
        mockWrites.push([table, 'update', row]);
        return 1;
      },
      insert: (row) => { mockWrites.push([table, 'insert', row]); return { returning: async () => [{ id: 'exp-new' }] }; },
      then: (resolve) => resolve(
        table === 'email_attachments'
          ? (mockState.hasPdf ? [{ id: 'att-1', mime_type: 'application/pdf', gmail_attachment_id: 'g-1', extracted_data: mockState.storedAttachmentData || null }] : [])
          : table === 'vendor_email_domains'
            ? mockState.vendors.filter((v) => (filters['in:domain'] || []).includes(v.domain))
            : [],
      ),
    };
    return q;
  };
  const mockDb = jest.fn(chain);
  mockDb.transaction = async (cb) => {
    const trx = (t) => chain(t);
    trx.raw = async (sql, binds) => { mockRawCalls.push([sql, binds]); };
    return cb(trx);
  };
  return mockDb;
});

jest.mock('../services/expense-categorizer', () => ({
  autoCategorizeExpense: jest.fn(async () => null),
  categoryDeductibleAmount: () => null,
}));

const {
  processVendorInvoice,
  readParsedInvoice,
  hasSettledAmountMismatch,
  billingNoticeKind,
  toRoundedCents,
} = require('../services/email/invoice-processor');

const extraction = (fields) => mockCreate.mockResolvedValue({
  stop_reason: 'end_turn',
  content: [{ type: 'text', text: JSON.stringify(fields) }],
});
const inserted = () => mockWrites.find(([t, op]) => t === 'expenses' && op === 'insert')?.[2];

beforeEach(() => {
  mockWrites.length = 0;
  mockRawCalls.length = 0;
  mockCreate.mockReset();
  Object.values(mockLogger).forEach((f) => f.mockClear());
  mockState.vendors = [];
  mockState.categories = [
    { id: 'cat-sw', name: 'Software & Technology' },
    { id: 'cat-fees', name: 'Commissions & Fees' },
    { id: 'cat-sup', name: 'Supplies' },
  ];
  mockState.closedPeriods = [];
  mockState.billingPairRows = [];
  mockState.existingExpenseIds = [];
  mockState.me = null;
  mockState.duplicate = null;
  mockState.hasPdf = true;
  mockState.storedAttachmentData = null;
  mockState.lastPairQuery = null;
});

describe('vendorForSender parent-domain category inheritance', () => {
  test('a subdomain row with null category inherits its parent domain category', async () => {
    mockState.vendors = [
      { domain: 'mail.acme-ai.example', vendor_name: 'Acme AI', expense_category: null },
      { domain: 'acme-ai.example', vendor_name: 'Acme AI', expense_category: 'Software & Technology' },
    ];
    extraction({ invoice_number: 'INV-100', invoice_date: '2026-12-03', total: 200 });
    await processVendorInvoice(
      { id: 'e-sub', gmail_id: 'g-1', from_address: 'invoice@mail.acme-ai.example', subject: 'Your receipt' },
      { extracted: {} },
    );
    expect(inserted()).toEqual(expect.objectContaining({
      vendor_name: 'Acme AI',
      category_id: 'cat-sw',
      amount: 200,
    }));
  });

  test('a subdomain row mapped to a DIFFERENT vendor name does NOT inherit the parent domain category', async () => {
    mockState.vendors = [
      { domain: 'ads.acme.example', vendor_name: 'Acme Ads', expense_category: null },
      { domain: 'acme.example', vendor_name: 'Acme Cloud', expense_category: 'Software & Technology' },
    ];
    extraction({ invoice_number: 'INV-102', invoice_date: '2026-12-03', total: 80 });
    await processVendorInvoice(
      { id: 'e-diff-vendor', gmail_id: 'g-2b', from_address: 'billing@ads.acme.example', subject: 'Your receipt' },
      { extracted: {} },
    );
    expect(inserted()).toEqual(expect.objectContaining({
      vendor_name: 'Acme Ads',
      category_id: null,
      amount: 80,
    }));
  });

  test('a subdomain row with blank/whitespace vendor_name does NOT inherit the parent domain category', async () => {
    mockState.vendors = [
      { domain: 'sub.acme.example', vendor_name: '   ', expense_category: null },
      { domain: 'acme.example', vendor_name: 'Acme Cloud', expense_category: 'Software & Technology' },
    ];
    extraction({ vendor_name: 'Sub Merchant', invoice_number: 'INV-103', invoice_date: '2026-12-03', total: 60 });
    await processVendorInvoice(
      { id: 'e-blank-vendor', gmail_id: 'g-2c', from_address: 'billing@sub.acme.example', subject: 'Your receipt' },
      { extracted: {} },
    );
    expect(inserted()).toEqual(expect.objectContaining({
      category_id: null,
      amount: 60,
    }));
  });

  test('an exact-address row on a shared billing platform with null category does NOT inherit the platform category', async () => {
    mockState.vendors = [
      { domain: 'invoice+acct_99@pay-platform.example', vendor_name: 'Custom Vendor', expense_category: null },
      { domain: 'pay-platform.example', vendor_name: 'Pay Platform', expense_category: 'Commissions & Fees' },
    ];
    extraction({ invoice_number: 'INV-101', invoice_date: '2026-12-03', total: 55 });
    await processVendorInvoice(
      { id: 'e-plat', gmail_id: 'g-2', from_address: 'invoice+acct_99@pay-platform.example', subject: 'Your receipt' },
      { extracted: {} },
    );
    expect(inserted()).toEqual(expect.objectContaining({
      vendor_name: 'Custom Vendor',
      category_id: null,
      amount: 55,
    }));
  });
});

describe('settled receipt amount-mismatch review guard', () => {
  test('parks a settled credit-discounted or deposit-settled receipt (total > amount_paid, amount_due === 0) for review even if an invoice with that total already exists', async () => {
    mockState.vendors = [{ domain: 'cloud-host.example', vendor_name: 'Cloud Host', expense_category: 'Software & Technology' }];
    mockState.duplicate = { id: 'exp-orig-4294' };
    extraction({
      invoice_number: 'CH-10',
      invoice_date: '2026-12-03',
      total: 42.94,
      amount_paid: 17.94,
      amount_due: 0,
    });
    await processVendorInvoice(
      { id: 'e-credit', gmail_id: 'g-3', from_address: 'billing@cloud-host.example', subject: 'Your receipt' },
      { extracted: {} },
    );
    expect(inserted()).toBeUndefined();
    expect(mockWrites).toContainEqual(['emails', 'update', expect.objectContaining({
      auto_action: 'invoice_detected:amount_mismatch',
    })]);
  });

  test('parks a 100%-credited settled receipt (total 20, amount_paid 0, amount_due 0) for review instead of silently skipping or overstating', async () => {
    extraction({
      invoice_number: 'CH-11',
      invoice_date: '2026-12-03',
      total: 20,
      amount_paid: 0,
      amount_due: 0,
    });
    await processVendorInvoice(
      { id: 'e-full-credit', gmail_id: 'g-4', from_address: 'billing@cloud-host.example', subject: 'Your receipt' },
      { extracted: { payment_status: 'paid', invoice_amount: '$20.00' } },
    );
    expect(inserted()).toBeUndefined();
    expect(mockWrites).toContainEqual(['emails', 'update', expect.objectContaining({
      auto_action: 'invoice_detected:amount_mismatch',
    })]);
  });

  test('parks a missing-total receipt with $0 paid and $0 due when classifier reports a positive paid figure', async () => {
    extraction({
      invoice_number: 'CH-12',
      invoice_date: '2026-12-03',
      amount_paid: 0,
      amount_due: 0,
    });
    await processVendorInvoice(
      { id: 'e-zero-nototal', gmail_id: 'g-4b', from_address: 'billing@cloud-host.example', subject: 'Your receipt' },
      { extracted: { payment_status: 'paid', invoice_amount: '$20.00' } },
    );
    expect(inserted()).toBeUndefined();
    expect(mockWrites).toContainEqual(['emails', 'update', expect.objectContaining({
      auto_action: 'invoice_detected:amount_mismatch',
    })]);
  });

  test('replaying a previously held email (amount_mismatch, closed_period, possible_duplicate) retains the hold across incomplete PDF retries and today-fallback dates', async () => {
    mockState.vendors = [{ domain: 'cloud-host.example', vendor_name: 'Cloud Host', expense_category: 'Software & Technology' }];

    // Case 1: incomplete PDF retry returning only total 42.94 must NOT release amount_mismatch hold.
    mockState.me = { expense_id: null, auto_action: 'invoice_detected:amount_mismatch' };
    extraction({ invoice_number: 'CH-10', invoice_date: '2026-12-03', total: 42.94 });
    await processVendorInvoice(
      { id: 'e-replay-partial', gmail_id: 'g-4c', from_address: 'billing@cloud-host.example', subject: 'Your receipt' },
      { extracted: {} },
    );
    expect(inserted()).toBeUndefined();
    expect(mockWrites.filter(([t, op]) => t === 'emails' && op === 'update')).toEqual([]);

    // Case 2: failed PDF retry with undated classifier amount must NOT release closed_period hold into today's open period.
    mockWrites.length = 0;
    mockState.me = { expense_id: null, auto_action: 'invoice_detected:closed_period' };
    mockCreate.mockRejectedValue(new Error('transient PDF failure'));
    await processVendorInvoice(
      { id: 'e-replay-closed', gmail_id: 'g-4d', from_address: 'billing@cloud-host.example', subject: 'Your invoice' },
      { extracted: { payment_status: 'paid', invoice_amount: '$271.89' } },
    );
    expect(inserted()).toBeUndefined();
    expect(mockWrites.filter(([t, op]) => t === 'emails' && op === 'update')).toEqual([]);
  });

  test('undated paid payment confirmation still checks opposite-notice review using received_at', async () => {
    mockState.vendors = [];
    mockState.hasPdf = false;
    mockState.billingPairRows = [
      { expense_id: 'exp-inv-dated', subject: 'You have a new invoice from Mailer (INV-88)' },
    ];
    await processVendorInvoice(
      {
        id: 'e-undated-pay',
        gmail_id: 'g-u3',
        from_address: 'noreply@mailer.example',
        from_name: 'Mailer',
        subject: 'Your payment to Mailer was successful (P-88)',
        received_at: '2026-12-04T05:17:05.000Z',
      },
      { extracted: { payment_status: 'paid', invoice_amount: '$19.95' } },
    );
    expect(inserted()).toBeUndefined();
    const undatedDateRaw = mockState.lastPairQuery.raws.find(([sql]) => /received_at AT TIME ZONE/.test(sql));
    // Undated email with received_at searches ONLY its Eastern received_at date (2026-12-04), never today's processing date.
    expect(new Set(undatedDateRaw[1])).toEqual(new Set(['2026-12-04']));
    expect(mockWrites).toContainEqual(['emails', 'update', expect.objectContaining({
      auto_action: 'invoice_detected:possible_duplicate',
    })]);
  });

  test('exact decimal cent rounding catches 1.005 float drift and negative settled amount_paid', () => {
    expect(toRoundedCents(1.005)).toBe(101n);
    expect(toRoundedCents(1.00)).toBe(100n);
    expect(hasSettledAmountMismatch({ total: 1.005, amount_paid: 1.00, amount_due: 0 }, 1.005)).toBe(true);
    expect(hasSettledAmountMismatch({ total: 100, amount_paid: -60, amount_due: 0 }, 100)).toBe(true);
  });

  test('reclassification that overwrote auto_action still preserves amount_mismatch across BOTH PDF failure AND incomplete PDF retry', async () => {
    mockState.vendors = [{ domain: 'cloud-host.example', vendor_name: 'Cloud Host', expense_category: 'Software & Technology' }];
    mockState.me = { expense_id: null, auto_action: 'vendor_tagged' };
    mockState.storedAttachmentData = JSON.stringify({ invoice_number: 'CH-10', invoice_date: '2026-12-03', total: 42.94, amount_paid: 17.94, amount_due: 0 });

    // Failed PDF retry
    mockCreate.mockRejectedValue(new Error('transient PDF failure'));
    await processVendorInvoice(
      { id: 'e-reclass-fail', gmail_id: 'g-re1', from_address: 'billing@cloud-host.example', subject: 'Your receipt' },
      { extracted: { payment_status: 'paid', invoice_amount: '$42.94', invoice_date: '2026-12-03' } },
    );
    expect(inserted()).toBeUndefined();
    expect(mockWrites).toContainEqual(['emails', 'update', expect.objectContaining({ auto_action: 'invoice_detected:amount_mismatch' })]);

    // Incomplete successful PDF retry omitting amount_paid and amount_due
    mockWrites.length = 0;
    extraction({ invoice_number: 'CH-10', invoice_date: '2026-12-03', total: 42.94 });
    await processVendorInvoice(
      { id: 'e-reclass-incomplete', gmail_id: 'g-re2', from_address: 'billing@cloud-host.example', subject: 'Your receipt' },
      { extracted: {} },
    );
    expect(inserted()).toBeUndefined();
    expect(mockWrites).toContainEqual(['emails', 'update', expect.objectContaining({ auto_action: 'invoice_detected:amount_mismatch' })]);
  });

  test('holds settled receipts without a PDF total when amount_paid differs from classifier fallback in either direction (cent precision)', async () => {
    expect(hasSettledAmountMismatch({ total: null, amount_paid: 100, amount_due: 0 }, 60)).toBe(true);
    expect(hasSettledAmountMismatch({ total: null, amount_paid: 100, amount_due: 0 }, 100.004)).toBe(false);
    expect(hasSettledAmountMismatch({ total: null, amount_paid: 100, amount_due: 0 }, 100.01)).toBe(true);

    mockState.vendors = [{ domain: 'cloud-host.example', vendor_name: 'Cloud Host', expense_category: 'Software & Technology' }];
    extraction({ invoice_number: 'CH-13', invoice_date: '2026-12-03', amount_paid: 100, amount_due: 0 });
    await processVendorInvoice(
      { id: 'e-paid-gt-cls', gmail_id: 'g-4e', from_address: 'billing@cloud-host.example', subject: 'Your receipt' },
      { extracted: { payment_status: 'paid', invoice_amount: '$60.00' } },
    );
    expect(inserted()).toBeUndefined();
    expect(mockWrites).toContainEqual(['emails', 'update', expect.objectContaining({
      auto_action: 'invoice_detected:amount_mismatch',
    })]);
  });

  test('unpaid Net-30, partial-payment bills with open balance, and missing/malformed amount_due still book full total', async () => {
    expect(hasSettledAmountMismatch({ total: 271.89, amount_paid: 0, amount_due: 271.89 }, 271.89)).toBe(false);
    expect(hasSettledAmountMismatch({ total: 271.89, amount_paid: 0, amount_due: null }, 271.89)).toBe(false);
    expect(hasSettledAmountMismatch({ total: 500, amount_paid: 100, amount_due: 400 }, 500)).toBe(false);
    expect(hasSettledAmountMismatch({ total: 500, amount_paid: 100, amount_due: null }, 500)).toBe(false);
    expect(hasSettledAmountMismatch({ total: 200, amount_paid: 200, amount_due: 0 }, 200)).toBe(false);

    mockState.vendors = [{ domain: 'vendor.example', vendor_name: 'Vendor', expense_category: 'Supplies' }];
    extraction({
      invoice_number: 'PART-1',
      invoice_date: '2026-12-03',
      total: 500,
      amount_paid: 100,
      amount_due: 'unparseable',
    });
    await processVendorInvoice(
      { id: 'e-part-bad', gmail_id: 'g-part', from_address: 'ar@vendor.example', subject: 'Invoice' },
      { extracted: {} },
    );
    expect(inserted()).toEqual(expect.objectContaining({ amount: 500 }));
  });

  test('malformed amount_paid or amount_due is dropped to null and degrades', () => {
    const res = readParsedInvoice({ invoice_number: 'A1', total: 42.94, amount_paid: 'unknown', amount_due: {} });
    expect(res.degraded).toBe(true);
    expect(res.invoice.amount_paid).toBeNull();
    expect(res.invoice.amount_due).toBeNull();
    expect(res.invoice.total).toBe(42.94);
  });
});

describe('opposite-kind billing notice review guard & exact resend priority', () => {
  test('classifies opposite billing notice subjects accurately and leaves plain receipts null', () => {
    expect(billingNoticeKind('You have a new invoice from Mailer (INV20542825)')).toBe('invoice_notice');
    expect(billingNoticeKind('Your payment to Mailer was successful (P-21646963)')).toBe('payment_confirmation');
    expect(billingNoticeKind('Your receipt from Acme AI #2052-9606')).toBeNull();
  });

  test('arrival order 1 (payment booked first, invoice arrives second + resent): parks for review and never inserts a duplicate', async () => {
    mockState.vendors = [{ domain: 'mailer.example', vendor_name: 'Mailer', expense_category: 'Software & Technology' }];
    mockState.billingPairRows = [
      { expense_id: 'exp-pay-1', subject: 'Your payment to Mailer was successful (P-21646963)' },
    ];
    extraction({ invoice_number: 'INV20542825', invoice_date: '2026-12-01', total: 19.95 });
    for (const emailId of ['e-inv-1', 'e-inv-1-resend']) {
      mockWrites.length = 0;
      await processVendorInvoice(
        { id: emailId, gmail_id: 'g-5', from_address: 'noreply@mailer.example', subject: 'You have a new invoice from Mailer (INV20542825)' },
        { extracted: {} },
      );
      expect(inserted()).toBeUndefined();
      expect(mockWrites).toContainEqual(['emails', 'update', expect.objectContaining({
        auto_action: 'invoice_detected:possible_duplicate',
      })]);
    }
  });

  test('arrival order 2 (invoice booked first, payment arrives second + resent): parks for review and never inserts a duplicate', async () => {
    mockState.vendors = [{ domain: 'mailer.example', vendor_name: 'Mailer', expense_category: 'Software & Technology' }];
    mockState.hasPdf = false;
    mockState.billingPairRows = [
      { expense_id: 'exp-inv-1', subject: 'You have a new invoice from Mailer (INV20542825)' },
    ];
    for (const emailId of ['e-pay-1', 'e-pay-1-resend']) {
      mockWrites.length = 0;
      await processVendorInvoice(
        { id: emailId, gmail_id: 'g-6', from_address: 'noreply@mailer.example', subject: 'Your payment to Mailer was successful (P-21646963)' },
        { extracted: { payment_status: 'paid', invoice_amount: '$19.95', invoice_number: 'P-21646963', invoice_date: '2026-12-03' } },
      );
      expect(inserted()).toBeUndefined();
      expect(mockWrites).toContainEqual(['emails', 'update', expect.objectContaining({
        auto_action: 'invoice_detected:possible_duplicate',
      })]);
    }
  });

  test('exact duplicate match takes priority over opposite-kind review parking when the booked notice is resent', async () => {
    mockState.vendors = [{ domain: 'mailer.example', vendor_name: 'Mailer', expense_category: 'Software & Technology' }];
    mockState.duplicate = { id: 'exp-inv-1' };
    mockState.billingPairRows = [
      { expense_id: 'exp-pay-other', subject: 'Your payment to Mailer was successful (P-999)' },
    ];
    extraction({ invoice_number: 'INV20542825', invoice_date: '2026-12-01', total: 19.95 });
    await processVendorInvoice(
      { id: 'e-inv-dup', gmail_id: 'g-7', from_address: 'noreply@mailer.example', subject: 'You have a new invoice from Mailer (INV20542825)' },
      { extracted: {} },
    );
    expect(inserted()).toBeUndefined();
    expect(mockWrites).toContainEqual(['emails', 'update', expect.objectContaining({
      expense_id: 'exp-inv-1',
      auto_action: 'expense_duplicate:19.95',
    })]);
  });

  test('unmapped sender (no vendor_email_domains row): both arrival orders still park opposite-kind billing notices for review', async () => {
    mockState.vendors = [];
    // Order A: PDF invoice booked under printed vendor name, HTML payment confirmation arrives from same sender using sender display name.
    mockState.hasPdf = false;
    mockState.billingPairRows = [
      { expense_id: 'exp-unmapped-inv', subject: 'You have a new invoice from Unmapped Co (INV-77)' },
    ];
    await processVendorInvoice(
      { id: 'e-unmapped-pay', gmail_id: 'g-u1', from_address: 'billing@unmapped.example', from_name: 'Unmapped Billing', subject: 'Your payment to Unmapped Co was successful (P-77)' },
      { extracted: { payment_status: 'paid', invoice_amount: '$42.94', invoice_date: '2026-12-03' } },
    );
    expect(inserted()).toBeUndefined();
    expect(mockWrites).toContainEqual(['emails', 'update', expect.objectContaining({ auto_action: 'invoice_detected:possible_duplicate' })]);

    // Order B: HTML payment confirmation booked first, PDF invoice arrives second.
    mockWrites.length = 0;
    mockState.hasPdf = true;
    mockState.billingPairRows = [
      { expense_id: 'exp-unmapped-pay', subject: 'Your payment to Unmapped Co was successful (P-77)' },
    ];
    extraction({ vendor_name: 'Unmapped Co, LLC', invoice_number: 'INV-77', invoice_date: '2026-12-01', total: 42.94 });
    await processVendorInvoice(
      { id: 'e-unmapped-inv', gmail_id: 'g-u2', from_address: 'billing@unmapped.example', from_name: 'Unmapped Billing', subject: 'You have a new invoice from Unmapped Co (INV-77)' },
      { extracted: {} },
    );
    expect(inserted()).toBeUndefined();
    expect(mockWrites).toContainEqual(['emails', 'update', expect.objectContaining({ auto_action: 'invoice_detected:possible_duplicate' })]);
  });

  test('opposite-notice query matches historical backfill expenses via linked email Eastern received_at date as well as expense_date', async () => {
    mockState.vendors = [{ domain: 'mailer.example', vendor_name: 'Mailer', expense_category: 'Software & Technology' }];
    mockState.billingPairRows = [
      { expense_id: 'exp-backfill-pay', subject: 'Your payment to Mailer was successful (P-77)' },
    ];
    extraction({ invoice_number: 'INV-77', invoice_date: '2026-06-01', total: 19.95 });
    await processVendorInvoice(
      {
        id: 'e-hist-inv',
        gmail_id: 'g-h1',
        from_address: 'noreply@mailer.example',
        subject: 'You have a new invoice from Mailer (INV-77)',
        received_at: '2026-06-02T14:00:00.000Z',
      },
      { extracted: {} },
    );
    expect(inserted()).toBeUndefined();
    expect(mockState.lastPairQuery.raws.some(([sql]) => /received_at AT TIME ZONE 'America\/New_York'/.test(sql))).toBe(true);
    // Both invoiceDate (2026-06-01) and received_at ET date (2026-06-02) are searched symmetrically.
    const dateRaw = mockState.lastPairQuery.raws.find(([sql]) => /received_at AT TIME ZONE/.test(sql));
    expect(dateRaw[1]).toContain('2026-06-01');
    expect(dateRaw[1]).toContain('2026-06-02');
    expect(mockWrites).toContainEqual(['emails', 'update', expect.objectContaining({
      auto_action: 'invoice_detected:possible_duplicate',
    })]);
  });

  test('unauthenticated replay SQL guards against overwriting existing sticky review holds', async () => {
    process.env.GATE_EMAIL_AUTH_STRICT = 'true';
    try {
      await processVendorInvoice(
        { id: 'e-unauth-hold', gmail_id: 'g-uh', from_address: 'billing@cloud-host.example', subject: 'Invoice', authentication_results: null },
        { extracted: { payment_status: 'paid', invoice_amount: '$42.94' } },
      );
      expect(inserted()).toBeUndefined();
      expect(mockWrites).toContainEqual(['emails', 'update', expect.objectContaining({
        auto_action: 'invoice_detected:unauthenticated',
      })]);
      expect(mockState.lastEmailUpdateRaws.some(([sql]) => /invoice_detected:amount_mismatch/.test(sql) && /NOT IN/.test(sql))).toBe(true);
    } finally {
      delete process.env.GATE_EMAIL_AUTH_STRICT;
    }
  });

  test('two plain receipts of the same amount (e.g. two $200 AI plans) never run the opposite-notice check', async () => {
    mockState.vendors = [{ domain: 'acme-ai.example', vendor_name: 'Acme AI', expense_category: 'Software & Technology' }];
    mockState.billingPairRows = [
      { expense_id: 'exp-ai-1', subject: 'Your receipt from Acme AI #1111' },
    ];
    extraction({ invoice_number: '2222', invoice_date: '2026-12-04', total: 200 });
    await processVendorInvoice(
      { id: 'e-ai-2', gmail_id: 'g-8', from_address: 'invoice@acme-ai.example', subject: 'Your receipt from Acme AI #2222' },
      { extracted: {} },
    );
    expect(mockState.lastPairQuery).toBeNull();
    expect(inserted()).toEqual(expect.objectContaining({ amount: 200 }));
  });
});

describe('closed-period booking guard & period lock serialization', () => {
  test('acquires gl-period advisory lock and refuses inserting into a soft_closed or locked period', async () => {
    mockState.vendors = [{ domain: 'supply.example', vendor_name: 'Supply Co', expense_category: 'Supplies' }];
    mockState.closedPeriods = [{ period_month: '2026-02', status: 'soft_closed' }];
    extraction({ invoice_number: '173734126-001', invoice_date: '2026-02-12', total: 271.89 });
    await processVendorInvoice(
      { id: 'e-closed', gmail_id: 'g-9', from_address: 'billing@supply.example', subject: 'Your Invoice is Attached' },
      { extracted: {} },
    );
    expect(mockRawCalls).toContainEqual(['SELECT pg_advisory_xact_lock(hashtext(?))', ['gl-period:2026-02']]);
    expect(inserted()).toBeUndefined();
    expect(mockWrites).toContainEqual(['emails', 'update', expect.objectContaining({
      auto_action: 'invoice_detected:closed_period',
    })]);
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('soft_closed period 2026-02'));
  });

  test('an open period acquires the period lock and inserts normally', async () => {
    mockState.vendors = [{ domain: 'supply.example', vendor_name: 'Supply Co', expense_category: 'Supplies' }];
    mockState.closedPeriods = [{ period_month: '2026-02', status: 'soft_closed' }];
    extraction({ invoice_number: '173734126-001', invoice_date: '2026-12-02', total: 271.89 });
    await processVendorInvoice(
      { id: 'e-open', gmail_id: 'g-10', from_address: 'billing@supply.example', subject: 'Your Invoice is Attached' },
      { extracted: {} },
    );
    expect(mockRawCalls).toContainEqual(['SELECT pg_advisory_xact_lock(hashtext(?))', ['gl-period:2026-12']]);
    expect(inserted()).toEqual(expect.objectContaining({
      expense_date: '2026-12-02',
      quarter: 'Q4',
      amount: 271.89,
    }));
  });

  test('PDF extraction prompt explicitly specifies US MM/DD/YYYY date parsing and amount_due', async () => {
    extraction({ invoice_number: '173734126-001', invoice_date: '2026-12-02', total: 271.89 });
    await processVendorInvoice(
      { id: 'e-prompt', gmail_id: 'g-11', from_address: 'billing@supply.example', subject: 'Invoice' },
      { extracted: {} },
    );
    const promptText = mockCreate.mock.calls[0][0].messages[0].content[1].text;
    expect(promptText).toContain('MM/DD/YYYY');
    expect(promptText).toContain('amount_paid');
    expect(promptText).toContain('amount_due');
  });
});
