/**
 * IB enter_expense through the real save handler on a real Postgres. Self-skips without DATABASE_URL. Synthetic
 * expenses only, deleted afterwards.
 */
jest.mock('../models/db', () => {
  const db = (table, ...args) => mockPg(table, ...args);
  for (const name of ['raw', 'transaction']) db[name] = (...args) => mockPg[name](...args);
  for (const name of ['schema', 'fn']) Object.defineProperty(db, name, { get: () => mockPg[name] });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const knex = require('knex');
const { randomUUID } = require('crypto');
const { dateOnlyString } = require('../utils/date-only');

const postgres = process.env.DATABASE_URL ? describe : describe.skip;
let mockPg;
jest.setTimeout(60000);

postgres('enter_expense on real Postgres', () => {
  const GATES = ['GATE_IB_PLATFORM', 'GATE_IB_ENTER_EXPENSE'];
  const saved = {};
  const vendor = `Fixture Vendor ${randomUUID().slice(0, 8)}`;
  const input = { category: 'Tools & Equipment', description: 'Fixture sprayer parts', amount: 1234.56, expense_date: '2025-03-31', vendor };
  const run = (extra = {}) => require('../services/intelligence-bar/enter-expense-tools').executeEnterExpenseTool('enter_expense', { ...input, ...extra }, { isAdmin: true, technicianId: null });
  const confirm = (card, extra = {}) => run({ ...extra, confirmed: true, _verified_expense_version: card._version });
  const rows = () => mockPg('expenses').where({ vendor_name: vendor }).orderBy('created_at');

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
    for (const key of GATES) { saved[key] = process.env[key]; process.env[key] = 'true'; }
    mockPg = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
  });
  afterEach(() => mockPg('expenses').where({ vendor_name: vendor }).del());
  afterAll(async () => {
    for (const key of GATES) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
    await mockPg?.destroy();
  });

  test('saves the row the card showed, in the right tax year and quarter', async () => {
    const card = await run();
    expect(card).toMatchObject({ preview: true, category: 'Tools & Equipment', other_tax_year: '2025', lookalikes: [] });
    expect(await rows()).toEqual([]);
    expect(await confirm(card)).toMatchObject({ success: true, note: '$1,234.56 is in the books under Tools & Equipment.' });
    const [row, ...more] = await rows();
    expect(more).toEqual([]);
    expect(row).toMatchObject({ category_id: card._version.category_id, amount: '1234.56', tax_deductible_amount: '1234.56', tax_year: '2025', quarter: 'Q1', payment_method: 'card' });
    expect(dateOnlyString(row.expense_date)).toBe('2025-03-31');
  });

  test('two cards for the same expense: the second is refused, and a fresh card shows the first', async () => {
    const [one, two] = [await run(), await run()];
    expect(await confirm(one)).toMatchObject({ success: true });
    expect(await confirm(two)).toMatchObject({ code: 'preview_changed' });
    expect(await rows()).toHaveLength(1);
    expect((await run({ expense_date: '2025-04-05' })).lookalikes).toEqual([{ what: vendor, date: '2025-03-31' }]);
    expect((await run({ expense_date: '2025-04-06' })).lookalikes).toEqual([]);
  });

  test('two cards for the same expense confirmed at the same moment save it once', async () => {
    const [one, two] = [await run(), await run()];
    const answers = await Promise.all([confirm(one), confirm(two)]);
    expect(answers.filter((a) => a.success)).toHaveLength(1);
    expect(answers.find((a) => !a.success)).toMatchObject({ code: 'preview_changed' });
    expect(await rows()).toHaveLength(1);
  });

  test('meals save at half deductible, and the categories the books compute are refused', async () => {
    const card = await run({ category: 'Meals & Entertainment', amount: 50 });
    expect(await confirm(card, { category: 'Meals & Entertainment', amount: 50 })).toMatchObject({ success: true });
    expect((await rows())[0]).toMatchObject({ tax_deductible_amount: '25.00' });
    for (const category of ['Depreciation', 'Home Office', 'Payroll (counted from pay runs)']) expect(await run({ category })).toMatchObject({ code: 'category_not_allowed' });
  });
});
