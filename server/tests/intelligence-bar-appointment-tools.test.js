/**
 * IB create_appointment / reschedule_appointment guards.
 *
 * create_appointment previously inserted status:'scheduled' — a value the
 * scheduled_services status CHECK constraint rejects — so EVERY confirmed use
 * threw. It also passed the model's raw time_window ("morning") straight into
 * the TIME column (PG cast error) and accepted past/garbage dates. These pin:
 *   - status 'pending' + flat-60 window_end derivation
 *   - date validation (parseable, not past-ET) with a clear tool error
 *   - time_window parsing per the tool's documented contract
 *   - reschedule_appointment: terminal-status + past-date refusal,
 *     reschedule_log audit row (initiated_by 'admin_ib'), track-token refresh,
 *     and the rebooker's LIVE_LIFECYCLE_RESET on en_route/on_site rows
 *   - create registers the durable reminder row (registration only, no SMS)
 *     like the canonical admin create path, and logs ids only (no PII);
 *     a WINDOWLESS create registers at the canonical date+08:00 slot time
 *     but with both reminder windows pre-closed (closeReminderWindows) so
 *     the cron never texts "at 8:00 AM" for a time nobody chose
 *   - live moves carry the rebooker-parity side effects
 *     (applyLiveMoveSideEffects): job_status_history append, tech_status
 *     release, customer tracker refresh
 */
jest.mock('../models/db', () => jest.fn());
// The package visit 2 refusal (package-followup-booking.hasLivePackageChild): none by default.
const mockHasLivePackageChild = jest.fn(async () => false);
jest.mock('../services/package-followup-booking', () => ({ hasLivePackageChild: (...a) => mockHasLivePackageChild(...a), assertNoLivePackageChildLocked: async () => {} }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
// The cached property record a WDO inspection's table price reads (owner 2026-11-27 "yes booking"): the real cache-only
// read unless a test gives the record.
jest.mock('../services/service-report/start-offer-lookup', () => {
  const actual = jest.requireActual('../services/service-report/start-offer-lookup');
  return { ...actual, strictCacheOnlyPropertyLookup: jest.fn(actual.strictCacheOnlyPropertyLookup) };
});
// The plan mover (GATE_IB_SERIES_MOVE, gap #22) has its own suite (intelligence-bar-series-move.test.js);
// here only the hand-over from reschedule_appointment is read.
const mockRunSeriesMove = jest.fn();
jest.mock('../services/intelligence-bar/series-move', () => ({ runSeriesMove: (...a) => mockRunSeriesMove(...a) }));
jest.mock('../services/tech-status', () => ({
  clearTechCurrentJob: jest.fn().mockResolvedValue(null),
}));
const mockIoEmit = jest.fn();
jest.mock('../sockets', () => ({
  getIo: jest.fn(() => ({ to: jest.fn(() => ({ emit: mockIoEmit })) })),
}));
jest.mock('../services/appointment-reminders', () => ({
  registerAppointment: jest.fn().mockResolvedValue({ id: 'rem-1' }),
  sendConfirmation: jest.fn().mockResolvedValue(true),
}));
// Partial mock: real ET helpers throughout, but sameDayWindowElapsed is a spy
// so the same-day elapsed-window guard is deterministic regardless of the wall
// clock (existing future-date tests still resolve to false via the real impl).
jest.mock('../utils/datetime-et', () => {
  const actual = jest.requireActual('../utils/datetime-et');
  return { ...actual, sameDayWindowElapsed: jest.fn(actual.sameDayWindowElapsed) };
});
// Live recurring coverage now goes through the canonical ownership loader
// (waveguard-existing-services.js loadLiveRecurringObligationRows — Codex
// round 5, P1) instead of a hand-rolled scheduled_services query. Real
// exports throughout except that one loader, which the recurring-coverage
// tests below control directly — the loader's OWN lifecycle behavior
// (terminal statuses, callback/one-time exclusions, the catalog join) is
// proven by its own module's tests and by
// intelligence-bar-recurring-coverage-canonical.test.js, not re-derived here.
jest.mock('../services/waveguard-existing-services', () => ({
  ...jest.requireActual('../services/waveguard-existing-services'),
  loadLiveRecurringObligationRows: jest.fn(),
}));

// Spy over the REAL occupancy probe: every existing case below still runs the
// real SQL builder on its chain mocks; the technician-scope cases read what the
// probe was handed.
jest.mock('../services/scheduling/occupancy', () => {
  const actual = jest.requireActual('../services/scheduling/occupancy');
  return { ...actual, findConflictingVisits: jest.fn((...args) => actual.findConflictingVisits(...args)) };
});

// The property choice (bookingPropertyStamp): real implementation by default;
// the property cases below steer it.
jest.mock('../services/customer-properties', () => {
  const actual = jest.requireActual('../services/customer-properties');
  return { ...actual, bookingPropertyStamp: jest.fn(actual.bookingPropertyStamp) };
});

const db = require('../models/db');
const logger = require('../services/logger');
const { clearTechCurrentJob } = require('../services/tech-status');
const AppointmentReminders = require('../services/appointment-reminders');
const datetimeEt = require('../utils/datetime-et');
const { loadLiveRecurringObligationRows } = require('../services/waveguard-existing-services');
const { executeTool, ibBookingProposal, ibBookingPropertyProposal } = require('../services/intelligence-bar/tools');
const customerProperties = require('../services/customer-properties');

// Real ET "today" — the date a same-day move targets.
// "Today" stays the day this suite started, also when it runs past midnight. Only Date is held; timers are real.
const SUITE_START = new Date();
beforeEach(() => { jest.useFakeTimers({ now: SUITE_START, doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'performance', 'hrtime'] }); });
afterEach(() => { jest.useRealTimers(); });
const TODAY_ET = jest.requireActual('../utils/datetime-et').etDateString(SUITE_START);

// A dues-billed member (explicit monthly lane with a rate). create_appointment
// sets no price, so its billing gate (ADMIN-BUG-R12) only lets through a
// customer whose billing covers an unpriced visit; the create tests below use
// this profile to keep exercising their own guards. The gate's own cases are
// in the ADMIN-BUG-R12 describe.
const MEMBER_BILLING = { billing_mode: 'monthly_membership', monthly_rate: 89 };

// An UPDATE result that resolves to the row count like knex AND answers
// `.returning([...])` with the committed rows (the reschedule writer reads
// the committed technician_id off the CAS row).
function updateResult(count, rows) {
  const p = Promise.resolve(count);
  return {
    then: p.then.bind(p),
    catch: p.catch.bind(p),
    returning: jest.fn().mockResolvedValue(
      rows ?? (count ? [{ id: 'svc-1', technician_id: 'tech-1' }] : []),
    ),
  };
}

function chain(overrides = {}) {
  const builder = {};
  Object.assign(builder, {
    where: jest.fn().mockReturnThis(),
    whereIn: jest.fn().mockReturnThis(),
    // The always-on advisory occupancy probe (findConflictingVisits) runs on
    // every timed create/move — the base chain answers it with "no conflicts"
    // so a plain chain() can serve as the probe slot in a queue.
    whereNotIn: jest.fn().mockReturnThis(),
    whereNull: jest.fn().mockReturnThis(),
    forUpdate: jest.fn().mockReturnThis(),
    forShare: jest.fn().mockReturnThis(),
    whereRaw: jest.fn().mockReturnThis(),
    orWhereRaw: jest.fn().mockReturnThis(),
    whereILike: jest.fn().mockReturnThis(),
    leftJoin: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockResolvedValue([]),
    first: jest.fn().mockResolvedValue(undefined),
    update: jest.fn().mockImplementation(() => updateResult(1)),
    insert: jest.fn().mockReturnThis(),
    returning: jest.fn().mockResolvedValue([{ id: 'appt-1' }]),
    ...overrides,
  });
  return builder;
}

function wireDb(queues) {
  db.mockImplementation((table) => {
    // The retired-for-sale catalog lookup (quarterly T&S gate, #4786) and the
    // booking's catalog price read: an empty catalog unless a test queues
    // its own rows.
    if (table === 'services' && !queues.services) {
      return { where() { return this; }, whereIn() { return this; }, select: () => Promise.resolve([]) };
    }
    // The member one-off discount lookup (owner 2026-09-27): no member
    // discount rows unless a test queues its own.
    if (table === 'discounts' && !queues.discounts) {
      return { where() { return this; }, whereIn() { return this; }, orderBy() { return this; }, select: () => Promise.resolve([]) };
    }
    const q = queues[table];
    if (!q || q.length === 0) throw new Error(`Unexpected db('${table}') call`);
    return q.shift();
  });
  // create_appointment's insert rides withCustomerCommsLock (rung 6) — the
  // wrapper opens a transaction and takes the advisory lock before the
  // insert; the stub passes the same queue-backed connection through.
  db.transaction = jest.fn(async (fn) => {
    const trx = (table) => db(table);
    trx.raw = jest.fn(async () => ({ rows: [] }));
    return fn(trx);
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  db.fn = { now: jest.fn(() => 'now()') };
  // Default: no live recurring coverage — a test that needs coverage sets
  // its own resolved value.
  loadLiveRecurringObligationRows.mockResolvedValue([]);
});
// A booking defers its confirmation text past the result (setImmediate), so
// let every test's deferred work finish before the next test clears mocks.
afterEach(async () => { await new Promise((resolve) => setImmediate(resolve)); });

describe('create_appointment', () => {
  test('rejects a garbage date with a clear tool error before any DB call', async () => {
    const result = await executeTool('create_appointment', {
      customer_id: 'cust-1', scheduled_date: 'next tuesday', service_type: 'Pest Control',
    });
    expect(result.error).toMatch(/valid YYYY-MM-DD/);
    expect(db).not.toHaveBeenCalled();
  });

  test('rejects a past date (ET)', async () => {
    const result = await executeTool('create_appointment', {
      customer_id: 'cust-1', scheduled_date: '2000-01-01', service_type: 'Pest Control',
    });
    expect(result.error).toMatch(/not in the past/);
    expect(db).not.toHaveBeenCalled();
  });

  test('rejects garbage time_window with a clear tool error instead of a PG cast error', async () => {
    const result = await executeTool('create_appointment', {
      customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control',
      time_window: 'whenever works',
    });
    expect(result.error).toMatch(/Unrecognized time_window/);
    expect(db).not.toHaveBeenCalled();
  });

  test('inserts status pending with flat-60 window_end from a 12-hour time', async () => {
    const insertChain = chain();
    wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'Lovelace', ...MEMBER_BILLING }) }),
        chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'Lovelace', ...MEMBER_BILLING }) }) /* locked liveness re-read inside the booking trx (GH r10 P1) */],
      scheduled_services: [chain(), insertChain], // leading chain: the always-on advisory probe (clean)
    });

    const result = await executeTool('create_appointment', {
      customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control',
      time_window: '9:00 AM',
    });

    expect(result).toMatchObject({ success: true, appointment_id: 'appt-1', date: '2099-01-15' });
    const payload = insertChain.insert.mock.calls[0][0];
    expect(payload).toMatchObject({
      status: 'pending',
      scheduled_date: '2099-01-15',
      window_start: '09:00',
      window_end: '10:00',
    });
  });

  test('registers the durable reminder row with the insert and texts the booking confirmation, as the Schedule screen does (owner 2026-09-27)', async () => {
    wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'Lovelace', ...MEMBER_BILLING }) }),
        chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'Lovelace', ...MEMBER_BILLING }) }) /* locked liveness re-read inside the booking trx (GH r10 P1) */],
      scheduled_services: [chain(), chain()], // first chain: the always-on advisory probe (clean)
    });

    const result = await executeTool('create_appointment', {
      customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control',
      time_window: '9:00 AM',
    });

    expect(result.success).toBe(true);
    // The Schedule create's own registration: durable row for the 72h/24h
    // cron, the confirmation deferred past the response, the time read from
    // the committed row. A REAL start time was given, so the windows stay armed.
    expect(AppointmentReminders.registerAppointment).toHaveBeenCalledWith(
      'appt-1', 'cust-1', '2099-01-15T09:00', 'Pest Control', 'admin_ib',
      { sendConfirmation: true, deferConfirmation: true, closeReminderWindows: false, fromCommittedRow: true },
    );
    // ...and the confirmation text goes out after the result is built.
    expect(AppointmentReminders.sendConfirmation).not.toHaveBeenCalled();
    await new Promise((resolve) => setImmediate(resolve));
    expect(AppointmentReminders.sendConfirmation).toHaveBeenCalledWith('appt-1');
  });

  test('windowless create registers at the canonical 08:00 slot time with BOTH reminder windows pre-closed', async () => {
    // The 08:00 appointment_time is the slot convention every reminder writer
    // COALESCEs on (DB sync trigger, self-heal, same-slot dedup) — but the
    // 72h/24h texts render that clock time, so an ARMED windowless row would
    // promise "at 8:00 AM" for a time the operator never chose.
    // closeReminderWindows pre-closes both windows; the sync trigger re-arms
    // them from the real start if a window is set later. (Skipping
    // registration instead would not help — selfHealMissingReminderRows
    // registers any row-less future visit at 08:00 ARMED within 15 minutes.)
    wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'L', ...MEMBER_BILLING }) }),
        chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'L', ...MEMBER_BILLING }) }) /* locked liveness re-read inside the booking trx (GH r10 P1) */],
      scheduled_services: [chain()],
    });
    await executeTool('create_appointment', {
      customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control',
    });
    expect(AppointmentReminders.registerAppointment).toHaveBeenCalledWith(
      'appt-1', 'cust-1', '2099-01-15T08:00', 'Pest Control', 'admin_ib',
      { sendConfirmation: true, deferConfirmation: true, closeReminderWindows: true, fromCommittedRow: true },
    );
  });

  test('a registration that returns no row (its own failure path) is a failure too: warned, and no confirmation is attempted', async () => {
    AppointmentReminders.registerAppointment.mockResolvedValueOnce(null);
    wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'L', ...MEMBER_BILLING }) }),
        chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'L', ...MEMBER_BILLING }) })],
      scheduled_services: [chain(), chain()],
    });
    const result = await executeTool('create_appointment', {
      customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control', time_window: '9:00 AM',
    });
    expect(result).toMatchObject({ success: true, appointment_id: 'appt-1' });
    expect(result.warning).toMatch(/reminder registration failed/);
    await new Promise((resolve) => setImmediate(resolve));
    expect(AppointmentReminders.sendConfirmation).not.toHaveBeenCalled();
  });

  test('a reminder-registration failure never fails the already-committed create', async () => {
    AppointmentReminders.registerAppointment.mockRejectedValueOnce(new Error('reminders down'));
    wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'L', ...MEMBER_BILLING }) }),
        chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'L', ...MEMBER_BILLING }) }) /* locked liveness re-read inside the booking trx (GH r10 P1) */],
      scheduled_services: [chain()],
    });
    const result = await executeTool('create_appointment', {
      customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control',
    });
    expect(result).toMatchObject({ success: true, appointment_id: 'appt-1' });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('reminder registration failed'));
    // No reminder row → no confirmation is attempted.
    await new Promise((resolve) => setImmediate(resolve));
    expect(AppointmentReminders.sendConfirmation).not.toHaveBeenCalled();
  });

  test('a visit that goes terminal between commit and reminder registration gets its reminder cancelled and no confirmation text (admin-schedule.js:~1468-1488 parity, Codex r3 on #5093, P1)', async () => {
    // registerSpawnedVisitReminder's own race (admin-schedule.js): the
    // reminder writer runs on its own connection AFTER the visit insert
    // commits, so a cancel can land in that window. This create path
    // registers post-commit too and must re-check the SAME way (reusing
    // cancelSpawnedReminderIfVisitTerminal) — a terminal visit gets its
    // fresh reminder row cancelled and skips the deferred confirmation text
    // (sending "see you then" for an already-cancelled visit would be
    // exactly the surprise the recheck exists to prevent).
    const reminderCancelUpdate = jest.fn().mockImplementation(() => Promise.resolve(1));
    const terminalRow = () => chain({ first: jest.fn().mockResolvedValue({ status: 'cancelled' }) });
    wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'L', ...MEMBER_BILLING }) }),
        chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'L', ...MEMBER_BILLING }) })],
      // probe, the insert, then EVERY 'scheduled_services' touch this test
      // sees after commit (inspection-credit's own best-effort live-status
      // lookup ahead of the recheck, this test's real target — the
      // post-registration recheck — and inspection-credit's deferred
      // evidence-recovery retry, queued via setImmediate off the savepoint
      // this test's incomplete table wiring makes fail) all read the SAME
      // terminal row: identical data whichever of these incidental readers
      // happens to land on which queue slot, so the recheck sees "cancelled"
      // regardless of ordering.
      scheduled_services: [chain(), chain(), terminalRow(), terminalRow(), terminalRow(), terminalRow()],
      appointment_reminders: [chain({ update: reminderCancelUpdate }), chain({ update: reminderCancelUpdate })],
    });
    const result = await executeTool('create_appointment', {
      customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control', time_window: '9:00 AM',
    });
    expect(result.success).toBe(true);
    expect(reminderCancelUpdate).toHaveBeenCalledWith(expect.objectContaining({ cancelled: true }));
    // No warning either — the recheck is a silent, best-effort cleanup, not
    // a failure the operator needs to see.
    expect(result.warning).toBeUndefined();
    await new Promise((resolve) => setImmediate(resolve));
    expect(AppointmentReminders.sendConfirmation).not.toHaveBeenCalled();
  });

  test('a visit that is still live after registration sends its confirmation normally (the recheck found nothing terminal)', async () => {
    const liveRow = () => chain({ first: jest.fn().mockResolvedValue({ status: 'pending' }) });
    wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'L', ...MEMBER_BILLING }) }),
        chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'L', ...MEMBER_BILLING }) })],
      // Same padding rationale as the terminal-case test above — every
      // incidental post-commit 'scheduled_services' reader sees the SAME
      // still-live row, so this stays deterministic regardless of exactly
      // which reader lands on which queue slot.
      scheduled_services: [chain(), chain(), liveRow(), liveRow(), liveRow(), liveRow()],
    });
    const result = await executeTool('create_appointment', {
      customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control', time_window: '9:00 AM',
    });
    expect(result.success).toBe(true);
    expect(result.warning).toBeUndefined();
    await new Promise((resolve) => setImmediate(resolve));
    expect(AppointmentReminders.sendConfirmation).toHaveBeenCalledWith('appt-1');
  });

  test('a visit that turned \'rescheduled\' after registration keeps its reminder armed but sends no confirmation (P2, round 5)', async () => {
    // cancelSpawnedReminderIfVisitTerminal correctly treats 'rescheduled' as
    // NON-terminal (the reminder stays armed for the rebook — the coverage
    // module's own terminal list excludes it), so visitWentTerminal is
    // false here. Without the round-5 fix, that alone let the deferred
    // "see you then" confirmation fire for a visit now awaiting rebooking.
    const vetoWrite = chain({ update: jest.fn().mockResolvedValue(1) });
    const rescheduledRow = () => chain({ first: jest.fn().mockResolvedValue({ status: 'rescheduled' }) });
    wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'L', ...MEMBER_BILLING }) }),
        chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'L', ...MEMBER_BILLING }) })],
      // Same padding rationale as the terminal/live-case tests above — every
      // incidental post-commit 'scheduled_services' reader (the terminal
      // recheck AND this fix's own status read) sees the SAME 'rescheduled'
      // row regardless of exactly which reader lands on which queue slot.
      scheduled_services: [chain(), chain(), rescheduledRow(), rescheduledRow(), rescheduledRow(), rescheduledRow()],
      appointment_reminders: [vetoWrite],
    });
    const result = await executeTool('create_appointment', {
      customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control', time_window: '9:00 AM',
    });
    expect(result.success).toBe(true);
    // Silent, like the terminal recheck — not a failure the operator needs
    // to see, and the reminder registration itself succeeded.
    expect(result.warning).toBeUndefined();
    await new Promise((resolve) => setImmediate(resolve));
    expect(AppointmentReminders.sendConfirmation).not.toHaveBeenCalled();
    // The veto is persisted, so the recovery sweep cannot send it later.
    expect(vetoWrite.where).toHaveBeenCalledWith({ scheduled_service_id: 'appt-1', confirmation_sent: false });
    expect(vetoWrite.update).toHaveBeenCalledWith(expect.objectContaining({ confirmation_sent: true }));
  });

  test('a terminal status the recheck could not act on (a transient read failure there) still vetoes the confirmation (Codex r9)', async () => {
    const adminSchedule = require('../routes/admin-schedule');
    const spy = jest.spyOn(adminSchedule, 'cancelSpawnedReminderIfVisitTerminal').mockResolvedValue(false);
    const cancelledRow = () => chain({ first: jest.fn().mockResolvedValue({ status: 'cancelled' }) });
    try {
      wireDb({
        customers: [chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'L', ...MEMBER_BILLING }) }),
          chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'L', ...MEMBER_BILLING }) })],
        scheduled_services: [chain(), chain(), cancelledRow(), cancelledRow(), cancelledRow(), cancelledRow()],
      });
      const result = await executeTool('create_appointment', {
        customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control', time_window: '9:00 AM',
      });
      expect(result.success).toBe(true);
      expect(spy).toHaveBeenCalled();
      await new Promise((resolve) => setImmediate(resolve));
      expect(AppointmentReminders.sendConfirmation).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  test('success log carries ids only — never the customer name (no-PII-in-logs rule)', async () => {
    wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'Lovelace', ...MEMBER_BILLING }) }),
        chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'Lovelace', ...MEMBER_BILLING }) }) /* locked liveness re-read inside the booking trx (GH r10 P1) */],
      scheduled_services: [chain()],
    });
    await executeTool('create_appointment', {
      customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control',
    });
    const logged = logger.info.mock.calls.map((c) => String(c[0]));
    expect(logged.some((line) => line.includes('appt-1') && line.includes('cust-1'))).toBe(true);
    for (const line of logged) {
      expect(line).not.toMatch(/Ada|Lovelace/);
    }
  });

  test('"morning"/"afternoon" map to the documented window starts', async () => {
    for (const [word, start, end] of [['morning', '08:00', '09:00'], ['afternoon', '12:00', '13:00']]) {
      const insertChain = chain();
      wireDb({
        customers: [chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'L', ...MEMBER_BILLING }) }),
        chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'L', ...MEMBER_BILLING }) }) /* locked liveness re-read inside the booking trx (GH r10 P1) */],
        scheduled_services: [chain(), insertChain], // leading chain: the always-on advisory probe (clean)
      });
      const result = await executeTool('create_appointment', {
        customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control',
        time_window: word,
      });
      expect(result.success).toBe(true);
      expect(insertChain.insert.mock.calls[0][0]).toMatchObject({ window_start: start, window_end: end });
    }
  });

  test('no time_window inserts null start/end (still pending)', async () => {
    const insertChain = chain();
    wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'L', ...MEMBER_BILLING }) }),
        chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'L', ...MEMBER_BILLING }) }) /* locked liveness re-read inside the booking trx (GH r10 P1) */],
      scheduled_services: [insertChain],
    });
    await executeTool('create_appointment', {
      customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control',
    });
    expect(insertChain.insert.mock.calls[0][0]).toMatchObject({
      status: 'pending', window_start: null, window_end: null,
    });
  });

  test('a today target whose window already elapsed in ET is rejected before the insert', async () => {
    // validScheduleDate accepts today, but a window already past in ET lands
    // the visit where no route can serve it — rejected with a clear tool error,
    // no scheduled_services insert.
    datetimeEt.sameDayWindowElapsed.mockReturnValueOnce(true);
    wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'L', ...MEMBER_BILLING }) }),
        chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'L', ...MEMBER_BILLING }) }) /* locked liveness re-read inside the booking trx (GH r10 P1) */],
      // No scheduled_services queue — an insert would throw Unexpected db().
    });

    const result = await executeTool('create_appointment', {
      customer_id: 'cust-1', scheduled_date: TODAY_ET, service_type: 'Pest Control',
      time_window: '9:00 AM',
    });

    expect(result.error).toMatch(/already passed today/);
  });

  test('a today target with a still-future window is created normally', async () => {
    datetimeEt.sameDayWindowElapsed.mockReturnValueOnce(false);
    const insertChain = chain();
    wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'L', ...MEMBER_BILLING }) }),
        chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'L', ...MEMBER_BILLING }) }) /* locked liveness re-read inside the booking trx (GH r10 P1) */],
      scheduled_services: [chain(), insertChain], // leading chain: the always-on advisory probe (clean)
    });

    const result = await executeTool('create_appointment', {
      customer_id: 'cust-1', scheduled_date: TODAY_ET, service_type: 'Pest Control',
      time_window: '9:00 AM',
    });

    expect(result.success).toBe(true);
    expect(insertChain.insert.mock.calls[0][0]).toMatchObject({ scheduled_date: TODAY_ET, window_start: '09:00' });
  });

  test('an off-hour start is rejected — appointment windows start on the hour (owner rule, r33)', async () => {
    const result = await executeTool('create_appointment', {
      customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control', time_window: '9:30 AM',
    });
    expect(result.error).toMatch(/on the hour/);
  });

  test('a 23:00 start is rejected before any DB call — the flat-60 end would cross midnight (23:30-style off-hour starts are rejected earlier by the on-the-hour rule)', async () => {
    // The old modulo-24h derivation accepted 23:30 and inserted a wrapped
    // 23:30–00:30 same-day block: a non-positive span invisible to every
    // overlap predicate and nonsense to the elapsed guard.
    const result = await executeTool('create_appointment', {
      customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control',
      time_window: '11:00 PM',
    });

    expect(result.error).toMatch(/cross midnight/);
    expect(db).not.toHaveBeenCalled();
  });

  test('a 4:00 PM start still derives the flat-60 17:00 end (no midnight rejection)', async () => {
    const insertChain = chain();
    wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'L', ...MEMBER_BILLING }) }),
        chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'L', ...MEMBER_BILLING }) }) /* locked liveness re-read inside the booking trx (GH r10 P1) */],
      scheduled_services: [chain(), insertChain], // leading chain: the always-on advisory probe (clean)
    });

    const result = await executeTool('create_appointment', {
      customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control',
      time_window: '4:00 PM',
    });

    expect(result.success).toBe(true);
    expect(insertChain.insert.mock.calls[0][0]).toMatchObject({
      window_start: '16:00',
      window_end: '17:00',
    });
  });
});

