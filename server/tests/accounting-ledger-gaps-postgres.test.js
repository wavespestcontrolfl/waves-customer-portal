'use strict';

// Real PostgreSQL transaction (rolled back): the monthly close check must name what the Ledger and the
// linked bank accounts do not share, and stay quiet about what is new, unreviewed or cancels out. Dates
// sit in 2021 so nothing else in the database can fall inside the window.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { randomUUID } = require('crypto');
const { ensureSystemAccounts } = require('../services/accounting/coa-seed');
const { postJournalEntry, reverseJournalEntry } = require('../services/accounting/ledger');
const { getLedgerGaps } = require('../services/accounting/ledger-gaps');
const { PAY_RUN_CATEGORY_NAME } = require('../services/pay-run-books');

jest.setTimeout(60000);

const NOON = (day) => new Date(`${day}T16:00:00Z`);

postgres('Ledger to bank gaps for the close packet (real PostgreSQL)', () => {
  let database;
  let trx;
  let card;

  const insert = async (table, row) => (await trx(table).insert(row).returning('*'))[0];
  const bankRow = (day, dollars, over = {}) => insert('bank_transactions', {
    account_label: 'synthetic-card-2222', account_type: 'card', txn_date: day, amount: Math.abs(dollars), direction: dollars < 0 ? 'debit' : 'credit',
    description: 'SYNTHETIC STORE', row_hash: randomUUID(), status: 'ignored', suggestion: '{}', ...over,
  });
  // One Ledger entry of `cents` that takes money from `credit`, tied to a bank row when it has one.
  const book = (day, cents, { sourceType = 'expense', sourceId = randomUUID(), debit = '5200', credit = '2000', bankTransactionId = null } = {}) => postJournalEntry({
    entryDate: day, entryType: 'operational', sourceType, sourceId, idempotencyKey: `${sourceType}:${sourceId}`, memo: 'Synthetic',
    lines: [{ accountCode: debit, debitCents: cents, creditCents: 0 }, { accountCode: credit, debitCents: 0, creditCents: cents, bankTransactionId }],
  }, { conn: trx });
  const gaps = (over = {}) => getLedgerGaps({ from: '2021-03-01', to: '2021-03-31', now: NOON('2021-04-20'), conn: trx, ...over });
  const account = async (code, over) => (await gaps(over)).accounts.find((row) => row.code === code);

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = process.env.WAVES_DATABASE_ENVIRONMENT === 'test' && /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) && !privateQa) {
      throw new Error('Use an isolated local/CI database or labeled private QA database');
    }
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });

  beforeEach(async () => {
    trx = await database.transaction();
    await ensureSystemAccounts(trx);
    const item = await insert('plaid_items', { item_id: randomUUID(), institution_name: 'Synthetic Bank' });
    for (const [code, type, mask] of [['1010', 'bank', '1111'], ['2000', 'card', '2222']]) {
      const live = await insert('plaid_accounts', {
        plaid_item_id: item.id, account_id: randomUUID(), name: `Synthetic ${mask}`, mask, account_type: type, sync_from: '2021-01-01',
        account_label: type === 'card' ? 'synthetic-card-2222' : 'synthetic-checking-1111',
      });
      await trx('gl_accounts').where({ code }).update({ plaid_account_id: live.id });
      if (type === 'card') card = live;
    }
  });

  afterEach(async () => { if (trx) await trx.rollback(); });
  afterAll(async () => { if (database) await database.destroy(); });

  test('a purchase on both sides is no gap, from the live feed or an imported statement', async () => {
    const imported = await bankRow('2021-03-05', -50, { status: 'matched_expense' });
    const live = await bankRow('2021-03-06', -20, { status: 'matched_expense', account_label: 'renamed-card', plaid_account_id: card.account_id });
    await book('2021-03-05', 5000, { bankTransactionId: imported.id });
    await book('2021-03-06', 2000, { bankTransactionId: live.id });
    expect(await account('2000')).toMatchObject({ bank_rows: 0, bank_cents: 0, ledger_lines: 0, ledger_cents: 0 });
  });

  test('names bank rows the Ledger is missing, but not unreviewed ones, payouts, or rows of an account nobody linked', async () => {
    await bankRow('2021-03-03', -12);
    await bankRow('2021-03-06', 300);
    await bankRow('2021-03-08', -300, { description: 'Returned Mobile ACH Payment' });
    await bankRow('2021-03-04', -99, { status: 'unmatched' });
    await bankRow('2021-03-04', -77, { account_label: 'synthetic-personal-card-9999' });
    const payout = await insert('stripe_payouts', { stripe_payout_id: `po_${randomUUID()}`, amount: 40, status: 'paid' });
    await bankRow('2021-03-09', 40, { status: 'matched_payout', matched_payout_id: payout.id });
    expect(await account('2000')).toMatchObject({ bank_rows: 3, bank_cents: -1200, ledger_lines: 0 });
  });

  test('names Ledger purchases the bank never showed once 10 days have passed, and not ones already undone', async () => {
    await book('2021-03-05', 5000);
    await book('2021-03-15', 800);
    const undone = await book('2021-03-07', 700);
    await reverseJournalEntry(undone.entry.id, { reversalDate: '2021-03-07', reason: 'Synthetic undo', conn: trx });
    expect(await account('2000', { now: NOON('2021-03-20') })).toMatchObject({ ledger_lines: 1, ledger_cents: -5000 });
    expect(await account('2000')).toMatchObject({ ledger_lines: 2, ledger_cents: -5800 });
  });

  test('a customer payment the bank never showed is a gap until a transfer traces where it went', async () => {
    const payment = randomUUID();
    await book('2021-03-05', 14900, { sourceType: 'payment', sourceId: payment, debit: '1010', credit: '1100' });
    expect(await account('1010')).toMatchObject({ ledger_lines: 1, ledger_cents: 14900 });
    await book('2021-03-05', 14900, { sourceType: 'transfer', sourceId: payment, debit: '3100', credit: '1010' });
    expect(await account('1010')).toMatchObject({ ledger_lines: 0, ledger_cents: 0 });
  });

  test('counts expenses with nothing left in the Ledger, leaving out home office, depreciation and pay runs', async () => {
    const category = async (name, irs_line) => (await insert('expense_categories', { name: `${name} ${randomUUID()}`, irs_line })).id;
    const spend = (category_id, over = {}) => insert('expenses', { description: 'Synthetic', amount: 10, expense_date: '2021-03-05', category_id, ...over });
    const posted = await spend(await category('Supplies', '22'));
    await spend(await category('Supplies', '22'));
    await spend(null);
    await spend(await category('Home', '30'));
    await spend(await category('Depreciation', '13'));
    const payRuns = await trx('expense_categories').where({ name: PAY_RUN_CATEGORY_NAME }).first('id');
    await spend(payRuns?.id || (await insert('expense_categories', { name: PAY_RUN_CATEGORY_NAME, irs_line: '26' })).id);
    await spend(await category('Supplies', '22'), { expense_date: '2021-04-05' });
    await book('2021-03-05', 1000, { sourceId: posted.id });
    expect((await gaps()).unposted_expenses).toBe(2);
    const undone = await spend(await category('Supplies', '22'));
    const { entry } = await book('2021-03-05', 1000, { sourceId: undone.id });
    expect((await gaps()).unposted_expenses).toBe(2);
    await reverseJournalEntry(entry.id, { reversalDate: '2021-03-05', reason: 'Synthetic undo', conn: trx });
    expect((await gaps()).unposted_expenses).toBe(3);
  });

  describe('Stripe Clearing against the balance Stripe itself holds', () => {
    // Stripe's list last refreshed at 8 PM on March 10; the packet is built the next morning.
    const REFRESHED = new Date('2021-03-11T01:00:00Z');
    const NEXT_MORNING = new Date('2021-03-11T12:22:00Z');
    let before;

    const stripeGap = async (now = NEXT_MORNING) => (await gaps({ now })).stripe_gap_cents - before;
    const stripeRow = (type, net, madeAt, over = {}) => insert('stripe_payout_transactions', {
      stripe_txn_id: `txn_${randomUUID()}`, type, amount: net, fee: 0, net, created_at_stripe: madeAt, created_at: REFRESHED, ...over,
    });
    const payment = async (amount, madeAt, status = 'paid', over = {}) => {
      const customer = await insert('customers', { first_name: 'Synthetic', last_name: 'Payer', phone: '+19415550101' });
      return insert('payments', {
        customer_id: customer.id, amount, status, processor: 'stripe', payment_date: '2021-03-10', description: 'Synthetic', created_at: madeAt, updated_at: madeAt, ...over,
      });
    };
    const bookPayment = (row) => book('2021-03-10', Number(row.amount) * 100, { sourceType: 'payment', sourceId: row.id, debit: '1050', credit: '1100' });
    const payout = (amount, madeAt, status, over = {}) => insert('stripe_payouts', {
      stripe_payout_id: `po_${randomUUID()}`, amount, status, created_at_stripe: madeAt, arrival_date: madeAt, synced_at: madeAt, ...over,
    });

    // One sale both sides have; everything else in this transaction's list is cleared first.
    beforeEach(async () => {
      await trx('stripe_payout_transactions').del();
      before = 0;
      before = await stripeGap();
      await bookPayment(await payment(100, NOON('2021-03-09')));
      await stripeRow('charge', 100, NOON('2021-03-09'));
    });

    test('is level when both have the sale, and off by a charge the Ledger never took', async () => {
      expect(await stripeGap()).toBe(0);
      await stripeRow('contribution', -0.35, NOON('2021-03-10'));
      expect(await stripeGap()).toBe(35);
    });

    test.each([
      ['payment', async (at) => (await payment(80, at)).id, 8000],
      ['estimate deposit', async (at) => (await insert('estimate_deposits', {
        estimate_id: (await insert('estimates', {})).id, amount: 80, status: 'received', stripe_payment_intent_id: `pi_${randomUUID()}`, received_at: at,
      })).id, 8000],
      ['invoice paid without a payment row', async (at) => `gap:${(await insert('invoices', {
        invoice_number: `SYN-${randomUUID().slice(0, 8)}`, token: randomUUID(), customer_id: (await payment(1, NOON('2021-03-01'), 'failed')).customer_id, total: 80, status: 'paid', paid_at: at,
      })).id}`, 8000],
      ['payout', async (at) => (await payout(80, at, 'paid')).id, -8000],
    ])('a late evening %s is not a gap until Stripe had time to list it', async (_name, make, cents) => {
      const sourceId = await make(new Date('2021-03-11T03:30:00Z'));
      await book('2021-03-11', 8000, cents > 0
        ? { sourceType: 'payment', sourceId, debit: '1050', credit: '1100' }
        : { sourceType: 'stripe_payout', sourceId, debit: '1010', credit: '1050' });
      expect(await stripeGap()).toBe(0);
      expect(await stripeGap(NOON('2021-03-14'))).toBe(cents);
    });

    test('a sale after the last Ledger run waits for the next one, but not forever', async () => {
      const soon = new Date(Date.now() + 60 * 60 * 1000);
      await stripeRow('charge', 45, soon, { created_at: new Date(soon.getTime() + 60 * 60 * 1000) });
      expect(await stripeGap()).toBe(0);
      expect(await stripeGap(new Date(soon.getTime() + 3 * 24 * 60 * 60 * 1000))).toBe(-4500);
    });

    test('bank payments still clearing and payouts on their way are not a gap, a paid one that never posted is', async () => {
      await payment(60, NOON('2021-03-08'), 'processing');
      await stripeRow('payment', 60, NOON('2021-03-08'));
      await payout(25, NOON('2021-03-10'), 'in_transit');
      await stripeRow('payout', -25, NOON('2021-03-10'));
      await payment(70, NOON('2021-03-05'), 'paid', { updated_at: new Date('2021-03-11T10:00:00Z') });
      await stripeRow('payment', 70, NOON('2021-03-05'));
      expect(await stripeGap()).toBe(0);
      await payment(90, NOON('2021-03-06'));
      await stripeRow('charge', 90, NOON('2021-03-06'));
      expect(await stripeGap()).toBe(-9000);
    });
  });
});
