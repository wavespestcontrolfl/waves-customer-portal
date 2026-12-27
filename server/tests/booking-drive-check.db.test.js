/**
 * Who takes a booking and what it adds to their driving, on real PostgreSQL (owner 2026-12-26): the bar's card, the
 * Leads page and the after-call flag. A Venice visit on a Lakewood Ranch day is warned about and never moved.
 * Synthetic names only; no map, message or model is called.
 */
const { randomUUID } = require('crypto');

// CI's DB-gated step selects suites by this exact line (.github/workflows/tests.yml).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.setTimeout(60000);

const RANCH = { latitude: 27.4128, longitude: -82.4102 };
const VENICE = { latitude: 27.0998, longitude: -82.4543 };
const DAY = '2098-03-13'; // a Thursday no other suite books
const NEAR_DAY = '2098-03-17'; // the technician already has a Venice stop that Monday

postgres('booking drive check (real queries)', () => {
  let db; let check; let tech; const made = { customers: [], calls: [], lookups: [] };
  const customer = async (city, at) => {
    const [row] = await db('customers').insert({
      first_name: 'Synthetic', last_name: city, phone: `+1941555${String(1000 + made.customers.length)}`, city, zip: '34202', ...at,
    }).returning('*');
    made.customers.push(row.id);
    return row;
  };
  const visit = async (customerId, date, start, over = {}) => (await db('scheduled_services').insert({
    customer_id: customerId, technician_id: tech.id, scheduled_date: date, window_start: start, window_end: `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:00`,
    service_type: 'General Pest Control', status: 'pending', estimated_duration_minutes: 60, ...over,
  }).returning('*'))[0];
  const venice = (over = {}) => check({
    technicianId: tech.id, date: DAY, windowStart: '14:00', windowEnd: '15:00', durationMinutes: 60,
    serviceType: 'General Pest Control', lat: VENICE.latitude, lng: VENICE.longitude, ...over,
  });

  beforeAll(async () => {
    db = require('../models/db');
    ({ checkBookingDrive: check } = require('../services/scheduling/booking-drive-check'));
    [tech] = await db('technicians').insert({ id: randomUUID(), name: 'Sample Technician', role: 'technician', employment_status: 'active', field_dispatchable: true }).returning('*');
    const ranch = await customer('Lakewood Ranch', RANCH);
    const south = await customer('Venice', VENICE);
    await visit(ranch.id, DAY, '09:00');
    await visit(ranch.id, DAY, '11:00', { service_address_city: 'Bradenton' });
    await visit(ranch.id, DAY, '10:00', { service_address_city: 'North Port', status: 'cancelled' });
    await visit(south.id, NEAR_DAY, '09:00');
  });
  afterAll(async () => {
    if (SKIP) return;
    await db('triage_items').whereIn('call_log_id', made.calls).del();
    await db('call_log').whereIn('id', made.calls).del();
    await db('scheduled_services').whereIn('customer_id', made.customers).del();
    await db('property_lookups').whereIn('address_hash', made.lookups).del();
    await db('customers').whereIn('id', made.customers).del();
    await db('technicians').where({ id: tech.id }).del();
    await db.destroy();
  });
  afterEach(() => { delete process.env.GATE_UNASSIGNED_VISIT_GUARD; });

  test('a far stop is warned about, names where the other stops are, and offers nearby times', async () => {
    const found = await venice();
    expect(found.drive.addedMinutes).toBeGreaterThan(30);
    expect(found.warning).toBe(`Adds about ${found.drive.addedMinutes} min of driving. Sample's other stops that day are in Lakewood Ranch and Bradenton.`);
    expect(found.closer[0]).toMatch(/^Mon, Mar 17, \d+ (AM|PM) adds (about \d+ min|no driving)\. Already in Venice\.$/);
    for (const time of found.drive.closer) expect(time.addedMinutes).toBeLessThanOrEqual(30);
  });

  test('a late start still has a number: it never depends on the day having room', async () => {
    expect((await venice({ windowStart: '19:00', windowEnd: '20:00' })).drive.long).toBe(true);
  });

  test('a stop near the others adds little and warns about nothing', async () => {
    const found = await venice({ lat: 27.42, lng: -82.41 });
    expect(found.drive.addedMinutes).toBeLessThan(15);
    expect(found).toMatchObject({ warning: null, closer: [] });
  });

  test('no map point is no number, never a zero', async () => {
    expect(await venice({ lat: null, lng: null })).toMatchObject({ technician: { id: tech.id }, drive: null, warning: null });
  });

  test('nobody named is picked only when asked to; a failed read never throws', async () => {
    process.env.GATE_UNASSIGNED_VISIT_GUARD = 'true';
    const others = await db('technicians').where({ employment_status: 'active' }).whereNot({ id: tech.id }).pluck('id');
    await db('technicians').whereIn('id', others).update({ employment_status: 'inactive' });
    try {
      expect(await venice({ technicianId: null })).toMatchObject({ technician: { id: tech.id }, picked: true });
      expect(await venice({ technicianId: null, pick: false })).toMatchObject({ technician: null, picked: false });
      expect(await check(async () => { throw new Error('read failed'); })).toMatchObject({ technician: null, drive: null });
    } finally {
      await db('technicians').whereIn('id', others).update({ employment_status: 'active' });
    }
  });

  test('a lead is placed by the saved lookup of its address', async () => {
    const { addressKey } = require('../services/property-lookup/lookup-cache');
    const { leadAppointmentCheck } = require('../services/lead-appointment-technician');
    const lead = { address: '12 Sample Ct', city: 'Venice', zip: '34285' };
    const { hash, normalized } = addressKey('12 Sample Ct, Venice, FL 34285');
    made.lookups.push(hash);
    const booking = { date: DAY, time: '14:00', serviceType: 'General Pest Control', durationMinutes: 60, technicianId: tech.id };
    expect((await leadAppointmentCheck(lead, booking)).drive).toBeNull();
    await db('property_lookups').insert({ address_hash: hash, normalized_address: normalized || '12 sample ct', lat: VENICE.latitude, lng: VENICE.longitude });
    expect((await leadAppointmentCheck(lead, booking)).drive.long).toBe(true);
  });

  test('a visit at another address without a map point is never measured from the customer\'s main home', async () => {
    const { flagLongDriveBooking } = require('../services/call-booking-long-drive');
    const { loadDayStopPoints } = require('../services/scheduling/day-stop-points');
    const south = await customer('Venice', { ...VENICE, address_line1: '12 Sample Ct', zip: '34285' });
    const rental = await visit(south.id, '2098-03-20', '09:00', { service_address_line1: '900 Other Rd', service_address_city: 'Bradenton', service_address_zip: '34202' });
    const home = await visit(south.id, '2098-03-20', '11:00', { service_address_line1: '12 Sample Court', service_address_city: 'Venice', service_address_zip: '34285' });
    const points = Object.fromEntries((await loadDayStopPoints(db, { dateFrom: '2098-03-20', dateTo: '2098-03-20' })).map((stop) => [stop.id, stop.point]));
    expect(points[rental.id]).toBeNull();
    expect(points[home.id]).toEqual({ lat: VENICE.latitude, lng: VENICE.longitude });
    expect(await flagLongDriveBooking({ callLogId: null, visit: rental })).toBe(false);
  });

  test('a call-booked long drive files one card and leaves the visit alone', async () => {
    const { flagLongDriveBooking } = require('../services/call-booking-long-drive');
    const [call] = await db('call_log').insert({ direction: 'inbound', twilio_call_sid: `CA${randomUUID().replaceAll('-', '')}` }).returning('id');
    made.calls.push(call.id);
    const south = await customer('Venice', VENICE);
    const booked = await visit(south.id, DAY, '14:00');
    const near = await visit((await customer('Lakewood Ranch', RANCH)).id, '2098-03-14', '09:00');
    expect(await flagLongDriveBooking({ callLogId: call.id, visit: booked })).toBe(true);
    await flagLongDriveBooking({ callLogId: call.id, visit: booked });
    expect(await flagLongDriveBooking({ callLogId: call.id, visit: near })).toBe(false);
    const cards = await db('triage_items').where({ call_log_id: call.id });
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ reason_code: 'booking_long_drive', payload: expect.objectContaining({ scheduled_service_id: booked.id, technician_name: 'Sample Technician', drive_warning: expect.stringMatching(/^Adds about \d+ min/) }) });
    expect(await db('scheduled_services').where({ id: booked.id }).first('window_start', 'technician_id', 'updated_at')).toEqual({ window_start: booked.window_start, technician_id: tech.id, updated_at: booked.updated_at });
  });
});
