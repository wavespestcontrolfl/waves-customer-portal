// Owner 2026-12-28: the technician's Intelligence Bar reads the prices, bills and texts the app already shows them, for
// customers on their own route. Real PostgreSQL, in a transaction that is rolled back.
const SKIP = !process.env.DATABASE_URL;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  for (const name of ['raw', 'transaction', 'queryBuilder', 'ref']) db[name] = (...args) => db.connection[name](...args);
  for (const name of ['schema', 'fn']) Object.defineProperty(db, name, { get: () => db.connection[name] });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const db = require('../models/db');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { executeTechTool } = require('../services/intelligence-bar/tech-tools');

const TECH = { techId: randomUUID(), techName: 'Pat', techRole: 'technician' };
const OTHER = randomUUID();
const PAYER = 'Zz Third Party Payer';
const day = (n) => etDateString(addETDays(new Date(), n));
jest.setTimeout(60000);

(SKIP ? describe.skip : describe)('prices, bills and texts for a technician (PostgreSQL)', () => {
  let knex; let trx; let mine; let theirs;
  beforeAll(() => { knex = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } }); });
  beforeEach(async () => {
    trx = await knex.transaction();
    db.connection = trx;
    for (const id of [TECH.techId, OTHER]) await trx('technicians').insert({ id, name: `Zz ${id.slice(0, 6)}`, email: `${id}@example.invalid`, role: 'technician', employment_status: 'active', active: true });
    mine = await customer('Zed', '+19415550181');
    theirs = await customer('Bob', '+19415550182');
    await visit(mine); await visit(theirs, { technician_id: OTHER, estimated_price: 999 });
  });
  afterEach(async () => { await trx?.rollback(); });
  afterAll(async () => { await knex?.destroy(); });

  const customer = async (first_name, phone) => (await trx('customers').insert({ first_name, last_name: 'Quibble', phone, address_line1: '1 First St', city: 'Bradenton', state: 'FL', zip: '34202', monthly_rate: 55 }).returning('*'))[0];
  const visit = async (who, more = {}) => (await trx('scheduled_services').insert({ customer_id: who.id, technician_id: TECH.techId, scheduled_date: day(0), window_start: '09:00', service_type: 'General Pest Control', status: 'confirmed', estimated_price: 129, ...more }).returning('*'))[0];
  const invoice = async (who, more = {}) => (await trx('invoices').insert({ customer_id: who.id, invoice_number: `ZZ-${randomUUID().slice(0, 8)}`, token: randomUUID(), status: 'sent', subtotal: 129, total: 129, tax_amount: 0,
    due_date: day(-3), notes: 'office only note', line_items: JSON.stringify([{ description: 'Pest visit', quantity: 1, unit_price: 129, amount: 129 }]), ...more }).returning('*'))[0];
  async function text(who, body, more = {}) {
    const existing = await trx('conversations').where({ customer_id: who.id }).first();
    const conversation = existing || (await trx('conversations').insert({ customer_id: who.id, channel: 'sms', contact_phone: who.phone, our_endpoint_id: '+19415550100' }).returning('*'))[0];
    await trx('messages').insert({ conversation_id: conversation.id, channel: 'sms', direction: 'inbound', body, author_type: 'customer', message_type: 'inbound', ...more });
  }
  const ask = (tool, input = {}, context = TECH) => executeTechTool(tool, input, context);

  test.each(['get_visit_prices', 'get_customer_billing', 'get_customer_texts'])('%s: a customer who is not on the route is not found', async (tool) => {
    expect(await ask(tool, { customer_id: theirs.id })).toEqual({ error: 'Customer not found' });
    expect(await ask(tool, { customer_name: 'Bob Quibble' })).toEqual({ error: 'Customer not found' });
  });

  test('visit prices: today\'s own stops with no input, and never another technician\'s visit', async () => {
    const { visits } = await ask('get_visit_prices');
    expect(visits.map((row) => [row.customer, row.price])).toEqual([['Zed Quibble', '$129']]);
    const [notMine] = await trx('scheduled_services').where({ customer_id: theirs.id });
    expect((await ask('get_visit_prices', { service_id: notMine.id })).visits).toEqual([]);
  });

  test('visit prices: a customer\'s coming visits, a free one included, without a cancelled one', async () => {
    await visit(mine, { scheduled_date: day(6), estimated_price: 0, is_callback: true });
    await visit(mine, { scheduled_date: day(7), status: 'cancelled', estimated_price: 777 });
    const { visits } = await ask('get_visit_prices', { customer_id: mine.id });
    expect(visits.map((row) => [row.date, row.price])).toEqual([[day(0), '$129'], [day(6), 'No charge']]);
  });

  test('billing: the balance and the lines, without the pay link, office notes or a bill a third party pays', async () => {
    const open = await invoice(mine);
    const [payer] = await trx('payers').insert({ display_name: PAYER }).returning('*');
    const paidByOther = await invoice(mine, { payer_id: payer.id, total: 888, subtotal: 888 });
    const answer = await ask('get_customer_billing', { customer_id: mine.id });
    expect(answer.customer).toBe('Zed Quibble');
    expect(answer.billingSummary).toMatchObject({ openBalance: 129, overdueCount: 1, complete: true });
    expect(answer.invoices.map((row) => row.invoice_number)).toEqual([open.invoice_number]);
    expect(answer.invoices[0].line_items[0]).toMatchObject({ description: 'Pest visit', amount: 129 });
    const said = JSON.stringify(answer);
    for (const secret of [open.token, 'office only note', PAYER, paidByOther.invoice_number]) expect(said).not.toContain(secret);
  });

  test('texts: newest first, bills included; card and sign-in details, applicants and another customer\'s texts left out', async () => {
    const at = (minutes) => new Date(Date.now() - minutes * 3600000);
    await text(mine, 'The dog is in the garage', { created_at: at(9) });
    await text(mine, 'Your invoice is $129, due Friday', { direction: 'outbound', author_type: 'admin', message_type: 'manual', created_at: at(7) });
    await text(mine, 'my card is 4242 4242 4242 4242', { created_at: at(5) });
    await text(mine, 'Your login code is 551204', { created_at: at(3) });
    await text(mine, 'Your interview is Monday', { direction: 'outbound', author_type: 'admin', message_type: 'job_interview_invite', created_at: at(2) });
    await text(theirs, 'someone else entirely');
    const { texts, has_more } = await ask('get_customer_texts', { customer_id: mine.id });
    expect(texts.map((row) => [row.from, row.body])).toEqual([['Waves', 'Your invoice is $129, due Friday'], ['customer', 'The dog is in the garage']]);
    expect(has_more).toBe(false);
    expect((await ask('get_customer_texts', { customer_id: mine.id, search: 'dog' })).texts.map((row) => row.body)).toEqual(['The dog is in the garage']);
  });

  test('a caller with no role is a technician, not the office', async () => {
    await text(mine, 'my card is 4242 4242 4242 4242');
    const { texts } = await ask('get_customer_texts', { customer_id: mine.id }, { techId: TECH.techId });
    expect(texts).toEqual([]);
  });
});
