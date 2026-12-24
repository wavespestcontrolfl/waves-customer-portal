// Real migrated PostgreSQL, synthetic records, rolled back after every test.
// GATE_VISIT_HOLD (owner 2026-11-27, "build hold"): a visit the customer asked us to hold. This suite proves the
// writers, the series close (skipped, no make-up visit, no text), the single day-14 bell, the occupancy and day-feed
// filters, the rebooker backstop and the customer-message guard against real tables. The gate is read at call time.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  Object.defineProperty(db, 'client', { get: () => db.connection.client });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');

jest.setTimeout(120000);

const { etDateString, addETDays } = require('../utils/datetime-et');

// Fixture dates come from the Eastern calendar, the zone the sweep and the release check compare in.
const ymdOffset = (days) => etDateString(addETDays(new Date(), days));

postgres('visit on hold on PostgreSQL', () => {
  let database;
  let trx;
  let hold;
  let customerId;
  const priorGate = process.env.GATE_VISIT_HOLD;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    const url = new URL(connection);
    const localCI = ['localhost', '127.0.0.1'].includes(url.hostname);
    const ownedQA = process.env.WAVES_LOCAL_DEV === '1'
      && url.pathname === `/waves_qa_${String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '')}`;
    if (!localCI && !ownedQA) throw new Error('Use disposable CI or this worktree\'s private QA database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
    require('../models/db').connection = database;
    hold = require('../services/visit-hold');
  });

  beforeEach(async () => {
    process.env.GATE_VISIT_HOLD = 'true';
    trx = await database.transaction();
    require('../models/db').connection = trx;
    customerId = randomUUID();
    await trx('customers').insert({
      id: customerId, first_name: 'Synthetic', last_name: 'Hold', email: `${customerId}@example.invalid`,
      phone: `fixture-${customerId.slice(0, 8)}`,
    });
  });

  afterEach(async () => {
    if (trx) await trx.rollback();
    if (priorGate === undefined) delete process.env.GATE_VISIT_HOLD; else process.env.GATE_VISIT_HOLD = priorGate;
  });
  afterAll(async () => { await database?.destroy(); });

  async function visit(over = {}) {
    const id = randomUUID();
    await trx('scheduled_services').insert({
      id, customer_id: customerId, scheduled_date: ymdOffset(5), service_type: 'Quarterly Pest Control',
      status: 'confirmed', window_start: '09:00', window_end: '11:00', ...over,
    });
    return id;
  }
  const row = (id) => trx('scheduled_services').where({ id }).first();

  const seriesOf = async (heldDate, nextDate, { nextStatus = 'confirmed' } = {}) => {
    const parent = randomUUID();
    await trx('scheduled_services').insert({
      id: parent, customer_id: customerId, scheduled_date: heldDate, service_type: 'Quarterly Pest Control', status: 'confirmed',
      is_recurring: true, recurring_pattern: 'quarterly',
    });
    const next = await visit({
      scheduled_date: nextDate, status: nextStatus, is_recurring: true, recurring_parent_id: parent, recurring_pattern: 'quarterly',
    });
    return { held: parent, next };
  };

  describe('putVisitOnHold and releaseVisitHold', () => {
    test('a hold stamps the four columns, trims the note, and a second hold changes nothing', async () => {
      const id = await visit();
      const first = await hold.putVisitOnHold({ visitId: id, note: `  will call ${'x'.repeat(400)}  ` });
      expect(first.changed).toBe(true);
      const held = await row(id);
      expect(held.held_at).not.toBeNull();
      expect(held.hold_released_at).toBeNull();
      expect(held.hold_note.length).toBe(280);
      expect(held.hold_note.startsWith('will call')).toBe(true);
      const again = await hold.putVisitOnHold({ visitId: id, note: 'other' });
      expect(again.changed).toBe(false);
      expect((await row(id)).hold_note).toBe(held.hold_note);
    });

    test('only a pending or confirmed visit can be held', async () => {
      for (const status of ['completed', 'cancelled', 'en_route', 'on_site', 'skipped']) {
        const id = await visit({ status });
        await expect(hold.putVisitOnHold({ visitId: id })).rejects.toMatchObject({ status: 409, code: 'not_holdable' });
      }
    });

    test('gate off: the writers answer 404 and no reader looks at the column', async () => {
      const id = await visit();
      process.env.GATE_VISIT_HOLD = 'false';
      await expect(hold.putVisitOnHold({ visitId: id })).rejects.toMatchObject({ status: 404, code: 'visit_hold_off' });
      await trx('scheduled_services').where({ id }).update({ held_at: new Date() });
      expect(hold.rowIsHeld(await row(id))).toBe(false);
      expect(await hold.isVisitHeld(id)).toBe(false);
      expect(hold.excludeHeld(trx('scheduled_services as ss'), 'ss').toQuery()).not.toMatch(/held_at/);
      expect(hold.heldSqlGuard('ss')).toBe('');
    });

    test('release clears the hold, keeps the date, and is idempotent', async () => {
      const id = await visit();
      const date = (await row(id)).scheduled_date;
      await hold.putVisitOnHold({ visitId: id, note: 'x' });
      expect((await hold.releaseVisitHold({ visitId: id })).changed).toBe(true);
      const released = await row(id);
      expect(released.held_at).toBeNull();
      expect(released.hold_released_at).not.toBeNull();
      expect(released.scheduled_date).toEqual(date);
      expect(released.status).toBe('confirmed');
      expect((await hold.releaseVisitHold({ visitId: id })).changed).toBe(false);
    });

    test('a technician hold re-checks ownership on the locked row: another technician is refused, the owner is let in', async () => {
      const techA = randomUUID();
      const techB = randomUUID();
      await trx('technicians').insert([
        { id: techA, name: 'Tech A', employment_status: 'active', field_dispatchable: true, active: true },
        { id: techB, name: 'Tech B', employment_status: 'active', field_dispatchable: true, active: true },
      ]);
      const id = await visit({ technician_id: techB });
      const asTech = (technicianId) => ({ techRole: 'technician', technicianId });
      await expect(hold.putVisitOnHold({ visitId: id, scopeReq: asTech(techA) })).rejects.toMatchObject({ status: 404 });
      expect((await row(id)).held_at).toBeNull();
      expect((await hold.putVisitOnHold({ visitId: id, scopeReq: asTech(techB) })).changed).toBe(true);
      const other = await visit({ technician_id: techB });
      expect((await hold.putVisitOnHold({ visitId: other, scopeReq: { techRole: 'admin' } })).changed).toBe(true);
    });

    test('release refuses a slot booked while the visit was held, and keeps it held; a free slot releases', async () => {
      const date = ymdOffset(8);
      const id = await visit({ scheduled_date: date, window_start: '09:00', window_end: '11:00' });
      await hold.putVisitOnHold({ visitId: id });
      const other = await visit({ scheduled_date: date, window_start: '10:00', window_end: '12:00' });
      await expect(hold.releaseVisitHold({ visitId: id })).rejects.toMatchObject({ status: 409, code: 'SLOT_TAKEN' });
      expect((await row(id)).held_at).not.toBeNull();
      await trx('scheduled_services').where({ id: other }).update({ status: 'cancelled' });
      expect((await hold.releaseVisitHold({ visitId: id })).changed).toBe(true);
    });

    test('the projection helper names held_at only while the gate is live', () => {
      expect(hold.heldColumn()).toEqual(['held_at']);
      expect(hold.heldColumn('ss.')).toEqual(['ss.held_at']);
      process.env.GATE_VISIT_HOLD = 'false';
      expect(hold.heldColumn()).toEqual([]);
    });

    test('release uses the booking span of a visit with no end time: a start plus its duration blocks an overlapping booking', async () => {
      const date = ymdOffset(8);
      const id = await visit({ scheduled_date: date, window_start: '09:00', window_end: null, estimated_duration_minutes: 120 });
      await hold.putVisitOnHold({ visitId: id });
      const other = await visit({ scheduled_date: date, window_start: '10:00', window_end: '11:00' });
      await expect(hold.releaseVisitHold({ visitId: id })).rejects.toMatchObject({ status: 409, code: 'SLOT_TAKEN' });
      await trx('scheduled_services').where({ id: other }).update({ status: 'cancelled' });
      expect((await hold.releaseVisitHold({ visitId: id })).changed).toBe(true);
    });

    test('release refuses when the visit changed between the unlocked read and the lock', async () => {
      const occupancy = require('../services/scheduling/occupancy');
      const id = await visit({ scheduled_date: ymdOffset(8) });
      await hold.putVisitOnHold({ visitId: id });
      const real = occupancy.acquireOccupancyLock;
      jest.spyOn(occupancy, 'acquireOccupancyLock').mockImplementation(async (...args) => {
        await real(...args);
        await trx('scheduled_services').where({ id }).update({ held_at: new Date(Date.now() + 1000), window_start: '13:00', window_end: '15:00' });
      });
      try {
        await expect(hold.releaseVisitHold({ visitId: id })).rejects.toMatchObject({ status: 409, code: 'hold_changed' });
      } finally { occupancy.acquireOccupancyLock.mockRestore(); }
      expect((await row(id)).held_at).not.toBeNull();
    });

    test('with multi-technician confirm on, another technician\'s booking does not block the release', async () => {
      const techA = randomUUID();
      const techB = randomUUID();
      await trx('technicians').insert([
        { id: techA, name: 'Tech A', employment_status: 'active', field_dispatchable: true, active: true },
        { id: techB, name: 'Tech B', employment_status: 'active', field_dispatchable: true, active: true },
      ]);
      const date = ymdOffset(8);
      const id = await visit({ scheduled_date: date, technician_id: techA });
      await hold.putVisitOnHold({ visitId: id });
      await visit({ scheduled_date: date, technician_id: techB });
      const prior = process.env.GATE_MULTI_TECH_CONFIRM;
      process.env.GATE_MULTI_TECH_CONFIRM = 'true';
      try {
        expect((await hold.releaseVisitHold({ visitId: id })).changed).toBe(true);
      } finally { if (prior === undefined) delete process.env.GATE_MULTI_TECH_CONFIRM; else process.env.GATE_MULTI_TECH_CONFIRM = prior; }
    });

    test('an unclaimed estimate reservation cannot be held; an address-only visit can', async () => {
      const reservation = await visit({ customer_id: null, reservation_expires_at: new Date(Date.now() + 3600000) });
      await expect(hold.putVisitOnHold({ visitId: reservation })).rejects.toMatchObject({ status: 409, code: 'not_holdable' });
      const addressOnly = await visit({ customer_id: null });
      expect((await hold.putVisitOnHold({ visitId: addressOnly })).changed).toBe(true);
    });

    test('the office list reads held visits oldest first', async () => {
      const a = await visit();
      const b = await visit();
      await trx('scheduled_services').where({ id: b }).update({ held_at: new Date(Date.now() - 3 * 86400000), hold_note: 'older' });
      await trx('scheduled_services').where({ id: a }).update({ held_at: new Date() });
      const list = await hold.listHeldVisits({ conn: trx });
      const mine = list.filter((r) => [a, b].includes(r.id));
      expect(mine.map((r) => r.id)).toEqual([b, a]);
      expect(mine[0]).toMatchObject({ holdNote: 'older', daysOnHold: 3, customerName: 'Synthetic Hold' });
    });
  });

  describe('readers', () => {
    test('a held visit blocks no time slot', async () => {
      const { findConflictingVisits } = require('../services/scheduling/occupancy');
      const date = ymdOffset(6);
      const id = await visit({ scheduled_date: date, window_start: '09:00', window_end: '11:00' });
      const probe = () => findConflictingVisits({ db: trx, date, windowStart: '09:00', windowEnd: '11:00' });
      expect((await probe()).map((r) => r.id)).toContain(id);
      await hold.putVisitOnHold({ visitId: id });
      expect((await probe()).map((r) => r.id)).not.toContain(id);
      await hold.releaseVisitHold({ visitId: id });
      expect((await probe()).map((r) => r.id)).toContain(id);
    });

    test('the estimate slot picker offers the hour of a held visit', async () => {
      const { filterCollidingSlots } = require('../services/estimate-slot-availability');
      const date = ymdOffset(9);
      const id = await visit({ scheduled_date: date, window_start: '09:00', window_end: '11:00' });
      const slot = { date, windowStart: '09:00', windowEnd: '11:00', techId: null };
      const offered = async () => (await filterCollidingSlots([slot], { dateFrom: date, dateTo: date, conn: trx })).length;
      expect(await offered()).toBe(0);
      await hold.putVisitOnHold({ visitId: id });
      expect(await offered()).toBe(1);
    });

    test('the day-stops scaffold used by route views and the optimizer skips a held visit', async () => {
      const { dayStopsQuery } = require('../services/scheduling/day-stops');
      const date = ymdOffset(7);
      const id = await visit({ scheduled_date: date });
      const stops = () => dayStopsQuery(trx, { dateStr: date, excludeStatuses: ['cancelled'], select: ['scheduled_services.id'] });
      expect((await stops()).map((r) => r.id)).toContain(id);
      await hold.putVisitOnHold({ visitId: id });
      expect((await stops()).map((r) => r.id)).not.toContain(id);
    });
  });

  describe('the mover backstop', () => {
    test('the tracker never goes en route or on property for a held visit', async () => {
      const { markEnRoute, markOnProperty } = require('../services/track-transitions');
      const techId = randomUUID();
      await trx('technicians').insert({ id: techId, name: 'Tech T' });
      const id = await visit({ scheduled_date: ymdOffset(0), technician_id: techId });
      await hold.putVisitOnHold({ visitId: id });
      expect(await markEnRoute(id, { allowFutureDate: true })).toMatchObject({ ok: false, reason: 'visit_on_hold' });
      expect(await markOnProperty(id, { allowFutureDate: true })).toMatchObject({ ok: false, reason: 'visit_on_hold' });
      expect((await row(id)).track_state).toBe('scheduled');
    });

    test('a visit moving into a held visit\'s hour is not refused by the technician-overlap probe', async () => {
      const SmartRebooker = require('../services/rebooker');
      const techId = randomUUID();
      await trx('technicians').insert({ id: techId, name: 'Tech T', employment_status: 'active', field_dispatchable: true, active: true });
      const date = ymdOffset(10);
      const heldId = await visit({ scheduled_date: date, technician_id: techId, window_start: '09:00', window_end: '11:00' });
      await hold.putVisitOnHold({ visitId: heldId });
      const moving = await visit({ scheduled_date: ymdOffset(6), technician_id: techId, window_start: '13:00', window_end: '15:00' });
      await SmartRebooker.reschedule(moving, date, { start: '09:00', end: '11:00' }, 'admin', 'admin', { seriesPolicy: 'single' });
      expect((await row(moving)).window_start).toMatch(/^09:00/);
      expect((await row(heldId)).held_at).not.toBeNull();
    });

    test('a hold placed after the no-show scan, read under the row lock, is no customer no-show', async () => {
      const missedAppointment = require('../services/workflows/missed-appointment');
      const id = await visit({ scheduled_date: ymdOffset(0) });
      const scanned = await row(id);
      await hold.putVisitOnHold({ visitId: id });
      expect(await missedAppointment.onSkip(id, 'no_show', trx, { scanned })).toEqual({ action: 'stale_candidate' });
      expect(await trx('reschedule_log').where({ scheduled_service_id: id }).count('* as n').first()).toMatchObject({ n: '0' });
    });

    test('the next-visit preview skips a held sibling the writer would not move', async () => {
      const { loadNextVisitSweep } = require('../services/rebooker');
      const { held: parent, next: first } = await seriesOf(ymdOffset(20), ymdOffset(110));
      const second = await visit({ scheduled_date: ymdOffset(200), is_recurring: true, recurring_parent_id: parent, recurring_pattern: 'quarterly' });
      expect((await loadNextVisitSweep(trx, parent)).next.id).toBe(first);
      await trx('scheduled_services').where({ id: first }).update({ held_at: new Date() });
      expect((await loadNextVisitSweep(trx, parent)).next.id).toBe(second);
    });

    test('the guard refuses an automatic move and writes nothing; a person\'s move is let through still held', async () => {
      const id = await visit();
      await hold.putVisitOnHold({ visitId: id, note: 'keep' });
      await expect(hold.guardHeldMove(id, { releaseHold: false })).rejects.toMatchObject({ status: 409, code: 'VISIT_ON_HOLD' });
      expect(await hold.guardHeldMove(id, { releaseHold: true })).toBe(true);
      expect((await row(id)).held_at).not.toBeNull();
      expect(await hold.guardHeldMove(await visit(), { releaseHold: true })).toBe(false);
    });

    test('a person\'s reschedule releases the hold in the same write; a refused one leaves it held', async () => {
      const SmartRebooker = require('../services/rebooker');
      const id = await visit();
      await hold.putVisitOnHold({ visitId: id, note: 'keep' });
      await expect(SmartRebooker.reschedule(id, ymdOffset(-3), { start: '09:00', end: '11:00' }, 'admin', 'admin', { releaseHold: true }))
        .rejects.toMatchObject({ code: 'INVALID_DATE' });
      expect((await row(id)).held_at).not.toBeNull();
      const target = ymdOffset(12);
      await SmartRebooker.reschedule(id, target, { start: '13:00', end: '15:00' }, 'admin', 'admin', { releaseHold: true, seriesPolicy: 'single' });
      const moved = await row(id);
      expect(moved.held_at).toBeNull();
      expect(moved.hold_released_at).not.toBeNull();
      expect(String(moved.scheduled_date.toISOString?.().slice(0, 10) || moved.scheduled_date).slice(0, 10)).toBe(target);
    });

    test('the move write fences held_at: a hold that commits after the guard read stops an automatic move', async () => {
      const SmartRebooker = require('../services/rebooker');
      const id = await visit();
      const realGuard = hold.guardHeldMove;
      // the guard reads "not held", then the technician's hold commits before the move's own UPDATE
      jest.spyOn(hold, 'guardHeldMove').mockImplementation(async (...args) => {
        const out = await realGuard(...args);
        await hold.putVisitOnHold({ visitId: id });
        return out;
      });
      try {
        await expect(SmartRebooker.reschedule(id, ymdOffset(12), { start: '13:00', end: '15:00' }, 'auto_dispatch', 'auto_dispatch', { seriesPolicy: 'single' }))
          .rejects.toBeTruthy();
      } finally { hold.guardHeldMove.mockRestore(); }
      const after = await row(id);
      expect(after.held_at).not.toBeNull();
      expect(String(after.scheduled_date.toISOString?.().slice(0, 10) || after.scheduled_date).slice(0, 10)).toBe(ymdOffset(5));
    });

    test('an office move through the Intelligence Bar ends the hold, and stamps the release only on a held visit', async () => {
      const { writeMovedStop } = require('../services/intelligence-bar/schedule-tools')._private;
      const move = async (id, dateStr) => {
        const s = await row(id);
        const c = { s, observedDate: ymdOffset(5), oldDate: ymdOffset(5), wasLive: false, liveReset: {} };
        await writeMovedStop(trx, c, dateStr, null, undefined);
      };
      const heldId = await visit();
      await hold.putVisitOnHold({ visitId: heldId });
      await move(heldId, ymdOffset(11));
      const freed = await row(heldId);
      expect(freed.held_at).toBeNull();
      expect(freed.hold_released_at).not.toBeNull();
      const plainId = await visit();
      await move(plainId, ymdOffset(11));
      expect((await row(plainId)).hold_released_at).toBeNull();
    });

    test('a held non-anchor sibling is counted but never moved by a series sweep', () => {
      const rows = [{ id: 'a', status: 'confirmed', held_at: null }, { id: 'b', status: 'confirmed', held_at: new Date() }, { id: 'c', status: 'pending', held_at: new Date() }];
      const marked = hold.markHeldSiblings(rows, 'c');
      expect(marked.map((r) => r.status)).toEqual(['confirmed', hold.HELD_SIBLING_STATUS, 'pending']);
    });

    test('the status writer refuses en_route, on_site and completed for a held visit; skipped and cancelled stay open', async () => {
      const { transitionJobStatus } = require('../services/job-status');
      const id = await visit();
      await hold.putVisitOnHold({ visitId: id });
      for (const toStatus of ['en_route', 'on_site', 'completed']) {
        await expect(transitionJobStatus({ jobId: id, fromStatus: 'confirmed', toStatus, transitionedBy: null, trx }))
          .rejects.toMatchObject({ code: 'VISIT_ON_HOLD' });
      }
      expect((await row(id)).status).toBe('confirmed');
    });
  });

  describe('the customer-message guard', () => {
    const { _internals } = require('../services/messaging/send-customer-message');
    const input = (over = {}) => ({ audience: 'customer', purpose: 'appointment_reminder_24h', channel: 'sms', metadata: {}, ...over });

    test('blocks an automated message about a held visit, not about another visit', async () => {
      const heldId = await visit();
      const otherId = await visit();
      await hold.putVisitOnHold({ visitId: heldId });
      expect(await _internals.visitHoldBlocksSend(input({ appointmentId: heldId }))).toBe(true);
      expect(await _internals.visitHoldBlocksSend(input({ purpose: 'billing', metadata: { scheduled_service_id: heldId } }))).toBe(true);
      expect(await _internals.visitHoldBlocksSend(input({ metadata: { linked_scheduled_service_ids: [otherId, heldId] } }))).toBe(true);
      expect(await _internals.visitHoldBlocksSend(input({ appointmentId: otherId }))).toBe(false);
      expect(await _internals.visitHoldBlocksSend(input({}))).toBe(false);
    });

    test('a cancellation notice, a typed text and an internal message still go', async () => {
      const heldId = await visit();
      await hold.putVisitOnHold({ visitId: heldId });
      expect(await _internals.visitHoldBlocksSend(input({ purpose: 'appointment_cancellation', appointmentId: heldId }))).toBe(false);
      expect(await _internals.visitHoldBlocksSend(input({ appointmentId: heldId, metadata: { humanAuthored: true } }))).toBe(false);
      expect(await _internals.visitHoldBlocksSend(input({ appointmentId: heldId, audience: 'internal' }))).toBe(false);
    });

    test('gate off: nothing is held', async () => {
      const heldId = await visit();
      await hold.putVisitOnHold({ visitId: heldId });
      process.env.GATE_VISIT_HOLD = 'false';
      expect(await _internals.visitHoldBlocksSend(input({ appointmentId: heldId }))).toBe(false);
    });
  });

  describe('the daily sweep', () => {

    test('the next plan visit reaching its date closes the held visit as skipped: no make-up visit, no text, a note', async () => {
      const { held, next } = await seriesOf(ymdOffset(-20), ymdOffset(0));
      await trx('scheduled_services').where({ id: held }).update({ held_at: new Date(Date.now() - 10 * 86400000) });
      const before = Number((await trx('scheduled_services').where({ customer_id: customerId }).count('* as n').first()).n);
      const out = await hold.runVisitHoldSweep({ conn: trx });
      expect(out).toMatchObject({ skipped: false, closed: 1 });
      const closed = await row(held);
      expect(closed.status).toBe('skipped');
      expect(closed.held_at).toBeNull();
      expect(closed.hold_released_at).not.toBeNull();
      expect((await row(next)).status).toBe('confirmed');
      expect(Number((await trx('scheduled_services').where({ customer_id: customerId }).count('* as n').first()).n)).toBe(before);
      const history = await trx('job_status_history').where({ job_id: held, to_status: 'skipped' }).first();
      expect(history.notes).toBe('hold expired');
    });

    test('a completed next visit closes it too; a future next visit does not; a one-time visit never closes', async () => {
      const done = await seriesOf(ymdOffset(-40), ymdOffset(-5), { nextStatus: 'completed' });
      const waiting = await seriesOf(ymdOffset(-3), ymdOffset(60));
      const oneTime = await visit({ scheduled_date: ymdOffset(-30) });
      for (const id of [done.held, waiting.held, oneTime]) await trx('scheduled_services').where({ id }).update({ held_at: new Date(Date.now() - 2 * 86400000) });
      await hold.runVisitHoldSweep({ conn: trx });
      expect((await row(done.held)).status).toBe('skipped');
      expect((await row(waiting.held)).held_at).not.toBeNull();
      expect((await row(oneTime)).held_at).not.toBeNull();
      expect((await row(oneTime)).status).toBe('confirmed');
    });

    test('a booster month is no series visit: a held booster never closes, and a due booster never closes a held plan visit', async () => {
      const { held, next } = await seriesOf(ymdOffset(-20), ymdOffset(60));
      await trx('scheduled_services').where({ id: held }).update({ held_at: new Date(Date.now() - 2 * 86400000) });
      const booster = await visit({ scheduled_date: ymdOffset(-1), status: 'confirmed', is_recurring: false, recurring_parent_id: held });
      await hold.runVisitHoldSweep({ conn: trx });
      expect((await row(held)).held_at).not.toBeNull();
      expect((await row(booster)).status).toBe('confirmed');
      expect((await row(next)).status).toBe('confirmed');
      await trx('scheduled_services').where({ id: booster }).update({ held_at: new Date(), scheduled_date: ymdOffset(-30) });
      await hold.runVisitHoldSweep({ conn: trx });
      expect((await row(booster)).held_at).not.toBeNull();
      expect((await row(booster)).status).toBe('confirmed');
    });

    test('the close re-checks under the row locks: a re-placed hold, a moved or held successor ends it', async () => {
      const { held, next } = await seriesOf(ymdOffset(-20), ymdOffset(0));
      const heldAt = new Date(Date.now() - 3 * 86400000);
      await trx('scheduled_services').where({ id: held }).update({ held_at: heldAt });
      const stale = { id: held, held_at: new Date(heldAt.getTime() - 5000) };
      expect(await hold._private.closeHeldVisitAsSkipped(stale, ymdOffset(0), { conn: trx })).toBeNull();
      await trx('scheduled_services').where({ id: next }).update({ scheduled_date: ymdOffset(30) });
      expect(await hold._private.closeHeldVisitAsSkipped({ id: held, held_at: heldAt }, ymdOffset(0), { conn: trx })).toBeNull();
      await trx('scheduled_services').where({ id: next }).update({ scheduled_date: ymdOffset(0), held_at: new Date() });
      expect(await hold._private.closeHeldVisitAsSkipped({ id: held, held_at: heldAt }, ymdOffset(0), { conn: trx })).toBeNull();
      expect((await row(held)).status).toBe('confirmed');
      await trx('scheduled_services').where({ id: next }).update({ held_at: null });
      expect(await hold._private.closeHeldVisitAsSkipped({ id: held, held_at: heldAt }, ymdOffset(0), { conn: trx })).toMatchObject({ id: next });
      expect((await row(held)).status).toBe('skipped');
    });

    test('day 14 rings ONE bell, never again, and the bell closes when the hold ends', async () => {
      const id = await visit({ scheduled_date: ymdOffset(2) });
      await trx('scheduled_services').where({ id }).update({ held_at: new Date(Date.now() - 15 * 86400000), hold_note: 'x' });
      const young = await visit();
      await trx('scheduled_services').where({ id: young }).update({ held_at: new Date(Date.now() - 5 * 86400000) });
      const bells = () => trx('notifications').where({ recipient_type: 'admin' }).whereRaw("metadata->>'dedupeKey' = ?", [`visit-hold-day14:${id}`]);
      const first = await hold.runVisitHoldSweep({ conn: trx });
      expect(first.rang).toBe(1);
      const rows = await bells();
      expect(rows).toHaveLength(1);
      expect(rows[0].title).toMatch(/^Schedule — call Synthetic Hold to rebook/);
      expect(rows[0].body).toMatch(/still on hold since/);
      expect(rows[0].done_at).toBeNull();
      expect(await trx('notifications').whereRaw("metadata->>'dedupeKey' = ?", [`visit-hold-day14:${young}`])).toHaveLength(0);
      const second = await hold.runVisitHoldSweep({ conn: trx });
      expect(second.rang).toBe(0);
      expect(await bells()).toHaveLength(1);
      await hold.releaseVisitHold({ visitId: id, conn: trx });
      const after = await bells();
      expect(after).toHaveLength(1);
      expect(after[0].done_at).not.toBeNull();
      // released and re-held later: the same visit never rings a second bell
      await hold.putVisitOnHold({ visitId: id, conn: trx });
      await trx('scheduled_services').where({ id }).update({ held_at: new Date(Date.now() - 20 * 86400000) });
      await hold.runVisitHoldSweep({ conn: trx });
      expect(await bells()).toHaveLength(1);
    });

    describe('day-14 bells of a customer with several held visits', () => {
      const bells = () => trx('notifications').where({ recipient_type: 'admin' })
        .whereRaw("starts_with(metadata->>'dedupeKey', 'visit-hold-day14:')").whereRaw("metadata->'subject'->>'id' = ANY(?)", [ids]);
      const openIds = async () => (await bells().whereNull('done_at')).map((b) => b.metadata.subject.id);
      const heldFor = (days) => new Date(Date.now() - days * 86400000);
      let ids;
      beforeEach(async () => {
        ids = [await visit({ held_at: heldFor(17) }), await visit({ held_at: heldFor(16) }), await visit({ held_at: heldFor(15) })];
      });

      test('one bell rings for all of them, and marking it done keeps the rest quiet', async () => {
        expect((await hold.runVisitHoldSweep({ conn: trx })).rang).toBe(1);
        expect(await openIds()).toEqual([ids[0]]);
        await bells().update({ done_at: new Date(), done_by: 'person' });
        expect((await hold.runVisitHoldSweep({ conn: trx })).rang).toBe(0);
        expect(await bells()).toHaveLength(1);
      });

      test('a visit whose own bell is spent does not silence another held visit', async () => {
        await hold.runVisitHoldSweep({ conn: trx });
        await hold.releaseVisitHold({ visitId: ids[0], conn: trx });
        await trx('scheduled_services').whereIn('id', [ids[1], ids[2]]).update({ held_at: null });
        await trx('scheduled_services').whereIn('id', [ids[0], ids[1]]).update({ held_at: heldFor(20) });
        await trx('scheduled_services').where({ id: ids[0] }).update({ held_at: heldFor(25) });
        expect((await hold.runVisitHoldSweep({ conn: trx })).rang).toBe(1);
        expect(await openIds()).toEqual([ids[1]]);
      });

      test('bells already repeated close down to one, and a cleared one rings again when that hold ends', async () => {
        const { raiseAdminAlert } = require('../services/admin-alert-compose');
        for (const id of ids) {
          await raiseAdminAlert('schedule', {
            area: 'Schedule', action: 'call Synthetic Hold to rebook', why: 'Synthetic Hold is still on hold.', severity: 'needs-you',
            link: '/admin/schedule?view=on-hold', subject: { type: 'visit', id }, doneWhen: 'hold_ended', who: 'person',
          }, { dedupeKey: `visit-hold-day14:${id}`, bellDefault: true, trx });
        }
        expect(await openIds()).toHaveLength(3);
        const swept = await hold.runVisitHoldSweep({ conn: trx });
        expect([swept.bellsClosed, swept.rang]).toEqual([2, 0]);
        const [kept, ...more] = await openIds();
        expect(more).toEqual([]);

        await hold.releaseVisitHold({ visitId: kept, conn: trx });
        expect((await hold.runVisitHoldSweep({ conn: trx })).rang).toBe(1);
        expect(await openIds()).toEqual([ids.find((id) => id !== kept)]);
        expect((await hold.runVisitHoldSweep({ conn: trx })).rang).toBe(0);
        expect(await bells()).toHaveLength(3);
      });
    });

    test('gate off: the sweep does nothing', async () => {
      const { held } = await seriesOf(ymdOffset(-20), ymdOffset(0));
      await trx('scheduled_services').where({ id: held }).update({ held_at: new Date(Date.now() - 20 * 86400000) });
      process.env.GATE_VISIT_HOLD = 'false';
      expect(await hold.runVisitHoldSweep({ conn: trx })).toEqual({ skipped: true });
      expect((await row(held)).status).toBe('confirmed');
    });
  });

  describe('round 3: grouped visits, customer links, picker, cadence', () => {
    test('a visit that shares a stop with another service cannot be held', async () => {
      const visitId = randomUUID();
      await trx('service_visits').insert({ id: visitId, customer_id: customerId, scheduled_date: ymdOffset(5), stop_base_key: `k-${visitId}`, created_by: 'test' });
      const id = await visit({ visit_id: visitId });
      await expect(hold.putVisitOnHold({ visitId: id })).rejects.toMatchObject({
        status: 409, code: 'not_holdable_grouped', message: 'This visit shares a stop with another service. Reschedule it instead.',
      });
      expect((await row(id)).held_at).toBeNull();
    });

    test('release checks interviews too', async () => {
      const occupancy = require('../services/scheduling/occupancy');
      const id = await visit({ scheduled_date: ymdOffset(8) });
      await hold.putVisitOnHold({ visitId: id });
      const spy = jest.spyOn(occupancy, 'findConflictingVisits');
      try {
        await hold.releaseVisitHold({ visitId: id });
        expect(spy).toHaveBeenCalledWith(expect.objectContaining({ includeInterviews: true }));
      } finally { spy.mockRestore(); }
    });

    test('the successor is found in cadence order: an earlier occurrence moved past the held date is not the successor', async () => {
      const { held, next: earlier } = await seriesOf(ymdOffset(-40), ymdOffset(60));
      // `earlier` keeps cadence position BEFORE the held visit but its date moved far later, then comes due... it is not due: future date
      await trx('scheduled_services').where({ id: held }).update({ held_at: new Date(Date.now() - 2 * 86400000), scheduled_date: ymdOffset(-20), date_exception_cadence_date: ymdOffset(-20) });
      await trx('scheduled_services').where({ id: earlier }).update({ scheduled_date: ymdOffset(-1), date_exception: true, date_exception_cadence_date: ymdOffset(-60) });
      await hold.runVisitHoldSweep({ conn: trx });
      expect((await row(held)).held_at).not.toBeNull();
      expect((await row(held)).status).toBe('confirmed');
      // a real later position that is due does close it
      await trx('scheduled_services').where({ id: earlier }).update({ date_exception: false, date_exception_cadence_date: null, scheduled_date: ymdOffset(0) });
      await hold.runVisitHoldSweep({ conn: trx });
      expect((await row(held)).status).toBe('skipped');
    });

    test('the office list says a booster never closes on its own', async () => {
      const { held } = await seriesOf(ymdOffset(-5), ymdOffset(60));
      const booster = await visit({ is_recurring: false, recurring_parent_id: held });
      await hold.putVisitOnHold({ visitId: booster });
      await hold.putVisitOnHold({ visitId: held });
      const list = await hold.listHeldVisits({ conn: trx });
      expect(list.find((r) => r.id === booster).inSeries).toBe(false);
      expect(list.find((r) => r.id === held).inSeries).toBe(true);
    });

    test('a held visit packs no day for the estimate picker', async () => {
      const { stopDatesInRange } = require('../services/estimate-slot-availability')._internals;
      const date = ymdOffset(9);
      const id = await visit({ scheduled_date: date, window_start: '09:00', window_end: '11:00' });
      expect((await stopDatesInRange(date, date)).size).toBe(1);
      await hold.putVisitOnHold({ visitId: id });
      expect((await stopDatesInRange(date, date)).size).toBe(0);
    });

    describe('the public appointment link', () => {
      let server;
      let base;
      const token = () => require('node:crypto').randomBytes(32).toString('hex');
      beforeEach(async () => {
        process.env.GATE_APPOINTMENT_PAGE = 'true';
        await trx('customers').where({ id: customerId }).update({ active: true });
        const express = require('express');
        const app = express();
        app.use(express.json());
        app.use('/api/public/appointment', require('../routes/appointment-public'));
        await new Promise((resolve) => { server = app.listen(0, resolve); });
        base = `http://127.0.0.1:${server.address().port}/api/public/appointment`;
      });
      afterEach(async () => {
        delete process.env.GATE_APPOINTMENT_PAGE;
        await new Promise((resolve) => server.close(resolve));
      });

      test('a held visit shows no date, offers no calendar file and cannot be confirmed; a normal one still can', async () => {
        const heldToken = token();
        const normalToken = token();
        const heldId = await visit({ status: 'pending', reschedule_token: heldToken, scheduled_date: ymdOffset(5) });
        await visit({ status: 'pending', reschedule_token: normalToken, scheduled_date: ymdOffset(5), window_start: '14:00', window_end: '16:00' });
        await hold.putVisitOnHold({ visitId: heldId });
        const page = await (await fetch(`${base}/${heldToken}`)).json();
        expect(page.state).toBe('on_hold');
        expect(JSON.stringify(page)).not.toContain(ymdOffset(5));
        expect((await fetch(`${base}/${heldToken}/calendar.ics`)).status).toBe(404);
        const confirm = await fetch(`${base}/${heldToken}/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        expect(confirm.status).toBe(409);
        expect((await confirm.json()).code).toBe('NOT_CONFIRMABLE');
        expect((await row(heldId)).status).toBe('pending');
        expect((await (await fetch(`${base}/${normalToken}`)).json()).state).toBe('upcoming');
      });
    });
  });

  describe('round 4', () => {
    test('a customer confirm racing a hold is fenced in the write itself', async () => {
      process.env.GATE_APPOINTMENT_PAGE = 'true';
      await trx('customers').where({ id: customerId }).update({ active: true });
      const express = require('express');
      const app = express();
      app.use(express.json());
      app.use('/api/public/appointment', require('../routes/appointment-public'));
      const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
      const tok = require('node:crypto').randomBytes(32).toString('hex');
      try {
        const id = await visit({ status: 'pending', reschedule_token: tok });
        await hold.putVisitOnHold({ visitId: id });
        // the hold landed AFTER the handler's read: every read of the row says "not held"
        const spy = jest.spyOn(hold, 'rowIsHeld').mockReturnValue(false);
        const shown = await row(id);
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/public/appointment/${tok}/confirm`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ date: String(shown.scheduled_date.toISOString?.().slice(0, 10)), windowStart: '09:00' }),
        });
        spy.mockRestore();
        expect(res.status).not.toBe(200);
        const after = await row(id);
        expect(after.status).toBe('pending');
        expect(after.customer_confirmed).not.toBe(true);
      } finally {
        delete process.env.GATE_APPOINTMENT_PAGE;
        await new Promise((resolve) => server.close(resolve));
      }
    });

    test('an open late alert closes when its visit is put on hold (the existing resolver)', async () => {
      const { resolveAlertsForHeldVisits } = require('../services/tech-late-detector');
      const id = await visit({ scheduled_date: ymdOffset(0) });
      const [alert] = await trx('dispatch_alerts').insert({ type: 'tech_late', job_id: id }).returning('id');
      await resolveAlertsForHeldVisits();
      expect((await trx('dispatch_alerts').where({ id: alert.id }).first()).resolved_at).toBeNull();
      await hold.putVisitOnHold({ visitId: id });
      await resolveAlertsForHeldVisits();
      expect((await trx('dispatch_alerts').where({ id: alert.id }).first()).resolved_at).not.toBeNull();
    });

    test('the no-show reconcile reads a held visit as no longer overdue (live is null)', async () => {
      const { lockedStop } = require('../services/no-show-detector');
      const id = await visit({ scheduled_date: ymdOffset(0) });
      await hold.putVisitOnHold({ visitId: id });
      const stop = await lockedStop(trx, id, { ignoreHorizon: true });
      expect(stop.visit.id).toBe(id);
      expect(stop.live).toBeNull();
    });

    test('the office list carries what the reschedule modal needs', async () => {
      const techId = randomUUID();
      await trx('technicians').insert({ id: techId, name: 'Tech T' });
      const id = await visit({ technician_id: techId, estimated_duration_minutes: 90 });
      await hold.putVisitOnHold({ visitId: id });
      const entry = (await hold.listHeldVisits({ conn: trx })).find((r) => r.id === id);
      expect(entry).toMatchObject({ technicianId: techId, estimatedDuration: 90, windowStart: expect.any(String) });
    });
  });

  describe('codex #8690 r2', () => {
    test('a held stop ahead is not counted in another customer\'s stops-ahead', async () => {
      const priorStops = process.env.GATE_STOPS_AWAY;
      process.env.GATE_STOPS_AWAY = 'true';
      try {
        const techId = randomUUID();
        await trx('technicians').insert({ id: techId, name: 'Tech Ahead' });
        const today = ymdOffset(0);
        const otherCustomer = randomUUID();
        await trx('customers').insert({
          id: otherCustomer, first_name: 'Synthetic', last_name: 'Ahead', email: `${otherCustomer}@example.invalid`,
          phone: `fixture-${otherCustomer.slice(0, 8)}`,
        });
        const ahead = randomUUID();
        await trx('scheduled_services').insert({
          id: ahead, customer_id: otherCustomer, technician_id: techId, scheduled_date: today, service_type: 'Quarterly Pest Control',
          status: 'confirmed', track_state: 'scheduled', window_start: '08:00', window_end: '09:00', route_order: 1,
        });
        const target = await visit({
          technician_id: techId, scheduled_date: today, track_state: 'scheduled', window_start: '10:00', window_end: '11:00', route_order: 2,
        });
        const { computeStopsAhead } = require('../services/stops-ahead');
        const before = await computeStopsAhead(trx, target, { today });
        await trx('scheduled_services').where({ id: ahead }).update({ held_at: new Date() });
        const after = await computeStopsAhead(trx, target, { today });
        expect(before?.totalStops).toBe(2);
        expect(after?.totalStops).toBe(1);
        expect(after?.stopsAhead).toBe(0);
      } finally {
        if (priorStops === undefined) delete process.env.GATE_STOPS_AWAY; else process.env.GATE_STOPS_AWAY = priorStops;
      }
    });

    test('a held visit refuses Start job before any timer write', async () => {
      const id = await visit({ scheduled_date: ymdOffset(0), held_at: new Date() });
      const src = require('fs').readFileSync(require.resolve('../services/time-tracking'), 'utf8');
      const startJobBody = src.slice(src.indexOf('async function startJob'));
      const holdCheck = startJobBody.indexOf("require('./visit-hold').isVisitHeld(jobId, trx)");
      const firstTimerWrite = startJobBody.search(/trx\('time_entries'\)\s*\.(insert|where)/);
      expect(holdCheck).toBeGreaterThan(-1);
      expect(firstTimerWrite === -1 || holdCheck < firstTimerWrite).toBe(true);
      expect(await hold.isVisitHeld(id, trx)).toBe(true);
    });

    test('the legacy previsit balance email stays silent for a visit held after the batch read', async () => {
      const id = await visit({ held_at: new Date() });
      const email = require('../services/account-membership-email');
      const spy = jest.spyOn(email, 'sendPrevisitBalanceReminder').mockResolvedValue({ ok: true });
      try {
        const { _test } = require('../services/previsit-balance-reminder');
        const sent = await _test.deliverLegacyEmail({
          visit: { id, customer_id: customerId, service_type: 'Quarterly Pest Control', scheduled_date: ymdOffset(5) },
          amount: 10, fresh: true, emailLegAvailable: true,
        });
        expect(sent).toBe(false);
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('Part B: day-7 draft, call/text hold suggestion, 2-hold cancel risk', () => {
    test('migration down/up restores and removes visit_hold_checkin trigger exemption and unique index', async () => {
      const mig = require('../models/migrations/20261130010000_visit_hold_checkin_drafts');
      await mig.down(trx);
      await mig.up(trx);
      const vId = await visit({ held_at: new Date(Date.now() - 8 * 86400000) });
      const ref = `${hold.DRAFT_REF_PREFIX}${vId}`;
      await trx('message_drafts').insert({
        customer_id: customerId,
        draft_response: 'Hi Synthetic, checking in on your visit.',
        intent: hold.DRAFT_INTENT,
        status: 'pending',
        source_ref: ref,
      });
      await expect(trx('message_drafts').insert({
        customer_id: customerId,
        draft_response: 'Duplicate draft',
        intent: hold.DRAFT_INTENT,
        status: 'pending',
        source_ref: ref,
      })).rejects.toThrow();
    });

    test('day 7 creates one pending DRAFT (never auto-sent), skips opt-outs, and retires when hold ends', async () => {
      await trx('customers').where({ id: customerId }).update({ phone: '+19415550111' });
      const day6 = await visit({ held_at: new Date(Date.now() - 6 * 86400000) });
      const day7 = await visit({ held_at: new Date(Date.now() - 7 * 86400000) });

      const optedOutCust = randomUUID();
      await trx('customers').insert({
        id: optedOutCust, first_name: 'Opt', last_name: 'Out', email: `${optedOutCust}@example.invalid`,
        phone: '+19415550112',
      });
      await trx('notification_prefs').insert({ customer_id: optedOutCust, sms_enabled: false });
      const optedOutVisit = randomUUID();
      await trx('scheduled_services').insert({
        id: optedOutVisit, customer_id: optedOutCust, scheduled_date: ymdOffset(5), service_type: 'Quarterly Pest Control',
        status: 'confirmed', window_start: '09:00', window_end: '11:00', held_at: new Date(Date.now() - 9 * 86400000),
      });

      const first = await hold.runVisitHoldSweep({ conn: trx });
      expect(first.draftsCreated).toBe(1);
      const drafts = await trx('message_drafts').where({ intent: hold.DRAFT_INTENT, customer_id: customerId });
      expect(drafts).toHaveLength(1);
      expect(drafts[0].status).toBe('pending');
      expect(drafts[0].purpose).toBe('appointment');
      expect(drafts[0].sms_log_id).toBeNull();
      expect(drafts[0].source_ref).toBe(`${hold.DRAFT_REF_PREFIX}${day7}`);
      expect(drafts[0].draft_response).toContain('Waves');
      expect(await trx('message_drafts').where({ intent: hold.DRAFT_INTENT, source_ref: `${hold.DRAFT_REF_PREFIX}${day6}` })).toHaveLength(0);
      expect(await trx('message_drafts').where({ intent: hold.DRAFT_INTENT, source_ref: `${hold.DRAFT_REF_PREFIX}${optedOutVisit}` })).toHaveLength(0);

      // Day 8 sweep does not create a second draft.
      const second = await hold.runVisitHoldSweep({ conn: trx });
      expect(second.draftsCreated).toBe(0);

      // Releasing the hold retires the pending draft automatically.
      await hold.releaseVisitHold({ visitId: day7, conn: trx });
      const retired = await trx('message_drafts').where({ id: drafts[0].id }).first();
      expect(retired.status).toBe('rejected');
    });

    const daysAgo = (days) => new Date(Date.now() - days * 86400000);
    const checkins = (where = {}) => trx('message_drafts').where({ intent: hold.DRAFT_INTENT, customer_id: customerId, ...where });
    const waitingFor = (visitId, over = {}) => trx('message_drafts').insert({
      customer_id: customerId, draft_response: 'Hi Synthetic, checking in on your visit.', intent: hold.DRAFT_INTENT,
      status: 'pending', source_ref: `${hold.DRAFT_REF_PREFIX}${visitId}`, ...over,
    });

    test('a customer with several held visits gets one check-in, and none after a person sent or turned it down', async () => {
      await trx('customers').where({ id: customerId }).update({ phone: '+19415550114' });
      await visit({ held_at: daysAgo(9), scheduled_date: ymdOffset(5) });
      await visit({ held_at: daysAgo(9), scheduled_date: ymdOffset(95) });
      await visit({ held_at: daysAgo(6), scheduled_date: ymdOffset(185) });
      expect((await hold.runVisitHoldSweep({ conn: trx })).draftsCreated).toBe(1);
      expect((await hold.runVisitHoldSweep({ conn: trx, now: new Date(Date.now() + 3 * 86400000) })).draftsCreated).toBe(0);
      for (const status of ['approved', 'rejected']) {
        await checkins().update({ status, approved_at: new Date() });
        expect((await hold.runVisitHoldSweep({ conn: trx })).draftsCreated).toBe(0);
      }
      expect(await checkins()).toHaveLength(1);
    });

    test('when the visit behind the check-in is released unanswered, a visit still held gets its own', async () => {
      await trx('customers').where({ id: customerId }).update({ phone: '+19415550115' });
      const first = await visit({ held_at: daysAgo(9), scheduled_date: ymdOffset(5) });
      const second = await visit({ held_at: daysAgo(8), scheduled_date: ymdOffset(95) });
      await hold.runVisitHoldSweep({ conn: trx });
      await hold.releaseVisitHold({ visitId: first, conn: trx });
      await hold.runVisitHoldSweep({ conn: trx });
      const waiting = await checkins({ status: 'pending' });
      expect(waiting.map((d) => d.source_ref)).toEqual([`${hold.DRAFT_REF_PREFIX}${second}`]);
    });

    test('a hold that starts after an answered check-in ended gets a new one', async () => {
      await trx('customers').where({ id: customerId }).update({ phone: '+19415550116' });
      const old = await visit({ status: 'completed' });
      await waitingFor(old);
      await checkins().update({ status: 'approved', approved_at: daysAgo(30), sent_at: daysAgo(30) });
      await visit({ held_at: daysAgo(8) });
      expect((await hold.runVisitHoldSweep({ conn: trx })).draftsCreated).toBe(1);
    });

    test('the sweep clears waiting duplicates down to the oldest, or to none once one was sent', async () => {
      await trx('customers').where({ id: customerId }).update({ phone: '+19415550117' });
      const visits = [];
      for (let i = 0; i < 3; i += 1) {
        visits.push(await visit({ held_at: daysAgo(10), scheduled_date: ymdOffset(5 + 90 * i) }));
        await waitingFor(visits[i], { created_at: new Date(daysAgo(3).getTime() + i * 1000) });
      }
      const swept = await hold.runVisitHoldSweep({ conn: trx });
      expect([swept.draftsRetired, swept.draftsCreated]).toEqual([2, 0]);
      expect((await checkins({ status: 'pending' })).map((d) => d.source_ref)).toEqual([`${hold.DRAFT_REF_PREFIX}${visits[0]}`]);

      // The kept one's hold ends unanswered: a visit still held asks again, on the draft that was cleared.
      await hold.releaseVisitHold({ visitId: visits[0], conn: trx });
      expect((await hold.runVisitHoldSweep({ conn: trx })).draftsCreated).toBe(1);
      expect((await checkins({ status: 'pending' })).map((d) => d.source_ref)).toEqual([`${hold.DRAFT_REF_PREFIX}${visits[1]}`]);

      await checkins({ source_ref: `${hold.DRAFT_REF_PREFIX}${visits[2]}` }).update({ status: 'pending' });
      await checkins({ source_ref: `${hold.DRAFT_REF_PREFIX}${visits[1]}` }).update({ status: 'approved', approved_at: new Date(), sent_at: new Date() });
      expect((await hold.runVisitHoldSweep({ conn: trx })).draftsRetired).toBe(1);
      expect(await checkins({ status: 'pending' })).toHaveLength(0);
    });

    test('approving a visit_hold_checkin draft after the hold ended retires it with 409 VISIT_HOLD_ENDED', async () => {
      const adminId = randomUUID();
      await trx('technicians').insert({ id: adminId, name: 'Admin Reviewer', role: 'admin' });
      await trx('customers').where({ id: customerId }).update({ phone: '+19415550113' });
      const vId = await visit({ held_at: new Date(Date.now() - 8 * 86400000) });
      const [draft] = await trx('message_drafts').insert({
        customer_id: customerId,
        draft_response: 'Hi Synthetic, checking in on your visit.',
        intent: hold.DRAFT_INTENT,
        status: 'pending',
        source_ref: `${hold.DRAFT_REF_PREFIX}${vId}`,
        flags: JSON.stringify({ origin: hold.DRAFT_INTENT, visit_id: vId, toPhone: '+19415550113' }),
      }).returning('*');

      // Hold ended before owner clicked approve.
      await trx('scheduled_services').where({ id: vId }).update({ held_at: null, hold_released_at: new Date() });

      const express = require('express');
      const app = express();
      app.use(express.json());
      const adminAuth = require('../middleware/admin-auth');
      const authSpy = jest.spyOn(adminAuth, 'adminAuthenticate').mockImplementation((req, _res, next) => {
        req.technicianId = adminId;
        req.techRole = 'admin';
        next();
      });
      const adminSpy = jest.spyOn(adminAuth, 'requireAdmin').mockImplementation((_req, _res, next) => next());
      const techOrAdminSpy = jest.spyOn(adminAuth, 'requireTechOrAdmin').mockImplementation((_req, _res, next) => next());
      app.use('/api/admin/drafts', require('../routes/admin-drafts'));
      const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
      try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/drafts/${draft.id}/approve`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        expect(res.status).toBe(409);
        const body = await res.json();
        expect(body.code).toBe('VISIT_HOLD_ENDED');
        expect((await trx('message_drafts').where({ id: draft.id }).first()).status).toBe('rejected');
      } finally {
        authSpy.mockRestore();
        adminSpy.mockRestore();
        techOrAdminSpy.mockRestore();
        await new Promise((resolve) => server.close(resolve));
      }
    });

    test('call and text "I will get back to you" suggest hold via bell buttons and never auto-hold', async () => {
      const suggestions = require('../services/visit-hold-suggestions');
      const { withAlertButtons, runAlertButton } = require('../services/admin-alert-buttons');
      const techId = randomUUID();
      await trx('technicians').insert({ id: techId, name: 'Admin Reviewer', role: 'admin' });
      const vId = await visit({ scheduled_date: ymdOffset(4) });

      // Agent-only phrase does not suggest hold.
      const agentRes = await suggestions.suggestVisitHoldFromCall({
        callId: randomUUID(),
        customerId,
        transcript: 'Agent: I will get back to you soon.\nCaller: Okay thanks.',
        conn: trx,
      });
      expect(agentRes.raised).toBe(false);

      // Customer SMS deferral phrase raises suggestion bell without holding the visit.
      const smsRes = await suggestions.suggestVisitHoldFromText({
        customerId,
        smsLogId: randomUUID(),
        body: "I'll get back to you when we are back from vacation.",
        conn: trx,
      });
      expect(smsRes).toMatchObject({ raised: true, visitId: vId });
      expect((await row(vId)).held_at).toBeNull();

      const { _private: { NOTIFICATION_VERSION_SQL } } = require('../services/notification-service');
      const [alert] = await trx('notifications')
        .where({ recipient_type: 'admin' })
        .whereRaw("metadata->>'dedupeKey' = ?", [`${suggestions.SUGGEST_KEY_PREFIX}${vId}`])
        .select('*', trx.raw(`${NOTIFICATION_VERSION_SQL} AS version`));
      expect(alert).toBeTruthy();

      const [served] = await withAlertButtons([alert], { role: 'admin' });
      expect(served.actions.map((a) => a.id)).toEqual(['put_on_hold', 'not_now']);

      const tap = await runAlertButton({
        notificationId: alert.id,
        actionId: 'put_on_hold',
        version: alert.version,
        technicianId: techId,
        role: 'admin',
      });
      expect(tap.status).toBe(200);
      const heldVisit = await row(vId);
      expect(heldVisit.held_at).not.toBeNull();
      expect(heldVisit.hold_note).toContain('will call back');
      expect((await trx('notifications').where({ id: alert.id }).first()).done_at).not.toBeNull();

      // A second visit tested with "Not now" leaves the visit on schedule.
      const v2 = await visit({ scheduled_date: ymdOffset(8) });
      const callRes = await suggestions.suggestVisitHoldFromCall({
        callId: randomUUID(),
        customerId,
        transcript: 'Agent: How does next week look?\nCaller: We are not ready, I will get back to you.',
        conn: trx,
      });
      expect(callRes).toMatchObject({ raised: true, visitId: v2 });
      const [alert2] = await trx('notifications')
        .where({ recipient_type: 'admin' })
        .whereRaw("metadata->>'dedupeKey' = ?", [`${suggestions.SUGGEST_KEY_PREFIX}${v2}`])
        .select('*', trx.raw(`${NOTIFICATION_VERSION_SQL} AS version`));
      const dismissTap = await runAlertButton({
        notificationId: alert2.id,
        actionId: 'not_now',
        version: alert2.version,
        technicianId: techId,
        role: 'admin',
      });
      expect(dismissTap.status).toBe(200);
      expect((await row(v2)).held_at).toBeNull();
    });

    test('2 consecutive holds set cancelRisk on listHeldVisits and mark high churn risk', async () => {
      const otherCust = randomUUID();
      await trx('customers').insert({
        id: otherCust, first_name: 'Other', last_name: 'Hold', email: `${otherCust}@example.invalid`,
        phone: '+19415550114',
      });
      const otherVisit = randomUUID();
      await trx('scheduled_services').insert({
        id: otherVisit, customer_id: otherCust, scheduled_date: ymdOffset(4), service_type: 'Quarterly Pest Control',
        status: 'confirmed', window_start: '10:00', window_end: '12:00',
      });
      await hold.putVisitOnHold({ visitId: otherVisit, conn: trx });

      const firstId = await visit({ scheduled_date: ymdOffset(-20), status: 'skipped', hold_released_at: new Date(Date.now() - 10 * 86400000) });
      const secondId = await visit({ scheduled_date: ymdOffset(3), status: 'confirmed' });
      await hold.putVisitOnHold({ visitId: secondId, conn: trx });

      const listed = await hold.listHeldVisits({ conn: trx });
      const item = listed.find((r) => r.id === secondId);
      expect(item).toBeTruthy();
      expect(item.cancelRisk).toBe(true);
      expect(listed.find((r) => r.id === otherVisit).cancelRisk).toBe(false);

      const health = require('../services/customer-health');
      const signals = await health.detectChurnSignals(customerId, { overall: 75, payment: 80, service: 70, engagement: 70, satisfaction: 80, loyalty: 70, growth: 70, scoreChange30d: 0 });
      expect(signals.some((s) => s.signal === 'consecutive_visit_holds')).toBe(true);

      // Completing a visit between holds resets the consecutive hold streak.
      await trx('scheduled_services').where({ id: firstId }).update({ status: 'completed', hold_released_at: null });
      const listedAfter = await hold.listHeldVisits({ conn: trx });
      expect(listedAfter.find((r) => r.id === secondId).cancelRisk).toBe(false);
    });
  });
});
