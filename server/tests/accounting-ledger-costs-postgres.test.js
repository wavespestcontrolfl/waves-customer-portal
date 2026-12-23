'use strict';

// Real PostgreSQL transaction (rolled back): costs the sync used to pass over must reach the Ledger once,
// on the right day. Dates sit in 2021 so nothing else in the database can fall inside the window.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { randomUUID } = require('crypto');
const { ensureSystemAccounts } = require('../services/accounting/coa-seed');
const { postJournalEntry, reverseJournalEntry } = require('../services/accounting/ledger');
const { syncSubledgersToGl } = require('../services/accounting/sync-bridge');

jest.setTimeout(60000);

const NOON = (day) => new Date(`${day}T16:00:00Z`);

postgres('costs the Ledger used to miss (real PostgreSQL)', () => {
  let database;
  let trx;
  let supplies;

  const sync = (over = {}) => syncSubledgersToGl({ fromDate: '2021-03-01', toDate: '2021-06-30', conn: trx, ...over });
  const insert = async (table, row) => (await trx(table).insert(row).returning('*'))[0];
  const expense = (day, dollars, over = {}) => insert('expenses', {
    description: 'Synthetic purchase', amount: dollars, tax_deductible_amount: dollars, expense_date: day, category_id: supplies,
    vendor_name: 'Synthetic Store', payment_method: 'card', created_at: NOON(day), updated_at: NOON(day), ...over,
  });
  // What the Ledger says about one source, as "day account cents".
  const booked = async (sourceId) => (await trx('gl_journal_lines as l')
    .join('gl_journal_entries as e', 'e.id', 'l.entry_id').join('gl_accounts as a', 'a.id', 'l.account_id')
    .where({ 'e.source_id': String(sourceId), 'e.status': 'posted' }).orderBy(['e.entry_number', 'l.line_order'])
    .select(trx.raw('e.entry_date::text as day'), 'a.code', trx.raw('(l.debit_cents - l.credit_cents)::int as cents')))
    .map((l) => `${l.day} ${l.code} ${l.cents}`);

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
    supplies = (await trx('gl_accounts').where({ code: '5200' }).first()).expense_category_id
      || (await insert('expense_categories', { name: `Synthetic Supplies ${randomUUID()}`, irs_line: '22' })).id;
    await trx('gl_accounts').where({ code: '5200' }).update({ expense_category_id: supplies });
    await postJournalEntry({
      entryDate: '2020-12-31', entryType: 'opening_balance', sourceType: 'opening_balance', memo: 'Synthetic opening',
      lines: [{ accountCode: '1010', debitCents: 10000, creditCents: 0 }, { accountCode: '3000', debitCents: 0, creditCents: 10000 }],
    }, { conn: trx });
  });

  afterEach(async () => { if (trx) await trx.rollback(); });
  afterAll(async () => { if (database) await database.destroy(); });

  test('a purchase typed in months late still posts once with its refund, but not one from before the opening balance or one already undone', async () => {
    const late = await expense('2021-01-10', 30);
    const refund = await insert('bank_transactions', {
      account_label: 'Synthetic Card', account_type: 'card', txn_date: '2021-02-20', description: 'SYNTHETIC STORE REFUND', amount: 10, direction: 'credit',
      row_hash: randomUUID(), status: 'refund_applied', suggestion: JSON.stringify({ refundAppliedTo: late.id }), matched_at: NOON('2021-02-20'), updated_at: NOON('2021-02-20'),
    });
    const beforeBooks = await expense('2020-11-10', 40);
    const undone = await expense('2021-01-12', 40);
    const { entry } = await postJournalEntry({
      entryDate: '2021-01-12', entryType: 'operational', sourceType: 'expense', sourceId: undone.id, idempotencyKey: `expense:${undone.id}`, memo: 'Synthetic purchase',
      lines: [{ accountCode: '5200', debitCents: 4000, creditCents: 0 }, { accountCode: '2000', debitCents: 0, creditCents: 4000 }],
    }, { conn: trx });
    await reverseJournalEntry(entry.id, { reversalDate: '2021-01-12', reason: 'Synthetic undo', conn: trx });

    await sync({ only: ['expenses'] });
    await sync({ only: ['expenses'] });

    expect(await booked(late.id)).toEqual(['2021-01-10 5200 4000', '2021-01-10 2000 -4000']);
    expect((await booked(refund.id)).sort()).toEqual(['2021-02-20 2000 1000', '2021-02-20 5200 -1000']);
    expect(await booked(beforeBooks.id)).toEqual([]);
    expect(await booked(undone.id)).toHaveLength(2);
  });

  test('Stripe own charges come out of Stripe Clearing, and an owner test payment is not a sale', async () => {
    const tester = await insert('customers', { first_name: 'Shakedown', last_name: 'Test Synthetic', phone: '+19415550100' });
    const stripe = (id, type, amount, fee, over = {}) => insert('stripe_payout_transactions', {
      stripe_txn_id: `txn_${id}_${randomUUID()}`, type, amount, fee, net: amount - fee, created_at_stripe: NOON('2021-03-09'), ...over,
    });
    const monthly = await stripe('monthly', 'stripe_fee', -1.5, 0);
    const climate = await stripe('climate', 'contribution', -0.25, 0);
    const own = await stripe('own', 'charge', 4.55, 0.43, { customer_id: tester.id });
    const free = await stripe('free', 'payment', 4.55, 0, { customer_id: tester.id });
    const sale = await stripe('sale', 'payment', 90, 0);

    await sync({ only: ['stripe_fees'] });

    expect(await booked(monthly.stripe_txn_id)).toEqual(['2021-03-09 5400 150', '2021-03-09 1050 -150']);
    expect(await booked(climate.stripe_txn_id)).toEqual(['2021-03-09 6010 25', '2021-03-09 1050 -25']);
    expect(await booked(own.stripe_txn_id)).toEqual(['2021-03-09 1050 412', '2021-03-09 5400 43', '2021-03-09 3000 -455']);
    expect(await booked(free.stripe_txn_id)).toEqual(['2021-03-09 1050 455', '2021-03-09 3000 -455']);
    expect(await booked(sale.stripe_txn_id)).toEqual([]);
  });

  test.each([
    ['on the day it was edited', false, '2021-05-10'],
    ['on the purchase day when a reopened month is redone', true, '2021-03-05'],
  ])('a changed purchase is corrected once, %s', async (_name, restate, day) => {
    const exp = await expense('2021-03-05', 50);
    await sync();
    await trx('expenses').where({ id: exp.id }).update({ amount: 60, tax_deductible_amount: 60, updated_at: NOON('2021-05-10') });

    await sync({ restate });
    await sync({ restate });

    expect((await booked(exp.id)).sort()).toEqual(['2021-03-05 5200 5000', '2021-03-05 2000 -5000', `${day} 5200 1000`, `${day} 2000 -1000`].sort());
  });

  test('`only` runs the named step and leaves the rest alone', async () => {
    const exp = await expense('2021-03-05', 50);
    const monthly = await insert('stripe_payout_transactions', {
      stripe_txn_id: `txn_${randomUUID()}`, type: 'stripe_fee', amount: -1.5, fee: 0, net: -1.5, created_at_stripe: NOON('2021-03-09'),
    });
    await sync({ only: ['stripe_fees'] });
    expect(await booked(exp.id)).toEqual([]);
    expect(await booked(monthly.stripe_txn_id)).toHaveLength(2);
  });
});
