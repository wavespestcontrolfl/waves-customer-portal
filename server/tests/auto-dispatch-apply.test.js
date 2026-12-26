// apply.js stale guard: must re-read the row and refuse to move it if it was
// locked/excluded or its date/window/tech changed since it was scored.
// The person-placed check reads reschedule_log ⋈ series_moves, which this
// suite's fake trx does not model; it has its own suite (eligibility test).
jest.mock('../services/auto-dispatch/eligibility', () => ({
  ...jest.requireActual('../services/auto-dispatch/eligibility'),
  isPersonPlacedVisit: jest.fn(async () => ({ placed: false })),
}));
// The reminders-off lock's own reads (auto-dispatch/reminder-off.js) have their own suite:
// auto-dispatch-reminder-off-lock.test.js. This fake trx does not model them.
jest.mock('../services/auto-dispatch/reminder-off', () => ({
  ...jest.requireActual('../services/auto-dispatch/reminder-off'),
  assertRemindersOn: jest.fn(async () => {}),
}));
// The night told-lock's promise reader (auto-dispatch/told-visits.js) has its own suites; nobody was told anything here.
jest.mock('../services/auto-dispatch/told-visits', () => ({ loadToldVisitIds: jest.fn(async () => new Set()) }));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
// The rebooker's keepStatus contract: the row lands the status its CAS matched.
jest.mock('../services/rebooker', () => ({
  reschedule: jest.fn(async (id, date, win, reason, by, opts) => ({ success: true, landedStatus: opts.keepStatus ? opts.expect.status : 'confirmed' })),
}));
jest.mock('../services/appointment-reminders', () => ({
  handleReschedule: jest.fn().mockResolvedValue(),
  REMINDER_BLOCKING_STATUSES: new Set(['cancelled', 'canceled', 'completed', 'skipped', 'no_show', 'rescheduled']),
  reminderRowCanSend: (row) => !!row && row.cancelled !== true && row.suppressed_by_sibling !== true && row.windows_preclosed !== true,
}));
jest.mock('../services/notification-service', () => ({
  notifyAdmin: jest.fn().mockResolvedValue({ id: 'n1' }),
  _private: { doneColumns: jest.fn(({ by, resolution, at }) => ({ done_at: at, done_by: by, resolution })) },
}));
jest.mock('../services/auto-dispatch/route-tiers', () => ({
  ...jest.requireActual('../services/auto-dispatch/route-tiers'),
  loadReminderFreeze: jest.fn().mockResolvedValue({ failed: false, frozen: new Set() }),
  loadAnchorMap: jest.fn().mockResolvedValue(new Map()),
}));

const db = require('../models/db');
const SmartRebooker = require('../services/rebooker');
const AppointmentReminders = require('../services/appointment-reminders');
const notifications = require('../services/notification-service');
const { applyAutoDispatchMove, makeMemberGuard } = require('../services/auto-dispatch/apply');
const routeTiers = require('../services/auto-dispatch/route-tiers');
const { classifyServiceCategory } = require('../services/auto-dispatch/service-category');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');
const { shiftDateStr } = require('../services/auto-dispatch/dates');

const SERVICE = {
  id: 's1', status: 'confirmed', scheduled_date: '2026-08-04',
  window_start: '09:00', window_end: '11:00', technician_id: 't1', auto_dispatch_change_count: 0,
};
const BEST = { date: '2026-08-11', start_time: '08:00', end_time: '10:00', technician_id: 't1' };

function readRow(row) {
  return { where() { return this; }, first: async () => row };
}

beforeEach(() => {
  jest.clearAllMocks();
  db.raw = jest.fn((s) => ({ raw: s }));
  db.fn = { now: jest.fn(() => 'now()') };
});

test('applies the move and atomically increments the change count', async () => {
  const update = jest.fn().mockResolvedValue(1);
  const queue = [
    readRow({ scheduled_date: '2026-08-04', window_start: '09:00', window_end: '11:00', technician_id: 't1', status: 'confirmed', auto_dispatch_locked: false, auto_dispatch_excluded: false }),
    { where() { return this; }, update },
  ];
  db.mockImplementation(() => queue.shift());

  const res = await applyAutoDispatchMove(SERVICE, BEST, 'run1', { notifyCustomers: false });

  const callArgs = SmartRebooker.reschedule.mock.calls[0];
  expect(callArgs.slice(0, 5)).toEqual(['s1', '2026-08-11', { start: '08:00', end: '10:00' }, 'auto_dispatch', 'auto_dispatch']);
  // atomic expect predicate (full original placement + status) carried into the rebooker's move transaction
  expect(callArgs[5].expect).toMatchObject({
    auto_dispatch_locked: false, auto_dispatch_excluded: false, status: 'confirmed', scheduled_date: '2026-08-04',
    window_start: '09:00', window_end: '11:00', technician_id: 't1',
  });
  expect(res).toMatchObject({ ok: true, pre_status: 'confirmed', post_status: 'confirmed' });
  expect(update.mock.calls[0][0].auto_dispatch_change_count).toEqual({ raw: 'COALESCE(auto_dispatch_change_count, 0) + 1' });
  // reminders re-aligned to the new slot (non-notifying)
  expect(AppointmentReminders.handleReschedule).toHaveBeenCalledWith('s1', '2026-08-11T08:00', {
    sendNotification: false, keepPendingConfirmation: true, expectSchedule: { date: '2026-08-11', windowStart: '08:00' }, preserveMoveHold: false,
  });
});

test('the tapped row\'s bookkeeping is fenced on the landed slot; a miss skips EVERY stamp (local audit)', async () => {
  const tappedWhere = jest.fn();
  const fenced = jest.fn().mockResolvedValue(0); // staff confirmed / moved it after the commit
  const plain = jest.fn().mockResolvedValue(1);
  const insert = jest.fn().mockResolvedValue();
  const queue = [
    readRow({ scheduled_date: '2026-08-04', window_start: '09:00', window_end: '11:00', technician_id: 't1', status: 'pending', auto_dispatch_locked: false, auto_dispatch_excluded: false }),
    { where(pred) { tappedWhere(pred); return this; }, update: fenced },
    { where() { return this; }, update: plain },
    { insert },
  ];
  db.mockImplementation(() => queue.shift());
  const res = await applyAutoDispatchMove({ ...SERVICE, status: 'pending' }, BEST, 'run1', {});
  // complete landed slot + the status the move landed: a confirm or move at the same slot after the commit is never stamped
  expect(tappedWhere).toHaveBeenCalledWith({ id: 's1', status: 'pending', scheduled_date: '2026-08-11', window_start: '08:00', window_end: '10:00' });
  // The move itself persisted pending; a newer writer changed the row after it.
  expect(res.post_status).toBe('pending');
  expect(plain).not.toHaveBeenCalled();  // no unfenced fallback stamp: the operator's newer state is not attributed to this run
  expect(insert).not.toHaveBeenCalled();
});

test('a sibling reported without a landed slot gets NO bookkeeping (cannot be fenced)', async () => {
  SmartRebooker.reschedule.mockResolvedValueOnce({
    success: true, landedStatus: 'confirmed',
    visitMove: { visitId: 'v1', moved: ['s1', 's2'], failed: [], members: [
      { id: 's1', isPrimary: true, previousStatus: 'confirmed' },
      { id: 's2', isPrimary: false, previousStatus: 'pending', landed: null },
    ] },
  });
  const updateSib = jest.fn().mockResolvedValue(1);
  const insert = jest.fn().mockResolvedValue();
  const queue = [
    readRow({ scheduled_date: '2026-08-04', window_start: '09:00', window_end: '11:00', technician_id: 't1', status: 'confirmed', auto_dispatch_locked: false, auto_dispatch_excluded: false }),
    { where() { return this; }, update: jest.fn().mockResolvedValue(1) },
    { where() { return this; }, update: updateSib },
    { insert },
  ];
  db.mockImplementation(() => queue.shift());
  await applyAutoDispatchMove(SERVICE, BEST, 'run1', {});
  expect(updateSib).not.toHaveBeenCalled();
  expect(insert).not.toHaveBeenCalled();
});

test('a rewound pending visit (the move landed confirmed) is restored to pending + gets a compensating history row', async () => {
  SmartRebooker.reschedule.mockResolvedValueOnce({ success: true, landedStatus: 'confirmed' });
  const where = jest.fn();
  const update = jest.fn().mockResolvedValue(1);
  const insert = jest.fn().mockResolvedValue();
  const queue = [
    readRow({ scheduled_date: '2026-08-04', window_start: '09:00', window_end: '11:00', technician_id: 't1', status: 'pending', auto_dispatch_locked: false, auto_dispatch_excluded: false }),
    { where(pred) { where(pred); return this; }, update },
    { insert }, // job_status_history compensating row
  ];
  db.mockImplementation(() => queue.shift());

  const res = await applyAutoDispatchMove({ ...SERVICE, status: 'pending' }, BEST, 'run1', {});
  expect(res.post_status).toBe('pending');
  // customer_confirmed=false (codex r17): an admin/customer confirm at the same slot is never rewound
  expect(where).toHaveBeenCalledWith({ id: 's1', status: 'confirmed', scheduled_date: '2026-08-11', window_start: '08:00', window_end: '10:00', customer_confirmed: false });
  expect(update.mock.calls[0][0].status).toBe('pending');
  expect(insert).toHaveBeenCalledWith({ job_id: 's1', from_status: 'confirmed', to_status: 'pending', transitioned_by: null });
});

test('does not undo a concurrent confirm: scored pending but fresh confirmed stays confirmed', async () => {
  const update = jest.fn().mockResolvedValue(1);
  const queue = [
    readRow({ scheduled_date: '2026-08-04', window_start: '09:00', window_end: '11:00', technician_id: 't1', status: 'confirmed', auto_dispatch_locked: false, auto_dispatch_excluded: false }),
    { where() { return this; }, update },
  ];
  db.mockImplementation(() => queue.shift());

  const res = await applyAutoDispatchMove({ ...SERVICE, status: 'pending' }, BEST, 'run1', {});
  expect(res.post_status).toBe('confirmed');
  expect(update.mock.calls[0][0].status).toBeUndefined(); // no pending restore
});

test('a still-pending creation confirmation stays pending inside the reminder sync; no reminder write follows it', async () => {
  AppointmentReminders.handleReschedule.mockResolvedValueOnce({ id: 'r1', confirmation_sent: false });
  const tables = [];
  const queue = [
    readRow({ scheduled_date: '2026-08-04', window_start: '09:00', window_end: '11:00', technician_id: 't1', status: 'confirmed', auto_dispatch_locked: false, auto_dispatch_excluded: false }),
    { where() { return this; }, update: jest.fn().mockResolvedValue(1) }, // bookkeeping stamp
  ];
  const close = { where() { return this; }, whereNot() { return this; }, whereRaw() { return this; }, update: jest.fn().mockResolvedValue(0) };
  db.mockImplementation((table) => { tables.push(table); return queue.length ? queue.shift() : close; });

  await applyAutoDispatchMove(SERVICE, BEST, 'run1', {});
  expect(AppointmentReminders.handleReschedule.mock.calls[0][2]).toMatchObject({ keepPendingConfirmation: true });
  expect(tables).not.toContain('appointment_reminders');
});

