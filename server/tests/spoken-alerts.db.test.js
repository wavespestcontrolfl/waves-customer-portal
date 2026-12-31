// These are the alerts as a technician gets them; tech-alerts-off*.test.js covers the switch off.
process.env.GATE_TECH_ALERTS = 'true';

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
  ...jest.requireActual('../services/service-report/visit-promises'), loadVisitPromises: jest.fn(),
}));

// Apple is mocked: nothing is sent.
jest.mock('../services/apns', () => ({ ...jest.requireActual('../services/apns'), send: jest.fn(async () => ({ ok: true })) }));

const knex = require('knex');
const { randomUUID } = require('crypto');
const logger = require('../services/logger');
const { loadVisitPromises } = require('../services/service-report/visit-promises');
const apns = require('../services/apns');
const spokenAlerts = require('../services/spoken-alerts');
const spokenPush = require('../services/spoken-alert-push');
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
    loadVisitPromises.mockResolvedValue({ promises: [] });
    apns.send.mockResolvedValue({ ok: true });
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
      event_type: event, vehicle_imei: IMEI, payload: JSON.stringify(payload), received_at: at(receivedSeconds), webhook_verified: true, dedupe_key: randomUUID().replace(/-/g, ''),
    });
    return payload;
  }
  const rows = () => trx('spoken_alerts').orderBy('created_at');
  const engineOff = (payload, now = NOW, point = null, verified = true) => spokenAlerts.noteEngineOff({ tech, payload, point, verified, now });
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
      expect(said[0].items).toEqual([{ id: `text:${sid}`, code: 'way_in', customer }]);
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
    expect((await rows()).find((row) => row.trigger_ref === 'trip-3').items).toEqual([{ id: `text:${sid}`, code: 'way_in', customer }]);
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

  test('a customer with two homes: at the second home only what is saved for that home, and the first home\'s open report', async () => {
    const customer = await addCustomer('+12025550101');
    await addPrefs(customer, { pet_count: 2, access_notes: 'Side gate on the left', parking_notes: 'Park on the street' });
    const [main, other, bare] = (await trx('customer_properties').insert([
      { customer_id: customer, is_primary: true, address_line1: '1 Example St', city: 'Bradenton', zip: '34202' },
      { customer_id: customer, address_line1: '9 Sample Ave', city: 'Venice', zip: '34285' },
      { customer_id: customer, address_line1: '7 Sample Ct', city: 'Venice', zip: '34285' },
    ]).returning('id')).map((row) => row.id);
    await trx('property_preference_overrides').insert({ customer_id: customer, property_id: other, overrides: JSON.stringify({ pet_count: 1 }) });
    const first = await addVisit(customer, { property_id: main, arrived_at: at(-900) });
    await engineOff(await logTrip('trip-end', -890, 'trip-1'), at(-885));
    expect(ids(await byTrip('trip-1'))).toEqual(['pet', 'way_in', 'parking'].map((code) => `house:${code}:${main}`));
    const second = await addVisit(customer, { property_id: other, arrived_at: at(-20) });
    await engineOff(await logTrip('trip-end', -5, 'trip-2'));
    expect(ids(await byTrip('trip-2'))).toEqual([`house:pet:${other}`, `report:${first}`]);
    // Nothing is saved for the third home, and a visit that names no home could be at any of them.
    await trx('scheduled_services').whereIn('id', [first, second]).update({ status: 'completed' });
    for (const [trip, home] of [['trip-3', bare], ['trip-4', null]]) {
      const visit = await addVisit(customer, { property_id: home, arrived_at: at(-20) });
      await engineOff(await logTrip('trip-end', -5, trip));
      expect(await byTrip(trip)).toMatchObject({ outcome: 'nothing_to_say', items: [] });
      await trx('scheduled_services').where({ id: visit }).update({ status: 'completed' });
    }
  });

  test('house facts: on arrival only, at most 3, once per visit, and no word or code in the row or the log', async () => {
    loadVisitPromises.mockResolvedValue({ promises: [{ description: `Look at the ${SECRET} shed` }] });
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
    loadVisitPromises.mockResolvedValue({ promises: [{ description: 'Treat the shed' }, { description: 'Bring a ladder' }] });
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

  describe('speech on', () => {
    const HOUSE = { lat: 27.4, lng: -82.4 };
    const NEAR = { lat: 27.4005, lng: -82.4, position_source: 'last_location', last_location_gap_s: 8 };
    async function addPhone({ data = {}, signedInFor = 3600 } = {}) {
      await trx('technicians').where({ id: tech.id }).update({ role: 'technician', active: true });
      const { auth_token_version: version } = await trx('technicians').where({ id: tech.id }).first('auth_token_version');
      await trx('push_subscriptions').insert({
        admin_user_id: tech.id, role: 'technician', platform: 'ios', device_token: randomUUID().replace(/-/g, '').repeat(2), active: true, staff_token_version: version,
        subscription_data: JSON.stringify({ topic: apns.STAFF_APP_BUNDLE_ID, environment: 'production', speaks: true, session_jti: randomUUID(), session_exp: Math.floor(Date.now() / 1000) + signedInFor, ...data }),
      });
    }
    const pushes = () => apns.send.mock.calls.map(([, notification]) => notification);
    const receipt = (id, outcome, heard = [], extra = {}) => spokenPush.saveReceipts(tech.id, [{ id, outcome, heard, seconds: 2, appStarted: false, ...extra }]);

    test('off by default, a phone that cannot speak, and a sign-in that ended: a dry run and no push', async () => {
      const customer = await addCustomer('+12025550101');
      await addVisit(customer);
      await logTrip('trip-end', -600);
      await addPhone();
      await text(await addText(customer, 'The gate is open'));
      await spokenPush.setOn(tech.id, false);
      await text(await addText(customer, 'The gate is still open'));
      await spokenPush.setOn(tech.id, true);
      await trx('push_subscriptions').where({ admin_user_id: tech.id }).delete();
      await addPhone({ data: { speaks: undefined } });
      await addPhone({ signedInFor: -60 });
      await text(await addText(customer, 'The gate is open now'));
      expect((await rows()).map((row) => row.outcome)).toEqual(['dry_run', 'dry_run', 'dry_run']);
      expect(apns.send).not.toHaveBeenCalled();
    });

    test('every alert turned off on the settings page stops the spoken ones too, and turning them on again brings them back', async () => {
      const customer = await addCustomer('+12025550101');
      await addVisit(customer);
      await logTrip('trip-end', -600);
      await addPhone();
      await spokenPush.setOn(tech.id, true);
      await trx('notification_preferences').insert({ admin_user_id: tech.id, trigger_key: 'all', push_enabled: false, bell_enabled: true, sound_enabled: false, level: 'off' });
      await text(await addText(customer, 'The gate is open'));
      expect(apns.send).not.toHaveBeenCalled();
      await trx('notification_preferences').where({ admin_user_id: tech.id, trigger_key: 'all' }).del();
      await text(await addText(customer, 'The gate is still open'));
      expect(apns.send).toHaveBeenCalledTimes(1);
    });

    test('technician alerts off: nothing is spoken, and his own switch stays as he set it', async () => {
      const customer = await addCustomer('+12025550101');
      await addVisit(customer);
      await logTrip('trip-end', -600);
      await addPhone();
      await spokenPush.setOn(tech.id, true);
      delete process.env.GATE_TECH_ALERTS;
      try {
        await text(await addText(customer, 'The gate is open'));
        expect(apns.send).not.toHaveBeenCalled();
        expect(await spokenPush.speechSettings(tech.id)).toMatchObject({ on: true });
      } finally {
        process.env.GATE_TECH_ALERTS = 'true';
      }
    });

    test('its own quiet push: the sentences in speak, only counts on the screen, no word in the row or the log', async () => {
      const customer = await addCustomer('+12025550101');
      await addPrefs(customer, { pet_count: 2 });
      const visit = await addVisit(customer, { arrived_at: at(-20), ...HOUSE });
      await addPhone();
      await spokenPush.setOn(tech.id, true);
      const sids = [await addText(customer, 'Hello, are you close?', { seconds: -300 }), await addText(customer, 'The gate is open', { seconds: -200 })];
      await engineOff(await logTrip('trip-end', -5), NOW, NEAR);

      const [row] = await rows();
      expect(row).toMatchObject({ outcome: 'sent', sent_at: NOW, scheduled_service_id: visit });
      expect(pushes()).toEqual([{
        title: 'Waves', body: '2 texts, 1 house note', url: '/admin/dispatch?tab=schedule&notices=1', tag: 'waves-spoken', silent: true, expiresAt: at(85).toISOString(),
        speak: {
          v: 1, id: row.id, sentAt: NOW.getTime(), exp: at(85).getTime() / 1000, atStop: true, offAt: at(-5).getTime() / 1000,
          items: [
            { ids: sids.map((sid) => `text:${sid}`), say: `${SECRET} sent 2 texts. The last is about the gate.`,
              more: `${SECRET} wrote: Hello, are you close? Next text: The gate is open` },
            { ids: [`house:pet:${customer}`], say: 'Pets: 2 pets.' },
          ],
        },
      }]);
      expect(withoutIds(JSON.stringify(row) + logged())).not.toMatch(/4821|Zanzibar|gate|pets/i);
    });

    test('a later text at a stop is no stop signal: the phone asks its own sensor', async () => {
      const customer = await addCustomer('+12025550101', { secondary_phone: '+12025550155' });
      await addVisit(customer, { arrived_at: at(-700) });
      await logTrip('trip-end', -600);
      await addPhone();
      await spokenPush.setOn(tech.id, true);
      await text(await addText(null, 'We are locked out', { from: '+12025550155' }));
      const [{ speak }] = pushes();
      expect(speak).toMatchObject({ atStop: false, exp: at(30).getTime() / 1000, items: [{ say: `Someone at ${SECRET}'s home texted about getting in.` }] });
      expect(speak).not.toHaveProperty('offAt');
    });

    test('gone on from an open visit within ten minutes: no stop signal and nothing about the house he left', async () => {
      const customer = await addCustomer('+12025550101');
      await addPrefs(customer, { pet_count: 2 });
      await addVisit(customer, { arrived_at: at(-300), ...HOUSE });
      await addPhone();
      await spokenPush.setOn(tech.id, true);
      await addText(customer, 'The gate is open');
      await engineOff(await logTrip('trip-end', -5), NOW, { lat: 27.41, lng: -82.4 });
      expect(pushes()).toMatchObject([{ body: '1 text', speak: { atStop: false } }]);
      expect(await rows()).toMatchObject([{ scheduled_service_id: null }]);
    });

    test('an older position is no stop signal', async () => {
      const customer = await addCustomer('+12025550101');
      await addPrefs(customer, { pet_count: 2 });
      await addVisit(customer, { arrived_at: at(-20), ...HOUSE });
      await addPhone();
      await spokenPush.setOn(tech.id, true);
      await engineOff(await logTrip('trip-end', -5), NOW, { ...NEAR, last_location_gap_s: 31 });
      expect(pushes()).toMatchObject([{ speak: { atStop: false } }]);
    });

    test('a truck event nobody proved is written down and never sent', async () => {
      const customer = await addCustomer('+12025550101');
      await addVisit(customer);
      await addPhone();
      await spokenPush.setOn(tech.id, true);
      await trx('bouncie_webhook_log').where({ vehicle_imei: IMEI }).delete();
      const payload = await logTrip('trip-end', -5);
      await trx('bouncie_webhook_log').where({ vehicle_imei: IMEI }).update({ webhook_verified: false });
      await text(await addText(customer, 'The gate is open'));
      await addText(customer, 'The dog is out');
      await engineOff(payload, NOW, NEAR, false);
      expect((await rows()).map((row) => row.outcome)).toEqual(['dry_run', 'dry_run']);
      expect(apns.send).not.toHaveBeenCalled();
    });

    test('card, account and sign-in details: the topic is said, the words go nowhere, now or at the next engine off', async () => {
      const customer = await addCustomer('+12025550101');
      await addVisit(customer);
      await logTrip('trip-end', -600);
      await addPhone();
      await spokenPush.setOn(tech.id, true);
      await text(await addText(customer, 'To pay, the portal password: bluebird'));
      await addText(customer, 'My login code is 552211', { seconds: -50 });
      // One card number in two texts: neither reads as a card alone.
      await addText(customer, '4111 1111', { seconds: -40 });
      await addText(customer, '1111 1111', { seconds: -30 });
      await engineOff(await logTrip('trip-end', -5, 'trip-2'));
      expect(pushes()).toHaveLength(2);
      expect(pushes()[0].speak.items).toEqual([{ ids: [expect.any(String)], say: `${SECRET} texted about a bill or a price.` }]);
      expect(pushes()[1].speak.items).toEqual([{ ids: expect.any(Array), say: `${SECRET} sent 3 texts. Read them on your phone.` }]);
      expect(withoutIds(JSON.stringify(pushes()))).not.toMatch(/bluebird|552211|4111|1111 1111/);
    });

    test('a gate or door code is never read out, also for the house where he stands: the topic only', async () => {
      const customer = await addCustomer('+12025550101');
      await addVisit(customer, { arrived_at: at(-20), ...HOUSE });
      await addPrefs(customer, { property_gate_code: 'Blue7' });
      await addPhone();
      await spokenPush.setOn(tech.id, true);
      for (const [i, body] of ['The gate code is 4821', 'gate is Blue7', '4821#', 'garage pin nine two'].entries()) await addText(customer, body, { seconds: -90 + i });
      await addText(customer, 'The gate is open', { seconds: -10 });
      await engineOff(await logTrip('trip-end', -5));
      const said = pushes()[0].speak.items;
      expect(said.map((item) => item.ids.length)).toEqual([4, 1]);
      expect(said[0].more).toBeUndefined();
      expect(said[1]).toMatchObject({ say: `${SECRET} texted about the gate.`, more: `${SECRET} wrote: The gate is open` });
      expect(withoutIds(JSON.stringify(pushes()))).not.toMatch(/4821|Blue7|nine two/);
    });

    test.each([
      ['moved to somebody else', (visit, other) => trx('scheduled_services').where({ id: visit }).update({ technician_id: other.id })],
      ['left behind, the truck drives again', () => logTrip('trip-start', -2, 'trip-9')],
      ['cancelled', (visit) => trx('scheduled_services').where({ id: visit }).update({ status: 'cancelled' })],
      ['the last of the day, and it was completed', (visit) => trx('scheduled_services').where({ id: visit }).update({ status: 'completed' })],
      ['left for another stop', () => logTrip('trip-end', -3, 'trip-newer')],
      ['given another truck', () => trx('technicians').where({ id: tech.id }).update({ bouncie_imei: 'IMEI-new' })],
      ['waiting too long', () => jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 90000)],
    ])('the visit was %s between the decision and the send: nothing goes out, and the row says so', async (_, change) => {
      const customer = await addCustomer('+12025550101');
      const visit = await addVisit(customer);
      const other = await addTech('IMEI-other');
      await addPhone();
      await spokenPush.setOn(tech.id, true);
      await addText(customer, 'The gate is open');
      const real = spokenPush.sendSpoken;
      const send = jest.spyOn(spokenPush, 'sendSpoken');
      send.mockImplementation(async (...args) => { await change(visit, other); return real(...args); });
      try { await engineOff(await logTrip('trip-end', -5)); } finally { send.mockRestore(); if (jest.isMockFunction(Date.now)) Date.now.mockRestore(); }
      expect(apns.send).not.toHaveBeenCalled();
      expect(await rows()).toMatchObject([{ outcome: 'not_sent', sent_at: null }]);
      expect((await spokenPush.speechSettings(tech.id)).today).toEqual([]);
    });

    test.each([
      ['he signs out', () => trx('push_subscriptions').update({ active: false })],
      ['the phones cannot be read', () => { throw new Error('down'); }],
    ])('%s while the visits are read again: nothing goes out, and the text is said another time', async (_, change) => {
      const customer = await addCustomer('+12025550101');
      await addVisit(customer);
      await addPhone();
      await spokenPush.setOn(tech.id, true);
      await addText(customer, 'The gate is open');
      const real = spokenPush.sendSpoken;
      const send = jest.spyOn(spokenPush, 'sendSpoken');
      send.mockImplementation((id, message) => real(id, { ...message, isStillTrue: async () => { const ok = await message.isStillTrue(); await change(); return ok; } }));
      try { await engineOff(await logTrip('trip-end', -5)); } finally { send.mockRestore(); }
      expect(apns.send).not.toHaveBeenCalled();
      expect(await rows()).toMatchObject([{ outcome: 'not_sent', sent_at: null }]);
    });

    test.each([
      ['moved to somebody else', (other) => ({ technician_id: other.id })],
      ['is no longer arrived at', () => ({ arrived_at: null })],
      ['is now their other home', async (_, customer) => ({ property_id: (await trx('customer_properties').insert({ customer_id: customer }).returning('id'))[0].id })],
    ])('the house he stands at %s before the send: his other visit of that customer does not carry its notes', async (_, change) => {
      const customer = await addCustomer('+12025550101');
      await addPrefs(customer, { pet_count: 2 });
      await addVisit(customer, { status: 'completed' });
      const visit = await addVisit(customer, { arrived_at: at(-20), ...HOUSE });
      const other = await addTech('IMEI-other');
      await addPhone();
      await spokenPush.setOn(tech.id, true);
      const real = spokenPush.sendSpoken;
      const send = jest.spyOn(spokenPush, 'sendSpoken');
      send.mockImplementation(async (...args) => {
        await trx('scheduled_services').where({ id: visit }).update(await change(other, customer));
        return real(...args);
      });
      try { await engineOff(await logTrip('trip-end', -5)); } finally { send.mockRestore(); }
      expect(await rows()).toMatchObject([{ outcome: 'not_sent' }]);
      expect(apns.send).not.toHaveBeenCalled();
    });

    test.each([
      ['on the profile', () => ({}), { property_gate_code: 'Blue7' }],
      ['on the customer', () => ({ gate_code: 'Blue7' }), {}],
      ['for another home of theirs', () => ({}), {}, { property_gate_code: 'Blue7' }],
    ])('a code on file %s, inside a house note and a text: neither is sent', async (_, extra, prefs, overrides = null) => {
      const customer = await addCustomer('+12025550101', extra());
      await addPrefs(customer, { pet_count: 2, parking_notes: 'Use Blue7 at the side', ...prefs });
      if (overrides) {
        const [, home] = await trx('customer_properties').insert([{ customer_id: customer, is_primary: true }, { customer_id: customer }]).returning('id');
        await trx('property_preference_overrides').insert({ customer_id: customer, property_id: home.id, overrides: JSON.stringify(overrides) });
        await trx('customer_properties').where({ id: home.id }).update({ active: false });
      }
      const sid = await addText(customer, 'Blue7 is for the side');
      await addVisit(customer, { arrived_at: at(-20), ...HOUSE });
      await addPhone();
      await spokenPush.setOn(tech.id, true);
      await engineOff(await logTrip('trip-end', -5));
      const { items } = pushes()[0].speak;
      expect(items.map((item) => item.ids[0].split(':')[0])).toEqual(['text', 'house']);
      expect(items[0].ids).toEqual([`text:${sid}`]);
      expect(items[1].say).toBe('Pets: 2 pets.');
      expect(JSON.stringify(apns.send.mock.calls)).not.toContain('Blue7');
    });

    test('a text at a proven stop, then a newer word nobody proved: nothing goes out', async () => {
      const customer = await addCustomer('+12025550101');
      await addVisit(customer);
      await logTrip('trip-end', -600);
      await addPhone();
      await spokenPush.setOn(tech.id, true);
      const real = spokenPush.sendSpoken;
      const send = jest.spyOn(spokenPush, 'sendSpoken');
      send.mockImplementation(async (...args) => {
        await logTrip('trip-end', -2, 'trip-unproven');
        await trx('bouncie_webhook_log').whereRaw("payload->>'transactionId' = 'trip-unproven'").update({ webhook_verified: false });
        return real(...args);
      });
      try { await text(await addText(customer, 'The gate is open', { seconds: -5 })); } finally { send.mockRestore(); }
      expect(await rows()).toMatchObject([{ outcome: 'not_sent', sent_at: null }]);
      expect(apns.send).not.toHaveBeenCalled();
    });

    test('a text that reached us late runs out 90 seconds after it came in; too old, it waits for the next engine off', async () => {
      const customer = await addCustomer('+12025550101');
      await addVisit(customer);
      await logTrip('trip-end', -600);
      await addPhone();
      await spokenPush.setOn(tech.id, true);
      await text(await addText(customer, 'The gate is open', { seconds: -70 }));
      expect(pushes()).toMatchObject([{ speak: { exp: at(20).getTime() / 1000 } }]);
      const old = await addText(customer, 'The dog is out', { seconds: -91 });
      await text(old);
      expect(pushes()).toHaveLength(1);
      expect((await rows()).find((row) => row.trigger_ref === old)).toMatchObject({ outcome: 'expired', sent_at: null });
      await engineOff(await logTrip('trip-end', -5, 'trip-2'));
      expect(pushes()[1].speak.items[0].ids).toEqual([`text:${old}`]);
    });

    test('a truck clock ahead of ours: a little counts as now, more is no engine state', async () => {
      const customer = await addCustomer('+12025550101');
      await addVisit(customer);
      await addPhone();
      await spokenPush.setOn(tech.id, true);
      await addText(customer, 'The gate is open');
      await engineOff(trip('trip-end', 300, 'trip-ahead'));
      expect(await rows()).toMatchObject([{ outcome: 'no_engine_state' }]);
      // Nor does the log's copy of it let a new text speak.
      await logTrip('trip-start', -600);
      await logTrip('trip-end', 300, 'trip-ahead', -1);
      await text(await addText(customer, 'The dog is out', { seconds: -5 }));
      expect(apns.send).not.toHaveBeenCalled();
      await trx('bouncie_webhook_log').where({ vehicle_imei: IMEI }).delete();
      await engineOff(trip('trip-end', 30, 'trip-2'));
      expect(pushes()).toMatchObject([{ speak: { offAt: NOW.getTime() / 1000, exp: NOW.getTime() / 1000 + 90 } }]);
    });

    test('a late engine off: its push runs out early, and the text is said again right after that', async () => {
      const customer = await addCustomer('+12025550101');
      await addVisit(customer);
      await addPhone();
      await spokenPush.setOn(tech.id, true);
      await addText(customer, 'The gate is open', { seconds: -200 });
      await engineOff(await logTrip('trip-end', -80, 'trip-1', -1));
      expect(pushes()).toHaveLength(1);
      await engineOff(await logTrip('trip-end', 20, 'trip-2'), at(25));
      expect(pushes()).toHaveLength(2);
    });

    test('a visit on hold does not put its customer on the route', async () => {
      process.env.GATE_VISIT_HOLD = 'true';
      try {
        const held = await addCustomer('+12025550101');
        await addVisit(held, { held_at: at(-60) });
        await addVisit(await addCustomer('+12025550102'));
        await addPhone();
        await spokenPush.setOn(tech.id, true);
        await addText(held, 'The gate is open');
        await engineOff(await logTrip('trip-end', -5));
        expect(await rows()).toMatchObject([{ outcome: 'nothing_to_say' }]);
      } finally { delete process.env.GATE_VISIT_HOLD; }
    });

    test('two phones each heard a part: both parts count, and spoken stays', async () => {
      const customer = await addCustomer('+12025550101');
      await addVisit(customer);
      await addPhone();
      await spokenPush.setOn(tech.id, true);
      const [a, b] = [`text:${await addText(customer, 'The gate is open')}`, `text:${await addText(customer, 'The dog is out', { seconds: -50 })}`];
      await engineOff(await logTrip('trip-end', -5));
      const [{ id }] = await rows();
      await receipt(id, 'spoken', [a]);
      await receipt(id, 'driving', [b]);
      expect(await rows()).toMatchObject([{ outcome: 'spoken', heard: [a, b], spoken_at: at(2) }]);
    });

    test('no position for the truck: the house notes are said, but the phone asks its own sensor', async () => {
      const customer = await addCustomer('+12025550101');
      await addPrefs(customer, { pet_count: 2 });
      await addVisit(customer, { arrived_at: at(-20), ...HOUSE });
      await addPhone();
      await spokenPush.setOn(tech.id, true);
      await engineOff(await logTrip('trip-end', -5));
      expect(pushes()).toMatchObject([{ body: '1 house note', speak: { atStop: false } }]);
    });

    test('a visit with no customer, or a held slot, never matches a text from a number we do not know', async () => {
      await addVisit(await addCustomer('+12025550101'));
      await addVisit(null);
      await addVisit(null, { reservation_expires_at: at(600) });
      await addPhone();
      await spokenPush.setOn(tech.id, true);
      const stranger = await addText(null, 'My gate code is 4821', { from: '+12025550177' });
      await engineOff(await logTrip('trip-end', -5));
      await text(stranger);
      expect(await rows()).toMatchObject([{ outcome: 'nothing_to_say', items: [] }]);
      expect(apns.send).not.toHaveBeenCalled();
    });

    test('a sign-in that was ended gets nothing, by its own id or its session, nor does one without an id', async () => {
      const customer = await addCustomer('+12025550101');
      await addVisit(customer);
      await logTrip('trip-end', -600);
      const [jti, sid] = [randomUUID(), randomUUID()];
      await addPhone({ data: { session_jti: jti } });
      await addPhone({ data: { session_sid: sid } });
      await addPhone({ data: { session_jti: undefined } });
      await trx('staff_revoked_tokens').insert([jti, sid].map((id) => ({ jti: id, technician_id: tech.id, expires_at: new Date(Date.now() + 3600e3) })));
      await spokenPush.setOn(tech.id, true);
      await text(await addText(customer, 'The gate is open'));
      expect(await rows()).toMatchObject([{ outcome: 'dry_run' }]);
      expect(apns.send).not.toHaveBeenCalled();
    });

    test('signed out between the decision and the send: nothing goes out, and the text stays unheard', async () => {
      const customer = await addCustomer('+12025550101');
      await addVisit(customer);
      await addPhone();
      await spokenPush.setOn(tech.id, true);
      await trx('spoken_alerts').insert({ kind: 'text', trigger_ref: 'x', dedupe_key: 'x', technician_id: tech.id, outcome: 'sending', items: '[]', sent_at: NOW });
      const [{ id }] = await rows();
      await trx('push_subscriptions').where({ admin_user_id: tech.id }).update({ active: false });
      await spokenPush.sendSpoken(tech.id, { id, sentences: [], items: [], sentAt: NOW, validUntilMs: NOW.getTime(), atStop: false, isStillTrue: async () => true });
      expect(await rows()).toMatchObject([{ outcome: 'not_sent' }]);
      expect(apns.send).not.toHaveBeenCalled();
    });

    test('an engine off away from any arrival is not a stop', async () => {
      const customer = await addCustomer('+12025550101');
      await addVisit(customer);
      await addPhone();
      await spokenPush.setOn(tech.id, true);
      await addText(customer, 'The gate is open');
      await engineOff(await logTrip('trip-end', -5));
      expect(pushes()[0].speak.atStop).toBe(false);
    });

    test('said again at the next engine off until the phone says it was heard; on its way counts as heard', async () => {
      const customer = await addCustomer('+12025550101');
      await addVisit(customer);
      await addPhone();
      await spokenPush.setOn(tech.id, true);
      const id = `text:${await addText(customer, 'The gate is open')}`;
      const off = async (seconds, name) => { await engineOff(trip('trip-end', seconds - 5, name), at(seconds)); return byTrip(name); };
      const first = await off(0, 'trip-1');
      expect(await off(30, 'trip-2')).toMatchObject({ outcome: 'nothing_to_say' });
      await receipt(first.id, 'driving');
      const again = await off(40, 'trip-3');
      expect(ids(again)).toEqual([id]);
      expect(ids(await off(200, 'trip-4'))).toEqual([id]);
      await receipt(again.id, 'spoken', [id, 'text:SM-not-in-this-row'], { appStarted: true });
      expect(await byTrip('trip-3')).toMatchObject({ outcome: 'spoken', heard: [id], spoken_at: at(42), app_started: true });
      expect(await off(400, 'trip-5')).toMatchObject({ outcome: 'nothing_to_say' });
      expect(apns.send).toHaveBeenCalledTimes(3);
    });

    test('no receipt yet, and she texts again: the first text stays by itself, so the phone can skip it', async () => {
      const customer = await addCustomer('+12025550101');
      await addVisit(customer);
      await addPhone();
      await spokenPush.setOn(tech.id, true);
      const first = await addText(customer, 'The gate is open', { seconds: -400 });
      await engineOff(await logTrip('trip-end', -300, 'trip-1'), at(-295));
      const second = await addText(customer, 'The dog is out', { seconds: -100 });
      const third = await addText(customer, 'And the cat', { seconds: -90 });
      await engineOff(await logTrip('trip-end', -5, 'trip-2'));
      expect(pushes().map(({ speak }) => speak.items.map((item) => item.ids))).toEqual([[[`text:${first}`]], [[`text:${first}`], [`text:${second}`, `text:${third}`]]]);
    });

    test('a list of receipts the page may not count as saved is refused whole', async () => {
      const handler = require('../routes/admin-push').stack.find((layer) => layer.route?.path === '/spoken/receipts').route.stack[0].handle;
      const send = async (receipts) => {
        const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json: jest.fn() };
        await handler({ technicianId: tech.id, body: { receipts } }, res, (err) => { throw err; });
        return res.statusCode;
      };
      const unknown = { id: '00000000-0000-4000-8000-000000000000', outcome: 'spoken' };
      expect(await send(Array(50).fill(unknown))).toBe(200);
      expect(await send(Array(51).fill(unknown))).toBe(400);
      expect(await send('nonsense')).toBe(400);
    });

    test('a receipt: only for his own alert, only a known answer, and spoken is never taken back', async () => {
      const customer = await addCustomer('+12025550101');
      await addVisit(customer);
      await logTrip('trip-end', -600);
      await addPhone();
      await spokenPush.setOn(tech.id, true);
      const id = `text:${await addText(customer, 'The gate is open')}`;
      await text(id.slice(5));
      const [{ id: rowId }] = await rows();
      const other = await addTech(null);
      await spokenPush.saveReceipts(other.id, [{ id: rowId, outcome: 'spoken', heard: [id], seconds: 1 }]);
      await receipt(rowId, 'The gate is open');
      await receipt('not-an-id', 'spoken');
      await receipt([rowId], 'spoken');
      expect(await rows()).toMatchObject([{ outcome: 'sent', heard: null }]);
      await receipt(rowId, 'spoken', [id], { seconds: 9999 });
      await receipt(rowId, 'no_glasses');
      expect(await rows()).toMatchObject([{ outcome: 'spoken', heard: [id], spoken_at: null }]);
    });

    test('Apple refuses: not_sent, and the text is said at the next engine off', async () => {
      const customer = await addCustomer('+12025550101');
      await addVisit(customer);
      await logTrip('trip-end', -600);
      await addPhone();
      await spokenPush.setOn(tech.id, true);
      apns.send.mockResolvedValueOnce({ ok: false, failed: true, reason: 'x' });
      const sid = await addText(customer, 'The gate is open');
      await text(sid);
      expect(await rows()).toMatchObject([{ outcome: 'not_sent' }]);
      await engineOff(trip('trip-end', -5, 'trip-2'));
      expect(await byTrip('trip-2')).toMatchObject({ outcome: 'sent', items: [{ id: `text:${sid}` }] });
    });

    test('the settings card: his own alerts of today with names, and Not useful', async () => {
      const customer = await addCustomer('+12025550101');
      await addVisit(customer);
      await logTrip('trip-end', -600);
      await addPhone();
      await spokenPush.setOn(tech.id, true);
      await text(await addText(customer, 'The gate is open'));
      const [{ id }] = await rows();
      await spokenPush.markNotUseful(tech.id, id, true);
      expect(await spokenPush.speechSettings(tech.id)).toEqual({
        available: true, on: true,
        today: [{ id, at: NOW, outcome: 'sent', notUseful: true, items: [{ kind: 'text', code: 'way_in', name: `${SECRET} Synthetic` }] }],
      });
      // Cut in the middle: the list names only what he heard.
      const neighbor = await addCustomer('+12025550102');
      await addVisit(neighbor);
      await addText(neighbor, 'The dog is out', { from: '+12025550102' });
      const second = await addText(customer, 'Please spray the ants');
      await engineOff(await logTrip('trip-end', -5));
      const cut = (await rows()).find((row) => row.kind === 'parked');
      expect(cut.items).toHaveLength(2);
      await receipt(cut.id, 'spoken', [`text:${second}`]);
      expect((await spokenPush.speechSettings(tech.id)).today.find((alert) => alert.id === cut.id).items).toMatchObject([{ code: 'work' }]);
      const other = await addTech(null);
      expect(await spokenPush.markNotUseful(other.id, id, false)).toBe(0);
      expect(await spokenPush.speechSettings(other.id)).toEqual({ available: false, on: false, today: [] });
    });
  });

  test('two customers on the route with one first name are said in full', async () => {
    const [one, two] = [await addCustomer('+12025550101', { last_name: 'Alder' }), await addCustomer('+12025550102', { last_name: 'Birch' })];
    await addVisit(one);
    await addVisit(two);
    await trx('technicians').where({ id: tech.id }).update({ role: 'technician', active: true });
    await trx('push_subscriptions').insert({
      admin_user_id: tech.id, role: 'technician', platform: 'ios', device_token: 'a1'.repeat(32), active: true,
      staff_token_version: (await trx('technicians').where({ id: tech.id }).first('auth_token_version')).auth_token_version,
      subscription_data: JSON.stringify({ topic: apns.STAFF_APP_BUNDLE_ID, environment: 'production', speaks: true, session_jti: randomUUID(), session_exp: Math.floor(Date.now() / 1000) + 3600 }),
    });
    await spokenPush.setOn(tech.id, true);
    await addMissedCall(two, { phone: '+12025550102' });
    await engineOff(await logTrip('trip-end', -5));
    expect(apns.send.mock.calls[0][1].speak.items[0].say).toBe(`You missed a call from ${SECRET} Birch.`);
  });

  test('no report reminder while the visit is being sent, or once he answered its card for this arrival', async () => {
    const here = await addCustomer('+12025550101');
    await addVisit(here, { arrived_at: at(-20) });
    const visits = [];
    for (const phone of ['+12025550102', '+12025550103', '+12025550104']) visits.push(await addVisit(await addCustomer(phone), { arrived_at: at(-3000), status: 'on_site' }));
    const [sending, answered, waiting] = visits;
    await trx('staged_service_completions').insert({
      scheduled_service_id: sending, technician_id: tech.id, service_line: 'pest', status: 'pending', payload_json: '{}', send_after: at(60),
    });
    const card = (visit, extra) => trx('tech_notifications').insert({
      technician_id: tech.id, type: 'truck_left_stop', message: 'QA', payload: '{}', dedupe_key: `truck_left_stop:${visit}:x`, created_at: at(-2000), ...extra,
    });
    await card(answered, { dismissed_at: at(-1000) });
    await card(waiting, {});
    await engineOff(await logTrip('trip-end', -5));
    expect(ids(await byTrip('trip-1'))).toEqual([`report:${waiting}`]);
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
  ['Sending a picture today', 'about_photo'],
  ['Will you be here at 3 pm', 'time'],
  ['I am confused', 'none'],
])('topic of "%s" is %s', (body, code) => {
  expect(spokenAlerts.topicOf(body)).toBe(code);
});
