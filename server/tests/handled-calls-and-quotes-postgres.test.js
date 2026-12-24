/**
 * What clears once staff handled it (owner 2026-12-23), on real migrated PostgreSQL with synthetic records, rolled back
 * after every test: a day-only call card whose customer has the quote, and what the Quotes list reads as handled.
 */
process.env.GATE_CALL_HELD_VISIT = 'true'; // read when feature-gates loads
const { randomUUID } = require('node:crypto');

let mockTrx;
jest.mock('../models/db', () => {
  const db = (...args) => mockTrx(...args);
  db.raw = (...args) => mockTrx.raw(...args);
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const logger = require('../services/logger');
const { listHeldVisits } = require('../services/call-held-visits');
const { handledByEstimateId, lastCalledAtByEstimateId } = require('../services/estimate-call-list');
const { findAcceptedUnscheduledIds, findBookedSinceSentIds } = require('../services/accepted-unscheduled-estimates');
const { etDateString } = require('../utils/datetime-et');

const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.setTimeout(60000);

postgres('handled calls and quotes (PostgreSQL)', () => {
  let database;
  const now = new Date();
  const day = etDateString(now);
  const hours = (n) => new Date(now.getTime() + n * 3600000);

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    mockTrx = await database.transaction();
  });
  afterEach(async () => { await mockTrx.rollback(); });
  afterAll(async () => { await database.destroy(); });

  async function customer() {
    const id = randomUUID();
    await mockTrx('customers').insert({ id, first_name: 'Fixture', last_name: 'Caller', phone: '+12025550123' });
    return id;
  }
  async function quote(customerId, { delivered = true, data = {}, ...columns } = {}) {
    const id = randomUUID();
    const at = hours(-30).toISOString();
    await mockTrx('estimates').insert({
      id, customer_id: customerId, customer_name: 'Fixture Caller', status: 'sent', token: randomUUID(), sent_at: at,
      expires_at: hours(200),
      estimate_data: JSON.stringify({ ...data, ...(delivered ? { deliveryState: { firstDeliveredAt: at, lastDeliveredAt: at, deliveredAt: [at] } } : {}) }),
      ...columns,
    });
    return id;
  }
  async function call(customerId, scheduling, category) {
    await mockTrx('call_log').insert({
      id: randomUUID(), customer_id: customerId, direction: 'inbound', from_phone: '+12025550123', to_phone: '+12025550100',
      created_at: now, processing_status: 'processed', v2_extraction_status: 'valid',
      ai_extraction_enriched: JSON.stringify({ caller: { name_full: 'Fixture Caller' }, scheduling, ...(category ? { service_request: { primary_service_category: category } } : {}) }),
    });
  }
  const asksForToday = { status: 'requested', requested_date_range_start: day, requested_date_range_end: day };
  async function visit(customerId, columns = {}) {
    const id = randomUUID();
    await mockTrx('scheduled_services').insert({ id, customer_id: customerId, service_type: 'Fixture Pest Control', scheduled_date: day, status: 'confirmed', ...columns });
    return id;
  }

  test.each([
    ['no quote', null, 1],
    ['an open quote sent before the call', {}, 0],
    ['a quote that never reached the customer', { delivered: false }, 1],
    ['an expired quote', { expires_at: hours(-1) }, 1],
    ['a declined quote', { status: 'declined' }, 1],
    ['an archived quote', { archived_at: hours(-1) }, 1],
    ['a quote accepted after the call', { status: 'accepted', accepted_at: hours(1) }, 0],
    ['a quote accepted before the call, still waiting for its visit', { status: 'accepted', accepted_at: hours(-20) }, 0],
  ])('a no-time call card with %s', async (_name, columns, rows) => {
    const id = await customer();
    if (columns) await quote(id, columns);
    await call(id, asksForToday);
    expect(await listHeldVisits(day, { now })).toHaveLength(rows);
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('quote read failed'));
  });

  test('an old win already on the calendar hides no new request', async () => {
    const id = await customer();
    const won = await quote(id, { status: 'accepted', accepted_at: hours(-1000) });
    await visit(id, { source_estimate_id: won, scheduled_date: etDateString(hours(-900)), status: 'completed' });
    await call(id, asksForToday);
    expect(await listHeldVisits(day, { now })).toHaveLength(1);
  });

  test('a quote for another service leaves the card; one for the service asked about clears it', async () => {
    const id = await customer();
    await quote(id, { service_interest: 'Lawn Care' });
    await call(id, asksForToday, 'pest_general');
    expect(await listHeldVisits(day, { now })).toHaveLength(1);
    await quote(id, { service_interest: 'Pest Control' });
    expect(await listHeldVisits(day, { now })).toHaveLength(0);
  });

  test('a quote owned through the customer\'s lead clears the card', async () => {
    const id = await customer();
    const quoteId = await quote(null);
    await mockTrx('leads').insert({ id: randomUUID(), customer_id: id, estimate_id: quoteId, first_name: 'Fixture', phone: '+12025550123' });
    await call(id, asksForToday);
    expect(await listHeldVisits(day, { now })).toHaveLength(0);
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('quote read failed'));
  });

  test('another customer\'s quote and a call with no customer clear nothing', async () => {
    await quote(await customer());
    await call(await customer(), asksForToday);
    await call(null, asksForToday);
    expect(await listHeldVisits(day, { now })).toHaveLength(2);
  });

  test('a promised time stays, whatever quote the customer has', async () => {
    const id = await customer();
    await quote(id);
    await call(id, { status: 'confirmed', confirmed_start_at: `${day}T11:00:00-05:00` });
    expect(await listHeldVisits(day, { now })).toEqual([expect.objectContaining({ kind: 'confirmed' })]);
  });

  describe('a customer with other visits', () => {
    const rows = () => mockTrx('estimates').select('*');
    // The customer's plan from before the quote, with an occurrence, included follow-ups and free re-services added to the calendar after it.
    async function olderSeries(id) {
      const parent = await visit(id, { created_at: hours(-2000), is_recurring: true, scheduled_date: etDateString(hours(-1900)), status: 'completed' });
      await visit(id, { created_at: hours(-2000), recurring_parent_id: parent, is_recurring: true, scheduled_date: etDateString(hours(100)) });
      await visit(id, { created_at: hours(1), recurring_parent_id: parent, is_recurring: true, scheduled_date: etDateString(hours(2000)) });
      await visit(id, { created_at: hours(-1), parent_service_id: parent, followup_included: true, scheduled_date: etDateString(hours(90)) });
      const second = await visit(id, { created_at: hours(-1), followup_source_service_id: parent, scheduled_date: etDateString(hours(91)) });
      await visit(id, { created_at: hours(-1), followup_source_service_id: second, scheduled_date: etDateString(hours(94)) }); // a third trap check
      // Free re-services, with and without the callback flag.
      await visit(id, { created_at: hours(-1), is_callback: true, scheduled_date: etDateString(hours(92)) });
      await visit(id, { created_at: hours(-1), service_type: 'Pest Control Re-Service', scheduled_date: etDateString(hours(93)) });
    }

    test('an accepted quote still needs its visit while only their older plan is on the calendar', async () => {
      const id = await customer();
      const won = await quote(id, { status: 'accepted', created_at: hours(-30), accepted_at: hours(-2) });
      await olderSeries(id);
      expect([...await findAcceptedUnscheduledIds(mockTrx, await rows())]).toEqual([won]);
      await visit(id, { created_at: hours(-10), scheduled_date: etDateString(hours(48)) });
      expect((await findAcceptedUnscheduledIds(mockTrx, await rows())).size).toBe(0);
    });

    test('an open quote counts as booked only on a visit booked since it was sent', async () => {
      const id = await customer();
      const open = await quote(id);
      await olderSeries(id);
      await visit(await customer(), { created_at: hours(-1) });
      await visit(id, { created_at: hours(-1), status: 'cancelled' });
      await visit(id, { created_at: hours(-1), service_type: 'Waves Assessment' });
      await visit(id, { created_at: hours(-1), status: 'pending', window_start: null });
      expect((await findBookedSinceSentIds(mockTrx, await rows())).size).toBe(0);
      await visit(id, { created_at: hours(-1) });
      expect([...await findBookedSinceSentIds(mockTrx, await rows())]).toEqual([open]);
      expect((await handledByEstimateId(mockTrx, await rows())).get(open).bookedSinceSent).toBe(true); // what the page reads
    });

    test('a time held online counts only once its booking is finished', async () => {
      const id = await customer();
      const [held, booked] = [await quote(id), await quote(id)];
      const hold = { status: 'pending', window_start: '09:00', reservation_expires_at: hours(-1) };
      await visit(null, { ...hold, source_estimate_id: held });
      expect((await findBookedSinceSentIds(mockTrx, await rows())).size).toBe(0);
      await visit(id, { ...hold, source_estimate_id: booked, created_at: hours(-90) }); // booked, its hold stamp left on
      expect([...await findBookedSinceSentIds(mockTrx, await rows())]).toEqual([booked]);
    });

    test('a visit made from the quote counts whoever it is under', async () => {
      const open = await quote(null);
      await visit(await customer(), { source_estimate_id: open });
      expect([...await findBookedSinceSentIds(mockTrx, await rows())]).toEqual([open]);
    });
  });

  test('a staff follow-up counts; an automatic nudge, a blocked send and another quote\'s text do not', async () => {
    const id = await customer();
    const text = (estimateId, over) => mockTrx('messaging_audit_log').insert({
      to_hash: 'x', to_last4: '0123', audience: 'customer', purpose: 'estimate_followup', channel: 'sms', body_hash: 'x',
      estimate_id: estimateId, entry_point: 'admin_estimate_follow_up', provider_message_id: randomUUID(), sent_at: hours(-2), ...over,
    });
    const [staff, nudged, blocked] = [await quote(id), await quote(id), await quote(id)];
    await text(staff, { sent_at: hours(-5) });
    await text(staff);
    await text(nudged, { entry_point: 'estimate_follow_up' });
    await text(blocked, { provider_message_id: null, sent_at: null });
    const handled = await handledByEstimateId(mockTrx, await mockTrx('estimates').where({ customer_id: id }));
    expect(handled.get(staff).lastStaffFollowUpAt).toEqual(hours(-2));
    expect(handled.get(nudged).lastStaffFollowUpAt).toBeNull();
    expect(handled.get(blocked).lastStaffFollowUpAt).toBeNull();
  });

  test('only the quote\'s own live or finished visit counts as booked, never an assessment', async () => {
    const id = await customer();
    const booked = await quote(id, { status: 'accepted' });
    const done = await quote(id, { status: 'accepted', data: { scheduled_service_id: await visit(id, { status: 'completed' }) } });
    const cancelled = await quote(id, { status: 'accepted' });
    const assessed = await quote(id, { status: 'accepted', data: { scheduled_service_id: await visit(id, { service_type: 'Waves Assessment' }) } });
    const none = await quote(id, { status: 'accepted' });
    const [noTime, timed] = [await quote(id, { status: 'accepted' }), await quote(id, { status: 'accepted' })];
    await visit(id, { source_estimate_id: booked });
    await visit(id, { source_estimate_id: cancelled, status: 'cancelled' });
    await visit(id, { source_estimate_id: noTime, status: 'pending' });
    await visit(id, { source_estimate_id: timed, status: 'pending', window_start: '09:00' });
    const handled = await handledByEstimateId(mockTrx, await mockTrx('estimates').where({ customer_id: id }));
    expect([booked, done, cancelled, assessed, none, noTime, timed].map((q) => handled.get(q).visitBooked))
      .toEqual([true, true, false, false, false, false, true]);
  });

  test('an answered call after a quote sent months ago is still found; one before every send is not', async () => {
    const id = await customer();
    const answered = (daysAgo) => mockTrx('call_log').insert({
      id: randomUUID(), customer_id: id, direction: 'outbound', from_phone: '+12025550100', to_phone: '+12025550123',
      created_at: hours(-24 * daysAgo), bridged_at: hours(-24 * daysAgo),
      metadata: JSON.stringify({ customer_leg: { status: 'completed', duration_seconds: 90 } }),
    });
    const old = await quote(id, { sent_at: hours(-24 * 90), customer_phone: '+12025550123' });
    const read = async () => (await lastCalledAtByEstimateId(mockTrx, await mockTrx('estimates').where({ id: old }), now.getTime())).get(old);
    await answered(120);
    expect(await read()).toBeNull();
    await answered(60);
    expect(await read()).toEqual(hours(-24 * 60));
  });
});
