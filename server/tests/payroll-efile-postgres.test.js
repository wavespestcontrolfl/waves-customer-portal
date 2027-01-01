// Real PostgreSQL transactions (rolled back): Form 941 filed by the portal itself (payroll-efile.js) through a made-up e-file
// service. All names, keys and numbers are synthetic; no request leaves this machine. DATABASE_URL-gated.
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

const { randomUUID } = require('node:crypto');
const logger = require('../services/logger');
const { runDaily, buttonHandler } = require('../services/payroll-efile');
const { createEfileClient } = require('../services/tax-efile-client');
const { depositPlan, saveCredit } = require('../services/payroll-deposit-plan');
const { syncPayrollFilings } = require('../services/payroll-tax-calendar');

jest.setTimeout(60000);

const GATES = ['GATE_PAYROLL', 'GATE_PAYROLL_TAX_CALENDAR', 'GATE_PAYROLL_EFILE', 'GATE_PAYROLL_BANK_MATCH', 'GATE_BANK_IMPORT', 'GATE_PNL_PAY_RUN_WAGES'];
const OLD = Object.fromEntries(GATES.map((name) => [name, process.env[name]]));
const ENV = {
  TAXBANDITS_CLIENT_ID: 'sample-client', TAXBANDITS_CLIENT_SECRET: 'sample-secret', TAXBANDITS_USER_TOKEN: 'sample-user',
  TAXBANDITS_BUSINESS_ID: randomUUID(), TAXBANDITS_SIGNATURE_PIN: '0123456789', TAXBANDITS_API_BASE: 'https://api.taxbandits.com/v1.7.3',
};
const TAX = 25300; // one sample check: $100 withheld plus both halves of Social Security and Medicare on $1,000
// Q1 2027: March's deposit is due Thu Apr 15 and Fri Apr 16 is an IRS holiday, so it has settled by Tue Apr 20.
const [NOTICE, SEND, NEXT, LATER] = ['2027-04-20', '2027-04-21', '2027-04-22', '2027-04-23'];

// The service as its docs describe it. `next[action]`: what it answers to that call, once; `down`: takes the call, answers nothing.
function makeService() {
  const service = { calls: [], records: new Map(), next: {}, sent: 0 };
  const reply = (status, body) => ({ status, json: async () => body });
  const record = (id) => ({ SequenceId: '1', RecordId: id, RecordStatus: service.records.get(id), Errors: null });
  const answer = (id, patch) => reply(200, { SubmissionId: id, Form941Records: { SuccessRecords: [{ ...record(id), ...patch }], ErrorRecords: null }, Errors: null });
  const act = {
    Create: () => { const id = randomUUID(); service.records.set(id, 'Created'); return id; },
    Transmit: (body) => { service.sent += 1; service.records.set(body.RecordIds[0], 'Transmitted'); return body.RecordIds[0]; },
  };
  service.fetch = async (url, options) => {
    const at = new URL(url);
    if (at.hostname.endsWith('expressauth.net')) return reply(200, { AccessToken: 'sample-access' });
    const action = at.pathname.split('/').pop();
    const body = options.body && JSON.parse(options.body);
    service.calls.push({ action, host: at.hostname, body });
    const { [action]: planned, ...rest } = service.next;
    service.next = rest;
    if (planned?.refuse) return reply(planned.refuse, { Errors: [{ Id: 'F00-100088', Name: 'Sample', Message: 'Sample Employee 123-45-6789' }] });
    const id = act[action] ? act[action](body) : at.searchParams.get('RecordIds');
    if (planned?.down) throw new Error('socket hang up');
    return answer(id, planned);
  };
  service.count = (action) => service.calls.filter((call) => call.action === action).length;
  return service;
}

