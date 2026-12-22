'use strict';

// Real PostgreSQL transaction (rolled back): with the business checking and card linked to their live
// accounts, the sync must put every cost on the account that paid it, on the right day and exactly once.
// Dates sit in 2021 so nothing else in the database can fall inside the window.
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
const CHECKING = { account_label: 'synthetic-checking-1111', account_type: 'bank' };
const CARD = { account_label: 'synthetic-card-2222', account_type: 'card' };

postgres('Ledger sync against linked bank accounts (real PostgreSQL)', () => {
  let database;
  let trx;
  let supplies;

  const sync = (over = {}) => syncSubledgersToGl({ fromDate: '2021-03-01', toDate: '2021-06-30', conn: trx, ...over });
  const insert = async (table, row) => (await trx(table).insert(row).returning('*'))[0];
  const bankRow = (day, dollars, over = {}) => insert('bank_transactions', {
    ...CARD, txn_date: day, amount: Math.abs(dollars), direction: dollars < 0 ? 'debit' : 'credit',
    description: 'SYNTHETIC STORE', row_hash: randomUUID(), status: 'ignored', suggestion: '{}', updated_at: NOON(day), ...over,
  });
  const expense = (day, dollars, over = {}) => insert('expenses', {
    description: 'Synthetic purchase', amount: dollars, tax_deductible_amount: dollars, expense_date: day, category_id: supplies,
    vendor_name: 'Synthetic Store', payment_method: 'card', created_at: NOON(day), updated_at: NOON(day), ...over,
  });
  const matched = (exp, day, over = {}) => bankRow(day, -Number(exp.amount), { status: 'matched_expense', matched_expense_id: exp.id, matched_at: NOON(day), ...over });
  // What the Ledger says about one source, as "day account cents (+bank row)".
  const booked = async (sourceId) => (await trx('gl_journal_lines as l')
    .join('gl_journal_entries as e', 'e.id', 'l.entry_id').join('gl_accounts as a', 'a.id', 'l.account_id')
    .where({ 'e.source_id': String(sourceId), 'e.status': 'posted' }).orderBy(['e.entry_number', 'l.line_order'])
    .select(trx.raw('e.entry_date::text as day'), 'a.code', trx.raw('(l.debit_cents - l.credit_cents)::int as cents'), 'l.bank_transaction_id'))
    .map((l) => `${l.day} ${l.code} ${l.cents}${l.bank_transaction_id ? ' bank' : ''}`);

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
    const item = await insert('plaid_items', { item_id: randomUUID(), institution_name: 'Synthetic Bank' });
    for (const [code, acct, mask] of [
      ['1010', CHECKING, '1111'], ['2000', CARD, '2222'], ['3000', { account_label: 'synthetic-checking-1234', account_type: 'bank' }, '1234'],
    ]) {
      const live = await insert('plaid_accounts', { ...acct, mask, plaid_item_id: item.id, account_id: randomUUID(), name: `Synthetic ${mask}`, sync_from: '2021-01-01' });
      await trx('gl_accounts').where({ code }).update({ plaid_account_id: live.id });
    }
    await postJournalEntry({
      entryDate: '2020-12-31', entryType: 'opening_balance', sourceType: 'opening_balance', memo: 'Synthetic opening',
      lines: [
        { accountCode: '1010', debitCents: 10000, creditCents: 0 }, { accountCode: '2000', debitCents: 0, creditCents: 4000 },
        { accountCode: '3000', debitCents: 0, creditCents: 6000 },
      ],
    }, { conn: trx });
  });

  afterEach(async () => { if (trx) await trx.rollback(); });
  afterAll(async () => { if (database) await database.destroy(); });

  test('each purchase lands on what paid it: the business card, or the owner', async () => {
    const onCard = await expense('2021-03-05', 50);
    await matched(onCard, '2021-03-05');
    const byOwner = await expense('2021-03-06', 20, { payment_method: 'owner_paid' });
    const onPersonalCard = await expense('2021-03-07', 30);
    await matched(onPersonalCard, '2021-03-07', { account_label: 'synthetic-personal-card-9999' });

    const run = await sync();

    expect(run.expenses.errors).toEqual([]);
    expect(await booked(onCard.id)).toEqual(['2021-03-05 5200 5000', '2021-03-05 2000 -5000 bank']);
    expect(await booked(byOwner.id)).toEqual(['2021-03-06 5200 2000', '2021-03-06 3000 -2000']);
    expect(await booked(onPersonalCard.id)).toEqual(['2021-03-07 5200 3000', '2021-03-07 3000 -3000 bank']);
    expect((await sync()).expenses).toMatchObject({ posted: 0, adjusted: 0 });
  });

  test('a purchase first booked to checking moves to the card on the day it was matched, and the card line carries the bank row', async () => {
    const exp = await expense('2021-03-05', 50, { payment_method: 'invoice' });
    await sync();
    await matched(exp, '2021-03-05', { matched_at: NOON('2021-05-10'), updated_at: NOON('2021-05-10') });

    await sync();

    expect((await booked(exp.id)).sort()).toEqual([
      '2021-03-05 1010 -5000', '2021-03-05 5200 5000', '2021-05-10 1010 5000', '2021-05-10 2000 -5000 bank',
    ].sort());
  });

  test('a purchase that moves to the payroll account puts the bank row on that account only', async () => {
    const live = await insert('plaid_accounts', {
      account_label: 'synthetic-payroll-3333', account_type: 'bank', mask: '3333', account_id: randomUUID(), name: 'Synthetic 3333', sync_from: '2021-01-01',
      plaid_item_id: (await trx('plaid_items').where({ institution_name: 'Synthetic Bank' }).first('id')).id,
    });
    await trx('gl_accounts').where({ code: '1020' }).update({ plaid_account_id: live.id });
    const exp = await expense('2021-03-05', 50, { payment_method: 'invoice' });
    await sync();
    await matched(exp, '2021-03-05', { account_label: 'synthetic-payroll-3333', account_type: 'bank', matched_at: NOON('2021-05-10'), updated_at: NOON('2021-05-10') });

    await sync();

    expect((await booked(exp.id)).sort()).toEqual([
      '2021-03-05 1010 -5000', '2021-03-05 5200 5000', '2021-05-10 1010 5000', '2021-05-10 1020 -5000 bank',
    ].sort());
  });

  test('a card payment that checking cleared first counts from the day the card received it, past a matched card statement', async () => {
    const card = await trx('gl_accounts').where({ code: '2000' }).first('id');
    await insert('gl_reconciliations', { account_id: card.id, statement_end_date: '2021-03-31', ending_balance_cents: 0, status: 'reconciled' });
    const fromChecking = await bankRow('2021-03-31', -250, { ...CHECKING, description: 'CAPITAL ONE' });
    await bankRow('2021-04-02', 250, { description: 'CAPITAL ONE MOBILE PYMT' });

    await sync();

    expect(await booked(fromChecking.id)).toEqual(['2021-04-02 2000 25000 bank', '2021-04-02 1010 -25000 bank']);
  });

  test('a card payment posts once, on the day the card received it, with both bank rows on it', async () => {
    const onCard = await bankRow('2021-03-08', 250, { description: 'CAPITAL ONE MOBILE PYMT' });
    const fromChecking = await bankRow('2021-03-10', -250, { ...CHECKING, description: 'CAPITAL ONE' });
    const toOwner = await bankRow('2021-03-11', -75, { ...CHECKING, description: 'TRANSFER WITHDRAWAL To ....1234' });

    await sync();

    expect(await booked(fromChecking.id)).toEqual(['2021-03-08 2000 25000 bank', '2021-03-08 1010 -25000 bank']);
    expect(await booked(onCard.id)).toEqual([]);
    expect(await booked(toOwner.id)).toEqual(['2021-03-11 3100 7500', '2021-03-11 1010 -7500 bank']);
    expect((await sync()).bank_flows).toMatchObject({ posted: 0, adjusted: 0, reversed: 0 });
  });

  test('a card payment posted before its card row was paired gets that row, and nothing posts twice', async () => {
    await bankRow('2021-03-08', 250, { description: 'CAPITAL ONE MOBILE PYMT' });
    const fromChecking = await bankRow('2021-03-10', -250, { ...CHECKING, description: 'CAPITAL ONE' });
    await postJournalEntry({
      entryDate: '2021-03-10', entryType: 'transfer', sourceType: 'bank_flow', sourceId: fromChecking.id, idempotencyKey: `bank-flow:bt:${fromChecking.id}`, memo: 'Synthetic payoff',
      lines: [{ accountCode: '2000', debitCents: 25000, creditCents: 0 }, { accountCode: '1010', debitCents: 0, creditCents: 25000, bankTransactionId: fromChecking.id }],
    }, { conn: trx });

    await sync();

    expect(await booked(fromChecking.id)).toEqual(['2021-03-10 2000 25000 bank', '2021-03-10 1010 -25000 bank']);
  });

  test('a card payment the opening card balance already holds does not post again when checking clears it later', async () => {
    await bankRow('2020-12-30', 250, { description: 'CAPITAL ONE MOBILE PYMT' });
    const covered = await bankRow('2021-01-02', -250, { ...CHECKING, description: 'CAPITAL ONE' });
    await bankRow('2021-01-05', 80, { description: 'CAPITAL ONE MOBILE PYMT' });
    const later = await bankRow('2021-01-06', -80, { ...CHECKING, description: 'CAPITAL ONE' });

    await sync({ fromDate: '2021-01-01' });

    expect(await booked(covered.id)).toEqual([]);
    expect(await booked(later.id)).toEqual(['2021-01-05 2000 8000 bank', '2021-01-05 1010 -8000 bank']);
  });

  test.each([
    ['on the day its earlier cost entry was undone', false, '2021-05-20'],
    ['on the bank day once that undo entry was itself taken back', true, '2021-03-12'],
  ])('a home office bill leaves the business books as a draw %s', async (_name, undoTakenBack, day) => {
    const home = await insert('expense_categories', { name: `Synthetic Home ${randomUUID()}`, irs_line: '30' });
    const bill = await expense('2021-03-12', 60, { category_id: home.id });
    const paid = await matched(bill, '2021-03-12', CHECKING);
    const { entry } = await postJournalEntry({
      entryDate: '2021-03-12', entryType: 'operational', sourceType: 'expense', sourceId: bill.id, idempotencyKey: `expense:${bill.id}`, memo: 'Synthetic bill',
      lines: [{ accountCode: '5200', debitCents: 6000, creditCents: 0 }, { accountCode: '1010', debitCents: 0, creditCents: 6000 }],
    }, { conn: trx });
    const undo = await reverseJournalEntry(entry.id, { reversalDate: '2021-05-20', reason: 'Synthetic undo', conn: trx });
    if (undoTakenBack) await reverseJournalEntry(undo.reversal.id, { reversalDate: '2021-05-20', reason: 'Synthetic redo', conn: trx });

    await sync();

    expect(await booked(paid.id)).toEqual([`${day} 3100 6000`, `${day} 1010 -6000 bank`]);
  });
});
