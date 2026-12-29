/**
 * A lead still tied to a quote that never went out follows the one the customer has (owner 2026-12-29), and the leads
 * list says when staff last reached someone whose follow-up came due. Real migrated PostgreSQL, synthetic records,
 * rolled back after every test.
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

const { markLinkedLeadEstimateSent, markLinkedLeadEstimateViewed } = require('../services/lead-estimate-link');
const { leadByEstimateId, withLastCalled } = require('../services/estimate-call-list');

const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.setTimeout(60000);
const PHONE = '+12025550123';

postgres('the lead behind a quote that went out (PostgreSQL)', () => {
  let database;
  const hours = (n) => new Date(Date.now() + n * 3600000);

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => { mockTrx = await database.transaction(); });
  afterEach(async () => { await mockTrx.rollback(); });
  afterAll(async () => { await database.destroy(); });

  async function insert(table, row) {
    const id = randomUUID();
    await mockTrx(table).insert({ id, ...row });
    return id;
  }
  const estimate = (columns) => insert('estimates', { customer_name: 'Fixture Lead', customer_phone: PHONE, token: randomUUID(), ...columns });
  const lead = (columns) => insert('leads', { first_name: 'Fixture', phone: PHONE, status: 'contacted', created_at: hours(-48), first_contact_at: hours(-48), ...columns });
  const read = (id) => mockTrx('leads').where({ id }).first('status', 'estimate_id');
  const sentQuote = () => estimate({ status: 'sent', sent_at: hours(-1) });

  test.each(['draft', 'send_failed', 'expired'])('a lead tied to a %s quote that never went out moves to Sent with the new quote', async (status) => {
    const id = await lead({ estimate_id: await estimate({ status }) });
    const sent = await sentQuote();
    await markLinkedLeadEstimateSent({ estimateId: sent, sendMethod: 'sms' });
    expect(await read(id)).toEqual({ status: 'estimate_sent', estimate_id: sent });
  });

  test('the quote left behind closes with that lead, and the draft sweep still sees it as untouched', async () => {
    const old = await estimate({ status: 'send_failed', updated_at: hours(-30) });
    const id = await lead({ estimate_id: old });
    const sent = await sentQuote();
    await markLinkedLeadEstimateSent({ estimateId: sent, sendMethod: 'sms' });
    await mockTrx('leads').where({ id }).update({ status: 'lost' });
    const lost = { leadId: id, leadStatus: 'lost' };
    expect(Object.fromEntries(await leadByEstimateId(mockTrx, [old, sent]))).toEqual({ [old]: lost, [sent]: lost });
    const { updated_at: touched } = await mockTrx('estimates').where({ id: old }).first('updated_at');
    expect(touched.getTime()).toBeLessThan(hours(-29).getTime());
  });

  test('opening the new quote moves that lead too, when it belongs to the same customer', async () => {
    const customerId = await insert('customers', { first_name: 'Fixture', last_name: 'Lead', phone: PHONE, member_since: hours(24) });
    const id = await lead({ customer_id: customerId, estimate_id: await estimate({ status: 'expired', customer_id: customerId }) });
    const sent = await estimate({ status: 'viewed', sent_at: hours(-1), customer_id: customerId });
    await markLinkedLeadEstimateViewed({ estimateId: sent });
    expect(await read(id)).toEqual({ status: 'estimate_viewed', estimate_id: sent });
  });

  test.each([
    ['went out', { status: 'sent', sent_at: hours(-2) }],
    ['went out and expired', { status: 'expired', sent_at: hours(-200) }],
    ['is about to go out', { status: 'scheduled' }],
  ])('a lead keeps its own quote when that one %s', async (_why, columns) => {
    const own = await estimate(columns);
    const id = await lead({ estimate_id: own });
    await markLinkedLeadEstimateSent({ estimateId: await sentQuote(), sendMethod: 'sms' });
    expect(await read(id)).toEqual({ status: 'contacted', estimate_id: own });
  });

  test('two leads that could both be it stay as they are, and a lead with no quote comes first', async () => {
    const drafts = [await lead({ estimate_id: await estimate({ status: 'draft' }) }), await lead({ estimate_id: await estimate({ status: 'draft' }) })];
    await markLinkedLeadEstimateSent({ estimateId: await sentQuote(), sendMethod: 'sms' });
    for (const id of drafts) expect((await read(id)).status).toBe('contacted');
    const unlinked = await lead({});
    await markLinkedLeadEstimateSent({ estimateId: await sentQuote(), sendMethod: 'sms' });
    expect((await read(unlinked)).status).toBe('estimate_sent');
    for (const id of drafts) expect((await read(id)).status).toBe('contacted');
  });

  test('a due follow-up carries the newest call the person answered, never one they missed', async () => {
    const call = (at, seconds) => insert('call_log', {
      direction: 'outbound', from_phone: '+12025550100', to_phone: PHONE, status: 'completed', created_at: at, bridged_at: at,
      metadata: JSON.stringify({ customer_leg: { status: 'completed', duration_seconds: String(seconds) } }),
    });
    const answered = hours(-5);
    await call(answered, 60);
    await call(hours(-2), 0);
    const [due, later] = await withLastCalled(mockTrx, [{ id: 'a', phone: PHONE, next_follow_up_at: hours(-20) }, { id: 'b', phone: '+12025550199', next_follow_up_at: null }]);
    expect(new Date(due.last_called_at).getTime()).toBe(answered.getTime());
    expect(later.last_called_at).toBeNull();
    const ahead = [{ id: 'c', phone: PHONE, next_follow_up_at: hours(20) }];
    expect(await withLastCalled(mockTrx, ahead)).toBe(ahead);
  });
});