postgres('Form 941 the portal files itself', () => {
  let database;
  let trx;
  let techId;
  let w4Id;
  let service;

  const payCheck = async (weekStart, payDate) => {
    const runId = randomUUID();
    await trx('payroll_runs').insert({ id: runId, week_start: weekStart, pay_date: payDate, status: 'draft' });
    const [row] = await trx('payroll_checks').insert({
      run_id: runId, technician_id: techId, employee_name: 'Sample Employee', week_start: weekStart, pay_date: payDate,
      hourly_rate: '25.00', regular_minutes: '2400.00', overtime_minutes: '0.00',
      gross_cents: 100000, regular_pay_cents: 100000, overtime_pay_cents: 0, overtime_premium_cents: 0,
      federal_income_tax_cents: 10000, social_security_cents: 6200, medicare_cents: 1450, additional_medicare_cents: 0,
      net_cents: 82350, employer_social_security_cents: 6200, employer_medicare_cents: 1450,
      futa_cents: 600, fl_reemployment_cents: 2700, ytd_gross_before_cents: 0,
      w4_election_id: w4Id, calc_snapshot: {}, pay_method: 'check', status: 'draft',
    }).returning('id');
    await trx('payroll_checks').where({ id: row.id }).update({ status: 'finalized' });
    await trx('payroll_runs').where({ id: runId }).update({ status: 'finalized' });
  };
  // The quarter's one deposit, saved as paid on EFTPS.
  const payDeposit = (cents, paidOn = '2027-04-15') => trx('tax_filing_calendar').where({ source_key: 'payroll:941_deposit:2027-03' })
    .update({ status: 'paid', amount_paid: (cents / 100).toFixed(2), paid_date: paidOn, confirmation_number: 'SAMPLE-1' });
  const run = (today, env = ENV) => runDaily({ conn: trx, today, client: createEfileClient({ fetchImpl: service.fetch, env }) });
  const filing = () => trx('payroll_efilings').first();
  const calendarRow = () => trx('tax_filing_calendar').where({ source_key: 'payroll:941:2027-Q1' })
    .first('status', 'confirmation_number', trx.raw("to_char(filed_date, 'YYYY-MM-DD') as filed_on"));
  const bells = async () => (await trx('notifications').whereRaw("metadata->>'event' = 'tax_efile'").whereNull('done_at').orderBy('created_at'))
    .map((row) => ({ title: row.title, body: row.body, buttons: row.metadata.buttons }));
  const tap = async (id) => buttonHandler.run({ item: { id, args: { filingId: (await filing()).id } }, technicianId: techId });

  beforeAll(() => {
    const at = new URL(process.env.DATABASE_URL);
    const privateQa = process.env.WAVES_DATABASE_ENVIRONMENT === 'test' && /^\/waves_qa_[a-f0-9]{32}$/.test(at.pathname);
    if (!['localhost', '127.0.0.1'].includes(at.hostname) && !privateQa) {
      throw new Error('Use an isolated local/CI database or labeled private QA database');
    }
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    for (const name of GATES) delete process.env[name];
    Object.assign(process.env, { GATE_PAYROLL: 'true', GATE_PAYROLL_TAX_CALENDAR: 'true', GATE_PAYROLL_EFILE: 'true' });
    trx = await database.transaction();
    mockConnection = trx;
    service = makeService();
    logger.error.mockClear();
    techId = randomUUID();
    await trx('technicians').insert({
      id: techId, name: 'Sample Employee', employment_type: 'w2', employment_status: 'active', pay_rate: '25.00', hire_date: '2027-02-22',
    });
    [{ id: w4Id }] = await trx('payroll_w4_elections').insert({
      technician_id: techId, form_year: 2027, filing_status: 'single', signed_on: '2026-01-02', effective_on: '2026-01-02',
    }).returning('id');
    await payCheck('2027-03-08', '2027-03-19'); // its week holds March 12, the day line 1 counts
    await syncPayrollFilings({ conn: trx, today: '2027-04-01' });
    await payDeposit(TAX);
  });
  afterEach(async () => { await trx.rollback(); });
  afterAll(async () => {
    await database.destroy();
    for (const name of GATES) { if (OLD[name] === undefined) delete process.env[name]; else process.env[name] = OLD[name]; }
  });

  test('one notice with Hold, filed the next business day, and marked filed once the IRS accepts', async () => {
    await run(NOTICE);
    await run(NOTICE);
    expect(service.calls).toEqual([]);
    expect(await bells()).toEqual([expect.objectContaining({
      title: 'Billing — Form 941 for Q1 2027 files Wed, Apr 21 unless held', body: 'Tax $253.00, deposits $253.00.',
      buttons: expect.objectContaining({ items: [expect.objectContaining({ label: 'Hold' })] }),
    })]);

    await run(SEND);
    expect(service.calls.map((call) => call.action)).toEqual(['Create', 'Status', 'Validate', 'Transmit']);
    const [sent] = service.calls[0].body.Form941Records;
    expect(sent.ReturnHeader).toMatchObject({ TaxYr: '2027', Qtr: 'Q1', Business: { BusinessId: ENV.TAXBANDITS_BUSINESS_ID } });
    expect(sent.ReturnData.Form941).toMatchObject({
      EmployeeCnt: 1, WagesAmt: 1000, FedIncomeTaxWHAmt: 100, SocialSecurityTaxAmt_Col2: 124, TaxOnMedicareWagesTipsAmt_Col2: 29,
      TotTaxAfterAdjustmentAndNonRfdCr: 253, TotTaxDepositAmt: 253, BalanceDueAmt: 0, OverpaidAmt: 0, OverPaymentRecoveryType: null,
    });
    expect(await bells()).toEqual([]);
    expect((await calendarRow()).status).toBe('prepared'); // its deadline bells keep ringing until the IRS accepts

    await run(NEXT);
    expect((await filing()).status).toBe('transmitted');
    service.next.Status = { RecordStatus: 'Accepted' };
    await run(LATER);
    expect((await filing()).status).toBe('accepted');
    expect(await calendarRow()).toEqual({ status: 'filed', filed_on: SEND, confirmation_number: (await filing()).submission_id });
    await run('2027-04-26');
    expect(service.sent).toBe(1);
  });

  test('held: nothing is filed until Release, which brings a new notice first', async () => {
    await run(NOTICE);
    expect(await tap('hold')).toMatchObject({ ok: true });
    await run(SEND);
    expect(service.calls).toEqual([]);
    expect((await bells())[0].buttons.items[0].label).toBe('Release');
    expect(await tap('again')).toMatchObject({ ok: true });
    await run(NEXT);
    expect(service.calls).toEqual([]);
    await run(LATER);
    expect(service.sent).toBe(1);
    expect(await tap('hold')).toMatchObject({ ok: false, code: 'changed' });
  });

  test('numbers that changed after the notice ring a new notice and are not filed that day', async () => {
    await run(NOTICE);
    await payDeposit(30000);
    await run(SEND);
    expect(service.calls).toEqual([]);
    expect((await bells()).map((bell) => bell.body)).toEqual(['Tax $253.00, deposits $300.00, $47.00 goes to the next quarter.']);
    await run(NEXT);
    expect(service.sent).toBe(1);
  });

  test('an overpayment pays the next quarter once the IRS accepts', async () => {
    await payDeposit(30000);
    await run(NOTICE);
    await run(SEND);
    expect(service.calls[0].body.Form941Records[0].ReturnData.Form941).toMatchObject({ OverpaidAmt: 47, OverPaymentRecoveryType: 'APPLYTORETURN' });
    await payCheck('2027-03-22', '2027-04-02');
    await syncPayrollFilings({ conn: trx, today: NEXT });
    service.next.Status = { RecordStatus: 'Accepted' };
    await run(NEXT);
    const rows = await trx('tax_filing_calendar').where('source_key', 'like', 'payroll:941_deposit:2027-04%').orderBy('source_key')
      .select('filing_type', 'status', 'amount_due', 'amount_paid');
    expect(rows).toMatchObject([
      { filing_type: 'payroll_941_credit', status: 'paid', amount_paid: '47.00' }, { filing_type: 'payroll_941_deposit', status: 'upcoming', amount_due: '206.00' },
    ]);
    const april = (await depositPlan({ conn: trx, today: '2027-05-01' })).find((month) => month.month === '2027-04');
    expect(april).toMatchObject({ toScheduleCents: 20600, short: false, payments: [] });
  });

  const depositsOf = (month) => trx('tax_filing_calendar').where('source_key', 'like', `payroll:941_deposit:${month}%`).orderBy('source_key')
    .select('source_key', 'filing_type', 'status', 'amount_due', 'amount_paid', 'title');

  test('credit a month does not need pays the next month, in the plan at once and on the calendar when the month is over', async () => {
    await payCheck('2027-03-22', '2027-04-02');
    await payCheck('2027-04-26', '2027-05-07');
    const may = async (today) => (await depositPlan({ conn: trx, today })).find((month) => month.month === '2027-05')?.toScheduleCents || 0;
    const before = await may('2027-04-23');
    await saveCredit(trx, { quarter: '2027-Q1', cents: 200000, today: '2027-04-23' });
    const after = await may('2027-04-23');
    expect(before - after).toBeGreaterThan(50000);
    expect(await depositsOf('2027-05')).toEqual([]);

    await run('2027-05-10');
    await run('2027-05-11');
    expect(await depositsOf('2027-04')).toEqual([expect.objectContaining({ filing_type: 'payroll_941_credit', amount_paid: '253.00' })]);
    expect(await depositsOf('2027-05')).toEqual([expect.objectContaining({ filing_type: 'payroll_941_credit', amount_paid: '1747.00' })]);
    await run('2027-07-01'); // June had no pay: what is left stays in June, for the quarter's own return
    await run('2027-08-02');
    const left = await Promise.all(['2027-04', '2027-05', '2027-06', '2027-07'].map(depositsOf));
    expect(left.map((rows) => rows.map((row) => row.amount_paid))).toEqual([['253.00'], ['253.00'], ['1494.00'], []]);
  });

  test('a month already paid in full passes its whole credit on and keeps its own payment', async () => {
    await payCheck('2027-03-22', '2027-04-02');
    await saveCredit(trx, { quarter: '2027-Q1', cents: 4700, today: '2027-04-23' });
    await trx('tax_filing_calendar').insert({
      filing_type: 'payroll_941_deposit', title: 'Sample', period_label: 'April 2027', due_date: '2027-05-17', status: 'paid', amount_paid: '253.00',
      paid_date: '2027-05-17', source_key: 'payroll:941_deposit:2027-04:balance:1',
    });
    await run('2027-05-03');
    expect(await depositsOf('2027-04')).toEqual([{
      source_key: 'payroll:941_deposit:2027-04', filing_type: 'payroll_941_deposit', status: 'paid', amount_due: null, amount_paid: '253.00', title: expect.not.stringMatching(/Sample|credit/),
    }]);
    expect(await depositsOf('2027-05')).toEqual([expect.objectContaining({ filing_type: 'payroll_941_credit', amount_paid: '47.00' })]);
  });

  test('a send with no answer is asked about the next day and never sent again', async () => {
    await run(NOTICE);
    service.next.Transmit = { down: true };
    await run(SEND);
    expect((await filing()).status).toBe('sending');
    expect((await bells())[0].title).toBe('Billing — check why Form 941 for Q1 2027 is not filed');
    await run(NEXT);
    expect((await filing()).status).toBe('transmitted');
    expect(service.sent).toBe(1);
    expect(service.count('Create')).toBe(1);
    service.next.Status = { RecordStatus: 'Accepted' };
    await run(LATER);
    expect(await calendarRow()).toMatchObject({ status: 'filed', filed_on: SEND }); // the day it went, not the day it was seen
  });

  test('a return released after the next quarter ended is still noticed and filed', async () => {
    const quarters = () => service.calls.filter((call) => call.action === 'Create').map((call) => call.body.Form941Records[0].ReturnHeader.Qtr);
    const tapQ1 = async (id) => buttonHandler.run({ item: { id, args: { filingId: (await trx('payroll_efilings').where({ period: '2027-Q1' }).first()).id } }, technicianId: techId });
    await run(NOTICE);
    await tapQ1('hold');
    await run('2027-07-06');
    await run('2027-07-07');
    expect(quarters()).toEqual(['Q2']); // the quarter that just ended does not wait for the held one
    expect(await tapQ1('again')).toMatchObject({ ok: true });
    await run('2027-07-08');
    expect((await bells()).map((bell) => bell.title)).toEqual(['Billing — Form 941 for Q1 2027 files Fri, Jul 9 unless held']);
    await run('2027-07-09');
    expect(quarters()).toEqual(['Q2', 'Q1']);
  });

  test('an overpayment on a return filed after the next quarter is over comes back as a refund, and no credit is saved', async () => {
    await payDeposit(30000);
    await run(NOTICE);
    await tap('hold');
    await trx('tax_filing_calendar').where({ source_key: 'payroll:941:2027-Q2' }).update({ status: 'filed' });
    await tap('again');
    await run('2027-08-03');
    expect((await bells())[0].body).toBe('Tax $253.00, deposits $300.00, $47.00 comes back from the IRS.');
    await run('2027-08-04');
    expect(service.calls[0].body.Form941Records[0].ReturnData.Form941).toMatchObject({ OverpaidAmt: 47, OverPaymentRecoveryType: 'REFUND' });
    service.next.Status = { RecordStatus: 'Accepted' };
    await run('2027-08-05');
    expect((await calendarRow()).status).toBe('filed');
    expect(await trx('tax_filing_calendar').where({ filing_type: 'payroll_941_credit' })).toEqual([]);
  });

  test('the next quarter waits while a return with a credit for it is at the IRS', async () => {
    await payDeposit(30000);
    await run('2027-06-29');
    await run('2027-06-30');
    await run('2027-07-06');
    expect((await trx('payroll_efilings')).map((row) => row.period)).toEqual(['2027-Q1']);
    service.next.Status = { RecordStatus: 'Accepted' };
    await run('2027-07-07');
    await run('2027-07-09'); // two business days later, as for any deposit
    expect((await trx('payroll_efilings').orderBy('period')).map((row) => [row.period, row.status])).toEqual([['2027-Q1', 'accepted'], ['2027-Q2', 'notice']]);
  });

  test('missing settings leave the Release button of a held return alone, and ring for nothing already filed', async () => {
    const gone = { ...ENV, TAXBANDITS_SIGNATURE_PIN: '' };
    await run(NOTICE);
    await tap('hold');
    await run(SEND, gone);
    expect((await bells()).map((bell) => bell.buttons?.items[0].label)).toEqual(['Release']);
    await trx('tax_filing_calendar').where({ source_key: 'payroll:941:2027-Q1' }).update({ status: 'filed' });
    await run(NEXT);
    await run(LATER, gone);
    expect(await bells()).toEqual([]); // a person filed it while it was held
    await trx('payroll_efilings').del();
    await run(LATER, gone);
    expect(await bells()).toEqual([]); // filed by hand from the start
  });

  test('a return still open from last year is noticed too, and a quarter that is not over is not', async () => {
    await trx('tax_filing_calendar').insert({ filing_type: 'payroll_941', title: 'Sample', period_label: 'Q4 2026', due_date: '2027-02-01', status: 'upcoming', source_key: 'payroll:941:2026-Q4' });
    await trx('tax_filing_calendar').insert({ filing_type: 'payroll_941', title: 'Sample', period_label: 'Q3 2027', due_date: '2027-11-01', status: 'upcoming', source_key: 'payroll:941:2027-Q3' });
    await run(NOTICE);
    expect((await trx('payroll_efilings').orderBy('period')).map((row) => row.period)).toEqual(['2026-Q4', '2027-Q1']);
  });

  test.each([
    ['a draft pay run', async () => {
      const id = randomUUID();
      await trx('payroll_runs').insert({ id, week_start: '2027-03-01', pay_date: '2027-03-12', status: 'draft' });
      await run(SEND);
      await trx('payroll_runs').where({ id }).del();
    }],
    ['missing keys', () => run(SEND, { ...ENV, TAXBANDITS_SIGNATURE_PIN: '' })],
  ])('%s took the notice away, so a new one with Hold comes before it files', async (_what, block) => {
    await run(NOTICE);
    await block();
    expect((await bells()).map((bell) => bell.buttons)).toEqual([undefined]);
    await run(NEXT);
    expect(service.calls).toEqual([]);
    expect((await bells()).map((bell) => bell.buttons.items[0].label)).toEqual(['Hold']);
    await run(LATER);
    expect(service.sent).toBe(1);
  });

  test('a refusal that comes back from the send itself never says nothing was filed', async () => {
    await run(NOTICE);
    service.next.Transmit = { refuse: 400 };
    await run(SEND);
    expect((await filing()).status).toBe('sending');
    expect(await tap('again')).toMatchObject({ ok: false });
  });

  test('a rejected status that comes back among the errors is still the IRS saying no', async () => {
    const [id, other] = [randomUUID(), randomUUID()];
    const body = { SubmissionId: id, Form941Records: { SuccessRecords: null, ErrorRecords: [{ RecordId: other, RecordStatus: 'Rejected', Errors: [{ Id: 'R0000-922' }] }] } };
    const fetchImpl = async (url) => ({ status: 200, json: async () => (url.includes('expressauth') ? { AccessToken: 'sample-access' } : body) });
    expect(await createEfileClient({ fetchImpl, env: ENV }).status('941', { submissionId: id, recordId: other }))
      .toEqual({ submissionId: id, recordId: other, status: 'Rejected', codes: ['R0000-922'] });
  });

  test('the keys only go to the service itself', () => {
    for (const base of ['http://api.taxbandits.com', 'https://taxbandits.com.example.com', 'https://api.example.com']) {
      expect(createEfileClient({ env: { ...ENV, TAXBANDITS_API_BASE: base } }).configured).toBe(false);
    }
  });

  test('a create with no answer sent nothing, so a new notice comes first', async () => {
    await run(NOTICE);
    service.next.Create = { down: true };
    await run(SEND);
    await run(NEXT);
    expect(service.sent).toBe(0);
    expect((await bells())[0].title).toBe('Billing — Form 941 for Q1 2027 files Fri, Apr 23 unless held');
    await run(LATER);
    expect(service.sent).toBe(1);
  });

  test('a return the IRS rejects rings with its code, and goes again only after Try again', async () => {
    await run(NOTICE);
    await run(SEND);
    service.next.Status = { RecordStatus: 'Rejected', Errors: [{ Id: 'R0000-922', Message: 'Sample' }] };
    await run(NEXT);
    expect(await bells()).toEqual([expect.objectContaining({
      title: 'Billing — fix Form 941 for Q1 2027, it was not accepted', body: 'Nothing is filed yet; the e-file account says why (R0000-922).',
    })]);
    expect((await calendarRow()).status).toBe('upcoming');
    await run(LATER);
    expect(service.sent).toBe(1);
    await tap('again');
    await run('2027-04-26');
    await run('2027-04-27');
    expect(service.sent).toBe(2);
  });

  test.each([
    ['a deposit that is not paid', () => trx('tax_filing_calendar').where({ source_key: 'payroll:941_deposit:2027-03' }).update({ status: 'upcoming', amount_paid: null, paid_date: null }), null],
    ['a deposit paid yesterday', () => payDeposit(TAX, '2027-04-22'), null],
    ['a deposit the bank has not shown', () => { for (const gate of ['GATE_PAYROLL_BANK_MATCH', 'GATE_BANK_IMPORT', 'GATE_PNL_PAY_RUN_WAGES']) process.env[gate] = 'true'; }, null],
    ['a return a person already filed', () => trx('tax_filing_calendar').where({ source_key: 'payroll:941:2027-Q1' }).update({ status: 'filed' }), null],
    ['tax that is not deposited', () => payDeposit(20000).then(() => trx('tax_filing_calendar').where('source_key', 'like', 'payroll:941_deposit:%:balance:%').del()), /\$53\.00 of its tax is not deposited/],
    ['a pay run that is not final', () => trx('payroll_runs').insert({ id: randomUUID(), week_start: '2027-03-01', pay_date: '2027-03-12', status: 'draft' }), /not final/],
  ])('nothing is filed with %s', async (_what, change, words) => {
    await change();
    await run(NOTICE);
    await run(SEND);
    await run(NEXT);
    expect(service.calls).toEqual([]);
    const open = await bells();
    expect(open).toHaveLength(words ? 1 : 0);
    if (words) expect(open[0].body).toMatch(words);
  });

  test('a test files on the test site and leaves the tax calendar alone', async () => {
    process.env.GATE_PAYROLL_EFILE = 'test';
    const env = { ...ENV, TAXBANDITS_API_BASE: undefined };
    await payDeposit(30000);
    for (const day of [NOTICE, SEND]) await run(day, env);
    service.next.Status = { RecordStatus: 'Accepted' };
    await run(NEXT, env);
    expect((await filing()).status).toBe('accepted');
    expect(new Set(service.calls.map((call) => call.host))).toEqual(new Set(['testapi.taxbandits.com']));
    expect((await calendarRow()).status).toBe('upcoming');
    expect(await trx('tax_filing_calendar').where({ filing_type: 'payroll_941_credit' })).toEqual([]);
  });

  test('a test leaves the credit of an earlier live return where it is', async () => {
    process.env.GATE_PAYROLL_EFILE = 'test';
    await payCheck('2027-03-22', '2027-04-02');
    await saveCredit(trx, { quarter: '2027-Q1', cents: 200000, today: '2027-04-23' });
    const rows = () => trx('tax_filing_calendar').orderBy('source_key').select('source_key', 'status', 'amount_due', 'amount_paid');
    const before = await rows();
    await run('2027-05-10', { ...ENV, TAXBANDITS_API_BASE: undefined });
    expect(await rows()).toEqual(before);
  });

  test.each([['test', ENV], ['true', { ...ENV, TAXBANDITS_API_BASE: undefined }], ['true', { ...ENV, TAXBANDITS_SIGNATURE_PIN: '' }]])(
    'gate %s with settings that do not match it: nothing is sent and one bell rings', async (gate, env) => {
      process.env.GATE_PAYROLL_EFILE = gate;
      for (const day of [NOTICE, SEND, NEXT]) await run(day, env);
      expect(service.calls).toEqual([]);
      expect(await bells()).toHaveLength(1);
    },
  );

  test('off: no query, no call', async () => {
    delete process.env.GATE_PAYROLL_EFILE;
    expect(await run(NOTICE)).toEqual({ skipped: 'gate_off' });
    expect(await filing()).toBeUndefined();
  });

  test('no key, PIN or answer text reaches the log, the bell or the table', async () => {
    await run(NOTICE);
    service.next.Create = { refuse: 400 };
    await run(SEND);
    service.next.Status = { refuse: 401 };
    const seen = JSON.stringify([logger.error.mock.calls, await bells(), await filing()]);
    expect(seen).toContain('F00-100088');
    for (const secret of ['sample-secret', 'sample-user', 'sample-access', '0123456789', '123-45-6789']) expect(seen).not.toContain(secret);
  });
});
