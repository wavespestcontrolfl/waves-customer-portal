/**
 * When the evening "visits still open" reminder may go out (owner 2026-12-23), on real PostgreSQL. DB-gated: skips
 * without DATABASE_URL, runs in CI. Every row is synthetic and removed afterwards; nothing is sent.
 */
// These are the alerts as a technician gets them; tech-alerts-off*.test.js covers the switch off.
process.env.GATE_TECH_ALERTS = 'true';

const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

jest.setTimeout(60000);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/push-notifications', () => ({ staffMfaPushFilter: (q) => q, sendToAdminUser: jest.fn(async () => ({ sent: 1 })) }));

const { randomUUID } = require('node:crypto');
const { testPhone } = require('./helpers/test-phone');
const db = require('../models/db');
const PushService = require('../services/push-notifications');
const { eveningTiming } = require('../services/evening-nudge-timing');
const { runTechOpenVisitNudge } = require('../services/tech-open-visit-nudge');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');

const DAY = etDateString(new Date());
const at = (clock) => parseETDateTime(`${DAY}T${clock}`);
const STOP = { lat: 27.4, lng: -82.5 };
const HOME = { lat: 27.2, lng: -82.3 };
const ELSEWHERE = { lat: 27.3, lng: -82.45 };

describeDb('when the evening reminder may go out', () => {
  const techIds = [];
  const customerIds = [];
  const imeis = [];

  const makeTech = async (extra = {}) => {
    const tech = { id: randomUUID(), bouncie_imei: `qa-${randomUUID().slice(0, 12)}`, ...extra };
    techIds.push(tech.id);
    await db('technicians').insert({
      ...tech, name: `QA Evening ${tech.id.slice(0, 8)}`, email: `qa-evening-${tech.id.slice(0, 8)}@example.invalid`, role: 'technician',
      active: true, employment_status: 'active', field_dispatchable: true,
    });
    if (!tech.bouncie_imei) return tech;
    imeis.push(tech.bouncie_imei);
    // Its days begin at home.
    await db('mileage_log').insert([1, 2, 3].map((days) => ({
      vehicle_id: tech.bouncie_imei, trip_date: etDateString(addETDays(at('12:00'), -days)), start_lat: HOME.lat, start_lng: HOME.lng, distance_miles: 1,
    })));
    return tech;
  };
  const makeVisit = async (tech, extra = {}) => {
    const customerId = randomUUID();
    customerIds.push(customerId);
    await db('customers').insert({
      id: customerId, first_name: 'Dana', last_name: 'Placeholder', phone: testPhone(), latitude: STOP.lat, longitude: STOP.lng,
    });
    const id = randomUUID();
    await db('scheduled_services').insert({
      id, technician_id: tech.id, customer_id: customerId, scheduled_date: DAY, service_type: 'Fixture Pest', status: 'on_site',
      window_start: '14:00', arrived_at: at('14:10'), ...extra,
    });
    return id;
  };
  const log = (tech, type, clock, payload, received = clock) => db('bouncie_webhook_log').insert({
    event_type: type, vehicle_imei: tech.bouncie_imei, received_at: at(received), dedupe_key: randomUUID(), payload: JSON.stringify(payload),
  });
  const gps = ({ lat, lng }) => ({ lat, lon: lng });
  const drive = (tech, trip, clock, place, received) => log(tech, 'trip-data', clock, {
    transactionId: trip, data: [{ timestamp: at(clock).toISOString(), gps: gps(place) }],
  }, received);
  const park = (tech, trip, clock, place) => log(tech, 'trip-end', clock, {
    transactionId: trip, end: { timestamp: at(clock).toISOString(), ...(place && { gps: gps(place) }) },
  });
  const timing = (tech, clock) => eveningTiming(tech.id, at(clock));

  afterAll(async () => {
    await db('tech_notifications').whereIn('technician_id', techIds).del();
    await db('scheduled_services').whereIn('technician_id', techIds).del();
    await db('bouncie_webhook_log').whereIn('vehicle_imei', imeis).del();
    await db('mileage_log').whereIn('vehicle_id', imeis).del();
    await db('technicians').whereIn('id', techIds).del();
    await db('customers').whereIn('id', customerIds).del();
    await db.destroy();
  });

  test('driving waits; parked at home sends after 2 minutes', async () => {
    const tech = await makeTech();
    await makeVisit(tech);
    await drive(tech, 'a', '18:58', ELSEWHERE);
    expect(await timing(tech, '19:00')).toBe('wait');
    await park(tech, 'a', '19:10', HOME);
    expect(await timing(tech, '19:11')).toBe('wait');
    expect(await timing(tech, '19:12')).toBe('send');
  });

  test('parked anywhere else sends after 10 minutes, so a quick gas stop does not', async () => {
    const tech = await makeTech();
    await makeVisit(tech);
    await park(tech, 'a', '18:30', ELSEWHERE);
    expect(await timing(tech, '18:39')).toBe('wait');
    await log(tech, 'trip-start', '18:39', { transactionId: 'b', start: { timestamp: at('18:39').toISOString() } });
    expect(await timing(tech, '18:45')).toBe('wait');
    await park(tech, 'b', '18:50', ELSEWHERE);
    expect(await timing(tech, '18:59')).toBe('wait');
    expect(await timing(tech, '19:00')).toBe('send');
  });

  test('parked at the stop still marked On site is working there; at 9:30 PM the card goes alone', async () => {
    const tech = await makeTech();
    await makeVisit(tech);
    await park(tech, 'a', '18:00', STOP);
    expect(await timing(tech, '21:28')).toBe('wait');
    expect(await timing(tech, '21:30')).toBe('quiet');
  });

  test('a trip-end with no position uses the last point of the drive; with none it cannot rule out the stop', async () => {
    const known = await makeTech();
    await makeVisit(known);
    await drive(known, 'a', '18:28', HOME);
    await park(known, 'a', '18:30');
    expect(await timing(known, '18:33')).toBe('send');
    const unknown = await makeTech();
    await makeVisit(unknown);
    await park(unknown, 'a', '18:30');
    expect(await timing(unknown, '20:00')).toBe('wait');
  });

  test('a late batch of the ended trip is not a new drive', async () => {
    const tech = await makeTech();
    await makeVisit(tech);
    await park(tech, 'a', '18:30', HOME);
    await drive(tech, 'a', '18:31', HOME, '18:40');
    await drive(tech, 'z', '18:20', ELSEWHERE, '18:41');
    expect(await timing(tech, '18:42')).toBe('send');
  });

  test.each(['confirmed', 'en_route'])('a %s stop is still ahead until its 2-hour arrival window ends, even one that starts later', async (status) => {
    const tech = await makeTech();
    await makeVisit(tech);
    await makeVisit(tech, { status, window_start: '18:30', arrived_at: null });
    await park(tech, 'a', '17:30', HOME);
    expect(await timing(tech, '18:10')).toBe('wait');
    expect(await timing(tech, '20:28')).toBe('wait');
    expect(await timing(tech, '20:30')).toBe('send');
  });

  test.each([
    ['no tracker', { bouncie_imei: null }, async () => {}],
    ['a tracker with nothing today', {}, async () => {}],
    ['a tracker given to them today', { bouncie_imei_changed_at: at('12:00') }, (tech) => drive(tech, 'a', '18:58', ELSEWHERE)],
    ['a drive that went silent over 30 minutes ago', {}, (tech) => drive(tech, 'a', '18:00', ELSEWHERE)],
  ])('%s: sends at 7 PM', async (_, extra, events) => {
    const tech = await makeTech(extra);
    await makeVisit(tech);
    await events(tech);
    expect(await timing(tech, '18:58')).toBe('wait');
    expect(await timing(tech, '19:00')).toBe('send');
  });

  test('30 minutes of quiet after "Finish Dana P.?"', async () => {
    const tech = await makeTech();
    await makeVisit(tech);
    await park(tech, 'a', '18:30', HOME);
    await db('tech_notifications').insert({
      technician_id: tech.id, type: 'truck_left_stop', dedupe_key: randomUUID(), message: 'Finish Dana P.?', payload: '{}', created_at: at('18:20'),
    });
    expect(await timing(tech, '18:49')).toBe('wait');
    expect(await timing(tech, '18:51')).toBe('send');
  });

  test('the whole run: nothing while driving, then one card and one push for the evening', async () => {
    const tech = await makeTech();
    await makeVisit(tech);
    const cards = () => db('tech_notifications').where({ technician_id: tech.id });
    const pushes = () => PushService.sendToAdminUser.mock.calls.filter(([id]) => id === tech.id).length;
    await drive(tech, 'a', '18:58', ELSEWHERE);
    await runTechOpenVisitNudge({ now: at('19:00') });
    expect(await cards()).toEqual([]);
    await park(tech, 'a', '19:10', HOME);
    await runTechOpenVisitNudge({ now: at('19:12') });
    await runTechOpenVisitNudge({ now: at('19:14') });
    expect(await cards()).toEqual([expect.objectContaining({ type: 'tech_open_visit_nudge', dismissed_at: null })]);
    expect(pushes()).toBe(1);
  });

  test("the owner's reminder opens a card that lists the visit with the truck's minutes", async () => {
    const TwilioService = require('../services/twilio');
    const triggers = require('../services/notification-triggers');
    const owner = jest.spyOn(TwilioService, 'isKnownOwnerPhone').mockReturnValue(true);
    const banner = jest.spyOn(triggers, 'triggerNotification').mockResolvedValue({ push: { sent: 1 } });
    try {
      const tech = await makeTech();
      await db('technicians').where({ id: tech.id }).update({ phone: '+19415550101' });
      const visit = await makeVisit(tech);
      const trip = (id, from, to, start, end) => log(tech, 'trip-data', end, { transactionId: id, data: [
        { timestamp: at(start).toISOString(), gps: gps(from) }, { timestamp: at(end).toISOString(), gps: gps(to) }] });
      await trip('a', ELSEWHERE, STOP, '13:50', '14:10');
      await trip('b', STOP, HOME, '14:35', '15:00');
      await park(tech, 'b', '15:00', HOME);
      await runTechOpenVisitNudge({ now: at('19:12') });
      expect(banner.mock.calls.filter(([, , o]) => o.onlyUserIds[0] === tech.id)).toHaveLength(1);
      // What the page the tap opens reads.
      const feed = async () => {
        const rows = await require('../services/tech-notice-scope').scopeRouteNotices(
          db('tech_notifications').where({ technician_id: tech.id }).whereNull('dismissed_at'), db, DAY);
        return require('../services/tech-notice-visits').attachCardVisits(rows, tech.id, db);
      };
      const [card] = await feed();
      expect(card.visits.map((v) => v.id)).toEqual([visit]);
      expect(card.payload.truck[visit]).toMatchObject({ minutes: 25 });
      expect(card.payload.truck[visit].shared).toBeUndefined();
      expect(card.payload.clock_out).toBeUndefined();

      // Another visit of the same customer whose time is read from this day, though it is dated earlier: shared.
      const { customer_id: customer } = await db('scheduled_services').where({ id: visit }).first('customer_id');
      const other = await makeVisit(tech);
      await db('scheduled_services').where({ id: other }).update({ customer_id: customer, status: 'completed', scheduled_date: '2026-11-01', arrived_at: at('14:12') });
      await db('tech_notifications').where({ technician_id: tech.id }).del();
      await runTechOpenVisitNudge({ now: at('19:14') });
      expect((await feed())[0].payload.truck[visit]).toMatchObject({ minutes: 25, shared: true });
    } finally { owner.mockRestore(); banner.mockRestore(); }
  });
});