describe('reminder sync failure after a committed move', () => {
  let movableRows;
  // The move's own reads/writes come off the queue; once it is spent, the
  // post-move reminder check reads these tables by name.
  function tableReader(byTable) {
    return (table) => (movableRows.length ? movableRows.shift() : readRow(byTable[table]));
  }

  function movableQueue() {
    movableRows = [
      readRow({ scheduled_date: '2026-08-04', window_start: '09:00', window_end: '11:00', technician_id: 't1', status: 'confirmed', auto_dispatch_locked: false, auto_dispatch_excluded: false }),
      { where() { return this; }, update: jest.fn().mockResolvedValue(1) },
    ];
    db.mockImplementation(() => movableRows.shift());
  }

  test('keeps the move, and tells staff to check that visit\'s reminder', async () => {
    AppointmentReminders.handleReschedule.mockRejectedValueOnce(new Error('reminder store down'));
    movableQueue();
    const res = await applyAutoDispatchMove(SERVICE, BEST, 'run1', {});
    expect(res).toMatchObject({ ok: true });
    expect(notifications.notifyAdmin).toHaveBeenCalledTimes(1);
    expect(notifications.notifyAdmin).toHaveBeenCalledWith(
      'schedule_conflict', 'Schedule — check the reminder time on a moved visit', expect.stringContaining('Aug 11'),
      expect.objectContaining({
        bell: true,
        link: '/admin/dispatch?tab=schedule&date=2026-08-11&appointment=s1',
        dedupeKey: 'auto-dispatch-reminder-sync:s1:2026-08-11:08:00',
        // A repeat failure on the same slot reopens a closed notice (r11 P2).
        refreshOnDedupe: true,
        metadata: expect.objectContaining({ scheduledServiceId: 's1' }),
      }),
    );
  });

  // A run can move 100 rows. A reminder store that fails for all of them
  // rings 10 visit notices in 24 hours, then one standing notice for the day
  // (Codex #6208 r6 P1).
  describe('reminder-sync bell budget', () => {
    const rung = (keys) => ({
      where() { return this; }, whereRaw() { return this; },
      select: async () => keys.map((k) => ({ dedupe_key: k })),
    });
    const tenKeys = Array.from({ length: 10 }, (_, i) => `auto-dispatch-reminder-sync:v${i}:2026-08-11:08:00`);
    const failWith = (keys) => {
      AppointmentReminders.handleReschedule.mockRejectedValueOnce(new Error('reminder store down'));
      movableQueue();
      AppointmentReminders.composeScheduledApptTime = jest.fn(() => new Date('2026-08-11T12:00:00Z'));
      db.mockImplementation(tableReader({
        appointment_reminders: { appointment_time: '2026-08-04T13:00:00Z' },
        scheduled_services: { id: 's1', scheduled_date: '2026-08-11', window_start: '08:00' },
      }));
      const read = db.getMockImplementation();
      db.mockImplementation((table) => (table === 'notifications' ? rung(keys) : read(table)));
      db.raw = jest.fn((x) => x);
    };

    test('past 10 notices in 24 hours, the visit gets no bell of its own: one standing notice for the day', async () => {
      failWith(tenKeys);
      await expect(applyAutoDispatchMove(SERVICE, BEST, 'run1', {})).resolves.toMatchObject({ ok: true });
      expect(notifications.notifyAdmin).toHaveBeenCalledTimes(1);
      const [, title, , opts] = notifications.notifyAdmin.mock.calls[0];
      expect(title).toContain('check the reminders on today');
      expect(opts.dedupeKey).toMatch(/^auto-dispatch-reminder-sync-overflow:\d{4}-\d{2}-\d{2}$/);
      // Activity-only: a standing row, never an eleventh ring (Codex #6208 r7 P2).
      expect(opts.metadata.feed).toBe('activity');
    });

    test('a visit whose notice already stands is re-raised and spends no budget', async () => {
      failWith([...tenKeys.slice(0, 9), 'auto-dispatch-reminder-sync:s1:2026-08-11:08:00']);
      await applyAutoDispatchMove(SERVICE, BEST, 'run1', {});
      expect(notifications.notifyAdmin.mock.calls[0][3].dedupeKey).toBe('auto-dispatch-reminder-sync:s1:2026-08-11:08:00');
    });

    test('nine notices leave room for one more visit notice', async () => {
      failWith(tenKeys.slice(0, 9));
      await applyAutoDispatchMove(SERVICE, BEST, 'run1', {});
      expect(notifications.notifyAdmin.mock.calls[0][3].dedupeKey).toBe('auto-dispatch-reminder-sync:s1:2026-08-11:08:00');
    });
  });

  test('a later failed move to another time on the same date is a new notice (Codex #6208 r1)', async () => {
    AppointmentReminders.handleReschedule.mockRejectedValueOnce(new Error('reminder store down'));
    movableQueue();
    await applyAutoDispatchMove(SERVICE, { ...BEST, start_time: '13:00', end_time: '15:00' }, 'run1', {});
    expect(notifications.notifyAdmin.mock.calls[0][3].dedupeKey).toBe('auto-dispatch-reminder-sync:s1:2026-08-11:13:00');
  });

  test('a failed notice never fails the committed move', async () => {
    AppointmentReminders.handleReschedule.mockRejectedValueOnce(new Error('reminder store down'));
    notifications.notifyAdmin.mockRejectedValueOnce(new Error('notification store down'));
    movableQueue();
    await expect(applyAutoDispatchMove(SERVICE, BEST, 'run1', {})).resolves.toMatchObject({ ok: true });
  });

  // handleReschedule catches its own errors and resolves null, as it does for
  // a visit with no reminder row: the row itself tells the two apart.
  test('a sync that resolved null with the reminder still on another time tells staff', async () => {
    AppointmentReminders.handleReschedule.mockResolvedValueOnce(null);
    AppointmentReminders.composeScheduledApptTime = jest.fn(() => new Date('2026-08-11T12:00:00Z'));
    movableQueue();
    db.mockImplementation(tableReader({
      appointment_reminders: { appointment_time: '2026-08-04T13:00:00Z' },
      scheduled_services: { id: 's1', scheduled_date: '2026-08-11', window_start: '08:00' },
    }));
    await expect(applyAutoDispatchMove(SERVICE, BEST, 'run1', {})).resolves.toMatchObject({ ok: true });
    expect(notifications.notifyAdmin).toHaveBeenCalledTimes(1);
  });

  // The reminder follows the canonical arrival (reservation_arrival_start), which
  // differs from the candidate's start for a sequentially allocated member.
  test('compares the reminder with the committed row\'s canonical arrival, not the candidate start', async () => {
    AppointmentReminders.composeScheduledApptTime = jest.fn(({ scheduled_date: d, window_start: t }) => new Date(`${d}T${t}:00Z`));
    db.raw = jest.fn(async () => ({ rows: [{ window_start: '10:15' }] }));
    const committed = { id: 's1', scheduled_date: '2026-08-11', window_start: '08:00', reservation_service_mix: { allocatedServiceIds: ['s1', 's2'] } };
    for (const [reminderTime, expectNotice] of [['2026-08-11T10:15:00Z', false], ['2026-08-11T08:00:00Z', true]]) {
      notifications.notifyAdmin.mockClear();
      AppointmentReminders.handleReschedule.mockResolvedValueOnce(null);
      movableQueue();
      db.mockImplementation(tableReader({ appointment_reminders: { appointment_time: reminderTime }, scheduled_services: committed }));
      await applyAutoDispatchMove(SERVICE, BEST, 'run1', {});
      expect(AppointmentReminders.composeScheduledApptTime).toHaveBeenLastCalledWith({ scheduled_date: '2026-08-11', window_start: '10:15' });
      expect(notifications.notifyAdmin).toHaveBeenCalledTimes(expectNotice ? 1 : 0);
    }
  });

  // Staff rescheduled the visit between the two reads: the old reminder and
  // the new visit are not one state, and that writer syncs its own reminder
  // (Codex #6208 r20 P2).
  test('a visit that changed during the reminder check raises nothing', async () => {
    AppointmentReminders.composeScheduledApptTime = jest.fn()
      .mockReturnValueOnce(new Date('2026-08-11T12:00:00Z'))
      .mockReturnValueOnce(new Date('2026-08-13T12:00:00Z'));
    AppointmentReminders.handleReschedule.mockResolvedValueOnce(null);
    movableQueue();
    db.mockImplementation(tableReader({ appointment_reminders: { appointment_time: '2026-08-11T12:00:00Z' }, scheduled_services: { id: 's1', scheduled_date: '2026-08-11', window_start: '08:00' } }));
    await applyAutoDispatchMove(SERVICE, BEST, 'run1', {});
    expect(notifications.notifyAdmin).not.toHaveBeenCalled();
  });

  // A later move whose sync worked repaired the reminder: the visit's open
  // reminder-sync notices close; a failed sync closes nothing (Codex #6208 r25 P2).
  describe('closing a reminder-sync notice', () => {
    const closer = () => {
      const calls = { like: [], update: jest.fn().mockResolvedValue(1) };
      const q = { where() { return this; }, whereNot(...a) { calls.not = a; return this; }, whereRaw(sql, b) { calls.like.push(b); return this; }, update: calls.update };
      return { calls, q };
    };
    const withNotifications = (q) => { const read = db.getMockImplementation(); db.mockImplementation((table) => (table === 'notifications' ? q : read(table))); };

    test('a sync that returned the reminder record closes this visit\'s notices', async () => {
      AppointmentReminders.handleReschedule.mockResolvedValueOnce({ id: 'r1', confirmation_sent: true });
      movableQueue();
      const { calls, q } = closer();
      withNotifications(q);
      await applyAutoDispatchMove(SERVICE, BEST, 'run1', {});
      expect(calls.like).toEqual([['auto-dispatch-reminder-sync:s1:%']]);
      // Done rows are rewritten too (no done_at filter); only resolved rows are skipped (r26 P2).
      expect(calls.not).toEqual(['title', 'Reminder time alert resolved']);
      expect(notifications._private.doneColumns).toHaveBeenCalledWith(expect.objectContaining({ keepExisting: true }));
      expect(calls.update).toHaveBeenCalledWith(expect.objectContaining({ title: 'Reminder time alert resolved', done_by: 'auto-dispatch' }));
      expect(notifications.notifyAdmin).not.toHaveBeenCalled();
    });

    test('a failed sync with the reminder still on the old time closes nothing', async () => {
      AppointmentReminders.handleReschedule.mockRejectedValueOnce(new Error('reminder store down'));
      AppointmentReminders.composeScheduledApptTime = jest.fn(() => new Date('2026-08-11T12:00:00Z'));
      movableQueue();
      db.mockImplementation(tableReader({ appointment_reminders: { appointment_time: '2026-08-04T13:00:00Z' }, scheduled_services: { id: 's1', scheduled_date: '2026-08-11', window_start: '08:00' } }));
      const { calls, q } = closer();
      q.select = async () => [];
      withNotifications(q);
      db.raw = jest.fn((x) => x);
      await applyAutoDispatchMove(SERVICE, BEST, 'run1', {});
      expect(calls.update).not.toHaveBeenCalled();
      expect(notifications.notifyAdmin).toHaveBeenCalledTimes(1);
    });
  });

  // A cancelled reminder, or one for a visit no longer open, cannot go out
  // (Codex #6208 r22 P2).
  test.each([
    ['the reminder is cancelled', { appointment_time: '2026-08-04T13:00:00Z', cancelled: true }, { id: 's1', scheduled_date: '2026-08-11', window_start: '08:00', status: 'confirmed' }],
    ['the reminder is sibling-suppressed', { appointment_time: '2026-08-04T13:00:00Z', suppressed_by_sibling: true }, { id: 's1', scheduled_date: '2026-08-11', window_start: '08:00', status: 'confirmed' }],
    ['the reminder is a pre-closed placeholder', { appointment_time: '2026-08-04T13:00:00Z', windows_preclosed: true }, { id: 's1', scheduled_date: '2026-08-11', window_start: '08:00', status: 'confirmed' }],
    ['the visit is cancelled', { appointment_time: '2026-08-04T13:00:00Z', cancelled: false }, { id: 's1', scheduled_date: '2026-08-11', window_start: '08:00', status: 'cancelled' }],
    ['the visit waits for a new slot (rescheduled)', { appointment_time: '2026-08-04T13:00:00Z', cancelled: false }, { id: 's1', scheduled_date: '2026-08-11', window_start: '08:00', status: 'rescheduled' }],
  ])('a stale reminder time raises nothing when %s', async (_label, reminder, visit) => {
    AppointmentReminders.composeScheduledApptTime = jest.fn(() => new Date('2026-08-11T12:00:00Z'));
    AppointmentReminders.handleReschedule.mockResolvedValueOnce(null);
    movableQueue();
    db.mockImplementation(tableReader({ appointment_reminders: reminder, scheduled_services: visit }));
    await applyAutoDispatchMove(SERVICE, BEST, 'run1', {});
    expect(notifications.notifyAdmin).not.toHaveBeenCalled();
  });

  test('a quiet sync whose check cannot be read is escalated to staff (Codex #6208 r5 P2)', async () => {
    AppointmentReminders.handleReschedule.mockResolvedValueOnce(null);
    movableQueue();
    db.mockImplementation(tableReader({ appointment_reminders: { appointment_time: '2026-08-04T13:00:00Z' }, scheduled_services: undefined }));
    await expect(applyAutoDispatchMove(SERVICE, BEST, 'run1', {})).resolves.toMatchObject({ ok: true });
    expect(notifications.notifyAdmin).toHaveBeenCalledTimes(1);
  });

  test('a sync that resolved null for a visit with no reminder row, or a row on the new time, raises nothing', async () => {
    AppointmentReminders.composeScheduledApptTime = jest.fn(() => new Date('2026-08-11T12:00:00Z'));
    for (const row of [undefined, { appointment_time: '2026-08-11T12:00:00Z' }]) {
      AppointmentReminders.handleReschedule.mockResolvedValueOnce(null);
      movableQueue();
      db.mockImplementation(tableReader({ appointment_reminders: row, scheduled_services: { id: 's1', scheduled_date: '2026-08-11', window_start: '08:00' } }));
      await applyAutoDispatchMove(SERVICE, BEST, 'run1', {});
    }
    expect(notifications.notifyAdmin).not.toHaveBeenCalled();
  });

  // A newer move holds another slot: that writer owns the reminder, so this
  // run neither rings nor closes anything for it.
  test('a sync skipped as stale (a newer move holds another slot) rings nobody and closes nothing', async () => {
    AppointmentReminders.handleReschedule.mockResolvedValueOnce({ skippedStale: true });
    movableQueue();
    const tables = [];
    const read = db.getMockImplementation();
    db.mockImplementation((table) => { tables.push(table); return read(table); });
    await expect(applyAutoDispatchMove(SERVICE, BEST, 'run1', {})).resolves.toMatchObject({ ok: true });
    expect(notifications.notifyAdmin).not.toHaveBeenCalled();
    expect(tables).not.toContain('notifications');
    expect(tables).not.toContain('appointment_reminders');
  });

  test('a grouped sibling whose reminder is off its committed slot gets its own notice (Codex #6208 r3)', async () => {
    SmartRebooker.reschedule.mockResolvedValueOnce({
      success: true, landedStatus: 'confirmed',
      visitMove: { visitId: 'v1', moved: ['s1', 's2'], failed: [], members: [
        { id: 's1', isPrimary: true, previousStatus: 'confirmed' },
        { id: 's2', isPrimary: false, previousStatus: 'confirmed', landedStatus: 'confirmed', landed: { scheduled_date: '2026-08-11', window_start: '09:30', window_end: '10:30' } },
      ] },
    });
    AppointmentReminders.handleReschedule.mockResolvedValueOnce({ id: 'r1', confirmation_sent: true });
    // The tapped row's sync resolved a reminder row (nothing to inspect); the
    // sibling's reminder row still names the old slot.
    AppointmentReminders.composeScheduledApptTime = jest.fn(({ window_start: t }) => new Date(`2026-08-11T${t}:00Z`));
    movableQueue();
    movableRows.push({ where() { return this; }, update: jest.fn().mockResolvedValue(1) }); // sibling stamp
    db.mockImplementation(tableReader({
      appointment_reminders: { appointment_time: '2026-08-04T13:00:00Z' },
      scheduled_services: { id: 's2', scheduled_date: '2026-08-11', window_start: '09:30' },
    }));
    await expect(applyAutoDispatchMove(SERVICE, BEST, 'run1', {})).resolves.toMatchObject({ ok: true });
    expect(notifications.notifyAdmin).toHaveBeenCalledTimes(1);
    expect(notifications.notifyAdmin).toHaveBeenCalledWith(
      'schedule_conflict', 'Schedule — check the reminder time on a moved visit', expect.stringContaining('Aug 11'),
      expect.objectContaining({
        link: '/admin/dispatch?tab=schedule&date=2026-08-11&appointment=s2',
        dedupeKey: 'auto-dispatch-reminder-sync:s2:2026-08-11:09:30',
        metadata: expect.objectContaining({ scheduledServiceId: 's2' }),
      }),
    );
  });

  test('a clean reminder sync raises no notice', async () => {
    AppointmentReminders.handleReschedule.mockResolvedValueOnce({ id: 'r1', confirmation_sent: true });
    movableQueue();
    await applyAutoDispatchMove(SERVICE, BEST, 'run1', {});
    expect(notifications.notifyAdmin).not.toHaveBeenCalled();
  });
});