describe('create_appointment — shared admin window rules (scheduling/window-rules.js)', () => {
  test('a 7:00 AM start is accepted (no day-start floor) and inserts 07:00-08:00', async () => {
    const insertChain = chain();
    wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'Lovelace', ...MEMBER_BILLING }) }),
        chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'Lovelace', ...MEMBER_BILLING }) }) /* locked liveness re-read inside the booking trx (GH r10 P1) */],
      scheduled_services: [chain(), insertChain], // leading chain: the always-on advisory probe (clean)
    });
    const result = await executeTool('create_appointment', {
      customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control', time_window: '7:00 AM',
    });
    expect(result).toMatchObject({ success: true, appointment_id: 'appt-1' });
    expect(insertChain.insert.mock.calls[0][0]).toMatchObject({ window_start: '07:00', window_end: '08:00' });
  });

  test('an 8:00 PM start (flat-60 end 21:00, past the day end) is refused — no insert', async () => {
    const result = await executeTool('create_appointment', {
      customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control', time_window: '8:00 PM',
    });
    expect(result.error).toMatch(/end by 20:00/);
    expect(db).not.toHaveBeenCalled();
  });

  test('10:00 AM passes and inserts the normalized 10:00-11:00 window', async () => {
    const insertChain = chain();
    wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'Lovelace', ...MEMBER_BILLING }) }),
        chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'Lovelace', ...MEMBER_BILLING }) }) /* locked liveness re-read inside the booking trx (GH r10 P1) */],
      scheduled_services: [chain(), insertChain], // leading chain: the always-on advisory probe (clean)
    });
    const result = await executeTool('create_appointment', {
      customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control', time_window: '10:00 AM',
    });
    expect(result).toMatchObject({ success: true, appointment_id: 'appt-1' });
    expect(insertChain.insert.mock.calls[0][0]).toMatchObject({ window_start: '10:00', window_end: '11:00' });
  });

  test('an overlapping visit BOOKS with an advisory warning (owner ruling 2026-08-25 — never a block)', async () => {
    try {
      const probe = chain({
        whereNotIn: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockResolvedValue([{ id: 'other', scheduled_date: '2099-01-15', window_start: '10:00:00', window_end: '11:00:00', status: 'confirmed' }]),
      });
      const insertChain = chain();
      wireDb({
        customers: [chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'Lovelace', ...MEMBER_BILLING }) }),
        chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'Lovelace', ...MEMBER_BILLING }) }) /* locked liveness re-read inside the booking trx (GH r10 P1) */],
        scheduled_services: [probe, insertChain],
      });
      const result = await executeTool('create_appointment', {
        customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control', time_window: '10:00 AM',
      });
      expect(result).toMatchObject({ success: true, appointment_id: 'appt-1' });
      expect(result.warning).toMatch(/Jan 15, 2099/);
      expect(insertChain.insert).toHaveBeenCalled();
    } finally { /* no env to restore — the probe is always on */ }
  });
});

describe('create_appointment — a start the window rule refuses gets a coded refusal at proposal, never a card (W5-dev-03)', () => {
  test('a 2:30 PM start is refused with window_not_on_the_hour, names the nearest starts, and reads nothing', async () => {
    const result = await ibBookingProposal('cust-1', 'Pest Control', undefined, undefined, '2:30 PM');
    expect(result).toEqual({ error: 'Visits start on the hour. Use 2:00 PM or 3:00 PM.', code: 'window_not_on_the_hour' });
    expect(db).not.toHaveBeenCalled();
  });

  test('the 24h spelling of a half-hour start is refused the same way', async () => {
    const result = await ibBookingProposal('cust-1', 'Pest Control', undefined, undefined, '09:15');
    expect(result).toEqual({ error: 'Visits start on the hour. Use 9:00 AM or 10:00 AM.', code: 'window_not_on_the_hour' });
  });

  test('a 7:30 PM start names only 7:00 PM — 8:00 PM would end past the day end (Codex r1 on #6023)', async () => {
    const result = await ibBookingProposal('cust-1', 'Pest Control', undefined, undefined, '7:30 PM');
    expect(result).toEqual({ error: 'Visits start on the hour. Use 7:00 PM.', code: 'window_not_on_the_hour' });
    expect(db).not.toHaveBeenCalled();
  });

  test('an 8:30 PM start has no valid neighbor: the shared rule\'s own refusal, as invalid_appointment_window', async () => {
    const result = await ibBookingProposal('cust-1', 'Pest Control', undefined, undefined, '8:30 PM');
    expect(result).toMatchObject({ code: 'invalid_appointment_window', error: expect.stringMatching(/end by 20:00/) });
    expect(result.error).not.toMatch(/Use /);
    expect(db).not.toHaveBeenCalled();
  });

  test('the executor refuses the same start with the same code', async () => {
    const result = await executeTool('create_appointment', {
      customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control', time_window: '2:30 PM',
    });
    expect(result).toEqual({ error: 'Visits start on the hour. Use 2:00 PM or 3:00 PM.', code: 'window_not_on_the_hour' });
  });

  test('an 8:00 PM start (past the admin day end) is refused at proposal by the shared window rule', async () => {
    const result = await ibBookingProposal('cust-1', 'Pest Control', undefined, undefined, '8:00 PM');
    expect(result).toMatchObject({ code: 'invalid_appointment_window', error: expect.stringMatching(/end by 20:00/) });
    expect(db).not.toHaveBeenCalled();
  });

  test('an on-the-hour start still gets its proposal (the window rule adds no refusal)', async () => {
    wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'L', ...MEMBER_BILLING }) })],
    });
    const result = await ibBookingProposal('cust-1', 'Pest Control', undefined, undefined, '2:00 PM');
    expect(db).toHaveBeenCalledWith('customers'); // past the window rule, into the price and billing verdict
    expect(result?.code).not.toBe('window_not_on_the_hour');
    expect(result?.code).not.toBe('invalid_appointment_window');
  });

  test('no time_window at all still gets its proposal', async () => {
    wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'L', ...MEMBER_BILLING }) })],
    });
    const result = await ibBookingProposal('cust-1', 'Pest Control', undefined, undefined, undefined);
    expect(db).toHaveBeenCalledWith('customers');
    expect(result?.code).toBeUndefined();
  });
});

describe('create_appointment — an overlap that is NEW since the card gets a fresh card (owner 2026-10-05)', () => {
  const clash = () => chain({
    whereNotIn: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockResolvedValue([{ id: 'other', scheduled_date: '2099-01-15', window_start: '10:00:00', window_end: '11:00:00', status: 'confirmed' }]),
  });
  const adaCustomer = () => chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'Lovelace', ...MEMBER_BILLING }) });
  const wireClash = () => {
    const insertChain = chain();
    wireDb({ customers: [adaCustomer(), adaCustomer()], scheduled_services: [clash(), insertChain] });
    return insertChain;
  };
  const bookAt = (extra = {}) => executeTool('create_appointment', {
    customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control', time_window: '10:00 AM', ...extra,
  });

  test('the card pinned no overlap and one appeared: preview_changed, nothing inserted, no confirmation text', async () => {
    const insertChain = wireClash();
    const result = await bookAt({ _booking_overlap: false });
    expect(result).toEqual({
      error: 'Another visit now overlaps this time. Nothing was booked and no text was sent. Confirm the new card to book it anyway, or pick another time.',
      preview_changed: true,
    });
    expect(insertChain.insert).not.toHaveBeenCalled();
    await new Promise((resolve) => setImmediate(resolve));
    expect(AppointmentReminders.sendConfirmation).not.toHaveBeenCalled();
  });

  test('the card pinned an overlap that already existed: books with the warning, as before', async () => {
    const insertChain = wireClash();
    const result = await bookAt({ _booking_overlap: true });
    expect(result).toMatchObject({ success: true, appointment_id: 'appt-1' });
    expect(result.warning).toMatch(/Jan 15, 2099/);
    expect(insertChain.insert).toHaveBeenCalled();
  });

  // The commit-time check compares exactly what the card showed about each
  // overlapping visit (id, customer, service, date, window), built by the same
  // function as the pin: bookingOverlapFacts.
  const OTHER_FACT = 'other|Testa Beta||2099-01-15|10:00 AM-11:00 AM';
  const wireClashWithNames = (names = [{ id: 'other', first_name: 'Testa', last_name: 'Beta' }]) => {
    const insertChain = chain();
    wireDb({
      customers: [adaCustomer(), adaCustomer()],
      scheduled_services: [clash(), chain({ select: jest.fn().mockResolvedValue(names) }), insertChain],
    });
    return insertChain;
  };

  test('the card named visit A with the same facts and A is still the only overlap: books with the warning', async () => {
    const insertChain = wireClashWithNames();
    const result = await bookAt({ _booking_overlap: true, _booking_overlap_facts: [OTHER_FACT] });
    expect(result).toMatchObject({ success: true, appointment_id: 'appt-1' });
    expect(result.warning).toMatch(/Jan 15, 2099/);
    expect(insertChain.insert).toHaveBeenCalled();
  });

  test('the card named visit A but a DIFFERENT visit holds the slot now: preview_changed, nothing inserted', async () => {
    const insertChain = wireClashWithNames();
    const result = await bookAt({ _booking_overlap: true, _booking_overlap_facts: ['visit-a-cancelled|Testa Beta||2099-01-15|10:00 AM-11:00 AM'] });
    expect(result).toMatchObject({ preview_changed: true, error: expect.stringMatching(/^Another visit now overlaps this time\./) });
    expect(insertChain.insert).not.toHaveBeenCalled();
    await new Promise((resolve) => setImmediate(resolve));
    expect(AppointmentReminders.sendConfirmation).not.toHaveBeenCalled();
  });

  test('the same visit id but a changed customer, service or window is refused: the card must show what is there now', async () => {
    for (const stale of [
      'other|Testa Alpha||2099-01-15|10:00 AM-11:00 AM',
      'other|Testa Beta|Lawn Care|2099-01-15|10:00 AM-11:00 AM',
      'other|Testa Beta||2099-01-15|9:00 AM-10:00 AM',
    ]) {
      jest.clearAllMocks();
      const insertChain = wireClashWithNames();
      const result = await bookAt({ _booking_overlap: true, _booking_overlap_facts: [stale] });
      expect(result).toMatchObject({ preview_changed: true });
      expect(insertChain.insert).not.toHaveBeenCalled();
    }
  });

  test('the visit the card named is gone and nothing overlaps now: books with no warning', async () => {
    const insertChain = chain();
    wireDb({ customers: [adaCustomer(), adaCustomer()], scheduled_services: [chain(), insertChain] });
    const result = await bookAt({ _booking_overlap: true, _booking_overlap_facts: ['visit-a-cancelled|Testa Beta||2099-01-15|10:00 AM-11:00 AM'] });
    expect(result).toMatchObject({ success: true, appointment_id: 'appt-1' });
    expect(result.warning).toBeUndefined();
  });

  test('no pin (never proposed through a card): books with the warning, as before', async () => {
    const insertChain = wireClash();
    const result = await bookAt();
    expect(result).toMatchObject({ success: true, appointment_id: 'appt-1' });
    expect(result.warning).toMatch(/Jan 15, 2099/);
    expect(insertChain.insert).toHaveBeenCalled();
  });

  test('the card pinned no overlap and the slot is still free: books with no warning', async () => {
    const insertChain = chain();
    wireDb({ customers: [adaCustomer(), adaCustomer()], scheduled_services: [chain(), insertChain] });
    const result = await bookAt({ _booking_overlap: false });
    expect(result).toMatchObject({ success: true, appointment_id: 'appt-1' });
    expect(result.warning).toBeUndefined();
  });

  test('ibBookingOverlapProposal answers true, false and null (no timed window) with the same probe', async () => {
    const { ibBookingOverlapProposal } = require('../services/intelligence-bar/tools');
    const probeWith = (rows) => chain({ whereNotIn: jest.fn().mockReturnThis(), orderBy: jest.fn().mockResolvedValue(rows) });
    wireDb({ scheduled_services: [probeWith([{ id: 'other', scheduled_date: '2099-01-15', window_start: '10:00:00', window_end: '11:00:00', status: 'confirmed' }]), probeWith([])] });
    await expect(ibBookingOverlapProposal('2099-01-15', '10:00 AM')).resolves.toBe(true);
    await expect(ibBookingOverlapProposal('2099-01-15', '10:00 AM')).resolves.toBe(false);
    await expect(ibBookingOverlapProposal('2099-01-15', undefined)).resolves.toBeNull();
    await expect(ibBookingOverlapProposal('not a date', '10:00 AM')).resolves.toBeNull();
  });

  test('ibBookingOverlapWho names the overlapping visit for the card line: customer, service and window (owner 2026-10-06)', async () => {
    const { ibBookingOverlapWho } = require('../services/intelligence-bar/tools');
    const probeWith = (rows) => chain({ whereNotIn: jest.fn().mockReturnThis(), orderBy: jest.fn().mockResolvedValue(rows) });
    const namesWith = (rows) => chain({ select: jest.fn().mockResolvedValue(rows) });
    wireDb({
      scheduled_services: [
        probeWith([{ id: 'other', scheduled_date: '2099-01-15', window_start: '10:00:00', window_end: '11:00:00', status: 'confirmed', service_type: 'Lawn Care' }]),
        namesWith([{ id: 'other', first_name: 'Testa', last_name: 'Beta' }]),
        probeWith([]),
      ],
    });
    await expect(ibBookingOverlapWho('2099-01-15', '10:00 AM')).resolves.toEqual([
      { id: 'other', customer: 'Testa Beta', service: 'Lawn Care', window: '10:00 AM-11:00 AM', fact: 'other|Testa Beta|Lawn Care|2099-01-15|10:00 AM-11:00 AM' },
    ]);
    await expect(ibBookingOverlapWho('2099-01-15', '10:00 AM')).resolves.toEqual([]);
    await expect(ibBookingOverlapWho('2099-01-15', undefined)).resolves.toEqual([]);
  });
});

