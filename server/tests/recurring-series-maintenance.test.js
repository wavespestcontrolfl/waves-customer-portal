/**
 * Post-completion recurring-series maintenance (fix: recurring-series
 * integrity).
 *
 * The auto-extend / plan-ending logic used to live inline in
 * PUT /admin/schedule/:id/status — a route no production completion path
 * calls — so ongoing plans completed through dispatch ran dry with no refill
 * and no alert. It is now runRecurringSeriesMaintenance, shared with the
 * dispatch completion routes via services/recurring-series-extend.js.
 *
 * Unit tests drive the extracted function with a scripted fake connection;
 * source-pattern guards (house style — see booking-slot-commit-validation)
 * pin the exhausted-ongoing derived scan and the unchanged fixed-plan scan.
 */
// The alert-action extension gate resolves the completion profile through
// the catalog; the scripted conn has none, so serve a resolved untyped
// profile (what the real resolver synthesizes for an unknown service).
jest.mock('../services/service-completion-profiles', () => ({
  ...jest.requireActual('../services/service-completion-profiles'),
  resolveCompletionProfileForScheduledService: jest.fn(async () => ({ synthesized: true, billingType: null })),
}));
jest.mock('../services/appointment-reminders', () => ({
  registerAppointment: jest.fn().mockResolvedValue(undefined),
  // Passthrough: these harnesses have no committed row to read back.
  resolveCommittedVisitTime: jest.fn(async (id, { date, windowStart } = {}) => (date ? { appointmentTime: `${date}T${windowStart || '08:00'}`, windowless: !windowStart } : null)),
  alertRegistrationFailure: jest.fn().mockResolvedValue(undefined),
}));

const fs = require('fs');
const path = require('path');

const adminScheduleRouter = require('../routes/admin-schedule');
const { runRecurringSeriesMaintenance, runRecurringAlertAction, refreshRecurringPlanAlert } = adminScheduleRouter._test;
const AppointmentReminders = require('../services/appointment-reminders');
const { etDateString } = require('../utils/datetime-et');

const src = fs.readFileSync(path.join(__dirname, '../routes/admin-schedule.js'), 'utf8');