test('aborts (STALE_PLACEMENT) when the visit was locked after scoring', async () => {
  db.mockImplementation(() => readRow({ scheduled_date: '2026-08-04', window_start: '09:00', window_end: '11:00', technician_id: 't1', status: 'confirmed', auto_dispatch_locked: true, auto_dispatch_excluded: false }));
  await expect(applyAutoDispatchMove(SERVICE, BEST, 'run1', {})).rejects.toMatchObject({ code: 'STALE_PLACEMENT' });
  expect(SmartRebooker.reschedule).not.toHaveBeenCalled();
});

test('aborts when status flipped to rescheduled (customer request) after scoring', async () => {
  db.mockImplementation(() => readRow({ scheduled_date: '2026-08-04', window_start: '09:00', window_end: '11:00', technician_id: 't1', status: 'rescheduled', auto_dispatch_locked: false, auto_dispatch_excluded: false }));
  await expect(applyAutoDispatchMove(SERVICE, BEST, 'run1', {})).rejects.toMatchObject({ code: 'STALE_PLACEMENT' });
  expect(SmartRebooker.reschedule).not.toHaveBeenCalled();
});

test('aborts when window_end changed since scoring', async () => {
  db.mockImplementation(() => readRow({ scheduled_date: '2026-08-04', window_start: '09:00', window_end: '10:00', technician_id: 't1', status: 'confirmed', auto_dispatch_locked: false, auto_dispatch_excluded: false }));
  await expect(applyAutoDispatchMove(SERVICE, BEST, 'run1', {})).rejects.toMatchObject({ code: 'STALE_PLACEMENT' });
  expect(SmartRebooker.reschedule).not.toHaveBeenCalled();
});

test('a grouped stop moved as a unit: a pending sibling that landed pending gets the bookkeeping stamp, no status write and no history row', async () => {
  SmartRebooker.reschedule.mockResolvedValueOnce({
    success: true, landedStatus: 'confirmed',
    visitMove: { visitId: 'v1', moved: ['s1', 's2'], failed: [], members: [
      { id: 's1', isPrimary: true, previousStatus: 'confirmed' },
      { id: 's2', isPrimary: false, previousStatus: 'pending', landedStatus: 'pending', landed: { scheduled_date: '2026-08-11', window_start: '08:00', window_end: '10:00' } },
    ] },
  });
  const updateTapped = jest.fn().mockResolvedValue(1);
  const sibWhere = jest.fn();
  const updateSib = jest.fn().mockResolvedValue(1);
  const insert = jest.fn().mockResolvedValue();
  const queue = [
    readRow({ scheduled_date: '2026-08-04', window_start: '09:00', window_end: '11:00', technician_id: 't1', status: 'confirmed', auto_dispatch_locked: false, auto_dispatch_excluded: false }),
    { where() { return this; }, update: updateTapped },
    { where(pred) { sibWhere(pred); return this; }, update: updateSib },
    { insert },
  ];
  db.mockImplementation(() => queue.shift());

  const res = await applyAutoDispatchMove(SERVICE, BEST, 'run1', { notifyCustomers: false });
  expect(res).toMatchObject({ ok: true, post_status: 'confirmed' });
  expect(updateTapped.mock.calls[0][0].status).toBeUndefined();
  expect(sibWhere).toHaveBeenCalledWith({ id: 's2', status: 'pending', scheduled_date: '2026-08-11', window_start: '08:00', window_end: '10:00' });
  expect(updateSib.mock.calls[0][0]).toMatchObject({ last_auto_dispatch_run_id: 'run1', auto_dispatch_change_count: { raw: 'COALESCE(auto_dispatch_change_count, 0) + 1' } });
  expect(updateSib.mock.calls[0][0].status).toBeUndefined();
  expect(insert).not.toHaveBeenCalled();
});

test('a grouped pending sibling that the move rewound to confirmed is restored to pending with a compensating history row', async () => {
  SmartRebooker.reschedule.mockResolvedValueOnce({
    success: true, landedStatus: 'confirmed',
    visitMove: { visitId: 'v1', moved: ['s1', 's2'], failed: [], members: [
      { id: 's1', isPrimary: true, previousStatus: 'confirmed' },
      { id: 's2', isPrimary: false, previousStatus: 'pending', landedStatus: 'confirmed', landed: { scheduled_date: '2026-08-11', window_start: '08:00', window_end: '10:00' } },
    ] },
  });
  const updateSib = jest.fn().mockResolvedValue(1);
  const insert = jest.fn().mockResolvedValue();
  const queue = [
    readRow({ scheduled_date: '2026-08-04', window_start: '09:00', window_end: '11:00', technician_id: 't1', status: 'confirmed', auto_dispatch_locked: false, auto_dispatch_excluded: false }),
    { where() { return this; }, update: jest.fn().mockResolvedValue(1) },
    { where() { return this; }, update: updateSib },
    { insert },
  ];
  db.mockImplementation(() => queue.shift());

  await applyAutoDispatchMove(SERVICE, BEST, 'run1', { notifyCustomers: false });
  expect(updateSib.mock.calls[0][0]).toMatchObject({ status: 'pending', last_auto_dispatch_run_id: 'run1' });
  expect(insert).toHaveBeenCalledWith({ job_id: 's2', from_status: 'confirmed', to_status: 'pending', transitioned_by: null });
});

test('a grouped sibling whose status moved on after the unit move (cancel/complete/start) is NOT rewound to pending and gets no false history row', async () => {
  SmartRebooker.reschedule.mockResolvedValueOnce({
    success: true, landedStatus: 'confirmed',
    visitMove: { visitId: 'v1', moved: ['s1', 's2'], failed: [], members: [
      { id: 's1', isPrimary: true, previousStatus: 'confirmed' },
      { id: 's2', isPrimary: false, previousStatus: 'pending', landedStatus: 'confirmed', landed: { scheduled_date: '2026-08-11', window_start: '08:00', window_end: '10:00' } },
    ] },
  });
  const updateTapped = jest.fn().mockResolvedValue(1);
  const sibWhere = jest.fn();
  const updateSibFenced = jest.fn().mockResolvedValue(0); // status is no longer 'confirmed'
  const updateSibPlain = jest.fn().mockResolvedValue(1);
  const insert = jest.fn().mockResolvedValue();
  const queue = [
    readRow({ scheduled_date: '2026-08-04', window_start: '09:00', window_end: '11:00', technician_id: 't1', status: 'confirmed', auto_dispatch_locked: false, auto_dispatch_excluded: false }),
    { where() { return this; }, update: updateTapped },
    { where(pred) { sibWhere(pred); return this; }, update: updateSibFenced },
    { where() { return this; }, update: updateSibPlain },
  ];
  db.mockImplementation(() => queue.shift());

  await applyAutoDispatchMove(SERVICE, BEST, 'run1', { notifyCustomers: false });
  // fenced on status AND the landed slot (local audit): a newer confirm/move is never rewound
  expect(sibWhere).toHaveBeenCalledWith({ id: 's2', status: 'confirmed', scheduled_date: '2026-08-11', window_start: '08:00', window_end: '10:00', customer_confirmed: false });
  expect(updateSibPlain).not.toHaveBeenCalled(); // fence miss ⇒ no stamp at all (local audit)
  expect(insert).not.toHaveBeenCalled();
});

test('a grouped visit that only PARTLY moved is an explicit failure carrying movedCount (rows that moved still get bookkeeping)', async () => {
  SmartRebooker.reschedule.mockResolvedValueOnce({
    success: true, landedStatus: 'confirmed',
    visitMove: { visitId: 'v1', moved: ['s1'], failed: [{ id: 's2', reason: 'member s2 boom', code: 'SLOT_TAKEN' }], members: [
      { id: 's1', isPrimary: true, previousStatus: 'confirmed' },
    ] },
  });
  const updateTapped = jest.fn().mockResolvedValue(1);
  const queue = [
    readRow({ scheduled_date: '2026-08-04', window_start: '09:00', window_end: '11:00', technician_id: 't1', status: 'confirmed', auto_dispatch_locked: false, auto_dispatch_excluded: false }),
    { where() { return this; }, update: updateTapped },
  ];
  db.mockImplementation(() => queue.shift());
  await expect(applyAutoDispatchMove(SERVICE, BEST, 'run1', { notifyCustomers: false }))
    .rejects.toMatchObject({ code: 'VISIT_PARTIAL_MOVE', movedCount: 1, failedMembers: ['s2'] });
  expect(updateTapped).toHaveBeenCalledTimes(1);
});

test('a full grouped move reports movedCount = every moved row', async () => {
  SmartRebooker.reschedule.mockResolvedValueOnce({
    success: true, landedStatus: 'confirmed',
    visitMove: { visitId: 'v1', moved: ['s1', 's2'], failed: [], members: [
      { id: 's1', isPrimary: true, previousStatus: 'confirmed' },
      { id: 's2', isPrimary: false, previousStatus: 'confirmed' },
    ] },
  });
  const queue = [
    readRow({ scheduled_date: '2026-08-04', window_start: '09:00', window_end: '11:00', technician_id: 't1', status: 'confirmed', auto_dispatch_locked: false, auto_dispatch_excluded: false }),
    { where() { return this; }, update: jest.fn().mockResolvedValue(1) },
    { where() { return this; }, update: jest.fn().mockResolvedValue(1) },
  ];
  db.mockImplementation(() => queue.shift());
  const res = await applyAutoDispatchMove(SERVICE, BEST, 'run1', { notifyCustomers: false });
  expect(res.movedCount).toBe(2);
});

test('a failed visit-parent retarget after a full member move is an explicit failure carrying movedCount', async () => {
  SmartRebooker.reschedule.mockResolvedValueOnce({
    success: true, landedStatus: 'confirmed',
    warnings: ['visit parent retarget failed: boom'],
    visitMove: { visitId: 'v1', moved: ['s1', 's2'], failed: [], parentRetargetFailed: true, members: [
      { id: 's1', isPrimary: true, previousStatus: 'confirmed' },
      { id: 's2', isPrimary: false, previousStatus: 'confirmed' },
    ] },
  });
  const queue = [
    readRow({ scheduled_date: '2026-08-04', window_start: '09:00', window_end: '11:00', technician_id: 't1', status: 'confirmed', auto_dispatch_locked: false, auto_dispatch_excluded: false }),
    { where() { return this; }, update: jest.fn().mockResolvedValue(1) },
    { where() { return this; }, update: jest.fn().mockResolvedValue(1) },
  ];
  db.mockImplementation(() => queue.shift());
  await expect(applyAutoDispatchMove(SERVICE, BEST, 'run1', { notifyCustomers: false }))
    .rejects.toMatchObject({ code: 'VISIT_PARENT_RETARGET_FAILED', movedCount: 2 });
});

test('the remaining per-run budget is handed to the unit move as maxUnitSize', async () => {
  const queue = [
    readRow({ scheduled_date: '2026-08-04', window_start: '09:00', window_end: '11:00', technician_id: 't1', status: 'confirmed', auto_dispatch_locked: false, auto_dispatch_excluded: false }),
    { where() { return this; }, update: jest.fn().mockResolvedValue(1) },
  ];
  db.mockImplementation(() => queue.shift());
  await applyAutoDispatchMove(SERVICE, BEST, 'run1', { notifyCustomers: false, remainingChanges: 4 });
  expect(SmartRebooker.reschedule.mock.calls[0][5].maxUnitSize).toBe(4);
});

