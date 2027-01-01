// Real PostgreSQL transactions (rolled back): what the owner sees and sets for automatic paychecks (Staff > Pay > Runs).
// Limits stay under the server's own, Release lets go only the numbers on screen, and an OK is of what Mercury shows now.
// No real Mercury call is possible: every test passes fake clients. All names and ids are synthetic.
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
const { MercuryError } = require('../services/mercury-client');
const autoPay = require('../services/payroll-auto-pay');
const screen = require('../services/payroll-auto-pay-settings');
const payrollRuns = require('../services/payroll-runs');
const { parseETDateTime: at } = require('../utils/datetime-et');

jest.setTimeout(60000);

const WEEK = '2026-09-14';
const TUE = at('2026-09-22T08:11');
const WED = at('2026-09-23T08:11');
const ENV = {
  GATE_PAYROLL: 'true', GATE_PAYROLL_MERCURY_STATUS: 'true', GATE_PAYROLL_MERCURY_PAY: 'true', GATE_PAYROLL_AUTO_PAY: 'true',
  PAYROLL_AUTO_PAY_MAX_CHECK_DOLLARS: '3000', PAYROLL_AUTO_PAY_MAX_WEEK_DOLLARS: '9000', JWT_SECRET: 'synthetic-test-secret',
};

const SWITCHES = ['TIME_OFF', 'PAY_LINES', 'PRODUCTION_SHARE', 'COMMISSION_LEDGER', 'REVIEW_BONUS_IMPORT', 'BANK_MATCH'].map((name) => `GATE_PAYROLL_${name}`);

