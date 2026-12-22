'use strict';

// Real PostgreSQL transaction (rolled back): a register opened from a statement must add up to the figure that was
// tapped. Entries are posted in an isolated future year, so existing rows cannot change the sums.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { SYSTEM_CODES, ensureSystemAccounts } = require('../services/accounting/coa-seed');
const { postJournalEntry, getAccountRegister } = require('../services/accounting/ledger');
const { getProfitAndLoss, getBalanceSheet, getTrialBalance } = require('../services/accounting/statements');

jest.setTimeout(60000);
const PERIOD = { from: '2033-02-01', to: '2033-12-31' };

postgres('account register opened from a statement (real PostgreSQL)', () => {
  let database;
  let trx;
  let checking;
  let revenue;

  const post = (entryDate, entryType, basisScope, debitCode, creditCode, cents) => postJournalEntry({
    entryDate,
    entryType,
    basisScope,
    memo: `Synthetic ${entryType} ${basisScope}`,
    lines: [
      { accountCode: debitCode, debitCents: cents, creditCents: 0 },
      { accountCode: creditCode, debitCents: 0, creditCents: cents },
    ],
  }, { conn: trx });
  const register = (accountId, filters) => getAccountRegister(accountId, { ...filters, conn: trx });
  const line = (rows, code) => rows.find((row) => row.code === code);

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = process.env.WAVES_DATABASE_ENVIRONMENT === 'test'
      && /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) && !privateQa) {
      throw new Error('Use an isolated local/CI database or labeled private QA database');
    }
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });

  beforeEach(async () => {
    trx = await database.transaction();
    await ensureSystemAccounts(trx);
    ({ id: checking } = await trx('gl_accounts').where({ code: '1010' }).first('id'));
    ({ id: revenue } = await trx('gl_accounts').where({ code: '4000' }).first('id'));
    // Before the period, in it on both bases, accrual only and cash only, then the year-end close of 4000.
    await post('2033-01-15', 'operational', 'both', '1010', '4000', 10000);
    await post('2033-03-04', 'operational', 'both', '1010', '4000', 50000);
    await post('2033-03-05', 'adjusting', 'accrual_only', '1010', '4000', 20000);
    await post('2033-03-06', 'adjusting', 'cash_only', '1010', '4000', 7000);
    await post('2033-12-31', 'closing', 'both', '4000', SYSTEM_CODES.RETAINED_EARNINGS, 80000);
  });

  afterEach(async () => {
    if (trx) await trx.rollback();
  });

  afterAll(async () => {
    if (database) await database.destroy();
  });

  test('from profit and loss it leaves out closing and cash-only entries and starts from zero', async () => {
    const statement = await getProfitAndLoss({ ...PERIOD, conn: trx });
    const figure = line(statement.sections.revenue, '4000').amount_cents;
    const opened = await register(revenue, { ...PERIOD, statement: 'pnl' });
    expect(figure).toBe(70000);
    expect(opened).toMatchObject({ opening_balance_cents: 0, closing_balance_cents: figure, total: 2 });
    expect(opened.transactions.map((row) => row.running_balance_cents)).toEqual([50000, figure]);
  });

  test('from the balance sheet or trial balance it leaves out only cash-only entries', async () => {
    const sheet = await getBalanceSheet({ asOf: PERIOD.to, conn: trx });
    const trial = await getTrialBalance({ asOf: PERIOD.to, conn: trx });
    const cash = await register(checking, { to: PERIOD.to, statement: 'balance-sheet' });
    expect(cash.closing_balance_cents).toBe(line(sheet.sections.current_assets, '1010').amount_cents);

    const row = line(trial.rows, '4000');
    const closed = await register(revenue, { to: PERIOD.to, statement: 'trial-balance' });
    expect(closed.closing_balance_cents).toBe(row.credit_balance_cents - row.debit_balance_cents);
    expect(closed.transactions.map((entry) => entry.entry_type)).toContain('closing');

    // With a start date the entries before it are counted the same way.
    const dated = await register(checking, { ...PERIOD, statement: 'balance-sheet' });
    expect(dated.closing_balance_cents).toBe(cash.closing_balance_cents);
    expect(dated.closing_balance_cents - dated.opening_balance_cents).toBe(70000);
  });

  test('a contra account keeps the sign its statement shows', async () => {
    const { REV_REFUNDS_ALLOWANCES: refunds, OPEX_DEPRECIATION: expense, ACCUM_DEPRECIATION: accumulated } = SYSTEM_CODES;
    await post('2033-04-01', 'operational', 'both', refunds, '1010', 3000);
    await post('2033-04-30', 'depreciation', 'both', expense, accumulated, 4000);
    const opened = async (code, filters) => register((await trx('gl_accounts').where({ code }).first('id')).id, filters);

    const statement = await getProfitAndLoss({ ...PERIOD, conn: trx });
    const refunded = await opened(refunds, { ...PERIOD, statement: 'pnl' });
    expect(refunded.closing_balance_cents).toBe(-3000);
    expect(refunded.closing_balance_cents).toBe(line(statement.sections.revenue, refunds).amount_cents);
    expect(refunded.transactions.at(-1).running_balance_cents).toBe(-3000);

    const sheet = await getBalanceSheet({ asOf: PERIOD.to, conn: trx });
    const deducted = await opened(accumulated, { to: PERIOD.to, statement: 'balance-sheet' });
    expect(deducted.closing_balance_cents).toBeLessThan(0);
    expect(deducted.closing_balance_cents).toBe(line(sheet.sections.fixed_assets, accumulated).amount_cents);

    // The trial balance names the side (credit), so its register keeps the account's own direction.
    const own = await opened(accumulated, { to: PERIOD.to, statement: 'trial-balance' });
    expect(own.closing_balance_cents).toBe(-deducted.closing_balance_cents);
  });

  test('without a statement it holds every posted entry, and an unknown statement is refused', async () => {
    const all = await register(revenue, PERIOD);
    expect(all.total).toBe(4);
    expect(all.closing_balance_cents - all.opening_balance_cents).toBe(-3000);
    await expect(register(revenue, { ...PERIOD, statement: 'cash-flow' })).rejects.toMatchObject({ status: 400 });
  });
});
