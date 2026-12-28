/**
 * The visits nobody has yet, on real PostgreSQL (owner 2026-12-26): which are listed, who may take each, whom the
 * booking rules suggest, and that giving the first service of a stop gives the whole stop. Synthetic names only.
 */
const { randomUUID } = require('crypto');

// CI's DB-gated step selects suites by this exact line (.github/workflows/tests.yml).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.setTimeout(60000);

const NOW = new Date('2098-04-01T16:00:00Z');
const DAY = '2098-04-03';
const RANCH = { latitude: 27.4128, longitude: -82.4102, city: 'Lakewood Ranch' };
const VENICE = { latitude: 27.0998, longitude: -82.4543, city: 'Venice' };

postgres('unassigned visits (real queries)', () => {
  let db; let list; let tech; let ranch; let venice; const customers = [];
  const customer = async (last, home) => {
    const [row] = await db('customers').insert({ first_name: 'Synthetic', last_name: last, phone: `+1941555${2000 + customers.length}`, zip: '34202', ...home }).returning('*');
    customers.push(row.id);
    return row;
  };
  const visit = async (who, start, over = {}) => (await db('scheduled_services').insert({
    customer_id: who.id, technician_id: null, scheduled_date: DAY, window_start: start, window_end: start && `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:00`,
    service_type: 'General Pest Control', status: 'pending', estimated_duration_minutes: 60, ...over,
  }).returning('*'))[0];
  const mine = async () => (await list({ now: NOW })).filter((row) => row.customerName.startsWith('Synthetic'));

  beforeAll(async () => {
    process.env.GATE_UNASSIGNED_VISIT_GUARD = 'true';
    db = require('../models/db');
    ({ listUnassignedVisits: list } = require('../services/unassigned-visits'));
    [tech] = await db('technicians').insert({ id: randomUUID(), name: 'Sample Technician', role: 'technician', employment_status: 'active', field_dispatchable: true }).returning('*');
    ranch = await customer('Ranch', RANCH);
    venice = await customer('Venice', VENICE);
  });
  afterEach(async () => {
    await db('scheduled_services').whereIn('customer_id', customers).del();
    await db('service_visits').whereIn('customer_id', customers).del();
  });
  afterAll(async () => {
    if (SKIP) return;
    delete process.env.GATE_UNASSIGNED_VISIT_GUARD;
    await db('customers').whereIn('id', customers).del();
    await db('technicians').where({ id: tech.id }).del();
    await db.destroy();
  });

  test('lists live upcoming visits with no technician, soonest first, timed or not', async () => {
    await visit(venice, null, { scheduled_date: '2098-04-09' });
    await visit(ranch, '09:00');
    await visit(ranch, '10:00', { technician_id: tech.id });
    await visit(ranch, '11:00', { status: 'cancelled' });
    await visit(ranch, '12:00', { scheduled_date: '2098-03-31' });
    const rows = await mine();
    expect(rows.map((row) => [row.date, row.windowStart, row.customerName, row.city])).toEqual([
      [DAY, '09:00', 'Synthetic Ranch', 'Lakewood Ranch'], ['2098-04-09', null, 'Synthetic Venice', 'Venice'],
    ]);
    expect(rows[0].technicians.map((t) => t.id)).toContain(tech.id);
    expect(rows[0].longDriveMinutes).toBeNull();
  });

  test('the visit itself never counts against the technician it suggests, and a long drive is named', async () => {
    const others = await db('technicians').whereNot({ id: tech.id }).where({ field_dispatchable: true }).pluck('id');
    await db('technicians').whereIn('id', others).update({ field_dispatchable: false });
    try {
      await visit(ranch, '09:00', { technician_id: tech.id });
      await visit(ranch, '11:00', { technician_id: tech.id });
      await visit(venice, '14:00');
      const [row] = await mine();
      expect(row).toMatchObject({ customerName: 'Synthetic Venice', suggestedId: tech.id, technicians: [{ id: tech.id, name: 'Sample Technician' }] });
      expect(row.longDriveMinutes).toBeGreaterThan(30);
    } finally {
      await db('technicians').whereIn('id', others).update({ field_dispatchable: true });
    }
  });

  test('a visit at another address is placed by that address, never the customer\'s home ZIP', async () => {
    const pick = jest.spyOn(require('../services/scheduling/office-auto-technician'), 'resolveOfficeAutoTechnician');
    const { loadDayStopPoints } = require('../services/scheduling/day-stop-points');
    const row = await visit(ranch, '09:00', {
      service_address_line1: '9 Second Home Way', service_address_city: 'Venice', service_address_zip: '34285', lat: VENICE.latitude, lng: VENICE.longitude,
      reservation_expires_at: new Date('2020-01-01T00:00:00Z'), // left over from the estimate it was booked from
    });
    const [place] = await loadDayStopPoints(db, { dateFrom: DAY, dateTo: DAY, ids: [row.id] });
    expect(place).toMatchObject({ zip: '34285', city: 'Venice', point: { lat: VENICE.latitude, lng: VENICE.longitude } });
    expect(await loadDayStopPoints(db, { dateFrom: DAY, dateTo: DAY })).toEqual([]);
    expect((await mine())[0].city).toBe('Venice');
    expect(pick).toHaveBeenCalledWith(expect.objectContaining({ zip: '34285', excludeServiceIds: [row.id], excludeCustomerId: null }));
    pick.mockRestore();
  });

  test('a stop is offered only for its whole length: a technician busy during its second hour is not suggested', async () => {
    const others = await db('technicians').whereNot({ id: tech.id }).where({ field_dispatchable: true }).pluck('id');
    const [second] = await db('technicians').insert({ id: randomUUID(), name: 'Second Technician', role: 'technician', employment_status: 'active', field_dispatchable: true }).returning('*');
    await db('technicians').whereIn('id', others).update({ field_dispatchable: false });
    const pick = jest.spyOn(require('../services/scheduling/office-auto-technician'), 'resolveOfficeAutoTechnician');
    try {
      const [stop] = await db('service_visits').insert({ customer_id: ranch.id, scheduled_date: DAY, status: 'open', created_by: 'test', stop_base_key: `synthetic-${randomUUID()}` }).returning('*');
      await visit(ranch, '09:00', { visit_id: stop.id });
      await visit(ranch, '09:00', { visit_id: stop.id, service_type: 'Rodent Control', window_end: '11:00', estimated_duration_minutes: 120 });
      await visit(venice, '10:00', { technician_id: tech.id });
      const [row] = await mine();
      expect(pick).toHaveBeenCalledWith(expect.objectContaining({ windowStart: '09:00', windowEnd: '11:00', durationMinutes: 120 }));
      expect(row.suggestedId).not.toBe(tech.id);
    } finally {
      pick.mockRestore();
      await db('technicians').whereIn('id', others).update({ field_dispatchable: true });
      await db('scheduled_services').whereIn('customer_id', customers).del();
      await db('technicians').where({ id: second.id }).del();
    }
  });

  test('today only, for the Board: with the added driving, and each service of the stop', async () => {
    // Technicians left by other suites would leave nobody single to suggest, so no drive to measure.
    const others = await db('technicians').whereNot({ id: tech.id }).where({ field_dispatchable: true }).pluck('id');
    await db('technicians').whereIn('id', others).update({ field_dispatchable: false });
    try {
      const [stop] = await db('service_visits').insert({ customer_id: ranch.id, scheduled_date: DAY, status: 'open', created_by: 'test', stop_base_key: `synthetic-${randomUUID()}` }).returning('*');
      const both = [await visit(ranch, '09:00', { visit_id: stop.id }), await visit(ranch, '09:00', { visit_id: stop.id, service_type: 'Lawn Care' })];
      await visit(venice, '09:00', { scheduled_date: '2098-04-04' });
      const rows = (await list({ now: new Date(`${DAY}T14:00:00Z`), todayOnly: true })).filter((row) => row.customerName.startsWith('Synthetic'));
      expect(rows).toHaveLength(1);
      expect([...rows[0].visitIds].sort()).toEqual(both.map((row) => row.id).sort());
      expect(rows[0].addedMinutes).toEqual(expect.any(Number));
    } finally {
      await db('technicians').whereIn('id', others).update({ field_dispatchable: true });
    }
  });

  test('services booked as one stop are one row', async () => {
    const [stop] = await db('service_visits').insert({ customer_id: ranch.id, scheduled_date: DAY, status: 'open', created_by: 'test', stop_base_key: `synthetic-${randomUUID()}` }).returning('*');
    await visit(ranch, '09:00', { visit_id: stop.id });
    await visit(ranch, '09:00', { visit_id: stop.id, service_type: 'Lawn Care' });
    const rows = await mine();
    expect(rows).toHaveLength(1);
    expect(rows[0].service.split(' + ').sort()).toEqual(['General Pest Control', 'Lawn Care']);
  });
});
