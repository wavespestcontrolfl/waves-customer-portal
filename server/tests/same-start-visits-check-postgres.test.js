// Same-start visits check on real Postgres (owner 2026-11-19, "build check"): the finder's SQL
// against the migrated schema, one bell's whole life through the schedule-integrity
// watchdog (raise, a new day rings, a fixed day is quiet, the split closes it, a comeback
// rings again), and a new pair for tomorrow, or for later today while its start is ahead, ringing
// past a spent budget (owner 2026-11-19, "A"). Real migrated PostgreSQL and the REAL notification service, synthetic records,
// rolled back after every test (same harness as prepay-coverage-bell-refresh-postgres.test.js).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
// Each lifecycle step runs the whole watchdog against Postgres: well past the 5 s default on a loaded runner.
jest.setTimeout(60000);
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/irrigation-weekly-email', () => ({
  findLawnEmailAudienceGaps: jest.fn(async () => []), findUnstampedRecurringLawnMembers: jest.fn(async () => []),
}));
// The real combined-booking check, wrapped so one test can stand in for a run whose budget it spent.
jest.mock('../services/combined-booking-check', () => {
  const actual = jest.requireActual('../services/combined-booking-check');
  return { ...actual, runCombinedBookingCheck: jest.fn(actual.runCombinedBookingCheck) };
});
const { randomUUID } = require('node:crypto');

