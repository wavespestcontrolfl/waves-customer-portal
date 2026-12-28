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
const { listHeldVisits, dismissHeldVisit } = require('../services/call-held-visits');
const { handledByEstimateId, lastCalledAtByEstimateId } = require('../services/estimate-call-list');
const { findAcceptedUnscheduledIds, findBookedSinceSentIds } = require('../services/accepted-unscheduled-estimates');
const { churnedAfter, quoteCustomerLeftSql } = require('../services/customer-stages');
const { STILL_DECIDING_ACTION } = require('../services/estimate-change-request');
const { leadsWaitingForEstimate, loadStaleDraftsBucket } = require('../services/lead-followup-queue');
const { loadActionableUnsentDrafts } = require('../services/estimate-stuck-alert');
const { _private: { loadUnkeptPromises } } = require('../services/promised-estimate-watcher');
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
    const id = randomUUID();
    await mockTrx('call_log').insert({
      id, customer_id: customerId, direction: 'inbound', from_phone: '+12025550123', to_phone: '+12025550100',
      created_at: now, processing_status: 'processed', v2_extraction_status: 'valid',
      ai_extraction_enriched: JSON.stringify({ caller: { name_full: 'Fixture Caller' }, scheduling, ...(category ? { service_request: { primary_service_category: category } } : {}) }),
    });
    return id;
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

  test('a customer who cancelled after the call leaves the list, even though the cancel took their visits off the calendar', async () => {
    const agreed = etDateString(hours(-48));
    const promised = { status: 'confirmed', confirmed_start_at: `${agreed}T13:00:00` };
    const id = await customer();
    await call(id, promised);
    await mockTrx('call_log').where({ customer_id: id }).update({ created_at: hours(-120) });
    const visitId = await visit(id, { scheduled_date: agreed, window_start: '13:00:00' });
    expect(await listHeldVisits(day, { now })).toHaveLength(0);
    // The visit goes: a live customer is still owed it.
    await mockTrx('scheduled_services').where({ id: visitId }).update({ status: 'cancelled' });
    expect(await listHeldVisits(day, { now })).toHaveLength(1);
    // The plan was cancelled: nothing is owed.
    const leftAt = hours(-1);
    await mockTrx('customers').where({ id }).update({ pipeline_stage: 'churned', active: false, churned_at: etDateString(leftAt), pipeline_stage_changed_at: leftAt });
    expect(await listHeldVisits(day, { now })).toHaveLength(0);
    // A call after they left is a new request.
    await call(id, promised);
    await mockTrx('call_log').where({ customer_id: id }).update({ created_at: hours(-0.5) });
    expect(await listHeldVisits(day, { now })).not.toHaveLength(0);
  });

  test('an accepted quote whose customer then cancelled waits for no visit', async () => {
    const id = await customer();
    const won = await quote(id, { status: 'accepted', accepted_at: hours(-20) });
    const waiting = async () => (await findAcceptedUnscheduledIds(mockTrx, await mockTrx('estimates').where({ id: won }))).has(won);
    expect(await waiting()).toBe(true);
    const leftAt = hours(-1);
    await mockTrx('customers').where({ id }).update({ pipeline_stage: 'churned', active: false, churned_at: etDateString(leftAt), pipeline_stage_changed_at: leftAt });
    expect(await waiting()).toBe(false);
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

  describe('a day that passed, and a visit booked for another time', () => {
    const past = (days) => etDateString(hours(-24 * days));
    const askedFor = (days) => ({ status: 'requested', requested_date_range_start: past(days), requested_date_range_end: past(days) });
    const service = { primary_service_category: 'pest_control', specific_service_name: 'General Pest Control' };
    const list = (date = day) => listHeldVisits(date, { now });
    async function heard(scheduling, customerId = null, ago = 200) {
      const id = await call(customerId, scheduling);
      const [row] = await mockTrx('call_log').where({ id }).select('ai_extraction_enriched');
      await mockTrx('call_log').where({ id }).update({
        created_at: hours(-ago), ai_extraction_enriched: JSON.stringify({ ...row.ai_extraction_enriched, service_request: service }),
      });
      return id;
    }

    test('an unbooked day stays on today as overdue for 7 days, once, and never on another day', async () => {
      const yesterday = await heard(askedFor(1));
      const weekAgo = await heard(askedFor(7));
      await heard(askedFor(8));
      const rows = await list();
      expect(rows.map((row) => [row.call_log_id, row.date_et, row.overdue]).sort()).toEqual([[yesterday, past(1), true], [weekAgo, past(7), true]].sort());
      expect(await list(etDateString(hours(24)))).toHaveLength(0);
      expect((await list(past(1))).map((row) => row.overdue)).toEqual([false]);
    });

    test('an overdue request clears on any visit booked after the call', async () => {
      const id = await customer();
      await heard(askedFor(1), id);
      await visit(id, { created_at: hours(-300), scheduled_date: past(12) });
      expect(await list()).toHaveLength(1);
      await visit(id, { created_at: hours(-20), scheduled_date: etDateString(hours(72)) });
      expect(await list()).toHaveLength(0);
    });

    test('a promised time clears when the visit for that service is booked on another day, not for another service', async () => {
      const id = await customer();
      const callId = await heard({ status: 'confirmed', confirmed_start_at: `${day}T11:00:00-05:00` }, id, 2);
      expect((await list()).map((row) => row.call_log_id)).toEqual([callId]);
      await visit(id, { created_at: hours(-1), scheduled_date: etDateString(hours(48)), service_type: 'Lawn Care' });
      expect(await list()).toHaveLength(1);
      await visit(id, { created_at: hours(-1), scheduled_date: etDateString(hours(48)), service_type: 'General Pest Control' });
      expect(await list()).toHaveLength(0);
    });
  });

  describe('a promised visit time with no day named', () => {
    const noDay = { status: 'requested' };
    async function promised(customerId, scheduling = noDay, promise = {}) {
      const callId = await call(customerId, scheduling);
      await mockTrx('call_commitments').insert({
        call_log_id: callId, commitment_key: randomUUID(), party: 'waves', kind: 'schedule_visit', description: 'Send a visit time',
        source: 'human', human_state: 'confirmed', status: 'open', ...promise,
      });
      return callId;
    }
    const list = (date = day) => listHeldVisits(date, { now });

    afterEach(() => { expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('promise read failed')); });

    test('shows today as needing a time, for a linked and an unlinked caller, and on no other day', async () => {
      await promised(await customer());
      await promised(null);
      expect((await list()).map((row) => [row.kind, row.time_label])).toEqual([['needs_time', null], ['needs_time', null]]);
      expect(await list(etDateString(hours(48)))).toHaveLength(0);
    });

    test.each([
      ['no open promise', noDay, { status: 'fulfilled' }],
      ['a dismissed promise', noDay, { human_state: 'dismissed' }],
      ['a promise the caller made', noDay, { party: 'customer' }],
      ['another kind of promise', noDay, { kind: 'callback' }],
      ['a call about moving a visit', { status: 'reschedule_requested' }, {}],
      ['a call that named another day', { status: 'requested', requested_date_range_start: etDateString(hours(72)) }, {}],
    ])('%s adds no row', async (_name, scheduling, promise) => {
      await promised(await customer(), scheduling, promise);
      expect(await list()).toHaveLength(0);
    });

    test('a new booking after the call, on any day, clears it; an older visit, a later one of its series or its included follow-up does not', async () => {
      const id = await customer();
      await promised(id);
      const older = await visit(id, { created_at: hours(-50), is_recurring: true });
      await visit(id, { created_at: hours(1), recurring_parent_id: older, is_recurring: true });
      await visit(id, { created_at: hours(1), parent_service_id: older, followup_included: true });
      await visit(id, { created_at: hours(1), followup_source_service_id: older });
      await visit(id, { created_at: hours(1), status: 'cancelled' });
      expect(await list()).toHaveLength(1);
      await visit(id, { created_at: hours(1), scheduled_date: etDateString(hours(120)) });
      expect(await list()).toHaveLength(0);
    });

    test('the row carries the customer\'s stored map location, or none', async () => {
      const id = await customer();
      await promised(id);
      expect((await list())[0].customer_pin).toBeNull();
      await mockTrx('customers').where({ id }).update({ latitude: 27.4, longitude: -82.5 });
      expect((await list())[0].customer_pin).toEqual({ lat: 27.4, lng: -82.5 });
    });

    test('a quote to book from clears it, and so does Dismiss', async () => {
      const quoted = await customer();
      await promised(quoted);
      await quote(quoted);
      const callId = await promised(await customer());
      expect((await list()).map((row) => row.call_log_id)).toEqual([callId]);
      await dismissHeldVisit(callId, { by: randomUUID(), now });
      expect(await list()).toHaveLength(0);
    });
  });

  describe('what the caller did since the call (owner 2026-12-28)', () => {
    const since = async () => (await listHeldVisits(day, { now })).map((row) => row.since_call);
    const later = (minutes) => new Date(now.getTime() + minutes * 60000);
    const text = (over) => mockTrx('sms_log').insert({ direction: 'inbound', from_phone: '+12025550123', to_phone: '+12025550100', message_body: 'Fixture', ...over });

    test('a text or call from the same number shows, the newest one; ours and older ones do not', async () => {
      await call(null, asksForToday);
      await text({ created_at: later(-5) });
      await text({ created_at: later(5), direction: 'outbound', from_phone: '+12025550100', to_phone: '+12025550123' });
      await text({ created_at: later(5), from_phone: '+12025550199' });
      expect(await since()).toEqual([null]);
      await text({ created_at: later(10) });
      expect(await since()).toEqual([{ kind: 'texted', at: later(10).toISOString() }]);
      const again = randomUUID();
      await mockTrx('call_log').insert({ id: again, direction: 'inbound', from_phone: '+12025550123', to_phone: '+12025550100', created_at: later(20) });
      expect(await since()).toEqual([{ kind: 'called', at: later(20).toISOString() }]);
    });

    test('a cancel comes first, and the row stays for the office to settle', async () => {
      const id = await customer();
      await call(id, asksForToday);
      const cancelCall = await call(id, {});
      await mockTrx('call_log').where({ id: cancelCall }).update({ created_at: later(-1) });
      await mockTrx('triage_items').insert({ call_log_id: cancelCall, reason_code: 'cancellation_request', category: 'cancellation', severity: 'high', status: 'open', payload: '{}' });
      expect(await since()).toEqual([null]); // before the call on the list
      await mockTrx('call_log').where({ id: cancelCall }).update({ created_at: later(3) });
      await text({ customer_id: id, created_at: later(10) });
      expect(await since()).toEqual([{ kind: 'canceled', at: later(3).toISOString() }]);
    });

    test('a caller linked to no customer: a later cancel from the same number shows as one', async () => {
      await call(null, asksForToday);
      const cancelCall = await call(null, {});
      await mockTrx('call_log').where({ id: cancelCall }).update({ created_at: later(3) });
      expect(await since()).toEqual([{ kind: 'called', at: later(3).toISOString() }]);
      await mockTrx('triage_items').insert({ call_log_id: cancelCall, reason_code: 'cancellation_request', category: 'cancellation', severity: 'high', status: 'open', payload: '{}' });
      expect(await since()).toEqual([{ kind: 'canceled', at: later(3).toISOString() }]);
      await mockTrx('call_log').where({ id: cancelCall }).update({ from_phone: '+12025550199' });
      expect(await since()).toEqual([null]);
    });

    test('callers who hide their number are never read as one another', async () => {
      const held = await call(null, asksForToday);
      const other = await call(null, {});
      await mockTrx('call_log').whereIn('id', [held, other]).update({ from_phone: 'anonymous' });
      await mockTrx('call_log').where({ id: other }).update({ created_at: later(3) });
      await mockTrx('triage_items').insert({ call_log_id: other, reason_code: 'cancellation_request', category: 'cancellation', severity: 'high', status: 'open', payload: '{}' });
      expect(await since()).toEqual([null]);
    });

    test('a cancel request in the app shows while it is open; an email shows once the mailbox links it', async () => {
      const id = await customer();
      await mockTrx('customers').where({ id }).update({ email: 'fixture.caller@example.com' });
      await call(id, asksForToday);
      // One of our own addresses on a customer's record: the mailbox leaves its mail unlinked, and so do we.
      await mockTrx('emails').insert({ gmail_id: randomUUID(), gmail_thread_id: randomUUID(), from_address: 'fixture.caller@example.com', received_at: later(1) });
      expect(await since()).toEqual([null]);
      await mockTrx('emails').insert({ gmail_id: randomUUID(), gmail_thread_id: randomUUID(), customer_id: id, from_address: 'fixture.caller@example.com', received_at: later(4) });
      expect(await since()).toEqual([{ kind: 'emailed', at: later(4).toISOString() }]);
      const [request] = await mockTrx('service_requests').insert({ customer_id: id, category: 'cancellation', subject: 'Fixture', description: 'Fixture', status: 'new', created_at: later(2) }).returning('id');
      expect(await since()).toEqual([{ kind: 'asked_to_cancel', at: later(2).toISOString() }]);
      await mockTrx('service_requests').where({ id: request.id }).update({ status: 'resolved' });
      expect((await since())[0].kind).toBe('emailed');
    });
  });

  describe('a customer with other visits', () => {
    // This suite's own quotes: another suite may leave one behind in the shared database.
    const rows = () => mockTrx('estimates').where({ customer_name: 'Fixture Caller' });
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

  describe('a customer who left (owner 2026-12-28)', () => {
    const leaves = (id, at) => mockTrx('customers').where({ id }).update({ pipeline_stage: 'churned', active: false, churned_at: etDateString(at), pipeline_stage_changed_at: at });
    const chased = async (id) => !(await findBookedSinceSentIds(mockTrx, await mockTrx('estimates').where({ id }))).has(id);

    test('their open quote is off the call lists, until they open it again', async () => {
      const id = await customer();
      const open = await quote(id, { status: 'viewed', viewed_at: hours(-20), created_at: hours(-31) });
      expect(await chased(open)).toBe(true);
      await leaves(id, hours(-2));
      expect(await chased(open)).toBe(false);
      await mockTrx('estimates').where({ id: open }).update({ last_viewed_at: hours(-1) });
      expect(await chased(open)).toBe(true);
    });

    test('a quote made after they left, or for a customer who came back, is still chased', async () => {
      const id = await customer();
      await leaves(id, hours(-50));
      const open = await quote(id, { created_at: hours(-31) });
      expect(await chased(open)).toBe(true);
      await leaves(id, hours(-1));
      expect(await chased(open)).toBe(false);
      await mockTrx('customers').where({ id }).update({ pipeline_stage: 'active_customer' });
      expect(await chased(open)).toBe(true);
    });

    test('a tap on the quote\'s link after they left brings it back; a tap before does not', async () => {
      const id = await customer();
      const open = await quote(id, { created_at: hours(-60) });
      await leaves(id, hours(-5));
      await mockTrx('short_codes').insert({ code: randomUUID(), target_url: 'https://example.invalid/book', entity_type: 'estimates', entity_id: open, click_count: 1, last_clicked_at: hours(-6) });
      expect(await chased(open)).toBe(false);
      await mockTrx('short_codes').where({ entity_id: open }).update({ last_clicked_at: hours(-1) });
      expect(await chased(open)).toBe(true);
    });

    test('a "still deciding" answer after they left brings it back; one from before does not', async () => {
      const id = await customer();
      const open = await quote(id, { created_at: hours(-60) });
      await leaves(id, hours(-5));
      await mockTrx('activity_log').insert({ customer_id: id, estimate_id: open, action: STILL_DECIDING_ACTION, description: 'Fixture', metadata: '{}', created_at: hours(-6) });
      expect(await chased(open)).toBe(false);
      await mockTrx('activity_log').where({ estimate_id: open }).update({ metadata: JSON.stringify({ reason: 'price', reason_at: hours(-1).toISOString() }) });
      expect(await chased(open)).toBe(true);
    });

    test('SQL and JS give the same answer around the day they left', async () => {
      const id = await customer();
      for (const sent of [-72, -49, -24, -3, -1, 0]) {
        const [open, at] = [await quote(id, { sent_at: hours(sent), created_at: hours(sent) }), hours(-2)];
        await leaves(id, at);
        const { left } = await mockTrx('estimates').where({ id: open }).first(mockTrx.raw(`${quoteCustomerLeftSql('estimates')} AS left`));
        expect(left).toBe(!!churnedAfter(await mockTrx('customers').where({ id }).first(), hours(sent)));
      }
    });

    test('their lead and its unsent draft stop waiting, until they call again', async () => {
      const id = await customer();
      const [leadId, draft] = [randomUUID(), await quote(id, { status: 'draft', sent_at: null, created_at: hours(-40), monthly_total: 40, address: '1 Test Way', customer_phone: '+12025550123', delivered: false })];
      await mockTrx('leads').insert({ id: leadId, customer_id: id, first_name: 'Fixture', last_name: 'Caller', phone: '+12025550123', status: 'new', created_at: hours(-40) });
      const waits = async () => (await (await leadsWaitingForEstimate(mockTrx)).query.where('l.id', leadId).select('l.id')).length;
      const drafts = async () => [
        (await loadActionableUnsentDrafts({ conn: mockTrx, now })).some((row) => row.id === draft),
        (await loadStaleDraftsBucket(mockTrx, now)).some((row) => row.estimateId === draft),
      ];
      await mockTrx('customers').where({ id }).update({ pipeline_stage: 'new_lead' });
      expect(await waits()).toBe(1);
      await mockTrx('leads').where({ id: leadId }).update({ estimate_id: draft });
      expect(await drafts()).toEqual([true, true]);
      await leaves(id, hours(-2));
      expect(await waits()).toBe(0);
      expect(await drafts()).toEqual([false, false]);
      // A draft staff wrote after they left is new work, even for a lead from before.
      await mockTrx('leads').where({ id: leadId }).update({ created_at: hours(-200) });
      await leaves(id, hours(-90));
      expect(await drafts()).toEqual([true, true]);
      await leaves(id, hours(-2));
      await mockTrx('sms_log').insert({ customer_id: id, direction: 'inbound', from_phone: '+12025550123', to_phone: '+12025550100', message_body: 'Fixture', created_at: hours(-1) });
      expect(await waits()).toBe(1);
    });

    test('an estimate promised on a call is not owed once they left', async () => {
      const id = await customer();
      const callId = await call(id, {});
      await mockTrx('call_log').where({ id: callId }).update({ created_at: hours(-60), ai_extraction_enriched: JSON.stringify({ service_request: { quote_promised: true } }) });
      const owed = async () => (await loadUnkeptPromises(mockTrx, { limit: null })).some((row) => row.id === callId);
      expect(await owed()).toBe(true);
      await leaves(id, hours(-2));
      expect(await owed()).toBe(false);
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
