// Real PostgreSQL transactions (rolled back): the IRS deposits scheduled ahead for a quarter (payroll-deposit-plan.js).
// What to schedule, saving it, the shortfall the calendar then rings for, taking one back, and a payment the bank never
// showed. All names and numbers are synthetic. DATABASE_URL-gated like the other *-postgres suites.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
let mockConnection;
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  ...jest.requireActual('../middleware/admin-auth'),
  adminAuthenticate: (req, res, next) => { req.technicianId = req.headers['x-test-admin'] || null; next(); },
  requireAdmin: (req, res, next) => (req.headers['x-test-role'] === 'technician' ? res.status(403).json({ error: 'Admins only' }) : next()),
}));

const { randomUUID } = require('node:crypto');
const express = require('express');
const { depositPlan, scheduleDeposits, removeDeposit } = require('../services/payroll-deposit-plan');
const { syncPayrollFilings } = require('../services/payroll-tax-calendar');
const { ringUnseenDeposits } = require('../services/tax-deadline-reminders');
const { buildFormFigures } = require('../services/payroll-form-figures');

jest.setTimeout(60000);

const GATES = ['GATE_PAYROLL', 'GATE_PAYROLL_TAX_CALENDAR', 'GATE_PAYROLL_BANK_MATCH', 'GATE_BANK_IMPORT', 'GATE_PNL_PAY_RUN_WAGES'];
const OLD = Object.fromEntries(GATES.map((name) => [name, process.env[name]]));
const CHECK_TAX = 25300; // one sample check: $100 withheld plus both halves of Social Security and Medicare on $1,000