describe('grouped member guard (codex #3609 r13 P1)', () => {
  // scheduled_services: the first call answers the member row read
  // (`siblings`), later calls are the per-sibling same-series date probes
  // (`seriesClash`, keyed by the sibling id the probe's whereNotIn excludes
  // is not observable, so one answer serves every probe).
  // Sibling rows come back customer-joined (eligibility needs customer_active +
  // geo); `eligible()` builds a row the orchestrator's gate accepts.
  const FAR = (() => { const d = new Date(); d.setUTCDate(d.getUTCDate() + 40); return d.toISOString().slice(0, 10); })();
  const eligible = (over = {}) => ({ id: 's2', service_type: 'Lawn Fertilization', is_recurring: true, recurring_parent_id: 'p2', status: 'confirmed', scheduled_date: FAR, auto_dispatch_locked: false, auto_dispatch_excluded: false, customer_active: true, customer_latitude: 27.5, customer_longitude: -82.4, ...over });
  // `capsByTech` answers the capability read per technician_id (the fence's
  // where clause); plain `caps` answers regardless of tech.
  const fakeTrx = ({ siblings = [], caps = [], capsByTech = null, seriesClash = null, planAlert = null, moveRows = [], techRows = null } = {}) => {
    const calls = [];
    let ssCalls = 0;
    const trx = jest.fn((table) => {
      calls.push(String(table).split(' ')[0]);
      const isSS = String(table).startsWith('scheduled_services');
      const probe = isSS && ssCalls++ > 0;
      let techFilter = null;
      const api = {
        where: (w) => { if (typeof w === 'function') w.call(api); else if (w && w.technician_id) techFilter = w.technician_id; else if (w && table === 'technicians' && w.id) techFilter = w.id; return api; },
        orWhere: () => api,
        whereIn: (column, values) => { if (column === 'technician_id') [techFilter] = values; return api; },
        whereNotIn: () => api, whereNull: () => api, leftJoin: () => api,
        forShare: () => api,
        // move-limit.js: the durable move-log count (reschedule_log), grouped per visit
        whereRaw: () => api, groupBy: () => api, count: () => api,
        select: async () => (table === 'reschedule_log' ? moveRows : (isSS ? siblings : (capsByTech ? (capsByTech[techFilter] || []) : caps))),
        first: async () => (table === 'recurring_plan_alerts' ? planAlert : (table === 'technicians' && techRows ? (techRows[techFilter] || null) : (probe ? seriesClash : null))),
      };
      return api;
    });
    trx.__calls = calls;
    return trx;
  };
  const primary = { id: 's1', status: 'confirmed' };

  test('applyAutoDispatchMove hands the unit mover a member guard AND the rebooker a per-row move guard', async () => {
    const queue = [
      readRow({ scheduled_date: '2026-08-04', window_start: '09:00', window_end: '11:00', technician_id: 't1', status: 'confirmed', auto_dispatch_locked: false, auto_dispatch_excluded: false }),
      { where() { return this; }, update: jest.fn().mockResolvedValue(1) },
    ];
    db.mockImplementation(() => queue.shift());
    await applyAutoDispatchMove(SERVICE, BEST, 'run1', {});
    const opts = SmartRebooker.reschedule.mock.calls[0][5];
    expect(typeof opts.memberGuard).toBe('function');
    expect(typeof opts.moveGuard).toBe('function');
    // Legacy/unverified candidate without route_order_ids keeps prior placement behavior.
    expect(opts.placeInRoute).toBeUndefined();
  });

  test('placeInRouteOpts passes expectedNeighbours and vanDepartureMin for ordinary route_order_ids moves, and retries ROUTE_ORDER_CHANGED', async () => {
    const prevShared = process.env.GATE_AUTO_DISPATCH_SHARED_MODEL;
    process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = 'true';
    try {
      const cand1 = { ...BEST, date: '2026-08-06', start_time: '10:00', end_time: '11:00', route_order_ids: ['p1', '__candidate__', 'n1'] };
      const cand2 = { ...BEST, date: '2026-08-07', start_time: '11:00', end_time: '12:00', route_order_ids: ['p2', '__candidate__'] };
      const row = readRow({ scheduled_date: '2026-08-04', window_start: '09:00', window_end: '11:00', technician_id: 't1', status: 'confirmed', auto_dispatch_locked: false, auto_dispatch_excluded: false });
      const queue = [row, row, { where() { return this; }, update: jest.fn().mockResolvedValue(1) }];
      db.mockImplementation(() => queue.shift());
      SmartRebooker.reschedule
        .mockRejectedValueOnce(Object.assign(new Error('neighbors changed'), { code: 'ROUTE_ORDER_CHANGED', statusCode: 409 }))
        .mockResolvedValueOnce({ success: true, landedStatus: 'confirmed' });
      const out = await applyAutoDispatchMove(SERVICE, cand1, 'run1', { departureMinutes: 450, alternateCandidates: [cand2] });
      expect(out.ok).toBe(true);
      expect(out.attempts).toBe(2);
      expect(out.applied).toBe(cand2);
      expect(SmartRebooker.reschedule.mock.calls[0][5].placeInRoute).toBe(true);
      expect(SmartRebooker.reschedule.mock.calls[0][5].placeInRouteOpts).toEqual({
        autoDispatchPlace: true, startPoints: true, vanDepartureMin: 450, expectedNeighbours: { prevId: 'p1', nextId: 'n1' },
      });
      expect(SmartRebooker.reschedule.mock.calls[1][5].placeInRoute).toBe(true);
      expect(SmartRebooker.reschedule.mock.calls[1][5].placeInRouteOpts).toEqual({
        autoDispatchPlace: true, startPoints: true, vanDepartureMin: 450, expectedNeighbours: { prevId: 'p2', nextId: null },
      });

      // Rescoring after ROUTE_ORDER_CHANGED allows retrying the SAME slot when refreshed with new neighbors.
      SmartRebooker.reschedule.mockReset();
      const cand1Refreshed = { ...cand1, route_order_ids: ['p1', '__candidate__', 'n2'] };
      const queue2 = [row, row, { where() { return this; }, update: jest.fn().mockResolvedValue(1) }];
      db.mockImplementation(() => queue2.shift());
      SmartRebooker.reschedule
        .mockRejectedValueOnce(Object.assign(new Error('neighbors changed'), { code: 'ROUTE_ORDER_CHANGED', statusCode: 409 }))
        .mockResolvedValueOnce({ success: true, landedStatus: 'confirmed' });
      const rescore = jest.fn().mockResolvedValue({ kind: 'move', rankedCandidates: [cand1Refreshed] });
      const out2 = await applyAutoDispatchMove(SERVICE, cand1, 'run1', { departureMinutes: 450, rescore });
      expect(out2.ok).toBe(true);
      expect(out2.attempts).toBe(2);
      expect(out2.applied).toBe(cand1Refreshed);
    } finally {
      if (prevShared === undefined) delete process.env.GATE_AUTO_DISPATCH_SHARED_MODEL;
      else process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = prevShared;
    }
  });

  test('move guard: the tapped row (standalone or primary) is re-checked against the receiving tech inside the move trx — Off refuses, active/missing pass, tech unchanged included', async () => {
    const { makeMoveGuard } = require('../services/auto-dispatch/apply');
    const lawnRow = { ...SERVICE, service_type: 'Lawn Fertilization' };
    const lawn = classifyServiceCategory(lawnRow.service_type);
    // Same tech as the row (BEST.technician_id === SERVICE.technician_id): still read.
    const guard = makeMoveGuard({ service: lawnRow, best: BEST });
    let trx = fakeTrx({ caps: [{ service_category: lawn, active: false }] });
    await expect(guard({ trx, technicianId: 't1' })).rejects.toMatchObject({ code: 'VISIT_AUTO_DISPATCH_CAPABILITY_GUARD', statusCode: 409 });
    // technician row share-locked FIRST (serializes with the editor's FOR UPDATE), then the read
    // the lawn visit's mowing rule re-read first (mowing-days.js assertDestinationClear)
    expect(trx.__calls).toEqual(['property_preferences', 'technicians', 'technician_capabilities']);
    trx = fakeTrx({ caps: [{ service_category: lawn, active: true }] });
    await expect(guard({ trx, technicianId: 't1' })).resolves.toBeUndefined();
    trx = fakeTrx({ caps: [] });
    await expect(guard({ trx, technicianId: 't1' })).resolves.toBeUndefined();
    // The DESTINATION (placement) tech is what gets checked, not the tech the
    // rebooker says the row is kept on: the unit mover strips technicianId
    // from member moves, so that "kept" tech is the old one. Old tech Off for
    // lawn + destination active → passes; destination Off → refuses.
    const toT2 = makeMoveGuard({ service: lawnRow, best: { ...BEST, technician_id: 't2' } });
    trx = fakeTrx({ capsByTech: { t1: [{ service_category: lawn, active: false }], t2: [{ service_category: lawn, active: true }] } });
    await expect(toT2({ trx, technicianId: 't1' })).resolves.toBeUndefined();
    trx = fakeTrx({ capsByTech: { t1: [{ service_category: lawn, active: true }], t2: [{ service_category: lawn, active: false }] } });
    await expect(toT2({ trx, technicianId: 't1' })).rejects.toMatchObject({ code: 'VISIT_AUTO_DISPATCH_CAPABILITY_GUARD' });
    // No receiving tech at all → no capability read (the lawn visit's mowing rule is still re-read).
    const unassigned = makeMoveGuard({ service: { ...lawnRow, technician_id: null }, best: { ...BEST, technician_id: null } });
    trx = fakeTrx();
    await expect(unassigned({ trx, technicianId: null })).resolves.toBeUndefined();
    expect(trx.__calls).toEqual(['property_preferences']);
    // A grouped SIBLING moved by the unit mover: the rebooker hands its own row,
    // which is what gets checked — not the closure's primary.
    const pestPrimary = makeMoveGuard({ service: { ...SERVICE, service_type: 'Quarterly Pest Control' }, best: BEST });
    trx = fakeTrx({ caps: [{ service_category: lawn, active: false }] });
    await expect(pestPrimary({ trx, technicianId: 't1', service: { id: 's2', service_type: 'Lawn Fertilization' } })).rejects.toMatchObject({ code: 'VISIT_AUTO_DISPATCH_CAPABILITY_GUARD' });
  });

  test('move guard: the moving visit\'s territory is read again at apply (GATE_TERRITORY_NIGHT_RUN) — a ZIP that changed hands after the run scored it refuses', async () => {
    const { makeMoveGuard } = require('../services/auto-dispatch/apply');
    const candidateSlots = require('../services/auto-dispatch/candidate-slots');
    const prior = process.env.GATE_TERRITORY_NIGHT_RUN;
    const own = jest.spyOn(candidateSlots, 'territoryTechnicianForVisit');
    try {
      process.env.GATE_TERRITORY_NIGHT_RUN = 'true';
      const unassigned = { ...SERVICE, technician_id: null, service_type: 'General Pest Control', service_address_zip: '34293' };
      const guard = makeMoveGuard({ service: unassigned, best: { ...BEST, technician_id: 't2' } });
      // The run scored t2's slot; the ZIP now belongs to t9.
      own.mockResolvedValue('t9');
      await expect(guard({ trx: fakeTrx(), technicianId: 't2' })).rejects.toMatchObject({
        code: 'VISIT_AUTO_DISPATCH_CAPABILITY_GUARD', message: expect.stringContaining('belongs to another technician\'s territory'),
      });
      expect(own).toHaveBeenCalledWith(expect.objectContaining({ id: 's1', service_address_zip: '34293' }), null);
      // Still t2's territory, or no territory technician: the move goes on.
      for (const owner of ['t2', null]) {
        own.mockResolvedValue(owner);
        await expect(guard({ trx: fakeTrx(), technicianId: 't2' })).resolves.toBeUndefined();
      }
      // Gate off: no territory read at all.
      delete process.env.GATE_TERRITORY_NIGHT_RUN;
      own.mockClear();
      own.mockResolvedValue('t9');
      await expect(guard({ trx: fakeTrx(), technicianId: 't2' })).resolves.toBeUndefined();
      expect(own).not.toHaveBeenCalled();
    } finally {
      own.mockRestore();
      if (prior === undefined) delete process.env.GATE_TERRITORY_NIGHT_RUN; else process.env.GATE_TERRITORY_NIGHT_RUN = prior;
    }
  });

  test('move guard: the line\'s cover technician may take an unassigned territory visit; a third technician may not (GATE_TERRITORY_NIGHT_RUN)', async () => {
    const { makeMoveGuard } = require('../services/auto-dispatch/apply');
    const candidateSlots = require('../services/auto-dispatch/candidate-slots');
    const prior = process.env.GATE_TERRITORY_NIGHT_RUN;
    const own = jest.spyOn(candidateSlots, 'territoryTechnicianForVisit').mockResolvedValue('t9');
    const cover = jest.spyOn(candidateSlots, 'territoryCoverForVisit');
    try {
      process.env.GATE_TERRITORY_NIGHT_RUN = 'true';
      const unassigned = { ...SERVICE, technician_id: null, service_type: 'General Pest Control', service_address_zip: '34293' };
      const guardFor = (techId) => makeMoveGuard({ service: unassigned, best: { ...BEST, technician_id: techId } });
      // t9 owns the ZIP; t2 is the line's cover: accepted. t3 is neither: refused.
      cover.mockResolvedValue('t2');
      await expect(guardFor('t2')({ trx: fakeTrx(), technicianId: 't2' })).resolves.toBeUndefined();
      expect(cover).toHaveBeenCalledWith(expect.objectContaining({ id: 's1', service_address_zip: '34293' }), null);
      await expect(guardFor('t3')({ trx: fakeTrx(), technicianId: 't3' })).rejects.toMatchObject({
        code: 'VISIT_AUTO_DISPATCH_CAPABILITY_GUARD', message: expect.stringContaining('belongs to another technician\'s territory'),
      });
      // No cover on the line: only the territory technician.
      cover.mockResolvedValue(null);
      await expect(guardFor('t2')({ trx: fakeTrx(), technicianId: 't2' })).rejects.toMatchObject({ code: 'VISIT_AUTO_DISPATCH_CAPABILITY_GUARD' });
      // The territory technician himself never reads the cover.
      cover.mockClear();
      own.mockResolvedValue('t2');
      await expect(guardFor('t2')({ trx: fakeTrx(), technicianId: 't2' })).resolves.toBeUndefined();
      expect(cover).not.toHaveBeenCalled();
    } finally {
      own.mockRestore();
      cover.mockRestore();
      if (prior === undefined) delete process.env.GATE_TERRITORY_NIGHT_RUN; else process.env.GATE_TERRITORY_NIGHT_RUN = prior;
    }
  });

  describe('move guard: the start points the move was scored from (GATE_TECH_START_POINTS)', () => {
    const { makeMoveGuard } = require('../services/auto-dispatch/apply');
    const ORIGINAL = process.env.GATE_TECH_START_POINTS;
    afterEach(() => { if (ORIGINAL === undefined) delete process.env.GATE_TECH_START_POINTS; else process.env.GATE_TECH_START_POINTS = ORIGINAL; });
    const HQ = require('../services/route-optimizer').HQ;
    const HOME = { lat: 27.0998, lng: -82.4543 };
    const OTHER_HOME = { lat: 27.2, lng: -82.3 };
    const row = (point) => ({ start_lat: point ? String(point.lat) : null, start_lng: point ? String(point.lng) : null });
    // Scored from HOME for t1 and the office for t2.
    const scoredFrom = (id) => ({ t1: HOME, t2: HQ }[id]);
    const guardFor = (best, startPointFor = scoredFrom) => makeMoveGuard({ service: SERVICE, best, config: { startPointFor } });

    test('gate on, point unchanged: the move passes; the technician is re-read once, after the capability read', async () => {
      process.env.GATE_TECH_START_POINTS = 'true';
      const trx = fakeTrx({ techRows: { t1: row(HOME) } });
      await expect(guardFor(BEST)({ trx, technicianId: 't1' })).resolves.toBeUndefined();
      expect(trx.__calls.filter((t) => t === 'technicians')).toHaveLength(2); // capability share lock + start point fence
    });

    test('gate on, source start address edited after scoring: refused with START_POINT_CHANGED, no coordinate in the error', async () => {
      process.env.GATE_TECH_START_POINTS = 'true';
      const err = await guardFor(BEST)({ trx: fakeTrx({ techRows: { t1: row(OTHER_HOME) } }), technicianId: 't1' }).catch((e) => e);
      expect(err).toMatchObject({ code: 'START_POINT_CHANGED', statusCode: 409, isOperational: true });
      expect(JSON.stringify([err.message, err.code])).not.toMatch(/27\.|82\./);
    });

    test('gate on, start address cleared after scoring: refused', async () => {
      process.env.GATE_TECH_START_POINTS = 'true';
      await expect(guardFor(BEST)({ trx: fakeTrx({ techRows: { t1: row(null) } }), technicianId: 't1' })).rejects.toMatchObject({ code: 'START_POINT_CHANGED' });
    });

    test('gate on, a tech scored from the office who gained a start address is refused', async () => {
      process.env.GATE_TECH_START_POINTS = 'true';
      const toT2 = guardFor({ ...BEST, technician_id: 't2' });
      await expect(toT2({ trx: fakeTrx({ techRows: { t1: row(HOME), t2: row(OTHER_HOME) } }), technicianId: 't1' })).rejects.toMatchObject({ code: 'START_POINT_CHANGED' });
      // t2 still without an address, t1 unchanged: the move to t2 passes (both techs checked).
      const trx = fakeTrx({ techRows: { t1: row(HOME), t2: row(null) } });
      await expect(toT2({ trx, technicianId: 't1' })).resolves.toBeUndefined();
      expect(trx.__calls.filter((t) => t === 'technicians')).toHaveLength(3); // t2 capability lock + t1 and t2 fence
    });

    test('gate on, only the SOURCE tech changed on a move to another tech: refused', async () => {
      process.env.GATE_TECH_START_POINTS = 'true';
      const toT2 = guardFor({ ...BEST, technician_id: 't2' });
      await expect(toT2({ trx: fakeTrx({ techRows: { t1: row(OTHER_HOME), t2: row(null) } }), technicianId: 't1' })).rejects.toMatchObject({ code: 'START_POINT_CHANGED' });
    });

    test('gate on, an unassigned visit whose current day was scored on t1\'s route, moving to t2: t1 is fenced too', async () => {
      process.env.GATE_TECH_START_POINTS = 'true';
      const toT2 = makeMoveGuard({
        service: { ...SERVICE, technician_id: null }, best: { ...BEST, technician_id: 't2' }, config: { startPointFor: scoredFrom, sourceDayTechnicianId: 't1' },
      });
      await expect(toT2({ trx: fakeTrx({ techRows: { t1: row(OTHER_HOME), t2: row(null) } }), technicianId: null })).rejects.toMatchObject({ code: 'START_POINT_CHANGED' });
      const trx = fakeTrx({ techRows: { t1: row(HOME), t2: row(null) } });
      await expect(toT2({ trx, technicianId: null })).resolves.toBeUndefined();
      expect(trx.__calls.filter((t) => t === 'technicians')).toHaveLength(3); // t2 capability lock + t1 and t2 fence
    });

    test('gate off: no extra technicians query (office everywhere)', async () => {
      delete process.env.GATE_TECH_START_POINTS;
      const trx = fakeTrx({ techRows: { t1: row(OTHER_HOME) } });
      await expect(guardFor(BEST, () => HQ)({ trx, technicianId: 't1' })).resolves.toBeUndefined();
      expect(trx.__calls.filter((t) => t === 'technicians')).toHaveLength(1); // the capability lock only
    });

    test('gate switched off after home-based scoring: the move is refused (the scored point was not the office)', async () => {
      delete process.env.GATE_TECH_START_POINTS;
      const trx = fakeTrx({ techRows: { t1: row(HOME) } });
      await expect(guardFor(BEST, () => HOME)({ trx, technicianId: 't1' })).rejects.toMatchObject({ code: 'START_POINT_CHANGED' });
      expect(trx.__calls.filter((t) => t === 'technicians')).toHaveLength(1); // still no start point query
    });

    test('the lookup reaches the move guard of every attempt, a SLOT_TAKEN fallback included', async () => {
      process.env.GATE_TECH_START_POINTS = 'true';
      process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = 'true';
      try {
        const alt = { ...BEST, start_time: '13:00', end_time: '15:00' };
        const live = readRow({ scheduled_date: '2026-08-04', window_start: '09:00', window_end: '11:00', technician_id: 't1', status: 'confirmed', auto_dispatch_locked: false, auto_dispatch_excluded: false });
        const queue = [live, live];
        db.mockImplementation(() => queue.shift() || { where() { return this; }, update: jest.fn().mockResolvedValue(1), insert: jest.fn(), first: async () => null });
        SmartRebooker.reschedule.mockRejectedValueOnce(Object.assign(new Error('taken'), { code: 'SLOT_TAKEN' }));
        await applyAutoDispatchMove(SERVICE, BEST, 'run1', { startPointFor: scoredFrom, alternateCandidates: [alt] });
        expect(SmartRebooker.reschedule).toHaveBeenCalledTimes(2);
        for (const call of SmartRebooker.reschedule.mock.calls) {
          const trx = fakeTrx({ techRows: { t1: row(OTHER_HOME) } });
          await expect(call[5].moveGuard({ trx, technicianId: 't1' })).rejects.toMatchObject({ code: 'START_POINT_CHANGED' });
        }
      } finally {
        delete process.env.GATE_AUTO_DISPATCH_SHARED_MODEL;
      }
    });

    test('a fallback authorized by a re-evaluation fences THAT evaluation\'s current-day technician', async () => {
      process.env.GATE_TECH_START_POINTS = 'true';
      process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = 'true';
      try {
        const unassigned = { ...SERVICE, technician_id: null };
        const fresh = { ...BEST, start_time: '13:00', end_time: '15:00' };
        // The rescore after SLOT_TAKEN scored the unassigned visit's current day on t2's route.
        const rescore = jest.fn().mockResolvedValue({ kind: 'move', rankedCandidates: [fresh], current: { day_technician_id: 't2' } });
        const live = readRow({ scheduled_date: '2026-08-04', window_start: '09:00', window_end: '11:00', technician_id: null, status: 'confirmed', auto_dispatch_locked: false, auto_dispatch_excluded: false });
        const queue = [live, live];
        db.mockImplementation(() => queue.shift() || { where() { return this; }, update: jest.fn().mockResolvedValue(1), insert: jest.fn(), first: async () => null });
        SmartRebooker.reschedule.mockRejectedValueOnce(Object.assign(new Error('taken'), { code: 'SLOT_TAKEN' }));
        await applyAutoDispatchMove(unassigned, BEST, 'run1', { startPointFor: scoredFrom, sourceDayTechnicianId: 't1', rescore });
        expect(SmartRebooker.reschedule).toHaveBeenCalledTimes(2);
        const [first, fallback] = SmartRebooker.reschedule.mock.calls.map((call) => call[5].moveGuard);
        // t2's start address moved: only the fallback, scored on t2's day, is refused.
        const t2Moved = () => fakeTrx({ techRows: { t1: row(HOME), t2: row(OTHER_HOME) } });
        await expect(first({ trx: t2Moved(), technicianId: null })).resolves.toBeUndefined();
        await expect(fallback({ trx: t2Moved(), technicianId: null })).rejects.toMatchObject({ code: 'START_POINT_CHANGED' });
      } finally {
        delete process.env.GATE_AUTO_DISPATCH_SHARED_MODEL;
      }
    });

    test('no lookup handed in (a caller that scores from the office): nothing is checked', async () => {
      process.env.GATE_TECH_START_POINTS = 'true';
      const trx = fakeTrx({ techRows: { t1: row(OTHER_HOME) } });
      await expect(makeMoveGuard({ service: SERVICE, best: BEST, config: {} })({ trx, technicianId: 't1' })).resolves.toBeUndefined();
      expect(trx.__calls.filter((t) => t === 'technicians')).toHaveLength(1);
    });
  });

  test('a proofread move is refused under the stop lock when the visit is in a grouped stop', async () => {
    const guard = makeMemberGuard({ service: SERVICE, best: BEST, config: { proofread: true }, techChanged: false });
    const trx = jest.fn();
    await expect(guard({ trx, members: [{ id: SERVICE.id, scheduled_date: '2026-08-04', window_start: '09:00', technician_id: 't1' }, { id: 'sib', scheduled_date: '2026-08-04', window_start: '10:00', technician_id: 't1' }], targets: [] }))
      .rejects.toMatchObject({ statusCode: 409, code: 'VISIT_MEMBER_AUTO_DISPATCH_GUARD' });
    expect(trx).not.toHaveBeenCalled();
  });

  test('no siblings ⇒ nothing to check; a non-live sibling (customer reschedule request) refuses', async () => {
    const guard = makeMemberGuard({ service: SERVICE, best: BEST, config: {}, techChanged: false });
    const trx = fakeTrx();
    await expect(guard({ trx, members: [primary] })).resolves.toBeUndefined();
    expect(trx).not.toHaveBeenCalled();
    await expect(guard({ trx, members: [primary, { id: 's2', status: 'rescheduled' }] }))
      .rejects.toMatchObject({ statusCode: 409, code: 'VISIT_MEMBER_AUTO_DISPATCH_GUARD', memberId: 's2' });
  });

  test('route tiers on: a sibling inside its 24-hour reminder band or told a time, or an unreadable check, refuses (fail closed); tiers off never queries it', async () => {
    const members = [primary, { id: 's2', status: 'pending' }, { id: 's3', status: 'confirmed' }];
    const on = makeMemberGuard({ service: SERVICE, best: BEST, config: { guardMode: 'tiers' }, techChanged: false });
    routeTiers.loadReminderFreeze.mockResolvedValueOnce({ failed: false, frozen: new Set(['s3']) });
    const trx = fakeTrx();
    await expect(on({ trx, members })).rejects.toMatchObject({ code: 'VISIT_MEMBER_AUTO_DISPATCH_GUARD', memberId: 's3' });
    // queried on the caller's TRANSACTION for the SIBLINGS only, with the night options (W20: anyPromise: false)
    expect(routeTiers.loadReminderFreeze).toHaveBeenLastCalledWith(trx, ['s2', 's3'], expect.any(Date), undefined, { lock24h: true, toldLock: true, anyPromise: false });
    routeTiers.loadReminderFreeze.mockResolvedValueOnce({ failed: true, frozen: new Set() });
    await expect(on({ trx, members })).rejects.toMatchObject({ code: 'VISIT_MEMBER_AUTO_DISPATCH_GUARD' });
    routeTiers.loadReminderFreeze.mockResolvedValueOnce({ failed: false, frozen: new Set() });
    await expect(on({ trx, members })).resolves.toBeUndefined();
    routeTiers.loadReminderFreeze.mockClear();
    const off = makeMemberGuard({ service: SERVICE, best: BEST, config: {}, techChanged: false });
    await expect(off({ trx, members })).resolves.toBeUndefined();
    expect(routeTiers.loadReminderFreeze).not.toHaveBeenCalled();
  });

  test('tiers siblings are frozen by the 24-hour reminder or a told time, not the 72-hour one', async () => {
    const members = [primary, { id: 's2', status: 'pending' }, { id: 's3', status: 'confirmed' }];
    const guard = makeMemberGuard({ service: SERVICE, best: BEST, config: { guardMode: 'tiers' }, techChanged: false });
    routeTiers.loadReminderFreeze.mockResolvedValueOnce({ failed: false, frozen: new Set(['s3']) });
    const trx = fakeTrx();
    await expect(guard({ trx, members })).rejects.toMatchObject({
      code: 'VISIT_MEMBER_AUTO_DISPATCH_GUARD', memberId: 's3', message: expect.stringContaining('already told its time'),
    });
    // The explicit options are passed (W20: anyPromise: false); the band stays the module default for the 24-hour leg.
    expect(routeTiers.loadReminderFreeze).toHaveBeenLastCalledWith(trx, ['s2', 's3'], expect.any(Date), undefined, { lock24h: true, toldLock: true, anyPromise: false });
  });

  test('the primary is rechecked on the move transaction with a fresh row read (Codex #6055 r5, r7)', async () => {
    const { isPersonPlacedVisit } = require('../services/auto-dispatch/eligibility');
    const { makeMoveGuard } = require('../services/auto-dispatch/apply');
    isPersonPlacedVisit.mockClear();
    isPersonPlacedVisit.mockResolvedValueOnce({ placed: true, reason_code: 'MANUALLY_LOCKED', reason_description: 'Locked from auto-dispatch by staff' });
    const trx = fakeTrx();
    await expect(makeMoveGuard({ service: SERVICE, best: BEST, config: {} })({ trx, technicianId: 't1', service: SERVICE }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('is held') });
    expect(isPersonPlacedVisit).toHaveBeenCalledWith(expect.objectContaining({ id: SERVICE.id }), trx, { refresh: true, excludeIds: [] });
  });

  test('a conflict-forced move re-reads the conflict on the move transaction (Codex #6207 r1 P2)', async () => {
    const slots = require('../services/auto-dispatch/candidate-slots');
    const { makeMoveGuard } = require('../services/auto-dispatch/apply');
    const read = jest.spyOn(slots._internals, 'readCurrentConflict');
    const trx = fakeTrx();
    const sourceConflict = { kind: 'overlap', date: '2026-12-07', with: ['o1'] };
    try {
      // Still in conflict: the guard passes.
      read.mockResolvedValueOnce(sourceConflict);
      await makeMoveGuard({ service: SERVICE, best: BEST, config: { sourceConflict } })({ trx, technicianId: 't1', service: SERVICE });
      expect(read).toHaveBeenCalledWith(expect.objectContaining({ id: SERVICE.id }), { db: trx, conflictMoves: true });
      // The other stop moved away since the evaluation: refuse.
      read.mockResolvedValueOnce(null);
      await expect(makeMoveGuard({ service: SERVICE, best: BEST, config: { sourceConflict } })({ trx, technicianId: 't1', service: SERVICE }))
        .rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('no longer overlaps') });
      // The conflict's own rows are held (FOR SHARE) before the re-read, so
      // the other stop cannot move away before this move commits (r3 P2).
      const locked = [];
      const lockTrx = jest.fn((table) => {
        const q = { whereIn: (c, ids) => { locked.push([table, ids]); return q; }, where: (w) => { locked.push([table, w]); return q; }, forShare: () => q, select: async () => [] };
        return q;
      });
      const blackoutDates = require('../services/scheduling/blackout-dates');
      jest.spyOn(blackoutDates, 'lockClosureState').mockResolvedValue();
      const UUID1 = '11111111-1111-4111-8111-111111111111';
      read.mockResolvedValueOnce(null);
      await expect(makeMoveGuard({ service: SERVICE, best: BEST, config: { sourceConflict: { kind: 'overlap', date: '2026-12-07', with: [UUID1, 'interview:a1'] } } })({ trx: lockTrx, technicianId: 't1', service: SERVICE }))
        .rejects.toMatchObject({ statusCode: 409 });
      read.mockResolvedValueOnce(null);
      await expect(makeMoveGuard({ service: SERVICE, best: BEST, config: { sourceConflict: { kind: 'closed_day', date: '2026-11-26' } } })({ trx: lockTrx, technicianId: 't1', service: SERVICE }))
        .rejects.toMatchObject({ statusCode: 409 });
      expect(locked).toEqual([['scheduled_services', [UUID1]], ['job_applications', ['a1']]]);
      expect(blackoutDates.lockClosureState).toHaveBeenCalledWith(lockTrx);
      // The re-read names a DIFFERENT stop than the one fenced: that stop is
      // fenced too and the conflict is read again before the move goes on
      // (pre-push P1). Gone on the second read = refuse.
      const UUID2 = '22222222-2222-4222-8222-222222222222';
      const other = { kind: 'overlap', date: '2026-12-07', with: [UUID2] };
      locked.length = 0;
      read.mockClear();
      read.mockResolvedValueOnce(other).mockResolvedValueOnce(other);
      // lockTrx only models the fence, so the guard stops at its next check;
      // what matters is that it got past the conflict read.
      await expect(makeMoveGuard({ service: SERVICE, best: BEST, config: { sourceConflict: { kind: 'overlap', date: '2026-12-07', with: [UUID1] } } })({ trx: lockTrx, technicianId: 't1', service: SERVICE }))
        .rejects.not.toMatchObject({ statusCode: 409 });
      expect(locked.slice(0, 2)).toEqual([['scheduled_services', [UUID1]], ['scheduled_services', [UUID2]]]);
      expect(read).toHaveBeenCalledTimes(2);
      read.mockResolvedValueOnce(other).mockResolvedValueOnce(null);
      await expect(makeMoveGuard({ service: SERVICE, best: BEST, config: { sourceConflict: { kind: 'overlap', date: '2026-12-07', with: [UUID1] } } })({ trx: lockTrx, technicianId: 't1', service: SERVICE }))
        .rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('no longer overlaps') });
      // A grouped move runs the guard for each member in turn. The conflict
      // is read once, before the first member moves: afterwards the rest of
      // the unit no longer overlaps, and must still be allowed to follow.
      read.mockClear();
      read.mockResolvedValueOnce(sourceConflict).mockResolvedValue(null);
      const unitGuard = makeMoveGuard({ service: SERVICE, best: BEST, config: { sourceConflict } });
      await unitGuard({ trx, technicianId: 't1', service: SERVICE });
      await unitGuard({ trx, technicianId: 't1', service: { ...SERVICE, id: 's1-sibling' } });
      expect(read).toHaveBeenCalledTimes(1);
      // The rebooker retries a deadlocked move with the SAME guard on a new
      // transaction: the first one's locks are gone, so the conflict is
      // fenced and read again (Codex #6207 r10 P2).
      read.mockClear();
      read.mockResolvedValueOnce(sourceConflict).mockResolvedValueOnce(null);
      const retried = makeMoveGuard({ service: SERVICE, best: BEST, config: { sourceConflict } });
      await retried({ trx, technicianId: 't1', service: SERVICE });
      await expect(retried({ trx: fakeTrx(), technicianId: 't1', service: SERVICE }))
        .rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('no longer overlaps') });
      expect(read).toHaveBeenCalledTimes(2);
      // A move that cleared the normal bar reads nothing.
      read.mockClear();
      await makeMoveGuard({ service: SERVICE, best: BEST, config: {} })({ trx, technicianId: 't1', service: SERVICE });
      expect(read).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });

  test('move limit: the tapped row is refused at the limit, counted on the move transaction; under it, or with the limit off, it passes', async () => {
    const { makeMoveGuard } = require('../services/auto-dispatch/apply');
    const guard = (max) => makeMoveGuard({ service: SERVICE, best: BEST, config: { maxAutoMovesPerVisit: max } });
    const row = { scheduled_service_id: 's1', moves: '2' };
    let trx = fakeTrx({ moveRows: [row] });
    await expect(guard(2)({ trx, technicianId: 't1', service: SERVICE }))
      .rejects.toMatchObject({ statusCode: 409, code: 'VISIT_AUTO_DISPATCH_CAPABILITY_GUARD', message: expect.stringContaining('moved to another day automatically 2 times') });
    expect(trx.__calls).toEqual(['reschedule_log']);
    trx = fakeTrx({ moveRows: [{ scheduled_service_id: 's1', moves: '1' }] });
    await expect(guard(2)({ trx, technicianId: 't1', service: SERVICE })).resolves.toBeUndefined();
    // 0 turns the limit off: no count is read at all.
    trx = fakeTrx({ moveRows: [{ scheduled_service_id: 's1', moves: '9' }] });
    await expect(guard(0)({ trx, technicianId: 't1', service: SERVICE })).resolves.toBeUndefined();
    expect(trx.__calls).not.toContain('reschedule_log');
  });

  test('move limit: a grouped unit moves only if every member is under the limit', async () => {
    const members = [primary, { id: 's2', status: 'confirmed' }, { id: 's3', status: 'confirmed' }];
    const guard = makeMemberGuard({ service: SERVICE, best: BEST, config: { maxAutoMovesPerVisit: 2 }, techChanged: false });
    const siblings = [eligible(), eligible({ id: 's3' })];
    await expect(guard({ trx: fakeTrx({ siblings, moveRows: [{ scheduled_service_id: 's3', moves: '2' }] }), members }))
      .rejects.toMatchObject({ code: 'VISIT_MEMBER_AUTO_DISPATCH_GUARD', memberId: 's3', message: expect.stringContaining('moved to another day automatically 2 times') });
    await expect(guard({ trx: fakeTrx({ siblings, moveRows: [{ scheduled_service_id: 's3', moves: '1' }] }), members })).resolves.toBeUndefined();
  });

  test('a sibling the customer holds refuses the whole grouped move (Codex #6055 r1 P1)', async () => {
    const { isPersonPlacedVisit } = require('../services/auto-dispatch/eligibility');
    isPersonPlacedVisit.mockResolvedValueOnce({ placed: true, reason_code: 'PERSON_PLACED', reason_description: 'Date chosen by the customer (series move m1)' });
    const guard = makeMemberGuard({ service: SERVICE, best: BEST, config: {}, techChanged: false });
    const members = [{ id: SERVICE.id, status: 'confirmed' }, { id: 's2', status: 'confirmed' }];
    await expect(guard({ trx: fakeTrx({ siblings: [eligible()] }), members }))
      .rejects.toMatchObject({ code: 'VISIT_MEMBER_AUTO_DISPATCH_GUARD', memberId: 's2', message: expect.stringContaining('is held') });
  });

  test('the receiving tech DEACTIVATED for a sibling category refuses; missing/qualified passes; an UNCHANGED tech is re-read too (Off can land mid-run)', async () => {
    const lawn = classifyServiceCategory('Lawn Fertilization');
    const members = [primary, { id: 's2', status: 'confirmed' }];
    const best = { ...BEST, technician_id: 't9' };
    const guard = makeMemberGuard({ service: SERVICE, best, config: {}, techChanged: true });
    let trx = fakeTrx({ siblings: [eligible()], caps: [{ service_category: lawn, active: false }] });
    await expect(guard({ trx, members })).rejects.toMatchObject({ code: 'VISIT_MEMBER_AUTO_DISPATCH_GUARD', memberId: 's2' });
    expect(trx.__calls).toEqual(['scheduled_services', 'recurring_plan_alerts', 'scheduled_services', 'property_preferences', 'technicians', 'technician_capabilities']); // member read, plan check, series probe, mowing rule, tech-row share lock, capability
    trx = fakeTrx({ siblings: [eligible()], caps: [] });
    await expect(guard({ trx, members })).resolves.toBeUndefined();
    trx = fakeTrx({ siblings: [eligible()], caps: [{ service_category: lawn, active: true }] });
    await expect(guard({ trx, members })).resolves.toBeUndefined();
    // Same tech: the run's capability map is a start-of-run snapshot, so the
    // apply fence still reads the committed row — an Off written by the Team
    // tab during the run refuses; qualified passes.
    const same = makeMemberGuard({ service: SERVICE, best, config: {}, techChanged: false });
    trx = fakeTrx({ siblings: [eligible()], caps: [{ service_category: lawn, active: false }] });
    await expect(same({ trx, members })).rejects.toMatchObject({ code: 'VISIT_MEMBER_AUTO_DISPATCH_GUARD', memberId: 's2' });
    expect(trx.__calls).toContain('technician_capabilities');
    trx = fakeTrx({ siblings: [eligible()], caps: [{ service_category: lawn, active: true }] });
    await expect(same({ trx, members })).resolves.toBeUndefined();
  });

  test('route tiers on: each sibling must admit best.date inside its OWN tier/drift window; unknown anchor evidence refuses (local codex audit)', async () => {
    const today = etDateString(new Date());
    const dayOffset = (n) => etDateString(addETDays(parseETDateTime(`${today}T12:00`), n));
    const sibDate = dayOffset(30); // tier 1: widest radius
    const members = [primary, { id: 's2', status: 'confirmed' }];
    const sib = eligible({ scheduled_date: sibDate, auto_dispatch_change_count: 0 });
    const win = routeTiers.tierMoveWindow({ origDate: sibDate, anchorDate: sibDate, today, radius: routeTiers.tierRadiusForDaysOut(30) });
    expect(win).toBeTruthy();
    const on = (date) => makeMemberGuard({ service: SERVICE, best: { ...BEST, date }, config: { guardMode: 'tiers' }, techChanged: false });
    // inside the sibling's window ⇒ passes (anchor = its own date, never moved)
    await expect(on(win.dateTo)({ trx: fakeTrx({ siblings: [sib] }), members })).resolves.toBeUndefined();
    // one day past the sibling's drift budget ⇒ refused, even though the PRIMARY may have budget left
    await expect(on(shiftDateStr(win.dateTo, 1))({ trx: fakeTrx({ siblings: [sib] }), members }))
      .rejects.toMatchObject({ code: 'VISIT_MEMBER_AUTO_DISPATCH_GUARD', memberId: 's2' });
    // a sibling already moved by auto-dispatch: its DURABLE anchor bounds the budget
    routeTiers.loadAnchorMap.mockResolvedValueOnce(new Map([['s2', shiftDateStr(sibDate, -5)]]));
    await expect(on(shiftDateStr(sibDate, 1))({ trx: fakeTrx({ siblings: [{ ...sib, auto_dispatch_change_count: 1 }] }), members }))
      .rejects.toMatchObject({ code: 'VISIT_MEMBER_AUTO_DISPATCH_GUARD', memberId: 's2' });
    // change_count > 0 with no durable record ⇒ anchor unknown ⇒ refuse
    await expect(on(win.dateTo)({ trx: fakeTrx({ siblings: [{ ...sib, auto_dispatch_change_count: 1 }] }), members }))
      .rejects.toMatchObject({ code: 'VISIT_MEMBER_AUTO_DISPATCH_GUARD', memberId: 's2' });
    // evidence unreadable ⇒ refuse (fail closed)
    routeTiers.loadAnchorMap.mockResolvedValueOnce(null);
    await expect(on(win.dateTo)({ trx: fakeTrx({ siblings: [sib] }), members })).rejects.toMatchObject({ code: 'VISIT_MEMBER_AUTO_DISPATCH_GUARD' });
    // inside the <7-day no-move tier ⇒ refuse
    await expect(on(dayOffset(8))({ trx: fakeTrx({ siblings: [{ ...sib, scheduled_date: dayOffset(3) }] }), members }))
      .rejects.toMatchObject({ code: 'VISIT_MEMBER_AUTO_DISPATCH_GUARD', memberId: 's2' });
    // tiers off ⇒ no anchor read at all
    routeTiers.loadAnchorMap.mockClear();
    await expect(makeMemberGuard({ service: SERVICE, best: { ...BEST, date: shiftDateStr(win.dateTo, 20) }, config: {}, techChanged: false })({ trx: fakeTrx({ siblings: [sib] }), members })).resolves.toBeUndefined();
    expect(routeTiers.loadAnchorMap).not.toHaveBeenCalled();
  });

  test('preferred time: a sibling whose DERIVED start falls outside the explicit preferred window refuses (codex r16 P1)', async () => {
    const members = [primary, { id: 's2', status: 'confirmed' }];
    const prefs = { preferred_time_window: { startMin: 13 * 60, endMin: 17 * 60 } }; // 13:00–17:00
    const guard = (p) => makeMemberGuard({ service: SERVICE, best: BEST, config: { prefs: p }, techChanged: false });
    const targets = (sibStart) => [{ id: 's1', isPrimary: true, startHHMM: '15:00' }, { id: 's2', isPrimary: false, startHHMM: sibStart }];
    const sib = eligible();
    await expect(guard(prefs)({ trx: fakeTrx({ siblings: [sib] }), members, targets: targets('17:00') })).rejects.toMatchObject({ code: 'VISIT_MEMBER_AUTO_DISPATCH_GUARD', memberId: 's2' });
    await expect(guard(prefs)({ trx: fakeTrx({ siblings: [sib] }), members, targets: targets('16:00') })).resolves.toBeUndefined();
    // windowless sibling / no explicit window / no prefs ⇒ nothing to check
    await expect(guard(prefs)({ trx: fakeTrx({ siblings: [sib] }), members, targets: targets(null) })).resolves.toBeUndefined();
    await expect(guard({ preferred_time_window: null })({ trx: fakeTrx({ siblings: [sib] }), members, targets: targets('17:00') })).resolves.toBeUndefined();
    await expect(guard(undefined)({ trx: fakeTrx({ siblings: [sib] }), members, targets: targets('17:00') })).resolves.toBeUndefined();
  });

  test('skip_weekends: a Saturday target refuses when any sibling skips weekends (codex r15 P1)', async () => {
    const today = etDateString(new Date());
    let n = 1; let sat = null;
    while (!sat) { const d = etDateString(addETDays(parseETDateTime(`${today}T12:00`), n)); if (new Date(`${d}T12:00:00Z`).getUTCDay() === 6) sat = d; n += 1; }
    const friday = shiftDateStr(sat, -1);
    const members = [primary, { id: 's2', status: 'confirmed' }];
    const guard = (date) => makeMemberGuard({ service: SERVICE, best: { ...BEST, date }, config: {}, techChanged: false });
    const skipper = eligible({ skip_weekends: true });
    await expect(guard(sat)({ trx: fakeTrx({ siblings: [skipper] }), members })).rejects.toMatchObject({ code: 'VISIT_MEMBER_AUTO_DISPATCH_GUARD', memberId: 's2' });
    await expect(guard(friday)({ trx: fakeTrx({ siblings: [skipper] }), members })).resolves.toBeUndefined();
    await expect(guard(sat)({ trx: fakeTrx({ siblings: [{ ...skipper, skip_weekends: false }] }), members })).resolves.toBeUndefined();
    // "Skip weekends" covers Sunday too (GATE_AUTO_DISPATCH_DAY_RULES opens Sundays to the search).
    const sunday = shiftDateStr(sat, 1);
    await expect(guard(sunday)({ trx: fakeTrx({ siblings: [skipper] }), members }))
      .rejects.toMatchObject({ code: 'VISIT_MEMBER_AUTO_DISPATCH_GUARD', memberId: 's2', message: expect.stringContaining('is a Sunday') });
    await expect(guard(sunday)({ trx: fakeTrx({ siblings: [{ ...skipper, skip_weekends: false }] }), members })).resolves.toBeUndefined();
    // The customer's own pick of that day wins; it opens no other weekend day.
    const picked = jest.spyOn(require('../services/auto-dispatch/preferences'), 'getCustomerSchedulingPreferences').mockResolvedValue({ preferred_day_indexes: [6] });
    await expect(guard(sat)({ trx: fakeTrx({ siblings: [skipper] }), members })).resolves.toBeUndefined();
    await expect(guard(sunday)({ trx: fakeTrx({ siblings: [skipper] }), members })).rejects.toMatchObject({ memberId: 's2' });
    picked.mockRestore();
  });

  test('per-row eligibility (local audit): a booster, locked, geo-less, archived-customer or lapsed-plan sibling refuses the grouped automatic move', async () => {
    const members = [primary, { id: 's2', status: 'confirmed' }];
    const guard = makeMemberGuard({ service: SERVICE, best: BEST, config: {}, techChanged: false });
    const cases = [
      [eligible({ is_recurring: false }), /NON_RECURRING/],
      [eligible({ auto_dispatch_locked: true }), /MANUALLY_LOCKED/],
      [eligible({ customer_latitude: null }), /MISSING_GEO/],
      [eligible({ customer_active: false }), /CUSTOMER_INACTIVE/],
      [eligible({ customer_deleted_at: '2026-01-01' }), /archived customer/],
    ];
    for (const [row, re] of cases) {
      const err = await guard({ trx: fakeTrx({ siblings: [row] }), members }).catch((e) => e);
      expect(err).toMatchObject({ code: 'VISIT_MEMBER_AUTO_DISPATCH_GUARD', memberId: 's2' });
      expect(err.message).toMatch(re);
    }
    // an unresolved plan_lapsed / plan_ending alert on the sibling's series ⇒ inactive plan ⇒ refuse
    const err = await guard({ trx: fakeTrx({ siblings: [eligible()], planAlert: { id: 'al', alert_type: 'plan_lapsed' } }), members }).catch((e) => e);
    expect(err).toMatchObject({ code: 'VISIT_MEMBER_AUTO_DISPATCH_GUARD', memberId: 's2' });
    expect(err.message).toMatch(/RECURRING_PLAN_INACTIVE/);
    // the orchestrator's lock boundary applies to siblings too (legacy flat lock)
    const locked = makeMemberGuard({ service: SERVICE, best: BEST, config: { lockBoundary: '2099-12-31', lockWindowDays: 14 }, techChanged: false });
    const err2 = await locked({ trx: fakeTrx({ siblings: [eligible()] }), members }).catch((e) => e);
    expect(err2.message).toMatch(/INSIDE_LOCK_WINDOW/);
    // an eligible sibling passes
    await expect(guard({ trx: fakeTrx({ siblings: [eligible()] }), members })).resolves.toBeUndefined();
  });

  test('same-series date: a sibling whose recurring series already has another visit on the target date refuses (codex r14 P1)', async () => {
    const members = [primary, { id: 's2', status: 'confirmed' }];
    const guard = makeMemberGuard({ service: SERVICE, best: BEST, config: {}, techChanged: false });
    let trx = fakeTrx({ siblings: [eligible()], seriesClash: { id: 'other-occurrence' } });
    await expect(guard({ trx, members })).rejects.toMatchObject({ code: 'VISIT_MEMBER_AUTO_DISPATCH_GUARD', memberId: 's2' });
    expect(trx.__calls).toEqual(['scheduled_services', 'recurring_plan_alerts', 'scheduled_services']); // member read, plan check, then the series probe
    // a clean series passes
    trx = fakeTrx({ siblings: [eligible()], seriesClash: null });
    await expect(guard({ trx, members })).resolves.toBeUndefined();
  });
});