describe('create_appointment — billing gate (ADMIN-BUG-R12)', () => {
  // The executor sets no price. A customer whose billing needs a number ON
  // the visit would get a visit that completes with no invoice, so the
  // booking is refused with the Schedule screen's own billable-amount verdict.
  const customerRow = (billing) => ({ id: 'cust-1', first_name: 'Ada', last_name: 'L', ...billing });
  const book = (serviceType = 'One-Time Pest Control Service') => executeTool('create_appointment', {
    customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: serviceType, time_window: '9:00 AM',
  });
  // Preflight read only: a refused booking never opens the transaction, and
  // no scheduled_services queue exists, so any probe or insert would throw.
  const expectRefusedBeforeAnyLock = (result) => {
    expect(result.error).toMatch(/This visit needs a price/);
    expect(result.error).toMatch(/Nothing was booked/);
    expect(db.transaction).not.toHaveBeenCalled();
  };
  const wireBooking = (preflightRow, lockedRow = preflightRow) => {
    const insertChain = chain();
    wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue(preflightRow) }),
        chain({ first: jest.fn().mockResolvedValue(lockedRow) })],
      scheduled_services: [chain(), insertChain], // leading chain: the advisory probe (clean)
    });
    return insertChain;
  };

  test('an explicit per-visit customer is refused before any lock or write', async () => {
    wireDb({ customers: [chain({ first: jest.fn().mockResolvedValue(customerRow({ billing_mode: 'per_visit' })) })] });
    const result = await book();
    expectRefusedBeforeAnyLock(result);
    expect(result.error).toMatch(/propose the booking again with price/);
  });

  test('a one-time customer is refused', async () => {
    wireDb({ customers: [chain({ first: jest.fn().mockResolvedValue(customerRow({ billing_mode: 'one_time' })) })] });
    expectRefusedBeforeAnyLock(await book());
  });

  test('a lead-shaped row (no billing mode, no tier, no rate) is refused', async () => {
    wireDb({ customers: [chain({ first: jest.fn().mockResolvedValue(customerRow({})) })] });
    expectRefusedBeforeAnyLock(await book('Waves Assessment'));
  });

  test('a legacy row with a sentinel tier and a rate is refused — completion mints nothing for it', async () => {
    // resolveBillingLane infers per_visit (sentinel tier), and with no
    // create-invoice stamp, no membership tier and no visit price,
    // shouldAutoInvoiceCompletion declines: the monthly_rate is never billed.
    wireDb({ customers: [chain({ first: jest.fn().mockResolvedValue(customerRow({ waveguard_tier: 'One-Time', monthly_rate: 150 })) })] });
    expectRefusedBeforeAnyLock(await book());
  });

  test('annual prepay is refused — an unpriced uncovered visit bills nothing', async () => {
    wireDb({ customers: [chain({ first: jest.fn().mockResolvedValue(customerRow({ billing_mode: 'annual_prepay', waveguard_tier: 'Gold', monthly_rate: 89 })) })] });
    expectRefusedBeforeAnyLock(await book('Quarterly Pest Control Service'));
  });

  test('an explicit member with no monthly rate is refused', async () => {
    wireDb({ customers: [chain({ first: jest.fn().mockResolvedValue(customerRow({ billing_mode: 'monthly_membership', monthly_rate: 0 })) })] });
    expectRefusedBeforeAnyLock(await book('Quarterly Pest Control Service'));
  });

  test('per-application with no fee on file is refused, naming the fee remedy', async () => {
    wireDb({ customers: [chain({ first: jest.fn().mockResolvedValue(customerRow({ billing_mode: 'per_application', per_application_fee: null })) })] });
    const result = await book('Quarterly Pest Control Service');
    expectRefusedBeforeAnyLock(result);
    expect(result.error).toMatch(/or set a per-application fee on the customer profile/);
  });

  test('per-application with a fee on file books (the fee bills the visit)', async () => {
    const insertChain = wireBooking(customerRow({ billing_mode: 'per_application', per_application_fee: 95 }));
    const result = await book('Quarterly Pest Control Service');
    expect(result).toMatchObject({ success: true, appointment_id: 'appt-1' });
    expect(insertChain.insert).toHaveBeenCalledTimes(1);
  });

  test('an inferred member (real tier + rate, no billing mode) books', async () => {
    const insertChain = wireBooking(customerRow({ waveguard_tier: 'Gold', monthly_rate: 89 }));
    const result = await book('Quarterly Pest Control Service');
    expect(result.success).toBe(true);
    expect(insertChain.insert).toHaveBeenCalledTimes(1);
  });

  test('free-by-design visit types book for a per-visit customer', async () => {
    for (const serviceType of ['Pest Control Re-Service', 'Waves Pest Control Appointment Service']) {
      jest.clearAllMocks();
      const insertChain = wireBooking(customerRow({ billing_mode: 'per_visit' }));
      const result = await book(serviceType);
      expect(result.success).toBe(true);
      expect(insertChain.insert.mock.calls[0][0]).toMatchObject({ service_type: serviceType });
    }
  });

  test('a billing change committed after the preflight is refused on the LOCKED row, before the insert', async () => {
    // Preflight reads a member; by the time the booking transaction locks the
    // customer row, the lane is per_visit. The locked verdict governs.
    const insertChain = wireBooking(
      customerRow({ billing_mode: 'monthly_membership', monthly_rate: 89 }),
      customerRow({ billing_mode: 'per_visit', monthly_rate: 89 }),
    );
    const result = await book();
    expect(result.error).toMatch(/This visit needs a price/);
    expect(result.preview_changed).toBe(true);
    expect(insertChain.insert).not.toHaveBeenCalled();
    expect(AppointmentReminders.registerAppointment).not.toHaveBeenCalled();
  });
});