// Relative dates for the stale-anchor cases — those fixtures must sit in the
// real past relative to the run date (everything else lives in 2098 so the
// future-only floor never rots the fixture).
function daysOut(n) {
  const d = new Date(`${etDateString()}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const COLS = {
  recurring_template_overrides: {}, recurring_ongoing: {}, skip_weekends: {}, weekend_shift: {}, service_id: {},
  create_invoice_on_complete: {}, estimated_price: {}, is_callback: {}, discount_dollars: {},
  // Bill-To + stamped-service-address columns the refill must propagate.
  payer_id: {}, po_number: {}, self_pay_override: {},
  property_id: {}, service_address_line1: {}, service_address_line2: {},
  service_address_city: {}, service_address_state: {}, service_address_zip: {},
  lat: {}, lng: {},
};

// Scriptable fake knex connection: records the chained calls and resolves
// terminal ops through the scenario handler.
//
// runRecurringSeriesMaintenance now serializes per parent with a
// pg_advisory_xact_lock inside a transaction (P0 concurrency fix): it opens a
// transaction (unless the caller already passed one), takes the lock on that
// trx, and re-reads the upcoming-count / existing-dates inside it. So the fake
// connection is also callable AS a transaction — `.transaction(cb)` invokes cb
// with a trx-shaped conn (same handler), `.raw` no-ops the advisory lock, and
// `.isTransaction` flags whether we're already inside one. An optional shared
// `mutex` serializes overlapping transactions the way the real per-parent
// advisory lock does, so the concurrency test can prove the loser re-reads and
// no-ops instead of double-inserting.
function makeConn(handler, opts = {}) {
  const buildTable = (table) => {
    const calls = [];
    const b = {};
    const record = (name) => (...args) => {
      if ((name === 'where' || name === 'whereNotExists') && typeof args[0] === 'function') {
        const nested = [];
        const sub = {};
        // The occupancy probe's nested predicates (findConflictingVisits)
        // chain whereNull/orWhereRaw/etc. inside the callback too.
        for (const nm of ['where', 'orWhere', 'whereNull', 'whereNotNull', 'orWhereNull', 'orWhereNot', 'whereRaw', 'orWhereRaw', 'orWhereNotIn']) {
          sub[nm] = (...a) => { nested.push([nm, ...a]); return sub; };
        }
        args[0].call(sub, sub);
        calls.push(['whereFn', nested]);
      } else {
        calls.push([name, ...args]);
      }
      return b;
    };
    for (const m of ['where', 'orWhere', 'whereIn', 'whereNotIn', 'whereBetween', 'whereNull', 'whereNotNull', 'whereNot', 'whereRaw', 'orWhereRaw', 'orderBy', 'count', 'select', 'del', 'update', 'limit', 'forShare']) {
      b[m] = record(m);
    }
    b.modify = (fn) => { fn(b); return b; };
    b.first = (...args) => {
      calls.push(['first', ...args]);
      return Promise.resolve(handler({ table, calls, op: 'first' }));
    };
    b.columnInfo = () => Promise.resolve(handler({ table, calls, op: 'columnInfo' }));
    b.insert = (data) => {
      calls.push(['insert', data]);
      return {
        returning: () => Promise.resolve(handler({ table, calls, op: 'insertReturning', data })),
        then: (res, rej) => Promise.resolve(handler({ table, calls, op: 'insert', data })).then(res, rej),
      };
    };
    b.then = (res, rej) => Promise.resolve(handler({ table, calls, op: 'await' })).then(res, rej);
    return b;
  };
  const build = (isTransaction) => {
    const fn = (table) => buildTable(table);
    fn.isTransaction = isTransaction;
    // Advisory lock (SELECT pg_advisory_xact_lock(...)) — nothing to assert on
    // the result; the real lock's serialization is modelled by opts.mutex.
    fn.raw = () => Promise.resolve();
    fn.fn = { now: () => new Date() }; // knex.fn.now() (alert resolution stamps)
    fn.transaction = (cb) => {
      const exec = () => Promise.resolve().then(() => cb(build(true)));
      // Only top-level transactions serialize on the mutex (= the per-parent
      // advisory lock). A nested `.transaction` from inside the locked block
      // is a SAVEPOINT (the add-on preload's abort-tolerance) — it runs inline
      // under the already-held lock, so it must NOT try to re-acquire it.
      if (!opts.mutex || isTransaction) return exec();
      const prev = opts.mutex.tail || Promise.resolve();
      let release;
      opts.mutex.tail = new Promise((r) => { release = r; });
      return prev.then(exec).finally(() => release());
    };
    return fn;
  };
  return build(false);
}

function ongoingScenario({
  upcomingCount, sibling, parentOverrides = {}, stillOngoing = true, statusAfterRegistration = 'pending',
  // Blackout layers served through the fake conn (getBlackoutDates reads via
  // the caller's conn): weekly days-off JSON + one-off blackout rows.
  weeklyValue = null, blackoutRows = [],
  latestDate = '2098-07-15', seriesDates = ['2098-01-15', '2098-04-15', '2098-07-15'],
  // Extra fields on the latest live row (e.g. a placed hand-off's due date).
  latestExtra = {},
  addonRows = [],
  failAddonInsert = 0,
  failAddonRead = false,
  // Dates the global occupancy probe reports as clashing ('*' = every date).
  clashDates = [],
  colsOverrides = {},
}) {
  const parent = {
    id: 10, customer_id: 5, is_recurring: true, recurring_pattern: 'quarterly',
    recurring_ongoing: true, scheduled_date: '2098-01-15',
    window_start: '08:00', window_end: '10:00',
    service_type: 'Quarterly Pest Control', time_window: 'morning', zone: 'A',
    estimated_duration_minutes: 60, skip_weekends: false, technician_id: 'tech-1',
    create_invoice_on_complete: false,
    ...parentOverrides,
  };
  const inserted = [];
  const alertInserts = [];
  const reminderWrites = [];
  const addonInserts = [];
  const handler = ({ table, calls, op, data }) => {
    if (table === 'scheduled_services') {
      if (op === 'columnInfo') return { ...COLS, ...colsOverrides };
      if (op === 'first') {
        const firstCall = calls.find((c) => c[0] === 'first');
        if (calls.some((c) => c[0] === 'count')) return { c: String(upcomingCount) };
        if (firstCall[1] === 'recurring_ongoing') return { recurring_ongoing: stillOngoing };
        if (firstCall[1] === 'create_invoice_on_complete') return sibling;
        // Post-registration cancellation re-check reads the fresh row's
        // status — script what a concurrent series cancel left behind.
        if (firstCall[1] === 'status') {
          return statusAfterRegistration == null ? undefined : { status: statusAfterRegistration };
        }
        if (calls.some((c) => c[0] === 'orderBy')) return { scheduled_date: latestDate, ...latestExtra }; // latest
        return parent;
      }
      if (op === 'await') {
        // Global occupancy probe (findConflictingVisits — the whereRaw
        // overlap predicate marks it): clash when scripted, else clear.
        if (calls.some((c) => c[0] === 'whereRaw')) {
          const dateWhere = calls.find((c) => c[0] === 'where' && c[1] === 'scheduled_date');
          const probed = dateWhere ? dateWhere[2] : null;
          return (clashDates === '*' || clashDates.includes(probed)) ? [{ id: 'occupied-1' }] : [];
        }
        if (calls.some((c) => c[0] === 'select' && c[1] === 'scheduled_date')) {
          return seriesDates.map((scheduled_date) => ({ scheduled_date }));
        }
        return [];
      }
      if (op === 'insertReturning') { inserted.push(data); return [{ id: 901, ...data }]; }
      if (op === 'insert') { inserted.push(data); return [1]; }
    }
    if (table === 'scheduled_service_addons') {
      if (op === 'columnInfo') return {};
      if (op === 'insert' || op === 'insertReturning') {
        if (failAddonInsert === addonInserts.length + 1) throw new Error('QA add-on insert failed');
        addonInserts.push(data);
        return [1];
      }
      if (failAddonRead) throw new Error('QA add-on read failed');
      return addonRows;
    }
    if (table === 'appointment_reminders') {
      // Only the race re-check writes here (update chains resolve via 'await').
      if (op === 'await') { reminderWrites.push(calls); return 1; }
      return null;
    }
    if (table === 'recurring_plan_alerts') {
      if (op === 'first') return null;
      if (op === 'insert' || op === 'insertReturning') { alertInserts.push(data); return [1]; }
    }
    if (table === 'system_settings') {
      if (op === 'first') return weeklyValue ? { value: weeklyValue } : null;
      return null;
    }
    if (table === 'schedule_blackout_dates') {
      if (op === 'await') return blackoutRows.map((date) => ({ date }));
      return [];
    }
    if (table === 'customers') {
      if (op === 'first') return { id: parent.customer_id || 5, active: true, deleted_at: null, service_paused_at: null, service_pause_reason: null, pipeline_stage: 'customer' };
      return [];
    }
    return null;
  };
  return { conn: makeConn(handler), inserted, alertInserts, reminderWrites, addonInserts, parent };
}

describe('runRecurringSeriesMaintenance — ongoing auto-extend', () => {
  beforeEach(() => jest.clearAllMocks());

  test.each([1, 2, 'read'])('does not register reminders when required add-on operation %s fails', async (failAddonInsert) => {
    const { conn } = ongoingScenario({
      upcomingCount: 1,
      addonRows: [
        { service_name: 'QA Scope A', estimated_price: 12 },
        { service_name: 'QA Scope B', estimated_price: 18 },
      ],
      failAddonInsert,
      failAddonRead: failAddonInsert === 'read',
    });
    await expect(runRecurringSeriesMaintenance(conn, {
      id: 22, recurring_parent_id: 10, customer_id: 5, scheduled_date: '2098-07-15',
    })).rejects.toThrow(/QA add-on (insert|read) failed/);
    // PostgreSQL rollback itself is checked in the real-database suite.
    expect(AppointmentReminders.registerAppointment).not.toHaveBeenCalled();
  });

  test('extends an ongoing series below the 2-ahead window and propagates create_invoice_on_complete from the latest sibling', async () => {
    const { conn, inserted, reminderWrites } = ongoingScenario({
      upcomingCount: 1,
      sibling: { create_invoice_on_complete: true },
    });
    await runRecurringSeriesMaintenance(conn, { id: 22, recurring_parent_id: 10, customer_id: 5, scheduled_date: '2098-07-15' });

    expect(inserted).toHaveLength(1);
    const row = inserted[0];
    expect(row.recurring_parent_id).toBe(10);
    expect(row.is_recurring).toBe(true);
    expect(row.recurring_ongoing).toBe(true);
    expect(row.status).toBe('pending');
    expect(row.scheduled_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(row.scheduled_date > '2098-07-15').toBe(true);
    // Fix (4): the extension row carries invoice-on-complete — the latest
    // non-cancelled sibling's value wins over the (false) parent template.
    expect(row.create_invoice_on_complete).toBe(true);
    // Reminder registered so the 72h/24h cron sees the new visit.
    expect(AppointmentReminders.registerAppointment).toHaveBeenCalledWith(
      901, 5, expect.stringContaining('T08:00'), 'Quarterly Pest Control',
      'recurring_auto_extend', { sendConfirmation: false, closeReminderWindows: false, fromCommittedRow: true },
    );
    // Visit still live after registration → the re-check leaves the fresh
    // reminder armed.
    expect(reminderWrites).toHaveLength(0);
  });

  test('P1: the refill inherits the parent Bill-To stamp (payer/PO) and the stamped service address', async () => {
    const { conn, inserted } = ongoingScenario({
      upcomingCount: 1,
      sibling: undefined,
      parentOverrides: {
        payer_id: 'payer-77', po_number: 'PO-4411', self_pay_override: false,
        property_id: 'prop-9',
        service_address_line1: '77 Dock St', service_address_line2: 'Unit B',
        service_address_city: 'Venice', service_address_state: 'FL',
        service_address_zip: '34285', lat: 27.0998, lng: -82.4543,
      },
    });
    await runRecurringSeriesMaintenance(conn, { id: 22, recurring_parent_id: 10, customer_id: 5, scheduled_date: '2098-07-15' });
    expect(inserted).toHaveLength(1);
    // Billing must resolve identically to the rest of the series at
    // completion (payer invoice, not the homeowner), and dispatch must roll
    // to the stamped property, not the customer's primary address.
    expect(inserted[0]).toMatchObject({
      payer_id: 'payer-77', po_number: 'PO-4411', self_pay_override: false,
      property_id: 'prop-9',
      service_address_line1: '77 Dock St', service_address_line2: 'Unit B',
      service_address_city: 'Venice', service_address_state: 'FL',
      service_address_zip: '34285', lat: 27.0998, lng: -82.4543,
    });
  });

  test('P1: an explicit self-pay override survives the refill — a customer with a default payer stays self-pay', async () => {
    const { conn, inserted } = ongoingScenario({
      upcomingCount: 1,
      sibling: undefined,
      parentOverrides: { payer_id: null, po_number: null, self_pay_override: true },
    });
    await runRecurringSeriesMaintenance(conn, { id: 22, recurring_parent_id: 10, customer_id: 5, scheduled_date: '2098-07-15' });
    expect(inserted).toHaveLength(1);
    expect(inserted[0].self_pay_override).toBe(true);
    expect(inserted[0].payer_id).toBe(null);
  });

  test('alert-route extend/convert_ongoing inserts inherit Bill-To + stamped address too (source guard)', () => {
    // The recurring-alert action route builds its extension rows through the
    // same applyStoredVisitFinancials pipeline — every spawn loop must carry
    // the Bill-To and address stamps or a payer-billed / secondary-property
    // series degrades when the operator extends it. Three legs today: the
    // alert route's extend and convert_ongoing, plus the Edit-appointment
    // visit-count top-up.
    const alertLegs = src.match(/copyBillToFields\(data, parent, cols\);\n\s*copyStampedServiceAddressFields\(data, parent, cols\);/g) || [];
    expect(alertLegs.length).toBe(3);
    expect(src).toContain('copyBillToFields(nextData, parent, cols);');
    // The extension insert's address stamp is resolved once in the cadence
    // walk (its placement, shared with the taken-hour probe) and applied to
    // the insert row.
    expect(src).toContain('copyStampedServiceAddressFields(placement, parent, cols);');
    expect(src).toContain('Object.assign(nextData, placement);');
  });

  test('P1: a series cancel landing between the refill commit and the reminder registration cannot leave an armed reminder', async () => {
    // The cancel took the per-parent lock right after the maintenance trx
    // committed: it cancelled the fresh visit, but its reminder sweep ran
    // before the post-commit registration inserted the reminder row (and the
    // DB sync trigger fired on the visit UPDATE, also before the row
    // existed). The post-registration re-check must cancel the fresh row.
    const { conn, inserted, reminderWrites } = ongoingScenario({
      upcomingCount: 1,
      sibling: undefined,
      statusAfterRegistration: 'cancelled',
    });
    await runRecurringSeriesMaintenance(conn, { id: 22, recurring_parent_id: 10, customer_id: 5, scheduled_date: '2098-07-15' });
    expect(inserted).toHaveLength(1);
    // The reminder WAS registered (registration won no ordering guarantees)…
    expect(AppointmentReminders.registerAppointment).toHaveBeenCalled();
    // …and the re-check then cancelled it for the terminal visit.
    expect(reminderWrites).toHaveLength(1);
    expect(reminderWrites[0]).toEqual(expect.arrayContaining([
      ['where', { scheduled_service_id: 901, cancelled: false }],
      ['update', expect.objectContaining({ cancelled: true })],
    ]));
  });

  test('alert-route extension registrations run the same terminal re-check (source guard)', () => {
    // The alert actions now commit their spawns under the maintenance lock
    // and run addon mirror + reminder registration + the terminal re-check
    // POST-COMMIT (maintenance pattern) — one loop covers both the extend
    // and convert_ongoing spawns, and it still closes the commit→
    // registration cancellation window via the shared helper.
    expect(src).toContain("cancelSpawnedReminderIfVisitTerminal(conn, row.id, 'recurring-alerts');");
    expect(src).toContain("cancelSpawnedReminderIfVisitTerminal(conn, spawnedVisit.scheduledServiceId, 'recurring');");
  });

  test('auto-extend books the cadence date even when another visit occupies it — never skips a slot', async () => {
    // A clash used to advance the walk to the next cadence step, so a busy
    // calendar dropped whole visits (a quarterly plan lost two quarters,
    // 2026-10-22). Hand-off off, the overlap is logged and the visit keeps
    // the plan's hour on its cadence date (Oct 15 is that date: 3rd Wednesday).
    const { conn, inserted } = ongoingScenario({
      upcomingCount: 1,
      sibling: undefined,
      clashDates: ['2098-10-15'],
    });
    await runRecurringSeriesMaintenance(conn, { id: 22, recurring_parent_id: 10, customer_id: 5, scheduled_date: '2098-07-15' });
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({ scheduled_date: '2098-10-15', window_start: '08:00' });
  });

  test('a handed-off visit the night tool placed 3 days late anchors the next extension on its due date, not the placement', async () => {
    // Every-6-weeks plan; the latest visit was handed off for Jul 15 and the
    // night tool placed it on Jul 18 (recurring_dispatch_due_date stays Jul 15,
    // no exception stamp). The next visit is Jul 15 + 42 = Aug 26, not Aug 29.
    const { conn, inserted } = ongoingScenario({
      upcomingCount: 1,
      sibling: undefined,
      parentOverrides: { recurring_pattern: 'every_6_weeks', scheduled_date: '2098-06-03' },
      latestDate: '2098-07-18',
      latestExtra: { recurring_dispatch_due_date: '2098-07-15' },
      seriesDates: ['2098-06-03', '2098-07-18'],
    });
    await runRecurringSeriesMaintenance(conn, { id: 22, recurring_parent_id: 10, customer_id: 5, scheduled_date: '2098-07-18' });
    expect(inserted).toHaveLength(1);
    expect(inserted[0].scheduled_date).toBe('2098-08-26');
  });

  test('a completion-time extend on a taken hour hands off — cadence date, no time, windowless reminder', async () => {
    const { conn, inserted } = ongoingScenario({
      upcomingCount: 1,
      sibling: undefined,
      clashDates: '*',
      colsOverrides: { window_start: {}, window_end: {}, time_window: {}, window_display: {}, route_order: {}, recurring_dispatch_due_date: {} },
    });
    await runRecurringSeriesMaintenance(conn, { id: 22, recurring_parent_id: 10, customer_id: 5, scheduled_date: '2098-07-15' });
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({
      scheduled_date: '2098-10-15', window_start: null, window_end: null, time_window: null, recurring_dispatch_due_date: '2098-10-15',
    });
    expect(AppointmentReminders.registerAppointment).toHaveBeenCalledWith(
      901, 5, '2098-10-15T08:00', 'Quarterly Pest Control',
      'recurring_auto_extend', { sendConfirmation: false, closeReminderWindows: true, fromCommittedRow: true },
    );
  });

  test('falls back to the parent template when no sibling carries the flag', async () => {
    const { conn, inserted } = ongoingScenario({
      upcomingCount: 0,
      sibling: undefined,
      parentOverrides: { create_invoice_on_complete: true },
    });
    await runRecurringSeriesMaintenance(conn, { id: 22, recurring_parent_id: 10, customer_id: 5, scheduled_date: '2098-07-15' });
    expect(inserted).toHaveLength(1);
    expect(inserted[0].create_invoice_on_complete).toBe(true);
  });

  test('the auto-extend never lands on a blacked-out day — the shared nudge walks it forward', async () => {
    const { conn, inserted } = ongoingScenario({
      upcomingCount: 1,
      sibling: undefined,
      blackoutRows: ['2098-10-15'],
    });
    await runRecurringSeriesMaintenance(conn, { id: 22, recurring_parent_id: 10, customer_id: 5, scheduled_date: '2098-07-15' });
    expect(inserted).toHaveLength(1);
    expect(inserted[0].scheduled_date).toBe('2098-10-16');
  });

  test('an add-on due on the nudged occurrence still rides the visit (blackout-aware add-on matching)', async () => {
    // The quarterly add-on is due on the raw Oct 15 occurrence; the visit is
    // nudged to Oct 16 by the one-off blackout — the add-on mirror must
    // follow it, not silently drop the line.
    const { conn, inserted, addonInserts } = ongoingScenario({
      upcomingCount: 1,
      sibling: undefined,
      blackoutRows: ['2098-10-15'],
      addonRows: [{ id: 'ad-1', service_id: 'svc-9', service_name: 'Flea Add-On', recurring_pattern: 'quarterly' }],
    });
    await runRecurringSeriesMaintenance(conn, { id: 22, recurring_parent_id: 10, customer_id: 5, scheduled_date: '2098-07-15' });
    expect(inserted).toHaveLength(1);
    expect(inserted[0].scheduled_date).toBe('2098-10-16');
    expect(addonInserts).toHaveLength(1);
    expect(addonInserts[0]).toMatchObject({ service_name: 'Flea Add-On' });
  });

  test('weekly days off (Sat+Sun closed) are honored even with skip_weekends=false — business closures beat row preferences', async () => {
    // A Saturday-anchored quarterly series (parent 2098-01-18 = 3rd Saturday,
    // latest 2098-07-19 = 3rd Saturday) puts the next candidate on Saturday
    // 2098-10-18; with schedule_weekly_days_off=[0,6] it must nudge to Monday
    // 2098-10-20 even though the row itself does not skip weekends.
    const { conn, inserted } = ongoingScenario({
      upcomingCount: 1,
      sibling: undefined,
      weeklyValue: '[0,6]',
      latestDate: '2098-07-19',
      seriesDates: ['2098-01-18', '2098-04-19', '2098-07-19'],
      parentOverrides: { scheduled_date: '2098-01-18', skip_weekends: false },
    });
    await runRecurringSeriesMaintenance(conn, { id: 22, recurring_parent_id: 10, customer_id: 5, scheduled_date: '2098-07-19' });
    expect(inserted).toHaveLength(1);
    expect(inserted[0].scheduled_date).toBe('2098-10-20');
  });

  test('a stale latest visit never seeds a past-dated child — the anchor floors to today and the walk stays future-only', async () => {
    const { conn, inserted } = ongoingScenario({
      upcomingCount: 1,
      sibling: undefined,
      latestDate: daysOut(-200),
      seriesDates: [daysOut(-380), daysOut(-290), daysOut(-200)],
    });
    await runRecurringSeriesMaintenance(conn, { id: 22, recurring_parent_id: 10, customer_id: 5, scheduled_date: daysOut(-200) });
    expect(inserted).toHaveLength(1);
    expect(inserted[0].scheduled_date > etDateString()).toBe(true);
  });

  test('does NOT extend when 2+ visits are already upcoming', async () => {
    const { conn, inserted } = ongoingScenario({ upcomingCount: 2, sibling: undefined });
    await runRecurringSeriesMaintenance(conn, { id: 22, recurring_parent_id: 10, customer_id: 5, scheduled_date: '2098-07-15' });
    expect(inserted).toHaveLength(0);
  });

  test('P1: a cancelled FUTURE visit never anchors the next extension date — the cancelled slot is refilled', async () => {
    const parent = {
      id: 10, customer_id: 5, is_recurring: true, recurring_pattern: 'quarterly',
      recurring_ongoing: true, scheduled_date: '2098-01-15',
      window_start: '08:00', window_end: '10:00',
      service_type: 'Quarterly Pest Control', time_window: 'morning', zone: 'A',
      estimated_duration_minutes: 60, skip_weekends: false, technician_id: 'tech-1',
      create_invoice_on_complete: false,
    };
    const rows = [
      { scheduled_date: '2098-01-15', status: 'completed' },
      { scheduled_date: '2098-04-15', status: 'completed' },
      { scheduled_date: '2098-07-15', status: 'completed' },
      // Cancelled FUTURE visit. Before the fix, the latest-row query had no
      // status filter, so this row became latestStr and the extension landed
      // a full cadence past it (2099-01-15) — a quarter-long service gap.
      { scheduled_date: '2098-10-15', status: 'cancelled' },
    ];
    const inserted = [];
    const handler = ({ table, calls, op, data }) => {
      if (table === 'scheduled_services') {
        if (op === 'columnInfo') return COLS;
        if (op === 'first') {
          const firstCall = calls.find((c) => c[0] === 'first');
          if (calls.some((c) => c[0] === 'count')) return { c: '1' };
          if (firstCall[1] === 'recurring_ongoing') return { recurring_ongoing: true };
          if (firstCall[1] === 'create_invoice_on_complete') return undefined;
          if (calls.some((c) => c[0] === 'orderBy')) {
            // Emulate the DB honestly: honor a whereNotIn('status', ...)
            // filter when the query carries one, then take the latest date —
            // so this test fails if the status filter is dropped again.
            const notIn = calls.find((c) => c[0] === 'whereNotIn' && c[1] === 'status');
            const visible = notIn ? rows.filter((r) => !notIn[2].includes(r.status)) : rows;
            const sorted = visible.map((r) => r.scheduled_date).sort();
            return { scheduled_date: sorted[sorted.length - 1] };
          }
          return parent;
        }
        if (op === 'await') {
          if (calls.some((c) => c[0] === 'select' && c[1] === 'scheduled_date')) {
            // The existing-dates preload already excludes cancelled rows.
            return rows
              .filter((r) => !['cancelled', 'rescheduled'].includes(r.status))
              .map((r) => ({ scheduled_date: r.scheduled_date }));
          }
          return [];
        }
        if (op === 'insertReturning') { inserted.push(data); return [{ id: 902, ...data }]; }
        if (op === 'insert') { inserted.push(data); return [1]; }
      }
      if (table === 'scheduled_service_addons') { if (op === 'columnInfo') return {}; return []; }
      if (table === 'customers') { if (op === 'first') return { id: 5, active: true, deleted_at: null, service_paused_at: null, service_pause_reason: null, pipeline_stage: 'customer' }; return []; }
    // Series-child eligibility read (technician-eligibility.js): the parent's tech is assignable.
    if (table === 'technicians') { if (op === 'first') return { id: data?.id || 't1', employment_status: 'active', field_dispatchable: true }; return []; }
      if (table === 'recurring_plan_alerts') { if (op === 'first') return null; return [1]; }
      return null;
    };
    await runRecurringSeriesMaintenance(makeConn(handler), { id: 22, recurring_parent_id: 10, customer_id: 5, scheduled_date: '2098-07-15' });
    expect(inserted).toHaveLength(1);
    // Anchored to the last LIVE visit (2098-07-15): one quarter forward
    // refills the cancelled 2098-10-15 slot instead of skipping past it.
    expect(inserted[0].scheduled_date).toBe('2098-10-15');
  });

  test('P1: a "this visit only" exception anchors extension on its cadence slot, not the moved date (ADMIN-BUG-R30)', async () => {
    const parent = {
      id: 10, customer_id: 5, is_recurring: true, recurring_pattern: 'quarterly',
      recurring_ongoing: true, scheduled_date: '2098-01-15',
      window_start: '08:00', window_end: '10:00',
      service_type: 'Quarterly Pest Control', time_window: 'morning', zone: 'A',
      estimated_duration_minutes: 60, skip_weekends: false, technician_id: 'tech-1',
      create_invoice_on_complete: false,
    };
    const rows = [
      { scheduled_date: '2098-01-15', status: 'completed' },
      { scheduled_date: '2098-04-15', status: 'completed' },
      { scheduled_date: '2098-07-15', status: 'completed' },
      // Sole upcoming visit, moved "this visit only" (rebooker.dateExceptionStamp):
      // scheduled_date is the moved date, date_exception_cadence_date is the
      // cadence slot it deviated from. Before the fix, the anchor projected
      // from 2098-11-05 (the moved date) landing the next visit in Feb 2099
      // instead of Jan 2099.
      { scheduled_date: '2098-11-05', status: 'confirmed', date_exception: true, date_exception_cadence_date: '2098-10-15' },
    ];
    const inserted = [];
    const handler = ({ table, calls, op, data }) => {
      if (table === 'scheduled_services') {
        if (op === 'columnInfo') return COLS;
        if (op === 'first') {
          const firstCall = calls.find((c) => c[0] === 'first');
          if (calls.some((c) => c[0] === 'count')) return { c: '1' };
          if (firstCall[1] === 'recurring_ongoing') return { recurring_ongoing: true };
          if (firstCall[1] === 'create_invoice_on_complete') return undefined;
          if (calls.some((c) => c[0] === 'orderBy')) {
            const notIn = calls.find((c) => c[0] === 'whereNotIn' && c[1] === 'status');
            const visible = notIn ? rows.filter((r) => !notIn[2].includes(r.status)) : rows;
            const cadencePos = (r) => r.date_exception && r.date_exception_cadence_date ? r.date_exception_cadence_date : r.scheduled_date;
            const sorted = [...visible].sort((a, b) => (cadencePos(a) < cadencePos(b) ? -1 : 1));
            return sorted[sorted.length - 1];
          }
          return parent;
        }
        if (op === 'await') {
          if (calls.some((c) => c[0] === 'select' && c[1] === 'scheduled_date')) {
            return rows
              .filter((r) => !['cancelled', 'rescheduled'].includes(r.status))
              .map((r) => ({ scheduled_date: r.scheduled_date }));
          }
          return [];
        }
        if (op === 'insertReturning') { inserted.push(data); return [{ id: 902, ...data }]; }
        if (op === 'insert') { inserted.push(data); return [1]; }
      }
      if (table === 'scheduled_service_addons') { if (op === 'columnInfo') return {}; return []; }
      if (table === 'customers') { if (op === 'first') return { id: 5, active: true, deleted_at: null, service_paused_at: null, service_pause_reason: null, pipeline_stage: 'customer' }; return []; }
      if (table === 'technicians') { if (op === 'first') return { id: data?.id || 't1', employment_status: 'active', field_dispatchable: true }; return []; }
      if (table === 'recurring_plan_alerts') { if (op === 'first') return null; return [1]; }
      return null;
    };
    await runRecurringSeriesMaintenance(makeConn(handler), { id: 22, recurring_parent_id: 10, customer_id: 5, scheduled_date: '2098-11-05' });
    expect(inserted).toHaveLength(1);
    // Expected: cadence slot (Oct 15) + 1 quarter = January 2099 — NOT
    // Nov 5 + 1 quarter (February 2099), which is what the moved date would
    // have produced. Exact day depends on the parent's nth-weekday-of-month
    // anchor (addETMonthsByWeekday), so only the MONTH is asserted here —
    // same method as the other quarterly-cadence repro tests.
    expect(inserted[0].scheduled_date.slice(0, 7)).toBe('2099-01');
  });

  test('P1: a legacy exception row with no cadence date recorded anchors on scheduled_date, never on today (ADMIN-BUG-R30 null-cadence fallback)', async () => {
    const parent = {
      id: 10, customer_id: 5, is_recurring: true, recurring_pattern: 'quarterly',
      recurring_ongoing: true, scheduled_date: '2098-01-15',
      window_start: '08:00', window_end: '10:00',
      service_type: 'Quarterly Pest Control', time_window: 'morning', zone: 'A',
      estimated_duration_minutes: 60, skip_weekends: false, technician_id: 'tech-1',
      create_invoice_on_complete: false,
    };
    const rows = [
      { scheduled_date: '2098-01-15', status: 'completed' },
      { scheduled_date: '2098-04-15', status: 'completed' },
      { scheduled_date: '2098-07-15', status: 'completed' },
      // Sole upcoming visit: a LEGACY "this visit only" exception that
      // predates the date_exception_cadence_date column — date_exception is
      // true but no cadence date was ever recorded. Must fall back to
      // scheduled_date (rebooker's own COALESCE-equivalent fallback), never
      // to today's wall-clock date (which would be far in the PAST relative
      // to this 2098 fixture and would corrupt the series).
      { scheduled_date: '2098-10-15', status: 'confirmed', date_exception: true, date_exception_cadence_date: null },
    ];
    const inserted = [];
    const handler = ({ table, calls, op, data }) => {
      if (table === 'scheduled_services') {
        if (op === 'columnInfo') return COLS;
        if (op === 'first') {
          const firstCall = calls.find((c) => c[0] === 'first');
          if (calls.some((c) => c[0] === 'count')) return { c: '1' };
          if (firstCall[1] === 'recurring_ongoing') return { recurring_ongoing: true };
          if (firstCall[1] === 'create_invoice_on_complete') return undefined;
          if (calls.some((c) => c[0] === 'orderBy')) {
            const notIn = calls.find((c) => c[0] === 'whereNotIn' && c[1] === 'status');
            const visible = notIn ? rows.filter((r) => !notIn[2].includes(r.status)) : rows;
            const cadencePos = (r) => r.date_exception && r.date_exception_cadence_date ? r.date_exception_cadence_date : r.scheduled_date;
            const sorted = [...visible].sort((a, b) => (cadencePos(a) < cadencePos(b) ? -1 : 1));
            return sorted[sorted.length - 1];
          }
          return parent;
        }
        if (op === 'await') {
          if (calls.some((c) => c[0] === 'select' && c[1] === 'scheduled_date')) {
            return rows
              .filter((r) => !['cancelled', 'rescheduled'].includes(r.status))
              .map((r) => ({ scheduled_date: r.scheduled_date }));
          }
          return [];
        }
        if (op === 'insertReturning') { inserted.push(data); return [{ id: 902, ...data }]; }
        if (op === 'insert') { inserted.push(data); return [1]; }
      }
      if (table === 'scheduled_service_addons') { if (op === 'columnInfo') return {}; return []; }
      if (table === 'customers') { if (op === 'first') return { id: 5, active: true, deleted_at: null, service_paused_at: null, service_pause_reason: null, pipeline_stage: 'customer' }; return []; }
      if (table === 'technicians') { if (op === 'first') return { id: data?.id || 't1', employment_status: 'active', field_dispatchable: true }; return []; }
      if (table === 'recurring_plan_alerts') { if (op === 'first') return null; return [1]; }
      return null;
    };
    await runRecurringSeriesMaintenance(makeConn(handler), { id: 22, recurring_parent_id: 10, customer_id: 5, scheduled_date: '2098-10-15' });
    expect(inserted).toHaveLength(1);
    // Anchored on scheduled_date (2098-10-15) + 1 quarter = January 2099 —
    // not on today's date (which is in 2026, long before this fixture's
    // window). Only the MONTH is asserted (see the nth-weekday note above).
    expect(inserted[0].scheduled_date.slice(0, 7)).toBe('2099-01');
  });

  test('the latest-anchor query pins the cancelled/rescheduled exclusion — one shared helper, every consumer (source guard)', () => {
    // The anchor lives in latestLiveSeriesVisit, consumed by EVERY writer that
    // extends a series — the maintenance auto-extend, the alert-action route,
    // and the Edit-appointment visit-count reconcile — so none of them can
    // regrow the unfiltered anchor that pushed extensions a cadence past a
    // cancelled future visit. Bump these counts when a fourth writer appears;
    // do not let one hand-roll its own anchor query.
    const helper = src.indexOf('function latestLiveSeriesVisit(');
    const helperEnd = src.indexOf('async function loadActiveSeriesDates(');
    expect(helper).toBeGreaterThan(-1);
    expect(helperEnd).toBeGreaterThan(helper);
    const helperBody = src.slice(helper, helperEnd);
    expect(helperBody).toContain(".whereNotIn('status', ['cancelled', 'rescheduled'])");
    // Orders by cadence POSITION (COALESCE date_exception_cadence_date,
    // recurring_dispatch_due_date, scheduled_date), not the raw date — a
    // "this visit only" exception row or a placed hand-off must not out-rank
    // its own cadence slot (ADMIN-BUG-R30).
    expect(helperBody).toContain(".orderBy(conn.raw(SERIES_POSITION_SQL), 'desc')");
    expect(src).toContain("const SERIES_POSITION_SQL = 'COALESCE(date_exception_cadence_date, recurring_dispatch_due_date, scheduled_date)';");
    expect(helperBody).toContain(".where('is_recurring', true)");
    // 4th consumer: planUpdateDetailsRecurrenceDates (update-details' pre-trx
    // rung-1 date peek) anchors its extend plan on the same helper.
    // Lapse-alert display also uses the shared current-series end.
    // 5th: topUpRecurringSeriesLocked's own horizon-vs-latest-booked-date
    // check (the nightly top-up loop) — extendSeriesOnceLocked's internal
    // call (moved out of runRecurringSeriesMaintenanceLocked, net zero) is
    // the completion path's existing occurrence, not a new one.
    // (Two short-lived extra consumers — isSupersededSeries' own
    // winner-selection loop and resolveTopUpProbeCandidateDate's
    // candidate-date search — were introduced and then deleted within the
    // same PR (#4782): round 3's review replaced that hand-rolled
    // ranking/billability-probe approach with a direct reuse of the
    // canonical duplicate-series guard, findActiveRecurringSeries — see
    // isDuplicateActiveSeries's own comment. Back to the 6 pre-existing
    // consumers below.)
    // 7th: seriesNextOccurrencesUnbillable (the Intelligence Bar / customer-page
    // lane edit asks the top-up's own billable verdict for the next
    // occurrences) anchors its cadence walk on the same helper, read-only.
    // 8th: planReplacedVisits (a customer's frequency change) asks the same
    // helper for the latest live visit BEFORE the pending ones it may replace
    // (its exceptIds argument), read-only: the estimate that decides whether
    // the first pending visit stays. The extension itself anchors as before.
    expect((src.match(/await latestLiveSeriesVisit\(/g) || []).length).toBe(7);
    // The lapse-alert display reads the same helper through freshPlanReads (its 8th consumer).
    expect((src.match(/latestLive: \(parentId\) => latestLiveSeriesVisit\(/g) || []).length).toBe(1);
    // The occupied-dates preload is shared the same way — same 4th consumer.
    expect((src.match(/await loadActiveSeriesDates\(/g) || []).length).toBe(4);
  });

  test('rolls back when the series was stopped while processing (race re-check)', async () => {
    const { conn, inserted } = ongoingScenario({ upcomingCount: 1, sibling: undefined, stillOngoing: false });
    await runRecurringSeriesMaintenance(conn, { id: 22, recurring_parent_id: 10, customer_id: 5, scheduled_date: '2098-07-15' });
    // Pre-insert re-check reads recurring_ongoing=false → no insert at all.
    expect(inserted).toHaveLength(0);
    expect(AppointmentReminders.registerAppointment).not.toHaveBeenCalled();
  });
});

// Stateful scenario for the concurrency test: the upcoming count and the
// existing-dates set both reflect rows inserted so far, so a run that reads
// AFTER a prior run committed sees the fresh visit and no-ops. Starts one
// visit ahead (upcoming = 1) so the first run extends and the second must not.
function concurrentScenario() {
  const parent = {
    id: 10, customer_id: 5, is_recurring: true, recurring_pattern: 'quarterly',
    recurring_ongoing: true, scheduled_date: '2098-01-15',
    window_start: '08:00', window_end: '10:00',
    service_type: 'Quarterly Pest Control', time_window: 'morning', zone: 'A',
    estimated_duration_minutes: 60, skip_weekends: false, technician_id: 'tech-1',
    create_invoice_on_complete: false,
  };
  const inserted = [];
  const baseDates = ['2098-01-15', '2098-04-15', '2098-07-15'];
  const allDates = () => [...baseDates, ...inserted.map((d) => d.scheduled_date)];
  const handler = ({ table, calls, op, data }) => {
    if (table === 'scheduled_services') {
      if (op === 'columnInfo') return COLS;
      if (op === 'first') {
        const firstCall = calls.find((c) => c[0] === 'first');
        // upcoming count reflects the visits inserted so far.
        if (calls.some((c) => c[0] === 'count')) return { c: String(1 + inserted.length) };
        if (firstCall[1] === 'recurring_ongoing') return { recurring_ongoing: true };
        if (firstCall[1] === 'create_invoice_on_complete') return undefined;
        if (calls.some((c) => c[0] === 'orderBy')) {
          const sorted = allDates().slice().sort();
          return { scheduled_date: sorted[sorted.length - 1] };
        }
        return parent;
      }
      if (op === 'await') {
        if (calls.some((c) => c[0] === 'select' && c[1] === 'scheduled_date')) {
          return allDates().map((scheduled_date) => ({ scheduled_date }));
        }
        return [];
      }
      if (op === 'insertReturning') { const row = { id: 900 + inserted.length, ...data }; inserted.push(data); return [row]; }
      if (op === 'insert') { inserted.push(data); return [1]; }
    }
    if (table === 'scheduled_service_addons') { if (op === 'columnInfo') return {}; return []; }
    if (table === 'customers') { if (op === 'first') return { id: 5, active: true, deleted_at: null, service_paused_at: null, service_pause_reason: null, pipeline_stage: 'customer' }; return []; }
    // Series-child eligibility read (technician-eligibility.js): the parent's tech is assignable.
    if (table === 'technicians') { if (op === 'first') return { id: data?.id || 't1', employment_status: 'active', field_dispatchable: true }; return []; }
    if (table === 'recurring_plan_alerts') { if (op === 'first') return null; return [1]; }
    return null;
  };
  return { handler, inserted };
}

describe('runRecurringSeriesMaintenance — concurrency (P0: no duplicate billable visits)', () => {
  beforeEach(() => jest.clearAllMocks());

  test('two concurrent maintenance runs on the same parent insert exactly one visit', async () => {
    const { handler, inserted } = concurrentScenario();
    // Shared mutex = the per-parent pg_advisory_xact_lock: overlapping
    // transactions run one at a time, so the loser re-reads the winner's
    // committed insert (upcoming now 2) and no-ops.
    const mutex = { tail: Promise.resolve() };
    const conn = makeConn(handler, { mutex });
    await Promise.all([
      runRecurringSeriesMaintenance(conn, { id: 22, recurring_parent_id: 10, customer_id: 5, scheduled_date: '2098-07-15' }),
      runRecurringSeriesMaintenance(conn, { id: 23, recurring_parent_id: 10, customer_id: 5, scheduled_date: '2098-07-15' }),
    ]);
    expect(inserted).toHaveLength(1);
  });

  test('serialization + re-read is load-bearing: the maintenance opens a transaction and locks per parent', () => {
    // The upcoming-count / existing-dates reads must run INSIDE the locked
    // transaction, else two runs both read upcoming=1 and both insert.
    expect(src).toMatch(/pg_advisory_xact_lock\(hashtext\(\?\), hashtext\(\?::text\)\)/);
    expect(src).toContain("'recurring-series-maintenance'");
    // Plain-db callers get a transaction opened for the maintenance block;
    // a caller already inside a transaction is reused as-is.
    expect(src).toContain('conn.isTransaction');
    expect(src).toContain('await conn.transaction(runLocked)');
  });
});

describe('runRecurringSeriesMaintenance — fixed plan end-of-plan alert', () => {
  test('queues a plan_ending alert when the last fixed visit completes', async () => {
    const { conn, inserted, alertInserts } = ongoingScenario({
      upcomingCount: 0,
      sibling: undefined,
      parentOverrides: { recurring_ongoing: false },
    });
    await runRecurringSeriesMaintenance(conn, { id: 22, recurring_parent_id: 10, customer_id: 5, scheduled_date: '2098-07-15' });
    expect(inserted).toHaveLength(0);
    expect(alertInserts).toHaveLength(1);
    expect(alertInserts[0]).toMatchObject({
      recurring_parent_id: 10,
      customer_id: 5,
      alert_type: 'plan_ending',
      last_visit_date: '2098-07-15',
      remaining_visits: 0,
    });
  });

  test('a plan capped from Edit appointment stops extending — the last visit completing adds nothing', async () => {
    // Setting a visit count in the Edit appointment modal clears
    // recurring_ongoing series-wide and trims the surplus rows. The plan is
    // then a FIXED plan, so the auto-extend branch must not fire even though
    // it is below the 2-ahead window a live ongoing plan would refill at —
    // otherwise the capped visits reappear on the next completion.
    const { conn, inserted, alertInserts } = ongoingScenario({
      upcomingCount: 1,
      sibling: undefined,
      parentOverrides: { recurring_ongoing: false },
    });
    await runRecurringSeriesMaintenance(conn, { id: 22, recurring_parent_id: 10, customer_id: 5, scheduled_date: '2098-07-15' });
    expect(inserted).toHaveLength(0);
    // One visit still ahead, so it is not end-of-plan yet either.
    expect(alertInserts).toHaveLength(0);
  });

  test('no-ops on a non-recurring row', async () => {
    const handler = ({ table, op }) => {
      if (op === 'columnInfo') return COLS;
      if (op === 'first') return { id: 30, is_recurring: false };
      return null;
    };
    await expect(runRecurringSeriesMaintenance(makeConn(handler), { id: 30, customer_id: 5, scheduled_date: '2098-07-15' }))
      .resolves.toBeUndefined();
  });
});

describe('recurring-alerts derived scan — exhausted ongoing plans (source guards)', () => {
  test('scans ongoing parents with zero upcoming visits and surfaces ongoing_plan_exhausted', () => {
    expect(src).toContain("alertType: 'ongoing_plan_exhausted'");
    expect(src).toContain(".where('s.recurring_ongoing', true)");
    expect(src).toContain('.whereNotExists(function () {');
  });

  test('fixed-plan derived scan is unchanged (still excludes ongoing parents)', () => {
    expect(src).toContain("this.where('s.recurring_ongoing', false).orWhereNull('s.recurring_ongoing');");
    expect(src).toContain("alertType: 'plan_ending_soon'");
  });

  test('exhausted alerts reuse the derived-<parentId> id shape the action route parses', () => {
    // Both derived alert types must share the `derived-${plan.id}` id so
    // POST /recurring-alerts/:id/action (extend / convert_ongoing) works.
    const matches = src.match(/id: `derived-\$\{plan\.id\}`/g) || [];
    expect(matches.length).toBe(2);
  });

  test('both derived scans deduplicate only queue rows belonging to the current owner', () => {
    const route = src.slice(src.indexOf("router.get('/recurring-alerts'"), src.indexOf("router.post('/recurring-alerts/:id/action'"));
    // Open queue rows are read once and keyed by plan AND customer.
    expect(route).toContain(".map((row) => `${row.recurring_parent_id}:${row.customer_id}`)");
    expect(route).toContain('const hasOpenQueueRow = (plan) => openQueueKeys.has(`${plan.id}:${plan.customer_id}`);');
    // Both derived lists (ending soon, run dry) leave out a plan that already has its queue row.
    expect(route.match(/ && !hasOpenQueueRow\(p\)\)/g) || []).toHaveLength(2);
    expect(route).not.toContain("where({ recurring_parent_id: plan.id }).whereNull('resolved_at').first()");
    expect(route).not.toMatch(/openQueueKeys\.has\(`\$\{plan\.id\}`\)/);
  });

  test('schedule status route still runs the maintenance after completion', () => {
    expect(src).toContain('await runRecurringSeriesMaintenance(db, svc);');
  });
});

// Stateful scenario for the alert-action tests: series rows, the parent's
// recurring_ongoing flag, and the alert row all live in shared mutable state,
// and the handler answers the anchor / occupied-dates / upcoming-count
// queries DB-honestly (whereNotIn + status/date filters applied) — so a
// second run sees exactly what the first committed. Dates live in 2098 so
// the honest today-or-later upcoming math never rots.
// `customer` = the customers row the billable-amount gate reads; null (the
// default for the older scenarios) models an unreadable customer, which skips
// the gate exactly as the make-recurring spawn does.
function alertActionScenario({ parentOverrides = {}, seriesRows = [], alertRow = null, clashDates = [], customer = null, decision = null, weeklyValue = null, blackoutRows = [], colsOverrides = {} } = {}) {
  const state = {
    parent: {
      id: 10, customer_id: 5, is_recurring: true, recurring_pattern: 'quarterly',
      recurring_ongoing: false, status: 'completed', scheduled_date: '2098-01-15',
      window_start: '08:00', window_end: '10:00',
      service_type: 'Quarterly Pest Control', time_window: 'morning', zone: 'A',
      estimated_duration_minutes: 60, skip_weekends: false, technician_id: 'tech-1',
      create_invoice_on_complete: false,
      ...parentOverrides,
    },
    alert: alertRow ? { customer_id: 5, ...alertRow } : null,
    insertedVisits: [],
    auditInserts: [],
    activityInserts: [],
    flagWrites: [],
  };
  const liveRows = () => [
    ...seriesRows,
    ...state.insertedVisits.map((v) => ({ scheduled_date: v.scheduled_date, status: v.status })),
  ];
  const today = etDateString();
  const upcomingCount = () => liveRows()
    .filter((r) => ['pending', 'confirmed'].includes(r.status) && r.scheduled_date >= today)
    .length;
  const statusVisible = (calls, rows) => {
    const notIn = calls.find((c) => c[0] === 'whereNotIn' && c[1] === 'status');
    const inStatuses = calls.find((c) => c[0] === 'whereIn' && c[1] === 'status');
    return rows.filter(r => (!notIn || !notIn[2].includes(r.status))
      && (!inStatuses || inStatuses[2].includes(r.status)));
  };
  const handler = ({ table, calls, op, data }) => {
    if (table === 'scheduled_services') {
      if (op === 'columnInfo') return { ...COLS, ...colsOverrides };
      if (op === 'first') {
        const firstCall = calls.find((c) => c[0] === 'first');
        if (calls.some((c) => c[0] === 'count')) return { c: String(upcomingCount()) };
        if (firstCall[1] === 'recurring_ongoing') return { recurring_ongoing: !!state.parent.recurring_ongoing };
        if (calls.some(([op, fields]) => op === 'where' && fields?.status === 'completed')) {
          return [state.parent, ...seriesRows].find(row => row.status === 'completed');
        }
        if (firstCall[1] === 'create_invoice_on_complete') return undefined;
        // Post-registration terminal re-check: visit still live.
        if (firstCall[1] === 'status' && !calls.some((c) => c[0] === 'orderBy')) return { status: 'pending' };
        if (calls.some((c) => c[0] === 'orderBy')) {
          // DB-honest anchor: honor the status filter, then latest date — so
          // these tests fail if the shared filtered anchor is dropped again.
          const sorted = statusVisible(calls, liveRows()).sort((a, b) => a.scheduled_date.localeCompare(b.scheduled_date));
          return sorted.at(-1);
        }
        return { ...state.parent };
      }
      if (op === 'await') {
        const update = calls.find((c) => c[0] === 'update');
        if (update) {
          state.flagWrites.push(calls);
          if (update[1] && update[1].recurring_ongoing === false) {
            let cleared = 0;
            if (state.parent.recurring_ongoing) { state.parent.recurring_ongoing = false; cleared++; }
            for (const v of state.insertedVisits) {
              if (v.recurring_ongoing) { v.recurring_ongoing = false; cleared++; }
            }
            return cleared;
          }
          if (update[1] && update[1].recurring_ongoing === true) { state.parent.recurring_ongoing = true; return 1; }
          return 1;
        }
        if (calls.some((c) => c[0] === 'whereRaw')) {
          // Global occupancy probe (findConflictingVisits): clash when
          // scripted ('*' = all, function = predicate), else clear.
          const dateWhere = calls.find((c) => c[0] === 'where' && c[1] === 'scheduled_date');
          const probed = dateWhere ? dateWhere[2] : null;
          const clashes = typeof clashDates === 'function'
            ? clashDates(probed)
            : (clashDates === '*' || clashDates.includes(probed));
          return clashes ? [{ id: 'occupied-1' }] : [];
        }
        if (calls.some((c) => c[0] === 'select' && c[1] === 'scheduled_date')) {
          return statusVisible(calls, liveRows()).map((r) => ({ scheduled_date: r.scheduled_date }));
        }
        return [];
      }
      if (op === 'insertReturning' || op === 'insert') {
        const row = { id: 900 + state.insertedVisits.length, ...data };
        state.insertedVisits.push(data);
        return op === 'insertReturning' ? [row] : [row.id];
      }
    }
    if (table === 'scheduled_service_addons') { if (op === 'columnInfo') return {}; return []; }
    // Series-child eligibility read (technician-eligibility.js): the parent's tech is assignable.
    if (table === 'technicians') { if (op === 'first') return { id: data?.id || 't1', employment_status: 'active', field_dispatchable: true }; return []; }
    if (table === 'recurring_plan_alerts') {
      if (calls.some(c => c[0] === 'whereNotNull' && c[1] === 'resolved_at')) return decision;
      if (op === 'first') return state.alert ? { ...state.alert } : null;
      if (op === 'await') {
        const update = calls.find((c) => c[0] === 'update');
        if (update && state.alert) { Object.assign(state.alert, update[1]); return 1; }
        return 1;
      }
      if (op === 'insert' || op === 'insertReturning') { state.auditInserts.push(data); return [1]; }
    }
    if (table === 'activity_log') { state.activityInserts.push(data); return [1]; }
    if (table === 'system_settings') return op === 'first' && weeklyValue ? { value: weeklyValue } : null;
    if (table === 'schedule_blackout_dates') return op === 'await' ? blackoutRows.map((date) => ({ date })) : [];
    if (table === 'customers') {
      // Eligibility selects identity; financial reads below retain the
      // separately supplied billing fixture for these extension scenarios.
      if (calls.some((c) => c[0] === 'first' && c[1] === 'id')) {
        if (customer?.active === false || customer?.deleted_at
          || ['churned', 'past_customer', 'dormant'].includes(customer?.pipeline_stage)) return null;
        return { id: 5 };
      }
      return op === 'first' ? customer : [];
    }
    return null;
  };
  return { state, handler };
}

describe('runRecurringAlertAction — billable-amount gate on extend / convert_ongoing (Codex P1)', () => {
  beforeEach(() => jest.clearAllMocks());
  const unpricedCustomer = { id: 5, billing_mode: null, monthly_rate: 0, waveguard_tier: null, per_application_fee: null };
  const rows = [
    { scheduled_date: '2098-01-15', status: 'completed' },
    { scheduled_date: '2098-04-15', status: 'completed' },
  ];
  const alert = (id) => ({ id, recurring_parent_id: 10, alert_type: 'plan_ending', resolved_at: null });

  test('extend refuses an unpriced, zero-rate plan — nothing inserted, alert left open', async () => {
    const { state, handler } = alertActionScenario({ seriesRows: rows, customer: unpricedCustomer, alertRow: alert(60) });
    await expect(runRecurringAlertAction(makeConn(handler), { idParam: '60', action: 'extend', count: 2, adminUserId: 'admin-1' }))
      .rejects.toMatchObject({ statusCode: 409, code: 'RECURRING_WITHOUT_BILLABLE_AMOUNT' });
    expect(state.insertedVisits).toHaveLength(0);
    expect(state.alert.resolved_at).toBeNull();
  });

  test('convert_ongoing is gated the same way', async () => {
    const { state, handler } = alertActionScenario({ seriesRows: rows, customer: unpricedCustomer, alertRow: alert(61) });
    await expect(runRecurringAlertAction(makeConn(handler), { idParam: '61', action: 'convert_ongoing', count: undefined, adminUserId: 'admin-1' }))
      .rejects.toMatchObject({ code: 'RECURRING_WITHOUT_BILLABLE_AMOUNT' });
    expect(state.insertedVisits).toHaveLength(0);
  });

  test('a priced plan with the create-invoice stamp extends; dues cover a rated member', async () => {
    const priced = alertActionScenario({
      seriesRows: rows, customer: unpricedCustomer, alertRow: alert(62),
      parentOverrides: { estimated_price: '185.00', create_invoice_on_complete: true },
    });
    const out = await runRecurringAlertAction(makeConn(priced.handler), { idParam: '62', action: 'extend', count: 2, adminUserId: 'admin-1' });
    expect(out.status).toBe(200);
    expect(priced.state.insertedVisits).toHaveLength(2);
    const member = alertActionScenario({
      seriesRows: rows, alertRow: alert(63),
      customer: { id: 5, billing_mode: 'monthly_membership', monthly_rate: 120, waveguard_tier: 'silver', per_application_fee: null },
    });
    await runRecurringAlertAction(makeConn(member.handler), { idParam: '63', action: 'extend', count: 2, adminUserId: 'admin-1' });
    expect(member.state.insertedVisits).toHaveLength(2);
  });
});

// Codex pre-push audit P1 (round 14): the spawned-row addon-restack loop at
// the end of runRecurringAlertAction called resolveSeriesExtensionPriceTemplate
// + loadDiscountCapsById once PER spawned row, even though parent (and its
// id) never change across that loop. Two OTHER, pre-existing call sites in
// this same action also read the discounts table once per placed date — the
// primary row's own applyDiscountStackRestack call in the extend/convert_
// ongoing insertion loop (round 14 left this "a different, unauthorized
// seam"; slice 4 of #4405 is that follow-up — now hoisted, below), and
// seriesExtensionUnbillable's own (already-hoisted, per round-14's OTHER
// fix) read, invoked once per date because this loop always calls it with a
// single-element `dates` array (still out of scope: a genuinely different
// per-date control-flow seam, not a loop-invariant read). A 2-date extend's
// TOTAL is now 4 reads: 1 hoisted extend-loop read (was 2) + 2 from
// seriesExtensionUnbillable (untouched) + 1 from the spawned-row loop
// (already hoisted at round 14). Traced and confirmed empirically
// (DIAGNOSTIC run) before being pinned, since this action's control flow is
// too deep to get right by inspection alone.
describe('runRecurringAlertAction — spawned-row discount-cap read count (Codex P1, round 14; slice 4 of #4405)', () => {
  beforeEach(() => {
    delete process.env.GATE_DISCOUNT_STACKING;
    jest.clearAllMocks();
  });

  function twoDateExtendScenario() {
    const rows = [
      { scheduled_date: '2098-01-15', status: 'completed' },
      { scheduled_date: '2098-04-15', status: 'completed' },
    ];
    const { state, handler } = alertActionScenario({
      seriesRows: rows, alertRow: { id: 70, recurring_parent_id: 10, alert_type: 'plan_ending', resolved_at: null },
      customer: { id: 5, billing_mode: null, monthly_rate: 0, waveguard_tier: null, per_application_fee: null },
      parentOverrides: {
        estimated_price: '185.00', create_invoice_on_complete: true,
        line_discount_id: 'ld1', line_discount_type: 'percentage', line_discount_amount: 10,
      },
    });
    const discountCalls = [];
    const wrapped = (ctx) => {
      if (ctx.table === 'discounts') {
        discountCalls.push((ctx.calls.find((c) => c[0] === 'whereIn') || [])[2] || null);
        return [];
      }
      return handler(ctx);
    };
    return { state, conn: makeConn(wrapped), discountCalls };
  }

  test('gate off: no discounts table reads at all', async () => {
    const { state, conn, discountCalls } = twoDateExtendScenario();
    const out = await runRecurringAlertAction(conn, { idParam: '70', action: 'extend', count: 2, adminUserId: 'admin-1' });
    expect(out.status).toBe(200);
    expect(state.insertedVisits).toHaveLength(2);
    expect(discountCalls).toHaveLength(0);
  });

  test('gate on: the extend loop itself now reads the discount-cap set ONCE for both its own dates (4 total, not 5)', async () => {
    process.env.GATE_DISCOUNT_STACKING = 'true';
    try {
      const { state, conn, discountCalls } = twoDateExtendScenario();
      const out = await runRecurringAlertAction(conn, { idParam: '70', action: 'extend', count: 2, adminUserId: 'admin-1' });
      expect(out.status).toBe(200);
      expect(state.insertedVisits).toHaveLength(2);
      expect(discountCalls).toHaveLength(4);
      expect(discountCalls.every((ids) => ids && ids.includes('ld1'))).toBe(true);
    } finally {
      delete process.env.GATE_DISCOUNT_STACKING;
    }
  });

  // convert_ongoing shares the SAME hoisted extensionPriceParent/discountCaps
  // (both branches read them once, before either loop — see the callsite's
  // own comment) and the same spawned-row post-loop restack. 0 upcoming
  // visits tops up to 3 (need = 3 - 0), so this exercises the identical
  // 3-date shape the extend test exercises with 2.
  test('gate on: convert_ongoing also reads the discount-cap set ONCE for its own 3-date top-up', async () => {
    process.env.GATE_DISCOUNT_STACKING = 'true';
    try {
      const { state, handler } = alertActionScenario({
        seriesRows: [], alertRow: { id: 71, recurring_parent_id: 10, alert_type: 'ongoing_plan_exhausted', resolved_at: null },
        customer: { id: 5, billing_mode: null, monthly_rate: 0, waveguard_tier: null, per_application_fee: null },
        parentOverrides: {
          estimated_price: '185.00', create_invoice_on_complete: true,
          line_discount_id: 'ld1', line_discount_type: 'percentage', line_discount_amount: 10,
        },
      });
      const discountCalls = [];
      const wrapped = (ctx) => {
        if (ctx.table === 'discounts') {
          discountCalls.push((ctx.calls.find((c) => c[0] === 'whereIn') || [])[2] || null);
          return [];
        }
        return handler(ctx);
      };
      const out = await runRecurringAlertAction(makeConn(wrapped), { idParam: '71', action: 'convert_ongoing', count: undefined, adminUserId: 'admin-1' });
      expect(out.status).toBe(200);
      expect(state.insertedVisits).toHaveLength(3);
      // 1 hoisted convert_ongoing-loop read + 3 from seriesExtensionUnbillable
      // (untouched, per-date) + 1 from the spawned-row loop (already hoisted).
      expect(discountCalls).toHaveLength(5);
      expect(discountCalls.every((ids) => ids && ids.includes('ld1'))).toBe(true);
    } finally {
      delete process.env.GATE_DISCOUNT_STACKING;
    }
  });
});

describe('runRecurringAlertAction — locked + idempotent alert actions (P0)', () => {
  beforeEach(() => jest.clearAllMocks());

  test('P0: two concurrent extend clicks on the same alert insert exactly ONE set of visits — the loser no-ops on the resolved alert', async () => {
    const { state, handler } = alertActionScenario({
      seriesRows: [
        { scheduled_date: '2098-01-15', status: 'completed' },
        { scheduled_date: '2098-04-15', status: 'completed' },
        { scheduled_date: '2098-07-15', status: 'completed' },
      ],
      alertRow: { id: 55, recurring_parent_id: 10, alert_type: 'plan_ending', resolved_at: null },
    });
    // Shared mutex = the per-parent maintenance advisory lock: the loser's
    // transaction re-reads the alert AFTER the winner committed its inserts
    // and stamped resolved_at, and no-ops instead of double-inserting.
    const mutex = { tail: Promise.resolve() };
    const conn = makeConn(handler, { mutex });
    const [a, b] = await Promise.all([
      runRecurringAlertAction(conn, { idParam: '55', action: 'extend', count: 1, adminUserId: 'admin-1' }),
      runRecurringAlertAction(conn, { idParam: '55', action: 'extend', count: 1, adminUserId: 'admin-1' }),
    ]);
    expect(state.insertedVisits).toHaveLength(1);
    expect(state.insertedVisits[0]).toMatchObject({
      recurring_parent_id: 10, is_recurring: true, status: 'pending',
    });
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const bodies = [a.body, b.body];
    expect(bodies.filter((x) => x.created === 1)).toHaveLength(1);
    expect(bodies.filter((x) => x.alreadyResolved && x.created === 0)).toHaveLength(1);
    expect(state.alert.resolved_action).toBe('extend');
    // Exactly one reminder registered (post-commit), for the one insert.
    expect(AppointmentReminders.registerAppointment).toHaveBeenCalledTimes(1);
    expect(AppointmentReminders.registerAppointment).toHaveBeenCalledWith(
      900, 5, expect.stringContaining('T08:00'), 'Quarterly Pest Control',
      'recurring_alert_action', { sendConfirmation: false, closeReminderWindows: false, fromCommittedRow: true },
    );
  });

  test('P0: let_lapse on an exhausted ONGOING plan clears recurring_ongoing series-wide in the locked trx — and a later stale completion cannot re-extend or re-bill', async () => {
    const seriesRows = [
      { scheduled_date: '2098-01-15', status: 'completed' },
      { scheduled_date: '2098-04-15', status: 'completed' },
      { scheduled_date: '2098-07-15', status: 'completed' },
    ];
    // Control: with the flag still set, completing a stale retained visit
    // DOES auto-extend — this is the re-bill chain let_lapse must disarm.
    const armed = alertActionScenario({ parentOverrides: { recurring_ongoing: true }, seriesRows });
    await runRecurringSeriesMaintenance(makeConn(armed.handler), {
      id: 22, recurring_parent_id: 10, customer_id: 5, scheduled_date: '2098-07-15',
    });
    expect(armed.state.insertedVisits).toHaveLength(1);

    // let_lapse (derived ongoing_plan_exhausted id) stops the plan…
    const { state, handler } = alertActionScenario({ parentOverrides: { recurring_ongoing: true }, seriesRows });
    const conn = makeConn(handler);
    const out = await runRecurringAlertAction(conn, { idParam: 'derived-00000000-0000-4000-8000-000000000010', action: 'let_lapse', count: undefined, adminUserId: 'admin-1' });
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ success: true, action: 'let_lapse', created: 0 });
    expect(state.insertedVisits).toHaveLength(0);
    expect(state.parent.recurring_ongoing).toBe(false);
    // …series-wide (parent OR children) and only rows still flagged, in the
    // same locked transaction as the alert resolution.
    const clear = state.flagWrites.find((calls) => calls.some((c) => c[0] === 'update' && c[1] && c[1].recurring_ongoing === false));
    expect(clear).toBeDefined();
    expect(clear).toEqual(expect.arrayContaining([
      ['whereFn', [['where', 'id', '00000000-0000-4000-8000-000000000010'], ['orWhere', 'recurring_parent_id', '00000000-0000-4000-8000-000000000010']]],
      ['where', 'recurring_ongoing', true],
    ]));
    // Resolution audit row + the plan-stop activity stamp.
    expect(state.auditInserts).toHaveLength(1);
    expect(state.auditInserts[0]).toMatchObject({ recurring_parent_id: '00000000-0000-4000-8000-000000000010', resolved_action: 'let_lapse' });
    expect(state.activityInserts).toHaveLength(1);
    expect(state.activityInserts[0]).toMatchObject({ action: 'recurring_plan_stopped', customer_id: 5 });

    // …so the derived exhausted scan (pinned above: requires
    // recurring_ongoing=true) can no longer resurrect the alert, and the
    // stale completion now takes the FIXED branch: an alert at most, never a
    // fresh billable visit.
    await runRecurringSeriesMaintenance(makeConn(handler), {
      id: 22, recurring_parent_id: 10, customer_id: 5, scheduled_date: '2098-07-15',
    });
    expect(state.insertedVisits).toHaveLength(0);
  });

  test('let_lapse on a FIXED plan stays a pure alert-resolve (no flag rows matched, no stop stamp)', async () => {
    const { state, handler } = alertActionScenario({
      seriesRows: [{ scheduled_date: '2098-07-15', status: 'completed' }],
      alertRow: { id: 56, recurring_parent_id: 10, alert_type: 'plan_ending', resolved_at: null },
    });
    const out = await runRecurringAlertAction(makeConn(handler), { idParam: '56', action: 'let_lapse', count: undefined, adminUserId: null });
    expect(out.status).toBe(200);
    expect(state.insertedVisits).toHaveLength(0);
    expect(state.alert.resolved_action).toBe('let_lapse');
    // The clear matched zero rows (recurring_ongoing already false), so no
    // plan-stop activity line is written — fixed plans have no auto-extend
    // exposure to disarm (the maintenance fixed branch only inserts alerts).
    expect(state.activityInserts).toHaveLength(0);
  });

  test('P1: a cancelled FUTURE visit never anchors the alert-route extension — the cancelled slot is refilled', async () => {
    const { state, handler } = alertActionScenario({
      seriesRows: [
        { scheduled_date: '2098-01-15', status: 'completed' },
        { scheduled_date: '2098-04-15', status: 'completed' },
        { scheduled_date: '2098-07-15', status: 'completed' },
        // Before the fix the alert route's anchor had no status filter, so
        // this row anchored the extension and pushed it to 2099-01-15 — a
        // quarter-long gap instead of refilling the cancelled slot.
        { scheduled_date: '2098-10-15', status: 'cancelled' },
      ],
      alertRow: { id: 57, recurring_parent_id: 10, alert_type: 'plan_ending', resolved_at: null },
    });
    const out = await runRecurringAlertAction(makeConn(handler), { idParam: '57', action: 'extend', count: 1, adminUserId: null });
    expect(out.status).toBe(200);
    expect(out.body.created).toBe(1);
    expect(state.insertedVisits).toHaveLength(1);
    expect(state.insertedVisits[0].scheduled_date).toBe('2098-10-15');
  });

  test('extend on a long-stalled series never inserts past-dated visits (anchor floors to today)', async () => {
    const { state, handler } = alertActionScenario({
      seriesRows: [
        { scheduled_date: daysOut(-290), status: 'completed' },
        { scheduled_date: daysOut(-200), status: 'completed' },
      ],
      alertRow: { id: 59, recurring_parent_id: 10, alert_type: 'plan_ending', resolved_at: null },
    });
    const out = await runRecurringAlertAction(makeConn(handler), { idParam: '59', action: 'extend', count: 2, adminUserId: null });
    expect(out.status).toBe(200);
    expect(out.body.created).toBe(2);
    expect(state.insertedVisits).toHaveLength(2);
    for (const v of state.insertedVisits) {
      expect(v.scheduled_date > etDateString()).toBe(true);
    }
  });

  test('the alert-route extension books a cadence date another visit occupies — never skips a slot', async () => {
    const { state, handler } = alertActionScenario({
      seriesRows: [
        { scheduled_date: '2098-01-15', status: 'completed' },
        { scheduled_date: '2098-04-15', status: 'completed' },
        { scheduled_date: '2098-07-15', status: 'completed' },
      ],
      alertRow: { id: 60, recurring_parent_id: 10, alert_type: 'plan_ending', resolved_at: null },
      clashDates: '*',
    });
    const out = await runRecurringAlertAction(makeConn(handler), { idParam: '60', action: 'extend', count: 2, adminUserId: null });
    expect(out.status).toBe(200);
    expect(state.insertedVisits.map((v) => v.scheduled_date)).toEqual(['2098-10-15', '2099-01-21']);
    for (const v of state.insertedVisits) expect(v.window_start).toBe('08:00');
  });

  test('the alert-route extension hands a taken hour off and registers the windowless reminder, not the plan hour', async () => {
    const { state, handler } = alertActionScenario({
      seriesRows: [
        { scheduled_date: '2098-01-15', status: 'completed' },
        { scheduled_date: '2098-04-15', status: 'completed' },
        { scheduled_date: '2098-07-15', status: 'completed' },
      ],
      alertRow: { id: 64, recurring_parent_id: 10, alert_type: 'plan_ending', resolved_at: null },
      clashDates: '*',
      colsOverrides: { window_start: {}, window_end: {}, time_window: {}, window_display: {}, route_order: {}, recurring_dispatch_due_date: {} },
    });
    const out = await runRecurringAlertAction(makeConn(handler), { idParam: '64', action: 'extend', count: 1, adminUserId: null });
    expect(out.status).toBe(200);
    expect(state.insertedVisits).toHaveLength(1);
    expect(state.insertedVisits[0]).toMatchObject({
      scheduled_date: '2098-10-15', window_start: null, window_end: null, time_window: null, recurring_dispatch_due_date: '2098-10-15',
    });
    expect(AppointmentReminders.registerAppointment).toHaveBeenCalledWith(
      900, 5, '2098-10-15T08:00', expect.any(String),
      'recurring_alert_action', { sendConfirmation: false, closeReminderWindows: true, fromCommittedRow: true },
    );
  });

  test('P0: a PARTIAL extension throws (all-or-nothing) — the alert stays unresolved and no shortfall can overbook a retry', async () => {
    // Only the first candidate (Oct 15) is placeable; the business is closed
    // from the next day through every later cadence step the walk may try.
    // Committing the partial and leaving the alert open would overbook on
    // retry (the UI resubmits the FULL count) — the action must throw so the
    // trx rolls the partial insert back and the retry starts clean.
    const closed = [];
    for (let d = new Date(Date.UTC(2098, 9, 16)); d <= new Date(Date.UTC(2112, 11, 31)); d.setUTCDate(d.getUTCDate() + 1)) {
      closed.push(d.toISOString().slice(0, 10));
    }
    const { state, handler } = alertActionScenario({
      seriesRows: [
        { scheduled_date: '2098-04-15', status: 'completed' },
        { scheduled_date: '2098-07-15', status: 'completed' },
      ],
      alertRow: { id: 62, recurring_parent_id: 10, alert_type: 'plan_ending', resolved_at: null },
      blackoutRows: closed,
    });
    await expect(
      runRecurringAlertAction(makeConn(handler), { idParam: '62', action: 'extend', count: 3, adminUserId: null }),
    ).rejects.toMatchObject({ statusCode: 409, isOperational: true, code: 'EXTENSION_SHORTFALL' });
    expect(state.alert.resolved_at).toBeNull();
  });

  test('P1: an extension that places ZERO visits fails (409) and leaves the alert OPEN', async () => {
    // Every weekday configured off: the walk creates nothing, so resolving
    // the alert and returning 200 would silently dismiss the banner while the
    // requested extension never happened. The action must throw (trx rolls
    // back) and the alert row must stay unresolved.
    const { state, handler } = alertActionScenario({
      seriesRows: [
        { scheduled_date: '2098-04-15', status: 'completed' },
        { scheduled_date: '2098-07-15', status: 'completed' },
      ],
      alertRow: { id: 61, recurring_parent_id: 10, alert_type: 'plan_ending', resolved_at: null },
      weeklyValue: '[0,1,2,3,4,5,6]',
    });
    await expect(
      runRecurringAlertAction(makeConn(handler), { idParam: '61', action: 'extend', count: 2, adminUserId: null }),
    ).rejects.toMatchObject({ statusCode: 409, isOperational: true, code: 'NO_PLACEABLE_DATE' });
    expect(state.insertedVisits).toHaveLength(0);
    expect(state.alert.resolved_at).toBeNull();
  });

  test('an explicitly stopped series is refused under the lock (409), inserting nothing', async () => {
    const { state, handler } = alertActionScenario({
      parentOverrides: { status: 'cancelled' },
      decision: { resolved_action: 'cancel_series' },
      seriesRows: [{ scheduled_date: '2098-04-15', status: 'completed' }, { scheduled_date: '2098-07-15', status: 'cancelled' }],
      alertRow: { id: 58, recurring_parent_id: 10, alert_type: 'plan_ending', resolved_at: null },
    });
    const out = await runRecurringAlertAction(makeConn(handler), { idParam: '58', action: 'extend', count: 2, adminUserId: null });
    expect(out.status).toBe(409);
    expect(state.insertedVisits).toHaveLength(0);
    expect(state.alert.resolved_at).toBeNull();
  });

  test('an explicit cancellation blocks an old lapse card even while prepaid visits remain', async () => {
    const { state, handler } = alertActionScenario({
      decision: { resolved_action: 'cancel_series' },
      seriesRows: [{ scheduled_date: daysOut(7), status: 'pending', prepaid_method: 'annual_prepay_invoice' }],
      alertRow: { id: 58, recurring_parent_id: 10, alert_type: 'plan_lapsed', resolved_at: null },
    });
    const out = await runRecurringAlertAction(makeConn(handler), { idParam: '58', action: 'extend', count: 2, adminUserId: null });
    expect(out.status).toBe(409);
    expect(state.insertedVisits).toHaveLength(0);
  });

  test.each(['extend', 'convert_ongoing', 'let_lapse'])('%s preserves an exhausted series with individually cancelled first and last visits', async (action) => {
    const { state, handler } = alertActionScenario({
      parentOverrides: { status: 'cancelled' },
      seriesRows: [
        { scheduled_date: daysOut(-90), status: 'completed' },
        { scheduled_date: daysOut(-1), status: 'cancelled' },
      ],
      alertRow: { id: 58, recurring_parent_id: 10, alert_type: 'plan_ending', resolved_at: null },
    });
    const out = await runRecurringAlertAction(makeConn(handler), { idParam: '58', action, count: 2, adminUserId: null });
    expect(out.status).toBe(200);
    expect(state.alert.resolved_at).toBeTruthy();
  });

  test.each(['extend', 'convert_ongoing', 'let_lapse'])('%s works when only the anchor was cancelled', async (action) => {
    const { state, handler } = alertActionScenario({
      parentOverrides: { status: 'cancelled' },
      seriesRows: [
        { scheduled_date: daysOut(-90), status: 'completed' },
        { scheduled_date: daysOut(7), status: 'pending' },
      ],
      alertRow: { id: 58, recurring_parent_id: 10, alert_type: 'plan_ending', resolved_at: null },
    });
    const out = await runRecurringAlertAction(makeConn(handler), { idParam: '58', action, count: 2, adminUserId: null });
    expect(out.status).toBe(200);
    expect(state.alert.resolved_at).toBeTruthy();
    expect(state.insertedVisits.length).toBe(action === 'let_lapse' ? 0 : 2);
  });

  test('a stale card cannot extend a series whose effective catalog service became one-time', async () => {
    const resolver = require('../services/service-completion-profiles').resolveCompletionProfileForScheduledService;
    const { gates } = require('../config/feature-gates');
    const oldGate = gates.editApptPriceServiceScope;
    gates.editApptPriceServiceScope = true;
    resolver.mockImplementationOnce(async (row) => ({ billingType: row.service_id === 'one-time' ? 'one_time' : 'recurring' }));
    const { state, handler } = alertActionScenario({
      parentOverrides: { recurring_template_overrides: { service_id: 'one-time' } },
      alertRow: { id: 58, recurring_parent_id: 10, alert_type: 'plan_ending', resolved_at: null },
    });
    try {
      const out = await runRecurringAlertAction(makeConn(handler), { idParam: '58', action: 'extend', count: 2, adminUserId: null });
      expect(out.status).toBe(409);
      expect(state.insertedVisits).toHaveLength(0);
      expect(state.alert.resolved_at).toBeNull();
    } finally { gates.editApptPriceServiceScope = oldGate; }
  });

  test('a stale card cannot extend a former customer plan', async () => {
    const { state, handler } = alertActionScenario({
      customer: { id: 5, active: true, pipeline_stage: 'churned' },
      alertRow: { id: 58, recurring_parent_id: 10, alert_type: 'plan_ending', resolved_at: null },
    });
    const out = await runRecurringAlertAction(makeConn(handler), { idParam: '58', action: 'extend', count: 2, adminUserId: null });
    expect(out.status).toBe(409);
    expect(state.insertedVisits).toHaveLength(0);
    expect(state.alert.resolved_at).toBeNull();
  });

  test.each([
    { label: 'refilled', seriesRows: [{ scheduled_date: daysOut(3), status: 'pending' }, { scheduled_date: daysOut(7), status: 'confirmed' }] },
    { label: 'reassigned', parentOverrides: { customer_id: 6 } },
    { label: 'awaiting first service', parentOverrides: { status: 'pending' } },
  ])('a stale queued card refuses a plan that is $label', async (changes) => {
    const { state, handler } = alertActionScenario({ ...changes,
      alertRow: { id: 58, recurring_parent_id: 10, alert_type: 'plan_ending', resolved_at: null },
    });
    const out = await runRecurringAlertAction(makeConn(handler), { idParam: '58', action: 'extend', count: 2, adminUserId: null });
    expect(out.status).toBe(409);
    expect(state.insertedVisits).toHaveLength(0);
    expect(state.alert.resolved_at).toBeNull();
  });

  test('a stale queued card refuses newly prepaid coverage and coverage lookup failures', async () => {
    const coverage = jest.spyOn(require('../services/annual-prepay-renewals'), 'annualPrepayCoversVisit');
    try {
      for (const fail of [false, true]) {
        if (fail) coverage.mockRejectedValueOnce(new Error('coverage unavailable'));
        else coverage.mockResolvedValueOnce(true);
        const { state, handler } = alertActionScenario({
          seriesRows: [{ scheduled_date: daysOut(7), status: 'pending' }],
          alertRow: { id: 58, recurring_parent_id: 10, alert_type: 'plan_ending', resolved_at: null },
        });
        const out = await runRecurringAlertAction(makeConn(handler), { idParam: '58', action: 'extend', count: 2, adminUserId: null });
        expect(out.status).toBe(409);
        expect(state.insertedVisits).toHaveLength(0);
        expect(state.alert.resolved_at).toBeNull();
      }
    } finally { coverage.mockRestore(); }
  });

  test('a later individually cancelled visit does not block a still-pending child', async () => {
    const { state, handler } = alertActionScenario({
      parentOverrides: { status: 'cancelled' },
      seriesRows: [
        { scheduled_date: daysOut(-90), status: 'completed' },
        { scheduled_date: daysOut(7), status: 'pending' },
        { scheduled_date: daysOut(30), status: 'cancelled' },
      ],
      alertRow: { id: 58, recurring_parent_id: 10, alert_type: 'plan_ending', resolved_at: null },
    });
    const out = await runRecurringAlertAction(makeConn(handler), { idParam: '58', action: 'extend', count: 2, adminUserId: null });
    expect(out.status).toBe(200);
    expect(state.insertedVisits).toHaveLength(2);
  });

  test('an explicit lapse stays actionable after future visits are added', async () => {
    const { state, handler } = alertActionScenario({
      seriesRows: [{ scheduled_date: daysOut(30), status: 'pending' }, { scheduled_date: daysOut(90), status: 'confirmed' }],
      alertRow: { id: 58, recurring_parent_id: 10, alert_type: 'plan_lapsed', resolved_at: null },
    });
    const out = await runRecurringAlertAction(makeConn(handler), { idParam: '58', action: 'let_lapse', adminUserId: null });
    expect(out.status).toBe(200);
    expect(state.alert.resolved_at).toBeTruthy();
  });

  test('derived ids recompute the derived-scan condition under the lock — a concurrent refill makes the second click a no-op', async () => {
    // Ongoing plans derive (ongoing_plan_exhausted) only at ZERO upcoming
    // visits: a pending future visit — e.g. a concurrent click's insert or
    // the auto-extend — means the alert condition is gone.
    const { state, handler } = alertActionScenario({
      parentOverrides: { recurring_ongoing: true },
      seriesRows: [
        { scheduled_date: '2098-04-15', status: 'completed' },
        { scheduled_date: '2098-10-15', status: 'pending' },
      ],
    });
    const out = await runRecurringAlertAction(makeConn(handler), { idParam: 'derived-00000000-0000-4000-8000-000000000010', action: 'extend', count: 4, adminUserId: null });
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ success: true, created: 0, alreadyResolved: true });
    expect(state.insertedVisits).toHaveLength(0);
    expect(state.auditInserts).toHaveLength(0);
  });

  test('annual renewal decisions serialize on the cancel-plan commit lock (source guard)', () => {
    // A renew/switch decision landing between the admin cancel's destructive
    // wind-down and its term decision would leave a churned account with a
    // renewing term — both writers hold the SAME per-customer advisory lock,
    // so the decision lands before the cancel's pre-write term read (cancel
    // refuses) or after its cancel decision (this CAS returns null).
    const routePost = src.indexOf("router.post('/recurring-alerts/:id/action'");
    const branch = src.slice(routePost, src.indexOf('await runRecurringAlertAction(db, {', routePost));
    const lockAt = branch.indexOf('await acquireCancelCommitLock(termRow.customer_id)');
    const decideAt = branch.indexOf('AnnualPrepayRenewals.recordDecision({');
    expect(lockAt).toBeGreaterThan(-1);
    expect(decideAt).toBeGreaterThan(lockAt);
    // Released in finally — a thrown decision never wedges future cancels.
    expect(branch.indexOf('await releaseDecisionLock()')).toBeGreaterThan(decideAt);
    expect(branch).toContain('finally');
  });

  test('alert actions run under the SAME per-parent maintenance lock, every dependent read after it (source guard)', () => {
    const core = src.indexOf('async function runRecurringAlertAction(');
    const routePost = src.indexOf("router.post('/recurring-alerts/:id/action'");
    expect(core).toBeGreaterThan(-1);
    expect(routePost).toBeGreaterThan(core);
    const body = src.slice(core, routePost);
    const lock = body.indexOf('await acquireRecurringSeriesMaintenanceLock(trx, parentId);');
    expect(lock).toBeGreaterThan(-1);
    // Anchor, occupied-dates preload, and the insert loops all sit after the
    // lock inside the locked transaction — nothing the writes depend on is
    // read unlocked anymore.
    for (const marker of [
      'await latestLiveSeriesVisit(trx, parentId)',
      'await loadActiveSeriesDates(trx, parentId)',
      "await trx('scheduled_services').insert(data).returning('*')",
    ]) {
      expect(body.indexOf(marker)).toBeGreaterThan(lock);
    }
    // The route handler delegates to the locked core.
    expect(src.slice(routePost)).toContain('await runRecurringAlertAction(db, {');
    // Byte-identical key derivation with the maintenance wrapper + dispatch
    // cancel lives in the shared helper.
    expect(src).toContain("['recurring-series-maintenance', String(parentId)],");
    // 3rd consumer: topUpRecurringSeries' own runLocked (the nightly top-up
    // wrapper) takes the exact same per-parent lock before its horizon loop.
    // 4th: reseedRecurringSeriesAfterCancelLocked (post-cancel counted-plan
    // reseed, owner ruling 2026-09-24) takes it before its comms lock +
    // customers FOR UPDATE — same order, same key.
    expect((src.match(/await acquireRecurringSeriesMaintenanceLock\(trx, parentId\);/g) || []).length).toBe(4);
  });

  test('a frequency change chooses which visits stay from rows it holds locked (source guard)', () => {
    // The customer's own confirm of a visit (routes/schedule.js) takes the visit
    // row, not this lock: a pending visit read first and locked after could be
    // replaced on a status that changed in between (GitHub codex #7859 r1 P2).
    // The interleaving cannot be run from a test, so the order is pinned here.
    const locker = src.indexOf('async function lockPendingSeriesVisits(');
    const plan = src.indexOf('async function planReplacedVisits(');
    const guard = src.indexOf('async function guardReplacedVisits(');
    expect(locker).toBeGreaterThan(-1);
    expect(plan).toBeGreaterThan(locker);
    expect(guard).toBeGreaterThan(plan);
    const lockerBody = src.slice(locker, plan);
    expect(lockerBody).toContain('.forUpdate()');
    expect(lockerBody).toContain('.noWait()');
    const planBody = src.slice(plan, guard);
    const lockAt = planBody.indexOf('const pending = await lockPendingSeriesVisits(trx, root.id);');
    expect(lockAt).toBeGreaterThan(-1);
    // The anchor the new cadence counts from and the keep-or-replace choice
    // both come after the locking read, and the step has no other read of
    // the plan's visits.
    for (const marker of ['await latestLiveSeriesVisit(trx, root.id,', 'keepsFirstPendingVisit({']) {
      expect(planBody.indexOf(marker)).toBeGreaterThan(lockAt);
    }
    expect((planBody.match(/trx\('scheduled_services'\)/g) || []).length).toBe(0);
  });
});


describe('renewal banner revalidates historical recurring alerts', () => {
  const profileResolver = require('../services/service-completion-profiles').resolveCompletionProfileForScheduledService;
  const AnnualPrepayRenewals = require('../services/annual-prepay-renewals');
  const alert = { id: 1, parentId: 'series-a', customerId: 'customer-a', remainingVisits: 0 };
  function scenario({ parent = {}, customer = { billing_mode: 'per_application' }, upcoming = 1, lastDate = daysOut(7), completed = true, lastVisit = {}, decision = null } = {}) {
    return makeConn(({ table, calls, op }) => {
      if (op === 'columnInfo') return { recurring_template_overrides: {} };
      if (table === 'recurring_plan_alerts') return decision;
      if (table === 'customers') {
        if (!customer) return null;
        const row = { id: 'customer-a', active: true, pipeline_stage: 'active_customer', ...customer };
        // Evaluate the actual predicates, so removing the shared customer
        // fence makes the archived/former-customer regressions fail.
        for (const [op, key, value] of calls) {
          if (op === 'where' && typeof key === 'string' && row[key] !== value) return null;
          if (op === 'where' && typeof key === 'object' && Object.entries(key).some(([k, v]) => row[k] !== v)) return null;
          if (op === 'whereFn' && !key.some(([nestedOp, k, v]) =>
            (nestedOp === 'whereNull' && row[k] == null)
            || (nestedOp === 'orWhereNotIn' && row[k] != null && !v.includes(row[k])))) return null;
          if (op === 'whereNull' && row[key] != null) return null;
          if (op === 'whereIn' && !value.includes(row[key])) return null;
        }
        return row;
      }
      if (calls.some(([op, fields]) => op === 'where' && fields?.status === 'completed')) return completed ? { id: 'completed-a' } : null;
      if (calls.some(([op]) => op === 'count')) return { c: String(upcoming) };
      if (calls.some(([op]) => op === 'orderBy')) return { id: 'last-visit', customer_id: 'customer-a', scheduled_date: lastDate, status: upcoming ? 'pending' : 'completed', ...lastVisit };
      return { id: 'series-a', customer_id: 'customer-a', is_recurring: true,
        recurring_pattern: 'quarterly', recurring_ongoing: false, status: 'completed',
        service_type: 'Quarterly Pest Control Service', ...parent };
    });
  }
  beforeEach(() => {
    profileResolver.mockResolvedValue({ billingType: 'recurring' });
    jest.spyOn(AnnualPrepayRenewals, 'annualPrepayCoversVisit').mockResolvedValue(false);
  });
  afterEach(() => jest.restoreAllMocks());
  test.each([
    { is_recurring: false }, { recurring_pattern: 'one_time' },
  ])('omits an ineligible series: %j', async (parent) => {
    expect(await refreshRecurringPlanAlert(scenario({ parent }), alert)).toBeNull();
  });
  test.each([
    null, { active: false }, { deleted_at: 'archived' },
    { pipeline_stage: 'churned' }, { pipeline_stage: 'past_customer' },
    { pipeline_stage: 'dormant' },
  ])('omits former/deleted customers: %j', async (customer) => {
    expect(await refreshRecurringPlanAlert(scenario({ customer }), alert)).toBeNull();
  });
  test.each(['cancelled', 'rescheduled'])('keeps a %s anchor whose children are ending or finished', async (status) => {
    expect(await refreshRecurringPlanAlert(scenario({ parent: { status } }), alert))
      .toMatchObject({ remainingVisits: 1 });
    expect(await refreshRecurringPlanAlert(scenario({ parent: { status }, upcoming: 0 }), alert))
      .toMatchObject({ remainingVisits: 0 });
  });
  test('omits a cancelled series even when older completed appointments remain', async () => {
    expect(await refreshRecurringPlanAlert(scenario({ parent: { status: 'cancelled' }, upcoming: 0,
      lastVisit: { status: 'cancelled' }, decision: { resolved_action: 'cancel_series' } }), alert)).toBeNull();
  });
  test.each(['new_lead', null])('keeps a serviced recurring plan despite stale CRM stage %j', async (pipeline_stage) => {
    expect(await refreshRecurringPlanAlert(scenario({ customer: { pipeline_stage } }), alert))
      .toMatchObject({ remainingVisits: 1 });
  });
  test('only live annual coverage suppresses a linked recurring plan', async () => {
    const lastVisit = { annual_prepay_term_id: 'term-a', prepaid_method: 'annual_prepay_invoice', prepaid_amount: 90 };
    AnnualPrepayRenewals.annualPrepayCoversVisit.mockResolvedValueOnce(true);
    expect(await refreshRecurringPlanAlert(scenario({ lastVisit }), alert)).toBeNull();
    // A refunded/cancelled allocation keeps its ID but is no longer covered.
    expect(await refreshRecurringPlanAlert(scenario({ lastVisit }), alert))
      .toMatchObject({ remainingVisits: 1 });
    AnnualPrepayRenewals.annualPrepayCoversVisit.mockRejectedValueOnce(new Error('coverage unavailable'));
    await expect(refreshRecurringPlanAlert(scenario({ lastVisit }), alert)).rejects.toThrow('coverage unavailable');
  });
  test('an old prepaid anchor cannot hide a later per-application series end', async () => {
    AnnualPrepayRenewals.annualPrepayCoversVisit.mockImplementationOnce(async (visit) => visit?.prepaid_method === 'annual_prepay_invoice');
    expect(await refreshRecurringPlanAlert(scenario({ parent: {
      annual_prepay_term_id: 'old-term', prepaid_method: 'annual_prepay_invoice', prepaid_amount: 90,
    } }), alert)).toMatchObject({ remainingVisits: 1 });
  });
  test('keeps a separate non-prepaid series on an annual-prepay customer', async () => {
    expect(await refreshRecurringPlanAlert(scenario({ customer: { billing_mode: 'annual_prepay' } }), alert))
      .toMatchObject({ id: 1, remainingVisits: 1 });
  });
  test('uses the saved recurring template after a parent-only service edit', async () => {
    const { gates } = require('../config/feature-gates');
    const previousGate = gates.editApptPriceServiceScope;
    gates.editApptPriceServiceScope = true;
    profileResolver.mockImplementationOnce(async (row) => ({
      billingType: row.service_id === 'recurring-service' ? 'recurring' : 'one_time',
    }));
    try {
      expect(await refreshRecurringPlanAlert(scenario({ parent: {
        service_id: 'one-time-service', service_type: 'Cockroach Control',
        recurring_template_overrides: { service_id: 'recurring-service', service_type: 'Quarterly Pest Control Service' },
      } }), alert)).toMatchObject({ serviceType: 'Quarterly Pest Control Service', remainingVisits: 1 });
    } finally {
      gates.editApptPriceServiceScope = previousGate;
    }
  });
  test('rejects catalog one-time work even with legacy recurring flags', async () => {
    profileResolver.mockResolvedValue({ billingType: 'one_time' });
    expect(await refreshRecurringPlanAlert(scenario(), alert)).toBeNull();
  });
  test('does not treat an accepted plan awaiting its first service as a renewal', async () => {
    expect(await refreshRecurringPlanAlert(scenario({ completed: false }), alert)).toBeNull();
  });
  test('an explicit series stop hides lapse cards even with retained paid visits', async () => {
    expect(await refreshRecurringPlanAlert(scenario({ upcoming: 1, decision: { resolved_action: 'cancel_series' } }),
      { ...alert, alertType: 'plan_lapsed' })).toBeNull();
  });
  test('keeps explicit lapse holds visible regardless of refill, date, or paid coverage', async () => {
    AnnualPrepayRenewals.annualPrepayCoversVisit.mockResolvedValue(true);
    expect(await refreshRecurringPlanAlert(scenario({ upcoming: 2, lastDate: daysOut(90) }), { ...alert, alertType: 'plan_lapsed' }))
      .toMatchObject({ remainingVisits: 2, lastVisitDate: daysOut(90), alertType: 'plan_lapsed' });
    expect(AnnualPrepayRenewals.annualPrepayCoversVisit).not.toHaveBeenCalled();
  });
  test('drops a queued alert once two appointments exist', async () => {
    expect(await refreshRecurringPlanAlert(scenario({ upcoming: 2 }), alert)).toBeNull();
  });
  test('drops a refilled ongoing plan and a fixed plan not ending soon', async () => {
    expect(await refreshRecurringPlanAlert(scenario({ parent: { recurring_ongoing: true } }), alert)).toBeNull();
    expect(await refreshRecurringPlanAlert(scenario({ lastDate: daysOut(30) }), alert)).toBeNull();
  });
  test('keeps a genuinely exhausted ongoing plan', async () => {
    expect(await refreshRecurringPlanAlert(scenario({ parent: { recurring_ongoing: true }, upcoming: 0, lastDate: daysOut(-2) }), alert))
      .toMatchObject({ remainingVisits: 0, lastVisitDate: daysOut(-2) });
  });
  test('refreshes stale counts and dates for a plan ending soon', async () => {
    expect(await refreshRecurringPlanAlert(scenario(), alert))
      .toMatchObject({ remainingVisits: 1, lastVisitDate: daysOut(7), pattern: 'quarterly' });
  });
  test('does not pair a historical customer identity with a reassigned plan', async () => {
    expect(await refreshRecurringPlanAlert(scenario({ parent: { customer_id: 'customer-b' } }), alert)).toBeNull();
  });
  test('propagates lookup failures so callers can roll back before handling them', async () => {
    profileResolver.mockRejectedValueOnce(new Error('catalog unavailable'));
    await expect(refreshRecurringPlanAlert(scenario(), alert)).rejects.toThrow('catalog unavailable');
    await expect(refreshRecurringPlanAlert(scenario(), { ...alert, id: 2 }))
      .resolves.toMatchObject({ id: 2, remainingVisits: 1 });
  });
});

const SKIP = !process.env.DATABASE_URL;
(SKIP ? describe.skip : describe)('renewal revalidation savepoint (PostgreSQL)', () => {
  let conn;
  beforeAll(() => {
    const config = require('../knexfile');
    conn = require('knex')(config.development || config);
  });
  afterAll(async () => {
    if (conn) await conn.destroy();
    await require('../models/db').destroy();
  });

  test('a SQL error rejects the savepoint and leaves the outer transaction usable', async () => {
    await conn.transaction(async trx => {
      let queryError;
      const current = await trx.transaction(async sp => {
        // Session-local shadow: the production table is never altered. Its
        // missing id column makes the real revalidation SELECT fail in PG.
        await sp.raw('CREATE TEMP TABLE scheduled_services (not_an_id integer) ON COMMIT DROP');
        return refreshRecurringPlanAlert(sp, { id: 1, parentId: 'series-a', customerId: 'customer-a' });
      }).catch(err => { queryError = err; return null; });
      expect(current).toBeNull();
      expect(queryError?.code).toBe('42703');
      const probe = await trx.raw('SELECT 1 AS usable');
      expect(probe.rows[0].usable).toBe(1);
    });
  });
});
