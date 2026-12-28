// Real PostgreSQL transaction (rolled back): a payee the owner marked Always as an expense is booked by
// itself after a rule pass, once the matcher's date window has passed, and everything that needs a person
// stays in the Inbox. All names are synthetic.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;
let mockConnection;
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { randomUUID } = require('node:crypto');
const bankImport = require('../services/bank-import');
const rules = require('../services/tax-ledger-rules');
const { bookAlwaysExpenses } = require('../services/bank-expense-booking');
const { etDateString } = require('../utils/datetime-et');

jest.setTimeout(60000);
const daysAgo = (n) => etDateString(new Date(Date.now() - n * 86400000));
const PAYEE = 'ZZFUELSTOP 5519 SAMPLETOWN FL';

describeDb('Always expenses book themselves', () => {
  let database;
  let trx;
  let categoryId;
  let rule;

  const charge = async (patch = {}) => {
    const id = randomUUID();
    await trx('bank_transactions').insert({
      id, account_label: 'sample-card', account_type: 'card', txn_date: daysAgo(10), description: PAYEE, amount: 7361.37, direction: 'debit',
      row_hash: randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, ''), suggestion: { noMatch: true }, ...patch,
    });
    return id;
  };
  const row = (id) => trx('bank_transactions').where({ id }).first();
  const importPass = () => rules.applyAfterImport('test');
  const stays = async (id) => {
    await importPass();
    expect(await row(id)).toMatchObject({ status: 'unmatched', matched_expense_id: null });
  };

  beforeAll(() => {
    const { hostname } = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(hostname)) throw new Error('Use an isolated local/CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    trx = await database.transaction();
    mockConnection = trx;
    await trx('bank_transactions').where({ status: 'unmatched' }).del();
    await trx('tax_years').del();
    [{ id: categoryId }] = await trx('expense_categories').insert({ name: `Sample fuel ${randomUUID()}` }).returning('id');
    rule = await rules.createRule({ pattern: '\\bzzfuelstop\\b', kind: 'expense', categoryId });
  });
  afterEach(() => trx.rollback());
  afterAll(() => database.destroy());

  test('a charge from an Always payee is booked once, in the marked category', async () => {
    const id = await charge();
    await importPass();
    await importPass();
    const booked = await row(id);
    expect(booked.status).toBe('created_expense');
    const made = await trx('expenses').where({ category_id: categoryId });
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ id: booked.matched_expense_id, amount: '7361.37', tax_deductible_amount: '7361.37', payment_method: 'card', notes: '[Bank import sample-card] [Always rule]' });
  });

  test('a rule the owner did not make, a switched-off rule and a refund only fill in the Inbox', async () => {
    const refund = await charge({ direction: 'credit' });
    await stays(refund);
    const id = await charge();
    await trx('tax_ledger_rules').where({ id: rule.id }).update({ source: 'seed' });
    await stays(id);
    await trx('tax_ledger_rules').where({ id: rule.id }).update({ source: 'owner', enabled: false });
    await stays(id);
    await trx('tax_ledger_rules').where({ id: rule.id }).update({ enabled: true });
    await importPass();
    expect((await row(id)).status).toBe('created_expense');
  });

  test('a new charge waits out the days a late receipt can still arrive', async () => {
    await stays(await charge({ txn_date: daysAgo(5) }));
  });

  test('a receipt already entered for the same money keeps the charge in the Inbox', async () => {
    const id = await charge();
    await trx('expenses').insert({ description: 'Sample receipt', amount: 7361.37, expense_date: daysAgo(9), tax_year: String(daysAgo(9)).slice(0, 4), quarter: 'Q1' });
    await stays(id);
  });

  test('an expense someone deletes is not booked again', async () => {
    const id = await charge();
    await importPass();
    await trx('expenses').where({ category_id: categoryId }).del();
    await bankImport.runDeterministicMatching({ limit: 500 });
    await stays(id);
    expect(await trx('expenses').where({ category_id: categoryId })).toHaveLength(0);
  });

  test('a charge matched before the rule was narrowed, or before another rule won, is not booked', async () => {
    const id = await charge({ suggestion: { noMatch: true, categoryId, rulesAt: 'before', rule: { id: rule.id, kind: 'expense', source: 'owner', pattern: rule.pattern } } });
    await rules.updateRule(rule.id, { pattern: '\\bzzfuelstop\\W*premium\\b' });
    await stays(id);
    await rules.updateRule(rule.id, { pattern: '\\bzzfuelstop\\b' });
    const personal = await rules.createRule({ pattern: '\\bsampletown\\b', kind: 'personal', priority: 1 });
    await stays(id);
    await rules.updateRule(personal.id, { enabled: false });
    await importPass();
    expect((await row(id)).status).toBe('created_expense');
  });

  test('charges another rule now claims do not hold up a newer one', async () => {
    await trx.raw(`insert into bank_transactions (account_label, account_type, txn_date, description, amount, direction, row_hash, suggestion)
      select 'sample-card', 'card', ?::date, 'ZZFUELSTOP SNACKS', 5, 'debit', 'stale-' || n, ?::jsonb from generate_series(1, 501) n`,
    [daysAgo(20), JSON.stringify({ noMatch: true, categoryId, rulesAt: 'before', rule: { id: rule.id, kind: 'expense', source: 'owner', pattern: rule.pattern } })]);
    await rules.createRule({ pattern: '\\bsnacks\\b', kind: 'personal', priority: 1 });
    const id = await charge();
    await importPass();
    expect((await row(id)).status).toBe('created_expense');
    expect(await trx('expenses').where({ category_id: categoryId })).toHaveLength(1);
  });

  test('a filed tax year and a closed month are left for the owner', async () => {
    const day = daysAgo(10);
    const id = await charge({ txn_date: day });
    await trx('tax_years').insert({ tax_year: Number(day.slice(0, 4)), status: 'filed', filed_on: daysAgo(0), filed_snapshot: {} });
    await stays(id);
    await trx('tax_years').del();
    await trx('gl_periods').insert({ period_month: day.slice(0, 7), status: 'soft_closed' }).onConflict('period_month').merge();
    await stays(id);
  });

  test.each([
    ['set aside for later', { decision: 'later', later: true }],
    ['unlinked by someone', { lastUnlink: { was: 'matched_expense' } }],
    ['parked for a manual link', { manualLink: true }],
    ['a bank correction to review', { plaidModified: { amount: 61 } }],
    ['a possible match to pick', { candidates: [{ id: 'x' }] }],
  ])('%s stays in the Inbox', async (_name, extra) => {
    await stays(await charge({
      suggestion: { noMatch: true, categoryId, rule: { id: rule.id, kind: 'expense', source: 'owner', pattern: rule.pattern }, ...extra },
    }));
  });

  test('a rule switched off mid-pass books nothing', async () => {
    const id = await charge({ suggestion: { noMatch: true, categoryId, rule: { id: rule.id, kind: 'expense', source: 'owner', pattern: rule.pattern } } });
    const survey = jest.spyOn(require('../services/tax-shared-bills'), 'loadEnabledBills').mockImplementationOnce(async () => {
      await trx('tax_ledger_rules').where({ id: rule.id }).update({ enabled: false });
      return [];
    });
    expect(await bookAlwaysExpenses()).toBe(0);
    survey.mockRestore();
    expect((await row(id)).status).toBe('unmatched');
    expect(await trx('expenses').where({ category_id: categoryId })).toHaveLength(0);
  });
});