test('apply refuses a stale or out-of-bounds recurring due-date placement before calling the rebooker', async () => {
  const row = { ...SERVICE, recurring_dispatch_due_date: '2026-08-04' };
  db.mockImplementation(() => readRow(row));
  await expect(applyAutoDispatchMove(row, BEST, 'run1')).rejects.toMatchObject({ code: 'RECURRING_DUE_DATE_LIMIT' });
  expect(SmartRebooker.reschedule).not.toHaveBeenCalled();

  db.mockImplementation(() => readRow({ ...row, recurring_dispatch_due_date: '2026-08-05' }));
  await expect(applyAutoDispatchMove(row, { ...BEST, date: '2026-08-06' }, 'run1')).rejects.toMatchObject({ code: 'STALE_PLACEMENT' });
});

const LOCATION = {
  property_id: 'property-original', service_address_line1: '100 Example Street', service_address_line2: '',
  service_address_city: 'Example City', service_address_state: 'FL', service_address_zip: '00000', lat: '27.4', lng: '-82.5',
};
test.each(Object.keys(LOCATION))('rejects a changed %s before applying a scored move', async (field) => {
  const scored = { ...SERVICE, ...LOCATION };
  db.mockImplementation(() => readRow({ ...scored, [field]: field === 'lat' || field === 'lng' ? '28.5' : 'changed' }));
  await expect(applyAutoDispatchMove(scored, BEST, 'run1', {})).rejects.toMatchObject({ code: 'STALE_PLACEMENT' });
  expect(SmartRebooker.reschedule).not.toHaveBeenCalled();
});

