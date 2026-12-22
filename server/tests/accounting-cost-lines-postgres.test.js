'use strict';

// Real PostgreSQL transaction (rolled back): tools, uniforms and AI each get one category tied to one Ledger
// account, also where 6410 and 6420 were already made by hand, and a purchase then posts to its own line.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const adopt = require('../models/migrations/20261222150000_tools_uniforms_ai_cost_lines');
const giveBack = require('../models/migrations/20261222160000_cost_lines_give_back_other_accounts');
const { SYSTEM_ACCOUNTS } = require('../services/accounting/coa-seed');
const { syncSubledgersToGl } = require('../services/accounting/sync-bridge');

jest.setTimeout(60000);

const NAMES = ['Tools & Equipment', 'Uniforms', 'AI Tools'];
const CODES = ['6410', '6420', '6355'];
const NOON = new Date('2021-03-05T17:00:00Z');
const migrate = async (trx) => { await adopt.up(trx); await giveBack.up(trx); };

postgres('tools, uniforms and AI cost lines (real PostgreSQL)', () => {
  let database;
  let trx;

  const linked = () => trx('gl_accounts as a').join('expense_categories as c', 'c.id', 'a.expense_category_id').whereIn('a.code', CODES)
    .orderBy('a.code').select('a.code', 'a.name', 'a.is_system', 'a.schedule_c_line', 'a.form_1120s_line', 'c.name as category', 'c.irs_line');

  const handMade = (code, over = {}) => trx('gl_accounts').insert({
    code, name: SYSTEM_ACCOUNTS.find((a) => a.code === code).name, account_type: 'expense', sub_type: 'operating_expense', normal_balance: 'debit', is_system: false, ...over,
  });
  const accounts = () => trx('gl_accounts').whereIn('code', CODES).orderBy('code');
  const receiptLabel = async () => (await trx('vendor_email_domains').where({ domain: 'anthropic.com' }).first()).expense_category;

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = process.env.WAVES_DATABASE_ENVIRONMENT === 'test' && /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) && !privateQa) {
      throw new Error('Use an isolated local/CI database or labeled private QA database');
    }
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });

  // The live books before this change: 6410 and 6420 made by hand, no AI account, none of the categories.
  beforeEach(async () => {
    trx = await database.transaction();
    await trx('gl_accounts').whereIn('code', CODES).del();
    await trx('expense_categories').whereIn('name', NAMES).del();
    await trx('vendor_email_domains').where({ domain: 'anthropic.com' }).del();
    await trx('vendor_email_domains').insert({ domain: 'anthropic.com', vendor_name: 'Anthropic', expense_category: 'Software & Services' });
    await handMade('6410');
    await handMade('6420');
  });

  afterEach(async () => { if (trx) await trx.rollback(); });
  afterAll(async () => { if (database) await database.destroy(); });

  test('adopts the hand-made accounts, adds the AI one, and links each category once', async () => {
    await migrate(trx);
    await migrate(trx);

    expect(await linked()).toEqual([
      { code: '6355', name: 'AI Tools & Usage', is_system: true, schedule_c_line: '27a', form_1120s_line: '19', category: 'AI Tools', irs_line: '27a' },
      { code: '6410', name: 'Small Tools, Spray Rig & Field Equipment', is_system: true, schedule_c_line: '22', form_1120s_line: '19', category: 'Tools & Equipment', irs_line: '22' },
      { code: '6420', name: 'Uniforms & Branded Field Apparel', is_system: true, schedule_c_line: '27a', form_1120s_line: '19', category: 'Uniforms', irs_line: '27a' },
    ]);
    expect(await trx('expense_categories').whereIn('name', NAMES)).toHaveLength(3);
    expect(await receiptLabel()).toBe('AI Tools');
  });

  test.each([
    ['with its own name and category', async () => ({ name: 'Synthetic own account', expense_category_id: (await trx('expense_categories').insert({ name: 'Synthetic own line', irs_line: '22', sort_order: 99 }).returning('id'))[0].id })],
    ['switched off', async () => ({ active: false })],
    ['that is not an expense', async () => ({ account_type: 'asset' })],
  ])('leaves alone a hand-made account %s, whether or not the category exists', async (_name, used) => {
    await handMade('6355');
    await trx('gl_accounts').whereIn('code', CODES).update(await used());
    await trx('expense_categories').insert({ name: 'Uniforms', irs_line: '27a', sort_order: 98 });
    const before = await accounts();
    await migrate(trx);
    expect(await accounts()).toEqual(before);
    expect(await trx('expense_categories').whereIn('name', ['Tools & Equipment', 'AI Tools'])).toEqual([]);
    expect(await receiptLabel()).toBe('Software & Services');
  });

  test('gives back a hand-made account that is named for something else, with its own tax lines', async () => {
    await handMade('6355', { name: 'Synthetic other account', schedule_c_line: '8' });
    const before = await accounts();
    await migrate(trx);
    expect((await accounts()).find((a) => a.code === '6355')).toEqual(before.find((a) => a.code === '6355'));
    expect((await linked()).map((a) => a.code)).toEqual(['6410', '6420']);
    expect(await receiptLabel()).toBe('Software & Services');
  });

  test('a category someone already made under nearly that name takes the exact name and keeps its own account', async () => {
    const [own] = await trx('expense_categories').insert({ name: ' ai tools', irs_line: '27a', sort_order: 99 }).returning('id');
    await trx('gl_accounts').insert({
      code: '6356', name: 'Synthetic own AI account', account_type: 'expense', sub_type: 'operating_expense', normal_balance: 'debit', expense_category_id: own.id,
    });
    await migrate(trx);
    expect(await trx('expense_categories as c').leftJoin('gl_accounts as a', 'a.expense_category_id', 'c.id').whereRaw('lower(trim(c.name)) = ?', ['ai tools']).select('c.id', 'c.name', 'a.code'))
      .toEqual([{ id: own.id, name: 'AI Tools', code: '6356' }]);
  });

  test('a tool purchase posts to the tools account, not to chemicals', async () => {
    await migrate(trx);
    const tools = await trx('expense_categories').where({ name: 'Tools & Equipment' }).first('id');
    const [exp] = await trx('expenses').insert({
      description: 'Synthetic sprayer part', amount: 40, tax_deductible_amount: 40, expense_date: '2021-03-05', category_id: tools.id,
      vendor_name: 'Synthetic Sprayer Shop', payment_method: 'card', created_at: NOON, updated_at: NOON,
    }).returning('id');

    await syncSubledgersToGl({ fromDate: '2021-03-01', toDate: '2021-03-31', conn: trx });

    const lines = await trx('gl_journal_lines as l').join('gl_journal_entries as e', 'e.id', 'l.entry_id').join('gl_accounts as a', 'a.id', 'l.account_id')
      .where({ 'e.source_type': 'expense', 'e.source_id': exp.id }).orderBy('l.line_order').select('a.code', trx.raw('(l.debit_cents - l.credit_cents)::int as cents'));
    expect(lines).toEqual([{ code: '6410', cents: 4000 }, { code: '2000', cents: -4000 }]);
  });
});