describe('create_appointment — the visit carries a price like a Schedule-screen booking (owner 2026-09-27)', () => {
  const ONE_TIME_PEST = {
    id: 'svc-otp', name: 'One-Time Pest Control Service', short_name: null,
    service_key: 'one_time_pest_control', base_price: '250.00', category: 'pest',
  };
  const BORA_CARE = {
    id: 'svc-bc', name: 'Bora-Care Wood Treatment Service', short_name: null,
    service_key: 'bora_care', base_price: null, category: 'termite',
  };
  const PER_VISIT = { id: 'cust-1', first_name: 'Ada', last_name: 'L', billing_mode: 'per_visit' };
  const catalog = (rows) => chain({ select: jest.fn().mockResolvedValue(rows) });
  // Preflight + locked reads of the customer and the catalog; the insert
  // echoes its price back so the result can report it.
  const wirePriced = ({ customer = PER_VISIT, lockedCustomer = customer, rows, lockedRows = rows, evidenceLock = null }) => {
    const insertChain = chain();
    insertChain.returning.mockImplementation(async () => [{ id: 'appt-1', ...insertChain.insert.mock.calls[0][0] }]);
    wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue(customer) }), chain({ first: jest.fn().mockResolvedValue(lockedCustomer) })],
      services: [catalog(rows), catalog(lockedRows)],
      // leading chain: the advisory probe (clean); then the locked pass's
      // share-lock re-read of recurring evidence, when a test has any
      scheduled_services: [chain(), ...(evidenceLock ? [evidenceLock] : []), insertChain],
    });
    return insertChain;
  };
  const book = (extra = {}) => executeTool('create_appointment', {
    customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'One-Time Pest Control Service', time_window: '9:00 AM', ...extra,
  });

  test('with no stated price, the catalog price the Schedule screen pre-fills is stamped, with the catalog link and the create-invoice flag', async () => {
    const insertChain = wirePriced({ rows: [ONE_TIME_PEST] });
    const result = await book({ _booking_price: 250, _booking_service_id: 'svc-otp' });
    expect(result).toMatchObject({ success: true, appointment_id: 'appt-1', price: 250 });
    expect(insertChain.insert.mock.calls[0][0]).toMatchObject({
      estimated_price: 250,
      primary_line_price: 250,
      create_invoice_on_complete: true,
      service_id: 'svc-otp',
      service_key_snapshot: 'one_time_pest_control',
      service_category_snapshot: 'pest',
    });
  });

  test('the catalog default is the Schedule modal\'s pre-fill: the price range minimum, not the base price', async () => {
    // CreateAppointmentModal addServiceFromCatalog pre-fills
    // price_range_min ?? base_price — a $125-minimum / $175-base service
    // books at $125 on the Schedule screen, so it must here too.
    const ranged = { ...ONE_TIME_PEST, id: 'svc-ranged', price_range_min: '125.00', base_price: '175.00' };
    const insertChain = wirePriced({ rows: [ranged] });
    const result = await book({ _booking_price: 125, _booking_service_id: 'svc-ranged' });
    expect(result.success).toBe(true);
    expect(insertChain.insert.mock.calls[0][0]).toMatchObject({ estimated_price: 125, primary_line_price: 125, service_id: 'svc-ranged' });
  });

  test('a shared short name never picks a catalog row: the booking is refused with the candidates, nothing written', async () => {
    // The live catalog shares "Lawn Care" across five services (recurring
    // and one-time) — a first match would price and bill the wrong one.
    const lawn = [
      { id: 'svc-lq', name: 'Quarterly Lawn Care Service', short_name: 'Lawn Care', service_key: 'lawn_care_quarterly', base_price: null, category: 'lawn', billing_type: 'recurring' },
      { id: 'svc-lo', name: 'One-Time Lawn Weed Control Service', short_name: 'Lawn Care', service_key: 'lawn_weed_one_time', base_price: '95.00', category: 'lawn', billing_type: 'one_time' },
    ];
    wireDb({ customers: [chain({ first: jest.fn().mockResolvedValue(PER_VISIT) })], services: [catalog(lawn)] });
    const result = await book({ service_type: 'Lawn Care' });
    expect(result.error).toMatch(/names several catalog services \(Quarterly Lawn Care Service, One-Time Lawn Weed Control Service\)/);
    expect(db.transaction).not.toHaveBeenCalled();
    // The exact name still resolves its one row.
    const insertChain = wirePriced({ rows: lawn });
    const ok = await book({ service_type: 'One-Time Lawn Weed Control Service', _booking_price: 95, _booking_service_id: 'svc-lo' });
    expect(ok.success).toBe(true);
    expect(insertChain.insert.mock.calls[0][0]).toMatchObject({ estimated_price: 95, service_id: 'svc-lo' });
  });

  test('a dues-billed member\'s plan service carries no catalog default — dues cover it, as on the Schedule screen', async () => {
    const foam = {
      id: 'svc-foam', name: 'Recurring Termite Foam Service', short_name: null, service_key: 'foam_recurring',
      price_range_min: '146.00', base_price: '164.00', category: 'termite', billing_type: 'recurring',
    };
    // The monthly-lane dues-covered check now verifies the member actually
    // OWNS the booked family (Codex round 5, P2) — this member's plan IS the
    // foam family they're booking again, so the canonical loader reports it.
    const foamPlanRow = { id: 'rec-foam', service_key: 'foam_recurring', service_name: 'Recurring Termite Foam Service' };
    loadLiveRecurringObligationRows.mockResolvedValue([foamPlanRow]);
    const evidenceLock = chain({ orderBy: jest.fn().mockReturnThis(), select: jest.fn().mockResolvedValue([{ id: 'rec-foam' }]) });
    const insertChain = wirePriced({ customer: { ...PER_VISIT, ...MEMBER_BILLING }, rows: [foam], evidenceLock });
    const result = await book({ service_type: foam.name, _booking_price: null, _booking_service_id: 'svc-foam' });
    expect(result.success).toBe(true);
    const payload = insertChain.insert.mock.calls[0][0];
    expect(payload).toMatchObject({ service_id: 'svc-foam' });
    expect(payload).not.toHaveProperty('estimated_price');
    expect(payload).not.toHaveProperty('create_invoice_on_complete');
  });

  test('a series cancel that ends the owned plan before commit refuses the dues-covered booking instead of inserting it unpriced (Codex r11)', async () => {
    const foam = {
      id: 'svc-foam', name: 'Recurring Termite Foam Service', short_name: null, service_key: 'foam_recurring',
      price_range_min: '146.00', base_price: '164.00', category: 'termite', billing_type: 'recurring',
    };
    loadLiveRecurringObligationRows.mockResolvedValue([{ id: 'rec-foam', service_key: 'foam_recurring', service_name: 'Recurring Termite Foam Service' }]);
    // The share-locked re-read finds the plan row already cancelled.
    const evidenceLock = chain({ orderBy: jest.fn().mockReturnThis(), select: jest.fn().mockResolvedValue([]) });
    const insertChain = wirePriced({ customer: { ...PER_VISIT, ...MEMBER_BILLING }, rows: [foam], evidenceLock });
    const result = await book({ service_type: foam.name, _booking_price: null, _booking_service_id: 'svc-foam' });
    expect(result).toMatchObject({ preview_changed: true });
    expect(insertChain.insert).not.toHaveBeenCalled();
    expect(evidenceLock.forShare).toHaveBeenCalled();
  });

  test('a monthly member booking a one-off visit OUTSIDE their plan family is priced (not dues-covered) — the family-ownership check (Codex round 5, P2)', async () => {
    // A lawn-only member (dues cover lawn_care) books a single PEST visit —
    // a different family entirely, so the monthly-lane's old
    // billing_type/mode-only check would have wrongly waived it as
    // dues-covered. It must price like any other one-off catalog visit —
    // catalog price less the member 15% (owner rule) — via the SAME
    // member-discount path a per-application member's one-off gets below.
    const pest = {
      id: 'svc-pest-plan', name: 'Recurring Pest Control Service', short_name: null, service_key: 'pest_general_quarterly',
      price_range_min: '146.00', base_price: '164.00', category: 'pest', billing_type: 'recurring',
    };
    const lawnOnlyMember = { ...PER_VISIT, ...MEMBER_BILLING, waveguard_tier: 'Gold', active: true };
    // Owns ONLY lawn_care — never pest_control.
    loadLiveRecurringObligationRows.mockResolvedValue([{ id: 'rec-lawn', service_key: 'lawn_care_monthly', service_name: 'Monthly Lawn Care Service' }]);
    const GENERIC = {
      id: 'disc-member', discount_key: 'waveguard_member', name: 'WaveGuard Member Discount', discount_type: 'percentage',
      amount: '15.00', requires_waveguard_tier: 'Bronze', service_key_filter: null, is_active: true, show_in_invoices: true, max_discount_dollars: null,
    };
    const listing = (rows) => chain({ orderBy: jest.fn().mockReturnThis(), select: jest.fn().mockResolvedValue(rows) });
    const insertChain = chain();
    insertChain.returning.mockImplementation(async () => [{ id: 'appt-1', ...insertChain.insert.mock.calls[0][0] }]);
    wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue(lawnOnlyMember) }), chain({ first: jest.fn().mockResolvedValue(lawnOnlyMember) })],
      services: [catalog([pest]), catalog([pest])],
      discounts: [
        listing([GENERIC]), chain({ first: jest.fn().mockResolvedValue(GENERIC) }),
        listing([GENERIC]), chain({ first: jest.fn().mockResolvedValue(GENERIC) }),
      ],
      scheduled_services: [chain(), chain({ orderBy: jest.fn().mockReturnThis(), select: jest.fn().mockResolvedValue([{ id: 'rec-lawn' }]) }), chain({ columnInfo: jest.fn().mockResolvedValue({
        line_discount_id: {}, line_discount_name: {}, line_discount_type: {}, line_discount_amount: {}, line_discount_dollars: {},
      }) }), insertChain],
    });
    // catalogDefault prefers price_range_min (146) over base_price, same as
    // every other one-off booking — 146 * 0.85 = 124.10.
    const result = await book({ service_type: pest.name, _booking_price: 124.1, _booking_service_id: 'svc-pest-plan', _booking_list_price: 146, _booking_discount_id: 'disc-member', _booking_discount_name: 'WaveGuard Member Discount', _booking_discount_type: 'percentage', _booking_discount_amount: 15 });
    expect(result).toMatchObject({ success: true, price: 124.1 });
    const payload = insertChain.insert.mock.calls[0][0];
    expect(payload).toMatchObject({ estimated_price: 124.1, primary_line_price: 146, line_discount_id: 'disc-member', create_invoice_on_complete: true });
  });

  test('a monthly member booking a recurring catalog row with no ownership family (a termite bond) is priced, never waived as dues-covered (Codex r6)', async () => {
    const bond = {
      id: 'svc-bond', name: 'Termite Bond (1 Year)', short_name: null, service_key: 'termite_bond_1yr',
      price_range_min: null, base_price: '199.00', category: 'termite', billing_type: 'recurring',
    };
    loadLiveRecurringObligationRows.mockResolvedValue([{ id: 'rec-pest', service_key: 'pest_general_quarterly', service_name: 'Recurring Pest Control Service' }]);
    wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue({ ...PER_VISIT, ...MEMBER_BILLING }) })],
      services: [catalog([bond])],
      scheduled_services: [chain()],
    });
    const result = await ibBookingProposal('cust-1', bond.name, undefined);
    expect(result).toMatchObject({ price: 199 });
  });

  test('a failed ownership read refuses the monthly member\'s plan-service booking instead of guessing either way (Codex r6)', async () => {
    const pest = {
      id: 'svc-pest-plan', name: 'Recurring Pest Control Service', short_name: null, service_key: 'pest_general_quarterly',
      price_range_min: '146.00', base_price: '164.00', category: 'pest', billing_type: 'recurring',
    };
    loadLiveRecurringObligationRows.mockRejectedValue(new Error('ownership catalog join failed'));
    wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue({ ...PER_VISIT, ...MEMBER_BILLING }) })],
      services: [catalog([pest])],
    });
    const result = await ibBookingProposal('cust-1', pest.name, undefined);
    expect(result.error).toMatch(/whether their dues cover this visit is unknown/);
  });

  test('the same plan service for a per-visit customer carries the catalog default, and a member\'s stated price still stands', async () => {
    const foam = {
      id: 'svc-foam', name: 'Recurring Termite Foam Service', short_name: null, service_key: 'foam_recurring',
      price_range_min: '146.00', base_price: '164.00', category: 'termite', billing_type: 'recurring',
    };
    let insertChain = wirePriced({ rows: [foam] });
    let result = await book({ service_type: foam.name, _booking_price: 146, _booking_service_id: 'svc-foam' });
    expect(result.success).toBe(true);
    expect(insertChain.insert.mock.calls[0][0]).toMatchObject({ estimated_price: 146, create_invoice_on_complete: true });
    jest.clearAllMocks();
    insertChain = wirePriced({ customer: { ...PER_VISIT, ...MEMBER_BILLING }, rows: [foam] });
    result = await book({ service_type: foam.name, price: 200, _booking_price: 200, _booking_service_id: 'svc-foam' });
    expect(result.success).toBe(true);
    expect(insertChain.insert.mock.calls[0][0]).toMatchObject({ estimated_price: 200, create_invoice_on_complete: true });
  });

  test('a stated price wins over the catalog price', async () => {
    const insertChain = wirePriced({ rows: [ONE_TIME_PEST] });
    const result = await book({ price: 180, _booking_price: 180, _booking_service_id: 'svc-otp' });
    expect(result.success).toBe(true);
    expect(insertChain.insert.mock.calls[0][0]).toMatchObject({ estimated_price: 180, primary_line_price: 180, service_id: 'svc-otp' });
  });

  test('the proposal of a STATED price carries the catalog price beside it only when the two differ (card text; owner 2026-10-06)', async () => {
    const wireProposal = () => wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue(PER_VISIT) })],
      services: [catalog([ONE_TIME_PEST]), catalog([ONE_TIME_PEST])],
      scheduled_services: [chain()],
    });
    wireProposal();
    let result = await ibBookingProposal('cust-1', 'One-Time Pest Control Service', 180);
    expect(result).toMatchObject({ price: 180, source: 'stated', catalogPrice: 250 });
    wireProposal();
    result = await ibBookingProposal('cust-1', 'One-Time Pest Control Service', 250);
    expect(result).toMatchObject({ price: 250, source: 'stated', catalogPrice: null });
    wireProposal();
    result = await ibBookingProposal('cust-1', 'One-Time Pest Control Service', undefined);
    expect(result).toMatchObject({ price: 250, source: 'catalog', catalogPrice: null });
  });

  test('a stated price books a service the catalog has no price for — the case that used to be refused', async () => {
    const insertChain = wirePriced({ rows: [BORA_CARE] });
    const result = await book({ service_type: 'Bora-Care Wood Treatment Service', price: 1200, _booking_price: 1200, _booking_service_id: 'svc-bc' });
    expect(result.success).toBe(true);
    expect(insertChain.insert.mock.calls[0][0]).toMatchObject({ estimated_price: 1200, create_invoice_on_complete: true, service_id: 'svc-bc' });
  });

  describe('a member\'s one-off carries the WaveGuard member discount (owner 2026-09-27: "members or recurring customers get 15% off")', () => {
    const MEMBER = { ...PER_VISIT, ...MEMBER_BILLING, waveguard_tier: 'Gold', active: true };
    const GENERIC = {
      id: 'disc-member', discount_key: 'waveguard_member', name: 'WaveGuard Member Discount', discount_type: 'percentage',
      amount: '15.00', requires_waveguard_tier: 'Bronze', service_key_filter: null, is_active: true, show_in_invoices: true, max_discount_dollars: null,
    };
    const WDO_FREE = {
      id: 'disc-wdo', discount_key: 'waveguard_member_wdo', name: 'WaveGuard Member Discount (Termite Inspection)', discount_type: 'percentage',
      amount: '100.00', requires_waveguard_tier: 'Bronze', service_key_filter: 'wdo_inspection', is_active: true, show_in_invoices: true, max_discount_dollars: null,
    };
    // Preflight + locked reads: the member-row list, then the builder's own
    // load of the picked row (resolveLineDiscount → loadInvoiceDiscount).
    const listing = (rows) => chain({ orderBy: jest.fn().mockReturnThis(), select: jest.fn().mockResolvedValue(rows) });
    const discountsQueue = (listed, picked) => [
      listing(listed), chain({ first: jest.fn().mockResolvedValue(picked) }),
      listing(listed), chain({ first: jest.fn().mockResolvedValue(picked) }),
    ];
    const LINE_DISCOUNT_COLS = {
      line_discount_id: {}, line_discount_name: {}, line_discount_type: {}, line_discount_amount: {}, line_discount_dollars: {},
    };
    let memberListing;
    const wireMember = ({ rows, listed, picked, customer = MEMBER }) => {
      const insertChain = chain();
      insertChain.returning.mockImplementation(async () => [{ id: 'appt-1', ...insertChain.insert.mock.calls[0][0] }]);
      const discounts = discountsQueue(listed, picked);
      [memberListing] = discounts;
      wireDb({
        customers: [chain({ first: jest.fn().mockResolvedValue(customer) }), chain({ first: jest.fn().mockResolvedValue(customer) })],
        services: [catalog(rows), catalog(rows)],
        discounts,
        // probe, the stamp helper's column read, then the insert
        scheduled_services: [chain(), chain({ columnInfo: jest.fn().mockResolvedValue(LINE_DISCOUNT_COLS) }), insertChain],
      });
      return insertChain;
    };

    test('15% off the catalog price, stamped as the line discount the Schedule create writes', async () => {
      const insertChain = wireMember({ rows: [ONE_TIME_PEST], listed: [GENERIC], picked: GENERIC });
      const result = await book({
        _booking_price: 212.5, _booking_service_id: 'svc-otp',
        _booking_list_price: 250, _booking_discount_id: 'disc-member', _booking_discount_name: 'WaveGuard Member Discount',
        _booking_discount_type: 'percentage', _booking_discount_amount: 15,
      });
      expect(result).toMatchObject({ success: true, price: 212.5 });
      expect(insertChain.insert.mock.calls[0][0]).toMatchObject({
        estimated_price: 212.5,
        primary_line_price: 250,
        create_invoice_on_complete: true,
        line_discount_id: 'disc-member',
        line_discount_name: 'WaveGuard Member Discount',
        line_discount_type: 'percentage',
        line_discount_amount: 15,
        line_discount_dollars: 37.5,
      });
      // Only the catalog's member rows, by stable key — an unrelated Bronze
      // promotion can never pose as the member discount.
      expect(memberListing.whereIn).toHaveBeenCalledWith('discount_key', ['waveguard_member']);
    });

    test('a discount that was never pinned is refused even when the net price still matches (Codex r2 on #5093, P1)', async () => {
      // The card's pins previously carried ONLY the net _booking_price and
      // _booking_service_id — no discount identity at all. A booking whose
      // net price happens to still match (the discount actually applies,
      // 15% off $250 = $212.50) must still refuse: the operator never
      // approved a discount they were never shown, and a re-typed percent
      // or a swapped preset that happens to net the same dollars must
      // refuse the same way, which this same missing-pin shape stands in for.
      wireDb({
        customers: [chain({ first: jest.fn().mockResolvedValue(MEMBER) })],
        services: [catalog([ONE_TIME_PEST])],
        discounts: [listing([GENERIC]), chain({ first: jest.fn().mockResolvedValue(GENERIC) })],
      });
      const result = await book({ _booking_price: 212.5, _booking_service_id: 'svc-otp' });
      expect(result).toMatchObject({ preview_changed: true });
      expect(result.error).toMatch(/price or catalog service changed since the card was shown/);
      expect(db.transaction).not.toHaveBeenCalled();
    });

    test('a discount pin that names a different row than what now resolves is refused (Codex r2 on #5093, P1)', async () => {
      wireDb({
        customers: [chain({ first: jest.fn().mockResolvedValue(MEMBER) })],
        services: [catalog([ONE_TIME_PEST])],
        discounts: [listing([GENERIC]), chain({ first: jest.fn().mockResolvedValue(GENERIC) })],
      });
      const result = await book({
        _booking_price: 212.5, _booking_service_id: 'svc-otp',
        _booking_list_price: 250, _booking_discount_id: 'disc-a-different-row', _booking_discount_type: 'percentage', _booking_discount_amount: 15,
      });
      expect(result).toMatchObject({ preview_changed: true });
      expect(result.error).toMatch(/price or catalog service changed since the card was shown/);
      expect(db.transaction).not.toHaveBeenCalled();
    });

    test('a discount RENAMED since the card was shown is refused even though the id/type/amount all still match (Codex r3 on #5093, P2)', async () => {
      // Same row (disc-member), same type/amount — only the NAME drifted
      // (an admin edited the preset's display name in the discounts admin
      // between the card and the confirm). id/type/amount alone would let
      // this straight through: the card showed "WaveGuard Member Discount"
      // but the visit would stamp line_discount_name from the row AS IT
      // RESOLVES NOW — a disclosure drift the net-price/id match hides.
      const RENAMED = { ...GENERIC, name: 'Loyalty Member Perk (renamed)' };
      wireDb({
        customers: [chain({ first: jest.fn().mockResolvedValue(MEMBER) })],
        services: [catalog([ONE_TIME_PEST])],
        discounts: [listing([RENAMED]), chain({ first: jest.fn().mockResolvedValue(RENAMED) })],
      });
      const result = await book({
        _booking_price: 212.5, _booking_service_id: 'svc-otp',
        _booking_list_price: 250, _booking_discount_id: 'disc-member', _booking_discount_name: 'WaveGuard Member Discount',
        _booking_discount_type: 'percentage', _booking_discount_amount: 15,
      });
      expect(result).toMatchObject({ preview_changed: true });
      expect(result.error).toMatch(/price or catalog service changed since the card was shown/);
      expect(db.transaction).not.toHaveBeenCalled();
    });

    test('a WDO inspection books at the table price for the home, with no automatic member discount — it bills from the project fee, which never reads the visit price (owner 2026-09-27, 2026-11-27)', async () => {
      const { strictCacheOnlyPropertyLookup } = require('../services/service-report/start-offer-lookup');
      const wdo = { ...ONE_TIME_PEST, id: 'svc-wdo', name: 'WDO Inspection Service', service_key: 'wdo_inspection', base_price: '250.00', category: 'termite' };
      const atHome = { ...MEMBER, address_line1: '100 Example Ln', city: 'Bradenton', state: 'FL', zip: '34201' };
      const wire = (extra = {}) => wireDb({
        customers: [chain({ first: jest.fn().mockResolvedValue(atHome) })],
        services: [catalog([wdo])],
        discounts: [listing([WDO_FREE, GENERIC])],
        scheduled_services: [chain()],
        ...extra,
      });
      // The customer's own home (no active property read, no saved primary property): its cached record is a 2,600 sq ft
      // wood frame home.
      wire({ customer_properties: [chain(), chain()] });
      strictCacheOnlyPropertyLookup.mockClear();
      strictCacheOnlyPropertyLookup.mockResolvedValueOnce({
        enriched: { homeSqFt: 2600, constructionMaterial: 'WOOD_FRAME', fieldEvidence: { constructionMaterial: [{ sourceType: 'county', value: 'WOOD_FRAME' }] } },
      });
      expect(await ibBookingProposal('cust-1', 'WDO Inspection Service', undefined))
        .toMatchObject({ price: 200, source: 'wdo_table', discountId: null, priceBasis: '2,600 sq ft, wood frame', priceNote: null });
      expect(strictCacheOnlyPropertyLookup).toHaveBeenCalledTimes(1);
      expect(strictCacheOnlyPropertyLookup).toHaveBeenCalledWith(expect.stringContaining('100 Example Ln'));
      // No table price for the home (here its property read fails): the catalog price, still with no member discount.
      wire();
      expect(await ibBookingProposal('cust-1', 'WDO Inspection Service', undefined))
        .toMatchObject({ price: 250, source: 'catalog', discountId: null, priceBasis: null });
      // A stated price wins over the table.
      wireDb({ customers: [chain({ first: jest.fn().mockResolvedValue(atHome) })], services: [catalog([wdo]), catalog([wdo])], scheduled_services: [chain()] });
      expect(await ibBookingProposal('cust-1', 'WDO Inspection Service', 300)).toMatchObject({ price: 300, source: 'stated', discountId: null });
      expect(strictCacheOnlyPropertyLookup).toHaveBeenCalledTimes(1);
    });

    test('a WDO table price is read once, before the booking transaction: the locked pass keeps it only for the same home and reads no property record', async () => {
      const { strictCacheOnlyPropertyLookup } = require('../services/service-report/start-offer-lookup');
      const { _ibBookingPricing: ibBookingPricing } = require('../services/intelligence-bar/tools');
      const wdo = { ...ONE_TIME_PEST, id: 'svc-wdo', name: 'WDO Inspection Service', service_key: 'wdo_inspection', base_price: '250.00', category: 'termite' };
      const atHome = { ...MEMBER, address_line1: '100 Example Ln', city: 'Bradenton', state: 'FL', zip: '34201' };
      strictCacheOnlyPropertyLookup.mockClear();
      // No home size on record: the first size step, $150.
      strictCacheOnlyPropertyLookup.mockResolvedValueOnce({ enriched: {} });
      // The customer's own home (no active property read, no saved primary property) for the unlocked pass and both
      // locked passes.
      wireDb({ services: [catalog([wdo]), catalog([wdo]), catalog([wdo])], customer_properties: Array.from({ length: 6 }, () => chain()), scheduled_services: [chain()] });
      const before = await ibBookingPricing({ customer: atHome, serviceType: 'WDO Inspection Service' });
      expect(before).toMatchObject({ price: 150, source: 'wdo_table' });
      const trx = jest.fn((table) => db(table));
      const locked = await ibBookingPricing({ customer: atHome, serviceType: 'WDO Inspection Service', wdoTable: before.wdoTable, conn: trx });
      expect(locked).toMatchObject({ price: 150, source: 'wdo_table', wdoTable: before.wdoTable });
      // The customer's address changed after the read: another home, so the locked pass refuses (pre-push audit P0).
      await expect(ibBookingPricing({ customer: { ...atHome, address_line1: '300 Other St' }, serviceType: 'WDO Inspection Service', wdoTable: before.wdoTable, conn: trx }))
        .rejects.toMatchObject({ bookingPropertyChanged: true });
      // Neither locked pass read the property record.
      expect(strictCacheOnlyPropertyLookup).toHaveBeenCalledTimes(1);
      // A locked pass handed no table price refuses to read one inside the transaction.
      wireDb({ services: [catalog([wdo])], scheduled_services: [chain()] });
      await expect(ibBookingPricing({ customer: MEMBER, serviceType: 'WDO Inspection Service', conn: trx }))
        .rejects.toThrow(/read before the booking transaction opens/);
      expect(strictCacheOnlyPropertyLookup).toHaveBeenCalledTimes(1);
    });

    test('a recurring customer with no tier or rate qualifies through live recurring coverage (the "or recurring customers" half)', async () => {
      const recurringOnly = {
        ...PER_VISIT, billing_mode: 'per_application', per_application_fee: 95, waveguard_tier: null, monthly_rate: 0, active: true,
      };
      const insertChain = chain();
      insertChain.returning.mockImplementation(async () => [{ id: 'appt-1', ...insertChain.insert.mock.calls[0][0] }]);
      // Live recurring coverage through the canonical ownership loader
      // (Codex round 5, P1) — the loader's OWN terminal-status/callback/
      // one-time-source exclusions are proven in its own module's tests and
      // in intelligence-bar-recurring-coverage-canonical.test.js; this test
      // only proves the IB wiring reaches it and honors a non-empty result.
      loadLiveRecurringObligationRows.mockResolvedValue([{ id: 'rec-visit' }]);
      const evidenceLock = chain({ orderBy: jest.fn().mockReturnThis(), select: jest.fn().mockResolvedValue([{ id: 'rec-visit' }]) });
      wireDb({
        customers: [chain({ first: jest.fn().mockResolvedValue(recurringOnly) }), chain({ first: jest.fn().mockResolvedValue(recurringOnly) })],
        services: [catalog([ONE_TIME_PEST]), catalog([ONE_TIME_PEST])],
        discounts: discountsQueue([GENERIC], GENERIC),
        // the occupancy probe, the locked pass's share-lock re-read of the
        // evidence rows, the stamp helper's column read, then the insert
        scheduled_services: [chain(), evidenceLock, chain({ columnInfo: jest.fn().mockResolvedValue(LINE_DISCOUNT_COLS) }), insertChain],
      });
      const result = await book({
        _booking_price: 212.5, _booking_service_id: 'svc-otp',
        _booking_list_price: 250, _booking_discount_id: 'disc-member', _booking_discount_name: 'WaveGuard Member Discount',
        _booking_discount_type: 'percentage', _booking_discount_amount: 15,
      });
      expect(result).toMatchObject({ success: true, price: 212.5 });
      expect(insertChain.insert.mock.calls[0][0]).toMatchObject({ estimated_price: 212.5, line_discount_id: 'disc-member' });
      // Reached the canonical loader for this exact customer.
      expect(loadLiveRecurringObligationRows).toHaveBeenCalledWith(expect.anything(), 'cust-1');
      expect(evidenceLock.forShare).toHaveBeenCalled();
      // The series writers' own lock order, so the two paths never deadlock.
      expect(evidenceLock.orderBy).toHaveBeenCalledWith(['scheduled_date', 'window_start', 'id']);
    });

    test('a series cancel that ends the only qualifying row before commit refuses the discounted booking (Codex r10)', async () => {
      const recurringOnly = {
        ...PER_VISIT, billing_mode: 'per_application', per_application_fee: 95, waveguard_tier: null, monthly_rate: 0, active: true,
      };
      loadLiveRecurringObligationRows.mockResolvedValue([{ id: 'rec-visit' }]);
      wireDb({
        customers: [chain({ first: jest.fn().mockResolvedValue(recurringOnly) }), chain({ first: jest.fn().mockResolvedValue(recurringOnly) })],
        services: [catalog([ONE_TIME_PEST]), catalog([ONE_TIME_PEST])],
        discounts: discountsQueue([GENERIC], GENERIC),
        // The share-locked re-read finds the row already cancelled.
        scheduled_services: [chain(), chain({ orderBy: jest.fn().mockReturnThis(), select: jest.fn().mockResolvedValue([]) }), chain()],
      });
      const result = await book({
        _booking_price: 212.5, _booking_service_id: 'svc-otp',
        _booking_list_price: 250, _booking_discount_id: 'disc-member', _booking_discount_name: 'WaveGuard Member Discount',
        _booking_discount_type: 'percentage', _booking_discount_amount: 15,
      });
      expect(result).toMatchObject({ preview_changed: true });
    });

    test('the locked recheck never refreshes the exclusion catalog on the global pool — it holds a transaction connection already', async () => {
      wireMember({ rows: [ONE_TIME_PEST], listed: [GENERIC], picked: GENERIC });
      // Expire the catalog TTL the moment the booking transaction opens.
      const realNow = Date.now;
      const openTrx = db.transaction;
      let primesInTrx = 0;
      db.transaction = jest.fn(async (fn) => {
        const offset = 10 * 60 * 1000;
        const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
        const before = db.raw.mock.calls.filter(([sql]) => /engine_keys/.test(String(sql))).length;
        try {
          return await openTrx(fn);
        } finally {
          primesInTrx = db.raw.mock.calls.filter(([sql]) => /engine_keys/.test(String(sql))).length - before;
          nowSpy.mockRestore();
        }
      });
      const result = await book({
        _booking_price: 212.5, _booking_service_id: 'svc-otp',
        _booking_list_price: 250, _booking_discount_id: 'disc-member', _booking_discount_name: 'WaveGuard Member Discount',
        _booking_discount_type: 'percentage', _booking_discount_amount: 15,
      });
      expect(result).toMatchObject({ success: true, price: 212.5 });
      expect(primesInTrx).toBe(0);
    });

    test('a member outside the dues lane booking one extra visit of a plan service gets the member discount — the visit is a one-off', async () => {
      // pest_general_quarterly (NOT foam_recurring — that key is percent-
      // discount EXCLUDED, Codex r2 on #5093 finding 6; this test is about
      // the one-off/dues-lane distinction, not the exclusion policy).
      const plan = {
        id: 'svc-plan', name: 'Recurring Pest Control Service', short_name: null, service_key: 'pest_general_quarterly',
        price_range_min: '146.00', base_price: '164.00', category: 'pest', billing_type: 'recurring',
      };
      const perAppMember = { ...PER_VISIT, billing_mode: 'per_application', per_application_fee: 95, waveguard_tier: 'Gold', active: true };
      const insertChain = wireMember({ rows: [plan], listed: [GENERIC], picked: GENERIC, customer: perAppMember });
      const result = await book({
        service_type: plan.name, _booking_price: 124.1, _booking_service_id: 'svc-plan',
        _booking_list_price: 146, _booking_discount_id: 'disc-member', _booking_discount_name: 'WaveGuard Member Discount',
        _booking_discount_type: 'percentage', _booking_discount_amount: 15,
      });
      expect(result.success).toBe(true);
      expect(insertChain.insert.mock.calls[0][0]).toMatchObject({ estimated_price: 124.1, primary_line_price: 146, line_discount_id: 'disc-member' });
    });

    // The exclusion above must not swallow a legitimately excluded service's
    // OWN booking when no member discount was ever in play — foam_recurring
    // still books at its plain catalog price for a member, just with no
    // automatic 15%.
    test('foam_recurring (percent-discount excluded) books at the plain catalog price for a member — no automatic discount', async () => {
      const foam = {
        id: 'svc-foam', name: 'Recurring Termite Foam Service', short_name: null, service_key: 'foam_recurring',
        price_range_min: '146.00', base_price: '164.00', category: 'termite', billing_type: 'recurring',
      };
      const perAppMember = { ...PER_VISIT, billing_mode: 'per_application', per_application_fee: 95, waveguard_tier: 'Gold', active: true };
      const insertChain = chain();
      insertChain.returning.mockImplementation(async () => [{ id: 'appt-1', ...insertChain.insert.mock.calls[0][0] }]);
      wireDb({
        customers: [chain({ first: jest.fn().mockResolvedValue(perAppMember) }), chain({ first: jest.fn().mockResolvedValue(perAppMember) })],
        services: [catalog([foam]), catalog([foam])],
        discounts: [listing([GENERIC]), listing([GENERIC])],
        // probe, then the insert — no live coverage (default mock: []).
        scheduled_services: [chain(), insertChain],
      });
      const result = await book({ service_type: foam.name, _booking_price: 146, _booking_service_id: 'svc-foam' });
      expect(result.success).toBe(true);
      const payload = insertChain.insert.mock.calls[0][0];
      expect(payload).toMatchObject({ estimated_price: 146, primary_line_price: 146 });
      expect(payload).not.toHaveProperty('line_discount_id');
    });

    test('a stated price is the operator\'s own number: no member discount is looked up or applied', async () => {
      const insertChain = wirePriced({ customer: MEMBER, rows: [ONE_TIME_PEST] });
      const result = await book({ price: 180, _booking_price: 180, _booking_service_id: 'svc-otp' });
      expect(result.success).toBe(true);
      const payload = insertChain.insert.mock.calls[0][0];
      expect(payload).toMatchObject({ estimated_price: 180 });
      expect(payload).not.toHaveProperty('line_discount_id');
    });

    test('a non-member gets the list price — the member rows fail the discount engine\'s own eligibility', async () => {
      const insertChain = chain();
      insertChain.returning.mockImplementation(async () => [{ id: 'appt-1', ...insertChain.insert.mock.calls[0][0] }]);
      wireDb({
        customers: [chain({ first: jest.fn().mockResolvedValue(PER_VISIT) }), chain({ first: jest.fn().mockResolvedValue(PER_VISIT) })],
        services: [catalog([ONE_TIME_PEST]), catalog([ONE_TIME_PEST])],
        discounts: [listing([GENERIC]), listing([GENERIC])],
        // probe, then the insert — no live coverage (default mock: []).
        scheduled_services: [chain(), insertChain],
      });
      const result = await book({ _booking_price: 250, _booking_service_id: 'svc-otp' });
      expect(result.success).toBe(true);
      const payload = insertChain.insert.mock.calls[0][0];
      expect(payload).toMatchObject({ estimated_price: 250 });
      expect(payload).not.toHaveProperty('line_discount_id');
    });

    // The two guards below are exercised through ibBookingProposal directly
    // (the proposal-time twin executeTool's create_appointment calls to
    // build the card) — same ibBookingPricing/memberOneOffDiscount code
    // path, without the transaction/insert plumbing that isn't relevant to
    // either guard.
    test('a churned customer (active: false) with a stale future recurring row does NOT get the member discount (Codex r2 on #5093, P1)', async () => {
      const churned = {
        ...PER_VISIT, billing_mode: 'per_application', per_application_fee: 95, waveguard_tier: null, monthly_rate: 0, active: false,
      };
      wireDb({
        customers: [chain({ first: jest.fn().mockResolvedValue(churned) })],
        services: [catalog([ONE_TIME_PEST])],
        discounts: [listing([GENERIC])],
        // A LIVE future recurring row IS present — the active guard must
        // short-circuit BEFORE this table is ever read, or the old bug (no
        // active check on the recurring-coverage evidence) wrongly
        // qualifies a churned account off its stale row.
        scheduled_services: [chain({ first: jest.fn().mockResolvedValue({ id: 'rec-visit' }) })],
      });
      const result = await ibBookingProposal('cust-1', ONE_TIME_PEST.name, undefined);
      expect(result).toMatchObject({ price: 250, discountId: null });
    });

    test('an inactive customer with a retained tier does NOT get the member discount', async () => {
      const retained = { ...MEMBER, active: false };
      wireDb({
        customers: [chain({ first: jest.fn().mockResolvedValue(retained) })],
        services: [catalog([ONE_TIME_PEST])],
        discounts: [listing([GENERIC])],
        scheduled_services: [chain({ first: jest.fn().mockResolvedValue({ id: 'rec-visit' }) })],
      });
      const result = await ibBookingProposal('cust-1', ONE_TIME_PEST.name, undefined);
      expect(result).toMatchObject({ price: 250, discountId: null });
    });

    test('an excluded service (bed bug) never gets the automatic 15% — the generic member row carries no service filter (Codex r2 on #5093, P1)', async () => {
      const BED_BUG = {
        id: 'svc-bb', name: 'Bed Bug Treatment Service', short_name: null, service_key: 'bed_bug', base_price: '200.00', category: 'pest',
      };
      wireDb({
        customers: [chain({ first: jest.fn().mockResolvedValue(MEMBER) })],
        services: [catalog([BED_BUG])],
        discounts: [listing([GENERIC])],
        // The exclusion skip means neither pass finds an eligible row, so
        // the recurring-coverage fallback still runs once — wired with no
        // live row (irrelevant either way: the exclusion applies before
        // eligibility is checked, on both the membership and recurring pass).
        scheduled_services: [chain()],
      });
      const result = await ibBookingProposal('cust-1', 'Bed Bug Treatment Service', undefined);
      expect(result).toMatchObject({ price: 200, discountId: null });
    });
  });

  // The mosquito ladder's OWN "or recurring customers" floor (Codex r2 on
  // #5093, P1) — a tierless customer whose ONLY qualifying evidence is live
  // recurring coverage never reaches memberOneOffDiscount above (mosquito's
  // catalogDefault is `undefined`, so it never becomes a line discount), so
  // this wiring is separate from the describe block above.
  test('a tierless customer with live recurring coverage books the one-time mosquito line at the member ladder rate, not the flat nonmember rate', async () => {
    const MOSQUITO = {
      id: 'svc-mq', name: 'One-Time Mosquito Control Service', short_name: null,
      service_key: 'mosquito_one_time', base_price: '199.00', category: 'mosquito',
    };
    const recurringOnly = {
      id: 'cust-1', first_name: 'Ada', last_name: 'L', billing_mode: 'per_application', per_application_fee: 95,
      waveguard_tier: null, monthly_rate: 0, active: true, lot_sqft: 12000,
    };
    loadLiveRecurringObligationRows.mockResolvedValue([{ id: 'rec-visit' }]);
    wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue(recurringOnly) })],
      services: [chain({ select: jest.fn().mockResolvedValue([MOSQUITO]) })],
    });
    const { priceOneTimeMosquito } = require('../services/pricing-engine');
    const memberExpected = priceOneTimeMosquito({ lotSqFt: 12000 }, { isRecurringCustomer: true, planCustomerMinimum: true }).price;
    const nonMemberExpected = priceOneTimeMosquito({ lotSqFt: 12000 }, { isRecurringCustomer: false }).price;
    expect(memberExpected).toBeLessThan(nonMemberExpected);

    const result = await ibBookingProposal('cust-1', MOSQUITO.name, undefined);
    expect(result.price).toBe(memberExpected);
  });

  test('the one-time mosquito default comes from the Schedule screen\'s lot ladder, not the flat catalog price', async () => {
    const mosquito = {
      id: 'svc-mq', name: 'One-Time Mosquito Control Service', short_name: null,
      service_key: 'mosquito_one_time', base_price: '199.00', category: 'mosquito',
    };
    const customer = { ...PER_VISIT, lot_sqft: 43560 };
    const expected = (await require('../routes/admin-schedule').buildAppointmentPricing({
      serviceRecord: mosquito, serviceType: mosquito.name, serviceId: mosquito.id, customer,
    })).finalPrice;
    expect(expected).toBeGreaterThan(0);
    expect(expected).not.toBe(199);
    // A non-member mosquito booking now ALSO checks live recurring coverage
    // (Codex r2 on #5093, P1 — the ladder's own "or recurring customers"
    // floor), on both the preflight and the locked pass; wired with no live
    // row so this stays the plain non-member ladder price under test.
    const insertChain = chain();
    insertChain.returning.mockImplementation(async () => [{ id: 'appt-1', ...insertChain.insert.mock.calls[0][0] }]);
    wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue(customer) }), chain({ first: jest.fn().mockResolvedValue(customer) })],
      services: [catalog([mosquito]), catalog([mosquito])],
      // probe, then the insert — no live coverage (default mock: []).
      scheduled_services: [chain(), insertChain],
    });
    const result = await book({ service_type: mosquito.name, _booking_price: expected, _booking_service_id: 'svc-mq' });
    expect(result.success).toBe(true);
    expect(insertChain.insert.mock.calls[0][0].estimated_price).toBe(expected);
  });

  test('a price that differs from the one the card showed is refused before any lock or write', async () => {
    wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue(PER_VISIT) })],
      services: [catalog([ONE_TIME_PEST])],
    });
    const result = await book({ _booking_price: 200, _booking_service_id: 'svc-otp' });
    expect(result).toMatchObject({ preview_changed: true });
    expect(result.error).toMatch(/price or catalog service changed since the card was shown/);
    expect(db.transaction).not.toHaveBeenCalled();
  });

  test('a priced booking with no card pin is refused — no card ever showed that price', async () => {
    wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue(PER_VISIT) })],
      services: [catalog([ONE_TIME_PEST])],
    });
    const result = await book();
    expect(result).toMatchObject({ preview_changed: true });
    expect(db.transaction).not.toHaveBeenCalled();
  });

  test('a catalog price that changes under the lock is refused, and nothing is inserted', async () => {
    const insertChain = wirePriced({ rows: [ONE_TIME_PEST], lockedRows: [{ ...ONE_TIME_PEST, base_price: '275.00' }] });
    const result = await book({ _booking_price: 250, _booking_service_id: 'svc-otp' });
    expect(result).toMatchObject({ preview_changed: true });
    expect(result.error).toMatch(/price or catalog service changed since the card was shown/);
    expect(insertChain.insert).not.toHaveBeenCalled();
    expect(AppointmentReminders.registerAppointment).not.toHaveBeenCalled();
  });

  test('a free visit type never carries a price: a stated one is refused', async () => {
    wireDb({ customers: [chain({ first: jest.fn().mockResolvedValue(PER_VISIT) })] });
    const result = await book({ service_type: 'Pest Control Re-Service', price: 99 });
    expect(result.error).toMatch(/free visit type/);
    expect(db.transaction).not.toHaveBeenCalled();
  });

  test('a stated price needs a real catalog service — an invented service type is refused, nothing written', async () => {
    wireDb({ customers: [chain({ first: jest.fn().mockResolvedValue(PER_VISIT) })], services: [catalog([ONE_TIME_PEST])] });
    const result = await book({ service_type: 'Spider web sweep', price: 150, _booking_price: 150, _booking_service_id: null });
    expect(result.error).toMatch(/is not a catalog service/);
    expect(db.transaction).not.toHaveBeenCalled();
  });

  test('a catalog row only matches the service the operator named — no partial match prices a different service', async () => {
    wireDb({ customers: [chain({ first: jest.fn().mockResolvedValue(PER_VISIT) })], services: [catalog([ONE_TIME_PEST])] });
    const result = await book({ service_type: 'Pest Control' });
    expect(result.error).toMatch(/This visit needs a price/);
    expect(db.transaction).not.toHaveBeenCalled();
  });

  describe('a close or colloquial service name resolves to ONE catalog service', () => {
    const SLAB = {
      id: 'svc-slab', name: 'Slab Pre-Treat Termite Service', short_name: 'Slab Pre-Treat', service_key: 'termite_slab_pretreat',
      base_price: '500.00', price_range_min: '300.00', category: 'termite',
    };
    const TERMITE_PRETREAT = {
      id: 'svc-tpt', name: 'Termite Pretreatment Service', short_name: 'Pre-Treat', service_key: 'termite_pretreatment',
      base_price: '600.00', price_range_min: '350.00', category: 'termite',
    };
    const QUARTERLY_PEST = {
      id: 'svc-qp', name: 'Quarterly Pest Control Service', short_name: null, service_key: 'pest_quarterly', base_price: '120.00', category: 'pest', billing_type: 'recurring',
    };
    const rows = [SLAB, TERMITE_PRETREAT, ONE_TIME_PEST, QUARTERLY_PEST];

    test('"a pre-slab termite treatment" with a stated price books the slab service at that price, stored under the catalog name', async () => {
      const insertChain = wirePriced({ rows });
      const result = await book({ service_type: 'a pre-slab termite treatment', price: 125, _booking_price: 125, _booking_service_id: 'svc-slab' });
      expect(result).toMatchObject({ success: true, price: 125 });
      expect(insertChain.insert.mock.calls[0][0]).toMatchObject({
        service_type: 'Slab Pre-Treat Termite Service', service_id: 'svc-slab', estimated_price: 125, primary_line_price: 125, create_invoice_on_complete: true,
      });
    });

    test('the proposal prices the resolved service, names it for the card, and shows the catalog price beside the stated one', async () => {
      wireDb({ customers: [chain({ first: jest.fn().mockResolvedValue(PER_VISIT) })], services: [catalog(rows), catalog(rows)] });
      const proposal = await ibBookingProposal('cust-1', 'a pre-slab termite treatment', 125);
      expect(proposal).toMatchObject({
        price: 125, source: 'stated', catalogPrice: 300, serviceId: 'svc-slab', serviceName: 'Slab Pre-Treat Termite Service', bookedServiceType: 'Slab Pre-Treat Termite Service',
      });
    });

    test('an exact name is untouched: the booked service type stays as given', async () => {
      wireDb({ customers: [chain({ first: jest.fn().mockResolvedValue(PER_VISIT) })], services: [catalog(rows)] });
      const proposal = await ibBookingProposal('cust-1', 'One-Time Pest Control Service', undefined);
      expect(proposal).toMatchObject({ serviceId: 'svc-otp', bookedServiceType: 'One-Time Pest Control Service' });
    });

    describe('a close phrase for an always-free visit type books that free visit, in the proposal and at commit', () => {
      const TRAP_FOLLOW_UP = {
        id: 'svc-tfu', name: 'Rodent Trapping Follow-Up Visit', short_name: 'Trap Follow-Up', service_key: 'rodent_trapping_followup',
        base_price: '95.00', category: 'rodent',
      };

      test('the proposal pins no price and names the catalog service', async () => {
        wireDb({ customers: [chain({ first: jest.fn().mockResolvedValue(PER_VISIT) })], services: [catalog([TRAP_FOLLOW_UP, ...rows])] });
        const proposal = await ibBookingProposal('cust-1', 'trap follow', undefined);
        expect(proposal).toMatchObject({
          price: null, source: null, serviceId: 'svc-tfu', serviceName: 'Rodent Trapping Follow-Up Visit', bookedServiceType: 'Rodent Trapping Follow-Up Visit',
        });
      });

      test('Confirm commits it unpriced under the catalog name (preflight and locked pass agree)', async () => {
        const insertChain = wirePriced({ rows: [TRAP_FOLLOW_UP, ...rows] });
        const result = await book({ service_type: 'trap follow', _booking_price: null, _booking_service_id: 'svc-tfu' });
        expect(result.success).toBe(true);
        const inserted = insertChain.insert.mock.calls[0][0];
        expect(inserted).toMatchObject({ service_type: 'Rodent Trapping Follow-Up Visit', service_id: 'svc-tfu' });
        expect(inserted.estimated_price).toBeUndefined();
      });

      test('a stated price is refused exactly as it is for the exact name', async () => {
        wireDb({ customers: [chain({ first: jest.fn().mockResolvedValue(PER_VISIT) })], services: [catalog([TRAP_FOLLOW_UP, ...rows]), catalog([TRAP_FOLLOW_UP, ...rows])] });
        const close = await ibBookingProposal('cust-1', 'trap follow', 125);
        wireDb({ customers: [chain({ first: jest.fn().mockResolvedValue(PER_VISIT) })], services: [catalog([TRAP_FOLLOW_UP, ...rows])] });
        const exact = await ibBookingProposal('cust-1', 'Rodent Trapping Follow-Up Visit', 125);
        expect(exact.error).toMatch(/free visit type/);
        expect(close.error).toBe(exact.error);
      });
    });

    test('an exact name that carries a frequency column is matched by the exact resolver, before the close-name one', async () => {
      const BAIT = { id: 'svc-bait', name: 'Termite Bait Station System', short_name: null, service_key: 'termite_bait', base_price: '300.00', category: 'termite', frequency: 'quarterly' };
      wireDb({ customers: [chain({ first: jest.fn().mockResolvedValue(PER_VISIT) })], services: [catalog([BAIT, ...rows])] });
      const proposal = await ibBookingProposal('cust-1', 'Termite Bait Station System', undefined);
      expect(proposal).toMatchObject({ serviceId: 'svc-bait', bookedServiceType: 'Termite Bait Station System', price: 300 });
    });

    test('several close services are listed for the user to choose from, and nothing is booked', async () => {
      wireDb({ customers: [chain({ first: jest.fn().mockResolvedValue(PER_VISIT) })], services: [catalog(rows)] });
      const result = await book({ service_type: 'pest control service', price: 90 });
      expect(result.error).toMatch(/names several catalog services \(.*One-Time Pest Control Service.*Quarterly Pest Control Service.*\)/);
      expect(db.transaction).not.toHaveBeenCalled();
    });

    test('a retired-for-sale service named loosely is still refused for a customer not on that plan', async () => {
      const RETIRED = {
        id: 'svc-qts', name: 'Quarterly Tree & Shrub Care Service', short_name: null, service_key: 'tree_shrub_quarterly', base_price: '90.00', category: 'tree_shrub', billing_type: 'recurring',
      };
      wireDb({
        customers: [chain({ first: jest.fn().mockResolvedValue(PER_VISIT) })],
        services: [catalog([RETIRED, ...rows]), catalog([RETIRED])],
        scheduled_services: [chain()],
      });
      const result = await book({ service_type: 'quarterly tree and shrub care', price: 90, _booking_price: 90, _booking_service_id: 'svc-qts' });
      expect(result.error).toMatch(/Quarterly Tree & Shrub Care Service is retired for new sales/);
      expect(db.transaction).not.toHaveBeenCalled();
    });
  });
});