test('pins the complete location in the atomic rebooker expectation', async () => {
  const scored = { ...SERVICE, ...LOCATION };
  const queue = [readRow(scored), { where() { return this; }, update: jest.fn().mockResolvedValue(1) }];
  db.mockImplementation(() => queue.shift());
  await applyAutoDispatchMove(scored, BEST, 'run1', {});
  expect(SmartRebooker.reschedule.mock.calls[0][5].expect).toMatchObject(LOCATION);
});


// Owner 2026-11-22 ("i dont think it matters if staff pick it or tom confirmed it"; "this is all too limiting"):
// replaces the 2026-10-09 rule that a confirmation stops a move.
test('a confirmation after scoring no longer stops a deferred placement, and the write does not pin it', async () => {
  const scored = { ...SERVICE, status: 'pending', window_start: null, window_end: null, recurring_dispatch_due_date: SERVICE.scheduled_date, customer_confirmed: false };
  const queue = [readRow({ ...scored, customer_confirmed: true }), { where() { return this; }, update: jest.fn().mockResolvedValue(1) }];
  db.mockImplementation(() => queue.shift());
  await applyAutoDispatchMove(scored, { ...BEST, date: SERVICE.scheduled_date }, 'run1');
  expect(SmartRebooker.reschedule).toHaveBeenCalledTimes(1);
  expect(SmartRebooker.reschedule.mock.calls[0][5].expect).not.toHaveProperty('customer_confirmed');
});

