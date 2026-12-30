/**
 * "Finish Dana P.?" on real PostgreSQL (owner 2026-12-23): the truck left a visit still marked On site. DB-gated: skips
 * without DATABASE_URL, runs in CI. Every row is synthetic and removed afterwards; push is mocked, so nothing is sent.
 */
// These are the alerts as a technician gets them; tech-alerts-off*.test.js covers the switch off.
process.env.GATE_TECH_ALERTS = 'true';

const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

jest.setTimeout(60000);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
// The real sender asks beforeHandoff at each device, then what that device shows.
const mockShown = [];
jest.mock('../services/push-notifications', () => ({
  staffMfaPushFilter: (q) => q,
  sendToAdminUser: jest.fn(async (id, forUser, { beforeHandoff }) => {
    if (await beforeHandoff()) mockShown.push(forUser(id, { id: 'browser', platform: 'web' }));
  }),
}));

const { randomUUID } = require('node:crypto');
const { testPhone } = require('./helpers/test-phone');
const db = require('../models/db');
const logger = require('../services/logger');
const PushService = require('../services/push-notifications');
const { noteTruckPosition, askAboutLeftStops } = require('../services/truck-left-stop');
const { scopeRouteNotices } = require('../services/tech-notice-scope');
const { attachCardVisits } = require('../services/tech-notice-visits');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');

const STOP = { lat: 27.4, lng: -82.5 };
const north = (meters) => ({ lat: STOP.lat + meters / 111195, lng: STOP.lng });
const MIN = 60000;