postgres('same-start visits check on Postgres', () => {
  let database;
  let trx;
  const TODAY = '2040-01-10';
  const now = new Date('2040-01-10T16:00:00Z');

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    const localCI = ['localhost', '127.0.0.1'].includes(url.hostname);
    const ownedQA = process.env.WAVES_LOCAL_DEV === '1'
      && url.pathname === `/waves_qa_${String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '')}`;
    if (!localCI && !ownedQA) throw new Error('Use disposable CI or this worktree\'s private QA database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    require('../models/db').connection = database;
  });
  beforeEach(async () => {
    trx = await database.transaction();
    require('../models/db').connection = trx;
  });
  afterEach(async () => { if (trx) await trx.rollback(); });
  afterAll(async () => { await database?.destroy(); });

  const customer = async (overrides = {}) => {
    const id = randomUUID();
    await trx('customers').insert({ id, first_name: 'Synthetic', last_name: 'Fixture',
      email: `${id}@example.invalid`, phone: `fixture-${id.slice(0, 8)}`,
      address_line1: '100 Test Lane', city: 'Test City', zip: '00000', active: true, pipeline_stage: 'active_customer', ...overrides });
    return id;
  };
  const technician = async () => {
    const id = randomUUID();
    await trx('technicians').insert({ id, name: 'Sample Tech' });
    return id;
  };
  // Priced, one-hour, non-recurring visits, so no other watchdog class has a finding about them.
  const visit = async (customerId, overrides = {}) => (await trx('scheduled_services').insert({ id: randomUUID(),
    customer_id: customerId, service_type: 'Lawn Care Service', status: 'pending', scheduled_date: '2040-01-15',
    window_start: '10:00', window_end: '11:00', estimated_price: 100, is_recurring: false, ...overrides }).returning('*'))[0];
  // Two visits of one customer on one day: a lawn visit (`shared`), and a pest visit (`shared` + `second`).
  const pair = async (customerId, shared = {}, second = {}) => [
    await visit(customerId, shared),
    await visit(customerId, { ...shared, service_type: 'Pest Control Service', ...second }),
  ];
  const ids = (rows) => rows.map((r) => String(r.id)).sort();

  test('the finder: one customer, one upcoming day (today while the start is ahead), one start, live, one technician or one unassigned', async () => {
    const { _findSameStartVisits, sameStartVisitAlerts, SAME_START_PREFIX } = require('../services/same-start-visits-check');
    const techA = await technician();
    const techB = await technician();
    const live = await customer();
    const inactive = await customer({ active: false });
    const deleted = await customer({ deleted_at: new Date('2040-01-01T12:00:00Z') });
    // Churned out of band, still flagged active: the churned-live-work class says to cancel its visits.
    const churned = await customer({ pipeline_stage: 'churned' });
    const counted = [
      // The same technician; pending and confirmed both count. A booked visit with a
      // leftover hold stamp still counts: a hold has no customer (slot-reservation.js).
      ...(await pair(live, { scheduled_date: '2040-01-15', technician_id: techA }, { status: 'confirmed', reservation_expires_at: new Date('2040-01-10T15:00:00Z') })),
      // One of the two has no technician yet.
      ...(await pair(live, { scheduled_date: '2040-01-16', window_start: '09:00', window_end: '10:00', technician_id: techA }, { technician_id: null })),
      // Three at one start: each visit is one row, not one row per partner.
      ...(await pair(live, { scheduled_date: '2040-01-23' })),
      await visit(live, { scheduled_date: '2040-01-23', service_type: 'Mosquito Service' }),
      // Two technicians' pairs at one start: all four count, as two groups.
      ...(await pair(live, { scheduled_date: '2040-01-24', technician_id: techA })),
      ...(await pair(live, { scheduled_date: '2040-01-24', technician_id: techB })),
    ];
    // One visit each for two technicians plus one unassigned at one start: the finder
    // returns all three (each has a partner), but the unassigned visit's partner is
    // not known until it gets a technician, so they make no group and no day.
    const foundNoGroup = [
      ...(await pair(live, { scheduled_date: '2040-01-28', technician_id: techA }, { technician_id: techB })),
      await visit(live, { scheduled_date: '2040-01-28', service_type: 'Mosquito Service', technician_id: null }),
    ];
    await pair(live, { scheduled_date: '2040-01-17', technician_id: techA }, { technician_id: techB }); // two people working at once
    await pair(live, { scheduled_date: '2040-01-18' }, { status: 'cancelled' });
    await pair(live, { scheduled_date: '2040-01-19' }, { status: 'completed' });
    await pair(live, { scheduled_date: '2040-01-20' }, { window_start: '11:00', window_end: '12:00' }); // already back to back
    // Today counts only while its start is still ahead of the run's clock (09:30 here).
    const todayAhead = await pair(live, { scheduled_date: TODAY, window_start: '13:00', window_end: '14:00', technician_id: techA });
    await pair(live, { scheduled_date: TODAY, window_start: '09:00', window_end: '10:00' }); // already started
    await pair(live, { scheduled_date: TODAY, window_start: '09:30', window_end: '10:30' }); // starts at the clock: not ahead
    await pair(live, { scheduled_date: '2040-01-09' });
    await pair(live, { scheduled_date: '2040-01-21', window_start: null, window_end: null }); // no arrival time
    // The tracker leads `status`: a visit it reads cancelled or complete is not live, whatever its status says.
    await pair(live, { scheduled_date: '2040-01-25' }, { track_state: 'cancelled' });
    await pair(live, { scheduled_date: '2040-01-26', track_state: 'complete' }, { track_state: 'scheduled' });
    await pair(inactive, { scheduled_date: '2040-01-15' });
    await pair(deleted, { scheduled_date: '2040-01-15' });
    await pair(churned, { scheduled_date: '2040-01-15' });

    const mine = new Set([live, inactive, deleted, churned]);
    const rows = (await _findSameStartVisits(TODAY, '09:30')).filter((r) => mine.has(String(r.customer_id)));
    expect(ids(rows)).toEqual(ids([...counted, ...todayAhead, ...foundNoGroup]));
    // Without a clock, today is left out.
    const noClock = (await _findSameStartVisits(TODAY)).filter((r) => mine.has(String(r.customer_id)));
    expect(ids(noClock)).toEqual(ids([...counted, ...foundNoGroup]));

    // The pg DATE and TIME values read back as the calendar day and the wall-clock start.
    const { alerts, failed } = await sameStartVisitAlerts(TODAY, '09:30');
    expect(failed).toBe(false);
    const ours = alerts.filter((a) => mine.has(String(a[3].customer_id)));
    expect(ours.map((a) => a[0])).toEqual([`${SAME_START_PREFIX}${live}`]);
    expect(ours[0][3]).toMatchObject({
      first_date: TODAY, day_count: 5, itemKeys: [TODAY, '2040-01-15', '2040-01-16', '2040-01-23', '2040-01-24'],
    });
    expect(ours[0][2]).toBe('5 days have visits at the same time, first Jan 10 at 1 PM; split each so they run back to back.');
    expect(ours[0][4].detail).toBe('Jan 10 at 1 PM: Lawn Care Service and Pest Control Service.'
      + ' Jan 15 at 10 AM: Lawn Care Service and Pest Control Service.'
      + ' Jan 16 at 9 AM: Lawn Care Service and Pest Control Service.'
      + ' Jan 23 at 10 AM: Lawn Care Service, Mosquito Service and Pest Control Service.'
      + ' Jan 24 at 10 AM: Lawn Care Service and Pest Control Service; at 10 AM, another technician: Lawn Care Service and Pest Control Service.');
  });

  test('a legacy visit group never counts: its services pair neither with each other nor with a separate visit at its start', async () => {
    const { _findSameStartVisits, sameStartVisitAlerts } = require('../services/same-start-visits-check');
    const stop = async (customerId, date) => {
      const id = randomUUID();
      await trx('service_visits').insert({ id, customer_id: customerId, scheduled_date: date, stop_base_key: `fixture-${id}`, created_by: 'test' });
      return id;
    };
    const alone = await customer();
    const beside = await customer();
    await pair(alone, { scheduled_date: '2040-01-15', visit_id: await stop(alone, '2040-01-15') });
    await pair(beside, { scheduled_date: '2040-01-15', visit_id: await stop(beside, '2040-01-15') });
    const separate = await visit(beside, { scheduled_date: '2040-01-15', service_type: 'Mosquito Service' });

    // visit-groups.js owns a group's stop, technician and time (none is live; creation retired 2026-10-22).
    const mine = new Set([alone, beside]);
    expect((await _findSameStartVisits(TODAY)).filter((r) => mine.has(String(r.customer_id)))).toEqual([]);
    expect((await sameStartVisitAlerts(TODAY)).alerts.filter((a) => mine.has(String(a[3].customer_id)))).toEqual([]);
    // The separate visit still pairs with another separate visit at that start.
    const second = await visit(beside, { scheduled_date: '2040-01-15', service_type: 'Tree & Shrub Care Service' });
    const rows = (await _findSameStartVisits(TODAY)).filter((r) => mine.has(String(r.customer_id)));
    expect(ids(rows)).toEqual(ids([separate, second]));
  });

  test('intentional multi_service_booking_split pairs are exempt while an extra accidental 3rd visit at the same start still alerts', async () => {
    const { _findSameStartVisits, sameStartVisitAlerts } = require('../services/same-start-visits-check');
    const tech = await technician();
    const cust = await customer();
    const [v1, v2] = await pair(cust, { scheduled_date: '2040-01-16', technician_id: tech });
    await trx('activity_log').insert({
      customer_id: cust,
      action: 'multi_service_booking_split',
      description: `Split multi-service booking into 2 visits (${v1.id}, ${v2.id}); cents=[36890,21250], target=58140`,
    });
    expect((await _findSameStartVisits(TODAY)).filter((r) => String(r.customer_id) === cust)).toEqual([]);
    expect((await sameStartVisitAlerts(TODAY)).alerts.filter((a) => String(a[3].customer_id) === cust)).toEqual([]);

    const extra = await visit(cust, { scheduled_date: '2040-01-16', technician_id: tech, service_type: 'Mosquito Service' });
    const rows = (await _findSameStartVisits(TODAY)).filter((r) => String(r.customer_id) === cust);
    expect(ids(rows)).toEqual(ids([v1, v2, extra]));
  });

  test('30-day horizon suppresses conflicts >30 days out and alerts once they enter the 30-day window (owner 2026-12-15 "30 DAYS")', async () => {
    const { _findSameStartVisits, sameStartVisitAlerts } = require('../services/same-start-visits-check');
    const tech = await technician();
    const cust = await customer();
    // TODAY is 2040-01-10 -> day +30 is 2040-02-09 (included), day +31 is 2040-02-10 (deferred).
    const inside = await pair(cust, { scheduled_date: '2040-02-09', technician_id: tech });
    const outside = await pair(cust, { scheduled_date: '2040-02-10', technician_id: tech });

    const day0Rows = (await _findSameStartVisits(TODAY)).filter((r) => String(r.customer_id) === cust);
    expect(ids(day0Rows)).toEqual(ids(inside));

    // Advance one calendar day to 2040-01-11 -> 2040-02-10 enters the 30-day window and alerts.
    const day1Rows = (await _findSameStartVisits('2040-01-11')).filter((r) => String(r.customer_id) === cust);
    expect(ids(day1Rows)).toEqual(ids([...inside, ...outside]));
    const { alerts } = await sameStartVisitAlerts('2040-01-11');
    const mine = alerts.find((a) => String(a[3].customer_id) === cust);
    expect(mine[3].itemKeys).toEqual(['2040-02-09', '2040-02-10']);
  });

  test('intentional same-home same-tech co-visit pairs stay silent while 2-property overlaps, duplicate services, stale moves, and 3rd visits still alert (owner 2026-12-15 "KEEP PAIRS")', async () => {
    const { _findSameStartVisits } = require('../services/same-start-visits-check');
    const tech = await technician();
    const cust = await customer();
    const propA = randomUUID();
    const propB = randomUUID();
    await trx('customer_properties').insert([
      { id: propA, customer_id: cust, label: 'Main Home', address_line1: '100 Main St', city: 'Bradenton', state: 'FL', zip: '34205' },
      { id: propB, customer_id: cust, label: 'Rental', address_line1: '102 Main St', city: 'Bradenton', state: 'FL', zip: '34205' },
    ]);

    // 1. Intentional pair: same home, same tech, distinct services, admin/auto_dispatch placement after partner existed -> suppressed.
    const [p1, p2] = await pair(cust, {
      scheduled_date: '2040-01-18', window_start: '11:00', window_end: '12:00', technician_id: tech, property_id: propA,
      created_at: new Date('2040-01-01T12:00:00Z'),
    });
    await trx('reschedule_log').insert({
      scheduled_service_id: p2.id, customer_id: cust, original_date: '2040-01-14', new_date: '2040-01-18',
      new_window: '11:00-12:00', initiated_by: 'auto_dispatch', reason_code: 'co_visit', created_at: new Date('2040-01-05T12:00:00Z'),
    });
    expect((await _findSameStartVisits(TODAY)).filter((r) => String(r.customer_id) === cust)).toEqual([]);

    // 2. Two different properties at the same slot -> MUST alert even if moved by admin.
    const twoProps = [
      await visit(cust, { scheduled_date: '2040-01-19', technician_id: tech, property_id: propA, service_type: 'Lawn Care Service' }),
      await visit(cust, { scheduled_date: '2040-01-19', technician_id: tech, property_id: propB, service_type: 'Pest Control Service' }),
    ];
    await trx('reschedule_log').insert({
      scheduled_service_id: twoProps[1].id, customer_id: cust, original_date: '2040-01-14', new_date: '2040-01-19',
      new_window: '10:00-11:00', initiated_by: 'admin', reason_code: 'manual',
    });

    // 3. Same property, identical service type (duplicate accidental booking) -> MUST alert.
    const dupService = [
      await visit(cust, { scheduled_date: '2040-01-20', technician_id: tech, property_id: propA, service_type: 'Pest Control Service' }),
      await visit(cust, { scheduled_date: '2040-01-20', technician_id: tech, property_id: propA, service_type: 'Pest Control Service' }),
    ];
    await trx('reschedule_log').insert({
      scheduled_service_id: dupService[1].id, customer_id: cust, original_date: '2040-01-14', new_date: '2040-01-20',
      new_window: '10:00-11:00', initiated_by: 'admin', reason_code: 'manual',
    });

    // 4. Stale reschedule_log predating a later accidental booking -> MUST alert.
    const olderMoved = await visit(cust, {
      scheduled_date: '2040-01-21', technician_id: tech, property_id: propA, service_type: 'Lawn Care Service',
      created_at: new Date('2040-01-01T12:00:00Z'),
    });
    await trx('reschedule_log').insert({
      scheduled_service_id: olderMoved.id, customer_id: cust, original_date: '2040-01-14', new_date: '2040-01-21',
      new_window: '10:00-11:00', initiated_by: 'auto_dispatch', reason_code: 'route', created_at: new Date('2040-01-02T12:00:00Z'),
    });
    const laterAccidental = await visit(cust, {
      scheduled_date: '2040-01-21', technician_id: tech, property_id: propA, service_type: 'Pest Control Service',
      created_at: new Date('2040-01-08T12:00:00Z'),
    });

    // 5. Date-only move (new_window null) matches only its preserved original_window, never a different later start time.
    const dateOnlyMismatch = await pair(cust, {
      scheduled_date: '2040-01-22', window_start: '13:00', window_end: '14:00', technician_id: tech, property_id: propA,
      created_at: new Date('2040-01-01T12:00:00Z'),
    });
    await trx('reschedule_log').insert({
      scheduled_service_id: dateOnlyMismatch[1].id, customer_id: cust, original_date: '2040-01-14', new_date: '2040-01-22',
      original_window: '09:00-10:00', new_window: null, initiated_by: 'admin', reason_code: 'manual', created_at: new Date('2040-01-05T12:00:00Z'),
    });

    // 6. Superseded intentional placement followed by a later customer move -> MUST alert.
    const supersededPair = await pair(cust, {
      scheduled_date: '2040-01-23', window_start: '14:00', window_end: '15:00', technician_id: tech, property_id: propA,
      created_at: new Date('2040-01-01T12:00:00Z'),
    });
    await trx('reschedule_log').insert([
      {
        scheduled_service_id: supersededPair[1].id, customer_id: cust, original_date: '2040-01-14', new_date: '2040-01-23',
        original_window: '10:00-11:00', new_window: '14:00-15:00', initiated_by: 'auto_dispatch', reason_code: 'co_visit',
        created_at: new Date('2040-01-04T12:00:00Z'),
      },
      {
        scheduled_service_id: supersededPair[1].id, customer_id: cust, original_date: '2040-01-23', new_date: '2040-01-23',
        original_window: '14:00-15:00', new_window: '15:00-16:00', initiated_by: 'customer_self_serve', reason_code: 'customer',
        created_at: new Date('2040-01-06T12:00:00Z'),
      },
    ]);

    // 7. Adding a 3rd live visit onto the intentional pair (p1, p2) -> ALL 3 must alert.
    const thirdVisit = await visit(cust, {
      scheduled_date: '2040-01-18', window_start: '11:00', window_end: '12:00', technician_id: tech, property_id: propA,
      service_type: 'Mosquito Service',
    });

    const rows = (await _findSameStartVisits(TODAY)).filter((r) => String(r.customer_id) === cust);
    expect(ids(rows)).toEqual(ids([...twoProps, ...dupService, olderMoved, laterAccidental, ...dateOnlyMismatch, ...supersededPair, p1, p2, thirdVisit]));
  });

  test('one bell through the watchdog: raised, a new day rings, a fixed day is quiet, the split closes it, a comeback rings', async () => {
    const { runInner } = require('../services/schedule-integrity-watchdog');
    const tech = await technician();
    const customerId = await customer();
    const key = `same-start-visits:${customerId}`;
    const bells = () => trx('notifications').where({ recipient_type: 'admin' }).whereRaw("metadata->>'dedupeKey' = ?", [key]);
    const markRead = async (at) => { await trx('notifications').where({ recipient_type: 'admin' }).whereRaw("metadata->>'dedupeKey' = ?", [key]).update({ read_at: at }); };
    const [, jan15Pest] = await pair(customerId, { scheduled_date: '2040-01-15', technician_id: tech });

    // 1. Raised.
    const first = await runInner({ now });
    expect(first.sameStartCheckFailed).toBe(false);
    const [raised, ...extra] = await bells();
    expect(extra).toHaveLength(0);
    expect(raised.title).toBe("Schedule — split Synthetic Fixture's visits at the same time");
    expect(raised.body).toBe('2 visits start at 10 AM on Jan 15; split them so they run back to back.');
    expect(raised.detail).toBe('Jan 15 at 10 AM: Lawn Care Service and Pest Control Service.');
    expect(raised.link).toBe(`/admin/dispatch?tab=schedule&date=2040-01-15&appointment=${jan15Pest.id}`);
    expect(raised.read_at).toBeNull();
    expect(raised.metadata).toMatchObject({
      dedupeKey: key, customer_id: customerId, itemKeys: ['2040-01-15'], area: 'Schedule', severity: 'needs-you',
      subject: { type: 'customer', id: customerId }, doneWhen: 'visits_start_apart', who: 'person',
    });

    // 2. A day the bell did not list joins: the same row rings again, and moves to the top of
    // the newest-first bell (bumpOnRefresh). now() is fixed inside this test's transaction,
    // so the row is backdated first.
    await markRead(new Date('2040-01-10T17:00:00Z'));
    const beforeRing = new Date('2026-01-01T12:00:00Z');
    await trx('notifications').where({ id: raised.id }).update({ created_at: beforeRing });
    const [jan22Lawn, jan22Pest] = await pair(customerId, { scheduled_date: '2040-01-22', window_start: '11:00', window_end: '12:00', technician_id: tech });
    await runInner({ now });
    const [rang, ...extra2] = await bells();
    expect(extra2).toHaveLength(0);
    expect(rang.id).toBe(raised.id);
    expect(rang.read_at).toBeNull();
    expect(rang.body).toBe('2 days have visits at the same time, first Jan 15 at 10 AM; split each so they run back to back.');
    expect(rang.metadata.itemKeys).toEqual(['2040-01-15', '2040-01-22']);
    expect(new Date(rang.created_at).getTime()).toBeGreaterThan(beforeRing.getTime());

    // 3. One day is split: the bell updates quietly (read state, last ring and place kept).
    const readAt = new Date('2040-01-10T18:00:00Z');
    await markRead(readAt);
    const beforeQuiet = new Date('2026-02-01T12:00:00Z');
    await trx('notifications').where({ id: raised.id }).update({ created_at: beforeQuiet });
    await trx('scheduled_services').where({ id: jan15Pest.id }).update({ window_start: '11:00', window_end: '12:00' });
    await runInner({ now });
    const [quiet] = await bells();
    expect(quiet.id).toBe(raised.id);
    expect(quiet.body).toBe('2 visits start at 11 AM on Jan 22; split them so they run back to back.');
    expect(quiet.link).toBe(`/admin/dispatch?tab=schedule&date=2040-01-22&appointment=${jan22Pest.id}`);
    expect(new Date(quiet.read_at).toISOString()).toBe(readAt.toISOString());
    expect(quiet.metadata.rungAt).toBe(rang.metadata.rungAt);
    expect(quiet.metadata.itemKeys).toEqual(['2040-01-22']);
    expect(quiet.done_at).toBeNull();
    expect(new Date(quiet.created_at).toISOString()).toBe(beforeQuiet.toISOString());

    // 3b. A visit on the listed day is replaced (cancelled, the same service booked again at that
    // start): only the visits change (itemSetHash), and the bell updates them quietly.
    await trx('scheduled_services').where({ id: jan22Lawn.id }).update({ status: 'cancelled' });
    const jan22LawnAgain = await visit(customerId, { scheduled_date: '2040-01-22', window_start: '11:00', window_end: '12:00', technician_id: tech });
    await runInner({ now });
    const [replaced, ...extra3] = await bells();
    expect(extra3).toHaveLength(0);
    expect(replaced.id).toBe(raised.id);
    expect([replaced.body, replaced.link, replaced.detail]).toEqual([quiet.body, quiet.link, quiet.detail]);
    expect(replaced.metadata.visit_ids).toEqual([String(jan22LawnAgain.id), String(jan22Pest.id)]);
    expect(replaced.metadata.itemSetHash).not.toBe(quiet.metadata.itemSetHash);
    expect(new Date(replaced.read_at).toISOString()).toBe(readAt.toISOString());
    expect(replaced.metadata.rungAt).toBe(rang.metadata.rungAt);

    // 4. The last day is split: the bell closes itself.
    await trx('scheduled_services').where({ id: jan22Pest.id }).update({ window_start: '12:00', window_end: '13:00' });
    await runInner({ now });
    const [closed] = await bells();
    expect(closed.id).toBe(raised.id);
    expect(closed.metadata).toMatchObject({ autoCleared: true, autoClearedReason: 'no upcoming visits at the same time' });
    expect(closed.done_at).not.toBeNull();

    // 5. The pair comes back: the same row rings again, unread and not done.
    await trx('scheduled_services').where({ id: jan22Pest.id }).update({ window_start: '11:00', window_end: '12:00' });
    await runInner({ now });
    const [back, ...extra5] = await bells();
    expect(extra5).toHaveLength(0);
    expect(back.id).toBe(raised.id);
    expect(back.read_at).toBeNull();
    expect(back.done_at).toBeNull();
    expect(back.metadata).toMatchObject({ autoCleared: false, recurrenceGeneration: 1 });
  });

  test('a spent budget never holds a new pair for tomorrow, or for later today while its start is ahead: it rings; a pair that started gets no bell; a pair on a later day waits for a later run (owner 2026-11-19, "A")', async () => {
    const { runInner } = require('../services/schedule-integrity-watchdog');
    const { runCombinedBookingCheck } = require('../services/combined-booking-check');
    const tech = await technician();
    const tomorrowCustomer = await customer();
    const laterCustomer = await customer({ first_name: 'Sample', last_name: 'Later' });
    const todayCustomer = await customer({ first_name: 'Sample', last_name: 'Today' });
    const startedCustomer = await customer({ first_name: 'Sample', last_name: 'Started' });
    await pair(tomorrowCustomer, { scheduled_date: '2040-01-11', technician_id: tech });
    await pair(laterCustomer, { scheduled_date: '2040-01-12', window_start: '13:00', window_end: '14:00', technician_id: tech });
    // The run's clock is 11 AM Eastern (`now`): 1 PM today is still ahead; 9 AM has started.
    await pair(todayCustomer, { scheduled_date: TODAY, window_start: '13:00', window_end: '14:00', technician_id: tech });
    await pair(startedCustomer, { scheduled_date: TODAY, window_start: '09:00', window_end: '10:00', technician_id: tech });
    const bell = async (customerId) => (await trx('notifications').where({ recipient_type: 'admin' })
      .whereRaw("metadata->>'dedupeKey' = ?", [`same-start-visits:${customerId}`]))[0];

    // The combined-booking check spent the run's ten rings.
    runCombinedBookingCheck.mockResolvedValueOnce({ checked: 10, ok: 0, problems: 10, deferred: 0, skipped: 0, failed: 0, held: 0, rings: 10 });
    await runInner({ now });
    const rang = await bell(tomorrowCustomer);
    expect(rang).toMatchObject({ read_at: null, done_at: null });
    expect(rang.metadata).toMatchObject({ itemKeys: ['2040-01-11'], severity: 'needs-you' });
    expect(rang.metadata.feed).toBeUndefined();
    expect(await bell(todayCustomer)).toMatchObject({ read_at: null, done_at: null, metadata: expect.objectContaining({ itemKeys: [TODAY] }) });
    expect(await bell(laterCustomer)).toBeUndefined();

    // The next run has rings left: the later pair rings then. The started pair never does.
    await runInner({ now });
    expect((await bell(laterCustomer)).metadata.itemKeys).toEqual(['2040-01-12']);
    expect(await bell(startedCustomer)).toBeUndefined();
  });

  test('a day past the ten listed still counts: moving it rings the bell again; a second start on a listed day is quiet', async () => {
    const { runInner } = require('../services/schedule-integrity-watchdog');
    const tech = await technician();
    const customerId = await customer();
    const key = `same-start-visits:${customerId}`;
    const bell = async () => (await trx('notifications').where({ recipient_type: 'admin' }).whereRaw("metadata->>'dedupeKey' = ?", [key]))[0];
    const markRead = (at) => trx('notifications').where({ recipient_type: 'admin' }).whereRaw("metadata->>'dedupeKey' = ?", [key]).update({ read_at: at });
    const dates = Array.from({ length: 11 }, (_, i) => `2040-01-${String(15 + i).padStart(2, '0')}`);
    const pairs = [];
    for (const date of dates) pairs.push(await pair(customerId, { scheduled_date: date, technician_id: tech }));

    await runInner({ now });
    const raised = await bell();
    expect(raised.body).toBe('11 days have visits at the same time, first Jan 15 at 10 AM; split each so they run back to back.');
    expect(raised.detail).toMatch(/ Jan 24 at 10 AM: Lawn Care Service and Pest Control Service\. And 1 more day\.$/);
    expect(raised.metadata.itemKeys).toEqual(dates);

    // The eleventh day (not in the detail) moves to another day: the why, detail and link read the same, the bell rings.
    await markRead(new Date('2040-01-10T17:00:00Z'));
    await trx('scheduled_services').whereIn('id', pairs[10].map((v) => v.id)).update({ scheduled_date: '2040-02-01' });
    await runInner({ now });
    const moved = await bell();
    expect(moved.id).toBe(raised.id);
    expect([moved.body, moved.detail, moved.link]).toEqual([raised.body, raised.detail, raised.link]);
    expect(moved.metadata.itemKeys).toEqual([...dates.slice(0, 10), '2040-02-01']);
    expect(moved.read_at).toBeNull();

    // A second pair at another start on a day already listed: the detail grows, the bell stays read.
    const readAt = new Date('2040-01-10T18:00:00Z');
    await markRead(readAt);
    await pair(customerId, { scheduled_date: '2040-01-15', window_start: '13:00', window_end: '14:00', technician_id: tech });
    await runInner({ now });
    const grown = await bell();
    expect(grown.id).toBe(raised.id);
    expect(grown.detail).toMatch(/^Jan 15 at 10 AM: Lawn Care Service and Pest Control Service; at 1 PM: Lawn Care Service and Pest Control Service\. /);
    expect(new Date(grown.read_at).toISOString()).toBe(readAt.toISOString());
    expect(grown.metadata.rungAt).toBe(moved.metadata.rungAt);
  });
});