// GATE_AUTO_DISPATCH_SHARED_MODEL (owner-approved 2026-09-26, dispatch
// backlog item 3): a SLOT_TAKEN refusal falls back to the next-best
// still-scored candidate, bounded, each re-checked the same way as the first.
describe('SLOT_TAKEN fallback (GATE_AUTO_DISPATCH_SHARED_MODEL)', () => {
  const CONFIRMED_ROW = { scheduled_date: '2026-08-04', window_start: '09:00', window_end: '11:00', technician_id: 't1', status: 'confirmed', auto_dispatch_locked: false, auto_dispatch_excluded: false };
  const slotTakenErr = () => Object.assign(new Error('That window conflicts with another job on the technician\'s route'), { statusCode: 409, isOperational: true, code: 'SLOT_TAKEN' });
  const ORIGINAL_GATE = process.env.GATE_AUTO_DISPATCH_SHARED_MODEL;
  afterEach(() => {
    if (ORIGINAL_GATE === undefined) delete process.env.GATE_AUTO_DISPATCH_SHARED_MODEL; else process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = ORIGINAL_GATE;
  });

  test('gate on: SLOT_TAKEN on the first candidate falls back to the next-best still-valid one', async () => {
    process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = 'true';
    const ALT = { date: '2026-08-12', start_time: '09:00', end_time: '11:00', technician_id: 't1' };
    SmartRebooker.reschedule.mockRejectedValueOnce(slotTakenErr()).mockResolvedValueOnce({ success: true });
    const update = jest.fn().mockResolvedValue(1);
    const queue = [readRow(CONFIRMED_ROW), readRow(CONFIRMED_ROW), { where() { return this; }, update }];
    db.mockImplementation(() => queue.shift());

    const res = await applyAutoDispatchMove(SERVICE, BEST, 'run1', { alternateCandidates: [ALT] });

    expect(SmartRebooker.reschedule).toHaveBeenCalledTimes(2);
    expect(SmartRebooker.reschedule.mock.calls[0].slice(1, 3)).toEqual([BEST.date, { start: BEST.start_time, end: BEST.end_time }]);
    expect(SmartRebooker.reschedule.mock.calls[1].slice(1, 3)).toEqual([ALT.date, { start: ALT.start_time, end: ALT.end_time }]);
    expect(res).toMatchObject({ ok: true });
    // The caller (the orchestrator) needs to know WHICH candidate landed and
    // how many attempts it took, so its audit can describe the actual move
    // rather than the first one tried (Codex pre-push P1).
    expect(res.applied).toBe(ALT);
    expect(res.attempts).toBe(2);
  });

  test('gate on: the FIRST candidate succeeding reports applied=best and attempts=1', async () => {
    process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = 'true';
    const ALT = { date: '2026-08-12', start_time: '09:00', end_time: '11:00', technician_id: 't1' };
    SmartRebooker.reschedule.mockResolvedValueOnce({ success: true });
    const update = jest.fn().mockResolvedValue(1);
    const queue = [readRow(CONFIRMED_ROW), { where() { return this; }, update }];
    db.mockImplementation(() => queue.shift());

    const res = await applyAutoDispatchMove(SERVICE, BEST, 'run1', { alternateCandidates: [ALT] });

    expect(SmartRebooker.reschedule).toHaveBeenCalledTimes(1);
    expect(res.applied).toBe(BEST);
    expect(res.attempts).toBe(1);
  });

  test('gate on: a non-SLOT_TAKEN failure never falls back, even with alternates available', async () => {
    process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = 'true';
    const ALT = { date: '2026-08-12', start_time: '09:00', end_time: '11:00', technician_id: 't1' };
    SmartRebooker.reschedule.mockRejectedValueOnce(Object.assign(new Error('capability'), { code: 'VISIT_AUTO_DISPATCH_CAPABILITY_GUARD' }));
    db.mockImplementation(() => readRow(CONFIRMED_ROW));
    await expect(applyAutoDispatchMove(SERVICE, BEST, 'run1', { alternateCandidates: [ALT] }))
      .rejects.toMatchObject({ code: 'VISIT_AUTO_DISPATCH_CAPABILITY_GUARD' });
    expect(SmartRebooker.reschedule).toHaveBeenCalledTimes(1);
  });

  test('gate off: a SLOT_TAKEN refusal is NOT retried even when alternateCandidates are supplied (byte-identical to before this lane)', async () => {
    delete process.env.GATE_AUTO_DISPATCH_SHARED_MODEL;
    const ALT = { date: '2026-08-12', start_time: '09:00', end_time: '11:00', technician_id: 't1' };
    SmartRebooker.reschedule.mockRejectedValueOnce(slotTakenErr());
    db.mockImplementation(() => readRow(CONFIRMED_ROW));
    await expect(applyAutoDispatchMove(SERVICE, BEST, 'run1', { alternateCandidates: [ALT] }))
      .rejects.toMatchObject({ code: 'SLOT_TAKEN' });
    expect(SmartRebooker.reschedule).toHaveBeenCalledTimes(1);
  });

  test('gate on: bounded at 3 total attempts — a 4th candidate is never tried', async () => {
    process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = 'true';
    const ALT1 = { date: '2026-08-12', start_time: '09:00', end_time: '11:00', technician_id: 't1' };
    const ALT2 = { date: '2026-08-13', start_time: '09:00', end_time: '11:00', technician_id: 't1' };
    const ALT3 = { date: '2026-08-14', start_time: '09:00', end_time: '11:00', technician_id: 't1' }; // beyond the cap
    SmartRebooker.reschedule
      .mockRejectedValueOnce(slotTakenErr())
      .mockRejectedValueOnce(slotTakenErr())
      .mockRejectedValueOnce(slotTakenErr());
    db.mockImplementation(() => readRow(CONFIRMED_ROW));
    await expect(applyAutoDispatchMove(SERVICE, BEST, 'run1', { alternateCandidates: [ALT1, ALT2, ALT3] }))
      .rejects.toMatchObject({ code: 'SLOT_TAKEN' });
    expect(SmartRebooker.reschedule).toHaveBeenCalledTimes(3); // BEST + ALT1 + ALT2 only
    expect(SmartRebooker.reschedule.mock.calls.map((c) => c[1])).toEqual([BEST.date, ALT1.date, ALT2.date]);
  });

  // Codex r1: after a SLOT_TAKEN the remaining alternates are re-evaluated
  // against the now-current schedule before the next attempt.
  test('a fallback candidate\'s guard re-reads the conflict of the evaluation that authorized it (pre-push P1)', async () => {
    process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = 'true';
    const slots = require('../services/auto-dispatch/candidate-slots');
    const read = jest.spyOn(slots._internals, 'readCurrentConflict').mockResolvedValue(null);
    const FRESH = { date: '2026-08-13', start_time: '10:00', end_time: '12:00', technician_id: 't1' };
    const conflict = { kind: 'overlap', date: '2026-08-04', with: ['o1'] };
    // The first evaluation saw no conflict; the rescore after SLOT_TAKEN does.
    const rescore = jest.fn().mockResolvedValue({ kind: 'move', rankedCandidates: [FRESH], current: { conflict } });
    SmartRebooker.reschedule.mockRejectedValueOnce(slotTakenErr()).mockResolvedValueOnce({ success: true });
    const queue = [readRow(CONFIRMED_ROW), readRow(CONFIRMED_ROW), { where() { return this; }, update: jest.fn().mockResolvedValue(1) }];
    db.mockImplementation(() => queue.shift());
    try {
      await applyAutoDispatchMove(SERVICE, BEST, 'run1', { rescore, sourceConflict: null });
      const guardOf = (call) => call.find((arg) => arg && typeof arg.moveGuard === 'function').moveGuard;
      // The conflict re-read comes before any read on the transaction.
      const trx = jest.fn(() => { throw new Error('stop here'); });
      // First attempt: authorized with no conflict, so nothing is re-read.
      await expect(guardOf(SmartRebooker.reschedule.mock.calls[0])({ trx, technicianId: 't1', service: SERVICE })).rejects.toThrow('stop here');
      expect(read).not.toHaveBeenCalled();
      // Fallback: authorized by the rescore's conflict, which is now gone.
      const fence = { whereIn: () => fence, forShare: () => fence, select: async () => [] };
      await expect(guardOf(SmartRebooker.reschedule.mock.calls[1])({ trx: jest.fn(() => fence), technicianId: 't1', service: SERVICE }))
        .rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('no longer overlaps') });
    } finally {
      read.mockRestore();
    }
  });

  test('gate on: after a SLOT_TAKEN the next attempt comes from the re-evaluation, not the stale alternates', async () => {
    process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = 'true';
    const STALE = { date: '2026-08-12', start_time: '09:00', end_time: '11:00', technician_id: 't1' };
    const FRESH = { date: '2026-08-13', start_time: '10:00', end_time: '12:00', technician_id: 't1' };
    const rescore = jest.fn().mockResolvedValue({ kind: 'move', rankedCandidates: [{ ...BEST }, FRESH] });
    SmartRebooker.reschedule.mockRejectedValueOnce(slotTakenErr()).mockResolvedValueOnce({ success: true });
    const update = jest.fn().mockResolvedValue(1);
    const queue = [readRow(CONFIRMED_ROW), readRow(CONFIRMED_ROW), { where() { return this; }, update }];
    db.mockImplementation(() => queue.shift());

    const res = await applyAutoDispatchMove(SERVICE, BEST, 'run1', { alternateCandidates: [STALE], rescore });

    expect(rescore).toHaveBeenCalledTimes(1);
    expect(SmartRebooker.reschedule.mock.calls.map((c) => c[1])).toEqual([BEST.date, FRESH.date]); // BEST's twin is not retried
    expect(res.applied).toBe(FRESH);
    expect(res.attempts).toBe(2);
  });

  test('gate on: a retry reports the re-evaluation that authorized it — on success and on failure', async () => {
    process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = 'true';
    const FRESH = { date: '2026-08-13', start_time: '10:00', end_time: '12:00', technician_id: 't1' };
    const refreshed = { kind: 'move', rankedCandidates: [FRESH], currentScore: { total_score: 40 } };
    db.mockImplementation(() => readRow(CONFIRMED_ROW));

    SmartRebooker.reschedule.mockRejectedValueOnce(slotTakenErr()).mockRejectedValueOnce(slotTakenErr());
    await expect(applyAutoDispatchMove(SERVICE, BEST, 'run1', { rescore: jest.fn().mockResolvedValue(refreshed) }))
      .rejects.toMatchObject({ lastAttempted: FRESH, attemptsTried: 2, lastEvaluation: refreshed });

    SmartRebooker.reschedule.mockReset();
    SmartRebooker.reschedule.mockRejectedValueOnce(slotTakenErr());
    await expect(applyAutoDispatchMove(SERVICE, BEST, 'run1', { rescore: jest.fn().mockResolvedValue({ kind: 'no_change' }) }))
      .rejects.toMatchObject({ lastAttempted: BEST, lastEvaluation: null }); // the caller's own evaluation authorized BEST

    SmartRebooker.reschedule.mockReset();
    SmartRebooker.reschedule.mockRejectedValueOnce(slotTakenErr()).mockResolvedValueOnce({ success: true });
    const update = jest.fn().mockResolvedValue(1);
    const queue = [readRow(CONFIRMED_ROW), readRow(CONFIRMED_ROW), { where() { return this; }, update }];
    db.mockImplementation(() => queue.shift());
    const res = await applyAutoDispatchMove(SERVICE, BEST, 'run1', { rescore: jest.fn().mockResolvedValue(refreshed) });
    expect(res.applied).toBe(FRESH);
    expect(res.evaluation).toBe(refreshed);
  });

  test('gate on: a re-evaluation that no longer qualifies ends the retries; the error names the candidate tried last', async () => {
    process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = 'true';
    const STALE = { date: '2026-08-12', start_time: '09:00', end_time: '11:00', technician_id: 't1' };
    const rescore = jest.fn().mockResolvedValue({ kind: 'no_change', reason_code: 'NO_SCORE_IMPROVEMENT' });
    SmartRebooker.reschedule.mockRejectedValueOnce(slotTakenErr());
    db.mockImplementation(() => readRow(CONFIRMED_ROW));

    await expect(applyAutoDispatchMove(SERVICE, BEST, 'run1', { alternateCandidates: [STALE], rescore }))
      .rejects.toMatchObject({ code: 'SLOT_TAKEN', lastAttempted: BEST, attemptsTried: 1 });
    expect(SmartRebooker.reschedule).toHaveBeenCalledTimes(1);
  });

  test('gate on: when every attempt fails, the error carries the LAST attempted candidate and the attempt count', async () => {
    process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = 'true';
    const ALT = { date: '2026-08-12', start_time: '09:00', end_time: '11:00', technician_id: 't1' };
    SmartRebooker.reschedule.mockRejectedValueOnce(slotTakenErr()).mockRejectedValueOnce(slotTakenErr());
    db.mockImplementation(() => readRow(CONFIRMED_ROW));
    await expect(applyAutoDispatchMove(SERVICE, BEST, 'run1', { alternateCandidates: [ALT] }))
      .rejects.toMatchObject({ code: 'SLOT_TAKEN', lastAttempted: ALT, attemptsTried: 2 });
  });

  test('gate off: the refusal propagates untouched (no lastAttempted / attemptsTried, no re-evaluation)', async () => {
    delete process.env.GATE_AUTO_DISPATCH_SHARED_MODEL;
    const rescore = jest.fn();
    SmartRebooker.reschedule.mockRejectedValueOnce(slotTakenErr());
    db.mockImplementation(() => readRow(CONFIRMED_ROW));
    const err = await applyAutoDispatchMove(SERVICE, BEST, 'run1', { rescore }).catch((e) => e);
    expect(err.code).toBe('SLOT_TAKEN');
    expect(err).not.toHaveProperty('lastAttempted');
    expect(err).not.toHaveProperty('attemptsTried');
    expect(rescore).not.toHaveBeenCalled();
  });

  // Codex pre-push P1 (staff control): the stale-recommendation guard runs
  // before EVERY attempt, not once before the retry sequence.
  test('gate on: the guard re-reads the row before every attempt', async () => {
    process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = 'true';
    const ALT = { date: '2026-08-12', start_time: '09:00', end_time: '11:00', technician_id: 't1' };
    SmartRebooker.reschedule.mockRejectedValueOnce(slotTakenErr()).mockResolvedValueOnce({ success: true });
    let reads = 0;
    const update = jest.fn().mockResolvedValue(1);
    const guardRead = () => ({ where() { reads += 1; return this; }, first: async () => CONFIRMED_ROW });
    const queue = [guardRead(), guardRead(), { where() { return this; }, update }];
    db.mockImplementation(() => queue.shift());
    await applyAutoDispatchMove(SERVICE, BEST, 'run1', { alternateCandidates: [ALT] });
    expect(reads).toBe(2); // one revalidatePlacement read per attempt
  });

  test('gate on: a visit LOCKED between attempt 1 (SLOT_TAKEN) and attempt 2 is not moved — the same STALE_PLACEMENT refusal as a first-attempt lock', async () => {
    process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = 'true';
    const ALT = { date: '2026-08-12', start_time: '09:00', end_time: '11:00', technician_id: 't1' };
    SmartRebooker.reschedule.mockRejectedValueOnce(slotTakenErr());
    const queue = [readRow(CONFIRMED_ROW), readRow({ ...CONFIRMED_ROW, auto_dispatch_locked: true })];
    db.mockImplementation(() => queue.shift());

    const err = await applyAutoDispatchMove(SERVICE, BEST, 'run1', { alternateCandidates: [ALT] }).catch((e) => e);

    expect(SmartRebooker.reschedule).toHaveBeenCalledTimes(1); // the fallback never ran
    expect(err).toMatchObject({ code: 'STALE_PLACEMENT', message: 'Visit was locked/excluded from auto-dispatch after scoring' });
    expect(err).not.toHaveProperty('lastAttempted'); // exactly the first-attempt guard's error
    // The first-attempt guard produces the identical error.
    db.mockImplementation(() => readRow({ ...CONFIRMED_ROW, auto_dispatch_locked: true }));
    const first = await applyAutoDispatchMove(SERVICE, BEST, 'run1', { alternateCandidates: [ALT] }).catch((e) => e);
    expect({ code: first.code, message: first.message }).toEqual({ code: err.code, message: err.message });
  });

});