describeDb('the truck left a stop still marked On site', () => {
  const techIds = [];
  const customerIds = [];
  const imeis = [];
  // Never in the last ten minutes of the day: "4 minutes later" would be tomorrow, when nothing is asked about today's stop.
  const now = Math.min(Date.now(), parseETDateTime(`${etDateString()}T23:50`).getTime());
  const ago = (minutes) => new Date(now - minutes * MIN);

  const makeTech = async (extra = {}) => {
    const tech = { id: randomUUID(), bouncie_imei: `qa-${randomUUID().slice(0, 12)}` };
    techIds.push(tech.id);
    imeis.push(tech.bouncie_imei);
    await db('technicians').insert({
      ...tech, name: `QA Truck ${tech.id.slice(0, 8)}`, email: `qa-truck-${tech.id.slice(0, 8)}@example.invalid`, role: 'technician', active: true,
      employment_status: 'active', field_dispatchable: true, ...extra,
    });
    return tech;
  };
  const makeVisit = async (technicianId, extra = {}) => {
    const customerId = randomUUID();
    customerIds.push(customerId);
    await db('customers').insert({ id: customerId, first_name: 'Dana', last_name: 'Placeholder', phone: testPhone(), latitude: STOP.lat, longitude: STOP.lng });
    const id = randomUUID();
    await db('scheduled_services').insert({
      id, technician_id: technicianId, customer_id: customerId, scheduled_date: etDateString(new Date(now)), service_type: 'Fixture Pest', status: 'on_site',
      arrived_at: ago(40), ...extra,
    });
    return id;
  };
  const truckAt = (imei, meters, minutesAgo) => db('bouncie_webhook_log').insert({
    event_type: 'trip-data', vehicle_imei: imei, received_at: ago(minutesAgo), dedupe_key: randomUUID(),
    payload: JSON.stringify({ transactionId: 'trip', data: [{ timestamp: ago(minutesAgo).toISOString(), gps: { lat: north(meters).lat, lon: STOP.lng } }] }),
  });
  const drive = (tech, jobId, meters, { status = 'on_site', minutesAgo = 0, stored = minutesAgo, ...point } = {}) => noteTruckPosition({
    tech, techStatus: { tech_id: tech.id, current_job_id: jobId, status, location_updated_at: ago(stored) }, point: { ...north(meters), reported_at: ago(minutesAgo).toISOString(), ...point }, now,
  });
  const ask = (minutesLater = 0) => askAboutLeftStops({ now: now + minutesLater * MIN });
  const feed = (id) => scopeRouteNotices(cards(id).whereNull('dismissed_at'), db, etDateString(new Date(now)));
  const cards = (id) => db('tech_notifications').where({ technician_id: id });
  // Parked until 6 minutes ago, then gone.
  const leftScene = async (visit = {}, tech = {}) => {
    const t = await makeTech(tech);
    const id = await makeVisit(t.id, visit);
    await truckAt(t.bouncie_imei, 20, 39);
    await truckAt(t.bouncie_imei, 60, 6);
    return [t, id];
  };

  beforeEach(() => { jest.clearAllMocks(); mockShown.length = 0; process.env.STAFF_MAINTENANCE_MODE = 'false'; });
  afterEach(() => expect(logger.warn.mock.calls.flat().join(' ')).not.toContain('truck-left-stop'));
  afterAll(async () => {
    await db('tech_notifications').whereIn('technician_id', techIds).del();
    await db('tech_status').whereIn('tech_id', techIds).del();
    await db('scheduled_services').whereIn('technician_id', techIds).del();
    await db('bouncie_webhook_log').whereIn('vehicle_imei', imeis).del();
    await db('technicians').whereIn('id', techIds).del();
    await db('customers').whereIn('id', customerIds).del();
    await db.destroy();
  });

  test('asks once, with the minutes the truck was there, and the tap opens that closeout', async () => {
    const [tech, visit] = await leftScene();
    await drive(tech, visit, 900);
    await drive(tech, visit, 2000);
    await ask();
    await ask(1);
    const [card, ...more] = await cards(tech.id);
    expect(more).toEqual([]);
    expect(card).toMatchObject({ type: 'truck_left_stop', message: 'Finish Dana P.?', payload: { visit_id: visit, minutes: 34 } });
    // A browser never shows a customer's name.
    expect(mockShown).toEqual([expect.objectContaining({
      title: 'Finish your last stop?', body: 'On site 34 min. Tap to close out.',
      url: `/admin/dispatch?tab=schedule&date=${etDateString(new Date(now))}&completeService=${visit}&completeSheet=1&onSiteMinutes=34`,
    })]);
  });

  test('technician alerts off: nothing on the phone, and one admin notification that opens the closeout', async () => {
    delete process.env.GATE_TECH_ALERTS;
    try {
      const [tech, visit] = await leftScene();
      await drive(tech, visit, 900);
      await ask();
      await ask(1);
      expect(PushService.sendToAdminUser).not.toHaveBeenCalled();
      const told = () => db('notifications').whereRaw("metadata->>'technicianId' = ?", [tech.id]);
      expect(await told()).toEqual([expect.objectContaining({
        title: 'Schedule — QA left Dana Placeholder still open', body: 'On site 34 min, and the visit is not closed out', link: expect.stringContaining(`completeService=${visit}`),
      })]);
      expect(await cards(tech.id)).toHaveLength(1);
      // Closed out: the notice goes by itself.
      await db('scheduled_services').where({ id: visit }).update({ status: 'completed' });
      await ask(2);
      expect((await told())[0].done_at).toBeTruthy();
      await told().del();
    } finally {
      process.env.GATE_TECH_ALERTS = 'true';
    }
  });

  test.each([
    ['the truck only moved along the property', {}, {}, [300]],
    ['the visit is not on site', { status: 'completed' }, {}, [900]],
    ['the visit is from an earlier day', { scheduled_date: etDateString(addETDays(new Date(now), -1)) }, {}, [900]],
    ['the technician is not on site by status', {}, {}, [900, { status: 'en_route' }]],
    ['the position is old', {}, {}, [900, { minutesAgo: 11 }]],
    ['the position came late and a newer one is stored', {}, {}, [900, { minutesAgo: 5, stored: 1 }]],
    ['the position is the parked truck\'s borrowed one', {}, {}, [900, { position_source: 'last_location' }]],
    ['the technician no longer works in the field', {}, { field_dispatchable: false }, [900]],
  ])('asks nothing when %s', async (_, visit, tech, [meters, opts]) => {
    const [t, id] = await leftScene(visit, tech);
    await drive(t, id, meters, opts);
    await ask();
    expect(await cards(t.id)).toEqual([]);
    expect(PushService.sendToAdminUser).not.toHaveBeenCalled();
  });

  test('waits until 5 minutes after the truck was last at the stop, with nothing on the phone or the page', async () => {
    const tech = await makeTech();
    const visit = await makeVisit(tech.id);
    await truckAt(tech.bouncie_imei, 20, 2);
    await drive(tech, visit, 900);
    await ask(2);
    expect(await feed(tech.id)).toEqual([]);
    expect(PushService.sendToAdminUser).not.toHaveBeenCalled();
    // No further position: the truck is parked at the next stop.
    await ask(3);
    expect((await feed(tech.id)).map((card) => card.payload.minutes)).toEqual([38]);
    expect(PushService.sendToAdminUser).toHaveBeenCalledTimes(1);
  });

  test('closed out during the wait: never asked', async () => {
    const [tech, visit] = await leftScene();
    await drive(tech, visit, 900);
    await db('scheduled_services').where({ id: visit }).update({ status: 'completed' });
    await ask();
    expect(await cards(tech.id)).toEqual([]);
    expect(PushService.sendToAdminUser).not.toHaveBeenCalled();
  });

  test('back at the stop during the wait: not asked, and leaving again starts a new wait', async () => {
    const [tech, visit] = await leftScene();
    await drive(tech, visit, 900);
    await db('tech_status').insert({ tech_id: tech.id, status: 'on_site', ...north(30), location_updated_at: ago(0) });
    await ask();
    expect(await cards(tech.id)).toEqual([]);
    await db('tech_status').where({ tech_id: tech.id }).update(north(900));
    await drive(tech, visit, 900);
    await ask();
    expect(await feed(tech.id)).toHaveLength(1);
  });

  test('asks nothing about a stop the truck was never seen at, or another technician\'s stop', async () => {
    const tech = await makeTech();
    const wrongPin = await makeVisit(tech.id);
    await truckAt(tech.bouncie_imei, 3000, 30);
    await drive(tech, wrongPin, 3000);
    const [, theirs] = await leftScene();
    await truckAt(tech.bouncie_imei, 20, 20);
    await drive(tech, theirs, 900);
    await ask();
    expect(await cards(tech.id)).toEqual([]);
  });

  test('a closeout in its 60-second undo is not asked about; one that was undone is', async () => {
    const [tech, visit] = await leftScene();
    const [hold] = await db('staged_service_completions').insert({
      scheduled_service_id: visit, technician_id: tech.id, service_line: 'pest', status: 'pending', payload_json: '{}', send_after: new Date(now + MIN),
    }).returning('id');
    await drive(tech, visit, 900);
    expect(await cards(tech.id)).toEqual([]);
    await db('staged_service_completions').where({ id: hold.id }).update({ status: 'cancelled' });
    await drive(tech, visit, 1500);
    await ask();
    expect(await feed(tech.id)).toHaveLength(1);
  });

  test('closed between the card and the phone: no banner', async () => {
    const [tech, visit] = await leftScene();
    PushService.sendToAdminUser.mockImplementationOnce(async (_id, _forUser, { beforeHandoff }) => {
      await db('scheduled_services').where({ id: visit }).update({ status: 'completed' });
      expect(await beforeHandoff()).toBe(false);
    });
    await drive(tech, visit, 900);
    await ask();
    expect(PushService.sendToAdminUser).toHaveBeenCalledTimes(1);
  });

  test('the card carries its visit while it is open, and goes by itself once it is closed', async () => {
    const [tech, visit] = await leftScene();
    await drive(tech, visit, 900);
    await ask();
    const [card] = await attachCardVisits(await feed(tech.id), tech.id, db);
    expect(card.visits.map((v) => v.id)).toEqual([visit]);
    await db('scheduled_services').where({ id: visit }).update({ status: 'completed' });
    expect(await feed(tech.id)).toEqual([]);
  });

  test('a stop moved and arrived at again does not bring back the old card', async () => {
    const [tech, visit] = await leftScene();
    await drive(tech, visit, 900);
    await ask();
    expect(await feed(tech.id)).toHaveLength(1);
    await db('scheduled_services').where({ id: visit }).update({ arrived_at: ago(3) });
    expect(await feed(tech.id)).toEqual([]);
    await truckAt(tech.bouncie_imei, 20, 1);
    await drive(tech, visit, 900);
    await ask(4);
    expect((await feed(tech.id)).map((card) => card.payload.minutes)).toEqual([2]);
  });
});