postgres('the automatic pay screen', () => {
  let database;
  let trx;
  let send;
  let read;
  let alpha;
  const ADMIN = randomUUID();
  const OLD = Object.fromEntries([...Object.keys(ENV), ...SWITCHES].map((key) => [key, process.env[key]]));
  const tick = (now) => autoPay.runTick({ now, sendClient: send, readClient: read });
  const look = (now = WED) => screen.overview({ now });
  const week = () => trx('payroll_auto_pay_weeks').where({ week_start: WEEK }).first();
  const okNow = async () => screen.okPayee(alpha, { token: (await screen.getPayee(alpha, { client: read })).token }, ADMIN, { client: read, now: TUE });
  const ready = async () => { await screen.saveSettings({ stopped: false, check: 2000, week: '4000.00' }, ADMIN, { now: TUE }); await okNow(); };
  const hoursChange = () => trx('time_weekly_summary').where({ technician_id: alpha }).update({ regular_minutes: '2460.00' });
  // The run's real token, also when the screen does not offer Release: the server must refuse by its own rules.
  const tokenNow = async () => payrollRuns.savedRun(await payrollRuns.liveRunOf(WEEK, trx)).token;
  const release = async (now = WED) => screen.releaseWeek(WEEK, { token: await tokenNow() }, ADMIN, { now });

  beforeAll(() => {
    Object.assign(process.env, ENV);
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 1, max: 3 } });
  });
  afterAll(async () => {
    for (const [key, value] of Object.entries(OLD)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await database.destroy();
  });
  beforeEach(async () => {
    Object.assign(process.env, ENV);
    for (const key of SWITCHES) delete process.env[key];
    trx = await database.transaction();
    mockConnection = trx;
    const accountId = randomUUID();
    send = { configured: true, accountId, getBalance: jest.fn().mockResolvedValue({ availableCents: 9000000 }), sendPayment: jest.fn().mockResolvedValue({ transactionId: 'tx-1', arrivesOn: '2026-09-25' }) };
    read = { configured: true, accountId, recipientFingerprint: jest.fn().mockResolvedValue({ name: 'Sample Alpha', status: 'active', fingerprint: 'salt:one' }) };
    await trx('technicians').insert({ id: ADMIN, name: 'Sample Owner', role: 'admin', employment_type: '1099', employment_status: 'active' });
    alpha = randomUUID();
    await trx('technicians').insert({
      id: alpha, name: 'Sample Alpha', employment_type: 'w2', employment_status: 'active', pay_rate: '22.00', pay_method: 'bank_transfer',
      pay_method_consent_on: '2026-01-02', mercury_recipient_id: randomUUID(),
    });
    await trx('payroll_w4_elections').insert({ technician_id: alpha, form_year: 2026, filing_status: 'single', signed_on: '2026-01-02', effective_on: '2026-01-02' });
    await trx('time_weekly_summary').insert({ technician_id: alpha, week_start: WEEK, week_end: '2026-09-20', status: 'approved', regular_minutes: '2400.00', overtime_minutes: '0.00' });
  });
  afterEach(async () => { mockConnection = null; await trx.rollback(); });

  it('starts with no limits and no OK, and both are needed before anything goes out', async () => {
    expect(await look(TUE)).toMatchObject({ mode: 'live', stopped: false, limits: { check: null, week: null }, problems: [{ key: 'limits' }], week: null, payees: [{ technicianId: alpha, name: 'Sample Alpha' }] });
    await ready();
    expect(await look(TUE)).toMatchObject({ limits: { check: 2000, week: 4000 }, problems: [], payees: [] });
    delete process.env.PAYROLL_AUTO_PAY_MAX_WEEK_DOLLARS;
    expect((await look(TUE)).problems.map((one) => one.key)).toEqual(['server']);
    process.env.PAYROLL_AUTO_PAY_MAX_WEEK_DOLLARS = '9000';
    expect(await tick(TUE)).toEqual([]);
    expect((await look(TUE)).week).toMatchObject({ weekStart: WEEK, sendOn: '2026-09-23', noticed: true, held: false, canHold: true, canRelease: false, checks: [{ name: 'Sample Alpha', hours: '40.00', status: 'left' }] });
    expect(await tick(WED)).toEqual([]);
    expect((await look()).week).toMatchObject({ canHold: false, canRelease: false, checks: [{ status: 'out' }] });
  });

  it('refuses a limit over the server\'s own, and saves neither', async () => {
    await expect(screen.saveSettings({ stopped: false, check: 3000.01, week: 4000 }, ADMIN)).rejects.toMatchObject({ status: 400, message: 'The server allows $3,000.00 at most for one paycheck.' });
    await expect(screen.saveSettings({ stopped: false, check: 2000, week: 9001 }, ADMIN)).rejects.toMatchObject({ status: 400, message: 'The server allows $9,000.00 at most for one week.' });
    for (const bad of [{}, { check: 1, week: 1 }, { stopped: false, check: 5 }, ...[0, 'lots', -1].map((check) => ({ stopped: false, check, week: 10 }))]) await expect(screen.saveSettings(bad, ADMIN)).rejects.toMatchObject({ status: 400 });
    expect((await look()).limits).toEqual({ check: null, week: null });
  });

  it('Stop stops the send and starting again lets it go', async () => {
    await ready();
    await tick(TUE);
    await screen.saveSettings({ stopped: true }, ADMIN, { now: WED });
    expect((await tick(WED)).map((one) => one.key)).toEqual(['stopped']);
    await expect(screen.saveSettings({ stopped: false, check: 9999, week: 9000 }, ADMIN, { now: WED })).rejects.toMatchObject({ status: 400 });
    expect(await look()).toMatchObject({ stopped: true, limits: { check: 2000, week: 4000 } });
    await screen.saveSettings({ stopped: false }, ADMIN, { now: WED });
    expect((await look()).problems).toEqual([]);
    expect(send.sendPayment).not.toHaveBeenCalled();
    await tick(at('2026-09-23T08:26'));
    expect(send.sendPayment).toHaveBeenCalledTimes(1);
  });

  it('a held week goes out only after Release', async () => {
    await ready();
    await tick(TUE);
    await expect(screen.holdShown('soon', ADMIN, { now: WED })).rejects.toMatchObject({ status: 404 });
    await screen.holdShown(WEEK, ADMIN, { now: WED });
    await tick(WED);
    expect((await look()).week).toMatchObject({ held: true, canHold: false, canRelease: true });
    expect(send.sendPayment).not.toHaveBeenCalled();
    await release();
    expect(await tick(at('2026-09-23T08:26'))).toEqual([]);
    expect(send.sendPayment).toHaveBeenCalledTimes(1);
  });

  it('Release lets the new numbers go the same day, and only the ones on screen', async () => {
    await ready();
    await tick(TUE);
    await hoursChange();
    expect((await tick(WED)).map((one) => one.key)).toEqual(['changed']);
    const shown = (await look()).week;
    expect(shown).toMatchObject({ canRelease: true, checks: [{ hours: '41.00' }] });
    await trx('time_weekly_summary').where({ technician_id: alpha }).update({ regular_minutes: '2280.00' });
    await expect(screen.releaseWeek(WEEK, { token: shown.token }, ADMIN, { now: WED })).rejects.toMatchObject({ status: 409 });
    const next = (await look()).week; // brought up to date by the refusal, still held back
    expect(next).toMatchObject({ canRelease: true, checks: [{ hours: '38.00' }] });
    expect(next.token).not.toBe(shown.token);
    await expect(screen.releaseWeek(WEEK, { token: shown.token }, ADMIN, { now: WED })).rejects.toMatchObject({ status: 409 });
    await tick(at('2026-09-23T08:26'));
    expect(send.sendPayment).not.toHaveBeenCalled();
    await release();
    expect((await look()).problems).toEqual([]);
    expect(await tick(at('2026-09-23T08:41'))).toEqual([]);
    expect(send.sendPayment).toHaveBeenCalledTimes(1);
  });

  it('Release never beats a limit, a changed payee or the cutoff', async () => {
    await ready();
    await tick(TUE);
    await screen.holdShown(WEEK, ADMIN, { now: WED });
    await screen.saveSettings({ stopped: false, check: 100, week: 100 }, ADMIN, { now: WED });
    read.recipientFingerprint.mockResolvedValue({ name: 'Sample Alpha', status: 'active', fingerprint: 'salt:two' });
    await release();
    expect((await tick(WED)).map((one) => one.key.slice(0, 5)).sort()).toEqual(['over-', 'over-', 'payee']);
    expect(send.sendPayment).not.toHaveBeenCalled();
    expect((await look()).week).toMatchObject({ canRelease: false, token: null });
    const token = await tokenNow();
    await expect(screen.releaseWeek(WEEK, { token }, ADMIN, { now: at('2026-09-24T15:00') })).rejects.toMatchObject({ status: 409 });
    await expect(screen.releaseWeek('2026-09-07', { token }, ADMIN, { now: WED })).rejects.toMatchObject({ status: 404 });
  });

  it('someone Bank Import shows as already paid is out, so there is nothing to hold or release', async () => {
    await ready();
    await tick(TUE);
    const { run_id: runId, token } = await week();
    await payrollRuns.finalizeRun(runId, { token }, null, trx);
    const check = await trx('payroll_checks').where({ run_id: runId }).first('id');
    await trx('bank_transactions').insert({
      account_label: 'qa', account_type: 'bank', txn_date: '2026-09-22', description: 'QA transfer', amount: '1.00', direction: 'debit', row_hash: randomUUID(), matched_payroll_check_id: check.id,
    });
    expect((await look()).week).toMatchObject({ canHold: false, canRelease: false, checks: [{ status: 'out' }] });
  });

  it('a paper check is his to pay until its number is recorded, and then it is paid', async () => {
    await ready();
    await trx('technicians').where({ id: alpha }).update({ pay_method: 'check' });
    await tick(TUE);
    const { run_id: runId } = await week();
    await payrollRuns.finalizeRun(runId, { token: await tokenNow() }, null, trx);
    const { id } = await trx('payroll_checks').where({ run_id: runId, status: 'finalized' }).first('id');
    expect((await look()).week.checks).toMatchObject([{ status: 'hand' }]);
    await payrollRuns.setCheckNumber(id, { checkNumber: '1001' }, null, trx);
    expect((await look()).week).toMatchObject({ canHold: false, checks: [{ status: 'paper' }] });
    await trx('payroll_checks').where({ id }).update({ check_number: null });
    await trx('payroll_payments').insert({ id: randomUUID(), check_id: id, technician_id: alpha, week_start: WEEK, attempt: 1, state: 'paper', path: 'approval', amount_cents: 100, check_number: '1002' });
    expect((await look()).week.checks).toMatchObject([{ status: 'paper' }]);
  });

  it('asks for a new OK when the bank details change, and the OK is only of the details that were checked', async () => {
    await ready();
    await tick(TUE);
    const shown = await screen.getPayee(alpha, { client: read });
    expect(shown).toEqual({ mercuryName: 'Sample Alpha', token: expect.stringMatching(/^salt:[0-9a-f]{64}$/) });
    read.recipientFingerprint.mockResolvedValue({ name: 'Sample Alpha', status: 'active', fingerprint: 'salt:two' });
    await tick(WED);
    expect((await look()).payees).toEqual([{ technicianId: alpha, name: 'Sample Alpha' }]);
    for (const token of [shown.token, 'salt:two', `salt:${'0'.repeat(64)}`]) await expect(screen.okPayee(alpha, { token }, ADMIN, { client: read })).rejects.toMatchObject({ status: 409 });
    expect((await trx('payroll_recipient_oks').where({ technician_id: alpha }).first()).fingerprint).toBe('salt:one');
    const { token } = await screen.getPayee(alpha, { client: read });
    await screen.okPayee(alpha, { token }, ADMIN, { client: read, now: WED });
    expect(read.recipientFingerprint).toHaveBeenLastCalledWith(expect.any(String), token);
    expect((await look()).payees).toEqual([]);
    expect(await tick(at('2026-09-23T08:26'))).toEqual([]);
    expect(send.sendPayment).toHaveBeenCalledTimes(1);
  });

  it('someone who left still shows while their last pay waits for an OK', async () => {
    await screen.saveSettings({ stopped: false, check: 2000, week: 4000 }, ADMIN, { now: TUE });
    await trx('technicians').where({ id: alpha }).update({ employment_status: 'inactive' });
    expect((await look(TUE)).payees).toEqual([]);
    expect((await tick(TUE)).map((one) => one.key)).toEqual([`payee-${alpha}`]);
    expect((await look(TUE)).payees).toEqual([{ technicianId: alpha, name: 'Sample Alpha' }]);
  });

  it.each([
    ['failed', () => send.sendPayment.mockRejectedValue(new MercuryError('rejected', { status: 400 }))],
    ['with no answer', () => send.sendPayment.mockRejectedValue(new MercuryError('unknown'))],
  ])('a payment that %s is never shown as sent', async (_what, set) => {
    await ready();
    await tick(TUE);
    set();
    await tick(WED);
    expect((await look()).week).toMatchObject({ canHold: false, canRelease: false, checks: [{ status: 'unsure' }] });
  });

  it('opens with seven look-ups, whoever is on the run: before, while Release is offered and after the pay went out', async () => {
    for (const key of SWITCHES) process.env[key] = 'true'; // as in production: each one makes working a draft out longer
    for (const name of ['Sample Beta', 'Sample Gamma', 'Sample Delta', 'Sample Epsilon']) {
      const [{ id }] = await trx('technicians').insert({ name, employment_type: 'w2', employment_status: 'active', pay_rate: '20.00', pay_method: 'check' }).returning('id');
      await trx('payroll_w4_elections').insert({ technician_id: id, form_year: 2026, filing_status: 'single', signed_on: '2026-01-02', effective_on: '2026-01-02' });
      await trx('time_weekly_summary').insert({ technician_id: id, week_start: WEEK, week_end: '2026-09-20', status: 'approved', regular_minutes: '2400.00', overtime_minutes: '0.00' });
    }
    await ready();
    const count = async () => {
      const seen = [];
      const listen = ({ sql }) => seen.push(sql);
      trx.on('query', listen);
      const { runs, autoPay: view } = await screen.runsScreen({ now: WED });
      expect(view.week.checks).toHaveLength(5);
      trx.removeListener('query', listen);
      expect({ runs, autoPay: view }).toEqual({ runs: await payrollRuns.listRuns(trx), autoPay: await look() });
      // Claude chats may open this screen (claude-read-by-hand.json) because it only looks things up.
      expect(seen.filter((sql) => !/^\s*(select|with|savepoint|release)\b/i.test(sql) || /for (update|share)|\b(insert into|delete from|nextval)\b/i.test(sql))).toEqual([]);
      return { all: seen.length, payments: seen.filter((sql) => /from "payroll_payments"/.test(sql)).length, runs: seen.filter((sql) => /from "payroll_runs"/.test(sql)).length, checks: seen.filter((sql) => /from "payroll_checks"/.test(sql)).length };
    };
    await tick(TUE);
    const draft = await count();
    await screen.holdShown(WEEK, ADMIN, { now: TUE });
    const held = await count();
    await release(TUE);
    await tick(WED);
    const sent = await count();
    expect([draft, held, sent]).toEqual(Array(3).fill({ all: 7, payments: 1, runs: 1, checks: 1 }));
  });

  it('asks Mercury for no longer than a screen may wait', async () => {
    const set = { MERCURY_API_TOKEN: 'synthetic', MERCURY_ACCOUNT_ID: randomUUID() };
    const before = Object.keys(set).map((key) => [key, process.env[key]]);
    const timer = jest.spyOn(global, 'setTimeout');
    const fetchNow = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('no network'));
    Object.assign(process.env, set);
    try {
      await expect(screen.getPayee(alpha)).rejects.toMatchObject({ status: 502 });
      expect(fetchNow).toHaveBeenCalledTimes(1);
      expect(timer.mock.calls.map(([, ms]) => ms)).toContain(2500);
    } finally {
      timer.mockRestore(); fetchNow.mockRestore();
      for (const [key, value] of before) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    }
  });

  it.each([
    ['Mercury does not answer', () => { read.recipientFingerprint.mockRejectedValue(new MercuryError('unknown')); }, 'Mercury did not answer. Try again.'],
    ['there is no bank account yet', () => { read.recipientFingerprint.mockRejectedValue(new MercuryError('unknown', { status: 200, code: 'no_bank_details' })); }, 'Mercury has no bank account for this person yet.'],
    ['the recipient was deleted', () => { read.recipientFingerprint.mockResolvedValue({ name: 'Sample Alpha', status: 'deleted', fingerprint: 'x:y' }); }, 'Mercury shows this recipient as deleted.'],
    ['no recipient is saved', () => trx('technicians').where({ id: alpha }).update({ mercury_recipient_id: null }), 'Add this person\'s Mercury recipient first.'],
  ])('no OK when %s', async (_what, set, message) => {
    await set();
    await expect(screen.getPayee(alpha, { client: read })).rejects.toMatchObject({ message });
  });

  it('keeps who did what, with no name, hash or number of the bank in it', async () => {
    await ready();
    await tick(TUE);
    await screen.holdShown(WEEK, ADMIN, { now: WED });
    await release();
    await screen.saveSettings({ stopped: true }, ADMIN);
    const rows = await trx('audit_log').where({ actor_id: ADMIN }).where('action', 'like', 'payroll.auto_pay_%').select('action', 'metadata');
    expect(rows.map((row) => row.action).sort()).toEqual(['held', 'payee_ok', 'released', 'settings_saved', 'settings_saved'].map((one) => `payroll.auto_pay_${one}`));
    expect(JSON.stringify(rows)).not.toMatch(/salt|Sample/);
    expect((await week()).released_by).toBe(ADMIN);
  });
});