describe('reschedule_appointment', () => {
  const baseAppt = {
    id: 'svc-1',
    customer_id: 'cust-1',
    status: 'confirmed',
    scheduled_date: '2026-07-01',
    window_start: '09:00:00',
    window_end: '10:00:00',
    notes: null,
    service_type: 'Pest Control',
  };

  test('refuses terminal statuses', async () => {
    for (const status of ['completed', 'cancelled', 'skipped', 'no_show']) {
      wireDb({
        scheduled_services: [chain({ first: jest.fn().mockResolvedValue({ ...baseAppt, status }) })],
      });
      const result = await executeTool('reschedule_appointment', {
        appointment_id: 'svc-1', new_date: '2099-01-15',
      });
      expect(result.error).toBe(`Cannot reschedule a ${status} appointment`);
    }
  });

  test('refuses a past target date (ET)', async () => {
    wireDb({
      scheduled_services: [chain({ first: jest.fn().mockResolvedValue(baseAppt) })],
    });
    const result = await executeTool('reschedule_appointment', {
      appointment_id: 'svc-1', new_date: '2000-01-01',
    });
    expect(result.error).toMatch(/not in the past/);
  });

  test('a package visit 1 with a live visit 2 is refused: the card cannot show visit 2 (owner ruling 2026-10-04)', async () => {
    const updateChain = chain();
    wireDb({
      scheduled_services: [chain({ first: jest.fn().mockResolvedValue(baseAppt) }), chain(), updateChain],
      customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'Lovelace' }) })],
    });
    mockHasLivePackageChild.mockResolvedValueOnce(true);
    const result = await executeTool('reschedule_appointment', {
      appointment_id: 'svc-1', new_date: '2099-01-15', new_time_window: '10:00', reason: 'customer asked',
    });
    expect(result.error).toMatch(/linked second treatment/);
    expect(updateChain.update).not.toHaveBeenCalled();
  });

  test('an off-hour reschedule names only starts the visit\'s own duration allows (6:30 PM on a 90-minute visit offers 6:00 PM only)', async () => {
    const updateChain = chain();
    wireDb({
      scheduled_services: [chain({ first: jest.fn().mockResolvedValue({ ...baseAppt, window_start: '09:00', window_end: '10:30' }) }), chain(), updateChain],
      customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'Lovelace' }) })],
    });
    const result = await executeTool('reschedule_appointment', {
      appointment_id: 'svc-1', new_date: '2099-01-15', new_time_window: '6:30 PM', reason: 'customer asked',
    });
    // 7:00–8:30 PM would end past the 8:00 PM day end, so 7:00 PM is not offered.
    expect(result).toEqual({ error: 'Visits start on the hour. Use 6:00 PM.', code: 'window_not_on_the_hour' });
    expect(updateChain.update).not.toHaveBeenCalled();
  });

  test('moves the visit, refreshes the track-token expiry, and writes an admin_ib reschedule_log row', async () => {
    const updateChain = chain();
    const logChain = chain({ insert: jest.fn().mockResolvedValue() });
    wireDb({
      scheduled_services: [
        chain({ first: jest.fn().mockResolvedValue(baseAppt) }),
        chain(), // always-on advisory probe (clean)
        updateChain,
      ],
      customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'Lovelace' }) })],
      reschedule_log: [logChain],
    });

    const result = await executeTool('reschedule_appointment', {
      appointment_id: 'svc-1', new_date: '2099-01-15', new_time_window: '10:00', reason: 'customer asked',
    });

    expect(result).toMatchObject({ success: true, new_date: '2099-01-15', old_date: '2026-07-01' });
    const payload = updateChain.update.mock.calls[0][0];
    // Start moved 09:00→10:00; the 60-min window length is preserved, so the
    // new end is 11:00 — not the stale stored 10:00 that would collapse it.
    expect(payload).toMatchObject({ scheduled_date: '2099-01-15', window_start: '10:00', window_end: '11:00' });
    expect(payload.track_token_expires_at).toMatchObject({ bindings: ['2099-01-15', '11:00'] });
    // Non-live row: no lifecycle rewind fields, no status flip.
    expect(payload).not.toHaveProperty('track_state');
    expect(payload).not.toHaveProperty('status');

    expect(logChain.insert.mock.calls[0][0]).toMatchObject({
      scheduled_service_id: 'svc-1',
      customer_id: 'cust-1',
      original_date: '2026-07-01',
      new_date: '2099-01-15',
      reason_code: 'admin',
      initiated_by: 'admin_ib',
      notes: 'customer asked',
    });

    // Non-live move: no rebooker live-move side effects fire (no history
    // queue is wired either — an unexpected insert would throw above).
    expect(clearTechCurrentJob).not.toHaveBeenCalled();
    expect(mockIoEmit).not.toHaveBeenCalled();
  });

  test('an en_route row gets the rebooker LIVE_LIFECYCLE_RESET applied AND is flipped to confirmed', async () => {
    const updateChain = chain();
    const historyChain = chain({ insert: jest.fn().mockResolvedValue() });
    wireDb({
      scheduled_services: [
        chain({ first: jest.fn().mockResolvedValue({ ...baseAppt, status: 'en_route', technician_id: 'tech-1' }) }),
        chain(), // always-on advisory probe (clean)
        updateChain,
      ],
      job_status_history: [historyChain],
      customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'L' }) })],
      reschedule_log: [chain({ insert: jest.fn().mockResolvedValue() })],
    });

    const result = await executeTool('reschedule_appointment', {
      appointment_id: 'svc-1', new_date: '2099-01-15',
    });

    expect(result.success).toBe(true);
    expect(updateChain.update.mock.calls[0][0]).toMatchObject({
      // Tracker fields rewound...
      track_state: 'scheduled',
      en_route_at: null,
      arrived_at: null,
      actual_start_time: null,
      check_in_time: null,
      track_sms_sent_at: null,
      arrival_sms_sent_at: null,
      // ...and the status is landed back on 'confirmed' in the SAME update,
      // so the moved row is never left en_route/on_site on a future date.
      status: 'confirmed',
    });

    // Rebooker-parity side effects of the live flip: history append…
    expect(historyChain.insert).toHaveBeenCalledWith(expect.objectContaining({
      job_id: 'svc-1',
      from_status: 'en_route',
      to_status: 'confirmed',
    }));
    // …tech_status release…
    expect(clearTechCurrentJob).toHaveBeenCalledWith({
      tech_id: 'tech-1',
      current_job_id: 'svc-1',
      status: 'idle',
    });
    // …and the customer tracker refresh.
    expect(mockIoEmit).toHaveBeenCalledWith('customer:job_update', expect.objectContaining({
      job_id: 'svc-1',
      status: 'confirmed',
    }));
  });

  test('a history-append failure never fails the move AND the post-commit cleanup still runs', async () => {
    // P1-3: the audit-history insert is best-effort for the (non-transactional)
    // IB mover — a failure there must NOT skip the operational cleanup
    // (tech_status release + tracker refresh), or the tech stays pinned to the
    // moved job while the tool reports success.
    const historyChain = chain({ insert: jest.fn().mockRejectedValue(new Error('history table down')) });
    wireDb({
      scheduled_services: [
        chain({ first: jest.fn().mockResolvedValue({ ...baseAppt, status: 'on_site', technician_id: 'tech-1' }) }),
        chain(), // always-on advisory probe (clean)
        chain(),
      ],
      job_status_history: [historyChain],
      customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'L' }) })],
      reschedule_log: [chain({ insert: jest.fn().mockResolvedValue() })],
    });

    const result = await executeTool('reschedule_appointment', {
      appointment_id: 'svc-1', new_date: '2099-01-15',
    });
    expect(result).toMatchObject({ success: true, new_date: '2099-01-15' });
    // Audit failure logged, but the cleanup survived it.
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('live-move history append failed'));
    expect(clearTechCurrentJob).toHaveBeenCalledWith({
      tech_id: 'tech-1', current_job_id: 'svc-1', status: 'idle',
    });
    expect(mockIoEmit).toHaveBeenCalledWith('customer:job_update', expect.objectContaining({
      job_id: 'svc-1', status: 'confirmed',
    }));
  });

  test('a today target whose window already elapsed in ET is rejected before the move', async () => {
    datetimeEt.sameDayWindowElapsed.mockReturnValueOnce(true);
    const updateChain = chain();
    wireDb({
      scheduled_services: [
        chain({ first: jest.fn().mockResolvedValue(baseAppt) }),
        updateChain,
      ],
      customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'L' }) })],
    });

    const result = await executeTool('reschedule_appointment', {
      appointment_id: 'svc-1', new_date: TODAY_ET, new_time_window: '9:00 AM',
    });

    expect(result.error).toMatch(/already passed today/);
    expect(updateChain.update).not.toHaveBeenCalled();
  });

  test('a today target with a still-future window moves normally', async () => {
    datetimeEt.sameDayWindowElapsed.mockReturnValueOnce(false);
    const updateChain = chain();
    wireDb({
      scheduled_services: [
        chain({ first: jest.fn().mockResolvedValue(baseAppt) }),
        chain(), // always-on advisory probe (clean)
        updateChain,
      ],
      customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'L' }) })],
      reschedule_log: [chain({ insert: jest.fn().mockResolvedValue() })],
    });

    const result = await executeTool('reschedule_appointment', {
      appointment_id: 'svc-1', new_date: TODAY_ET, new_time_window: '9:00 AM',
    });

    expect(result).toMatchObject({ success: true, new_date: TODAY_ET });
    expect(updateChain.update).toHaveBeenCalled();
  });

  test('a start-only move keeps the original stored window_end when no new time is given', async () => {
    // No new_time_window: window stays 09:00:00–10:00:00, so the token expiry
    // and log must use the original end, not a collapsed/derived one.
    const updateChain = chain();
    const logChain = chain({ insert: jest.fn().mockResolvedValue() });
    wireDb({
      scheduled_services: [
        chain({ first: jest.fn().mockResolvedValue(baseAppt) }),
        chain(), // always-on advisory probe (clean)
        updateChain,
      ],
      customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'L' }) })],
      reschedule_log: [logChain],
    });

    const result = await executeTool('reschedule_appointment', {
      appointment_id: 'svc-1', new_date: '2099-01-15',
    });

    expect(result.success).toBe(true);
    const payload = updateChain.update.mock.calls[0][0];
    expect(payload).toMatchObject({ window_start: '09:00:00', window_end: '10:00:00' });
    expect(payload.track_token_expires_at).toMatchObject({ bindings: ['2099-01-15', '10:00:00'] });
    expect(logChain.insert.mock.calls[0][0]).toMatchObject({ new_window: '09:00:00-10:00:00' });
  });

  test('a 23:00 start is rejected — the preserved 60-min duration would cross midnight; nothing moves', async () => {
    // baseAppt spans 09:00–10:00 (60 min): 23:30 + 60 wraps past midnight.
    // The old modulo-24h derivation would have persisted a 23:30–00:30
    // inverted block. The update chain is queued to prove it is never used.
    const updateChain = chain();
    wireDb({
      scheduled_services: [
        chain({ first: jest.fn().mockResolvedValue(baseAppt) }),
        updateChain,
      ],
      customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'L' }) })],
    });

    const result = await executeTool('reschedule_appointment', {
      appointment_id: 'svc-1', new_date: '2099-01-15', new_time_window: '11:00 PM',
    });

    expect(result.error).toMatch(/cross midnight/);
    expect(updateChain.update).not.toHaveBeenCalled();
  });

  test('a 4:00 PM start on a 60-min visit still derives the 17:00 end and moves normally', async () => {
    const updateChain = chain();
    wireDb({
      scheduled_services: [
        chain({ first: jest.fn().mockResolvedValue(baseAppt) }),
        chain(), // always-on advisory probe (clean)
        updateChain,
      ],
      customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'L' }) })],
      reschedule_log: [chain({ insert: jest.fn().mockResolvedValue() })],
    });

    const result = await executeTool('reschedule_appointment', {
      appointment_id: 'svc-1', new_date: '2099-01-15', new_time_window: '4:00 PM',
    });

    expect(result).toMatchObject({ success: true, new_date: '2099-01-15' });
    expect(updateChain.update.mock.calls[0][0]).toMatchObject({
      window_start: '16:00',
      window_end: '17:00',
    });
  });

  test('rejects an impossible calendar date (2099-02-31) with a clear error and never moves the row', async () => {
    const updateChain = chain();
    wireDb({
      scheduled_services: [
        chain({ first: jest.fn().mockResolvedValue(baseAppt) }),
        updateChain,
      ],
    });
    const result = await executeTool('reschedule_appointment', {
      appointment_id: 'svc-1', new_date: '2099-02-31',
    });
    // Strict round-trip validation: JS Date would normalize this to March 3;
    // it must be refused with the clear tool error, and no UPDATE fires.
    expect(result.error).toMatch(/valid YYYY-MM-DD/);
    expect(updateChain.update).not.toHaveBeenCalled();
  });

  test('a concurrent ordinary move (stale date/window snapshot) is refused by the field CAS — the newer move is not clobbered', async () => {
    // Two ordinary moves of the same confirmed row: the second one's snapshot
    // is stale. Status alone matched both, so the later write silently
    // overwrote the newer date/window and logged from the stale snapshot. The
    // CAS now carries the observed scheduled_date + window_start + window_end
    // (the UPDATE always writes window_end from the pre-read — verbatim on a
    // date-only move, via the preserved-duration derivation on a timed one —
    // so a concurrent END-only resize must also make it miss): the stale
    // writer matches zero rows and must not write, log, or fire side effects.
    const updateChain = chain({ update: jest.fn().mockImplementation(() => updateResult(0)) });
    wireDb({
      scheduled_services: [
        chain({ first: jest.fn().mockResolvedValue(baseAppt) }),
        chain(), // always-on advisory probe (clean)
        updateChain,
      ],
      customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'L' }) })],
      // No reschedule_log queue — an audit insert for a move that did not
      // happen would throw Unexpected db().
    });

    const result = await executeTool('reschedule_appointment', {
      appointment_id: 'svc-1', new_date: '2099-01-15',
    });

    expect(result.error).toMatch(/changed concurrently/);
    // The CAS carried the full observed snapshot — status AND the complete
    // schedule triple (date + start + END).
    expect(updateChain.where).toHaveBeenCalledWith('status', 'confirmed');
    expect(updateChain.where).toHaveBeenCalledWith({
      scheduled_date: '2026-07-01', window_start: '09:00:00', window_end: '10:00:00', visit_id: null,
    });
    // No side effects for a refused move.
    expect(clearTechCurrentJob).not.toHaveBeenCalled();
    expect(mockIoEmit).not.toHaveBeenCalled();
  });

  // Size rule (owner 2026-10-31, lawn_rounds_9 only): with collective moves on, the tool still refuses a
  // series move, but a rounds one-off (7 days or fewer inside the round) is a single-row move it may make.
  describe('collective gate on, lawn rounds size rule', () => {
    const roundsAppt = { ...baseAppt, is_recurring: true, recurring_pattern: 'lawn_rounds_9', scheduled_date: '2099-04-01' };
    beforeEach(() => { process.env.GATE_ADMIN_COLLECTIVE_MOVE = 'true'; });
    afterEach(() => { delete process.env.GATE_ADMIN_COLLECTIVE_MOVE; });

    test.each([
      ['5 days inside the round', '2099-04-06', undefined, false],
      ['11 days', '2099-04-12', undefined, true],
      ['5 days of another pattern', '2099-04-06', 'custom', true],
      ['5 days of a row with no pattern', '2099-04-06', null, true],
    ])('%s: refused as a series move = %s', async (_label, newDate, pattern, refused) => {
      wireDb({
        scheduled_services: [
          chain({ first: jest.fn().mockResolvedValue(pattern === undefined ? roundsAppt : { ...roundsAppt, recurring_pattern: pattern }) }),
          chain(), // advisory probe
          chain({ update: jest.fn().mockImplementation(() => updateResult(0)) }), // CAS miss: proof the move was attempted
        ],
        customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'L' }) })],
      });
      const result = await executeTool('reschedule_appointment', { appointment_id: 'svc-1', new_date: newDate });
      if (refused) expect(result).toMatchObject({ code: 'collective_move_unsupported' });
      else expect(result.error).toMatch(/changed concurrently/);
    });
  });

  describe('collective gate on, plan move switch (GATE_IB_SERIES_MOVE, gap #22)', () => {
    const planAppt = { ...baseAppt, is_recurring: true, recurring_pattern: 'quarterly', scheduled_date: '2099-03-02', estimated_duration_minutes: 60 };
    const wirePlan = () => wireDb({
      scheduled_services: [chain({ first: jest.fn().mockResolvedValue(planAppt) })],
      customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Pat', last_name: 'Example' }) })],
    });
    beforeEach(() => { process.env.GATE_ADMIN_COLLECTIVE_MOVE = 'true'; mockRunSeriesMove.mockReset(); });
    afterEach(() => { delete process.env.GATE_ADMIN_COLLECTIVE_MOVE; delete process.env.GATE_IB_SERIES_MOVE; });

    test('switch off: the plan move is still refused and nothing is handed over', async () => {
      wirePlan();
      const result = await executeTool('reschedule_appointment', { appointment_id: 'svc-1', new_date: '2099-03-04' }, { isAdmin: true });
      expect(result.code).toBe('collective_move_unsupported');
      expect(mockRunSeriesMove).not.toHaveBeenCalled();
    });

    test('switch on: the move goes to the plan mover with the anchor window the single move would derive', async () => {
      process.env.GATE_IB_SERIES_MOVE = 'true';
      wirePlan();
      mockRunSeriesMove.mockResolvedValue({ success: true, plan_move: true });
      const actionContext = { isAdmin: true, technicianId: 'tech-1' };
      const input = { appointment_id: 'svc-1', new_date: '2099-03-04', new_time_window: '10:00', _series_move: { occurrence_ids: ['svc-1'] } };
      const result = await executeTool('reschedule_appointment', input, actionContext);
      expect(result).toEqual({ success: true, plan_move: true });
      expect(mockRunSeriesMove).toHaveBeenCalledWith(expect.objectContaining({
        input, actionContext, dateStr: '2099-03-04', window: { start: '10:00', end: '11:00' }, customerName: 'Pat Example',
      }));
      expect(mockRunSeriesMove.mock.calls[0][0].appt).toMatchObject({ id: 'svc-1', is_recurring: true });
    });

    test('a card that showed a plan move never runs as a one-visit move once the plan move is gone', async () => {
      // Collective moves turned off since the card: movesAsSeries is false now, so without this the
      // single path would move one visit while the card promised the whole plan.
      delete process.env.GATE_ADMIN_COLLECTIVE_MOVE;
      const updateChain = chain();
      wireDb({ scheduled_services: [chain({ first: jest.fn().mockResolvedValue(planAppt) }), chain(), updateChain] });
      const result = await executeTool('reschedule_appointment', { appointment_id: 'svc-1', new_date: '2099-03-04', _series_move: { occurrence_ids: ['svc-1', 'svc-2'] } }, { isAdmin: true });
      expect(result.preview_changed).toBe(true);
      expect(updateChain.update).not.toHaveBeenCalled();
      expect(mockRunSeriesMove).not.toHaveBeenCalled();
    });

    test('switch on: a date-only move keeps each visit\'s own window; a window past day end is refused first', async () => {
      process.env.GATE_IB_SERIES_MOVE = 'true';
      wirePlan();
      mockRunSeriesMove.mockResolvedValue({ success: true });
      await executeTool('reschedule_appointment', { appointment_id: 'svc-1', new_date: '2099-03-04' }, { isAdmin: true });
      expect(mockRunSeriesMove.mock.calls[0][0].window).toBeNull();
      wirePlan();
      const late = await executeTool('reschedule_appointment', { appointment_id: 'svc-1', new_date: '2099-03-04', new_time_window: '11:00 PM' }, { isAdmin: true });
      expect(late.error).toBeTruthy();
      expect(mockRunSeriesMove).toHaveBeenCalledTimes(1);
    });
  });

  test('the write pins the size-rule inputs the single-versus-series decision was made on (a series re-anchor since makes it miss)', async () => {
    const updateChain = chain({ update: jest.fn().mockImplementation(() => updateResult(0)) });
    wireDb({
      scheduled_services: [
        chain({ first: jest.fn().mockResolvedValue({ ...baseAppt, is_recurring: true, recurring_pattern: 'lawn_rounds_9', date_exception: true, date_exception_cadence_date: new Date('2026-06-29T00:00:00Z') }) }),
        chain(), // advisory probe
        updateChain,
      ],
      customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'L' }) })],
    });
    const result = await executeTool('reschedule_appointment', { appointment_id: 'svc-1', new_date: '2099-01-15' });
    expect(result.error).toMatch(/changed concurrently/);
    expect(updateChain.where).toHaveBeenCalledWith(expect.objectContaining({
      recurring_pattern: 'lawn_rounds_9', date_exception: true, date_exception_cadence_date: '2026-06-29',
    }));
  });

  test('a windowless visit CASes on null start/end (object-form IS NULL contract) and moves date-only', async () => {
    // A windowless row's observed window fields are null — the object-form
    // predicate renders them as IS NULL (never `= NULL`, which matches
    // nothing), so a date-only move of a windowless visit still commits while
    // a concurrently-windowed copy would miss.
    const updateChain = chain();
    wireDb({
      scheduled_services: [
        chain({ first: jest.fn().mockResolvedValue({ ...baseAppt, window_start: null, window_end: null }) }),
        updateChain,
      ],
      customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'L' }) })],
      reschedule_log: [chain({ insert: jest.fn().mockResolvedValue() })],
    });

    const result = await executeTool('reschedule_appointment', {
      appointment_id: 'svc-1', new_date: '2099-01-15',
    });

    expect(result).toMatchObject({ success: true, new_date: '2099-01-15' });
    expect(updateChain.where).toHaveBeenCalledWith({
      scheduled_date: '2026-07-01', window_start: null, window_end: null, visit_id: null,
    });
    // The date-only move preserves the (absent) window rather than inventing one.
    expect(updateChain.update.mock.calls[0][0]).toMatchObject({
      scheduled_date: '2099-01-15', window_start: null, window_end: null,
    });
  });

  test('a failed reschedule_log insert never fails the already-committed move', async () => {
    const updateChain = chain();
    wireDb({
      scheduled_services: [
        chain({ first: jest.fn().mockResolvedValue(baseAppt) }),
        chain(), // always-on advisory probe (clean)
        updateChain,
      ],
      customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'L' }) })],
      reschedule_log: [chain({ insert: jest.fn().mockRejectedValue(new Error('log table down')) })],
    });

    const result = await executeTool('reschedule_appointment', {
      appointment_id: 'svc-1', new_date: '2099-01-15',
    });
    expect(result).toMatchObject({ success: true, new_date: '2099-01-15' });
  });
});

