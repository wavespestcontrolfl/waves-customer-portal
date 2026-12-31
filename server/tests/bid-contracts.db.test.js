// Bids > Contracts through its real routes, PostgreSQL and the real notification service. Every write runs in a transaction that
// is rolled back; the mailbox is stubbed. Synthetic names only. Skips without DATABASE_URL.
let mockTrx = null;
jest.mock('../models/db', () => {
  const db = (...args) => mockTrx(...args);
  for (const name of ['raw', 'transaction', 'queryBuilder', 'ref']) db[name] = (...args) => mockTrx[name](...args);
  for (const name of ['schema', 'fn']) Object.defineProperty(db, name, { get: () => mockTrx[name] });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({ adminAuthenticate: (_req, _res, next) => next(), requireAdmin: (_req, _res, next) => next() }));
const mockSend = jest.fn();
jest.mock('../services/email/send-message', () => ({ ...jest.requireActual('../services/email/send-message'), sendEmailMessage: (...args) => mockSend(...args) }));

const knex = require('knex');
const express = require('express');
const logger = require('../services/logger');
const { addETDays, etDateString } = require('../utils/datetime-et');
const { syncContractAlerts, stepOf } = require('../services/bid-desk/contracts');

const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;
jest.setTimeout(60000);

const dayIn = (days) => etDateString(addETDays(new Date(), days));
const SEND = { to: 'purchasing@example.gov', subject: 'Next bid', message: 'Hello,\n\nIs <this> due?' };

describe('the next step', () => {
  const now = new Date('2026-12-30T15:00:00Z');
  test.each([
    ['2027-07-02', false, null], ['2027-07-01', false, 'pricing'], ['2027-04-02', false, 'pricing'], ['2027-04-01', false, 'ask'],
    ['2026-12-01', false, 'ask'], ['2027-04-02', true, null], ['2027-04-01', true, 'write'],
  ])('ends %s, HOA %s: %s', (endsOn, isHoa, step) => expect(stepOf({ ends_on: endsOn, is_hoa: isHoa }, now)).toBe(step));
});

describeDb('bid contracts (PostgreSQL)', () => {
  let database;
  let server;
  const app = express();
  app.use(express.json());
  app.use('/c', require('../routes/admin-bid-contracts'));
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));

  const call = async (method, path = '', body = undefined) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/c${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };

  beforeAll(async () => {
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    mockTrx = await database.transaction();
    await mockTrx('bid_contracts').del();
    mockSend.mockReset().mockResolvedValue({ status: 200, json: { success: true } });
    logger.error.mockReset();
  });
  afterEach(async () => { expect(logger.error).not.toHaveBeenCalled(); await mockTrx.rollback(); });
  afterAll(async () => { await database.destroy(); await new Promise((resolve) => { server.close(resolve); }); });

  const add = async (over = {}) => {
    const res = await call('POST', '', { name: 'Field weed control', buyer: 'Sample County Schools', ends_on: dayIn(60), ...over });
    expect(res.status).toBe(201);
    return res.body.contracts.find((row) => row.name === (over.name || 'Field weed control'));
  };
  const alerts = () => mockTrx('notifications').whereRaw("metadata->>'dedupeKey' LIKE 'bid-desk:contract:%'").orderBy('created_at');
  // A Wednesday at 10 AM Eastern, with the dates moved around it.
  const NOON = new Date('2026-12-30T15:00:00Z');

  test('saves, lists soonest first, and refuses what is not a contract', async () => {
    await add({ name: 'Later one', ends_on: dayIn(400), yearly_price: '38400', holder: '' });
    const first = await add();
    expect(first).toMatchObject({ ends_on: dayIn(60), days_left: 60, step: 'ask', renewals_left: 0, holder: null, yearly_price: null });
    const { body } = await call('GET');
    expect(body.contracts.map((row) => row.name)).toEqual(['Field weed control', 'Later one']);
    expect(body.contracts[1]).toMatchObject({ step: null, yearly_price: 38400 });
    for (const bad of [{ ends_on: '2027-02-30' }, { buyer: ' ' }, { email: 'nobody' }, { yearly_price: 'lots' }, { extra: 1 }]) {
      const res = await call('POST', '', { name: 'X', buyer: 'Y', ends_on: dayIn(9), ...bad });
      expect(res.status).toBe(400);
    }
  });

  test('Send goes out once, is remembered, and a new end date starts over', async () => {
    const row = await add({ renewals_left: 1 });
    const send = () => call('POST', `/${row.id}/send`, { ...SEND, step: 'ask', ends_on: row.ends_on });
    const sent = await send();
    expect(sent.body.contracts[0]).toMatchObject({ asked_step: 'ask', email: SEND.to });
    expect(mockSend).toHaveBeenCalledWith({ to: SEND.to, subject: SEND.subject, body: 'Hello,<br><br>Is &lt;this&gt; due?' });
    expect((await send()).status).toBe(409);
    expect(mockSend).toHaveBeenCalledTimes(1);

    const same = await call('PUT', `/${row.id}`, { name: 'Renamed', buyer: 'Sample County Schools', ends_on: row.ends_on, renewals_left: 1 });
    expect(same.body.contracts[0]).toMatchObject({ name: 'Renamed', asked_step: 'ask' });
    const renew = () => call('POST', `/${row.id}/renew`, { from: row.ends_on, ends_on: dayIn(425) });
    expect((await renew()).body.contracts[0]).toMatchObject({ ends_on: dayIn(425), renewals_left: 0, asked_step: null, step: null });
    expect((await renew()).status).toBe(409); // a second tap never renews twice
  });

  test('nothing is recorded when Gmail refused the email or the step moved on', async () => {
    const row = await add();
    const send = (over) => call('POST', `/${row.id}/send`, { ...SEND, step: 'ask', ends_on: row.ends_on, ...over });
    expect((await send({ step: 'pricing' })).status).toBe(409);
    expect((await send({ ends_on: dayIn(61) })).status).toBe(409);
    expect((await send({ subject: 'a\r\nBcc: x@example.com' })).status).toBe(400);
    expect((await send({ to: 'a@example.com, b@example.com' })).status).toBe(400);
    expect(mockSend).not.toHaveBeenCalled();
    mockSend.mockResolvedValueOnce({ status: 502, json: { error: 'The email was not accepted. Try again.' } });
    expect((await send()).status).toBe(502);
    expect((await call('GET')).body.contracts[0]).toMatchObject({ asked_step: null, asked_at: null, asked_unsure: false });
  });

  test('an email Gmail did not confirm is never sent again by itself, only by someone who saw it was unsure', async () => {
    const row = await add();
    const send = (over) => call('POST', `/${row.id}/send`, { ...SEND, step: 'ask', ends_on: row.ends_on, ...over });
    mockSend.mockResolvedValueOnce({ status: 202, json: { error: 'Check the Sent folder before retrying.' } });
    expect((await send()).status).toBe(202);
    const [unsure] = (await call('GET')).body.contracts;
    expect(unsure).toMatchObject({ asked_step: 'ask', asked_unsure: true });
    expect((await send()).status).toBe(409);
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect((await send({ asked_at: unsure.asked_at })).body.contracts[0].asked_unsure).toBe(false);
    expect((await send({ asked_at: unsure.asked_at })).status).toBe(409);
    expect(mockSend).toHaveBeenCalledTimes(2);
  });

  test('the alert rings once per end date in office hours, and closes once it is done', async () => {
    const put = (over) => mockTrx('bid_contracts').insert({ name: 'Athletic field weed control', buyer: 'Sample County Schools', ends_on: '2027-03-15', ...over }).returning('id');
    const [{ id }] = await put();
    await put({ name: 'Lawn and pest, common areas', buyer: 'Sample Lakes HOA', ends_on: '2027-03-20', is_hoa: true });
    await put({ name: 'Six months out', ends_on: '2027-06-01' });
    await put({ name: 'Already over', ends_on: '2026-12-01' });
    await syncContractAlerts({ now: new Date('2026-12-30T04:00:00Z') });
    expect(await alerts()).toEqual([]); // not at night
    await syncContractAlerts({ now: NOON });
    await syncContractAlerts({ now: NOON });
    const rows = await alerts();
    expect(rows.map((row) => [row.title, row.body, row.link])).toEqual(expect.arrayContaining([
      ['Estimates — ask Sample County Schools about the new bid', 'Athletic field weed control ends Mar 15 with no renewals left.', `/admin/bids?tab=contracts&contract=${id}`],
      ['Estimates — write to Sample Lakes HOA', 'Lawn and pest, common areas ends Mar 20.', expect.any(String)],
    ]));
    expect(rows).toHaveLength(2);
    await mockTrx('bid_contracts').where({ id }).update({ asked_step: 'ask' });
    await syncContractAlerts({ now: NOON });
    expect((await alerts()).filter((row) => !row.done_at)).toHaveLength(1);
  });
});
