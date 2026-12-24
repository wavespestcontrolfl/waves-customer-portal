// No visit here waits with the customer's other linked jobs (linked-day-jobs.js).
jest.mock('../services/linked-day-jobs', () => ({ ...jest.requireActual('../services/linked-day-jobs'), assertNotHeld: jest.fn(async () => {}) }));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
jest.mock('../services/tax-calculator', () => ({
  calculateTax: jest.fn(async () => ({ rate: 0, amount: 0 })),
}));
jest.mock('../services/discount-engine', () => ({
  getDiscountForTier: jest.fn(),
  recordInvoiceDiscounts: jest.fn(),
  calculateDiscounts: jest.fn(async () => ({ discounts: [] })),
}));
jest.mock('../utils/datetime-et', () => ({
  etDateString: jest.fn(() => '2026-05-11'),
  addETDays: jest.fn(() => new Date('2026-06-10T12:00:00Z')),
}));
jest.mock('../services/short-url', () => ({
  shortenOrPassthrough: jest.fn(async (url) => url),
  invoiceShortCodePrefix: jest.fn(() => 'INV'),
}));
jest.mock('../services/completion-pricing', () => ({ acceptedVisitBreakdown: jest.fn() }));

const db = require('../models/db');

// InvoiceService.create's billed-elsewhere guard (scheduled-invoice-mint):
// no Billing Recovery disposition is recorded for these visits.
const mockNoBilledElsewhere = () => {
  const q = { join: () => q, where: () => q, whereNotIn: () => q, first: async () => null };
  return q;
};

// Match knex's transaction identity; the root client is not its own trx.
async function mockTransaction(callback) {
  const trx = (...args) => db(...args);
  trx.isTransaction = true;
  trx.raw = db.raw;
  trx.fn = db.fn;
  trx.transaction = async (inner) => inner(trx);
  return callback(trx);
}

const DiscountEngine = require('../services/discount-engine');
const InvoiceService = require('../services/invoice');

function setupDb({
  customer,
  discounts = [],
  scheduledServices = [],
  scheduledAddons = [],
  serviceRecords = [],
  existingInvoice = null,
}) {
  let insertedInvoice = null;
  const discountById = new Map(discounts.map((row) => [String(row.id), row]));

  db.mockImplementation((table) => {
    if (table === 'customers') {
      const q = {
        where: jest.fn(() => q),
        first: jest.fn(async () => customer),
      };
      return q;
    }

    if (table === 'discounts') {
      const q = {
        ids: null,
        whereIn: jest.fn((_field, ids) => { q.ids = ids.map(String); return q; }),
        where: jest.fn(() => q),
        select: jest.fn(() => q),
        first: jest.fn(async () => discounts.find((row) => row.is_waveguard_tier_discount && row.requires_waveguard_tier === customer.waveguard_tier) || null),
        then: (resolve, reject) => {
          const rows = q.ids ? q.ids.map((id) => discountById.get(id)).filter(Boolean) : discounts;
          return Promise.resolve(rows).then(resolve, reject);
        },
      };
      return q;
    }

    if (table === 'scheduled_services') {
      const q = {
        criteria: {},
        where: jest.fn((criteria) => { q.criteria = criteria || {}; return q; }),
        leftJoin: jest.fn(() => q),
        select: jest.fn(() => q),
        // createFromService's replay path locks the visit row inside its
        // mint transaction (mint-serialization, WaveGuard #3338 fast-follow).
        forUpdate: jest.fn(() => q),
        first: jest.fn(async () => scheduledServices.find((row) => (
          !q.criteria.id || String(row.id) === String(q.criteria.id)
        ) && (
          !q.criteria['scheduled_services.id'] || String(row.id) === String(q.criteria['scheduled_services.id'])
        ) && (
          !q.criteria.customer_id || String(row.customer_id) === String(q.criteria.customer_id)
        )) || null),
      };
      return q;
    }

    if (table === 'service_records') {
      const q = {
        criteria: {},
        where: jest.fn((criteria) => { q.criteria = criteria || {}; return q; }),
        andWhere: jest.fn((criteria) => { q.criteria = { ...q.criteria, ...(criteria || {}) }; return q; }),
        leftJoin: jest.fn(() => q),
        select: jest.fn(() => q),
        first: jest.fn(async () => serviceRecords.find((row) => (
          (!q.criteria.id || String(row.id) === String(q.criteria.id))
          && (!q.criteria['service_records.id'] || String(row.id) === String(q.criteria['service_records.id']))
          && (!q.criteria.customer_id || String(row.customer_id) === String(q.criteria.customer_id))
          && (!q.criteria['service_records.customer_id'] || String(row.customer_id) === String(q.criteria['service_records.customer_id']))
        )) || null),
      };
      return q;
    }

    if (table === 'service_products' || table === 'service_photos') {
      const q = {
        where: jest.fn(() => q),
        orderBy: jest.fn(() => q),
        select: jest.fn(async () => []),
      };
      return q;
    }

    if (table === 'scheduled_service_addons') {
      const q = {
        criteria: {},
        where: jest.fn((criteria) => { q.criteria = criteria || {}; return q; }),
        orderBy: jest.fn(() => q),
        then: (resolve, reject) => {
          const rows = scheduledAddons.filter((row) => (
            !q.criteria.scheduled_service_id
            || String(row.scheduled_service_id) === String(q.criteria.scheduled_service_id)
          ));
          return Promise.resolve(rows).then(resolve, reject);
        },
        catch: (reject) => Promise.resolve(scheduledAddons.filter((row) => (
          !q.criteria.scheduled_service_id
          || String(row.scheduled_service_id) === String(q.criteria.scheduled_service_id)
        ))).catch(reject),
      };
      return q;
    }

    if (table === 'invoices') {
      const q = {
        where: jest.fn(() => q),
        // The replay mint's in-lock adoption re-check (codex r6 round)
        // filters terminal statuses; no invoice exists → create proceeds.
        whereNot: jest.fn(() => q),
        whereNotIn: jest.fn(() => q),
        orderBy: jest.fn(() => q),
        first: jest.fn(async () => existingInvoice),
        insert: jest.fn((data) => {
          insertedInvoice = data;
          return {
            returning: jest.fn(async () => [{
              id: 'invoice-1',
              invoice_number: data.invoice_number,
              ...data,
            }]),
          };
        }),
      };
      return q;
    }

    if (table === 'visit_billing_dispositions as d') return mockNoBilledElsewhere();

    throw new Error(`Unexpected table query: ${table}`);
  });
  // The replay path now mints inside a transaction (row lock) — pass the
  // same table-routed mock through as the trx client. The lock-order guard
  // takes the customer key-share via raw SQL before the row lock.
  db.raw = jest.fn().mockResolvedValue({ rows: [] });
  db.transaction = jest.fn(mockTransaction);

  return {
    getInsertedInvoice: () => insertedInvoice,
  };
}