describe('reschedule_appointment — shared admin window rules', () => {
  const appt = {
    id: 'svc-1', customer_id: 'cust-1', status: 'confirmed', scheduled_date: '2026-07-01',
    window_start: '09:00:00', window_end: '10:00:00', notes: null, service_type: 'Pest Control',
  };

  test('a 7:00 AM new start is accepted (no day-start floor) — updated to 07:00-08:00', async () => {
    const updateChain = chain();
    wireDb({
      scheduled_services: [chain({ first: jest.fn().mockResolvedValue(appt) }), chain(), updateChain], // middle chain: advisory probe (clean)
      customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'L' }) })],
      reschedule_log: [chain({ insert: jest.fn().mockResolvedValue() })],
    });
    const result = await executeTool('reschedule_appointment', { appointment_id: 'svc-1', new_date: '2099-01-15', new_time_window: '7:00 AM' });
    expect(result).toMatchObject({ success: true, new_date: '2099-01-15' });
    expect(updateChain.update.mock.calls[0][0]).toMatchObject({ window_start: '07:00', window_end: '08:00' });
  });

  test('an 8:00 PM new start on a 60-min visit (end 21:00) is refused — nothing updated', async () => {
    const updateChain = chain();
    wireDb({ scheduled_services: [chain({ first: jest.fn().mockResolvedValue(appt) }), updateChain] });
    const result = await executeTool('reschedule_appointment', { appointment_id: 'svc-1', new_date: '2099-01-15', new_time_window: '8:00 PM' });
    expect(result.error).toMatch(/end by 20:00/);
    expect(updateChain.update).not.toHaveBeenCalled();
  });

  test('a date-only move validates the STORED window against the day END only (a 07:00 row moves; a 19:00 end-less 120-min row is refused)', async () => {
    const updateChain = chain();
    wireDb({
      scheduled_services: [chain({ first: jest.fn().mockResolvedValue({ ...appt, window_start: '07:00:00', window_end: '08:00:00' }) }), chain(), updateChain],
      customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'L' }) })],
      reschedule_log: [chain({ insert: jest.fn().mockResolvedValue() })],
    });
    let result = await executeTool('reschedule_appointment', { appointment_id: 'svc-1', new_date: '2099-01-15' });
    expect(result).toMatchObject({ success: true, new_date: '2099-01-15' });
    expect(updateChain.update).toHaveBeenCalled();
    wireDb({ scheduled_services: [chain({ first: jest.fn().mockResolvedValue({ ...appt, window_start: '19:00:00', window_end: null, estimated_duration_minutes: 120 }) }), chain()] });
    result = await executeTool('reschedule_appointment', { appointment_id: 'svc-1', new_date: '2099-01-15' });
    expect(result.error).toMatch(/end by 20:00/);
  });
});

