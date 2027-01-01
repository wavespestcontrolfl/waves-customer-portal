// Real migrated PostgreSQL, synthetic records, rolled back after every test. Did past auto-dispatch moves pay off?
const { randomUUID } = require('node:crypto');

const mockInfo = jest.fn();
const mockWarn = jest.fn();
jest.mock('../services/logger', () => ({ info: (...args) => mockInfo(...args), warn: (...args) => mockWarn(...args), error: jest.fn(), debug: jest.fn() }));

const { loadMovePayoff, formatPayoffLine, logMovePayoff } = require('../services/auto-dispatch/move-payoff-audit');
const { driveMin } = require('../services/auto-dispatch/geo');

const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.setTimeout(120000);

const NOW = new Date('2026-12-16T09:40:00Z');
const DONE_DAY = '2026-12-14';
// Before the visit, the visit, after it.
const [A, HOME, B] = [{ lat: 27.40, lng: -82.45 }, { lat: 27.42, lng: -82.40 }, { lat: 27.44, lng: -82.45 }];
const words = { label: (move) => `${move.first_name} ${move.last_name}`, day: (value) => new Date(value).toISOString().slice(0, 10) };
const savedMinutes = (move) => ({ minutes: move.route_metrics_snapshot.drive_saving_minutes ?? null,
  pairKey: move.constraints_checked.two_way_swap ? 'swap' : null });