postgres('IRS deposits scheduled ahead', () => {
  let database;
  let trx;
  let server;
  let url;
  let techId;
  let w4Id;
  const ADMIN_ID = randomUUID();

  const finalCheck = async (weekStart, payDate, patch = {}) => {
    const runId = randomUUID();
    await trx('payroll_runs').insert({ id: runId, week_start: weekStart, pay_date: payDate, status: 'draft' });
    const [row] = await trx('payroll_checks').insert({
      run_id: runId, technician_id: techId, employee_name: 'Sample Employee', week_start: weekStart, pay_date: payDate,
      hourly_rate: '25.00', regular_minutes: '2400.00', overtime_minutes: '0.00',
      gross_cents: 100000, regular_pay_cents: 100000, overtime_pay_cents: 0, overtime_premium_cents: 0,
      federal_income_tax_cents: 10000, social_security_cents: 6200, medicare_cents: 1450, additional_medicare_cents: 0,
      net_cents: 82350, employer_social_security_cents: 6200, employer_medicare_cents: 1450,
      futa_cents: 600, fl_reemployment_cents: 2700, ytd_gross_before_cents: 0,
      w4_election_id: w4Id, calc_snapshot: {}, pay_method: 'check', status: 'draft', ...patch,
    }).returning('id');
    await trx('payroll_checks').where({ id: row.id }).update({ status: 'finalized' });
    await trx('payroll_runs').where({ id: runId }).update({ status: 'finalized' });
  };
  const rows = () => trx('tax_filing_calendar').where('source_key', 'like', 'payroll:941_deposit:%').orderBy('source_key')
    .select('id', 'source_key', 'title', 'status', 'amount_due', 'amount_paid', 'confirmation_number', 'notes', trx.raw("to_char(paid_date, 'YYYY-MM-DD') as paid_on"));
  const plan = (today) => depositPlan({ conn: trx, today });
  const save = (list, today) => scheduleDeposits(list.map(([month, cents, confirmationNumber]) => ({ month, cents, confirmationNumber })), ADMIN_ID, { conn: trx, today });
  const call = (method, path, body, headers = {}) => fetch(`${url}${path}`, {
    method, headers: { 'content-type': 'application/json', 'x-test-admin': ADMIN_ID, ...headers }, ...(body ? { body: JSON.stringify(body) } : {}),
  }).then(async (res) => ({ status: res.status, body: await res.json() }));

  beforeAll(async () => {
    const at = new URL(process.env.DATABASE_URL);
    const privateQa = process.env.WAVES_DATABASE_ENVIRONMENT === 'test' && /^\/waves_qa_[a-f0-9]{32}$/.test(at.pathname);
    if (!['localhost', '127.0.0.1'].includes(at.hostname) && !privateQa) {
      throw new Error('Use an isolated local/CI database or labeled private QA database');
    }
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    const app = express();
    app.use(express.json());
    app.use('/tax', require('../routes/admin-tax'));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    url = `http://127.0.0.1:${server.address().port}/tax`;
  });
  beforeEach(async () => {
    for (const name of GATES) process.env[name] = 'true';
    trx = await database.transaction();
    mockConnection = trx;
    await trx('technicians').insert({ id: ADMIN_ID, name: 'Sample Admin', role: 'admin', employment_type: '1099', employment_status: 'active' });
    techId = randomUUID();
    await trx('technicians').insert({
      id: techId, name: 'Sample Employee', employment_type: 'w2', employment_status: 'active', pay_rate: '25.00', hire_date: '2027-01-18',
    });
    [{ id: w4Id }] = await trx('payroll_w4_elections').insert({
      technician_id: techId, form_year: 2027, filing_status: 'single', signed_on: '2026-01-02', effective_on: '2026-01-02',
    }).returning('id');
  });
  afterEach(async () => {
    await trx.rollback();
    for (const name of GATES) if (OLD[name] === undefined) delete process.env[name]; else process.env[name] = OLD[name];
  });
  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.destroy();
  });

  it('before the first pay run: each payday left, from the week after the hire, 20% high and up to the next $10', async () => {
    // $25 an hour for 40 hours: $76.77 withheld and $153.00 of Social Security and Medicare, $229.77 a week.
    const shown = await plan('2027-01-19');
    expect(shown.map((m) => [m.month, m.payOn, m.toScheduleCents])).toEqual([
      ['2027-01', '2027-02-16', 28000], // hired Jan 18: only Jan 29 pays a week that ended after that
      ['2027-02', '2027-03-15', 111000],
      ['2027-03', '2027-04-15', 111000],
    ]);
  });

  it('nobody on payroll: nothing to schedule', async () => {
    await trx('technicians').where({ id: techId }).update({ employment_status: 'inactive' });
    expect(await plan('2027-01-19')).toEqual([]);
  });

  it('a month that is paid out asks for its exact tax, and a bigger recent payday raises the months ahead', async () => {
    await finalCheck('2027-01-18', '2027-01-29', { federal_income_tax_cents: 50000, net_cents: 42350 });
    const [jan, feb] = await plan('2027-02-01');
    expect(jan.toScheduleCents).toBe(CHECK_TAX + 40000);
    expect(feb.toScheduleCents).toBe(Math.ceil(((CHECK_TAX + 40000) * 4 * 1.2) / 1000) * 1000);
  });

  it('saves the quarter once: paid rows dated on the day the money leaves, and the calendar asks for nothing more', async () => {
    await save([['2027-01', 40000, 'A1'], ['2027-02', 130000, 'A2'], ['2027-03', 130000, 'A3']], '2027-01-20');
    await finalCheck('2027-01-18', '2027-01-29');
    await syncPayrollFilings({ conn: trx, today: '2027-02-03' });
    expect((await rows()).map((r) => [r.source_key.slice(-7), r.status, r.amount_paid, r.paid_on, r.confirmation_number])).toEqual([
      ['2027-01', 'paid', '400.00', '2027-02-16', 'A1'],
      ['2027-02', 'paid', '1300.00', '2027-03-15', 'A2'],
      ['2027-03', 'paid', '1300.00', '2027-04-15', 'A3'],
    ]);
    const shown = await plan('2027-02-03');
    expect(shown.every((m) => m.toScheduleCents === 0 && m.payments.length === 1)).toBe(true);
    // once the money has left, January is done and leaves the card
    expect((await plan('2027-02-17')).map((m) => m.month)).toEqual(['2027-02', '2027-03']);
  });

  it('a month that passes what was scheduled gets one row for the gap, and the top-up settles it', async () => {
    await finalCheck('2027-01-11', '2027-01-22');
    await finalCheck('2027-01-18', '2027-01-29');
    await save([['2027-01', 40000, 'A1']], '2027-02-01');
    const gap = 2 * CHECK_TAX - 40000;
    const [, open] = await rows();
    expect(open).toMatchObject({ source_key: 'payroll:941_deposit:2027-01:balance:1', status: 'upcoming', amount_due: '106.00' });
    expect(open.notes).toContain("The month's tax is $506.00; $400.00 is paid or scheduled, so $106.00 more is due.");
    const [jan] = await plan('2027-02-01');
    expect(jan).toMatchObject({ short: true, toScheduleCents: gap });
    expect(jan.filingIds.sort()).toEqual((await rows()).map((r) => r.id).sort());
    await save([['2027-01', gap, 'A2']], '2027-02-01');
    expect((await rows()).map((r) => r.status)).toEqual(['paid', 'paid']);
    expect((await plan('2027-02-01'))[0]).toMatchObject({ short: false, toScheduleCents: 0 });
  });

  it('takes back the first of two payments and asks for its money again', async () => {
    await finalCheck('2027-01-18', '2027-01-29');
    await save([['2027-01', 20000, 'A1']], '2027-02-01');
    await save([['2027-01', 5300, 'A2']], '2027-02-01');
    const [first] = await rows();
    await removeDeposit(first.id, ADMIN_ID, { conn: trx, today: '2027-02-02' });
    expect((await rows()).map((r) => [r.source_key.slice(20), r.status, r.amount_paid ?? r.amount_due])).toEqual([
      ['2027-01', 'paid', '53.00'], ['2027-01:balance:1', 'upcoming', '200.00'],
    ]);
  });

  it('keeps a payment whose day has come, and refuses a used number, another month and a bad amount', async () => {
    await save([['2027-01', 40000, 'A1']], '2027-02-01');
    const [row] = await rows();
    await expect(removeDeposit(row.id, ADMIN_ID, { conn: trx, today: '2027-02-16' })).rejects.toMatchObject({ status: 409 });
    await expect(save([['2027-02', 40000, 'A1']], '2027-02-01')).rejects.toMatchObject({ status: 409 });
    for (const bad of [['2027-05', 100, 'B1'], ['2027-02', 0, 'B1'], ['2027-02', 10.5, 'B1'], ['2027-02', 10000000, 'B1'], ['2027-02', 100, ' ']]) {
      await expect(save([bad], '2027-02-01')).rejects.toMatchObject({ status: 400 });
    }
    await expect(save([['2027-02', 100, 'C1'], ['2027-03', 100, 'C1']], '2027-02-01')).rejects.toMatchObject({ status: 400 });
    expect(await rows()).toHaveLength(1);
  });

  it('a payment saved on or after its due date leaves on the next business day', async () => {
    await finalCheck('2027-01-18', '2027-01-29');
    await save([['2027-01', CHECK_TAX, 'A1']], '2027-02-19'); // a Friday
    expect((await rows())[0].paid_on).toBe('2027-02-22');
  });

  it('Form 941 counts the scheduled deposits and shows the extra as an overpayment', async () => {
    await save([['2027-01', 40000, 'A1']], '2027-02-01');
    const paid = await trx('tax_filing_calendar').where({ source_key: 'payroll:941_deposit:2027-01' }).select('amount_paid', 'amount_due');
    const form = buildFormFigures({ year: 2027, quarter: 1, rows: [], deposits941: paid }).f941;
    const line = (n) => form.rows.find((r) => String(r.line) === n)?.value;
    expect([line('13'), line('15a') ?? line('15')]).toEqual([40000, 40000]);
  });

  it('the cash forecast counts a scheduled deposit on the day its money leaves, until that day', async () => {
    await save([['2027-01', 40000, 'A1']], '2027-02-01');
    const { loadForecastInput } = require('../services/cash-forecast/load');
    const taxOn = async (now) => (await loadForecastInput({
      database: trx, now: new Date(now), readCashBalances: async () => ({ accounts: [] }), readStripeBalance: async () => ({}),
    })).taxRows.filter((row) => row.amountUsd === 400); // the seeded database holds other tax rows
    expect(await taxOn('2027-02-03T17:00:00Z')).toEqual([{ dueDay: '2027-02-16', amountUsd: 400 }]);
    expect(await taxOn('2027-02-16T17:00:00Z')).toEqual([]);
  });

  it('rings once for a payment the bank has not shown two business days later, and closes when it has', async () => {
    await save([['2027-01', 40000, 'A1']], '2027-02-01');
    const raise = jest.fn();
    const episodes = { openAdminAlertKeys: jest.fn(async () => []), closeAdminAlertKeys: jest.fn() };
    const ring = (today) => ringUnseenDeposits({ today, raise, episodes, conn: trx });
    expect(await ring('2027-02-17')).toBe(0);
    expect(await ring('2027-02-18')).toBe(1);
    const [row] = await rows();
    expect(raise).toHaveBeenCalledTimes(1);
    expect(raise.mock.calls[0][1]).toMatchObject({ action: 'check that the IRS took $400', why: 'The Tue, Feb 16 payroll tax deposit has not shown in the bank.' });
    expect(raise.mock.calls[0][2].dedupeKey).toBe(`tax-unseen:${row.id}`);
    expect(require('../services/admin-alert-compose').composeAdminAlert(raise.mock.calls[0][1]).headline).toBeTruthy();

    const [{ id: lineId }] = await trx('bank_transactions').insert({
      txn_date: '2027-02-16', description: 'IRS USATAXPYMT', amount: '400.00', direction: 'debit', account_type: 'bank', status: 'unmatched',
      ...(await bankLineDefaults()),
    }).returning('id');
    await trx('bank_transactions').where({ id: lineId }).update({ matched_tax_filing_id: row.id });
    episodes.openAdminAlertKeys.mockResolvedValue([`tax-unseen:${row.id}`]);
    expect(await ring('2027-02-18')).toBe(0);
    expect(episodes.closeAdminAlertKeys.mock.calls[0][1]).toEqual([`tax-unseen:${row.id}`]);
    // months later, still never seen: no new bell, and the one it has stays open
    await trx('bank_transactions').where({ id: lineId }).update({ matched_tax_filing_id: null });
    episodes.closeAdminAlertKeys.mockClear();
    expect(await ring('2027-06-01')).toBe(0);
    expect(episodes.closeAdminAlertKeys).not.toHaveBeenCalled();
    await trx('bank_transactions').where({ id: lineId }).update({ matched_tax_filing_id: row.id });
    // with the bank match off nothing could show it, so nothing rings
    await trx('bank_transactions').where({ id: lineId }).update({ matched_tax_filing_id: null });
    process.env.GATE_PAYROLL_BANK_MATCH = 'false';
    raise.mockClear();
    expect(await ring('2027-02-18')).toBe(0);
    expect(raise).not.toHaveBeenCalled();
  });
  const bankLineDefaults = async () => {
    const cols = await trx('information_schema.columns').where({ table_name: 'bank_transactions', is_nullable: 'NO' }).whereNull('column_default').pluck('column_name');
    const values = { fingerprint: randomUUID(), account_label: 'sample', source: 'csv', dedupe_hash: randomUUID(), txn_hash: randomUUID(), import_hash: randomUUID(), row_hash: randomUUID() };
    return Object.fromEntries(Object.entries(values).filter(([name]) => cols.includes(name)));
  };

  it('the routes: an admin only, the card with the filings, and 404 with the switch off', async () => {
    expect((await call('POST', '/deposits', { deposits: [] }, { 'x-test-role': 'technician' })).status).toBe(403);
    const before = await call('GET', '/filings');
    expect(Array.isArray(before.body.deposits)).toBe(true);
    const month = before.body.deposits[0];
    const saved = await call('POST', '/deposits', { deposits: [{ month: month.month, cents: month.toScheduleCents, confirmationNumber: 'A1' }] });
    expect(saved.status).toBe(200);
    const payment = saved.body.deposits.find((m) => m.month === month.month).payments[0];
    expect(payment.cents).toBe(month.toScheduleCents);
    expect((await call('POST', '/deposits', { deposits: [{ month: month.month, cents: 1, confirmationNumber: 'A1' }] })).body.error).toMatch(/already saved/);
    const removed = await call('DELETE', `/deposits/${payment.id}`);
    expect(removed.body.deposits).toEqual(before.body.deposits);
    expect((await call('DELETE', '/deposits/not-an-id')).status).toBe(404);
    process.env.GATE_PAYROLL_TAX_CALENDAR = 'false';
    expect((await call('GET', '/filings')).body).not.toHaveProperty('deposits');
    expect((await call('POST', '/deposits', { deposits: [] })).status).toBe(404);
  });
});
