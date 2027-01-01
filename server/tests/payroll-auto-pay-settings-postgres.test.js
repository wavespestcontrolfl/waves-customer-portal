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
const { parseETDateTime: at } = require('../utils/datetime-et');

jest.setTimeout(60000);

const WEEK = '2026-09-14';
const TUE = at('2026-09-22T08:11');
const WED = at('2026-09-23T08:11');
const ENV = {
  GATE_PAYROLL: 'true', GATE_PAYROLL_MERCURY_STATUS: 'true', GATE_PAYROLL_MERCURY_PAY: 'true', GATE_PAYROLL_AUTO_PAY: 'true',
  PAYROLL_AUTO_PAY_MAX_CHECK_DOLLARS: '3000', PAYROLL_AUTO_PAY_MAX_WEEK_DOLLARS: '9000',
};

postgres('the automatic pay screen', () => {
  let database;
  let trx;
  let send;
  let read;
  let alpha;
  const ADMIN = randomUUID();
  const OLD = Object.fromEntries(Object.keys(ENV).map((key) => [key, process.env[key]]));
  const tick = (now) => autoPay.runTick({ now, sendClient: send, readClient: read });
  const look = (now = WED) => screen.overview({ now });
  const week = () => trx('payroll_auto_pay_weeks').where({ week_start: WEEK }).first();
  const okNow = async () => screen.okPayee(alpha, await screen.getPayee(alpha, { client: read }), ADMIN, { client: read, now: TUE });
  const ready = async () => { await screen.setLimits({ check: 2000, week: '4000.00' }, ADMIN, { now: TUE }); await okNow(); };
  const hoursChange = () => trx('time_weekly_summary').where({ technician_id: alpha }).update({ regular_minutes: '2460.00' });
  const release = async (now = WED) => screen.releaseWeek(WEEK, { token: (await look(now)).week.token }, ADMIN, { now });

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
    expect((await look(TUE)).week).toMatchObject({ weekStart: WEEK, sendOn: '2026-09-23', noticed: true, held: false, canHold: true, canRelease: false, checks: [{ name: 'Sample Alpha', hours: '40.00', sends: true, out: false }] });
    expect(await tick(WED)).toEqual([]);
    expect((await look()).week).toMatchObject({ canHold: false, canRelease: false, checks: [{ out: true }] });
  });

  it('refuses a limit over the server\'s own, and saves neither', async () => {
    await expect(screen.setLimits({ check: 3000.01, week: 4000 }, ADMIN)).rejects.toMatchObject({ status: 400, message: 'The server allows $3,000.00 at most for one paycheck.' });
    await expect(screen.setLimits({ check: 2000, week: 9001 }, ADMIN)).rejects.toMatchObject({ status: 400, message: 'The server allows $9,000.00 at most for one week.' });
    for (const bad of [{}, { check: 0, week: 10 }, { check: 'lots', week: 10 }, { check: -1, week: 10 }]) await expect(screen.setLimits(bad, ADMIN)).rejects.toMatchObject({ status: 400 });
    expect((await look()).limits).toEqual({ check: null, week: null });
  });

  it('Stop stops the send and starting again lets it go', async () => {
    await ready();
    await tick(TUE);
    await screen.setStopped({ stopped: true }, ADMIN, { now: WED });
    expect((await tick(WED)).map((one) => one.key)).toEqual(['stopped']);
    await screen.setStopped({ stopped: false }, ADMIN, { now: WED });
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
    await screen.setLimits({ check: 100, week: 100 }, ADMIN, { now: WED });
    read.recipientFingerprint.mockResolvedValue({ name: 'Sample Alpha', status: 'active', fingerprint: 'salt:two' });
    await release();
    expect((await tick(WED)).map((one) => one.key.slice(0, 5)).sort()).toEqual(['over-', 'over-', 'payee']);
    expect(send.sendPayment).not.toHaveBeenCalled();
    const { token, canRelease } = (await look()).week;
    expect(canRelease).toBe(false);
    await expect(screen.releaseWeek(WEEK, { token }, ADMIN, { now: at('2026-09-24T15:00') })).rejects.toMatchObject({ status: 409 });
    await expect(screen.releaseWeek('2026-09-07', { token }, ADMIN, { now: WED })).rejects.toMatchObject({ status: 404 });
  });

  it('someone Bank Import shows as already paid is out, so there is nothing to hold or release', async () => {
    await ready();
    await tick(TUE);
    const { run_id: runId, token } = await week();
    await require('../services/payroll-runs').finalizeRun(runId, { token }, null, trx);
    const check = await trx('payroll_checks').where({ run_id: runId }).first('id');
    await trx('bank_transactions').insert({
      account_label: 'qa', account_type: 'bank', txn_date: '2026-09-22', description: 'QA transfer', amount: '1.00', direction: 'debit', row_hash: randomUUID(), matched_payroll_check_id: check.id,
    });
    expect((await look()).week).toMatchObject({ canHold: false, canRelease: false, checks: [{ out: true }] });
  });

  it('asks for a new OK when the bank details or the recipient change, and the OK is of what Mercury shows now', async () => {
    await ready();
    await tick(TUE);
    const shown = await screen.getPayee(alpha, { client: read });
    expect(shown).toEqual({ recipientId: expect.any(String), mercuryName: 'Sample Alpha' });
    read.recipientFingerprint.mockResolvedValue({ name: 'Someone Else', status: 'active', fingerprint: 'salt:two' });
    await tick(WED);
    expect((await look()).payees).toEqual([{ technicianId: alpha, name: 'Sample Alpha' }]);
    await expect(screen.okPayee(alpha, shown, ADMIN, { client: read })).rejects.toMatchObject({ status: 409 });
    expect((await trx('payroll_recipient_oks').where({ technician_id: alpha }).first()).fingerprint).toBe('salt:one');
    await screen.okPayee(alpha, { ...shown, mercuryName: 'Someone Else' }, ADMIN, { client: read, now: WED });
    expect((await look()).payees).toEqual([]);
    expect(await tick(at('2026-09-23T08:26'))).toEqual([]);
    expect(send.sendPayment).toHaveBeenCalledTimes(1);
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
    await screen.setStopped({ stopped: true }, ADMIN);
    const rows = await trx('audit_log').where({ actor_id: ADMIN }).where('action', 'like', 'payroll.auto_pay_%').select('action', 'metadata');
    expect(rows.map((row) => row.action).sort()).toEqual(['held', 'limits_set', 'payee_ok', 'released', 'stopped'].map((one) => `payroll.auto_pay_${one}`));
    expect(JSON.stringify(rows)).not.toMatch(/salt|Sample/);
    expect((await week()).released_by).toBe(ADMIN);
  });
});
