/**
 * Contacted leads close as 'handled' once their customer books (owner 2026-12-23), on real migrated PostgreSQL with
 * synthetic records, rolled back after every test.
 */
const { randomUUID } = require('node:crypto');

let mockTrx;
jest.mock('../models/db', () => {
  const db = (...args) => mockTrx(...args);
  db.raw = (...args) => mockTrx.raw(...args);
  db.transaction = (...args) => mockTrx.transaction(...args);
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const logger = require('../services/logger');
const { closeBookedLeads } = require('../services/lead-booked-close');

const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.setTimeout(60000);

postgres('contacted leads whose customer booked (PostgreSQL)', () => {
  let database;
  const now = new Date();
  const hours = (n) => new Date(now.getTime() + n * 3600000);

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => { jest.clearAllMocks(); mockTrx = await database.transaction(); });
  afterEach(async () => {
    expect(logger.error).not.toHaveBeenCalled();
    await mockTrx.rollback();
  });
  afterAll(async () => { await database.destroy(); });

  async function insert(table, row) {
    const id = randomUUID();
    await mockTrx(table).insert({ id, ...row });
    return id;
  }
  const customer = () => insert('customers', { first_name: 'Fixture', last_name: 'Lead', phone: '+12025550123' });
  const lead = (customerId, columns = {}) => insert('leads', {
    customer_id: customerId, first_name: 'Fixture', phone: '+12025550123', status: 'contacted', service_interest: 'Pest Control',
    created_at: hours(-48), first_contact_at: hours(-48), ...columns,
  });
  const visit = (customerId, columns = {}) => insert('scheduled_services', {
    customer_id: customerId, service_type: 'General Pest Control', scheduled_date: hours(48), status: 'confirmed', created_at: hours(-1), ...columns,
  });
  // A customer whose first deal was won long ago: no later event can win another of their leads.
  async function established() {
    const id = await customer();
    await lead(id, { status: 'won', converted_at: hours(-2000), created_at: hours(-2100), first_contact_at: hours(-2100) });
    return id;
  }
  const statusOf = async (id) => (await mockTrx('leads').where({ id }).first('status')).status;

  test('closes the lead as handled, with one activity row, and a second run changes nothing', async () => {
    const id = await established();
    const open = await lead(id);
    const visitId = await visit(id);
    expect(await closeBookedLeads({ now })).toBe(1);
    expect(await statusOf(open)).toBe('handled');
    const notes = await mockTrx('lead_activities').where({ lead_id: open });
    expect(notes).toHaveLength(1);
    expect(notes[0].metadata).toMatchObject({ reason: 'customer_booked', scheduled_service_id: visitId });
    expect(await closeBookedLeads({ now })).toBe(0);
  });

  test('closes each of several open leads once the customer has a won one', async () => {
    const id = await established();
    const open = [await lead(id), await lead(id)];
    await visit(id);
    expect(await closeBookedLeads({ now })).toBe(2);
    expect(await Promise.all(open.map(statusOf))).toEqual(['handled', 'handled']);
  });

  test('a first deal is left for the win: one open lead, or several nobody can tell apart', async () => {
    const one = await customer();
    const first = await lead(one);
    await visit(one);
    const two = await customer();
    const pair = [await lead(two), await lead(two)];
    await visit(two);
    expect(await closeBookedLeads({ now })).toBe(0);
    expect(await Promise.all([first, ...pair].map(statusOf))).toEqual(['contacted', 'contacted', 'contacted']);
  });

  test.each([
    ['a visit for another service', {}, { service_type: 'Lawn Care' }],
    ['a pest visit when the lead asked about turf pests', { service_interest: 'Lawn Pest Control' }, {}],
    ['a visit booked before the lead', {}, { created_at: hours(-72) }],
    ['a cancelled visit', {}, { status: 'cancelled' }],
    ['a free callback', {}, { is_callback: true }],
    ['a free re-service without the callback flag', {}, { service_type: 'Pest Control Re-Service', status: 'completed' }],
    ['a Waves Assessment', {}, { service_type: 'Waves Assessment' }],
    ['a placeholder with no time', {}, { status: 'pending', window_start: null }],
    ['a follow-up scheduled ahead', { next_follow_up_at: hours(24) }, {}],
    ['a new lead nobody contacted', { status: 'new' }, {}],
  ])('stays open: %s', async (_name, leadColumns, visitColumns) => {
    const id = await established();
    const open = await lead(id, leadColumns);
    await visit(id, visitColumns);
    expect(await closeBookedLeads({ now })).toBe(0);
    expect(await statusOf(open)).toBe(leadColumns.status || 'contacted');
  });

  test('stays open: only a later visit of an older plan was added', async () => {
    const id = await established();
    const open = await lead(id);
    const parent = await visit(id, { created_at: hours(-2000), status: 'completed', is_recurring: true });
    await visit(id, { recurring_parent_id: parent, is_recurring: true });
    expect(await closeBookedLeads({ now })).toBe(0);
    expect(await statusOf(open)).toBe('contacted');
  });

  test('stays open: only an included follow-up of an older package was added', async () => {
    const id = await established();
    const open = await lead(id);
    const first = await visit(id, { created_at: hours(-500), status: 'completed' });
    await visit(id, { parent_service_id: first, followup_included: true });
    const second = await visit(id, { followup_source_service_id: first });
    await visit(id, { followup_source_service_id: second }); // a chained follow-up
    expect(await closeBookedLeads({ now })).toBe(0);
    expect(await statusOf(open)).toBe('contacted');
  });

  test.each([
    ['set a follow-up', { next_follow_up_at: hours(24) }],
    ['corrected the service', { service_interest: 'Lawn Care' }],
  ])('stays open when staff %s while the run was checking it', async (_name, edit) => {
    const id = await established();
    const open = await lead(id);
    await visit(id);
    const links = require('../services/lead-estimate-link');
    const real = links.invoiceSentConversionTargets;
    const spy = jest.spyOn(links, 'invoiceSentConversionTargets').mockImplementation(async (...args) => {
      await mockTrx('leads').where({ id: open }).update(edit);
      return real(...args);
    });
    expect(await closeBookedLeads({ now })).toBe(0);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
    expect(await statusOf(open)).toBe('contacted');
  });

  test('stays open while its own quote is open, and while the customer waits for an answer', async () => {
    const id = await established();
    const quoteId = await insert('estimates', { customer_id: id, customer_name: 'Fixture Lead', status: 'sent', token: randomUUID(), sent_at: hours(-3), expires_at: hours(100) });
    const open = await lead(id, { estimate_id: quoteId });
    await visit(id);
    expect(await closeBookedLeads({ now })).toBe(0);
    await mockTrx('estimates').where({ id: quoteId }).update({ expires_at: hours(-1) });
    await insert('service_requests', { customer_id: id, category: 'general', subject: 'Fixture', description: 'Fixture', status: 'new' });
    expect(await closeBookedLeads({ now })).toBe(0);
    await mockTrx('service_requests').where({ customer_id: id }).del();
    expect(await closeBookedLeads({ now })).toBe(1);
    expect(await statusOf(open)).toBe('handled');
  });
});
