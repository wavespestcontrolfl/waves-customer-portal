// Real PostgreSQL transactions (rolled back): automatic paychecks. The notice comes the day before, one problem holds the
// whole run, each paycheck is sent once whatever crashes or repeats, and the database keeps one payment per employee and
// pay week. No real Mercury call is possible: every test passes fake clients. All names and ids are synthetic.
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
const { sendDirectPayment } = require('../services/payroll-direct-pay');
const poller = require('../services/payroll-mercury-poller');
const payrollRuns = require('../services/payroll-runs');
const mercury = require('../services/payroll-mercury');
const approval = require('../services/timesheet-approval');
const { parseETDateTime } = require('../utils/datetime-et');

jest.setTimeout(60000);

const WEEK = '2026-09-14'; // pay Fri 2026-09-25: notice Tue 22, send Wed 23, cutoff Thu 24 at 3 PM
const TUE = parseETDateTime('2026-09-22T08:11');
const WED = parseETDateTime('2026-09-23T08:11');
const ACCOUNT = randomUUID();
const ENV = {
  GATE_PAYROLL: 'true', GATE_PAYROLL_MERCURY_STATUS: 'true', GATE_PAYROLL_MERCURY_PAY: 'true', GATE_PAYROLL_AUTO_PAY: 'true',
  PAYROLL_AUTO_PAY_MAX_CHECK_DOLLARS: '3000', PAYROLL_AUTO_PAY_MAX_WEEK_DOLLARS: '9000',
};
const at = (text) => parseETDateTime(text);

