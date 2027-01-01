/**
 * The Board's arrival times read from live Postgres: whose stops are read and in what order, which visits are left out, and where a
 * technician counts from. The times themselves are in live-arrivals.test.js. Rows are this run's own, inside a transaction undone at the end.
 */
jest.mock('../services/weather-forecast', () => ({ ...jest.requireActual('../services/weather-forecast'), getNwsHourlyRain: jest.fn(async () => null), getHourlyRainOutlook: jest.fn(async () => null) }));
const forecast = require('../services/weather-forecast');
const { ZONE_COORDS } = require('../services/scheduling/forecast-zones');
const { driveMin } = require('../services/auto-dispatch/geo');
const { testPhone } = require('./helpers/test-phone');

const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;

maybeDescribe('live arrivals (live Postgres)', () => {
  let db;
  let trx;
  let loadLiveArrivals;
  let arrivalMinuteOf;
  // 9:30 AM in Florida, on a day no other test books.
  const NOW = new Date('2031-01-15T14:30:00Z');
  const A = { lat: 27.52, lng: -82.45 };
  const B = { lat: 27.4, lng: -82.5 };
  const CALM = { rain: null, storms: false, wind: null, heat: null };
  const TRUCK = { lat: 27.48, lng: -82.45 };

  beforeAll(async () => {
    db = require('../models/db');
    ({ loadLiveArrivals, arrivalMinuteOf } = require('../services/scheduling/live-arrivals'));
    trx = await db.transaction();
  });
  afterAll(async () => { await trx?.rollback(); await db?.destroy(); });

  const add = async (table, fields) => (await trx(table).insert(fields).returning('*'))[0];
  const visit = (technician, customer, start, pin, more = {}) => add('scheduled_services', {
    technician_id: technician?.id ?? null, customer_id: customer.id, scheduled_date: '2031-01-15', service_type: 'Pest Control', status: 'confirmed',
    window_start: start, window_end: `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:00`, ...pin, ...more,
  });

  it('gives each technician the stops they still have today, in the order of their route', async () => {
    const [one, two, idle] = [await add('technicians', { name: 'Sample One' }), await add('technicians', { name: 'Sample Two' }), await add('technicians', { name: 'Sample Idle' })];
    const customer = await add('customers', { first_name: 'Sample', last_name: 'Person', phone: '+15555550100', address_line1: '1 Sample St', city: 'Bradenton', state: 'FL', zip: '34203' });
    await trx('tech_status').insert({ tech_id: one.id, status: 'idle', ...TRUCK, location_updated_at: new Date() });
    const second = await visit(one, customer, '11:00', B, { route_order: 2 });
    const first = await visit(one, customer, '09:00', A, { route_order: 1 });
    const other = await visit(two, customer, '13:00', A);
    for (const status of ['cancelled', 'skipped', 'no_show', 'completed']) await visit(one, customer, '08:00', A, { status, ...(status === 'completed' ? { completed_at: new Date('2031-01-15T13:50:00Z') } : {}) });
    await visit(one, customer, '10:00', A, { scheduled_date: '2031-01-16' });
    await visit(null, customer, '10:00', A);

    const arrivals = await loadLiveArrivals({ conn: trx, now: NOW });
    expect(arrivals[idle.id]).toBeUndefined();
    expect(arrivals[one.id].map((stop) => stop.job_id)).toEqual([first.id, second.id]);
    // The position is older than the stop they finished at A since, so the first of these two is where they stand.
    expect(arrivals[one.id][0]).toEqual({ job_id: first.id, arrival_min: 9 * 60 + 30, late: false, leave_by: null, left: false, ...CALM });
    expect(arrivals[one.id][1].arrival_min).toBe(11 * 60);
    expect(arrivals[two.id]).toEqual([{ job_id: other.id, arrival_min: 13 * 60, late: false, leave_by: null, left: false, ...CALM }]);
  });

  it('counts from where the truck is', async () => {
    const tech = await add('technicians', { name: 'Sample Truck' });
    const customer = await add('customers', { first_name: 'Sample', last_name: 'Driver', phone: '+15555550101', address_line1: '2 Sample St', city: 'Bradenton', state: 'FL', zip: '34203' });
    await trx('tech_status').insert({ tech_id: tech.id, status: 'en_route', ...TRUCK, location_updated_at: new Date() });
    const stop = await visit(tech, customer, '08:00', B, { status: 'en_route' });
    const arrivals = await loadLiveArrivals({ conn: trx, now: NOW });
    expect(arrivals[tech.id]).toEqual([{ job_id: stop.id, arrival_min: 9 * 60 + 30 + driveMin(TRUCK, B), late: false, leave_by: null, left: false, ...CALM }]);
  });

  it('gives each stop the weather in its own area at the hour they get there, without the paid backup', async () => {
    const tech = await add('technicians', { name: 'Sample Rain' });
    const customer = await add('customers', { first_name: 'Sample', last_name: 'Wet', phone: '+15555550102', address_line1: '3 Sample St', city: 'Venice', state: 'FL', zip: '34285' });
    await trx('tech_status').insert({ tech_id: tech.id, status: 'idle', ...TRUCK, location_updated_at: new Date() });
    // Booked for 8, reached after 9:30: the 8 o'clock rain is over.
    const late = await visit(tech, customer, '08:00', TRUCK, { route_order: 1 });
    const north = await visit(tech, customer, '13:00', A, { route_order: 2, service_address_line1: '9 Other St', service_address_city: 'Parrish', service_address_zip: '34219' });
    const unread = await visit(tech, customer, '15:00', A, { route_order: 3, service_address_line1: '8 Other St', service_address_city: 'Sarasota', service_address_zip: '34236' });
    const hour = (h, rainChance, more) => ({ startTime: `2031-01-15T${h}:00:00-05:00`, rainChance, ...more });
    const byLat = { [ZONE_COORDS.venice_north_port.lat]: [hour('08', 90), hour('09', 20, { shortForecast: 'Slight Chance T-storms', windMph: 24, windGustMph: 29, temperatureF: 88, relativeHumidity: 60 }), hour('13', 30)], [ZONE_COORDS.parrish.lat]: [hour('09', 10), hour('13', 70, { shortForecast: 'Showers And Thunderstorms', windMph: 26, windGustMph: 34, temperatureF: 95, relativeHumidity: 60 })] };
    forecast.getNwsHourlyRain.mockImplementation(async (lat) => byLat[lat] || null);
    const arrivals = await loadLiveArrivals({ conn: trx, now: NOW });
    const weather = arrivals[tech.id].map(({ job_id, rain, storms, wind, heat }) => [job_id, { rain, storms, wind, heat }]);
    expect(weather).toEqual([[late.id, { ...CALM, rain: 20 }], [north.id, { rain: 70, storms: true, wind: 34, heat: 113 }], [unread.id, CALM]]);
    expect(forecast.getHourlyRainOutlook).not.toHaveBeenCalled();
  });

  it('knows the visits a truck left open, and not one that waits to be asked about, was answered or was arrived at again', async () => {
    const tech = await add('technicians', { name: 'Sample Left' });
    const customer = await add('customers', { first_name: 'Sample', last_name: 'Open', phone: '+15555550103', address_line1: '4 Sample St', city: 'Bradenton', state: 'FL', zip: '34203' });
    const arrived = { status: 'on_site', arrived_at: new Date('2031-01-15T13:00:00Z') };
    const visits = [];
    for (const start of ['08:00', '09:00', '10:00', '11:00']) visits.push(await visit(tech, customer, start, A, arrived));
    const card = (row, payload, more) => add('tech_notifications', {
      technician_id: tech.id, type: 'truck_left_stop', message: 'Finish Sample O.?', payload: JSON.stringify({ visit_id: row.id, arrival: '20310115130000000000', ...payload }), ...more,
    });
    await card(visits[0], {});
    await card(visits[1], { waiting: true });
    await card(visits[2], {}, { dismissed_at: new Date() });
    await card(visits[3], { arrival: '20310115120000000000' });
    const arrivals = await loadLiveArrivals({ conn: trx, now: NOW });
    expect(arrivals[tech.id].filter((stop) => stop.left).map((stop) => stop.job_id)).toEqual([visits[0].id]);
  });

  describe('the time a customer may be told (arrivalMinuteOf)', () => {
    const ago = (minutes) => new Date(NOW.getTime() - minutes * 60000);
    // One technician at a stop since `arrived`, with the customer's visit after it.
    async function dayOf(name, first, truck) {
      const tech = await add('technicians', { name });
      const customers = [];
      for (const last of ['First', 'Next']) customers.push(await add('customers', { first_name: 'Sample', last_name: last, phone: testPhone(), address_line1: '1 Sample St', city: 'Bradenton', state: 'FL', zip: '34203' }));
      if (truck) await trx('tech_status').insert({ tech_id: tech.id, status: 'idle', ...TRUCK, location_updated_at: truck });
      await visit(tech, customers[0], '08:00', A, { route_order: 1, ...first });
      const next = await visit(tech, customers[1], '09:00', B, { route_order: 2 });
      return () => arrivalMinuteOf({ conn: trx, technicianId: tech.id, visitIds: [next.id], now: NOW });
    }

    it('is the end of the work where they are, at our minutes for that service, and the real drive from there', async () => {
      const saved = process.env.GATE_SCHEDULING_CAPACITY;
      process.env.GATE_SCHEDULING_CAPACITY = 'plan';
      try {
        const work = require('../services/route-reorder-window-fit').baseWorkDuration({ service_type: 'Quarterly Pest Control', is_recurring: true, window_start: '08:00', window_end: '09:00' });
        expect(work).toBeLessThan(60);
        const read = await dayOf('Sample Working', { service_type: 'Quarterly Pest Control', is_recurring: true, status: 'on_site', arrived_at: ago(10) });
        expect(await read()).toBe(9 * 60 + 30 - 10 + work + driveMin(A, B));
      } finally {
        if (saved === undefined) delete process.env.GATE_SCHEDULING_CAPACITY; else process.env.GATE_SCHEDULING_CAPACITY = saved;
      }
    });

    it('is not told when a job runs well over its time', async () => {
      expect(await (await dayOf('Sample Over', { status: 'on_site', arrived_at: ago(70) }))()).toBe(9 * 60 + 30 + driveMin(A, B));
      expect(await (await dayOf('Sample Long Over', { status: 'on_site', arrived_at: ago(90) }))()).toBeNull();
    });

    it('is not told before the day starts, or when nobody has seen the truck for 15 minutes', async () => {
      expect(await (await dayOf('Sample Early', { status: 'confirmed' }, ago(1)))()).toBeNull();
      const done = (minutes) => ({ status: 'completed', completed_at: ago(minutes) });
      expect(await (await dayOf('Sample Lost', done(40), ago(20)))()).toBeNull();
      expect(await (await dayOf('Sample Seen', done(40), ago(2)))()).toBe(9 * 60 + 30 + driveMin(TRUCK, B));
      expect(await (await dayOf('Sample Just Done', done(5)))()).toBe(9 * 60 + 30 + driveMin(A, B));
      // A stop with no place on the map says when they were seen, not where: the drive would start from an old position, or from home.
      const nowhere = { lat: null, lng: null };
      expect(await (await dayOf('Sample Done Nowhere', { ...done(5), ...nowhere }, ago(40)))()).toBeNull();
      expect(await (await dayOf('Sample At Nowhere', { status: 'on_site', arrived_at: ago(10), ...nowhere }, ago(40)))()).toBeNull();
      expect(await (await dayOf('Sample Done Nowhere Seen', { ...done(5), ...nowhere }, ago(2)))()).toBe(9 * 60 + 30 + driveMin(TRUCK, B));
    });
  });
});