describe('reschedule_appointment — always-on advisory slot-overlap probe', () => {
  // The move used to be a bare non-transactional CAS update, so the gated
  // occupancy guard could not fence it and the IB could park a visit on an
  // occupied slot. The update now runs inside db.transaction with rung 1
  // (date lock + tech-blind probe) taken first, like the create path.
  const appt = {
    id: 'svc-1', customer_id: 'cust-1', status: 'confirmed', scheduled_date: '2026-07-01',
    window_start: '09:00:00', window_end: '10:00:00', notes: null, service_type: 'Pest Control',
  };
  const probeHit = () => chain({
    whereNotIn: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockResolvedValue([{ id: 'other', scheduled_date: '2099-01-15', window_start: '10:00:00', window_end: '11:00:00', status: 'confirmed' }]),
  });


  test('gate ON: an overlapping visit MOVES with an advisory warning (owner ruling 2026-08-25 — never a block)', async () => {
    const updateChain = chain();
    wireDb({
      scheduled_services: [chain({ first: jest.fn().mockResolvedValue(appt) }), probeHit(), updateChain],
      customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'Lovelace' }) })],
      reschedule_log: [chain({ insert: jest.fn().mockResolvedValue() })],
    });
    const result = await executeTool('reschedule_appointment', {
      appointment_id: 'svc-1', new_date: '2099-01-15', new_time_window: '10:00 AM',
    });
    expect(result).toMatchObject({ success: true, new_date: '2099-01-15' });
    expect(result.warning).toMatch(/Jan 15, 2099/);
    expect(updateChain.update).toHaveBeenCalled();
  });

  test('gate ON: a clear slot moves normally and the probe excludes the moving visit', async () => {
    const updateChain = chain();
    const probeMiss = chain({ whereNotIn: jest.fn().mockReturnThis(), orderBy: jest.fn().mockResolvedValue([]) });
    wireDb({
      scheduled_services: [chain({ first: jest.fn().mockResolvedValue(appt) }), probeMiss, updateChain],
      customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'Lovelace' }) })],
      reschedule_log: [chain({ insert: jest.fn().mockResolvedValue() })],
    });
    const result = await executeTool('reschedule_appointment', {
      appointment_id: 'svc-1', new_date: '2099-01-15', new_time_window: '10:00 AM',
    });
    expect(result).toMatchObject({ success: true, new_date: '2099-01-15' });
    expect(updateChain.update).toHaveBeenCalled();
    // The moving row must not conflict with itself.
    expect(probeMiss.whereNotIn).toHaveBeenCalledWith('id', ['svc-1']);
  });

  test('the probe always runs (no gate): a clean slot moves with no warning key', async () => {
    const updateChain = chain();
    const probe = chain();
    wireDb({
      scheduled_services: [chain({ first: jest.fn().mockResolvedValue(appt) }), probe, updateChain],
      customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'Lovelace' }) })],
      reschedule_log: [chain({ insert: jest.fn().mockResolvedValue() })],
    });
    const result = await executeTool('reschedule_appointment', {
      appointment_id: 'svc-1', new_date: '2099-01-15', new_time_window: '10:00 AM',
    });
    expect(result).toMatchObject({ success: true, new_date: '2099-01-15' });
    expect(result.warning).toBeUndefined();
    expect(probe.orderBy).toHaveBeenCalled();
    expect(updateChain.update).toHaveBeenCalled();
  });
});

describe('reschedule_appointment — end-less rows: probe the DERIVED block, CAS the duration it came from', () => {
  // A row with a start and a NULL end still occupies start +
  // estimated_duration_minutes. Keying the overlap probe off the PERSISTED
  // end skipped the check entirely on those rows (gate on, occupied
  // destination, no refusal) — the probe now uses the validator's derived
  // pair while the persisted end stays null.
  const nullEndAppt = {
    id: 'svc-1', customer_id: 'cust-1', status: 'confirmed', scheduled_date: '2026-07-01',
    window_start: '09:00:00', window_end: null, estimated_duration_minutes: 60,
    notes: null, service_type: 'Pest Control',
  };
  const customersQ = () => [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'Lovelace' }) })];


  test('gate ON: a DATE-ONLY move of a null-end row onto an occupied slot still PROBES (derived block) and moves with a warning', async () => {
    const updateChain = chain();
    const probeHit = chain({
      whereNotIn: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockResolvedValue([{ id: 'other', scheduled_date: '2099-01-15', window_start: '09:00:00', window_end: '10:00:00', status: 'confirmed' }]),
    });
    wireDb({
      scheduled_services: [chain({ first: jest.fn().mockResolvedValue(nullEndAppt) }), probeHit, updateChain],
      customers: customersQ(),
      reschedule_log: [chain({ insert: jest.fn().mockResolvedValue() })],
    });
    const result = await executeTool('reschedule_appointment', { appointment_id: 'svc-1', new_date: '2099-01-15' });
    expect(result).toMatchObject({ success: true });
    expect(result.warning).toMatch(/Jan 15, 2099/);
    expect(updateChain.update).toHaveBeenCalled();
  });

  test('gate ON: the probed block is the DERIVED 09:00-10:00 span, and the persisted end stays null', async () => {
    const updateChain = chain();
    const probeMiss = chain({ whereNotIn: jest.fn().mockReturnThis(), orderBy: jest.fn().mockResolvedValue([]) });
    wireDb({
      scheduled_services: [chain({ first: jest.fn().mockResolvedValue(nullEndAppt) }), probeMiss, updateChain],
      customers: customersQ(),
      reschedule_log: [chain({ insert: jest.fn().mockResolvedValue() })],
    });
    const result = await executeTool('reschedule_appointment', { appointment_id: 'svc-1', new_date: '2099-01-15' });
    expect(result).toMatchObject({ success: true });
    // The derived span went to the probe (whereRaw bindings carry the block)…
    const rawBindings = probeMiss.whereRaw.mock.calls.map((c) => c[1]).filter(Boolean).flat();
    expect(rawBindings).toEqual(expect.arrayContaining(['10:00', '09:00']));
    // …but the row keeps its null end (the derivation is probe-only).
    expect(updateChain.update.mock.calls[0][0]).toMatchObject({ window_start: '09:00:00', window_end: null });
  });

  test('the duration the derivation used is in the CAS: a concurrent duration edit makes the write miss', async () => {
    // Zero rows matched = the row changed under us (here: its duration, so
    // the block this move computed is stale) → the tool's retry error.
    const updateChain = chain({ update: jest.fn().mockImplementation(() => updateResult(0)) });
    wireDb({
      scheduled_services: [chain({ first: jest.fn().mockResolvedValue(nullEndAppt) }), chain(), updateChain],
      customers: customersQ(),
    });
    const result = await executeTool('reschedule_appointment', { appointment_id: 'svc-1', new_date: '2099-01-15' });
    expect(result.error).toMatch(/changed concurrently/);
    const casObject = updateChain.where.mock.calls.map((c) => c[0]).find((a) => a && typeof a === 'object' && 'scheduled_date' in a);
    expect(casObject).toMatchObject({
      scheduled_date: '2026-07-01', window_start: '09:00:00', window_end: null,
      estimated_duration_minutes: 60,
    });
  });

  test('unchanged duration → the move lands normally', async () => {
    const updateChain = chain();
    wireDb({
      scheduled_services: [chain({ first: jest.fn().mockResolvedValue(nullEndAppt) }), chain(), updateChain],
      customers: customersQ(),
      reschedule_log: [chain({ insert: jest.fn().mockResolvedValue() })],
    });
    const result = await executeTool('reschedule_appointment', { appointment_id: 'svc-1', new_date: '2099-01-15' });
    expect(result).toMatchObject({ success: true, new_date: '2099-01-15' });
    expect(updateChain.update).toHaveBeenCalled();
  });

  test('a row with a real stored span does NOT pin the duration column (it never read it)', async () => {
    const updateChain = chain();
    wireDb({
      scheduled_services: [chain({ first: jest.fn().mockResolvedValue({ ...nullEndAppt, window_end: '10:00:00' }) }), chain(), updateChain],
      customers: customersQ(),
      reschedule_log: [chain({ insert: jest.fn().mockResolvedValue() })],
    });
    await executeTool('reschedule_appointment', { appointment_id: 'svc-1', new_date: '2099-01-15' });
    const casObject = updateChain.where.mock.calls.map((c) => c[0]).find((a) => a && typeof a === 'object' && 'scheduled_date' in a);
    expect(casObject).not.toHaveProperty('estimated_duration_minutes');
  });
});

// Overlap probes hand findConflictingVisits the technician the row is SAVED
// with (occupancy.js scopes on it only when techScopedConfirmActive(); off in
// production, so passing it changes nothing today).
describe('IB overlap probes pass the saved row\'s technician', () => {
  const { findConflictingVisits } = require('../services/scheduling/occupancy');
  const probeCalls = () => findConflictingVisits.mock.calls.map(([args]) => args);
  const adaCustomer = () => chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'Lovelace', ...MEMBER_BILLING }) });

  test('the card preview pin probes with the pinned technician; none = tech-blind', async () => {
    const { ibBookingOverlapProposal, ibBookingOverlapWho } = require('../services/intelligence-bar/tools');
    wireDb({ scheduled_services: [chain(), chain(), chain()] });
    await ibBookingOverlapProposal('2099-01-15', '10:00 AM', 'tech-1');
    await ibBookingOverlapProposal('2099-01-15', '10:00 AM');
    await ibBookingOverlapWho('2099-01-15', '10:00 AM', 'tech-2');
    expect(probeCalls().map((c) => c.technicianId)).toEqual(['tech-1', undefined, 'tech-2']);
  });

  test('create_appointment confirm probes with the technician it saves the row with (same one the preview pinned)', async () => {
    const insertChain = chain();
    wireDb({
      customers: [adaCustomer(), adaCustomer()],
      // Resolved at the pin and again inside the booking (assignability).
      technicians: [1, 2, 3].map(() => chain({ first: jest.fn().mockResolvedValue({ id: 'tech-1', name: 'Tech One', employment_status: 'active', field_dispatchable: true }) })),
      technician_absences: [chain(), chain()],
      scheduled_services: [chain(), insertChain],
    });
    const result = await executeTool('create_appointment', {
      customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control', time_window: '10:00 AM', technician_id: 'tech-1',
    });
    expect(result).toMatchObject({ success: true });
    expect(insertChain.insert.mock.calls[0][0]).toMatchObject({ technician_id: 'tech-1' });
    expect(probeCalls()).toHaveLength(1);
    expect(probeCalls()[0]).toMatchObject({ technicianId: 'tech-1', date: '2099-01-15', windowStart: '10:00', windowEnd: '11:00' });
  });

  test('create_appointment with no technician probes tech-blind', async () => {
    wireDb({ customers: [adaCustomer(), adaCustomer()], scheduled_services: [chain(), chain()] });
    await executeTool('create_appointment', {
      customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control', time_window: '10:00 AM',
    });
    expect(probeCalls()).toHaveLength(1);
    expect(probeCalls()[0]).not.toHaveProperty('technicianId');
  });

  test('reschedule_appointment probes with the visit\'s own technician (a move never reassigns)', async () => {
    const baseAppt = {
      id: 'svc-1', customer_id: 'cust-1', status: 'confirmed', scheduled_date: '2026-07-01',
      window_start: '09:00:00', window_end: '10:00:00', notes: null, service_type: 'Pest Control', technician_id: 'tech-7',
    };
    wireDb({
      scheduled_services: [chain({ first: jest.fn().mockResolvedValue(baseAppt) }), chain(), chain()],
      customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'Lovelace' }) })],
      reschedule_log: [chain({ insert: jest.fn().mockResolvedValue() })],
    });
    const result = await executeTool('reschedule_appointment', {
      appointment_id: 'svc-1', new_date: '2099-01-15', new_time_window: '10:00', reason: 'customer asked',
    });
    expect(result).toMatchObject({ success: true });
    expect(probeCalls()).toHaveLength(1);
    expect(probeCalls()[0]).toMatchObject({ technicianId: 'tech-7', excludeServiceIds: ['svc-1'] });
  });

  test('scoped (techScopedConfirmActive): a row a concurrent reassignment committed onto another route is probed again on that route (pre-push audit P1)', async () => {
    process.env.GATE_MULTI_TECH_CONFIRM = 'true';
    process.env.GATE_SCHEDULING_CAPACITY = 'true';
    try {
      const baseAppt = {
        id: 'svc-1', customer_id: 'cust-1', status: 'confirmed', scheduled_date: '2026-07-01',
        window_start: '09:00:00', window_end: '10:00:00', notes: null, service_type: 'Pest Control', technician_id: 'tech-7',
      };
      // The CAS row comes back on tech-1 (updateResult's committed row).
      wireDb({
        scheduled_services: [chain({ first: jest.fn().mockResolvedValue(baseAppt) }), chain(), chain(), chain()],
        customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'Lovelace' }) })],
        reschedule_log: [chain({ insert: jest.fn().mockResolvedValue() })],
      });
      const result = await executeTool('reschedule_appointment', {
        appointment_id: 'svc-1', new_date: '2099-01-15', new_time_window: '10:00', reason: 'customer asked',
      });
      expect(result).toMatchObject({ success: true });
      expect(probeCalls().map((c) => c.technicianId)).toEqual(['tech-7', 'tech-1']);
    } finally {
      delete process.env.GATE_MULTI_TECH_CONFIRM;
      delete process.env.GATE_SCHEDULING_CAPACITY;
    }
  });
});

describe('create_appointment — which property the visit is at (the Schedule screen\'s address picker)', () => {
  const STAMP = {
    property_id: 'prop-rental', service_address_line1: '12 Sample Ct', service_address_line2: '',
    service_address_city: 'Bradenton', service_address_state: 'FL', service_address_zip: '34202', lat: '27.4', lng: '-82.5',
  };
  const propertiesRead = (rows) => chain({ orderBy: jest.fn().mockReturnThis(), select: jest.fn().mockResolvedValue(rows) });
  afterEach(() => {
    customerProperties.bookingPropertyStamp.mockImplementation(jest.requireActual('../services/customer-properties').bookingPropertyStamp);
  });

  test('proposal: a customer with two active properties and none named is asked which one, primary first; one property is not asked', async () => {
    wireDb({ customer_properties: [propertiesRead([
      { id: 'prop-home', is_primary: true, label: null, address_line1: '1 Home St', address_line2: null, city: 'Parrish', state: 'FL', zip: '34219' },
      { id: 'prop-rental', is_primary: false, label: 'Rental', address_line1: '12 Sample Ct', address_line2: 'Unit 2', city: 'Bradenton', state: 'FL', zip: '34202' },
    ]), propertiesRead([{ id: 'prop-home', is_primary: true }])] });
    const asked = await ibBookingPropertyProposal('cust-1', undefined);
    expect(asked).toMatchObject({ code: 'property_choice_required' });
    expect(asked.properties).toEqual([
      { property_id: 'prop-home', address: '1 Home St, Parrish, FL 34219', primary: true },
      { property_id: 'prop-rental', address: '12 Sample Ct Unit 2, Bradenton, FL 34202', label: 'Rental', primary: false },
    ]);
    expect(await ibBookingPropertyProposal('cust-1', undefined)).toEqual({ stamp: null });
  });

  test('proposal: a named property returns its stamp; one that is not this customer\'s active, addressed property is refused', async () => {
    customerProperties.bookingPropertyStamp.mockResolvedValueOnce(STAMP);
    expect(await ibBookingPropertyProposal('cust-1', 'prop-rental')).toEqual({ stamp: STAMP });
    expect(customerProperties.bookingPropertyStamp).toHaveBeenCalledWith({ customerId: 'cust-1', propertyId: 'prop-rental' });
    customerProperties.bookingPropertyStamp.mockRejectedValueOnce(Object.assign(new Error('Choose a saved customer address.'), { code: 'INVALID_BOOKING_PROPERTY' }));
    expect(await ibBookingPropertyProposal('cust-1', 'someone-elses')).toMatchObject({ code: 'invalid_booking_property' });
  });

  const bookAt = (extra) => {
    const insertChain = chain();
    const member = { id: 'cust-1', first_name: 'Ada', last_name: 'Lovelace', ...MEMBER_BILLING };
    wireDb({
      customers: [chain({ first: jest.fn().mockResolvedValue(member) }), chain({ first: jest.fn().mockResolvedValue(member) })],
      scheduled_services: [chain(), insertChain],
    });
    return { insertChain, run: () => executeTool('create_appointment', {
      customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control', time_window: '9:00 AM', ...extra,
    }) };
  };

  test('commit: the pinned property is re-read under the booking lock and stamped on the visit', async () => {
    customerProperties.bookingPropertyStamp.mockResolvedValueOnce(STAMP);
    const { insertChain, run } = bookAt({ property_id: 'prop-rental', _booking_property: STAMP });
    expect(await run()).toMatchObject({ success: true });
    expect(customerProperties.bookingPropertyStamp).toHaveBeenCalledWith({ customerId: 'cust-1', propertyId: 'prop-rental' }, expect.anything(), { lock: true });
    expect(insertChain.insert.mock.calls[0][0]).toMatchObject(STAMP);
  });

  test('a card at one property never replaces or blocks the same booking at the customer\'s other property (Codex #6906 P2)', () => {
    const { intentKey } = require('../services/intelligence-bar/pending-actions');
    const base = { customer_id: 'cust-1', _booking_service_id: 'svc-1', scheduled_date: '2099-01-15' };
    expect(intentKey('create_appointment', { ...base, property_id: 'prop-home' }))
      .not.toBe(intentKey('create_appointment', { ...base, property_id: 'prop-rental' }));
    // Same property: still one booking. No property: the key is unchanged.
    expect(intentKey('create_appointment', { ...base, property_id: 'prop-home', time_window: '10:00 AM' }))
      .toBe(intentKey('create_appointment', { ...base, property_id: 'prop-home' }));
    expect(intentKey('create_appointment', base)).toBe('cust-1|svc:svc-1|2099-01-15');
  });

  test('commit: the pin as the pending-action store hands it back (jsonb key order) still books', async () => {
    customerProperties.bookingPropertyStamp.mockResolvedValueOnce(STAMP);
    // jsonb orders keys by length, then bytes: the same values in a different order.
    const stored = Object.fromEntries(Object.entries(STAMP).sort(([a], [b]) => a.length - b.length || a.localeCompare(b)));
    expect(JSON.stringify(stored)).not.toBe(JSON.stringify(STAMP));
    const { insertChain, run } = bookAt({ property_id: 'prop-rental', _booking_property: stored });
    expect(await run()).toMatchObject({ success: true });
    expect(insertChain.insert.mock.calls[0][0]).toMatchObject(STAMP);
  });

  test('commit: an address that changed since the card, a property gone, or a property with no card pin books nothing', async () => {
    customerProperties.bookingPropertyStamp.mockResolvedValueOnce({ ...STAMP, service_address_line1: '14 Sample Ct' });
    let booking = bookAt({ property_id: 'prop-rental', _booking_property: STAMP });
    expect(await booking.run()).toMatchObject({ preview_changed: true, error: expect.stringMatching(/address changed after the card/) });
    expect(booking.insertChain.insert).not.toHaveBeenCalled();

    customerProperties.bookingPropertyStamp.mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'INVALID_BOOKING_PROPERTY' }));
    booking = bookAt({ property_id: 'prop-rental', _booking_property: STAMP });
    expect(await booking.run()).toMatchObject({ preview_changed: true });
    expect(booking.insertChain.insert).not.toHaveBeenCalled();

    booking = bookAt({ property_id: 'prop-rental' });
    expect(await booking.run()).toMatchObject({ preview_changed: true });
    expect(booking.insertChain.insert).not.toHaveBeenCalled();
  });
});

