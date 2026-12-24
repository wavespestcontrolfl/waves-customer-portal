// Spoken alerts, dry run, through PostgreSQL: the real service writes the real table. Synthetic rows only, each test
// in a transaction that is rolled back. Skips without DATABASE_URL (CI runs it against the migrated database).
const SKIP = !process.env.DATABASE_URL;

let mockPg;
jest.mock('../models/db', () => {
  const db = (...args) => mockPg(...args);
  db.raw = (...args) => mockPg.raw(...args);
  db.transaction = (...args) => mockPg.transaction(...args);
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

jest.mock('../services/service-report/visit-promises', () => ({
  ...jest.requireActual('../services/service-report/visit-promises'), openVisitPromises: jest.fn(async () => []),
}));

const knex = require('knex');
const { randomUUID } = require('crypto');
const logger = require('../services/logger');
const { openVisitPromises } = require('../services/service-report/visit-promises');
const spokenAlerts = require('../services/spoken-alerts');
const { withoutIds } = require('./helpers/without-ids');

const describeDb = SKIP ? describe.skip : describe;
jest.setTimeout(60000);

// A fixed Eastern morning: 11:00 AM on Dec 16.
const NOW = new Date('2026-12-16T16:00:00.000Z');
const TODAY = '2026-12-16';
const at = (secondsFromNow) => new Date(NOW.getTime() + secondsFromNow * 1000);
const IMEI = '990000000000001';
const SECRET = 'Zanzibar';

describeDb('spoken alerts dry run', () => {
  let database;
  let trx;
  let tech;
  let sequence;

  beforeAll(() => { database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 6 } }); });
  afterAll(async () => { await database.destroy(); });
  beforeEach(async () => {
    jest.clearAllMocks();
    openVisitPromises.mockResolvedValue([]);
    sequence = 0;
    trx = await database.transaction();
    mockPg = trx;
    // The route is read for the whole day, so rows another suite left behind must not count.
    await trx('scheduled_services').where({ scheduled_date: TODAY }).update({ status: 'cancelled' });
    tech = await addTech(IMEI);
  });
  afterEach(async () => { await trx.rollback(); });

  async function addTech(imei) {
    const [row] = await trx('technicians').insert({ name: 'Synthetic Tech', bouncie_imei: imei }).returning(['id', 'name', 'bouncie_imei']);
    return row;
  }
  async function addCustomer(phone, extra = {}) {
    const [row] = await trx('customers').insert({
      first_name: SECRET, last_name: 'Synthetic', phone, address_line1: '1 Example St', city: 'Bradenton', zip: '34202', ...extra,
    }).returning('id');
    return row.id;
  }
  async function addVisit(customerId, extra = {}) {
    const [row] = await trx('scheduled_services').insert({
      customer_id: customerId, technician_id: tech.id, scheduled_date: TODAY, service_type: 'Pest Control', status: 'confirmed', ...extra,
    }).returning('id');
    return row.id;
  }
  async function addText(customerId, body, { seconds = -60, from = '+12025550101', read = false, metadata = {}, type = 'inbound' } = {}) {
    const sid = `SM-synthetic-${++sequence}`;
    await trx('sms_log').insert({
      customer_id: customerId, direction: 'inbound', from_phone: from, to_phone: '+12025550199', message_body: body,
      twilio_sid: sid, status: 'received', message_type: type, is_read: read, created_at: at(seconds), metadata: JSON.stringify(metadata),
    });
    return sid;
  }
  const trip = (event, seconds, id = 'trip-1') => ({
    eventType: event, imei: IMEI, transactionId: id,
    [event === 'trip-start' ? 'start' : 'end']: { timestamp: at(seconds).toISOString() },
  });
  async function logTrip(event, seconds, id, receivedSeconds = seconds + 4) {
    const payload = trip(event, seconds, id);
    await trx('bouncie_webhook_log').insert({
      event_type: event, vehicle_imei: IMEI, payload: JSON.stringify(payload), received_at: at(receivedSeconds), dedupe_key: randomUUID().replace(/-/g, ''),
    });
    return payload;
  }
  const rows = () => trx('spoken_alerts').orderBy('created_at');
  const engineOff = (payload, now = NOW) => spokenAlerts.noteEngineOff({ tech, payload, now });
  const missed = (callLogId, now = NOW) => spokenAlerts.noteMissedCall({ callLogId, now });
  // A call nobody answered and its open bell, five minutes later.
  async function addMissedCall(customerId, { seconds = -400, phone = '+12025550101', bell = {} } = {}) {
    const [call] = await trx('call_log').insert({
      customer_id: customerId, direction: 'inbound', from_phone: phone, to_phone: '+12025550199', status: 'no-answer', answered_by: 'missed',
      twilio_call_sid: `CA-synthetic-${++sequence}`, created_at: at(seconds),
    }).returning('id');
    await trx('notifications').insert({
      recipient_type: 'admin', category: 'missed_call', title: 'Missed call', created_at: at(seconds + 300),
      metadata: JSON.stringify({ triggerKey: 'customer_missed_call', payload: { callLogId: call.id } }), ...bell,
    });
    return call.id;
  }
  const addPrefs = (customerId, prefs) => trx('property_preferences').insert({ customer_id: customerId, ...prefs });
  const byTrip = async (id) => (await rows()).find((row) => row.trigger_ref === id);
  const ids = (row) => row.items.map((item) => item.id);
  const logged = () => JSON.stringify(Object.values(logger).flatMap((fn) => fn.mock.calls));
  const text = (messageSid, now = NOW) => spokenAlerts.noteText({ messageSid, now });

  test('a route customer texts while the engine is off: one row, the message id and the topic only', async () => {
    const customer = await addCustomer('+12025550101');
    const visit = await addVisit(customer);
    await logTrip('trip-start', -900);
    await logTrip('trip-end', -600);
    const sid = await addText(customer, `The gate code is 4821, ${SECRET}`);

    await text(sid);
    await text(sid);

    const written = await rows();
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      technician_id: tech.id, kind: 'text', trigger_ref: sid, scheduled_service_id: visit, outcome: 'dry_run',
      items: [{ id: `text:${sid}`, code: 'way_in' }], sent_at: null, spoken_at: null,
    });
    expect(written[0].engine_event_at).toEqual(at(-600));
    // No word of the text, no name and no phone number, in the table or in the log.
    const everything = JSON.stringify(written) + JSON.stringify(Object.values(logger).flatMap((fn) => fn.mock.calls));
    expect(withoutIds(everything)).not.toMatch(/4821|Zanzibar|gate|2025550101/);
  });

  test('a customer who is not on the route: nothing', async () => {
    await addVisit(await addCustomer('+12025550102'));
    await logTrip('trip-end', -600);
    const stranger = await addCustomer('+12025550101');
    await addVisit(stranger, { scheduled_date: '2026-12-17' });
    await addVisit(stranger, { status: 'cancelled' });

    await text(await addText(stranger, 'Is the gate open?'));
    await text(await addText(null, 'Is the gate open?', { from: '+12025550177' }));
    expect(await rows()).toEqual([]);

    await engineOff(trip('trip-end', -5, 'trip-2'));
    expect(await rows()).toMatchObject([{ kind: 'parked', outcome: 'nothing_to_say', items: [] }]);
  });

  test('engine on: nothing until the trip-end, which then carries the text once', async () => {
    const customer = await addCustomer('+12025550101');
    await addVisit(customer);
    await logTrip('trip-end', -900, 'trip-0');
    await logTrip('trip-start', -300, 'trip-1');
    const sid = await addText(customer, 'The dog is outside');

    await text(sid);
    expect(await rows()).toEqual([]);

    const payload = await logTrip('trip-end', -5, 'trip-1', -1);
    await engineOff(payload);
    // The same trip-end again, even with a different body, is one row.
    await engineOff({ ...payload, extra: true });
    expect(await rows()).toMatchObject([
      { kind: 'parked', trigger_ref: 'trip-1', outcome: 'dry_run', items: [{ id: `text:${sid}`, code: 'pet' }] },
    ]);

    // Heard once: the next engine off does not repeat it.
    await engineOff(trip('trip-end', -3, 'trip-2'));
    expect((await rows()).find((row) => row.trigger_ref === 'trip-2')).toMatchObject({ outcome: 'nothing_to_say', items: [] });
  });

  test('a late trip-start wins over an earlier trip-end that reached us after it', async () => {
    const customer = await addCustomer('+12025550101');
    await addVisit(customer);
    await logTrip('trip-start', -100, 'trip-2', -90);
    await logTrip('trip-end', -400, 'trip-1', -30);
    await text(await addText(customer, 'The gate is open'));
    expect(await rows()).toEqual([]);
  });

  test('no engine event, or one older than 12 hours, is unknown: silent', async () => {
    const customer = await addCustomer('+12025550101');
    await addVisit(customer);
    await text(await addText(customer, 'The gate is open'));
    await logTrip('trip-end', -13 * 3600, 'trip-1', -60);
    await text(await addText(customer, 'The gate is still open'));
    expect(await rows()).toMatchObject([{ outcome: 'no_engine_state', items: [] }, { outcome: 'no_engine_state', items: [] }]);
  });

  test('the truck and the visit belong to different technicians: other_tech', async () => {
    const other = await addTech(null);
    const customer = await addCustomer('+12025550101');
    await addVisit(customer, { technician_id: other.id });
    const sid = await addText(customer, 'The gate is open');
    await text(sid);
    await engineOff(await logTrip('trip-end', -5));
    const written = await rows();
    expect(written.find((row) => row.kind === 'text')).toMatchObject({ technician_id: other.id, outcome: 'other_tech', items: [] });
    expect(written.find((row) => row.kind === 'parked')).toMatchObject({ technician_id: tech.id, outcome: 'other_tech', items: [] });
  });

  test.each(['ok', 'Thanks!', '👍', 'Liked “See you at 9”', 'Reacted ❓ to “Is the gate open?”', ''])('"%s" is never spoken', async (body) => {
    const customer = await addCustomer('+12025550101');
    await addVisit(customer);
    await logTrip('trip-end', -600);
    await text(await addText(customer, body));
    expect(await rows()).toEqual([]);
    await engineOff(trip('trip-end', -5, 'trip-2'));
    expect(await rows()).toMatchObject([{ outcome: 'nothing_to_say', items: [] }]);
  });

  test('a text he already read, and a picker answer another flow consumed, are skipped', async () => {
    const customer = await addCustomer('+12025550101');
    await addVisit(customer);
    await logTrip('trip-end', -600);
    await text(await addText(customer, 'The gate is open', { read: true }));
    await text(await addText(customer, '1', { type: 'reschedule_reply' }));
    expect(await rows()).toEqual([]);
  });

  test('engine off: this stop first, then the rest of the route', async () => {
    const elsewhere = await addCustomer('+12025550102');
    const here = await addCustomer('+12025550101');
    await addVisit(elsewhere);
    const visit = await addVisit(here, { arrived_at: at(-20) });
    const first = await addText(elsewhere, 'Did my invoice go out?', { seconds: -500, from: '+12025550102' });
    const second = await addText(here, '', { seconds: -100, metadata: { media: [{ url: 'x' }] } });
    await engineOff(await logTrip('trip-end', -5));
    expect(await rows()).toMatchObject([{
      scheduled_service_id: visit, outcome: 'dry_run', items: [{ id: `text:${second}`, code: 'photo' }, { id: `text:${first}`, code: 'bill' }],
    }]);
  });

  test('a second phone on the account speaks for the route customer', async () => {
    const customer = await addCustomer('+12025550101', { secondary_phone: '+12025550155' });
    const visit = await addVisit(customer);
    await logTrip('trip-end', -600);
    const sid = await addText(null, 'We are locked out', { from: '+12025550155' });
    await text(sid);
    expect(await rows()).toMatchObject([{ scheduled_service_id: visit, items: [{ id: `text:${sid}`, code: 'way_in' }] }]);
  });

  test('a one-off site contact whose phone another customer also saved is nobody on the route', async () => {
    await addVisit(await addCustomer('+12025550101', { secondary_phone: '+12025550155' }));
    await logTrip('trip-end', -600);
    for (const marker of ['standalone_contact', 'onsite_contact']) {
      await text(await addText(null, 'We are locked out', { from: '+12025550155', metadata: { [marker]: true } }));
    }
    expect(await rows()).toEqual([]);
    await engineOff(trip('trip-end', -5, 'trip-2'));
    expect(await rows()).toMatchObject([{ outcome: 'nothing_to_say', items: [] }]);
  });

  test('a text and an engine off deciding at the same moment announce it once', async () => {
    // Committed rows on separate connections: one rolled-back transaction cannot race itself.
    await trx.rollback();
    trx = database;
    mockPg = database;
    let customer;
    let holder;
    try {
      tech = await addTech(IMEI);
      customer = await addCustomer('+12025550101');
      await addVisit(customer);
      await logTrip('trip-end', -5);
      const sid = await addText(customer, 'The gate is open');
      const lock = `spoken-alerts:${tech.id}`;
      holder = await database.transaction();
      await holder.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [lock]);
      const both = Promise.all([text(sid), engineOff(trip('trip-end', -5))]);
      const waiting = async () => (await database.raw(
        `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objsubid = 1
          AND ((classid::bigint << 32) | objid::bigint) = hashtextextended(?, 0)`, [lock])).rows[0].n;
      let seen = 0;
      for (let i = 0; i < 100 && seen < 2; i += 1) {
        seen = await waiting();
        if (seen < 2) await new Promise((resolve) => { setTimeout(resolve, 50); });
      }
      await holder.commit();
      await both;
      expect(seen).toBe(2);
      const said = (await rows().where({ technician_id: tech.id })).filter((row) => row.outcome === 'dry_run');
      expect(said).toHaveLength(1);
      expect(said[0].items).toEqual([{ id: `text:${sid}`, code: 'way_in' }]);
    } finally {
      if (holder && !holder.isCompleted()) await holder.rollback();
      await database('spoken_alerts').where({ technician_id: tech.id }).delete();
      await database('bouncie_webhook_log').where({ vehicle_imei: IMEI }).delete();
      if (customer) {
        await database('sms_log').where({ customer_id: customer }).delete();
        await database('scheduled_services').where({ customer_id: customer }).delete();
        await database('customers').where({ id: customer }).delete();
      }
      await database('technicians').where({ id: tech.id }).delete();
      trx = await database.transaction();
    }
  });

  test('over 90 seconds after the trip-end, or already driving again: expired, and the text is said at the next stop', async () => {
    const customer = await addCustomer('+12025550101');
    await addVisit(customer);
    const sid = await addText(customer, 'The gate is open');
    await engineOff(await logTrip('trip-end', -91, 'trip-1'));
    const quick = await logTrip('trip-end', -40, 'trip-2');
    await logTrip('trip-start', -10, 'trip-3');
    await engineOff(quick);
    await engineOff(await logTrip('trip-end', -2, 'trip-3', 0));
    const outcome = Object.fromEntries((await rows()).map((row) => [row.trigger_ref, row.outcome]));
    expect(outcome).toEqual({ 'trip-1': 'expired', 'trip-2': 'expired', 'trip-3': 'dry_run' });
    expect((await rows()).find((row) => row.trigger_ref === 'trip-3').items).toEqual([{ id: `text:${sid}`, code: 'way_in' }]);
  });

  test('a missed call from a route customer: now when parked, at the next engine off when driving, once', async () => {
    const customer = await addCustomer('+12025550101');
    const visit = await addVisit(customer);
    await logTrip('trip-start', -900);
    await logTrip('trip-end', -600);
    const first = await addMissedCall(customer);
    await missed(first);
    await missed(first);
    expect(await rows()).toMatchObject([{
      kind: 'call', trigger_ref: first, scheduled_service_id: visit, outcome: 'dry_run', items: [{ id: `call:${first}`, code: 'missed' }],
    }]);

    await logTrip('trip-start', -200, 'trip-2');
    const second = await addMissedCall(customer, { seconds: -350 });
    await missed(second);
    expect(await rows()).toHaveLength(1);
    await engineOff(await logTrip('trip-end', -5, 'trip-2', -1));
    expect(ids(await byTrip('trip-2'))).toEqual([`call:${second}`]);
  });

  test('a missed call stays silent off the route, once read or closed, and when somebody has called back', async () => {
    const customer = await addCustomer('+12025550101');
    await addVisit(customer);
    await logTrip('trip-end', -600);
    const stranger = await addMissedCall(await addCustomer('+12025550102'), { phone: '+12025550102' });
    const read = await addMissedCall(customer, { bell: { read_at: at(-50) } });
    const done = await addMissedCall(customer, { bell: { done_at: at(-50) } });
    for (const id of [stranger, read, done]) await missed(id);
    expect(await rows()).toEqual([]);
    await engineOff(trip('trip-end', -20, 'trip-1'));
    expect(await rows()).toMatchObject([{ outcome: 'nothing_to_say', items: [] }]);

    const calledBack = await addMissedCall(customer);
    await trx('call_log').insert({
      customer_id: customer, direction: 'outbound', from_phone: '+12025550199', to_phone: '+12025550101', status: 'completed',
      bridged_at: at(-100), created_at: at(-110), metadata: JSON.stringify({ customer_leg: { status: 'completed', duration_seconds: '42' } }),
    });
    await missed(calledBack);
    expect(await rows()).toHaveLength(1);
    await engineOff(trip('trip-end', -5, 'trip-2'));
    expect(await byTrip('trip-2')).toMatchObject({ outcome: 'nothing_to_say', items: [] });
  });

  test('house facts: on arrival only, at most 3, once per visit, and no word or code in the row or the log', async () => {
    openVisitPromises.mockResolvedValue([{ description: `Look at the ${SECRET} shed` }]);
    const customer = await addCustomer('+12025550101');
    await addPrefs(customer, {
      pet_details: `Two dogs, ${SECRET}`, access_notes: 'Side gate on the left. The gate code is 4821', parking_notes: 'Park on the street', property_gate_code: '4821',
    });
    await trx('home_notes').insert({ customer_id: customer, body: 'Beehive by the shed', updated_by_type: 'admin' });
    const visit = await addVisit(customer);
    await engineOff(await logTrip('trip-end', -80, 'trip-0'));
    expect(await byTrip('trip-0')).toMatchObject({ outcome: 'nothing_to_say', items: [] });

    await trx('scheduled_services').where({ id: visit }).update({ arrived_at: at(-20) });
    await engineOff(await logTrip('trip-end', -5, 'trip-1'));
    expect(await byTrip('trip-1')).toMatchObject({
      scheduled_service_id: visit, outcome: 'dry_run', dropped: 0,
      items: ['pet', 'way_in', 'parking'].map((code) => ({ id: `house:${code}:${customer}`, code })),
    });
    // He moves the truck on the same visit.
    await engineOff(await logTrip('trip-end', -2, 'trip-2'));
    expect(await byTrip('trip-2')).toMatchObject({ outcome: 'nothing_to_say', items: [] });
    expect(withoutIds(JSON.stringify(await rows()) + logged())).not.toMatch(/4821|Zanzibar|dogs|gate on|street|Beehive/i);
  });

  test('house facts: the promise and the house note fill the room that is left', async () => {
    openVisitPromises.mockResolvedValue([{ description: 'Treat the shed' }, { description: 'Bring a ladder' }]);
    const customer = await addCustomer('+12025550101');
    await trx('home_notes').insert({ customer_id: customer, body: 'Beehive by the shed', updated_by_type: 'admin' });
    await addVisit(customer, { arrived_at: at(-20) });
    await engineOff(await logTrip('trip-end', -5));
    expect(ids(await byTrip('trip-1'))).toEqual([`house:promise:${customer}`, `house:house_note:${customer}`]);
  });

  test('the open report of an earlier stop is said once, at another stop, and never for the house where he stands', async () => {
    const before = await addCustomer('+12025550102');
    const here = await addCustomer('+12025550101');
    const open = await addVisit(before, { arrived_at: at(-3000) });
    const [done, notReached] = [await addCustomer('+12025550103'), await addCustomer('+12025550104')];
    await addVisit(done, { arrived_at: at(-6000), status: 'completed' });
    await addVisit(notReached);
    // Two services at this house: the other one is no earlier report.
    await addVisit(here, { arrived_at: at(-21) });
    const visit = await addVisit(here, { arrived_at: at(-20) });
    // An engine off that is no arrival at a visit names no report.
    await engineOff(await logTrip('trip-end', -1000, 'gas', -998), at(-990));
    expect(await byTrip('gas')).toMatchObject({ outcome: 'nothing_to_say', items: [] });

    await engineOff(await logTrip('trip-end', -5));
    expect(await byTrip('trip-1')).toMatchObject({ scheduled_service_id: visit, items: [{ id: `report:${open}`, code: 'open' }] });
    await engineOff(await logTrip('trip-end', -2, 'trip-2'));
    expect(await byTrip('trip-2')).toMatchObject({ outcome: 'nothing_to_say', items: [] });
  });

  test("another technician's visit: no house fact and no report", async () => {
    const other = await addTech(null);
    const customer = await addCustomer('+12025550101');
    await addPrefs(customer, { pet_details: 'Two dogs' });
    await addVisit(customer, { technician_id: other.id, arrived_at: at(-20) });
    await addVisit(await addCustomer('+12025550102'), { technician_id: other.id, arrived_at: at(-3000) });
    await engineOff(await logTrip('trip-end', -5));
    expect(await rows()).toMatchObject([{ technician_id: tech.id, outcome: 'other_tech', items: [] }]);
  });

  test('one message: texts, missed calls, this house, the open report; over 50 words the end is left out and stays unheard', async () => {
    const long = Array.from({ length: 20 }, () => 'dog').join(' ');
    const before = await addCustomer('+12025550102');
    const here = await addCustomer('+12025550101');
    await addPrefs(here, { pet_details: long, access_notes: 'Side gate on the left' });
    const report = `report:${await addVisit(before, { arrived_at: at(-3000) })}`;
    await addVisit(here, { arrived_at: at(-20) });
    const elsewhere = await addText(before, 'Did my invoice go out?', { seconds: -500, from: '+12025550102' });
    const mine = await addText(here, 'The gate is open', { seconds: -100 });
    const call = await addMissedCall(before, { phone: '+12025550102' });
    await engineOff(await logTrip('trip-end', -5));
    // 7 + 7 + 6 + 21 + 8 words, then 8 more would pass 50.
    expect(await byTrip('trip-1')).toMatchObject({ outcome: 'dry_run', dropped: 1 });
    expect(ids(await byTrip('trip-1'))).toEqual([`text:${mine}`, `text:${elsewhere}`, `call:${call}`, `house:pet:${here}`, `house:way_in:${here}`]);
    await engineOff(await logTrip('trip-end', -2, 'trip-2'));
    expect(await byTrip('trip-2')).toMatchObject({ dropped: 0, items: [{ id: report, code: 'open' }] });
  });

  test('a finished day is silent, with a house on file and an open missed call', async () => {
    const customer = await addCustomer('+12025550101');
    await addPrefs(customer, { pet_details: 'Two dogs' });
    await addVisit(customer, { status: 'completed', arrived_at: at(-20) });
    await logTrip('trip-end', -600);
    await missed(await addMissedCall(customer));
    expect(await rows()).toEqual([]);
    await engineOff(trip('trip-end', -5, 'trip-2'));
    expect(await rows()).toMatchObject([{ outcome: 'nothing_to_say', items: [] }]);
  });

  test('every visit of the day completed: silent', async () => {
    const customer = await addCustomer('+12025550101');
    await addVisit(customer, { status: 'completed' });
    await logTrip('trip-end', -600);
    await text(await addText(customer, 'The gate is open'));
    expect(await rows()).toEqual([]);
    await engineOff(trip('trip-end', -5, 'trip-2'));
    expect(await rows()).toMatchObject([{ outcome: 'nothing_to_say' }]);
  });
});

test.each([
  ['The gate code changed, and what do I owe on the bill?', 'way_in'],
  ['Did you get my payment? The dog is out', 'bill'],
  ['My cat is hiding from the ants', 'pet'],
  ['I am seeing ants here again today', 'work'],
  ['Sending a picture today', 'photo'],
  ['Will you be here at 3 pm', 'time'],
  ['I am confused', 'none'],
])('topic of "%s" is %s', (body, code) => {
  expect(spokenAlerts.topicOf(body)).toBe(code);
});