postgres('did past moves pay off', () => {
  let database;
  let trx;
  let customerId;
  let technicianId;
  let runId;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    if (!['localhost', '127.0.0.1'].includes(new URL(connection).hostname)) throw new Error('Use disposable CI or a private local QA database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    mockInfo.mockClear();
    trx = await database.transaction();
    // CI suites share the database: whatever they left must not count here.
    await trx('auto_dispatch_audit_logs').del();
    await trx('mileage_log').update({ trip_date: '2020-01-01' });
    customerId = randomUUID();
    await trx('customers').insert({ id: customerId, first_name: 'Synthetic', last_name: 'Move', phone: '+12025550125',
      email: `${customerId}@example.invalid`, property_type: 'residential' });
    [{ id: technicianId }] = await trx('technicians').insert({ name: 'Fixture Tech' }).returning('id');
    [{ id: runId }] = await trx('auto_dispatch_runs').insert({ status: 'completed', mode: 'apply', triggered_by: 'cron' }).returning('id');
  });
  afterEach(async () => { await trx.rollback(); });
  afterAll(async () => { await database.destroy(); });

  const visit = async (extra = {}) => (await trx('scheduled_services').insert({ customer_id: customerId, technician_id: technicianId,
    scheduled_date: DONE_DAY, service_type: 'Fixture Service', status: 'completed',
    lat: HOME.lat, lng: HOME.lng, ...extra }).returning('id'))[0].id;
  // A move from a day where the visit added 40 minutes to one where it should add `after`.
  const move = (id, { after = 10, metrics = {}, constraints = {}, ...extra } = {}) => trx('auto_dispatch_audit_logs').insert({
    auto_dispatch_run_id: runId, scheduled_service_id: id, customer_id: customerId, action: 'changed',
    old_scheduled_date: '2026-12-17', new_scheduled_date: DONE_DAY, new_technician_id: technicianId,
    route_metrics_snapshot: { current_detour_minutes: 40, candidate_detour_minutes: after, drive_saving_minutes: 40 - after, ...metrics },
    constraints_checked: constraints, ...extra });
  // `sequence` is the order driven; the log's own number is the order saved.
  const trip = async (from, to, minutes, sequence, jobId = null, saved = sequence) => {
    const tripId = randomUUID();
    const endedAt = `${DONE_DAY}T${14 + sequence}:00:00Z`;
    await trx('bouncie_webhook_log').insert({ event_type: 'trip-end', vehicle_imei: 'fixture-truck', received_at: endedAt,
      payload: JSON.stringify({ transactionId: tripId, end: { timestamp: endedAt } }) });
    await trx('mileage_log').insert({ vehicle_id: 'fixture-truck', trip_date: DONE_DAY, bouncie_trip_id: tripId,
      technician_id: technicianId,
      distance_miles: 5, duration_minutes: minutes, trip_sequence: saved, job_id: jobId,
      start_lat: from.lat, start_lng: from.lng, end_lat: to.lat, end_lng: to.lng });
  };
  // In, then out, so that the visit really adds `added` minutes.
  const drive = async (id, added) => {
    await trip(A, HOME, 10, 1, id);
    await trip(HOME, B, 100, 2);
    await trx('mileage_log').where({ vehicle_id: 'fixture-truck', trip_sequence: 2 }).update({ duration_minutes: Math.round(added + driveMin(A, B) - 10) });
  };
  const run = () => loadMovePayoff(trx, NOW, { savedMinutes });
  const skips = async () => Object.fromEntries((await run()).unmeasured.map(({ code, count }) => [code, count]));

  test('a move is judged on the drive in and out, less the drive the truck made anyway', async () => {
    const id = await visit();
    await move(id);
    await drive(id, 15);
    const payoff = await run();
    expect(payoff.unmeasured).toEqual([]);
    expect(payoff.measured[0].planned).toBe(30);
    expect(Math.abs(payoff.measured[0].actual - 25)).toBeLessThanOrEqual(1);
    expect(formatPayoffLine(payoff, words)).toMatch(/^Did past moves pay off \(visits done in the last 7 days\): 1 measured\. By the truck's GPS they saved 2[456] min of driving; the estimate was 30 min saved\.$/);
  });

  test('a move that cost driving is named, and the log has no names', async () => {
    const id = await visit();
    await move(id);
    await drive(id, 60);
    const payoff = await run();
    expect(formatPayoffLine(payoff, words)).toMatch(/they added (19|20|21) min of driving; .*Cost driving instead: Synthetic Move on 2026-12-14 \((19|20|21) min more\)\.$/);
    logMovePayoff(payoff, '2026-12-16');
    expect(mockInfo.mock.calls[0][0]).toMatch(/^\[auto-dispatch-audit\] payoff 2026-12-16: \{"measured":1,"planned_min":30,"actual_min":-\d+,"cost_driving":1,"unmeasured":\{\}\}$/);
  });

  test('real-road minutes are used when the move was made on them', async () => {
    const id = await visit();
    await move(id, { metrics: { drive_saving_minutes: 12, road: { current_detour_minutes: 20, candidate_detour_minutes: 8 } } });
    await drive(id, 8);
    expect((await run()).measured[0]).toMatchObject({ planned: 12 });
  });

  test('a visit moved to another day is still judged when only its hour changed afterwards', async () => {
    const id = await visit({ window_start: '14:00', window_end: '16:00' });
    await move(id, { new_window_start: '09:00', new_window_end: '11:00' });
    await drive(id, 15);
    const { measured, unmeasured } = await run();
    expect(unmeasured).toEqual([]);
    expect(measured.map((result) => result.planned)).toEqual([30]);
  });

  test('a move inside one day is not judged once the visit has another hour', async () => {
    const id = await visit({ window_start: '14:00', window_end: '16:00' });
    await move(id, { old_scheduled_date: DONE_DAY, new_window_start: '09:00', new_window_end: '11:00' });
    await drive(id, 60);
    expect(await skips()).toEqual({ moved_again: 1 });
    await trx('scheduled_services').where({ id }).update({ window_start: '09:00' });
    expect((await run()).measured).toHaveLength(1);
  });

  test('a trip counts by where it ended, whatever visit it was tagged with', async () => {
    const id = await visit();
    await move(id);
    // Tagged as this visit, but the truck was somewhere else.
    await trip(A, B, 10, 1, id);
    await trip(B, A, 10, 2);
    expect(await skips()).toEqual({ no_trip: 1 });
    // No tag, and the truck was here.
    await trip(A, HOME, 10, 3);
    await trip(HOME, B, 12, 4);
    expect((await run()).measured).toHaveLength(1);
    await trx('scheduled_services').where({ id }).update({ lat: null, lng: null });
    expect(await skips()).toEqual({ no_address: 1 });
  });

  test('another truck that stops here is not this visit\'s drive', async () => {
    const id = await visit();
    await move(id);
    await drive(id, 10);
    const [{ id: otherTech }] = await trx('technicians').insert({ name: 'Fixture Other' }).returning('id');
    await trip(B, HOME, 10, 3);
    await trx('mileage_log').where({ trip_sequence: 3, vehicle_id: 'fixture-truck' }).update({ vehicle_id: 'fixture-other', technician_id: otherTech });
    expect((await run()).measured).toHaveLength(1);
    await trx('mileage_log').where({ vehicle_id: 'fixture-truck' }).del();
    await trx('mileage_log').where({ vehicle_id: 'fixture-other' }).update({ technician_id: null });
    expect(await skips()).toEqual({ no_trip: 1 });
  });

  test('a trip saved with no technician counts when it is from the technician\'s truck', async () => {
    const id = await visit();
    await move(id);
    await drive(id, 10);
    await trx('mileage_log').where({ vehicle_id: 'fixture-truck' }).update({ technician_id: null });
    expect(await skips()).toEqual({ no_trip: 1 });
    await trx('technicians').where({ id: technicianId }).update({ bouncie_imei: 'fixture-truck' });
    expect((await run()).measured).toHaveLength(1);
  });

  test('trips are paired in the order they were driven, not the order they were saved', async () => {
    const id = await visit();
    await move(id);
    // The drive to the visit reached the log last.
    await trip(HOME, B, 12, 2, null, 1);
    await trip(A, HOME, 10, 1, id, 2);
    expect((await run()).measured).toHaveLength(1);
    await trx('bouncie_webhook_log').where({ vehicle_imei: 'fixture-truck' }).del();
    expect(await skips()).toEqual({ no_order: 1 });
  });

  test('missing trips are never guessed', async () => {
    const noTrip = await visit();
    await move(noTrip);
    expect(await skips()).toEqual({ no_trip: 1 });
    // The last trip of the day: no drive out.
    await trip(A, HOME, 10, 1, noTrip);
    expect(await skips()).toEqual({ no_trip: 1 });
    // The next trip starts somewhere else, so one between them is missing.
    await trip(A, B, 10, 2);
    expect(await skips()).toEqual({ no_trip: 1 });
  });

  test('a visit the truck drove to twice is not measured', async () => {
    const id = await visit();
    await move(id);
    await drive(id, 10);
    await trip(B, HOME, 25, 3, id);
    expect(await skips()).toEqual({ more_drives: 1 });
  });

  test('a visit moved again, and one side of a swap, are left out', async () => {
    const again = await visit();
    await move(again, { new_scheduled_date: '2026-12-15' });
    const swapped = await visit();
    await move(swapped, { constraints: { two_way_swap: { partner_id: randomUUID() } } });
    expect(await skips()).toEqual({ moved_again: 1, no_estimate: 1 });
  });

  test('only the last move of a visit counts, and only once it is done', async () => {
    const id = await visit();
    await move(id, { after: 35, created_at: new Date('2026-12-01T09:00:00Z') });
    await move(id, { created_at: new Date('2026-12-05T09:00:00Z') });
    await move(await visit({ status: 'confirmed' }));
    await drive(id, 10);
    const { measured, unmeasured } = await run();
    expect(measured.map((result) => result.planned)).toEqual([30]);
    expect(unmeasured).toEqual([]);
  });

  test('a visit bunched onto another at the same home added no driving; one that only shares the stop is not split', async () => {
    const bunched = await visit();
    const other = await visit();
    await move(bunched, { after: 0 });
    // No drive to the home on record: nothing is claimed.
    expect(await skips()).toEqual({ no_trip: 1 });
    await trip(A, HOME, 10, 1, other);
    expect((await run()).measured[0]).toMatchObject({ planned: 40, actual: 40 });
    await trx('auto_dispatch_audit_logs').del();
    await move(bunched);
    expect(await skips()).toEqual({ shared_stop: 1 });
    // Two drives to the home: they were not one stop.
    await trx('auto_dispatch_audit_logs').del();
    await move(bunched, { after: 0 });
    await trip(B, HOME, 10, 3, bunched);
    expect(await skips()).toEqual({ shared_stop: 1 });
  });

  test('a visit at the customer\'s other property does not share the stop', async () => {
    const properties = [];
    for (const line of ['1 Fixture St', '2 Fixture St']) {
      properties.push((await trx('customer_properties').insert({ customer_id: customerId, address_line1: line, city: 'Bradenton', state: 'FL', zip: '34211' }).returning('id'))[0].id);
    }
    const id = await visit({ property_id: properties[0] });
    await visit({ property_id: properties[1] });
    await move(id);
    await drive(id, 10);
    expect((await run()).measured).toHaveLength(1);
  });

  test('nothing moved says nothing, and a failed read says so', async () => {
    expect(formatPayoffLine(await run(), words)).toBe('');
    const broken = { raw: async () => { throw new Error('down'); } };
    expect(formatPayoffLine(await loadMovePayoff(broken, NOW, { savedMinutes }), words)).toContain('could not be read');
    expect(mockWarn).toHaveBeenCalled();
  });
});
