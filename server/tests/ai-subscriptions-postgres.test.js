/**
 * The owner's AI subscriptions (services/ai-subscriptions.js) against real PostgreSQL, in a disposable schema (skipped without
 * APP_TEST_DATABASE_URL). Invariants: two plans at one price stay two; a charge booked twice counts once; a plan that stopped
 * billing leaves the list; credit and API top-ups are never plans; a name stays through the next month's charge.
 */
const { randomUUID } = require('node:crypto');

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/agent-control/usage-read', () => ({ readUsage: jest.fn() }));

const connection = process.env.APP_TEST_DATABASE_URL;
const postgres = connection ? describe : describe.skip;
const schema = `ai_subs_${randomUUID().replaceAll('-', '')}`;

postgres('AI subscriptions (PostgreSQL)', () => {
  const knex = require('knex');
  const { readUsage } = require('../services/agent-control/usage-read');
  const { label, list } = require('../services/ai-subscriptions');
  const NOW = new Date('2035-06-20T15:00:00Z');
  let admin;
  let conn;

  beforeAll(async () => {
    const target = new URL(connection);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(target.pathname);
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(target.hostname) && target.pathname === '/waves_test';
    if (!privateQa && !ci) throw new Error('Use a private QA or isolated CI database');
    admin = knex({ client: 'pg', connection, pool: { min: 0, max: 1 } });
    await admin.schema.createSchema(schema);
    conn = knex({ client: 'pg', connection, searchPath: [schema], pool: { min: 0, max: 2 } });
    await conn.schema.createTable('expenses', (t) => {
      t.uuid('id').primary();
      t.string('description', 300).notNullable();
      t.decimal('amount', 12, 2).notNullable();
      t.date('expense_date').notNullable();
      t.string('vendor_name', 200);
      t.string('payment_method', 30);
      t.text('notes');
      t.timestamp('created_at', { useTz: true }).defaultTo(conn.fn.now());
    });
    await conn.schema.createTable('bank_transactions', (t) => {
      t.uuid('matched_expense_id').unique().references('id').inTable('expenses').onDelete('CASCADE');
      t.string('description', 500).notNullable();
      t.string('account_label', 100).notNullable();
    });
    await require('../models/migrations/20261230090000_ai_subscription_labels').up(conn);
  });
  beforeEach(async () => {
    await conn('expenses').del();
    readUsage.mockReset().mockResolvedValue({ costed: false, rows: [] });
  });
  afterAll(async () => {
    if (admin) await admin.raw(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    if (conn) await conn.destroy();
    if (admin) await admin.destroy();
  });

  const book = async (expense_date, description, amount, more = {}) => {
    const id = randomUUID();
    await conn('expenses').insert({ id, expense_date, description, amount, payment_method: 'card', notes: '[Bank import capital-one-card-1234]', ...more });
    return id;
  };
  const read = (now = NOW) => list({ now, conn });

  test('two plans at one price stay two, each on its own day', async () => {
    await book('2035-05-07', 'OPENAI *CHATGPT SUBSCR', 200);
    await book('2035-05-09', 'OPENAI *CHATGPT SUBSCR', 200);
    await book('2035-06-07', 'OPENAI *CHATGPT SUBSCR', 200);
    await book('2035-06-08', 'OPENAI *CHATGPT SUBSCR', 200);
    const { subscriptions } = await read();
    expect(subscriptions.map(({ name, amount, due, state }) => [name, amount, due, state])).toEqual([
      ['ChatGPT', 200, '2035-07-07', 'renews'], ['ChatGPT', 200, '2035-07-08', 'renews'],
    ]);
    expect(subscriptions[0].charges).toEqual([{ day: '2035-06-07', amount: 200, card: '1234' }, { day: '2035-05-07', amount: 200, card: '1234' }]);
  });

  test('a charge booked from its receipt and from the bank counts once; the bank never posts before the receipt', async () => {
    await book('2035-06-01', 'ANTHROPIC* CLAUDE SUB', 200);
    await book('2035-06-03', 'Anthropic Invoice #TEST-1', 200, { payment_method: 'invoice', notes: null });
    await book('2035-06-04', 'ANTHROPIC* CLAUDE SUB', 200);
    const { subscriptions } = await read();
    expect(subscriptions.map((s) => s.last)).toEqual(['2035-06-01', '2035-06-03']);
    expect(subscriptions[1].charges).toEqual([{ day: '2035-06-03', amount: 200, card: '1234' }]);
  });

  test('a plan on the 31st bills on the last day of a short month', async () => {
    await book('2035-03-31', 'ANTHROPIC* CLAUDE SUB', 100);
    await book('2035-04-30', 'ANTHROPIC* CLAUDE SUB', 100);
    expect((await read(new Date('2035-05-10T15:00:00Z'))).subscriptions).toMatchObject([{ due: '2035-05-31', state: 'renews' }]);
  });

  test('a late charge is due, then the plan leaves the list', async () => {
    await book('2035-05-18', 'GOOGLE*ONE 04M', 250);
    expect((await read()).subscriptions).toMatchObject([{ company: 'gemini', due: '2035-06-18', state: 'due' }]);
    expect((await read(new Date('2035-06-22T15:00:00Z'))).subscriptions).toHaveLength(1);
    const later = await read(new Date('2035-06-23T15:00:00Z'));
    expect(later.subscriptions).toEqual([]);
    expect(later.stopped).toMatchObject([{ last: '2035-05-18' }]);
    expect((await read(new Date('2035-06-25T15:00:00Z'))).stopped).toHaveLength(1);
    expect((await read(new Date('2035-06-26T15:00:00Z'))).stopped).toEqual([]);
  });

  test('credit, API top-ups and storage are not plans, and are added up over 30 days', async () => {
    await book('2035-06-10', 'OPENAI* CHATGPT CREDIT', 40);
    await book('2035-06-11', 'Anthropic Invoice #TEST-2', 50.31, { payment_method: 'invoice' });
    await book('2035-06-12', 'OPENAI', 5.02);
    await book('2035-06-13', 'OPENAI', 5.03);
    await book('2035-05-01', 'OPENAI', 900);
    await book('2035-06-12', 'GOOGLE*ONE 01M', 9.99);
    await book('2035-06-12', 'Office chairs', 200);
    const { subscriptions, other } = await read();
    expect(subscriptions).toEqual([]);
    expect(other.map(({ name, amount, last }) => [name, amount, last])).toEqual([
      ['Anthropic', 50.31, '2035-06-11'], ['ChatGPT credits', 40, '2035-06-10'], ['OpenAI', 10.05, '2035-06-13'],
    ]);
  });

  test('a name stays through the next charge, on its own plan only, and can be taken off', async () => {
    const first = await book('2035-05-07', 'OPENAI *CHATGPT SUBSCR', 200);
    await book('2035-05-19', 'OPENAI *CHATGPT SUBSCR', 200);
    await label(first, { plan: ' Pro ', account: 'office@example.com' }, { now: new Date('2035-05-20T15:00:00Z'), conn });
    const newest = await book('2035-06-07', 'OPENAI *CHATGPT SUBSCR', 200);
    expect((await read()).subscriptions).toMatchObject([
      { due: '2035-06-19', account: null }, { id: newest, plan: 'Pro', account: 'office@example.com' },
    ]);
    await label(newest, { plan: '', account: '' }, { now: NOW, conn });
    expect(await conn('ai_subscription_labels')).toEqual([]);
  });

  test('another price on the same day keeps the account and drops the old plan name; tax does not', async () => {
    const old = await book('2035-04-07', 'ANTHROPIC* CLAUDE SUB', 100);
    await label(old, { plan: 'Small', account: 'office@example.com' }, { now: new Date('2035-04-20T15:00:00Z'), conn });
    await book('2035-05-07', 'ANTHROPIC* CLAUDE SUB', 107);
    expect((await read(new Date('2035-05-20T15:00:00Z'))).subscriptions).toMatchObject([{ amount: 107, plan: 'Small' }]);
    await book('2035-06-07', 'ANTHROPIC* CLAUDE SUB', 200);
    expect((await read()).subscriptions).toMatchObject([{ amount: 200, plan: null, account: 'office@example.com', due: '2035-07-07' }]);
  });

  test('an upgrade in the middle of the month replaces the old plan once both have the same account', async () => {
    const old = await book('2035-06-02', 'ANTHROPIC* CLAUDE SUB', 100);
    const upgrade = await book('2035-06-15', 'ANTHROPIC* CLAUDE SUB', 200);
    await book('2035-06-03', 'ANTHROPIC* CLAUDE SUB', 100);
    await label(old, { plan: 'Small', account: 'office@example.com' }, { now: NOW, conn });
    expect((await read()).subscriptions).toHaveLength(3);
    await label(upgrade, { plan: 'Big', account: 'Office@example.com' }, { now: NOW, conn });
    const { subscriptions } = await read();
    expect(subscriptions).toMatchObject([
      { amount: 100, account: null }, { id: upgrade, amount: 200, plan: 'Big', due: '2035-07-15', charges: [{ day: '2035-06-15' }, { day: '2035-06-02' }] },
    ]);
    // The company went back to the old day: the newest charge still stands for the account.
    await book('2035-07-02', 'ANTHROPIC* CLAUDE SUB', 200);
    const july = (await read(new Date('2035-07-05T15:00:00Z'))).subscriptions.filter((s) => s.account);
    expect(july).toMatchObject([{ amount: 200, plan: null, due: '2035-08-02' }]);
  });

  test('a new account name moves the plan it replaced too, which keeps its own plan name', async () => {
    const old = await book('2035-06-02', 'ANTHROPIC* CLAUDE SUB', 100);
    const upgrade = await book('2035-06-15', 'ANTHROPIC* CLAUDE SUB', 200);
    await label(old, { plan: 'Small', account: 'a@example.com' }, { now: NOW, conn });
    await label(upgrade, { plan: 'Big', account: 'a@example.com' }, { now: NOW, conn });
    await label(upgrade, { plan: 'Big', account: 'b@example.com' }, { now: NOW, conn });
    expect((await read()).subscriptions).toMatchObject([{ amount: 200, plan: 'Big', account: 'b@example.com' }]);
    expect(await conn('ai_subscription_labels').where({ expense_id: old }).first()).toMatchObject({ plan: 'Small', account: 'b@example.com' });
  });

  test('two plans both still paid under one account stay two', async () => {
    const first = await book('2035-05-02', 'ANTHROPIC* CLAUDE SUB', 100);
    const second = await book('2035-05-15', 'ANTHROPIC* CLAUDE SUB', 200);
    for (const id of [first, second]) await label(id, { account: 'a@example.com' }, { now: NOW, conn });
    await book('2035-06-02', 'ANTHROPIC* CLAUDE SUB', 100);
    await book('2035-06-15', 'ANTHROPIC* CLAUDE SUB', 200);
    expect((await read()).subscriptions.map((s) => [s.amount, s.account])).toEqual([[100, 'a@example.com'], [200, 'a@example.com']]);
  });

  test('a receipt the bank line was matched to is what that line says, and is no other charge', async () => {
    const receipt = { payment_method: 'invoice', notes: null };
    const plan = await book('2035-06-07', 'OpenAI Invoice #AB-0001', 20, receipt);
    const api = await book('2035-06-07', 'OpenAI Invoice #CD-0001', 30, receipt);
    await conn('bank_transactions').insert([
      { matched_expense_id: plan, description: 'OPENAI *CHATGPT SUBSCR', account_label: 'capone-card-5678' },
      { matched_expense_id: api, description: 'OPENAI', account_label: 'capone-card-5678' },
    ]);
    await book('2035-06-08', 'OPENAI *CHATGPT SUBSCR', 20);
    const { subscriptions, other } = await read();
    expect(subscriptions.map((s) => [s.amount, s.charges])).toEqual([
      [20, [{ day: '2035-06-07', amount: 20, card: '5678' }]], [20, [{ day: '2035-06-08', amount: 20, card: '1234' }]],
    ]);
    expect(other).toMatchObject([{ name: 'OpenAI', amount: 30 }]);
  });

  test('a receipt is a plan only when the bank called one from the same billing account a plan', async () => {
    const receipt = { payment_method: 'invoice', notes: null };
    await book('2035-05-03', 'Anthropic Invoice #PLAN-0001', 107.5, receipt);
    await book('2035-05-04', 'ANTHROPIC* CLAUDE SUB', 107.5);
    await book('2035-06-03', 'Anthropic Invoice #PLAN-0002', 107.5, receipt);
    await book('2035-06-10', 'Anthropic Invoice #CREDIT-0009', 100, receipt);
    const { subscriptions, other } = await read();
    expect(subscriptions).toMatchObject([{ amount: 107.5, due: '2035-07-03', charges: [{ day: '2035-06-03' }, { day: '2035-05-03' }] }]);
    expect(other).toMatchObject([{ name: 'Anthropic', amount: 100 }]);
  });

  test.each([['small first', [20, 200]], ['big first', [200, 20]]])('two plans on one day keep their own accounts, %s', async (_, order) => {
    const small = await book('2035-05-07', 'OPENAI *CHATGPT SUBSCR', 20);
    const big = await book('2035-05-07', 'OPENAI *CHATGPT SUBSCR', 200);
    const may = { now: new Date('2035-05-20T15:00:00Z'), conn };
    await label(small, { plan: 'Small', account: 'a@example.com' }, may);
    await label(big, { plan: 'Big', account: 'b@example.com' }, may);
    for (const amount of order) await book('2035-06-07', 'OPENAI *CHATGPT SUBSCR', amount);
    const rows = async () => (await read()).subscriptions.map((s) => [s.account, s.plan, s.amount]).sort();
    expect(await rows()).toEqual([['a@example.com', 'Small', 20], ['b@example.com', 'Big', 200]]);
    await conn('expenses').where({ expense_date: '2035-06-07', amount: 20 }).update({ amount: 100 });
    expect(await rows()).toEqual([['a@example.com', null, 100], ['b@example.com', 'Big', 200]]);
  });

  test('an OpenAI receipt is what the bank says it was, and API credit stays apart', async () => {
    const receipt = { payment_method: 'invoice', notes: null };
    await book('2035-06-07', 'OpenAI Invoice — via email', 20, receipt);
    await book('2035-06-08', 'OPENAI *CHATGPT SUBSCR', 20);
    await book('2035-06-09', 'OpenAI Invoice — via email', 40, receipt);
    await book('2035-06-10', 'OPENAI* CHATGPT CREDIT', 40);
    await book('2035-06-12', 'OpenAI Invoice — via email', 5.05, receipt);
    const { subscriptions, other } = await read();
    expect(subscriptions).toMatchObject([{ name: 'ChatGPT', amount: 20, charges: [{ day: '2035-06-07' }] }]);
    expect(other.map((o) => [o.name, o.amount])).toEqual([['ChatGPT credits', 40], ['OpenAI', 5.05]]);
  });

  test('one late posting does not move the billing day', async () => {
    const first = await book('2035-04-07', 'OPENAI *CHATGPT SUBSCR', 200);
    await label(first, { plan: 'Pro', account: 'a@example.com' }, { conn });
    await book('2035-05-13', 'OPENAI *CHATGPT SUBSCR', 200);
    expect((await read(new Date('2035-05-20T15:00:00Z'))).subscriptions).toMatchObject([{ due: '2035-06-07' }]);
    await book('2035-06-07', 'OPENAI *CHATGPT SUBSCR', 200);
    expect((await read()).subscriptions).toMatchObject([{ due: '2035-07-07', plan: 'Pro', account: 'a@example.com' }]);
  });

  test('a billing day that moved is followed after its second charge', async () => {
    for (const day of ['2035-04-10', '2035-05-13', '2035-06-13']) await book(day, 'OPENAI *CHATGPT SUBSCR', 200);
    expect((await read()).subscriptions).toMatchObject([{ due: '2035-07-13' }]);
  });

  test('a posting that slips into the next month keeps its month', async () => {
    await book('2035-04-30', 'OPENAI *CHATGPT SUBSCR', 200);
    await book('2035-06-02', 'OPENAI *CHATGPT SUBSCR', 200);
    expect((await read()).subscriptions).toMatchObject([{ due: '2035-06-30' }]);
  });

  test('plans a few days apart across a month end stay on their own days', async () => {
    const receipt = { payment_method: 'invoice', notes: null };
    for (const day of ['2035-02-27', '2035-03-27', '2035-04-30']) await book(day, 'ANTHROPIC* CLAUDE SUB', 200);
    await book('2035-03-03', 'ANTHROPIC* CLAUDE SUB', 200);
    for (const [i, day] of ['2035-03-03', '2035-04-03', '2035-05-03'].entries()) await book(day, `Anthropic Invoice #PLAN-000${i}`, 200, receipt);
    const { subscriptions } = await read(new Date('2035-05-20T15:00:00Z'));
    expect(subscriptions.map((s) => s.charges.map((c) => c.day))).toEqual([['2035-04-30', '2035-03-27', '2035-02-27'], ['2035-05-03', '2035-04-03', '2035-03-03']]);
  });

  test('a name lasts for years', async () => {
    const first = await book('2034-01-07', 'OPENAI *CHATGPT SUBSCR', 200);
    await label(first, { plan: 'Pro', account: 'a@example.com' }, { conn });
    for (let i = 1; i <= 17; i += 1) await book(new Date(Date.UTC(2034, i, 7)).toISOString().slice(0, 10), 'OPENAI *CHATGPT SUBSCR', 200);
    expect((await read()).subscriptions).toMatchObject([{ plan: 'Pro', account: 'a@example.com', last: '2035-06-07' }]);
  });

  test('refuses a charge that is not a plan, and names that are too long', async () => {
    const chairs = await book('2035-06-12', 'Office chairs', 200);
    await expect(label(chairs, { account: 'x' }, { now: NOW, conn })).rejects.toMatchObject({ status: 404 });
    await expect(label('not-an-id', { account: 'x' }, { now: NOW, conn })).rejects.toMatchObject({ status: 404 });
    await expect(label(chairs, { account: 'x'.repeat(121) }, { now: NOW, conn })).rejects.toMatchObject({ status: 400 });
    await expect(label(chairs, { plan: 7 }, { now: NOW, conn })).rejects.toMatchObject({ status: 400 });
  });

  test('API cost is added up by company, and is null when it cannot be priced', async () => {
    expect((await read()).api).toBeNull();
    readUsage.mockResolvedValue({ costed: true, rows: [
      { provider: 'anthropic', usd: 3, creditUsd: 3, mainUsd: 0, unpricedCalls: 0 }, { provider: 'openai', usd: 5, creditUsd: 1, mainUsd: 2, unpricedCalls: 4 },
      { provider: 'typesafe', usd: 1, creditUsd: 0, mainUsd: 0, unpricedCalls: 0 },
    ] });
    expect((await read()).api).toEqual({ days: 30, usd: 9, creditUsd: 4, mainUsd: 2, unpricedCalls: 4,
      companies: [{ company: 'openai', usd: 5 }, { company: 'anthropic', usd: 3 }, { company: null, usd: 1 }] });
  });
});