describe('invoice tier discounts', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    DiscountEngine.getDiscountForTier.mockResolvedValue(0.10);
  });

  test('identifies invoice-number unique collisions', () => {
    expect(InvoiceService._internals.isInvoiceNumberCollision({
      code: '23505',
      constraint: 'invoices_invoice_number_unique',
    })).toBe(true);
    expect(InvoiceService._internals.isInvoiceNumberCollision({
      code: '23505',
      constraint: 'invoices_token_unique',
    })).toBe(false);
  });

  test('uses a nested transaction for invoice inserts inside caller transactions', async () => {
    const insert = jest.fn(() => ({
      returning: jest.fn(async () => [{ id: 'invoice-1', invoice_number: 'WPC-2026-0001' }]),
    }));
    const attemptClient = jest.fn((table) => {
      expect(table).toBe('invoices');
      return { insert };
    });
    const outerTrx = jest.fn();
    outerTrx.transaction = jest.fn(async (callback) => callback(attemptClient));

    const invoice = await InvoiceService._internals.insertInvoiceRow(outerTrx, {
      invoice_number: 'WPC-2026-0001',
    });

    expect(outerTrx.transaction).toHaveBeenCalledWith(expect.any(Function));
    expect(insert).toHaveBeenCalledWith({ invoice_number: 'WPC-2026-0001' });
    expect(invoice).toEqual({ id: 'invoice-1', invoice_number: 'WPC-2026-0001' });
  });

  test('does not apply Silver automatically when no discount was selected manually', async () => {
    const ctx = setupDb({
      customer: { id: 'customer-1', waveguard_tier: 'Silver', property_type: 'residential' },
      discounts: [{
        id: 'silver-id',
        name: 'WaveGuard Silver',
        discount_type: 'percentage',
        amount: 10,
        is_active: true,
        show_in_invoices: true,
        is_waveguard_tier_discount: true,
        requires_waveguard_tier: 'Silver',
      }],
    });

    const invoice = await InvoiceService.create({
      customerId: 'customer-1',
      title: 'Pest Control',
      lineItems: [{ description: 'Pest Control', quantity: 1, unit_price: 100, amount: 100 }],
    });

    expect(DiscountEngine.getDiscountForTier).not.toHaveBeenCalled();
    expect(DiscountEngine.calculateDiscounts).not.toHaveBeenCalled();
    expect(invoice.discount_amount).toBe(0);
    expect(invoice.total).toBe(100);
    expect(ctx.getInsertedInvoice().discount_label).toBeNull();
    expect(DiscountEngine.recordInvoiceDiscounts).not.toHaveBeenCalled();
  });

  test('manual Silver line discount applies only when selected', async () => {
    const ctx = setupDb({
      customer: { id: 'customer-1', waveguard_tier: 'Silver', property_type: 'residential' },
      discounts: [{
        id: 'silver-id',
        name: 'WaveGuard Silver',
        discount_type: 'percentage',
        amount: 10,
        is_active: true,
        show_in_invoices: true,
        is_waveguard_tier_discount: true,
        requires_waveguard_tier: 'Silver',
      }],
    });

    const invoice = await InvoiceService.create({
      customerId: 'customer-1',
      title: 'Pest Control',
      lineItems: [
        { client_id: 'line-1', description: 'Pest Control', quantity: 1, unit_price: 100, amount: 100 },
        { _kind: 'discount', discount_id: 'silver-id', discount_for: 'line-1', description: 'WaveGuard Silver', quantity: 1, unit_price: -1, amount: -1 },
      ],
    });

    expect(DiscountEngine.getDiscountForTier).not.toHaveBeenCalled();
    expect(DiscountEngine.calculateDiscounts).not.toHaveBeenCalled();
    expect(invoice.discount_amount).toBe(10);
    expect(invoice.total).toBe(90);
    // Resolved name, not the generic literal (owner 2026-07-11: invoices
    // carry the label the estimate promised).
    expect(ctx.getInsertedInvoice().discount_label).toBe('WaveGuard Silver');
    expect(DiscountEngine.recordInvoiceDiscounts).toHaveBeenCalledWith(
      'invoice-1',
      [expect.objectContaining({ id: 'silver-id', name: 'WaveGuard Silver', discount_dollars: 10 })],
      'system'
    );
  });

  test('manual tier discount can be selected when customer does not match the tier', async () => {
    const ctx = setupDb({
      customer: { id: 'customer-1', waveguard_tier: 'Bronze', property_type: 'residential' },
      discounts: [{
        id: 'silver-id',
        name: 'WaveGuard Silver',
        discount_type: 'percentage',
        amount: 10,
        is_active: true,
        show_in_invoices: true,
        is_waveguard_tier_discount: true,
        requires_waveguard_tier: 'Silver',
      }],
    });

    const invoice = await InvoiceService.create({
      customerId: 'customer-1',
      title: 'Pest Control',
      lineItems: [
        { client_id: 'line-1', description: 'Pest Control', quantity: 1, unit_price: 100, amount: 100 },
        { _kind: 'discount', discount_id: 'silver-id', discount_for: 'line-1', description: 'WaveGuard Silver', quantity: 1, unit_price: -1, amount: -1 },
      ],
    });

    expect(invoice.discount_amount).toBe(10);
    expect(invoice.total).toBe(90);
    // Resolved name, not the generic literal (owner 2026-07-11: invoices
    // carry the label the estimate promised).
    expect(ctx.getInsertedInvoice().discount_label).toBe('WaveGuard Silver');
  });


  test('scheduled invoice replay keeps zero-dollar primary service from double billing add-ons', async () => {
    setupDb({
      customer: { id: 'customer-1', waveguard_tier: 'Silver', property_type: 'residential' },
      scheduledServices: [{
        id: 'scheduled-1',
        service_type: 'Initial Visit',
        estimated_price: 50,
        primary_line_price: 0,
      }],
      scheduledAddons: [{
        id: 'addon-1',
        scheduled_service_id: 'scheduled-1',
        service_name: 'Rodent Add-on',
        base_price: 50,
        estimated_price: 50,
      }],
    });

    const scheduledInvoice = await InvoiceService.buildLineItemsForScheduledService('scheduled-1', {
      fallbackAmount: 50,
      fallbackDescription: 'Initial Visit',
    });

    expect(scheduledInvoice.discountIds).toEqual([]);
    expect(scheduledInvoice.lineItems).toEqual([
      expect.objectContaining({ description: 'Rodent Add-on', amount: 50 }),
    ]);
  });

  test('scheduled invoice replay skips stored discounts when gross base is unavailable', async () => {
    setupDb({
      customer: { id: 'customer-1', waveguard_tier: 'Silver', property_type: 'residential' },
      scheduledServices: [{
        id: 'scheduled-1',
        service_type: 'Pest Control',
        estimated_price: 90,
        primary_line_price: null,
        line_discount_id: 'silver-id',
        line_discount_name: 'WaveGuard Silver',
        line_discount_type: 'percentage',
        line_discount_amount: 10,
        line_discount_dollars: 10,
      }],
    });

    const scheduledInvoice = await InvoiceService.buildLineItemsForScheduledService('scheduled-1', {
      fallbackAmount: 90,
      fallbackDescription: 'Pest Control',
    });

    expect(scheduledInvoice.lineItems).toEqual([
      expect.objectContaining({ description: 'Pest Control', amount: 90 }),
    ]);
  });

  test('scheduled invoice replay reconciles gross callback lines to stored net amount', async () => {
    setupDb({
      customer: { id: 'customer-1', waveguard_tier: 'Silver', property_type: 'residential' },
      scheduledServices: [{
        id: 'scheduled-1',
        service_type: 'Callback Visit',
        estimated_price: 0,
        primary_line_price: 100,
      }],
    });

    const scheduledInvoice = await InvoiceService.buildLineItemsForScheduledService('scheduled-1', {
      fallbackAmount: 0,
      fallbackDescription: 'Callback Visit',
    });
    const invoice = await InvoiceService.create({
      customerId: 'customer-1',
      title: 'Callback Visit',
      lineItems: scheduledInvoice.lineItems,
      trustedStoredDiscountSources: ['scheduled_service'],
    });

    expect(invoice.subtotal).toBe(100);
    expect(invoice.discount_amount).toBe(100);
    expect(invoice.total).toBe(0);
  });

  // Codex pre-push P1: a stamped estimated_price of 0 on an UNPRICED
  // per-application visit (no stale primary_line_price to reconcile —
  // unlike the callback test above, this row was never gross-priced at
  // all) is not the same shape as the callback reconciliation. storedNetAmount
  // used to prefer `scheduled.estimated_price` whenever it was numeric at
  // all (hasNumericValue(0) is true), so it read the stamped 0 as the
  // AUTHORITATIVE frozen net and reconciled the fee-fallback primary line
  // straight back down to $0 via a "Scheduled price adjustment" — even
  // though the caller's own fallbackAmount (97.20, resolveScheduledServiceCharge's
  // per-application-fee fallback — the SAME positive-price precedence
  // completionInvoiceAmount uses) is what should anchor the reconciliation
  // when the row itself carries no positive price. Preview
  // (MobileCheckoutSheet) and mint must land on the SAME $137.20 (fee +
  // a $40 checkout extra) — this pins the mint side.
  test('a zero-priced per-application visit with no stale gross column bills the fee fallback, not a reconciled $0', async () => {
    setupDb({
      customer: { id: 'customer-1', waveguard_tier: null, property_type: 'residential' },
      scheduledServices: [{
        id: 'scheduled-1',
        service_type: 'Quarterly Pest Control',
        estimated_price: 0,
        primary_line_price: null,
      }],
    });

    const scheduledInvoice = await InvoiceService.buildLineItemsForScheduledService('scheduled-1', {
      fallbackAmount: 97.2,
      fallbackDescription: 'Quarterly Pest Control',
      extraLineItems: [{
        description: 'Checkout Extra', quantity: 1, unit_price: 40, amount: 40,
      }],
    });

    expect(scheduledInvoice.lineItems.some((item) => item.description === 'Scheduled price adjustment')).toBe(false);
    expect(scheduledInvoice.lineItems.reduce((sum, item) => sum + Number(item.amount), 0)).toBe(137.2);

    const invoice = await InvoiceService.create({
      customerId: 'customer-1',
      title: 'Quarterly Pest Control',
      lineItems: scheduledInvoice.lineItems,
      trustedStoredDiscountSources: ['scheduled_service'],
    });
    expect(invoice.total).toBe(137.2);
  });

  // Codex pre-push P1 (round 3): the OPPOSITE, supported shape from the test
  // above — completion-pricing's discount engine froze a fully-discounted
  // application at a genuine $0 net, stamping a positive primary_line_price
  // (the pre-discount gross base) alongside estimated_price: 0. A caller
  // whose fallbackAmount does NOT also happen to be 0 (unlike
  // completion-pricing.postgres.test.js's own "fully discounted application
  // stays zero" case, which passes fallbackAmount: 0 and so never actually
  // exercises this guard) must not reconcile this real $0 invoice back up
  // toward that fallback.
  test('a provenance-backed $0 (positive primary_line_price, 0 estimated_price) stays zero even against a positive fallback', async () => {
    setupDb({
      customer: { id: 'customer-1', waveguard_tier: null, property_type: 'residential' },
      scheduledServices: [{
        id: 'scheduled-1',
        service_type: 'Quarterly Pest Control',
        estimated_price: 0,
        primary_line_price: 100,
      }],
    });

    const scheduledInvoice = await InvoiceService.buildLineItemsForScheduledService('scheduled-1', {
      // A different caller's positive fallback (e.g. the per-application
      // fee resolveScheduledServiceCharge would fall to for an UNPRICED
      // visit) — this visit is NOT unpriced, so it must never win.
      fallbackAmount: 97.2,
      fallbackDescription: 'Quarterly Pest Control',
    });

    expect(scheduledInvoice.lineItems.reduce((sum, item) => sum + Number(item.amount), 0)).toBe(0);

    const invoice = await InvoiceService.create({
      customerId: 'customer-1',
      title: 'Quarterly Pest Control',
      lineItems: scheduledInvoice.lineItems,
      trustedStoredDiscountSources: ['scheduled_service'],
    });
    expect(invoice.total).toBe(0);
  });

  // Codex round 4 P0: `authoritativeZero` used to re-derive this predicate
  // inline as `Number(scheduled.estimated_price) === 0`, and Number(null)
  // === 0 — so a NEVER-PRICED row (estimated_price null, no net stamp at
  // all) with a stale positive primary_line_price ALSO satisfied it,
  // anchoring storedNetAmount at 0 instead of the caller's own fallbackAmount
  // (97.20 — the SAME per-application-fee precedence completionInvoiceAmount
  // uses) and reconciling a genuinely-owed fee all the way down to $0.
  // Fixed: it now nets to the fallback (via a "Scheduled price adjustment"
  // reconciling the stale $100 gross primary line down to it — the SAME
  // reconciliation shape as "gross callback lines" above, just anchored at
  // 97.20 instead of 0), never $0.
  test('a null estimated_price with a positive primary_line_price is NOT an authoritative zero — nets to the fee fallback, never $0', async () => {
    setupDb({
      customer: { id: 'customer-1', waveguard_tier: null, property_type: 'residential' },
      scheduledServices: [{
        id: 'scheduled-1',
        service_type: 'Quarterly Pest Control',
        estimated_price: null,
        primary_line_price: 100,
      }],
    });

    const scheduledInvoice = await InvoiceService.buildLineItemsForScheduledService('scheduled-1', {
      fallbackAmount: 97.2,
      fallbackDescription: 'Quarterly Pest Control',
    });

    expect(scheduledInvoice.lineItems.reduce((sum, item) => sum + Number(item.amount), 0)).toBe(97.2);

    const invoice = await InvoiceService.create({
      customerId: 'customer-1',
      title: 'Quarterly Pest Control',
      lineItems: scheduledInvoice.lineItems,
      trustedStoredDiscountSources: ['scheduled_service'],
    });
    expect(invoice.total).toBe(97.2);
  });

  test('scheduled invoice creation hydrates service date and type', async () => {
    const ctx = setupDb({
      customer: { id: 'customer-1', waveguard_tier: 'Bronze', property_type: 'residential' },
      scheduledServices: [{
        id: 'scheduled-1',
        customer_id: 'customer-1',
        scheduled_date: '2026-06-12',
        service_type: 'Quarterly Pest Control',
        technician_id: 'tech-1',
        tech_name: 'Taylor',
      }],
    });

    const invoice = await InvoiceService.create({
      customerId: 'customer-1',
      scheduledServiceId: 'scheduled-1',
      title: 'First Service Application',
      lineItems: [{ description: 'First service application', quantity: 1, unit_price: 125 }],
    });

    expect(invoice.service_date).toBe('2026-06-12');
    expect(invoice.service_type).toBe('Quarterly Pest Control');
    expect(ctx.getInsertedInvoice()).toMatchObject({
      scheduled_service_id: 'scheduled-1',
      service_date: '2026-06-12',
      service_type: 'Quarterly Pest Control',
      technician_id: 'tech-1',
      tech_name: 'Taylor',
    });
  });

  describe('estimate discount lines (GATE_INVOICE_ESTIMATE_DISCOUNT_LINES)', () => {
    const { acceptedVisitBreakdown } = require('../services/completion-pricing');
    const logger = require('../services/logger');
    const customer = { id: 'customer-1', waveguard_tier: 'Silver', property_type: 'residential' };
    const visit = { id: 'scheduled-9', customer_id: 'customer-1', service_type: 'Pest Control', estimated_price: 94.05, primary_line_price: null, source_estimate_id: 'estimate-1' };
    const breakdown = { base: 110, amount: 94.05, discounts: [{ name: 'WaveGuard Silver', dollars: 11 }, { name: 'Military Discount', dollars: 4.95 }] };
    const build = (options = {}) => InvoiceService.buildLineItemsForScheduledService('scheduled-9', { fallbackAmount: 94.05, fallbackDescription: 'Pest Control', ...options });
    afterEach(() => {
      delete process.env.GATE_INVOICE_ESTIMATE_DISCOUNT_LINES;
      acceptedVisitBreakdown.mockReset();
    });

    test('bills the estimate price with each named discount as its own line; the invoice total is unchanged', async () => {
      process.env.GATE_INVOICE_ESTIMATE_DISCOUNT_LINES = 'true';
      acceptedVisitBreakdown.mockResolvedValue({ breakdown });
      const ctx = setupDb({ customer, scheduledServices: [visit] });
      const built = await build();
      const primary = 'scheduled_scheduled-9_primary';
      expect(built.lineItems).toEqual([
        expect.objectContaining({ client_id: primary, description: 'Pest Control', unit_price: 110, amount: 110 }),
        expect.objectContaining({ client_id: `discount_estimate_0_${primary}`, discount_for: primary, discount_id: null, description: 'WaveGuard Silver', amount: -11, discount_dollars: 11, stored_discount_source: 'scheduled_service' }),
        expect.objectContaining({ client_id: `discount_estimate_1_${primary}`, discount_for: primary, discount_id: null, description: 'Military Discount', amount: -4.95, discount_dollars: 4.95 }),
      ]);
      const invoice = await InvoiceService.create({
        customerId: 'customer-1', title: 'Pest Control', lineItems: built.lineItems, discountIds: built.discountIds, trustedStoredDiscountSources: ['scheduled_service'],
      });
      expect(invoice.total).toBe(94.05);
      expect(invoice.discount_amount).toBe(15.95);
      expect(ctx.getInsertedInvoice()).toMatchObject({ subtotal: 110, discount_label: 'WaveGuard Silver + Military Discount' });
    });

    test('switch off, or a breakdown that does not price the amount billed, keeps today\'s lines', async () => {
      acceptedVisitBreakdown.mockResolvedValue({ breakdown });
      setupDb({ customer, scheduledServices: [visit] });
      expect((await build()).lineItems).toEqual([expect.objectContaining({ description: 'Pest Control', amount: 94.05 })]);
      expect(acceptedVisitBreakdown).not.toHaveBeenCalled();
      process.env.GATE_INVOICE_ESTIMATE_DISCOUNT_LINES = 'true';
      const otherAmount = await build({ fallbackAmount: 97.2 });
      expect(otherAmount.lineItems.map((line) => line.description)).not.toContain('WaveGuard Silver');
    });

    test('a failed read inside the mint transaction logs and keeps the one net line', async () => {
      process.env.GATE_INVOICE_ESTIMATE_DISCOUNT_LINES = 'true';
      acceptedVisitBreakdown.mockRejectedValue(new Error('estimate read failed'));
      setupDb({ customer, scheduledServices: [visit] });
      const built = await db.transaction((trx) => build({ database: trx }));
      expect(built.lineItems).toEqual([expect.objectContaining({ description: 'Pest Control', amount: 94.05 })]);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('estimate discount lines skipped for visit scheduled-9'));
    });
  });

  test('scheduled invoice replay uses persisted discount dollars instead of current catalog amounts', async () => {
    const ctx = setupDb({
      customer: { id: 'customer-1', waveguard_tier: 'Silver', property_type: 'residential' },
      discounts: [{
        id: 'silver-id',
        name: 'WaveGuard Silver',
        discount_type: 'percentage',
        amount: 25,
        is_active: true,
        show_in_invoices: true,
        is_waveguard_tier_discount: true,
        requires_waveguard_tier: 'Silver',
      }],
      scheduledServices: [{
        id: 'scheduled-1',
        service_type: 'Pest Control',
        estimated_price: 81,
        primary_line_price: 100,
        line_discount_id: 'silver-id',
        line_discount_name: 'WaveGuard Silver',
        line_discount_type: 'percentage',
        line_discount_amount: 10,
        line_discount_dollars: 10,
        discount_id: 'silver-id',
        discount_name: 'WaveGuard Silver',
        discount_type: 'percentage',
        discount_amount: 10,
        discount_dollars: 9,
      }],
    });

    const scheduledInvoice = await InvoiceService.buildLineItemsForScheduledService('scheduled-1', {
      fallbackAmount: 81,
      fallbackDescription: 'Pest Control',
    });
    const invoice = await InvoiceService.create({
      customerId: 'customer-1',
      title: 'Pest Control',
      lineItems: scheduledInvoice.lineItems,
      discountIds: scheduledInvoice.discountIds,
      trustedStoredDiscountSources: ['scheduled_service'],
    });

    expect(DiscountEngine.getDiscountForTier).not.toHaveBeenCalled();
    expect(invoice.discount_amount).toBe(19);
    expect(invoice.total).toBe(81);
    expect(ctx.getInsertedInvoice().subtotal).toBe(100);
    expect(DiscountEngine.recordInvoiceDiscounts).toHaveBeenCalledWith(
      'invoice-1',
      expect.arrayContaining([
        expect.objectContaining({ id: 'silver-id', name: 'WaveGuard Silver', amount: 10, discount_dollars: 10 }),
        expect.objectContaining({ id: 'silver-id', name: 'WaveGuard Silver', amount: 10, discount_dollars: 9 }),
      ]),
      'system'
    );
  });

  test('createFromService honors explicit amount instead of stale scheduled replay', async () => {
    const ctx = setupDb({
      customer: { id: 'customer-1', waveguard_tier: 'Silver', property_type: 'residential' },
      serviceRecords: [{
        id: 'record-1',
        customer_id: 'customer-1',
        scheduled_service_id: 'scheduled-1',
        service_type: 'Pest Control',
      }],
      scheduledServices: [{
        id: 'scheduled-1',
        service_type: 'Pest Control',
        estimated_price: 90,
        primary_line_price: 100,
        line_discount_id: 'silver-id',
        line_discount_name: 'WaveGuard Silver',
        line_discount_type: 'percentage',
        line_discount_amount: 10,
        line_discount_dollars: 10,
      }],
    });

    const invoice = await InvoiceService.createFromService('record-1', {
      amount: 77,
      description: 'Adjusted visit',
    });

    expect(invoice.subtotal).toBe(77);
    expect(invoice.discount_amount).toBe(0);
    expect(invoice.total).toBe(77);
    expect(JSON.parse(ctx.getInsertedInvoice().line_items)).toEqual([
      expect.objectContaining({ description: 'Adjusted visit', amount: 77 }),
    ]);
  });

  test('createFromService replays scheduled audit when completion requests scheduled replay', async () => {
    setupDb({
      customer: { id: 'customer-1', waveguard_tier: 'Silver', property_type: 'residential' },
      discounts: [{
        id: 'silver-id',
        name: 'WaveGuard Silver',
        discount_type: 'percentage',
        amount: 10,
        is_active: true,
        show_in_invoices: true,
        is_waveguard_tier_discount: true,
        requires_waveguard_tier: 'Silver',
      }],
      serviceRecords: [{
        id: 'record-1',
        customer_id: 'customer-1',
        scheduled_service_id: 'scheduled-1',
        service_type: 'Pest Control',
      }],
      scheduledServices: [{
        id: 'scheduled-1',
        service_type: 'Pest Control',
        estimated_price: 90,
        primary_line_price: 100,
        line_discount_id: 'silver-id',
        line_discount_name: 'WaveGuard Silver',
        line_discount_type: 'percentage',
        line_discount_amount: 10,
        line_discount_dollars: 10,
      }],
    });

    const invoice = await InvoiceService.createFromService('record-1', {
      amount: 77,
      description: 'Adjusted visit',
      useScheduledReplay: true,
    });

    expect(invoice.subtotal).toBe(100);
    expect(invoice.discount_amount).toBe(10);
    expect(invoice.total).toBe(90);
    expect(DiscountEngine.recordInvoiceDiscounts).toHaveBeenCalledWith(
      'invoice-1',
      [expect.objectContaining({ id: 'silver-id', discount_dollars: 10 })],
      'system',
      expect.any(Function),
    );
    expect(DiscountEngine.recordInvoiceDiscounts.mock.calls[0][3].isTransaction).toBe(true);
  });

  // Stale-basis refusal (codex #3344 r2): a replay caller whose amount was
  // derived from the row price passes that basis; if the row was repriced
  // (WaveGuard extension) before the mint's lock, the stale fallbackAmount
  // must not silently win — refuse with the shared 409 contract instead.
  test('createFromService 409s when scheduledPriceBasis no longer matches the locked row price', async () => {
    setupDb({
      customer: { id: 'customer-1', waveguard_tier: 'Silver', property_type: 'residential' },
      discounts: [],
      serviceRecords: [{
        id: 'record-1',
        customer_id: 'customer-1',
        scheduled_service_id: 'scheduled-1',
        service_type: 'Pest Control',
      }],
      scheduledServices: [{
        id: 'scheduled-1',
        service_type: 'Pest Control',
        estimated_price: 81, // repriced since the caller read 90
        primary_line_price: null,
      }],
    });

    await expect(InvoiceService.createFromService('record-1', {
      amount: 90,
      description: 'Adjusted visit',
      useScheduledReplay: true,
      scheduledPriceBasis: 90,
    })).rejects.toMatchObject({
      status: 409,
      code: 'SCHEDULED_PRICE_MOVED',
      // The locked current price rides the error (codex #3344 r5): the
      // dispatch REQUIRED-mint catch restamps its frozen mint cents from it
      // so the released resume bills the moved price.
      currentEstimatedPriceCents: 8100,
    });
  });

  // In-lock adoption (codex #3344 r6 round): the replay mint serializes on
  // the shared schedule.invoice.mint advisory lock and adopts an invoice
  // another writer (Charge Now / completion mint) committed first — the
  // caller's reuse filters ran before this transaction and cannot have
  // seen it. Creating here would double-collect the visit.
  test('createFromService adopts an invoice another mint committed first instead of creating a duplicate', async () => {
    setupDb({
      customer: { id: 'customer-1', waveguard_tier: 'Silver', property_type: 'residential' },
      discounts: [],
      serviceRecords: [{
        id: 'record-1',
        customer_id: 'customer-1',
        scheduled_service_id: 'scheduled-1',
        service_type: 'Pest Control',
      }],
      scheduledServices: [{
        id: 'scheduled-1',
        service_type: 'Pest Control',
        estimated_price: 90,
        primary_line_price: null,
      }],
      existingInvoice: { id: 'inv-existing', status: 'sent', scheduled_service_id: 'scheduled-1' },
    });

    const invoice = await InvoiceService.createFromService('record-1', {
      amount: 90,
      description: 'Adjusted visit',
      useScheduledReplay: true,
      scheduledPriceBasis: 90,
    });

    expect(invoice.id).toBe('inv-existing');
    // Callers tell adoption apart from creation by this transient flag
    // (codex r6 P1) — dispatch keys back-link/setup-fee/messaging off it.
    expect(invoice.adopted_existing_invoice).toBe(true);
    expect(db.raw).toHaveBeenCalledWith(
      expect.stringContaining('pg_advisory_xact_lock'),
      ['schedule.invoice.mint', 'scheduled-1'],
    );
  });

  // Threaded caller transaction (codex #3344 r6 P1): a caller already
  // holding the schedule.invoice.mint advisory lock (billing recovery)
  // passes its trx — the replay mint must run as a SAVEPOINT on that
  // session (same-session lock re-acquisition is a no-op) instead of
  // opening a second connection that deadlocks on the caller's own lock.
  test('createFromService runs the replay mint on a threaded caller transaction', async () => {
    setupDb({
      customer: { id: 'customer-1', waveguard_tier: 'Silver', property_type: 'residential' },
      discounts: [],
      serviceRecords: [{
        id: 'record-1',
        customer_id: 'customer-1',
        scheduled_service_id: 'scheduled-1',
        service_type: 'Pest Control',
      }],
      scheduledServices: [{
        id: 'scheduled-1',
        service_type: 'Pest Control',
        estimated_price: 90,
        primary_line_price: null,
      }],
    });
    const callerTrx = jest.fn((table) => db(table));
    callerTrx.isTransaction = true;
    callerTrx.raw = jest.fn().mockResolvedValue({ rows: [] });
    callerTrx.transaction = jest.fn(async (fn) => fn(callerTrx));

    const invoice = await InvoiceService.createFromService('record-1', {
      amount: 90,
      description: 'Adjusted visit',
      useScheduledReplay: true,
      scheduledPriceBasis: 90,
      database: callerTrx,
    });

    expect(invoice.id).toBe('invoice-1');
    expect(callerTrx.transaction).toHaveBeenCalled();
    expect(callerTrx.raw).toHaveBeenCalledWith(
      expect.stringContaining('pg_advisory_xact_lock'),
      ['schedule.invoice.mint', 'scheduled-1'],
    );
  });

  test('createFromService with a matching scheduledPriceBasis mints normally', async () => {
    setupDb({
      customer: { id: 'customer-1', waveguard_tier: 'Silver', property_type: 'residential' },
      discounts: [],
      serviceRecords: [{
        id: 'record-1',
        customer_id: 'customer-1',
        scheduled_service_id: 'scheduled-1',
        service_type: 'Pest Control',
      }],
      scheduledServices: [{
        id: 'scheduled-1',
        service_type: 'Pest Control',
        estimated_price: 90,
        primary_line_price: null,
      }],
    });

    const invoice = await InvoiceService.createFromService('record-1', {
      amount: 90,
      description: 'Adjusted visit',
      useScheduledReplay: true,
      scheduledPriceBasis: 90,
    });

    expect(invoice.total).toBe(90);
  });
});
