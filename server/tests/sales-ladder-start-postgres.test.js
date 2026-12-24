// Real PostgreSQL (rolled back): the sales ladder's start date and written notice (services/sales-ladder-start.js).
// All names are synthetic. CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { getLadderStart, saveLadderStart } = require('../services/sales-ladder-start');
const { readSalesPilotStart } = require('../services/dynamic-sales-ladder');
const { lockLadderStart, lockLadderStartShared } = require('../services/payroll-lock');
const { syncCommissionLines } = require('../services/payroll-commission');
const { verifyCommissionPlan } = require('../services/verified-commission-plan');

jest.setTimeout(60000);

postgres('sales ladder start', () => {
  let database;
  let trx;
  let nowSpy;
  const ADMIN = randomUUID();
  const KEY = 'tech_rewards.sales_pilot';
  const OLD_GATE = process.env.GATE_DYNAMIC_SALES_LADDER;
  const GOOD = { startsOn: '2027-01-11', letter: '  Offer  letter v12 ', givenOn: '2026-12-28' };
  const save = (patch = {}) => saveLadderStart({ ...GOOD, ...patch }, { actorId: ADMIN }, trx);
  const recordSale = async (acceptedOn) => {
    const technicianId = randomUUID();
    await trx('technicians').insert({ id: technicianId, name: 'Sample Seller', employment_type: 'w2' });
    const [customer] = await trx('customers').insert({ first_name: 'Pat', last_name: 'Sample', phone: '+19415553999' }).returning('id');
    const [estimate] = await trx('estimates').insert({ customer_id: customer.id, status: 'accepted', accepted_at: `${acceptedOn}T15:00:00Z` }).returning('id');
    await trx('commission_sales').insert({
      estimate_id: estimate.id, technician_id: technicianId, customer_id: customer.id, accepted_on: acceptedOn, window_end: '2028-01-01', rate_bps: 500,
    });
  };

  beforeAll(() => {
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    delete process.env.GATE_DYNAMIC_SALES_LADDER;
    nowSpy = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-01-02T17:00:00Z'));
    trx = await database.transaction();
    // Tests share one database: take the ladder start lock before writing the setting, in the order a real save does.
    await lockLadderStart(trx);
    await trx('system_settings').where({ key: KEY }).del();
  });
  afterEach(async () => { nowSpy.mockRestore(); await trx.rollback(); });
  afterAll(async () => {
    if (OLD_GATE === undefined) delete process.env.GATE_DYNAMIC_SALES_LADDER; else process.env.GATE_DYNAMIC_SALES_LADDER = OLD_GATE;
    await database.destroy();
  });

  it('saves the start the ladder reads, with an audit row, and turns nothing on', async () => {
    expect(await getLadderStart(trx)).toEqual({ startsOn: null, letter: null, givenOn: null, ladderOn: false, locked: false });
    expect(await save()).toEqual({ startsOn: '2027-01-11', letter: 'Offer letter v12', givenOn: '2026-12-28', ladderOn: false, locked: false });
    expect(await readSalesPilotStart(trx)).toBe('2027-01-11');
    await save({ startsOn: '2027-01-18' });
    expect(await readSalesPilotStart(trx)).toBe('2027-01-18');
    const audits = await trx('audit_log').where({ action: 'commission.ladder_start_set', actor_id: ADMIN });
    expect(audits).toHaveLength(2);
  });

  it('refuses bad dates, a missing letter, and a letter given late or not yet given', async () => {
    for (const startsOn of ['2026-12-31', '2027-02-30', '', undefined, 20270111]) await expect(save({ startsOn })).rejects.toThrow(/start date on or after January 1/);
    for (const letter of ['  ', undefined, 'x'.repeat(61)]) await expect(save({ letter })).rejects.toThrow(/letter's name/);
    for (const givenOn of ['2027-01-03', '', undefined]) await expect(save({ givenOn })).rejects.toThrow(/cannot be in the future/);
    await expect(save({ startsOn: '2027-01-01', givenOn: '2027-01-02' })).rejects.toThrow(/on or before the start date/);
    expect(await readSalesPilotStart(trx)).toBeNull();
  });

  it('never moves the start across a recorded sale, but still corrects the letter', async () => {
    await save();
    await recordSale('2027-01-05');
    await save({ startsOn: '2027-01-12' });
    await expect(save({ startsOn: '2027-01-04' })).rejects.toMatchObject({ statusCode: 409 });
    await recordSale('2027-01-13');
    expect(await getLadderStart(trx)).toMatchObject({ startsOn: '2027-01-12', locked: true });
    await expect(save({ startsOn: '2027-01-20' })).rejects.toMatchObject({ statusCode: 409 });
    expect(await save({ startsOn: '2027-01-12', letter: 'Offer letter v13' })).toMatchObject({ letter: 'Offer letter v13', locked: true });
  });

  it('shows a start saved by hand before this form', async () => {
    await trx('system_settings').insert({ key: KEY, value: JSON.stringify({ effectiveOn: '2027-01-11', noticeRef: 'notice-1' }) });
    expect(await getLadderStart(trx)).toMatchObject({ startsOn: '2027-01-11', letter: 'notice-1', givenOn: null });
  });
});

postgres('sales ladder start and a sale at the same time', () => {
  const GATES = ['GATE_PAYROLL_COMMISSION_LEDGER', 'GATE_PAYROLL_PAY_LINES'];
  const before = GATES.map((name) => process.env[name]);
  let database;
  beforeAll(() => {
    GATES.forEach((name) => { process.env[name] = 'true'; });
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  afterAll(async () => {
    GATES.forEach((name, i) => { if (before[i] === undefined) delete process.env[name]; else process.env[name] = before[i]; });
    await database.destroy();
  });

  it.each([
    ['a save waits for a sale being recorded', lockLadderStartShared,
      (t) => saveLadderStart({ startsOn: '2027-01-11', letter: 'Offer letter v12', givenOn: '2026-12-01' }, { actorId: randomUUID() }, t)],
    ['payroll waits for a save', lockLadderStart, (t) => syncCommissionLines(t, { weekEnd: '2027-01-16' })],
    ['a sale check waits for a save', lockLadderStart,
      (t) => verifyCommissionPlan(t, { estimateId: randomUUID(), actorId: randomUUID(), evidenceRef: 'test-1' })],
  ])('%s', async (_name, hold, run) => {
    const other = await database.transaction();
    const waiting = await database.transaction();
    try {
      await hold(other);
      await waiting.raw("SET LOCAL lock_timeout = '150ms'");
      await expect(run(waiting)).rejects.toMatchObject({ code: '55P03' });
    } finally { await waiting.rollback(); await other.rollback(); }
  });
});
