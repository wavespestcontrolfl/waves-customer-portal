// Real migrated PostgreSQL, made-up people, rolled back after every test. Who the open-work counts hold, and the next step.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const priorStart = process.env.SPEED_TO_LEAD_FRESH_START;
process.env.SPEED_TO_LEAD_FRESH_START = '2003-05-01';
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { draftBills, draftNext, namesOf, overdueBills, peopleWaiting } = require('../services/open-work');

afterAll(() => {
  if (priorStart === undefined) delete process.env.SPEED_TO_LEAD_FRESH_START;
  else process.env.SPEED_TO_LEAD_FRESH_START = priorStart;
});

test('why a draft bill waits: the first reason that is true', () => {
  const next = (fields) => draftNext({ days_old: 5, visit_status: 'completed', ...fields });
  expect(next({ paid_number: 'T-1', visit_status: 'cancelled' })).toBe('may be paid already, check T-1');
  expect(next({ visit_status: 'cancelled' })).toMatch(/did not happen/);
  expect(next({ visit_status: 'on_site' })).toMatch(/close out the visit/);
  expect(next({ scheduled_send_error: 'x' })).toMatch(/send failed/);
  expect(next({ days_old: 31 })).toMatch(/not paid another way/); // never "send it" on an old bill
  expect(next({})).toBe('check it and send it');
});

postgres('Open work against migrated PostgreSQL', () => {
  const NOW = new Date('2003-06-20T16:00:00Z');
  let database;
  let trx;
  let phones = 1000;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    const url = new URL(connection);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) || !(url.pathname === '/waves_test' || /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname))) throw new Error('Use the disposable CI database or a dedicated waves_qa_<32 hex> database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => { trx = await database.transaction(); require('../models/db').connection = trx; });
  afterEach(async () => { if (trx) await trx.rollback(); });
  afterAll(async () => { await database?.destroy(); });

  const ask = async (first_name, day, fields = {}) => {
    const row = { id: randomUUID(), first_name, phone: `+1202555${phones++}`, first_contact_at: `2003-06-${day}T15:00:00Z`, status: 'new', lead_type: 'form_submission', ...fields };
    await trx('leads').insert(row);
    return row;
  };
  const text = (fields) => trx('sms_log').insert({ direction: 'inbound', to_phone: '+12025550999', status: 'received', message_body: 'Synthetic', created_at: '2003-06-19T15:00:00Z', ...fields });
  const waiting = async () => (await peopleWaiting({ now: NOW })).map(({ name }) => name);

  test('waiting: asked in the last 7 days, or older and wrote again; never someone we answered, and the lead is not touched', async () => {
    await ask('Lately', '18');
    await ask('Old', '05');
    const wrote = await ask('Wrote', '05');
    await text({ from_phone: wrote.phone });
    const answered = await ask('Answered', '18');
    await text({ direction: 'outbound', from_phone: '+12025550999', to_phone: answered.phone, message_type: 'manual', status: 'delivered', metadata: JSON.stringify({ human_authored: true }) });
    await ask('Minutes', '20', { first_contact_at: '2003-06-20T15:45:00Z' }); // still inside the 30 minutes
    const testLine = await ask('Test line', '05');
    const called = await ask('Called', '05');
    const call = (lead, source) => trx('call_log').insert({ direction: 'inbound', from_phone: lead.phone, to_phone: '+12025550999', status: 'no-answer', source, created_at: '2003-06-19T15:00:00Z' });
    await call(testLine, 'voice_relay_sandbox');
    await call(called, null);
    expect((await waiting()).sort()).toEqual(['Called', 'Lately', 'Wrote']);
    expect((await trx('leads').where({ first_name: 'Old' }).first('status')).status).toBe('new');
  });

  test('someone with no name is listed by phone', async () => {
    const lead = await ask(null, '18');
    expect(namesOf(await peopleWaiting({ now: NOW }))).toBe(`${lead.phone}: call or text them back.`);
  });

  test('a draft bill names the paid bill for the same amount, and an overdue bill its reminders', async () => {
    const customer = randomUUID();
    await trx('customers').insert({ id: customer, first_name: 'Pat', last_name: 'Fixture', phone: '+12025550771' });
    const bill = async (number, fields) => (await trx('invoices').insert({ id: randomUUID(), token: randomUUID(), customer_id: customer, invoice_number: number, total: 90, status: 'draft', created_at: new Date(), ...fields }).returning('id'))[0].id;
    const draft = await bill('T-1');
    await bill('T-2', { status: 'paid' });
    const other = await bill('T-3', { total: 40 });
    expect((await draftBills([draft, other])).map(({ next }) => next).sort()).toEqual(['check it and send it', 'may be paid already, check T-2']);
    await trx('invoice_followup_sequences').insert({ invoice_id: draft, customer_id: customer, status: 'paused' });
    expect(await overdueBills([{ invoice_id: draft, customer: 'Pat' }, { invoice_id: other, customer: 'Pat' }])).toEqual({
      running: 0, names: [{ name: 'Pat', next: 'reminders are paused, restart them or call' }, { name: 'Pat', next: 'no reminders were set up, call them' }],
    });
  });
});