// Route check on saves (owner 2026-10-29, Route Check Everywhere 2a): the
// create and reschedule saves also run the arrival-window route check on the
// saved visit, as a SECOND advisory probe. The real-overlap probe above stays
// as it was, so a pinned "no overlap" card refuses a real new overlap only.
describe('advisory route check on the create and reschedule saves', () => {
  const occupancy = require('../services/scheduling/occupancy');
  const arrivalRoute = require('../services/scheduling/arrival-route');
  const actualOccupancy = jest.requireActual('../services/scheduling/occupancy');
  const ROUTE_WARNING = 'Could not verify the route\'s arrival windows on 2099-01-15. Review the route before driving it.';
  let placeSpy;
  const arrivalCalls = () => occupancy.findConflictingVisits.mock.calls.filter(([args]) => args && args.arrivalWindow);

  beforeEach(() => {
    occupancy.findConflictingVisits.mockImplementation((args) => (args && args.arrivalWindow
      ? Promise.resolve([{ id: args.arrivalWindow.serviceId, conflict_reason: 'arrival_window', warning: ROUTE_WARNING }])
      : actualOccupancy.findConflictingVisits(args)));
    placeSpy = jest.spyOn(arrivalRoute, 'placeMovedVisit').mockResolvedValue(null);
  });
  afterEach(() => {
    delete process.env.GATE_ADMIN_ARRIVAL_WINDOWS;
    placeSpy.mockRestore();
    occupancy.findConflictingVisits.mockImplementation((...args) => actualOccupancy.findConflictingVisits(...args));
  });
  const gateOn = () => {
    process.env.GATE_ADMIN_ARRIVAL_WINDOWS = 'true';
  };

  describe('create_appointment', () => {
    const adaCustomer = () => chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'Lovelace', ...MEMBER_BILLING }) });
    const created = { id: 'appt-1', technician_id: 'tech-1', window_start: '10:00:00', window_end: '11:00:00' };
    const wire = (probe) => {
      const insertChain = chain({ returning: jest.fn().mockResolvedValue([created]) });
      wireDb({ customers: [adaCustomer(), adaCustomer()], scheduled_services: [probe, insertChain] });
      return insertChain;
    };
    const realOverlap = () => chain({
      orderBy: jest.fn().mockResolvedValue([{ id: 'other', scheduled_date: '2099-01-15', window_start: '10:00:00', window_end: '11:00:00', status: 'confirmed' }]),
    });
    const bookAt = (extra = {}) => executeTool('create_appointment', {
      customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control', time_window: '10:00 AM', ...extra,
    });

    test('arrival-window routing off: no route check and no route number, the result is as before', async () => {
      wire(chain());
      const result = await bookAt();
      expect(result).toMatchObject({ success: true, appointment_id: 'appt-1' });
      expect(result.warning).toBeUndefined();
      expect(arrivalCalls()).toHaveLength(0);
      expect(placeSpy).not.toHaveBeenCalled();
    });

    test('the saved visit is checked on cached road times, the warning shows, and its day is numbered in the transaction', async () => {
      gateOn();
      wire(chain());
      const result = await bookAt();
      expect(result).toMatchObject({ success: true, appointment_id: 'appt-1' });
      expect(result.warning).toBe(ROUTE_WARNING);
      expect(arrivalCalls()).toHaveLength(1);
      expect(arrivalCalls()[0][0]).toMatchObject({
        date: '2099-01-15', windowStart: '10:00', windowEnd: '11:00', excludeServiceIds: ['appt-1'],
        arrivalWindow: { serviceId: 'appt-1', roads: 'cache' },
      });
      expect(placeSpy).toHaveBeenCalledTimes(1);
      expect(placeSpy.mock.calls[0][1]).toEqual({ serviceId: 'appt-1', staffSave: true, lateDays: true, source: 'intelligence_bar' });
      expect(typeof placeSpy.mock.calls[0][0]).toBe('function'); // the booking transaction, not the root connection
    });

    test('the card pinned no overlap, only the route fails: books with the warning, never refuses', async () => {
      gateOn();
      const insertChain = wire(chain());
      const result = await bookAt({ _booking_overlap: false });
      expect(result).toMatchObject({ success: true, appointment_id: 'appt-1', warning: ROUTE_WARNING });
      expect(insertChain.insert).toHaveBeenCalled();
    });

    test('the card pinned no overlap and a REAL overlap appeared: still refused, nothing booked, no route check', async () => {
      gateOn();
      const insertChain = wire(realOverlap());
      const result = await bookAt({ _booking_overlap: false });
      expect(result).toMatchObject({ preview_changed: true, error: expect.stringMatching(/^Another visit now overlaps this time\./) });
      expect(insertChain.insert).not.toHaveBeenCalled();
      expect(arrivalCalls()).toHaveLength(0);
      expect(placeSpy).not.toHaveBeenCalled();
    });

    test('a real overlap and a failing route both warn (one result.warning), the visit books', async () => {
      gateOn();
      wire(realOverlap());
      const result = await bookAt();
      expect(result.success).toBe(true);
      expect(result.warning).toMatch(/Overlaps another appointment/);
      expect(result.warning).toContain(ROUTE_WARNING);
    });

    test('an unassigned visit is not route-checked', async () => {
      gateOn();
      const insertChain = chain({ returning: jest.fn().mockResolvedValue([{ ...created, technician_id: null }]) });
      wireDb({ customers: [adaCustomer(), adaCustomer()], scheduled_services: [chain(), insertChain] });
      const result = await bookAt();
      expect(result.success).toBe(true);
      expect(result.warning).toBeUndefined();
      expect(arrivalCalls()).toHaveLength(0);
    });
  });

  describe('reschedule_appointment', () => {
    const appt = {
      id: 'svc-1', customer_id: 'cust-1', status: 'confirmed', scheduled_date: '2026-07-01',
      window_start: '09:00:00', window_end: '10:00:00', notes: null, service_type: 'Pest Control',
    };
    const wire = (updateChain = chain()) => {
      wireDb({
        scheduled_services: [chain({ first: jest.fn().mockResolvedValue(appt) }), chain(), updateChain],
        customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'Lovelace' }) })],
        reschedule_log: [chain({ insert: jest.fn().mockResolvedValue() })],
      });
      return updateChain;
    };
    const move = () => executeTool('reschedule_appointment', { appointment_id: 'svc-1', new_date: '2099-01-15', new_time_window: '10:00 AM' });

    test('arrival-window routing off: no route check and no route number', async () => {
      wire();
      const result = await move();
      expect(result).toMatchObject({ success: true, new_date: '2099-01-15' });
      expect(result.warning).toBeUndefined();
      expect(arrivalCalls()).toHaveLength(0);
      expect(placeSpy).not.toHaveBeenCalled();
    });

    test('the moved visit is checked on cached road times, the warning shows, the move commits and is numbered in the transaction', async () => {
      gateOn();
      const updateChain = wire();
      const result = await move();
      expect(result).toMatchObject({ success: true, new_date: '2099-01-15', warning: ROUTE_WARNING });
      expect(updateChain.update).toHaveBeenCalled();
      expect(arrivalCalls()).toHaveLength(1);
      expect(arrivalCalls()[0][0]).toMatchObject({
        date: '2099-01-15', windowStart: '10:00', windowEnd: '11:00',
        arrivalWindow: { serviceId: 'svc-1', roads: 'cache' },
      });
      expect(placeSpy).toHaveBeenCalledTimes(1);
      expect(placeSpy.mock.calls[0][1]).toEqual({ serviceId: 'svc-1', staffSave: true, lateDays: true, source: 'intelligence_bar' });
    });

    test('a move whose compare-and-swap missed is not route-checked or numbered', async () => {
      gateOn();
      wire(chain({ update: jest.fn().mockImplementation(() => ({
        then: (res) => Promise.resolve(0).then(res), catch: () => {}, returning: jest.fn().mockResolvedValue([]),
      })) }));
      const result = await move();
      expect(result.error).toMatch(/changed concurrently/);
      expect(arrivalCalls()).toHaveLength(0);
      expect(placeSpy).not.toHaveBeenCalled();
    });
  });

  // Save road buy (owner 2026-10-29): an ADMIN's booking or move buys the
  // placement's Google road times BEFORE its transaction; a technician's bar
  // never does. The helpers are spied: the purchase is proven in
  // save-road-buy.test.js.
  describe('save road buy wiring', () => {
    const roadBuy = require('../services/scheduling/save-road-buy');
    const admin = { isAdmin: true, technicianId: 'staff-1' };
    let createBuy;
    let moveBuy;
    beforeEach(() => {
      createBuy = jest.spyOn(roadBuy, 'buyRoadsBeforeSave').mockResolvedValue({ lookups: 0 });
      moveBuy = jest.spyOn(roadBuy, 'buyRoadsForVisitSave').mockResolvedValue({ lookups: 0 });
    });
    afterEach(() => { createBuy.mockRestore(); moveBuy.mockRestore(); });

    const book = (context) => {
      const located = () => chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'Lovelace', latitude: '27.5', longitude: '-82.4', ...MEMBER_BILLING }) });
      wireDb({
        customers: [located(), located()],
        technicians: [1, 2, 3].map(() => chain({ first: jest.fn().mockResolvedValue({ id: 'tech-1', name: 'Tech One', employment_status: 'active', field_dispatchable: true }) })),
        technician_absences: [chain(), chain()],
        scheduled_services: [chain(), chain({ returning: jest.fn().mockResolvedValue([{ id: 'appt-1', technician_id: 'tech-1', window_start: '10:00:00', window_end: '11:00:00' }]) })],
      });
      return executeTool('create_appointment', {
        customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control', time_window: '10:00 AM', technician_id: 'tech-1',
      }, context);
    };

    test('create_appointment: an admin books after buying the hour\'s road times, outside the transaction', async () => {
      const result = await book(admin);
      expect(result).toMatchObject({ success: true });
      expect(createBuy).toHaveBeenCalledTimes(1);
      expect(createBuy.mock.calls[0][0]).toMatchObject({
        spender: 'staff-1', date: '2099-01-15', technicianId: 'tech-1', windowStart: '10:00', windowEnd: '11:00',
        prospective: { lat: '27.5', lng: '-82.4', service_type: 'Pest Control' },
      });
      expect(createBuy.mock.invocationCallOrder[0]).toBeLessThan(db.transaction.mock.invocationCallOrder[0]);
    });

    test('create_appointment: a technician, or no actor, buys nothing', async () => {
      await book({ isAdmin: false, technicianId: 'tech-9' });
      await book({});
      expect(createBuy).not.toHaveBeenCalled();
    });

    // Codex #7043 r2: a named property books at its own stamp, so its pin is the
    // one priced (the purchase runs before the transaction re-reads the stamp).
    test('create_appointment: a booking at a named property buys for that property\'s pin, or nothing without one', async () => {
      const located = () => chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'Lovelace', latitude: '27.5', longitude: '-82.4', ...MEMBER_BILLING }) });
      const bookAt = (stamp) => {
        wireDb({
          customers: [located(), located()],
          technicians: [1, 2, 3].map(() => chain({ first: jest.fn().mockResolvedValue({ id: 'tech-1', name: 'Tech One', employment_status: 'active', field_dispatchable: true }) })),
          technician_absences: [chain(), chain()],
          scheduled_services: [chain(), chain({ returning: jest.fn().mockResolvedValue([{ id: 'appt-1', technician_id: 'tech-1', window_start: '10:00:00', window_end: '11:00:00' }]) })],
        });
        return executeTool('create_appointment', {
          customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control', time_window: '10:00 AM', technician_id: 'tech-1',
          property_id: 'prop-2', _booking_property: stamp,
        }, admin);
      };
      await bookAt({ property_id: 'prop-2', lat: '27.9', lng: '-82.7' });
      expect(createBuy).toHaveBeenCalledTimes(1);
      expect(createBuy.mock.calls[0][0].prospective).toMatchObject({ lat: '27.9', lng: '-82.7' });
      createBuy.mockClear();
      await bookAt({ property_id: 'prop-2', lat: null, lng: null });
      expect(createBuy).not.toHaveBeenCalled();
    });

    test('reschedule_appointment: an admin move buys its landing hour first, outside the transaction', async () => {
      const appt = { id: 'svc-1', customer_id: 'cust-1', status: 'confirmed', scheduled_date: '2099-01-14',
        window_start: '09:00:00', window_end: '10:00:00', notes: null, service_type: 'Pest Control' };
      wireDb({
        scheduled_services: [chain({ first: jest.fn().mockResolvedValue(appt) }), chain(), chain()],
        customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'Lovelace' }) })],
        reschedule_log: [chain({ insert: jest.fn().mockResolvedValue() })],
      });
      await executeTool('reschedule_appointment', { appointment_id: 'svc-1', new_date: '2099-01-15', new_time_window: '10:00 AM' }, admin);
      expect(moveBuy).toHaveBeenCalledTimes(1);
      expect(moveBuy.mock.calls[0][0]).toMatchObject({
        spender: 'staff-1', serviceId: 'svc-1',
        changes: { scheduled_date: '2099-01-15', window_start: '10:00', window_end: '11:00' },
      });
      expect(moveBuy.mock.invocationCallOrder[0]).toBeLessThan(db.transaction.mock.invocationCallOrder[0]);
    });

    test('reschedule_appointment: a technician buys nothing', async () => {
      wireDb({
        scheduled_services: [chain({ first: jest.fn().mockResolvedValue({ id: 'svc-1', customer_id: 'cust-1', status: 'confirmed',
          scheduled_date: '2099-01-14', window_start: '09:00:00', window_end: '10:00:00', notes: null, service_type: 'Pest Control' }) }), chain(), chain()],
        customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'Lovelace' }) })],
        reschedule_log: [chain({ insert: jest.fn().mockResolvedValue() })],
      });
      await executeTool('reschedule_appointment', { appointment_id: 'svc-1', new_date: '2099-01-15', new_time_window: '10:00 AM' }, { isAdmin: false, technicianId: 'tech-9' });
      expect(moveBuy).not.toHaveBeenCalled();
    });
  });

  // Placement first, then the route warning (Codex P1 on 9837f0c3d4). The REAL
  // arrival evaluator on an in-memory route (helpers/in-memory-route.js): read
  // where it is saved the visit misses a promise that the staff placement then
  // fixes, so a warning collected before placement would reach staff.
  describe('placement runs before the route warning (real evaluator, in-memory route)', () => {
    const { createRoute } = require('./helpers/in-memory-route');
    let route;
    beforeEach(() => {
      gateOn();
      route = createRoute();
      occupancy.findConflictingVisits.mockImplementation((args) => (args && args.arrivalWindow
        ? Promise.resolve(route.conflictRows()) : actualOccupancy.findConflictingVisits(args)));
      placeSpy.mockImplementation(async () => route.place());
    });

    test('premise: unplaced, the saved visit reads infeasible', () => {
      expect(route.savedFit().feasible).toBe(false);
    });

    test('create_appointment: the visit is placed, then checked, and no stale warning is returned', async () => {
      const created = { id: 'appt-1', technician_id: 'tech-1', window_start: '09:00:00', window_end: '10:00:00' };
      const insertChain = chain({ returning: jest.fn().mockResolvedValue([created]) });
      const cust = () => chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'Lovelace', ...MEMBER_BILLING }) });
      wireDb({ customers: [cust(), cust()], scheduled_services: [chain(), insertChain] });
      const result = await executeTool('create_appointment', {
        customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control', time_window: '9:00 AM',
      });
      expect(result).toMatchObject({ success: true, appointment_id: 'appt-1' });
      expect(result.warning).toBeUndefined();
      expect(route.state.target.route_order).toBe(1);
      const arrivalIdx = occupancy.findConflictingVisits.mock.calls.findIndex(([a]) => a && a.arrivalWindow);
      expect(placeSpy.mock.invocationCallOrder[0]).toBeLessThan(occupancy.findConflictingVisits.mock.invocationCallOrder[arrivalIdx]);
    });

    test('reschedule_appointment: the moved visit is placed, then checked, and no stale warning is returned', async () => {
      const appt = {
        id: 'svc-1', customer_id: 'cust-1', status: 'confirmed', scheduled_date: '2026-07-01',
        window_start: '09:00:00', window_end: '10:00:00', notes: null, service_type: 'Pest Control',
      };
      wireDb({
        scheduled_services: [chain({ first: jest.fn().mockResolvedValue(appt) }), chain(), chain()],
        customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'Lovelace' }) })],
        reschedule_log: [chain({ insert: jest.fn().mockResolvedValue() })],
      });
      const result = await executeTool('reschedule_appointment', { appointment_id: 'svc-1', new_date: '2099-01-15', new_time_window: '9:00 AM' });
      expect(result).toMatchObject({ success: true, new_date: '2099-01-15' });
      expect(result.warning).toBeUndefined();
      expect(route.state.target.route_order).toBe(1);
      const arrivalIdx = occupancy.findConflictingVisits.mock.calls.findIndex(([a]) => a && a.arrivalWindow);
      expect(placeSpy.mock.invocationCallOrder[0]).toBeLessThan(occupancy.findConflictingVisits.mock.invocationCallOrder[arrivalIdx]);
    });
  });
});

// GATE_TECH_SHIFT_HOURS (D4): the bar's own book and move tools say the office's shift line.
describe('the shift line on a visit the bar books or moves (GATE_TECH_SHIFT_HOURS)', () => {
  const eligibility = require('../services/technician-eligibility');
  const LINE = "Tech One's shift is 8:00 AM to 3:00 PM. This visit is outside those hours.";
  const adaCustomer = () => chain({ first: jest.fn().mockResolvedValue({ id: 'cust-1', first_name: 'Ada', last_name: 'Lovelace', ...MEMBER_BILLING }) });
  const techChain = () => chain({ first: jest.fn().mockResolvedValue({ id: 'tech-1', name: 'Tech One', employment_status: 'active', field_dispatchable: true }) });
  let lines;
  afterEach(() => { if (lines) lines.mockRestore(); lines = null; });

  const book = async (extra = {}) => {
    const created = { id: 'appt-1', technician_id: 'tech-1', window_start: '16:00:00', window_end: '17:00:00', estimated_duration_minutes: 60, ...extra };
    const insertChain = chain({ returning: jest.fn().mockResolvedValue([created]) });
    wireDb({
      customers: [adaCustomer(), adaCustomer()],
      technicians: [1, 2, 3].map(techChain),
      technician_absences: [chain(), chain()],
      scheduled_services: [chain(), insertChain],
    });
    const result = await executeTool('create_appointment', {
      customer_id: 'cust-1', scheduled_date: '2099-01-15', service_type: 'Pest Control', time_window: '4:00 PM',
      ...(created.technician_id ? { technician_id: 'tech-1' } : {}),
    });
    return { result, created };
  };

  test('book: the line joins the warning, asked on the booking transaction for the saved row, the shift line alone', async () => {
    lines = jest.spyOn(eligibility, 'dayWarningsFor').mockResolvedValue([LINE]);
    const { result, created } = await book();
    expect(result).toMatchObject({ success: true, appointment_id: 'appt-1' });
    expect(result.warning).toContain(LINE);
    expect(lines).toHaveBeenCalledTimes(1);
    const [techId, dates, options] = lines.mock.calls[0];
    expect(techId).toBe('tech-1');
    expect(dates).toEqual(['2099-01-15']);
    expect(options).toMatchObject({ block: created, shiftOnly: true });
    expect(typeof options.conn).toBe('function');
    expect(options.conn).not.toBe(require('../models/db'));
  });

  test('book: a visit with no technician asks nothing; a failed read books with no line', async () => {
    lines = jest.spyOn(eligibility, 'dayWarningsFor').mockResolvedValue([LINE]);
    const none = await book({ technician_id: null });
    expect(none.result).toMatchObject({ success: true });
    expect(none.result.warning).toBeUndefined();
    expect(lines).not.toHaveBeenCalled();
    lines.mockRejectedValue(new Error('synthetic read failure'));
    const failed = await book();
    expect(failed.result).toMatchObject({ success: true, appointment_id: 'appt-1' });
    expect(failed.result.warning).toBeUndefined();
  });

  test('move: the line is asked for the new day and hours on the technician and length the committed row carries, and joins the warning', async () => {
    lines = jest.spyOn(eligibility, 'dayWarningsFor').mockResolvedValue([LINE]);
    const appt = {
      id: 'svc-1', customer_id: 'cust-1', status: 'confirmed', scheduled_date: '2026-07-01',
      window_start: '09:00:00', window_end: '10:00:00', notes: null, service_type: 'Pest Control', technician_id: 'tech-7', estimated_duration_minutes: 45,
    };
    // The committed row carries 90 minutes: a Duration edit landed after the card read 45.
    const committed = () => chain({ update: jest.fn(() => updateResult(1, [{ id: 'svc-1', technician_id: 'tech-1', estimated_duration_minutes: 90 }])) });
    wireDb({
      scheduled_services: [chain({ first: jest.fn().mockResolvedValue(appt) }), committed(), committed()],
      customers: [chain({ first: jest.fn().mockResolvedValue({ first_name: 'Ada', last_name: 'Lovelace' }) })],
      reschedule_log: [chain({ insert: jest.fn().mockResolvedValue() })],
    });
    const result = await executeTool('reschedule_appointment', {
      appointment_id: 'svc-1', new_date: '2099-01-15', new_time_window: '16:00', reason: 'customer asked',
    });
    expect(result).toMatchObject({ success: true });
    expect(result.warning).toContain(LINE);
    expect(lines).toHaveBeenCalledTimes(1);
    const [techId, dates, options] = lines.mock.calls[0];
    // The harness's committed row is on tech-1 (the row the update returned), not the tech-7 the card read.
    expect(techId).toBe('tech-1');
    expect(dates).toEqual(['2099-01-15']);
    expect(options).toMatchObject({ shiftOnly: true, block: { window_start: '16:00', estimated_duration_minutes: 90 } });
    expect(String(options.block.window_end).slice(0, 5)).toBe('17:00');
  });

  test('gate off: the real helper reads nothing and no line shows', async () => {
    delete process.env.GATE_TECH_SHIFT_HOURS;
    const { result } = await book();
    expect(result).toMatchObject({ success: true });
    expect(result.warning).toBeUndefined();
  });
});
