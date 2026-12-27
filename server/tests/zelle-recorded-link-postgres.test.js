// Real migrated PostgreSQL, synthetic records, rolled back after every test.
// Runs in the existing DB-gated CI step or the owning worktree's private QA DB.
//
// A Zelle credit that reaches the bank feed AFTER staff marked its invoice paid by Zelle on site (owner
// 2026-12-26): the hourly pass links it to that invoice, records no payment and sends nothing. Every
// case that is less than certain stays parked.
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
jest.mock('../services/notification-service', () => {
  const actual = jest.requireActual('../services/notification-service');
  actual.notifyAdmin = jest.fn(async () => ({ id: 'synthetic-notification' }));
  return actual;
});
jest.mock('../services/invoice-manual-payment', () => ({ recordManualPayment: jest.fn() }));

const { randomUUID } = require('node:crypto');
const logger = require('../services/logger');
const { recordManualPayment } = require('../services/invoice-manual-payment');
const NotificationService = require('../services/notification-service');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');

const HOUR = 3600 * 1000;
const PAYER = 'Quentin Zellefeedtest';
const dayStart = (offset) => parseETDateTime(`${etDateString(addETDays(new Date(), offset))}T00:00`);

postgres('linking a Zelle credit to the invoice staff already marked paid', () => {
  let database;
  let trx;
  let reconciler;
  let account;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    const url = new URL(connection);
    const localCI = ['localhost', '127.0.0.1'].includes(url.hostname);
    const ownedQA = process.env.WAVES_LOCAL_DEV === '1'
      && url.pathname === `/waves_qa_${String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '')}`;
    if (!localCI && !ownedQA) throw new Error('Use disposable CI or this worktree\'s private QA database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
    require('../models/db').connection = database;
    reconciler = require('../services/zelle-notice-reconciler');
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    delete process.env.GATE_ZELLE_BANK_RECONCILE;
    delete process.env.ZELLE_BARE_NAME_ACCOUNTS;
    trx = await database.transaction();
    require('../models/db').connection = trx;
    const [item] = await trx('plaid_items').insert({ item_id: `item-${randomUUID()}`, institution_name: 'Capital One', status: 'active' }).returning('id');
    account = `acct-bank-${randomUUID()}`;
    await trx('plaid_accounts').insert({
      plaid_item_id: item.id, account_id: account, mask: '0001', account_label: `synthetic-checking-${account.slice(-6)}`,
      account_type: 'bank', sync_from: '2026-01-01', enabled: true, created_at: new Date(Date.now() - 40 * 24 * HOUR),
    });
  });

  afterEach(async () => {
    delete process.env.GATE_ZELLE_BANK_RECONCILE;
    await trx.rollback();
    require('../models/db').connection = database;
  });

  afterAll(async () => {
    await database.destroy();
  });

  async function customer(first = 'Quentin', last = 'Zellefeedtest') {
    const id = randomUUID();
    await trx('customers').insert({
      id, first_name: first, last_name: last, email: `${id}@example.invalid`,
      phone: `fixture-${id.slice(0, 8)}`, address_line1: '100 Test Lane', city: 'Test City', zip: '00000', active: true,
    });
    return id;
  }

  async function invoice(customerId, over = {}) {
    const id = randomUUID();
    await trx('invoices').insert({
      id, customer_id: customerId, status: 'sent', subtotal: 520, total: 520, line_items: '[]',
      invoice_number: `TEST-${id.slice(0, 8)}`, token: randomUUID(), created_at: new Date(Date.now() - 48 * HOUR), ...over,
    });
    return id;
  }
  const paidByZelle = (customerId, over = {}) => invoice(customerId, {
    status: 'paid', payment_method: 'zelle', paid_at: new Date(), payment_recorded_at: new Date(), payment_recorded_by: 'Synthetic Staff', ...over,
  });

  async function credit({ payer = PAYER, amount = '520.00', offset = 0 } = {}) {
    const txnId = `ptx-${randomUUID()}`;
    await trx('bank_transactions').insert({
      account_label: `synthetic-checking-${account.slice(-6)}`, account_type: 'bank', txn_date: etDateString(addETDays(new Date(), offset)),
      description: 'Zelle', original_description: payer ? `Zelle money received from ${payer.toUpperCase()}` : 'Zelle', amount, direction: 'credit', source: 'plaid',
      row_hash: randomUUID().replace(/-/g, '').padEnd(64, '0'), plaid_transaction_id: txnId, plaid_account_id: account,
      created_at: new Date(Date.now() - HOUR),
    });
    return txnId;
  }

  // A credit an earlier pass (before this rule) already parked.
  async function parkedCredit({ reason = 'no_match', status = 'parked', offset = 0, ...rest } = {}) {
    const txnId = await credit({ offset, ...rest });
    const [row] = await trx('inbound_payment_notices').insert({
      plaid_transaction_id: txnId, source: reconciler.BANK_SOURCE, payer_name: PAYER, payer_name_norm: 'quentinzellefeedtest',
      amount_cents: 52000, received_at: dayStart(offset), status, park_reason: reason, claim_token: randomUUID(), candidates: '[]',
    }).returning('*');
    return row;
  }

  const noticeFor = (txnId) => trx('inbound_payment_notices').where({ plaid_transaction_id: txnId }).first();
  const noticeById = (id) => trx('inbound_payment_notices').where({ id }).first();
  const runPass = async () => {
    await reconciler.reconcileZelleBankFeed();
    expect(logger.error).not.toHaveBeenCalled();
  };

  test('marked paid on site, then the bank reports it: one pass links the two, records no payment, sends nothing', async () => {
    const customerId = await customer();
    const invoiceId = await paidByZelle(customerId);
    const before = await trx('invoices').where({ id: invoiceId }).first();
    const txnId = await credit();
    await runPass();
    expect(await noticeFor(txnId)).toMatchObject({
      status: 'auto_applied', park_reason: null, match_method: 'recorded_by_hand', matched_invoice_id: invoiceId,
      matched_customer_id: customerId, applied_by: reconciler.RECORDED_BY,
    });
    expect(recordManualPayment).not.toHaveBeenCalled();
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    expect(await trx('invoices').where({ id: invoiceId }).first()).toEqual(before);
    expect(await trx('payments').where({ customer_id: customerId })).toEqual([]);
  });

  test.each(['no_match', 'name_mismatch', 'stale_notice'])('a credit already parked as %s is linked and its review alert closes', async (reason) => {
    const invoiceId = await paidByZelle(await customer());
    const notice = await parkedCredit({ reason, offset: -6 });
    const [alert] = await trx('notifications').insert({
      recipient_type: 'admin', category: 'payment', title: 'synthetic', body: 'synthetic',
      metadata: JSON.stringify({ dedupeKey: reconciler.noticeAlertKey(notice.id) }),
    }).returning('id');
    await runPass();
    expect(await noticeById(notice.id)).toMatchObject({ status: 'auto_applied', matched_invoice_id: invoiceId });
    expect((await trx('notifications').where({ id: alert.id }).first()).metadata).toMatchObject({ autoCleared: true });
  });

  describe('stays parked', () => {
    const uncertain = {
      'the amounts differ by a cent': async () => { await paidByZelle(await customer(), { total: 519.99, subtotal: 519.99 }); },
      'only the last name matches': async () => { await paidByZelle(await customer('Rosalind')); },
      'it was marked paid 8 days away': async () => {
        const at = new Date(dayStart(-8).getTime() + 12 * HOUR);
        await paidByZelle(await customer(), { paid_at: at, payment_recorded_at: at });
      },
      'it was paid by check': async () => { await paidByZelle(await customer(), { payment_method: 'check' }); },
      'two paid invoices fit': async () => { const c = await customer(); await paidByZelle(c); await paidByZelle(c); },
      'the customer also owes the same amount on a draft': async () => { const c = await customer(); await paidByZelle(c); await invoice(c, { status: 'draft' }); },
      'a second transfer is waiting': async () => { await paidByZelle(await customer()); await parkedCredit(); },
      'staff ignored an earlier transfer for the same amount': async () => { await paidByZelle(await customer()); await parkedCredit({ status: 'ignored', offset: -2 }); },
      'a household member sent the same amount': async () => {
        await paidByZelle(await customer());
        const other = await parkedCredit({ payer: 'Rosalind Zellefeedtest' });
        await trx('inbound_payment_notices').where({ id: other.id }).update({ payer_name: 'Rosalind Zellefeedtest' });
      },
    };
    test.each(Object.entries(uncertain))('when %s', async (_name, seed) => {
      await seed();
      const notice = await parkedCredit();
      await runPass();
      expect(await noticeById(notice.id)).toMatchObject({ status: 'parked', park_reason: 'no_match', matched_invoice_id: null });
    });

    test('when the bank withdrew the credit', async () => {
      await paidByZelle(await customer());
      const notice = await parkedCredit();
      await trx('bank_transactions').where({ plaid_transaction_id: notice.plaid_transaction_id }).update({ suggestion: JSON.stringify({ plaidRemoved: true }) });
      await runPass();
      expect(await noticeById(notice.id)).toMatchObject({ status: 'parked' });
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining(`notice ${notice.id} not linked to a recorded payment: its bank row`));
    });

    test('when another transfer already took the invoice', async () => {
      const invoiceId = await paidByZelle(await customer());
      const first = await parkedCredit({ offset: -1 });
      await runPass();
      expect(await noticeById(first.id)).toMatchObject({ matched_invoice_id: invoiceId });
      const second = await credit();
      await runPass();
      expect(await noticeFor(second)).toMatchObject({ status: 'parked', park_reason: 'possible_duplicate', matched_invoice_id: null });
    });

    test('while the bank reconcile gate is off', async () => {
      await paidByZelle(await customer());
      const notice = await parkedCredit();
      process.env.GATE_ZELLE_BANK_RECONCILE = 'false';
      await runPass();
      expect(await noticeById(notice.id)).toMatchObject({ status: 'parked' });
    });
  });

  test.each([
    ['undone', { status: 'sent', payment_method: null, paid_at: null, payment_recorded_at: null }],
    ['replaced by a check', { payment_method: 'check' }],
  ])('when the recorded payment is %s, the transfer returns to review; a refund leaves it linked', async (_name, change) => {
    const invoiceId = await paidByZelle(await customer());
    const notice = await parkedCredit();
    await runPass();
    await trx('invoices').where({ id: invoiceId }).update({ status: 'refunded' });
    await runPass();
    expect(await noticeById(notice.id)).toMatchObject({ status: 'auto_applied', matched_invoice_id: invoiceId });
    await trx('invoices').where({ id: invoiceId }).update({ status: 'paid', ...change });
    await runPass();
    expect(await noticeById(notice.id)).toMatchObject({ status: 'parked', park_reason: 'no_match', matched_invoice_id: null, applied_at: null });
  });
});