postgres('automatic paychecks', () => {
  let database;
  let trx;
  let send;
  let read;
  const ADMIN = randomUUID();
  const OLD = Object.fromEntries(Object.keys(ENV).map((key) => [key, process.env[key]]));

  const tech = async (name, patch = {}) => {
    const id = randomUUID();
    const recipient = randomUUID();
    await trx('technicians').insert({
      id, name, employment_type: 'w2', employment_status: 'active', pay_rate: '22.00', pay_method: 'bank_transfer',
      pay_method_consent_on: '2026-01-02', mercury_recipient_id: recipient, ...patch,
    });
    await trx('payroll_w4_elections').insert({ technician_id: id, form_year: 2026, filing_status: 'single', signed_on: '2026-01-02', effective_on: '2026-01-02' });
    if ((patch.mercury_recipient_id === undefined)) await trx('payroll_recipient_oks').insert({ technician_id: id, recipient_id: recipient, fingerprint: 'salt:same' });
    return id;
  };
  const approvedWeek = (id, minutes = '2400.00', weekStart = WEEK) => trx('time_weekly_summary').insert({
    technician_id: id, week_start: weekStart, week_end: '2026-09-20', status: 'approved', regular_minutes: minutes, overtime_minutes: '0.00',
  });
  const staff = async (...names) => {
    const ids = [];
    for (const name of names.length ? names : ['Sample Alpha']) { ids.push(await tech(name)); await approvedWeek(ids[ids.length - 1]); }
    return ids;
  };
  const shift = (id, day, patch = {}) => trx('time_entries').insert({
    technician_id: id, entry_type: 'shift', status: 'completed', clock_in: at(`${day}T08:00`), clock_out: at(`${day}T16:00`), duration_minutes: '480.00', ...patch,
  });
  const limits = (patch = {}) => trx('payroll_auto_pay_settings').where({ id: 1 }).update({ max_check_cents: 300000, max_week_cents: 900000, stopped_at: null, ...patch });
  const tick = (now) => autoPay.runTick({ now, sendClient: send, readClient: read });
  const keys = (problems) => (problems || []).map((one) => one.key.replace(/-[0-9a-f]{8}-.*$/, '')).sort();
  const payments = () => trx('payroll_payments').where({ week_start: WEEK }).orderBy(['created_at', 'attempt']);
  const week = () => trx('payroll_auto_pay_weeks').where({ week_start: WEEK }).first();
  const poll = (now) => poller.pollPayments({ client: read, now });
  const openBells = async () => (await trx('notifications').where({ recipient_type: 'admin', category: 'payroll' }).whereNull('done_at')
    .whereRaw("metadata->>'dedupeKey' like 'payroll-auto%'").select('title', 'body', 'detail', 'metadata'));
  const refused = async (work) => {
    await trx.raw('SAVEPOINT attempt');
    let error;
    try { await work(); } catch (err) { error = err; }
    await trx.raw('ROLLBACK TO SAVEPOINT attempt');
    return error;
  };
  // Notice on Tuesday, then the send-day pass.
  const noticeThen = async (change = async () => {}, now = WED) => {
    expect(await tick(TUE)).toEqual([]);
    expect(send.sendPayment).not.toHaveBeenCalled();
    await change();
    return tick(now);
  };
  const expectHeld = async (problems, key) => {
    expect(keys(problems)).toContain(key);
    expect(send.sendPayment).not.toHaveBeenCalled();
    expect((await payments()).filter((row) => row.claimed_at)).toHaveLength(0);
    expect((await openBells()).some((bell) => bell.metadata.dedupeKey.startsWith(`payroll-auto:${WEEK}:${key}`))).toBe(true);
  };

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = process.env.WAVES_DATABASE_ENVIRONMENT === 'test' && /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) && !privateQa) throw new Error('Use an isolated local/CI database or labeled private QA database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    Object.assign(process.env, ENV);
    trx = await database.transaction();
    mockConnection = trx;
    await trx('technicians').insert({ id: ADMIN, name: 'Sample Admin', role: 'admin', employment_type: '1099', employment_status: 'active' });
    await limits();
    send = {
      configured: true, accountId: ACCOUNT, getBalance: jest.fn(async () => ({ availableCents: 1000000 })),
      sendPayment: jest.fn(async () => ({ transactionId: `tx-${randomUUID()}` })),
    };
    read = {
      configured: true, accountId: ACCOUNT, recipientFingerprint: jest.fn(async () => ({ name: 'Sample', status: 'active', fingerprint: 'salt:same' })),
      listTransactions: jest.fn(async () => []), listRequests: jest.fn(async () => []), getRequest: jest.fn(), requestSendMoney: jest.fn(),
    };
  });
  afterEach(async () => {
    expect(read.requestSendMoney).not.toHaveBeenCalled();
    await trx.rollback();
    for (const key of Object.keys(ENV)) { if (OLD[key] === undefined) delete process.env[key]; else process.env[key] = OLD[key]; }
  });
  afterAll(async () => { if (database) await database.destroy(); });

  describe('the days', () => {
    it.each([
      ['a plain week', '2026-09-14', { noticeOn: '2026-09-22', sendOn: '2026-09-23' }, '2026-09-24T15:00'],
      ['a Monday holiday moves nothing: pay still has its two days', '2026-08-31', { noticeOn: '2026-09-08', sendOn: '2026-09-09' }, '2026-09-10T15:00'],
      ['a Wednesday holiday (Nov 11) moves both days earlier', '2026-11-02', { noticeOn: '2026-11-09', sendOn: '2026-11-10' }, '2026-11-12T15:00'],
      ['a Thursday holiday (Thanksgiving) moves both days earlier', '2026-11-16', { noticeOn: '2026-11-23', sendOn: '2026-11-24' }, '2026-11-25T15:00'],
      ['a Friday holiday (Christmas) moves both days earlier', '2026-12-14', { noticeOn: '2026-12-21', sendOn: '2026-12-22' }, '2026-12-23T15:00'],
      ['pay day on the 1st: the business day before, and no second day', '2027-09-20', { noticeOn: '2027-09-29', sendOn: '2027-09-30' }, '2027-09-30T15:00'],
    ])('%s', (_name, weekStart, days, cutoff) => {
      expect(autoPay.calendarFor(weekStart)).toMatchObject({ ...days, cutoff: at(cutoff) });
    });
  });

  describe('the notice', () => {
    it('rings once the day before with each person, hours, take-home and Hold, and sends nothing', async () => {
      await staff('Sample Alpha', 'Sample Beta');
      expect(await tick(TUE)).toEqual([]);
      expect(await tick(at('2026-09-22T08:26'))).toEqual([]);
      const bells = await openBells();
      expect(bells).toHaveLength(1);
      expect(bells[0].title).toBe('Billing — pay goes out Wed, Sep 23 unless you hold it');
      expect(bells[0].detail).toMatch(/^Sample Alpha: 40\.00 hours, \$[\d.]+\nSample Beta: 40\.00 hours, \$[\d.]+$/);
      expect(bells[0].metadata).toMatchObject({ ownerOnly: true, buttons: { kind: 'payroll_auto_hold', items: [{ id: 'hold', args: { weekStart: WEEK } }] } });
      expect(await payments()).toHaveLength(0);
      expect((await trx('payroll_runs').where({ week_start: WEEK }).first()).status).toBe('draft');
    });

    it('does nothing while the gate is off or a gate it needs is off, or before 8 AM of the notice day', async () => {
      await staff();
      expect(await tick(at('2026-09-21T12:00'))).toBeNull();
      expect(await tick(at('2026-09-22T07:56'))).toBeNull();
      for (const key of ['GATE_PAYROLL_AUTO_PAY', 'GATE_PAYROLL_MERCURY_PAY', 'GATE_PAYROLL_MERCURY_STATUS', 'GATE_PAYROLL']) {
        delete process.env[key];
        expect(await tick(WED)).toBeNull();
        process.env[key] = 'true';
      }
      process.env.GATE_PAYROLL_AUTO_PAY = '1';
      expect(await tick(WED)).toBeNull();
      expect(await week()).toBeUndefined();
      expect(await trx('payroll_runs').where({ week_start: WEEK })).toHaveLength(0);
    });

    it('numbers that change before the send day ring a new notice and close the old one', async () => {
      const [id] = await staff();
      await tick(TUE);
      await trx('time_weekly_summary').where({ technician_id: id }).update({ regular_minutes: '2100.00' });
      expect(await tick(at('2026-09-22T15:11'))).toEqual([]);
      const bells = await openBells();
      expect(bells).toHaveLength(1);
      expect(bells[0].detail).toMatch(/35\.00 hours/);
      expect(await tick(WED)).toEqual([]);
      expect(send.sendPayment).toHaveBeenCalledTimes(1);
    });

    it('numbers that change and change back ring again, so an open notice with Hold stands before pay leaves', async () => {
      const [id] = await staff();
      const change = async (minutes, now) => {
        await trx('time_weekly_summary').where({ technician_id: id }).update({ regular_minutes: minutes });
        expect(await tick(at(now))).toEqual([]);
        const bells = await openBells();
        expect(bells.map((bell) => bell.detail)).toEqual([expect.stringMatching(new RegExp(`${(minutes / 60).toFixed(2)} hours`))]);
      };
      await tick(TUE);
      await change('2100.00', '2026-09-22T10:11');
      await change('2400.00', '2026-09-22T11:11');
      await tick(at('2026-09-22T11:26'));
      expect(await openBells()).toHaveLength(1);
    });

    it('a notice first given on the send day waits for the next day', async () => {
      await staff();
      expect(await tick(WED)).toEqual([]);
      expect(send.sendPayment).not.toHaveBeenCalled();
      expect((await openBells())[0].title).toMatch(/Thu, Sep 24/);
      await tick(at('2026-09-24T08:11'));
      expect(send.sendPayment).toHaveBeenCalledTimes(1);
    });
  });

  describe('the send', () => {
    it('finalizes the notice numbers and sends each paycheck once, however often the job runs', async () => {
      await staff('Sample Alpha', 'Sample Beta');
      const rowsAtSend = [];
      send.sendPayment.mockImplementation(async (body) => {
        rowsAtSend.push(await trx('payroll_payments').where({ note: body.note }).first());
        return { transactionId: `tx-${body.note}` };
      });
      expect(await noticeThen()).toEqual([]);
      for (const now of [WED, at('2026-09-23T08:26'), at('2026-09-24T08:11')]) expect(await tick(now)).toEqual([]);
      expect(send.sendPayment).toHaveBeenCalledTimes(2);
      // The row, its key and the claim were saved before the call.
      for (const row of rowsAtSend) expect(row).toMatchObject({ state: 'queued', path: 'direct', claimed_at: expect.any(Date), account_id: ACCOUNT });
      for (const row of await payments()) {
        expect(row).toMatchObject({ state: 'approved', mercury_transaction_id: `tx-waves-pay:${row.id}`, note: `waves-pay:${row.id}` });
        expect(send.sendPayment).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: row.idempotency_key, recipientId: row.recipient_id, amountCents: Number(row.amount_cents) }));
      }
      expect(await openBells()).toHaveLength(0);
    });

    it('a crash after the run is final and the rows are written, before any send: the next pass sends each once', async () => {
      await staff('Sample Alpha', 'Sample Beta');
      await tick(TUE);
      read.recipientFingerprint.mockImplementation(async () => {
        if ((await payments()).length) throw new Error('the server stopped');
        return { status: 'active', fingerprint: 'salt:same' };
      });
      await tick(WED);
      expect((await payments()).map((row) => [row.state, row.claimed_at])).toEqual([['queued', null], ['queued', null]]);
      expect(send.sendPayment).not.toHaveBeenCalled();
      read.recipientFingerprint.mockResolvedValue({ status: 'active', fingerprint: 'salt:same' });
      expect(await tick(at('2026-09-23T08:26'))).toEqual([]);
      expect(send.sendPayment).toHaveBeenCalledTimes(2);
    });

    it('a crash after the claim is never sent again: it becomes unknown and the poller looks for it', async () => {
      await staff();
      await noticeThen();
      const [row] = await payments();
      // As the crash leaves it: claimed, still queued, no answer saved.
      await trx('payroll_payments').where({ id: row.id }).update({ state: 'queued', mercury_transaction_id: null, updated_at: WED });
      expect(await sendDirectPayment(row.id, { sendClient: send, readClient: read, clock: () => WED })).toEqual({ reason: 'already_taken' });
      await poll(at('2026-09-23T08:26'));
      expect((await payments())[0].state).toBe('unknown');
      await tick(at('2026-09-23T08:26'));
      await tick(at('2026-09-24T08:11'));
      expect(send.sendPayment).toHaveBeenCalledTimes(1);
    });

    it('a timeout is unknown; the poller finds the payment by its note and nothing is sent twice', async () => {
      const [alpha] = await staff();
      send.sendPayment.mockRejectedValue(new MercuryError('unknown'));
      await noticeThen();
      const [row] = await payments();
      expect(row).toMatchObject({ state: 'unknown', technician_id: alpha });
      const now = at('2026-09-23T08:26');
      const transaction = (patch = {}) => ({
        id: 'tx-found', isOutbound: true, requestId: null, counterpartyId: row.recipient_id, amountCents: Number(row.amount_cents),
        note: row.note, status: 'pending', createdAt: new Date().toISOString(), postedAt: null, ...patch,
      });
      // Same person and amount, but a note of something else: not ours.
      read.listTransactions.mockResolvedValue([transaction({ note: 'waves-pay:other' })]);
      await poll(now);
      expect((await payments())[0].state).toBe('unknown');
      // One with no note may be ours: a person looks, and a day later it still is not called failed.
      read.listTransactions.mockResolvedValue([transaction({ note: null })]);
      await poll(now);
      await poll(at('2026-09-24T09:11'));
      expect((await payments())[0].state).toBe('unknown');
      read.listTransactions.mockResolvedValue([transaction()]);
      await poll(now);
      expect((await payments())[0]).toMatchObject({ state: 'approved', mercury_transaction_id: 'tx-found' });
      await tick(now);
      expect(send.sendPayment).toHaveBeenCalledTimes(1);
    });

    it('a payment Mercury expects after pay day rings at once; one that arrives on pay day does not', async () => {
      await staff('Sample Alpha', 'Sample Beta');
      send.sendPayment.mockResolvedValueOnce({ transactionId: 'tx-1', arrivesOn: '2026-09-25' }).mockResolvedValueOnce({ transactionId: 'tx-2', arrivesOn: '2026-09-28' });
      await noticeThen();
      const late = await trx('notifications').whereRaw("metadata->>'dedupeKey' like 'payroll-pay:%:late'").select('title', 'body');
      expect(late).toEqual([{ title: 'Billing — tell Sample Beta their pay will be late', body: expect.stringMatching(/arrive after pay day\.$/) }]);
      expect((await payments()).map((row) => row.state)).toEqual(['approved', 'approved']);
    });

    it.each([
      ['a payment Mercury turns down', 'rejected', 'failed'],
      ['a payment with no answer', 'unknown', 'unknown'],
    ])('%s holds everyone after it until it is settled, and the rest then goes', async (_what, kind, state) => {
      await staff('Sample Alpha', 'Sample Beta', 'Sample Gamma');
      send.sendPayment.mockRejectedValueOnce(new MercuryError(kind, { status: kind === 'rejected' ? 403 : null })).mockResolvedValue({ transactionId: 'tx-next' });
      const problems = await noticeThen();
      expect(keys(problems)).toEqual(['payment']);
      expect(problems[0].why).toContain('the rest of the pay waits');
      expect(keys(await tick(at('2026-09-23T08:13')))).toEqual(['payment']);
      expect(send.sendPayment).toHaveBeenCalledTimes(1);
      const first = (await payments()).find((row) => row.claimed_at);
      expect(first.state).toBe(state);
      if (state === 'failed') await mercury.recordPaper(first.check_id, { checkNumber: '1042' }, ADMIN);
      else await trx('payroll_payments').where({ id: first.id }).update({ state: 'approved', mercury_transaction_id: 'tx-first' });
      expect(await tick(at('2026-09-23T08:26'))).toEqual([]);
      expect(send.sendPayment).toHaveBeenCalledTimes(3);
    });

    it('the cutoff is asked as each payment is taken, not when the pass began', async () => {
      await staff();
      await tick(TUE);
      const started = Date.now();
      read.recipientFingerprint.mockImplementation(async () => {
        if ((await payments()).length) jest.spyOn(Date, 'now').mockReturnValue(started + 3 * 60000);
        return { status: 'active', fingerprint: 'salt:same' };
      });
      await tick(at('2026-09-24T14:58'));
      jest.restoreAllMocks();
      expect(send.sendPayment).not.toHaveBeenCalled();
      expect((await payments()).map((row) => row.claimed_at)).toEqual([null]);
    });

    it('a payment Mercury never shows for a day is failed, so a paper check can pay it; code still sends nothing', async () => {
      await staff();
      send.sendPayment.mockRejectedValue(new MercuryError('unknown'));
      await noticeThen();
      await poll(at('2026-09-24T07:00'));
      expect((await payments())[0].state).toBe('unknown');
      await poll(at('2026-09-24T08:26'));
      const [row] = await payments();
      expect(row.state).toBe('failed');
      await tick(at('2026-09-24T08:41'));
      expect(send.sendPayment).toHaveBeenCalledTimes(1);
      // No Send again on a direct payment: a paper check is the way.
      expect(mercury.canSendAgainOf(row)).toBeNull();
      await mercury.recordPaper(row.check_id, { checkNumber: '1042' }, ADMIN);
      expect((await payments()).map((one) => one.state)).toEqual(['failed', 'paper']);
    });

    it('the poller never takes another person\'s transaction for a direct payment with no request id', async () => {
      await staff();
      await noticeThen();
      const [row] = await payments();
      await trx('payroll_payments').where({ id: row.id }).update({ mercury_transaction_id: null });
      read.listTransactions.mockResolvedValue([{
        id: 'tx-other', isOutbound: true, requestId: null, counterpartyId: 'someone-else', amountCents: Number(row.amount_cents), note: 'rent', status: 'sent', createdAt: WED.toISOString(), postedAt: WED.toISOString(),
      }]);
      await poll(at('2026-09-23T09:11'));
      expect((await payments())[0]).toMatchObject({ state: 'approved', mercury_transaction_id: null });
    });
  });

  describe('one problem holds the whole run', () => {
    it('Hold on the notice stops it, and the button works while the gate is not off', async () => {
      await staff('Sample Alpha', 'Sample Beta');
      const problems = await noticeThen(async () => {
        const item = (await openBells())[0].metadata.buttons.items[0];
        expect(await autoPay.buttonHandler.run({ item, technicianId: ADMIN })).toMatchObject({ ok: true });
      });
      expect(keys(problems)).toEqual(['held']);
      expect(send.sendPayment).not.toHaveBeenCalled();
      expect((await trx('payroll_runs').where({ week_start: WEEK }).first()).status).toBe('draft');
      expect(await week()).toMatchObject({ held_by: ADMIN });
    });

    it.each([
      ['Hold', () => autoPay.holdWeek(WEEK, ADMIN)],
      ['Stop', () => trx('payroll_auto_pay_settings').where({ id: 1 }).update({ stopped_at: new Date() })],
      ['the gate going off', async () => { delete process.env.GATE_PAYROLL_AUTO_PAY; }],
      ['a lower limit', () => limits({ max_check_cents: 100 })],
      ['a new Mercury recipient', () => trx('technicians').where({ name: 'Sample Alpha' }).update({ mercury_recipient_id: randomUUID() })],
    ])('%s at the last minute, after the rows are written, sends nothing', async (_name, change) => {
      await staff('Sample Alpha', 'Sample Beta');
      await tick(TUE);
      let changed = false;
      read.recipientFingerprint.mockImplementation(async () => {
        // The bank details are read again right before the claim: the rows are written, nothing is taken yet.
        if (!changed && (await payments()).length) { changed = true; await change(); }
        return { status: 'active', fingerprint: 'salt:same' };
      });
      await tick(WED);
      expect(changed).toBe(true);
      expect(send.sendPayment).not.toHaveBeenCalled();
      expect((await payments()).every((row) => row.claimed_at === null)).toBe(true);
      // Never sent, so the poller removes the rows and the run can be paid or voided by hand.
      await poll(new Date(Date.now() + 10 * 60 * 1000));
      expect(await payments()).toHaveLength(0);
    });

    it('the gate going off between two sends stops the second one', async () => {
      await staff('Sample Alpha', 'Sample Beta');
      send.sendPayment.mockImplementation(async () => { delete process.env.GATE_PAYROLL_AUTO_PAY; return { transactionId: 'tx-1' }; });
      await noticeThen();
      expect(send.sendPayment).toHaveBeenCalledTimes(1);
      expect((await payments()).map((row) => row.state).sort()).toEqual(['approved', 'queued']);
    });

    it('hours changed after the notice', async () => {
      const [id] = await staff();
      const problems = await noticeThen(() => trx('time_weekly_summary').where({ technician_id: id }).update({ regular_minutes: '2460.00' }));
      await expectHeld(problems, 'changed');
      // Seen before the run is made final; finalizeRun would refuse the old numbers too.
      expect(problems[0].action).toBe('check the new pay numbers');
    });

    it.each([
      ['the saved limit for one check', () => limits({ max_check_cents: 10000 }), 'over'],
      ['the saved limit for the week', () => limits({ max_week_cents: 10000 }), 'over-week'],
      ['the server ceiling for one check', async () => { process.env.PAYROLL_AUTO_PAY_MAX_CHECK_DOLLARS = '100'; }, 'over'],
      ['the server ceiling for the week', async () => { process.env.PAYROLL_AUTO_PAY_MAX_WEEK_DOLLARS = '100'; }, 'over-week'],
      ['no saved limit', () => limits({ max_week_cents: null }), 'no-limit'],
      ['no server ceiling', async () => { delete process.env.PAYROLL_AUTO_PAY_MAX_CHECK_DOLLARS; }, 'no-limit'],
      ['Stop', () => limits({ stopped_at: new Date() }), 'stopped'],
      ['a short balance', async () => { send.getBalance.mockResolvedValue({ availableCents: 100 }); }, 'balance'],
      ['a send key Mercury refuses', async () => { send.getBalance.mockRejectedValue(new MercuryError('auth', { status: 401 })); }, 'key'],
      ['no send key', async () => { send.configured = false; }, 'key'],
      ['changed bank details', async () => { read.recipientFingerprint.mockResolvedValue({ status: 'active', fingerprint: 'salt:other' }); }, 'payee'],
      ['a payee the owner never said OK to', () => trx('payroll_recipient_oks').del(), 'payee'],
      ['a payee changed in the portal since the OK', () => trx('technicians').where({ name: 'Sample Beta' }).update({ mercury_recipient_id: randomUUID() }), 'payee'],
      ['no Mercury payee', () => trx('technicians').where({ name: 'Sample Beta' }).update({ mercury_recipient_id: null }), 'payee'],
    ])('%s', async (_name, change, key) => {
      await staff('Sample Alpha', 'Sample Beta');
      await expectHeld(await noticeThen(change), key);
      // Nothing was made final either.
      expect((await trx('payroll_runs').where({ week_start: WEEK }).first()).status).toBe('draft');
    });

    it('the problem rings on the notice day already, and its bell closes when it is over', async () => {
      await staff();
      await limits({ max_check_cents: null });
      expect(keys(await tick(TUE))).toEqual(['no-limit']);
      expect((await openBells()).map((bell) => bell.title)).toContain('Billing — set the automatic pay limits');
      await limits();
      expect(await tick(at('2026-09-22T09:11'))).toEqual([]);
      expect((await openBells()).every((bell) => bell.title.includes('pay goes out'))).toBe(true);
      await tick(WED);
      expect(send.sendPayment).toHaveBeenCalledTimes(1);
    });

    it('a problem that comes back the same day rings again; one that stays rings once, also after Done', async () => {
      await staff();
      send.getBalance.mockResolvedValue({ availableCents: 1 });
      await tick(TUE);
      await trx('notifications').where({ category: 'payroll' }).update({ done_at: trx.fn.now() });
      await tick(at('2026-09-22T08:26'));
      const low = async () => (await openBells()).filter((bell) => bell.metadata.dedupeKey.includes(':balance:')).length;
      expect(await low()).toBe(0);
      send.getBalance.mockResolvedValue({ availableCents: 1000000 });
      await tick(at('2026-09-22T08:41'));
      send.getBalance.mockResolvedValue({ availableCents: 1 });
      await tick(at('2026-09-22T08:56'));
      expect(await low()).toBe(1);
    });

    it('a paycheck above 1.5 times the median of the last four, once there are four', async () => {
      const [id] = await staff();
      const past = async (weekStart, minutes) => {
        await trx('time_weekly_summary').insert({ technician_id: id, week_start: weekStart, week_end: weekStart, status: 'approved', regular_minutes: minutes, overtime_minutes: 0 });
        const run = await payrollRuns.draftRun({ weekStart }, ADMIN);
        await payrollRuns.finalizeRun(run.id, { token: run.token }, ADMIN);
      };
      // 40 hours this week against a median of 21, with three paychecks and then four.
      await past('2026-08-10', 1200);
      await past('2026-08-17', 1260);
      await past('2026-08-24', 1260);
      expect(keys(await tick(TUE))).toEqual([]);
      await past('2026-08-31', 2400);
      expect(keys(await tick(at('2026-09-22T09:11')))).toEqual(['odd']);
      await expectHeld(await tick(WED), 'odd');
    });

    it('after the cutoff nothing is sent and the owner hears the same hour that pay will miss its day', async () => {
      await staff();
      await limits({ max_check_cents: null });
      await tick(TUE);
      await limits();
      const problems = await tick(at('2026-09-24T15:11'));
      await expectHeld(problems, 'late');
      expect((await openBells()).find((bell) => bell.metadata.dedupeKey.includes(':late')).body).toMatch(/will miss that day/);
      expect(await tick(at('2026-09-26T09:11'))).toBeNull();
    });
  });

  describe('one payment per employee and pay week', () => {
    it('a voided run is never paid by the job again, and a redraft cannot carry a second payment while the first is out', async () => {
      await staff();
      await noticeThen();
      const [row] = await payments();
      const run = await trx('payroll_runs').where({ week_start: WEEK }).first();
      await expect(payrollRuns.voidRun(run.id, { reason: 'test' }, ADMIN)).rejects.toMatchObject({ status: 409 });
      await trx('payroll_payments').where({ id: row.id }).update({ state: 'failed' });
      await payrollRuns.voidRun(run.id, { reason: 'test' }, ADMIN);
      const redraft = await payrollRuns.draftRun({ weekStart: WEEK }, ADMIN);
      expect(keys(await tick(at('2026-09-24T08:11')))).toEqual(['voided']);
      expect(send.sendPayment).toHaveBeenCalledTimes(1);
      // The database refuses a second direct payment, and a second open one on any path, for that person and week.
      const check = await trx('payroll_checks').where({ run_id: redraft.id }).first();
      const insert = (path) => mercury.insertQueued(trx, { check, recipientId: 'r', accountId: 'a', actorId: null, path });
      expect(await refused(() => insert('direct'))).toMatchObject({ status: 409 });
      await trx('payroll_payments').where({ id: row.id }).update({ state: 'sent' });
      expect(await refused(() => insert('approval'))).toMatchObject({ status: 409 });
    });

    describe('a paycheck Bank Import linked to a payment made outside the portal', () => {
      const link = (checkId) => trx('bank_transactions').insert({
        account_label: 'qa', account_type: 'bank', txn_date: '2026-09-22', description: 'QA transfer', amount: '1.00', direction: 'debit', row_hash: randomUUID(), matched_payroll_check_id: checkId,
      });
      const finalRun = async () => {
        await staff('Sample Alpha', 'Sample Beta');
        await tick(TUE);
        const run = await trx('payroll_runs').where({ week_start: WEEK }).first('id');
        await payrollRuns.finalizeRun(run.id, { token: (await week()).token }, null, trx);
        return trx('payroll_checks').where({ run_id: run.id }).orderBy('employee_name');
      };

      it('is not sent, and the other one is', async () => {
        const [paid, other] = await finalRun();
        await link(paid.id);
        expect(await tick(WED)).toEqual([]);
        expect(send.sendPayment).toHaveBeenCalledTimes(1);
        expect((await payments()).map((row) => row.check_id)).toEqual([other.id]);
        expect(await tick(at('2026-09-24T16:11'))).toEqual([]);
      });

      it('linked while the pass runs: the claim sees it, and the rest still goes', async () => {
        const [first, second] = await finalRun();
        let linked;
        read.recipientFingerprint.mockImplementation(async () => {
          if (!linked && (await payments()).length) linked = (await link(first.id)) && first.id;
          return { name: 'Sample', status: 'active', fingerprint: 'salt:same' };
        });
        expect(await tick(WED)).toEqual([]);
        expect(linked).toBe(first.id);
        expect((await payments()).filter((row) => row.claimed_at).map((row) => row.check_id)).toEqual([second.id]);
        expect(send.sendPayment).toHaveBeenCalledTimes(1);
      });
    });

    it('a payment the owner started by hand keeps the job from sending', async () => {
      await staff('Sample Alpha', 'Sample Beta');
      const problems = await noticeThen(async () => {
        const run = await trx('payroll_runs').where({ week_start: WEEK }).first();
        await payrollRuns.finalizeRun(run.id, { token: (await payrollRuns.getRun(run.id)).token }, ADMIN);
        const check = await trx('payroll_checks').where({ run_id: run.id }).first();
        await mercury.insertQueued(trx, { check, recipientId: 'r', accountId: ACCOUNT, actorId: ADMIN });
      });
      await expectHeld(problems, 'by-hand');
    });

    it('a written direct payment never changes its key, amount, payee or claim', async () => {
      await staff();
      await noticeThen();
      const [row] = await payments();
      for (const patch of [{ idempotency_key: randomUUID() }, { amount_cents: 1 }, { recipient_id: 'x' }, { claimed_at: null }, { path: 'approval' }]) {
        expect(await refused(() => trx('payroll_payments').where({ id: row.id }).update(patch))).toBeTruthy();
      }
    });
  });

  describe('shadow', () => {
    it('does everything except finalize and send, makes no POST, and saves what it would have paid', async () => {
      process.env.GATE_PAYROLL_AUTO_PAY = 'shadow';
      await staff('Sample Alpha', 'Sample Beta');
      expect(await noticeThen()).toEqual([]);
      expect(await tick(at('2026-09-24T08:11'))).toEqual([]);
      expect(send.sendPayment).not.toHaveBeenCalled();
      expect(await payments()).toHaveLength(0);
      expect((await trx('payroll_runs').where({ week_start: WEEK }).first()).status).toBe('draft');
      expect((await week()).shadow_result.checks.map((check) => check.name)).toEqual(['Sample Alpha', 'Sample Beta']);
      expect((await openBells())[0]).toMatchObject({ title: 'Billing — test run: pay would go out Wed, Sep 23', body: expect.stringMatching(/nothing is sent\.$/) });
    });

    it('a notice from a test run never lets real money out', async () => {
      process.env.GATE_PAYROLL_AUTO_PAY = 'shadow';
      await staff();
      await noticeThen(async () => { process.env.GATE_PAYROLL_AUTO_PAY = 'true'; });
      expect(send.sendPayment).not.toHaveBeenCalled();
      expect(await week()).toMatchObject({ mode: 'live', noticed_at: WED });
    });
  });

  describe('hours', () => {
    const MON = '2026-09-14';
    it('a clean week approves itself, marked automatic', async () => {
      const id = await tech('Sample Alpha');
      await shift(id, MON);
      await shift(id, '2026-09-15');
      expect(await tick(TUE)).toEqual([]);
      expect(await trx('time_weekly_summary').where({ technician_id: id }).first()).toMatchObject({ status: 'approved', approved_by: null, approval_notes: 'Approved automatically' });
      expect((await openBells())[0].detail).toMatch(/16\.00 hours/);
    });

    it.each([
      ['a missing clock-out', { status: 'active', clock_out: null, duration_minutes: null, staff_write_generation: 2 }],
      ['a punch changed by hand', { status: 'edited', edited_by: 'ADMIN' }],
      ['an automatic clock-out to check', { auto_closed_at: new Date() }],
      ['a disputed punch', { approval_status: 'disputed' }],
      ['two shifts at the same time', { clock_in: at('2026-09-16T10:00'), second: true }],
      ['a shift over 12 hours', { clock_out: at('2026-09-16T21:00'), duration_minutes: '780.00' }],
      ['hours the office opened again', { approval_notes: '[unlock] look again' }],
    ])('%s holds the run and names the day', async (what, { second, ...patch }) => {
      const id = await tech('Sample Alpha');
      await shift(id, MON);
      if (second) await shift(id, '2026-09-16');
      await shift(id, '2026-09-16', { ...patch, ...(patch.edited_by ? { edited_by: ADMIN } : {}) });
      const problems = await tick(TUE);
      expect(keys(problems)).toEqual(['hours']);
      expect(problems[0].why).toBe(`Wed, Sep 16 has ${what}, so no pay goes out until the week is approved.`);
      expect((await week()).noticed_at).toBeNull();
      expect((await trx('time_weekly_summary').where({ technician_id: id }).first())?.status).not.toBe('approved');
    });

    it.each([undefined, 'look again'])('a week the office opened again is theirs to approve (reason: %s)', async (reason) => {
      const id = await tech('Sample Alpha');
      await shift(id, MON);
      await tick(TUE);
      const { reviewToken } = await approval.getWeekDetail(id, WEEK);
      await approval.unlockWeek({ technicianId: id, weekStart: WEEK, adminId: ADMIN, reason, reviewToken });
      const problems = await tick(WED);
      expect(keys(problems)).toContain('hours');
      expect(problems[0].why).toMatch(/hours the office opened again/);
      expect(send.sendPayment).not.toHaveBeenCalled();
    });

    it.each(['missed-time', 'truck-start'])('an open %s alert holds the week', async (kind) => {
      const id = await tech('Sample Alpha');
      await shift(id, MON);
      await trx('notifications').insert({ recipient_type: 'admin', category: 'payroll', title: 't', body: 'b', metadata: JSON.stringify({ dedupeKey: `${kind}:${id}:x`, workDate: '2026-09-17' }) });
      expect((await tick(TUE))[0].why).toBe('Thu, Sep 17 has a clock question still open, so no pay goes out until the week is approved.');
    });
  });

  describe('the watchdog', () => {
    const watch = (now) => autoPay.runWatchdog({ now, sendClient: send, readClient: read });
    it('Wednesday noon and Thursday 9 AM: rings when someone with hours is unpaid or the notice never came; quiet once paid', async () => {
      const [id] = await staff();
      await shift(id, '2026-09-14', { approval_status: 'approved' });
      expect(await watch(at('2026-09-23T12:41'))).toEqual(['Sample Alpha']);
      expect((await openBells())[0].body).toMatch(/^The notice for pay day Fri, Sep 25 never came/);
      await tick(TUE);
      expect(await watch(at('2026-09-24T09:41'))).toEqual(['Sample Alpha']);
      await tick(WED);
      expect(await watch(at('2026-09-24T09:41'))).toEqual([]);
      expect(await watch(at('2026-09-23T11:41'))).toBeNull();
    });

    it('reads Mercury with the send key once a day, and never when the gate is off', async () => {
      await watch(at('2026-09-26T09:41'));
      await watch(at('2026-09-26T10:41'));
      expect(send.getBalance).toHaveBeenCalledTimes(1);
      delete process.env.GATE_PAYROLL_AUTO_PAY;
      expect(await watch(at('2026-09-27T09:41'))).toBeNull();
      expect(send.getBalance).toHaveBeenCalledTimes(1);
    });
  });
});