test('a confirmation after scoring no longer stops the move of any visit (owner 2026-11-22)', async () => {
  const scored = { ...SERVICE, customer_confirmed: false };
  const queue = [readRow({ ...scored, customer_confirmed: true }), { where() { return this; }, update: jest.fn().mockResolvedValue(1) }];
  db.mockImplementation(() => queue.shift());
  await applyAutoDispatchMove(scored, BEST, 'run1');
  expect(SmartRebooker.reschedule).toHaveBeenCalledTimes(1);
  expect(SmartRebooker.reschedule.mock.calls[0][5].expect).not.toHaveProperty('customer_confirmed');
});

test('single-move options.expect pins estimated_duration_minutes and revalidatePlacement refuses visits extended past 120m', async () => {
  const queue = [
    readRow({ ...SERVICE, auto_dispatch_locked: false, auto_dispatch_excluded: false, estimated_duration_minutes: 60 }),
    { where() { return this; }, update: jest.fn().mockResolvedValue(1) },
  ];
  db.mockImplementation(() => queue.shift());
  await applyAutoDispatchMove({ ...SERVICE, estimated_duration_minutes: 60 }, BEST, 'run1');
  expect(SmartRebooker.reschedule.mock.calls[0][5].expect.estimated_duration_minutes).toBe(60);

  db.mockImplementation(() => readRow({
    ...SERVICE, auto_dispatch_locked: false, auto_dispatch_excluded: false, estimated_duration_minutes: 180,
  }));
  await expect(applyAutoDispatchMove(SERVICE, BEST, 'run1')).rejects.toMatchObject({ code: 'STALE_PLACEMENT' });
});
