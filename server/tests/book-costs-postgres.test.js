// The Costs screen's lines and the EBITDA they lead to, and moving a charge between categories, against real PostgreSQL
// (one rolled-back transaction per test). All names and numbers are synthetic. No network, no spend, no customer.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { getBookCosts, getBookEbitda, monthRange } = require('../services/book-costs');
const { acquirePeriodLock } = require('../services/accounting/ledger');
const { moveExpense } = require('../services/expense-category-move');

jest.setTimeout(60000);
const NOW = new Date('2003-12-20T17:00:00Z');

postgres('book costs (live Postgres)', () => {
  let database;
  let trx;
  beforeAll(() => {
    const target = new URL(process.env.DATABASE_URL);
    const local = ['localhost', '127.0.0.1'].includes(target.hostname);
    if (!local || !(target.pathname === '/waves_test' || target.pathname.startsWith('/waves_qa_'))) throw new Error('Use the isolated test database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  afterAll(async () => { if (database) await database.destroy(); });
  beforeEach(async () => { trx = await database.transaction(); });
  afterEach(async () => { await trx.rollback(); });

  const categoryId = async (name) => (await trx('expense_categories').where({ name }).first('id')).id;
  const expense = async (name, amount, date, fields = {}) => {
    const [row] = await trx('expenses').insert({
      category_id: name ? await categoryId(name) : null, description: `Sample ${name}`, vendor_name: `Vendor ${amount}`, amount, tax_deductible_amount: amount, expense_date: date, tax_year: Number(date.slice(0, 4)), ...fields,
    }).returning('id');
    return row.id;
  };
  const costs = (month) => getBookCosts(trx, monthRange(month, NOW), NOW);
  const amounts = (lines) => Object.fromEntries(lines.map((line) => [line.label, line.amount]));

  test('every booked cost is in one line, home and interest are left out, and the lines add up to EBITDA', async () => {
    await expense('Supplies', '300.00', '2003-12-01');
    await expense('Software & Technology', '50.25', '2003-12-02');
    await expense('AI Tools', '100.00', '2003-12-20');
    await expense('Utilities', '100.00', '2003-12-05', { tax_deductible_amount: '80.00' }); // 20 of it is home use
    await expense('Meals & Entertainment', '30.00', '2003-12-05', { tax_deductible_amount: '15.00' }); // a tax limit, still a full cost
    await expense(null, '15.00', '2003-12-05');
    await expense('Home Office', '2000.00', '2003-12-05');
    await expense('Interest', '366.56', '2003-12-05');
    await expense('Utilities', '999.00', '2003-12-21'); // tomorrow: out
    await expense('Utilities', '999.00', '2003-11-30');
    const month = await costs();
    expect(amounts(month.lines)).toEqual({ 'Job supplies': 300, 'Software and AI': 150.25, 'Phone and internet': 80, 'Meals & Entertainment': 30, Uncategorized: 15 });
    expect(amounts(month.leftOut)).toEqual({ 'Home rent and bills': 2020, 'Interest and van loan': 366.56 });
    expect(month.ebitda).toBeCloseTo(month.revenue - 575.25, 2);
    for (const line of [...month.lines, ...month.leftOut]) {
      expect(line.charges.reduce((sum, charge) => sum + charge.amount, 0)).toBeCloseTo(line.amount, 2);
    }
    const card = await getBookEbitda(trx, NOW);
    expect(card).toMatchObject({ ebitda: month.ebitda, period: { from: '2003-12-01', to: '2003-12-20' } });
    expect(month.software.at(-1)).toEqual({ month: '2003-12', amount: 150.25 });
  });

  test('only what an ad platform charged is Ads; the rest of the category is Other marketing', async () => {
    const marketing = (vendor_name, amount, date = '2003-12-05') => expense('Advertising & Marketing', amount, date, { vendor_name, description: vendor_name });
    for (const [vendor, amount] of [['Google ADS3393936713', '36.88'], ['ADS7636809139', '100.00'], ['GOOGLE *ADS1234567', '1.00'], ['FACEBK *AB12CD', '2.00']]) await marketing(vendor, amount);
    for (const [vendor, amount] of [['Zelle money sent to Wrap Shop LLC', '2000.00'], ['ADSLY.IO', '12.00'], ['Chamber of Commerce', '490.00']]) await marketing(vendor, amount);
    await expense('Software & Technology', '5.00', '2003-12-05', { vendor_name: 'GOOGLE *ADS1234567' }); // booked elsewhere by a person: it stays there
    await marketing('ADS7636809139', '55.00', '2003-11-05');
    const month = await costs();
    expect(amounts(month.lines)).toEqual({ 'Other marketing': 2502, Ads: 139.88, 'Software and AI': 5 });
    for (const line of month.lines) expect(line.charges.reduce((sum, charge) => sum + charge.amount, 0)).toBeCloseTo(line.amount, 2);
    const card = await getBookEbitda(trx, NOW); // the Dashboard says the same
    expect([amounts(card.lines), card.ebitda]).toEqual([amounts(month.lines), month.ebitda]);
    expect(month.ebitda).toBeCloseTo(month.revenue - 2646.88, 2);
    expect(amounts((await costs('2003-11')).lines)).toEqual({ Ads: 55 }); // nothing else in the category: no empty line
  });

  test('a job is named on its line once it has run, and says when it is failing', async () => {
    await trx('job_health').whereIn('job_name', ['plaid-bank-sync', 'weekly-buy-list', 'vendor-order-dispatch', 'purchase-receipt-restock']).del();
    await trx('job_health').insert([{ job_name: 'plaid-bank-sync' }, { job_name: 'weekly-buy-list', consecutive_failures: 2 }]);
    await expense('Supplies', '10.00', '2003-12-01');
    expect((await costs()).lines[0].jobs).toEqual([{ name: 'Bank sync', failing: false }, { name: 'Buy list', failing: true }]);
  });

  test('a past month reads to its last day, and only the last twelve can be picked', async () => {
    await expense('Utilities', '40.00', '2003-11-30');
    expect((await costs('2003-11')).lines).toMatchObject([{ label: 'Phone and internet', amount: 40 }]);
    expect(monthRange('2003-01', NOW)).toMatchObject({ start: '2003-01-01', end: '2003-01-31', running: false });
    for (const month of ['2002-12', '2004-01', '2003-13', 'x']) expect(monthRange(month, NOW)).toBeNull();
  });

  test('both screens warn while refunds and card fees lag', async () => {
    const synced = async (at) => {
      await trx('stripe_sync_state').where({ sync_type: 'balance_transactions' }).del();
      if (at) await trx('stripe_sync_state').insert({ sync_type: 'balance_transactions', last_sync_at: at });
      return [(await costs()).warning, (await getBookEbitda(trx, NOW)).warning, (await costs('2003-11')).warning];
    };
    const late = expect.stringMatching(/not up to date/);
    const missing = expect.stringMatching(/are missing/);
    expect(await synced(null)).toEqual([missing, missing, missing]);
    expect(await synced('2003-12-19T17:00:00Z')).toEqual([null, null, null]);
    expect(await synced('2003-12-18T17:00:00Z')).toEqual([late, late, null]);
    expect(await synced('2003-11-30T17:00:00Z')).toEqual([late, late, late]);
  });

  test('a move waits for a month being closed', async () => {
    const id = await expense('Insurance', '100.00', '2003-12-05');
    const closing = await database.transaction();
    try {
      await acquirePeriodLock(closing, '2003-12');
      await trx.raw("SET LOCAL lock_timeout = '200ms'");
      await expect(moveExpense(trx, id, await categoryId('Supplies'))).rejects.toMatchObject({ code: '55P03' });
    } finally {
      await closing.rollback();
    }
    expect(await moveExpense(trx, id, await categoryId('Supplies'))).toMatchObject({ to: 'Supplies' });
  });

  test('moving a charge changes its line and EBITDA, and its deductible follows the new category', async () => {
    const id = await expense('Insurance', '100.00', '2003-12-05');
    const before = await costs();
    expect(await moveExpense(trx, id, await categoryId('Home Office'))).toEqual({ from: 'Insurance', to: 'Home Office' });
    const after = await costs();
    expect(after.ebitda).toBeCloseTo(before.ebitda + 100, 2);
    expect(amounts(after.leftOut)).toEqual({ 'Home rent and bills': 100 });
    await moveExpense(trx, id, await categoryId('Meals & Entertainment'));
    expect(Number((await trx('expenses').where({ id }).first()).tax_deductible_amount)).toBe(50);
    await moveExpense(trx, id, await categoryId('Insurance'));
    expect(Number((await trx('expenses').where({ id }).first()).tax_deductible_amount)).toBe(100);
    const byHand = await expense('Insurance', '100.00', '2003-12-05', { tax_deductible_amount: '30.00' });
    await moveExpense(trx, byHand, await categoryId('Utilities'));
    expect(Number((await trx('expenses').where({ id: byHand }).first()).tax_deductible_amount)).toBe(30);
  });

  test('a filed year, a closed month, payroll and depreciation refuse a move, and nothing changes', async () => {
    const supplies = await categoryId('Supplies');
    const id = await expense('Utilities', '20.00', '2003-12-05');
    const refused = async (expenseId, to, status) => {
      const row = () => trx('expenses').where({ id: expenseId }).first('category_id');
      const before = await row();
      await expect(moveExpense(trx, expenseId, to)).rejects.toMatchObject({ status });
      expect(await row()).toEqual(before);
    };
    await refused(id, await categoryId('Depreciation'), 409);
    await refused(id, await categoryId('Payroll (counted from pay runs)'), 409);
    await refused(await expense('Payroll (counted from pay runs)', '20.00', '2003-12-05'), supplies, 409);
    await refused(id, randomUUID(), 400);
    await expect(moveExpense(trx, randomUUID(), supplies)).rejects.toMatchObject({ status: 404 });
    await trx('gl_periods').insert({ period_month: '2003-12', status: 'soft_closed' });
    await refused(id, supplies, 409);
    await trx('gl_periods').where({ period_month: '2003-12' }).del();
    await trx('tax_years').insert({ tax_year: 2003, status: 'filed', filed_on: '2004-04-01', filed_snapshot: '{}' });
    await refused(id, supplies, 409);
  });
});
