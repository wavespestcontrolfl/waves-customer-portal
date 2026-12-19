// Real migrated PostgreSQL, synthetic records, rolled back after every test.
// Runs in the existing DB-gated CI step or the owning worktree's private QA DB.
//
// Proves the live SQL contracts of server/services/zelle-parked-review.js:
//   - live candidate filtering drops voided, paid, part-paid, and payer-billed
//     invoices while keeping open whole-balance self-pay invoices;
//   - already-linked Zelle-paid invoices (matched_invoice_id on applied or
//     auto_applied notices) NEVER explain a second parked transfer;
//   - unlinked Zelle-paid invoices inside ±7 ET calendar days surface exact
//     factual totals + live open balance, while 8-day-old or non-Zelle invoices
//     are excluded;
//   - competing parked notices for one customer flag multiple_parked_notices;
//   - listParkedZelleReviewSummary returns oldest-first actionable rows while
//     keeping unlinked personal transfers as an anonymous count.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { parseETDateTime } = require('../utils/datetime-et');

postgres('zelle-parked-review against migrated PostgreSQL', () => {
  let database;
  let trx;
  let parkedReview;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    const url = new URL(connection);
    const localCI = ['localhost', '127.0.0.1'].includes(url.hostname);
    const ownedQA = process.env.WAVES_LOCAL_DEV === '1'
      && url.pathname === `/waves_qa_${String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '')}`;
    if (!localCI && !ownedQA) throw new Error('Use disposable CI or this worktree\'s private QA database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
    require('../models/db').connection = database;
    parkedReview = require('../services/zelle-parked-review');
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    trx = await database.transaction();
    require('../models/db').connection = trx;
  });

  afterEach(async () => {
    await trx.rollback();
    require('../models/db').connection = database;
  });

  afterAll(async () => {
    await database.destroy();
  });

  async function seedCustomer(first, last) {
    const [cust] = await trx('customers').insert({
      first_name: first,
      last_name: last,
      email: `${first.toLowerCase()}.${last.toLowerCase()}.${randomUUID().slice(0, 6)}@example.test`,
      phone: '+15550100001',
    }).returning('*');
    return cust;
  }

  async function seedInvoice(customerId, over = {}) {
    const total = over.total ?? '250.00';
    const [inv] = await trx('invoices').insert({
      token: randomUUID().replaceAll('-', ''),
      invoice_number: `WPC-SYN-${randomUUID().slice(0, 8)}`,
      customer_id: customerId,
      title: 'Synthetic Pest Service',
      service_date: '2026-11-21',
      due_date: '2026-11-21',
      subtotal: total,
      total,
      credit_applied: '0.00',
      amount_paid: '0.00',
      status: 'viewed',
      ...over,
    }).returning('*');
    return inv;
  }

  async function seedParkedNotice(over = {}) {
    const [notice] = await trx('inbound_payment_notices').insert({
      plaid_transaction_id: `ptx-syn-${randomUUID()}`,
      source: 'plaid_zelle',
      payer_name: 'Pat Synthdoe',
      payer_name_norm: 'patsynthdoe',
      amount_cents: 35000,
      received_at: parseETDateTime('2026-11-21T00:00'),
      status: 'parked',
      park_reason: 'stale_notice',
      claim_token: randomUUID(),
      candidates: JSON.stringify(over.candidates || []),
      created_at: over.created_at || new Date('2026-12-02T05:33:00Z'),
      ...over,
      ...(over.candidates ? { candidates: JSON.stringify(over.candidates) } : {}),
    }).returning('*');
    return notice;
  }

  test('filterLiveNoticeCandidates drops voided, paid, part-paid, and payer-billed candidates while keeping open self-pay invoices', async () => {
    const cust = await seedCustomer('Alex', 'Synthmercer');
    const [payer] = await trx('payers').insert({ display_name: 'Synthetic HOA' }).returning('*');
    const openInv = await seedInvoice(cust.id, { total: '350.00', status: 'viewed' });
    const voidInv = await seedInvoice(cust.id, { total: '350.00', status: 'void' });
    const paidInv = await seedInvoice(cust.id, { total: '350.00', status: 'paid', payment_method: 'zelle', paid_at: new Date('2026-11-22T15:00:00Z') });
    const partInv = await seedInvoice(cust.id, { total: '350.00', status: 'viewed', amount_paid: '50.00' });
    const payerInv = await seedInvoice(cust.id, { total: '350.00', status: 'viewed', payer_id: payer.id });

    const notice = await seedParkedNotice({
      candidates: [openInv, voidInv, paidInv, partInv, payerInv].map((inv) => ({
        invoice_id: inv.id,
        invoice_number: inv.invoice_number,
        customer_name: 'Alex Synthmercer',
        amount_due_cents: 35000,
        exact_amount: true,
      })),
    });

    const [filtered] = await parkedReview.filterLiveNoticeCandidates([notice], { database: trx });
    expect(filtered.candidates.map((c) => c.invoice_id)).toEqual([openInv.id]);
    expect(filtered.candidates[0]).toMatchObject({ amount_due_cents: 35000, exact_amount: true });
    expect(filtered.stale_candidates_filtered).toBe(4);
  });

  test('excludes paid Zelle invoices linked to applied/auto_applied/processing notices and mixed-tender part-paid invoices', async () => {
    const cust = await seedCustomer('Pat', 'Synthlinked');
    const linkedInv = await seedInvoice(cust.id, {
      total: '250.00', status: 'paid', payment_method: 'zelle', paid_at: parseETDateTime('2026-11-21T18:00'),
    });
    const processingInv = await seedInvoice(cust.id, {
      total: '250.00', status: 'paid', payment_method: 'zelle', paid_at: parseETDateTime('2026-11-21T18:10'),
    });
    const mixedInv = await seedInvoice(cust.id, {
      total: '250.00', status: 'paid', payment_method: 'zelle', paid_at: parseETDateTime('2026-11-21T18:20'),
    });
    await trx('inbound_payment_notices').insert([
      {
        plaid_transaction_id: `ptx-linked-${randomUUID()}`, source: 'plaid_zelle',
        payer_name: 'Pat Synthlinked', payer_name_norm: 'patsynthlinked', amount_cents: 25000,
        received_at: parseETDateTime('2026-11-21T00:00'), status: 'auto_applied',
        matched_invoice_id: linkedInv.id, matched_customer_id: cust.id,
        applied_at: new Date('2026-11-21T23:05:00Z'), claim_token: randomUUID(),
      },
      {
        plaid_transaction_id: `ptx-proc-${randomUUID()}`, source: 'plaid_zelle',
        payer_name: 'Pat Synthlinked', payer_name_norm: 'patsynthlinked', amount_cents: 25000,
        received_at: parseETDateTime('2026-11-21T00:00'), status: 'processing',
        matched_invoice_id: processingInv.id, matched_customer_id: cust.id, claim_token: randomUUID(),
      },
    ]);
    await trx('payments').insert([
      {
        customer_id: cust.id, amount: '100.00', status: 'paid', payment_date: '2026-11-20',
        description: `Invoice ${mixedInv.invoice_number} — cash (part payment)`,
        metadata: JSON.stringify({ invoice_id: mixedInv.id, partial_payment: true }),
      },
      {
        customer_id: cust.id, amount: '150.00', status: 'paid', payment_date: '2026-11-21',
        description: `Invoice ${mixedInv.invoice_number} — zelle`,
        metadata: JSON.stringify({ invoice_id: mixedInv.id, completes_part_payments: true, amount_paid_before: 100 }),
      },
    ]);
    const secondParked = await seedParkedNotice({
      payer_name: 'Pat Synthlinked', payer_name_norm: 'patsynthlinked', amount_cents: 25000,
    });

    const [enriched] = await parkedReview.attachRecentPaidZelleHints([secondParked], { database: trx });
    expect(enriched.recent_paid_zelle).toBeNull();
  });

  test('filterLiveNoticeCandidates refreshes customer identity/name-match from live rows and throws on payer-lookup outages', async () => {
    const cust = await seedCustomer('Jordan', 'Synthmerged');
    const openInv = await seedInvoice(cust.id, { total: '350.00', status: 'viewed' });
    const notice = await seedParkedNotice({
      payer_name: 'Pat Synthold',
      candidates: [{
        invoice_id: openInv.id, invoice_number: openInv.invoice_number,
        customer_id: randomUUID(), customer_name: 'Pat Synthold',
        amount_due_cents: 35000, exact_amount: true, name_match: true, last_name_match: true,
      }],
    });
    const [filtered] = await parkedReview.filterLiveNoticeCandidates([notice], { database: trx });
    expect(filtered.candidates[0]).toMatchObject({
      customer_id: cust.id, customer_name: 'Jordan Synthmerged', name_match: false, last_name_match: false,
    });

    const PayerService = require('../services/payer');
    const spy = jest.spyOn(PayerService, 'resolveForInvoice').mockRejectedValueOnce(new Error('payer lookup outage'));
    try {
      await expect(parkedReview.filterLiveNoticeCandidates([notice], { database: trx })).rejects.toThrow('payer lookup outage');
    } finally {
      spy.mockRestore();
    }
  });

  test('attaches factual unlinked Zelle hint (including prepaid metadata.method=zelle) while excluding payer-billed, 8-day-old, and non-Zelle invoices', async () => {
    const cust = await seedCustomer('Pat', 'Synthhint');
    const [hoa] = await trx('payers').insert({ display_name: 'Synthetic Payer HOA' }).returning('*');
    const paidInv = await seedInvoice(cust.id, {
      total: '250.00',
      status: 'paid',
      payment_method: 'zelle',
      paid_at: parseETDateTime('2026-11-21T18:02'),
    });
    // Scheduled-service prepayment shape: generic description without "Zelle",
    // structured tender stored in metadata.method = 'zelle' -> MUST be included!
    await trx('payments').insert({
      customer_id: cust.id,
      amount: '250.00',
      status: 'paid',
      payment_date: '2026-11-21',
      description: 'Prepaid service visit',
      metadata: JSON.stringify({ invoice_id: paidInv.id, method: 'zelle' }),
    });
    // Old prepayment received 20 days earlier (payment_recorded_at) but applied
    // on Nov 21 (paid_at) -> MUST be excluded from Nov 21 ±7d window!
    await seedInvoice(cust.id, {
      total: '100.00',
      status: 'paid',
      payment_method: 'zelle',
      payment_recorded_at: parseETDateTime('2026-11-01T15:00'),
      paid_at: parseETDateTime('2026-11-21T18:04'),
    });
    // Payer-billed (HOA) Zelle invoice -> excluded from homeowner payment hints!
    await seedInvoice(cust.id, {
      total: '100.00',
      status: 'paid',
      payment_method: 'zelle',
      payer_id: hoa.id,
      paid_at: parseETDateTime('2026-11-21T18:03'),
    });
    // 8 days earlier -> excluded; cash -> excluded
    await seedInvoice(cust.id, {
      total: '100.00',
      status: 'paid',
      payment_method: 'zelle',
      paid_at: parseETDateTime('2026-11-13T18:00'),
    });
    await seedInvoice(cust.id, {
      total: '100.00',
      status: 'paid',
      payment_method: 'cash',
      paid_at: parseETDateTime('2026-11-21T18:05'),
    });
    // Separate open invoice -> live open balance must be surfaced!
    await seedInvoice(cust.id, { total: '120.00', status: 'sent' });

    const notice = await seedParkedNotice({
      payer_name: 'Pat Synthhint',
      payer_name_norm: 'patsynthhint',
      amount_cents: 35000,
    });

    const [enriched] = await parkedReview.attachRecentPaidZelleHints([notice], { database: trx });
    expect(enriched.recent_paid_zelle).toMatchObject({
      ambiguous: false,
      match_kind: 'full_name',
      customer_id: cust.id,
      customer_name: 'Pat Synthhint',
      invoice_count: 1,
      total_paid_cents: 25000,
      overage_cents: 10000,
      multiple_parked_notices: false,
      open_balance_cents: 12000,
      open_invoice_count: 1,
      open_balance_complete: true,
    });
    expect(enriched.recent_paid_zelle.invoices[0].invoice_id).toBe(paidInv.id);
  });

  test('flags competing parked notices and listParkedZelleReviewSummary separates actionable rows from personal unlinked count', async () => {
    const cust = await seedCustomer('Pat', 'Synthcomp');
    await seedInvoice(cust.id, {
      total: '250.00',
      status: 'paid',
      payment_method: 'zelle',
      paid_at: parseETDateTime('2026-11-21T18:02'),
    });

    const older = await seedParkedNotice({
      payer_name: 'Pat Synthcomp',
      payer_name_norm: 'patsynthcomp',
      amount_cents: 35000,
      created_at: new Date('2026-12-02T05:33:00Z'),
    });
    const newer = await seedParkedNotice({
      payer_name: 'Pat Synthcomp',
      payer_name_norm: 'patsynthcomp',
      amount_cents: 35000,
      received_at: parseETDateTime('2026-11-22T00:00'),
      created_at: new Date('2026-12-05T05:33:00Z'),
    });
    await seedParkedNotice({
      payer_name: 'Personal Noncustomer',
      payer_name_norm: 'personalnoncustomer',
      amount_cents: 4500,
      park_reason: 'no_match',
      created_at: new Date('2026-12-01T05:33:00Z'),
    });

    const summary = await parkedReview.listParkedZelleReviewSummary({
      now: new Date('2026-12-19T10:00:00Z').getTime(),
      database: trx,
    });
    const ours = summary.actionable.filter((a) => a.id === older.id || a.id === newer.id);
    expect(ours.map((a) => a.id)).toEqual([older.id, newer.id]);
    expect(ours[0].daysParked).toBe(17);
    expect(ours[0].recentPaidZelle).toMatchObject({ multiple_parked_notices: true, competing_parked_count: 2 });
    expect(ours[1].recentPaidZelle).toMatchObject({ multiple_parked_notices: true, competing_parked_count: 2 });
    expect(summary.silentUnlinkedCount).toBeGreaterThanOrEqual(1);
    expect(summary.actionable.some((a) => a.payerName === 'Personal Noncustomer')).toBe(false);

    // Passing ONLY the older notice to attachRecentPaidZelleHints still detects
    // the competing parked notice across pages via loadCompetingParkedWindow.
    const [singlePage] = await parkedReview.attachRecentPaidZelleHints([older], { database: trx });
    expect(singlePage.recent_paid_zelle).toMatchObject({ multiple_parked_notices: true, competing_parked_count: 2 });
  });
});
