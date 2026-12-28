'use strict';
// C2 holds (ruling C-4) + the scoped wind-down plan (ruling C-3).
// db is mocked with a table router; SmartRebooker and messaging are mocked.

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn().mockResolvedValue({ id: 'n' }) }));
const mockReschedule = jest.fn().mockResolvedValue({ ok: true });
jest.mock('../services/rebooker', () => ({ reschedule: (...a) => mockReschedule(...a) }));
// A skip is a one-way status change with follow-through; the holds tests only
// care that it is asked for, in order, once the hold stands.
const mockTransition = jest.fn().mockResolvedValue({});
jest.mock('../services/job-status', () => ({ transitionJobStatus: (...a) => mockTransition(...a) }));
const mockTechCancelled = jest.fn();
jest.mock('../services/tech-visit-notifications', () => ({ notifyVisitCancelled: (...a) => mockTechCancelled(...a) }));
// The canonical billing-covered reader lives in the schedule route; a visit id
// in this set is prepaid (moved, never skipped).
const mockCovered = jest.fn(async () => new Set());
jest.mock('../routes/admin-schedule', () => ({ findBillingCoveredVisits: (...a) => mockCovered(...a) }));
const mockSms = jest.fn().mockResolvedValue({ sent: true });
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: (...a) => mockSms(...a) }));
jest.mock('../services/sms-template-renderer', () => ({ renderRequiredSmsTemplate: jest.fn().mockResolvedValue('body') }));

// Table-routed db mock: mockState.tables[name] holds rows; where() filters by
// equality; update/insert record and mutate. Enough for holds + the plan.
const mockState = { tables: {} };
function mockMakeBuilder(table) {
  let rows = () => mockState.tables[table] || [];
  let filters = [];
  const applied = () => rows().filter((r) => filters.every((f) => f(r)));
  const builder = {
    where(arg1, arg2, arg3) {
      const col = (k) => String(k).split('.').pop();
      if (typeof arg1 === 'object') {
        const entries = Object.entries(arg1);
        filters.push((r) => entries.every(([k, v]) => String(r[col(k)]) === String(v)));
      } else if (arg3 !== undefined) {
        const [k0, op, v] = [arg1, arg2, arg3];
        const k = col(k0);
        filters.push((r) => {
          const a = r[k] instanceof Date ? r[k].toISOString() : String(r[k] ?? '');
          const b = v instanceof Date ? v.toISOString() : String(v ?? '');
          if (op === '>=') return a >= b;
          if (op === '<=') return a <= b;
          if (op === '>') return a > b;
          if (op === '<') return a < b;
          return a === b;
        });
      } else if (typeof arg1 === 'function') {
        // grouped where — holds/scoped queries use it for live-or-upcoming;
        // the fixtures only contain matching rows, so pass-through is safe.
        // grouped where — apply against a throwaway sub-builder is overkill;
        // holds only uses it in familyUpcomingVisits which we stub via rows.
        filters.push(() => true);
      } else {
        filters.push((r) => String(r[col(arg1)]) === String(arg2));
      }
      return builder;
    },
    whereNotIn(k, vals) { const c = String(k).split('.').pop(); filters.push((r) => !vals.map(String).includes(String(r[c]))); return builder; },
    whereIn(k, vals) { const c = String(k).split('.').pop(); filters.push((r) => vals.map(String).includes(String(r[c]))); return builder; },
    whereNot(arg) { const e = Object.entries(arg); filters.push((r) => !e.every(([k, v]) => String(r[k]) === String(v))); return builder; },
    whereNull(k) { const c = String(k).split('.').pop(); filters.push((r) => r[c] == null); return builder; },
    whereRaw() { return builder; },
    forUpdate() { mockState.forUpdate = (mockState.forUpdate || 0) + 1; return builder; },
    forShare() { return builder; },
    leftJoin() { return builder; },
    orderBy() { return builder; },
    select(...cols) { return Promise.resolve(applied().map((r) => ({ ...r }))); },
    max(expr) { const k = String(expr).split(' ')[0]; const vals = applied().map((r) => r[k]).filter(Boolean).sort(); return Promise.resolve([{ max: vals[vals.length - 1] || null }]); },
    first(...cols) { const r = applied()[0]; return Promise.resolve(r ? { ...r } : undefined); },
    del() { const hit = applied(); mockState.tables[table] = rows().filter((r) => !hit.includes(r)); return Promise.resolve(hit.length); },
    update(patch) { const hit = applied(); hit.forEach((r) => Object.assign(r, patch)); return Promise.resolve(hit.length); },
    insert(row) {
      const rowsToAdd = (Array.isArray(row) ? row : [row]).map((r, i) => ({ id: r.id || `${table}-${(mockState.tables[table] || []).length + i + 1}`, ...r }));
      mockState.tables[table] = [...(mockState.tables[table] || []), ...rowsToAdd];
      return {
        returning: () => Promise.resolve(rowsToAdd),
        // INSERT ... ON CONFLICT (col) DO NOTHING: a row whose key already exists is dropped.
        onConflict: (col) => ({
          ignore: () => {
            const before = (mockState.tables[table] || []).filter((r) => !rowsToAdd.includes(r));
            mockState.tables[table] = [...before, ...rowsToAdd.filter((r) => !before.some((b) => String(b[col]) === String(r[col])))];
            return Promise.resolve();
          },
        }),
        then: (fn) => Promise.resolve(rowsToAdd.length).then(fn),
      };
    },
  };
  return builder;
}
jest.mock('../models/db', () => {
  const fn = jest.fn((table) => mockMakeBuilder(String(table).split(' ')[0]));
  fn.transaction = async (cb) => cb(fn);
  fn.schema = { hasTable: async () => true };
  fn.raw = jest.fn((sql) => ({ __raw: sql }));
  return fn;
});

const { startHold, applyHoldSkips, sendDueRestartTexts, runPlanHoldLifecycle } = require('../services/cancellation-resolution/holds');
const { planScopedWindDown, applyScopedWindDown, scopedPricingFingerprint } = require('../services/cancellation-processor');
const lockCalls = () => require('../models/db').raw.mock.calls.filter(([sql]) => /pg_advisory_xact_lock/.test(sql)).map(([, b]) => b);
const { etDateString } = require('../utils/datetime-et');

function seed({ holds = [], customers = [], components = [], visits = [], invoices = [] } = {}) {
  mockState.tables = {
    plan_holds: holds,
    customers,
    customer_plan_rates: components,
    scheduled_services: visits,
    customer_interactions: [],
    services: [],
    invoices,
  };
}

const TODAY = etDateString();
function daysOut(n) {
  const [y, m, d] = TODAY.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
}

const displayOf = (ymd) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
};
const lawnVisit = (id, date, extra = {}) => ({
  id, customer_id: 'c1', status: 'confirmed', scheduled_date: date, service_type: 'Lawn Care Service', window_start: '08:00', window_end: '10:00', ...extra,
});
const { notifyAdmin: mockNotifyAdmin } = require('../services/notification-service');
const bells = (kind) => mockNotifyAdmin.mock.calls.filter(([, , , opts]) => opts?.metadata?.kind === kind);

beforeEach(() => {
  // A move lands on the fixture, as the real rebooker does: the under-lock
  // identity check reads the moved visit at its new date.
  mockReschedule.mockReset().mockImplementation(async (id, to) => {
    const row = (mockState.tables.scheduled_services || []).find((v) => v.id === id);
    if (row) row.scheduled_date = to;
    return { ok: true };
  });
  mockTransition.mockReset().mockResolvedValue({});
  mockCovered.mockReset().mockResolvedValue(new Set());
  mockNotifyAdmin.mockClear();
  mockSms.mockReset().mockResolvedValue({ sent: true });
  seed({ customers: [{ id: 'c1', monthly_rate: 150, billing_mode: 'monthly_membership', tier_protected_until: null }] });
});

describe('startHold (ruling C-4)', () => {
  test('rejects a past or missing resume date and >180 days', async () => {
    await expect(startHold({ customerId: 'c1', caseId: 'k', familyKey: 'lawn_care', resumeOn: null })).rejects.toMatchObject({ code: 'hold_date_invalid' });
    await expect(startHold({ customerId: 'c1', caseId: 'k', familyKey: 'lawn_care', resumeOn: daysOut(-1) })).rejects.toMatchObject({ code: 'hold_date_invalid' });
    await expect(startHold({ customerId: 'c1', caseId: 'k', familyKey: 'lawn_care', resumeOn: daysOut(181) })).rejects.toMatchObject({ code: 'hold_too_long' });
  });

  test('pest can never be held; once per family per 12 months — an undone (cancelled) hold does not count', async () => {
    await expect(startHold({ customerId: 'c1', caseId: 'k', familyKey: 'pest_control', resumeOn: daysOut(60) })).rejects.toMatchObject({ code: 'hold_family_invalid' });
    const customers = [{ id: 'c1', monthly_rate: 150, billing_mode: 'annual_prepay' }];
    const prior = (status) => ({ id: 'h0', customer_id: 'c1', family_key: 'lawn_care', status, created_at: new Date() });
    for (const status of ['resumed', 'active']) {
      seed({ customers, holds: [prior(status)], visits: [lawnVisit('l1', daysOut(10))] });
      await expect(startHold({ customerId: 'c1', caseId: 'k', familyKey: 'lawn_care', resumeOn: daysOut(60) })).rejects.toMatchObject({ code: 'hold_cooldown' });
    }
    // A hold that was compensated, obsolete or churned was never used up.
    seed({ customers, holds: [prior('cancelled')], visits: [lawnVisit('l1', daysOut(10))] });
    const result = await startHold({ customerId: 'c1', caseId: 'k', familyKey: 'lawn_care', resumeOn: daysOut(60) });
    expect(result.holdId).toBeTruthy();
  });

  test('a monthly-lane family with no ledger component fails closed', async () => {
    seed({ customers: [{ id: 'c1', monthly_rate: 150, billing_mode: 'monthly_membership' }], components: [], visits: [lawnVisit('l1', daysOut(10))] });
    await expect(startHold({ customerId: 'c1', caseId: 'k', familyKey: 'lawn_care', resumeOn: daysOut(60) })).rejects.toMatchObject({ code: 'hold_unattributed' });
  });

  test('a rate-bearing NON-monthly lane needs no attribution — no dues to suspend (#3140)', async () => {
    // annual_prepay carries a legacy monthly_rate but the dues cron never
    // bills it; the old rate>0 shortcut demanded a component and blocked the
    // hold (Codex #3669 r3 P2).
    seed({ customers: [{ id: 'c1', monthly_rate: 150, billing_mode: 'annual_prepay', tier_protected_until: null }], visits: [lawnVisit('l1', daysOut(10))] });
    const result = await startHold({ customerId: 'c1', caseId: 'k', familyKey: 'lawn_care', resumeOn: daysOut(60) });
    expect(result.holdId).toBeTruthy();
    expect(mockState.tables.plan_holds[0].held_monthly_rate).toBe(null);
    expect(Number(mockState.tables.customers[0].monthly_rate)).toBe(150); // untouched
  });

  test('happy path: component suspended, scalar recomputed, tier protected; in-pause visits are handed back to skip, none are touched yet', async () => {
    seed({
      customers: [{ id: 'c1', monthly_rate: 150, billing_mode: 'monthly_membership', tier_protected_until: null }],
      components: [
        { customer_id: 'c1', family_key: 'lawn_care', monthly_rate: 90 },
        { customer_id: 'c1', family_key: 'pest_control', monthly_rate: 60 },
      ],
      // Two inside the pause, one on the return date (the first visit back).
      visits: [lawnVisit('l1', daysOut(10)), lawnVisit('l2', daysOut(40)), lawnVisit('l3', daysOut(90))],
    });
    const result = await startHold({ customerId: 'c1', caseId: 'k', familyKey: 'lawn_care', resumeOn: daysOut(90) });
    expect(result.holdId).toBeTruthy();
    expect(result.pendingSkips.map((v) => v.id)).toEqual(['l1', 'l2']);
    // Nothing is shifted, and nothing is skipped by startHold itself.
    expect(mockReschedule).not.toHaveBeenCalled();
    expect(mockTransition).not.toHaveBeenCalled();
    expect(mockState.tables.scheduled_services.map((v) => [v.id, v.status, v.scheduled_date])).toEqual([
      ['l1', 'confirmed', daysOut(10)], ['l2', 'confirmed', daysOut(40)], ['l3', 'confirmed', daysOut(90)],
    ]);
    const lawn = mockState.tables.customer_plan_rates.find((c) => c.family_key === 'lawn_care');
    expect(Number(lawn.monthly_rate)).toBe(0);
    const customer = mockState.tables.customers[0];
    expect(Number(customer.monthly_rate)).toBe(60);
    expect(String(customer.tier_protected_until)).toBe(daysOut(90));
    expect(mockState.tables.plan_holds).toHaveLength(1);
    expect(Number(mockState.tables.plan_holds[0].held_monthly_rate)).toBe(90);
  });

  test('a prepaid visit that shares a stop is refused before anything moves — the rebooker would carry the whole stop', async () => {
    seed({
      customers: [{ id: 'c1', monthly_rate: 150, billing_mode: 'annual_prepay', tier_protected_until: null }],
      visits: [lawnVisit('p1', daysOut(5), { visit_id: 'stop-1' }), lawnVisit('s1', daysOut(12))],
    });
    mockCovered.mockResolvedValue(new Set(['p1']));
    await expect(startHold({ customerId: 'c1', caseId: 'k', familyKey: 'lawn_care', resumeOn: daysOut(30) }))
      .rejects.toMatchObject({ code: 'hold_visits_unmovable' });
    expect(mockReschedule).not.toHaveBeenCalled();
    expect(mockState.tables.plan_holds).toHaveLength(0);
  });

  test('a retry of the same accept picks up the hold its stopped attempt wrote, instead of reading "nothing to pause"', async () => {
    seed({
      customers: [{ id: 'c1', monthly_rate: 150, billing_mode: 'annual_prepay' }],
      holds: [{ id: 'h9', customer_id: 'c1', family_key: 'lawn_care', cancellation_case_id: 'k', status: 'active', starts_on: TODAY, resume_on: daysOut(30),
        moved_visits: JSON.stringify({ moved: [{ id: 'p1' }], toSkip: [{ id: 's1', status: 'confirmed', from: daysOut(9) }, { id: 's2', status: 'confirmed', from: daysOut(12) }], skipped: ['s2'], skipsFinal: false, acceptCommitted: false }) }],
      visits: [lawnVisit('p1', daysOut(30)), lawnVisit('s1', daysOut(9)), lawnVisit('back', daysOut(45))],
    });
    const out = await startHold({ customerId: 'c1', caseId: 'k', familyKey: 'lawn_care', resumeOn: daysOut(30) });
    expect(out).toMatchObject({ holdId: 'h9', moved: 1, pendingSkips: [{ id: 's1' }] });
    expect(out.notNeeded).toBeUndefined();
    expect(mockState.tables.plan_holds).toHaveLength(1);
    expect(mockReschedule).not.toHaveBeenCalled();
  });

  test('"nothing to pause" is answered before the once-a-year limit and the billing checks: no new hold, no free month either way', async () => {
    seed({
      customers: [{ id: 'c1', monthly_rate: 150, billing_mode: 'monthly_membership' }], components: [],
      holds: [{ id: 'h0', customer_id: 'c1', family_key: 'lawn_care', status: 'resumed', created_at: new Date() }],
      visits: [lawnVisit('back', daysOut(45))],
    });
    expect(await startHold({ customerId: 'c1', caseId: 'k', familyKey: 'lawn_care', resumeOn: daysOut(30) })).toMatchObject({ notNeeded: true, nextVisitOn: daysOut(45) });
    expect(mockState.tables.plan_holds).toHaveLength(1);
  });

  test('a prepaid visit inside the pause is MOVED (first to the return date, spacing kept, single-visit), never skipped', async () => {
    seed({
      customers: [{ id: 'c1', monthly_rate: 150, billing_mode: 'annual_prepay', tier_protected_until: null }],
      visits: [lawnVisit('p1', daysOut(5)), lawnVisit('s1', daysOut(12)), lawnVisit('p2', daysOut(20)), lawnVisit('back', daysOut(45))],
    });
    mockCovered.mockResolvedValue(new Set(['p1', 'p2']));
    const window = { start: '08:00', end: '10:00' };
    const result = await startHold({ customerId: 'c1', caseId: 'k', familyKey: 'lawn_care', resumeOn: daysOut(30) });
    expect(mockReschedule).toHaveBeenCalledTimes(2);
    expect(mockReschedule).toHaveBeenCalledWith('p1', daysOut(30), window, 'plan_hold', 'customer', { suppressTechNotice: true, seriesPolicy: 'single', visitPolicy: 'single', expect: { scheduled_date: daysOut(5), window_start: '08:00', window_end: '10:00', visit_id: null, status: 'confirmed' } });
    expect(mockReschedule).toHaveBeenCalledWith('p2', daysOut(45), window, 'plan_hold', 'customer', { suppressTechNotice: true, seriesPolicy: 'single', visitPolicy: 'single', expect: { scheduled_date: daysOut(20), window_start: '08:00', window_end: '10:00', visit_id: null, status: 'confirmed' } });
    expect(result.moved).toBe(2);
    expect(result.pendingSkips.map((v) => v.id)).toEqual(['s1']);
  });

  test('a prepaid visit that will not move refuses the hold: earlier moves are reverted (single-visit), nothing is written or skipped', async () => {
    seed({
      customers: [{ id: 'c1', monthly_rate: 150, billing_mode: 'annual_prepay', tier_protected_until: null }],
      visits: [lawnVisit('p1', daysOut(5)), lawnVisit('s1', daysOut(12)), lawnVisit('p2', daysOut(20))],
    });
    mockCovered.mockResolvedValue(new Set(['p1', 'p2']));
    mockReschedule.mockImplementationOnce(async () => ({ ok: true })).mockRejectedValueOnce(new Error('slot taken'));
    await expect(startHold({ customerId: 'c1', caseId: 'k', familyKey: 'lawn_care', resumeOn: daysOut(30) })).rejects.toMatchObject({ code: 'hold_visits_unmovable' });
    expect(mockReschedule).toHaveBeenLastCalledWith('p1', daysOut(5), { start: '08:00', end: '10:00' }, 'plan_hold_revert', 'customer', { suppressTechNotice: true, seriesPolicy: 'single', visitPolicy: 'single', expect: { scheduled_date: daysOut(30), window_start: '08:00', window_end: '10:00', visit_id: null } });
    expect(mockState.tables.plan_holds).toHaveLength(0);
    expect(mockState.tables.customers[0].tier_protected_until).toBeNull();
    expect(mockTransition).not.toHaveBeenCalled();
  });

  test('no visit inside the away dates: nothing to pause — no hold, no writes, and the next visit back is reported', async () => {
    seed({
      customers: [{ id: 'c1', monthly_rate: 150, billing_mode: 'monthly_membership', tier_protected_until: null }],
      components: [{ customer_id: 'c1', family_key: 'lawn_care', monthly_rate: 90 }],
      // The only visits are on the return date and later; a past-dated
      // 'rescheduled' placeholder anchors nothing.
      visits: [lawnVisit('back', daysOut(60)), lawnVisit('later', daysOut(90)), lawnVisit('stale', daysOut(-3), { status: 'rescheduled' })],
    });
    const result = await startHold({ customerId: 'c1', caseId: 'k', familyKey: 'lawn_care', resumeOn: daysOut(60) });
    expect(result).toEqual({ notNeeded: true, familyKey: 'lawn_care', nextVisitOn: daysOut(60), nextVisitDisplay: displayOf(daysOut(60)) });
    expect(mockState.tables.plan_holds).toHaveLength(0);
    expect(Number(mockState.tables.customer_plan_rates[0].monthly_rate)).toBe(90);
    expect(Number(mockState.tables.customers[0].monthly_rate)).toBe(150);
    expect(mockState.tables.customers[0].tier_protected_until).toBeNull();
    expect(mockState.tables.customer_interactions).toHaveLength(0);
    expect(mockReschedule).not.toHaveBeenCalled();
    // And with no visit booked at all there is no date to name.
    seed({ customers: [{ id: 'c1', monthly_rate: 150, billing_mode: 'annual_prepay' }] });
    expect(await startHold({ customerId: 'c1', caseId: 'k', familyKey: 'lawn_care', resumeOn: daysOut(60) }))
      .toEqual({ notNeeded: true, familyKey: 'lawn_care', nextVisitOn: null, nextVisitDisplay: null });
  });
});

describe('applyHoldSkips (rule 1 — a skip is one-way, so it runs only once the hold stands)', () => {
  const held = (over = {}) => ({
    holdId: 'h1', familyKey: 'lawn_care', resumeOn: daysOut(30),
    pendingSkips: [{ id: 'l1', status: 'confirmed', from: daysOut(5) }, { id: 'l2', status: 'pending', from: daysOut(12) }], ...over,
  });
  const record = () => JSON.parse(mockState.tables.plan_holds[0].moved_visits);

  const seedHeld = (visits) => seed({
    holds: [{ id: 'h1', customer_id: 'c1', family_key: 'lawn_care', status: 'active', moved_visits: JSON.stringify({ moved: [], toSkip: [], skipped: [] }) }],
    visits: visits || [lawnVisit('l1', daysOut(5), { technician_id: 't1' }), lawnVisit('l2', daysOut(12), { status: 'pending' })],
  });

  test('skips every in-pause visit through the canonical transition, under its row lock, with no customer notice; the assigned tech hears after commit', async () => {
    mockTechCancelled.mockClear();
    seedHeld();
    await applyHoldSkips([held()]);
    expect(mockTransition).toHaveBeenCalledTimes(2);
    expect(mockTransition).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'l1', fromStatus: 'confirmed', toStatus: 'skipped', notifyCustomer: false, trx: expect.anything() }));
    expect(mockTransition).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'l2', fromStatus: 'pending', toStatus: 'skipped', notifyCustomer: false }));
    expect(mockState.forUpdate).toBeGreaterThanOrEqual(2);
    expect(mockTechCancelled).toHaveBeenCalledTimes(1);
    expect(mockTechCancelled).toHaveBeenCalledWith(expect.objectContaining({ visitId: 'l1', technicianId: 't1', actorId: 'customer', trx: expect.anything() }));
    expect(record().skipped).toEqual(['l1', 'l2']);
    expect(mockNotifyAdmin).not.toHaveBeenCalled();
  });

  test('the plan is re-checked under the lock: a visit moved out of the pause is left alone quietly; one paid for or gone live in the gap rings the office', async () => {
    seedHeld([lawnVisit('l1', daysOut(40)), lawnVisit('l2', daysOut(12), { status: 'pending' })]);
    await applyHoldSkips([held()]);
    expect(mockTransition).toHaveBeenCalledTimes(1);
    expect(mockTransition).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'l2' }));
    expect(mockNotifyAdmin).not.toHaveBeenCalled();

    mockTransition.mockClear();
    seedHeld([lawnVisit('l1', daysOut(5)), lawnVisit('l2', daysOut(12), { status: 'pending', track_state: 'on_property' })]);
    mockCovered.mockImplementation(async (_conn, rows) => new Set(rows.filter((r) => r.id === 'l1').map((r) => r.id)));
    await applyHoldSkips([held()]);
    expect(mockTransition).not.toHaveBeenCalled();
    expect(bells('plan_hold_skip_failed').map((c) => c[3].metadata)).toEqual([
      expect.objectContaining({ visitId: 'l1', reason: 'prepaid' }),
      expect.objectContaining({ visitId: 'l2', reason: 'live' }),
    ]);
  });

  test('a skip re-checks the visit is still this customer\'s visit in this family; one reassigned since is left alone', async () => {
    seedHeld([lawnVisit('l1', daysOut(5), { customer_id: 'c2' }), lawnVisit('l2', daysOut(12), { status: 'pending' })]);
    await applyHoldSkips([held({ customerId: 'c1' })]);
    expect(mockTransition.mock.calls.map(([a]) => a.jobId)).toEqual(['l2']);
  });

  test('a legacy visit with no catalog service is family-checked too: re-typed to another family since the plan, it is left alone', async () => {
    seedHeld([lawnVisit('l1', daysOut(5), { service_type: 'Mosquito Control Service' }), lawnVisit('l2', daysOut(12), { status: 'pending' })]);
    await applyHoldSkips([held({ customerId: 'c1' })]);
    expect(mockTransition.mock.calls.map(([a]) => a.jobId)).toEqual(['l2']);
    expect(record()).toMatchObject({ skipped: ['l2'], unresolved: [], skipsFinal: true });
  });

  test('a visit the tracker shows complete (status never synced) is ended, not live: the plan closes without ringing the office', async () => {
    seedHeld([lawnVisit('l1', daysOut(5), { track_state: 'complete' }), lawnVisit('l2', daysOut(12), { status: 'pending' })]);
    await applyHoldSkips([held()]);
    expect(mockTransition.mock.calls.map(([a]) => a.jobId)).toEqual(['l2']);
    expect(record()).toMatchObject({ skipped: ['l2'], unresolved: [], skipsFinal: true });
    expect(bells('plan_hold_skip_failed')).toHaveLength(0);
  });

  test('a visit whose status still says underway but whose tracker shows complete is ended, not live: no office bell, the plan closes', async () => {
    for (const status of ['on_site', 'en_route']) {
      mockTransition.mockClear();
      mockNotifyAdmin.mockClear();
      seedHeld([lawnVisit('l1', daysOut(5), { status, track_state: 'complete' }), lawnVisit('l2', daysOut(12), { status: 'pending' })]);
      await applyHoldSkips([held()]);
      expect(mockTransition.mock.calls.map(([a]) => a.jobId)).toEqual(['l2']);
      expect(record()).toMatchObject({ skipped: ['l2'], unresolved: [], skipsFinal: true });
      expect(bells('plan_hold_skip_failed')).toHaveLength(0);
    }
  });

  test('recording the skips keeps a reminder claim already on the hold', async () => {
    seedHeld();
    const claim = { at: new Date().toISOString(), visitId: 'back', delivered: false };
    mockState.tables.plan_holds[0].moved_visits = JSON.stringify({ moved: [], toSkip: [], skipped: [], reminderClaim: claim });
    mockState.forUpdate = 0;
    await applyHoldSkips([held()]);
    expect(record()).toMatchObject({ skipped: ['l1', 'l2'], skipsFinal: true, reminderClaim: claim });
    // The hold row is read for update (with the two visit rows), so the merge cannot interleave with a claim.
    expect(mockState.forUpdate).toBe(3);
  });

  test('a visit left bookable inside the pause keeps the plan open, and the daily recovery retries it; an ended visit closes it', async () => {
    seedHeld([lawnVisit('l1', daysOut(5), { track_state: 'en_route' }), lawnVisit('l2', daysOut(12), { status: 'pending' })]);
    await applyHoldSkips([held()]);
    expect(JSON.parse(mockState.tables.plan_holds[0].moved_visits)).toMatchObject({ skipped: ['l2'], unresolved: ['l1'], skipsFinal: false });
    // A visit whose STATUS says underway is live too, never "ended".
    seedHeld([lawnVisit('l1', daysOut(5), { status: 'on_site' }), lawnVisit('l2', daysOut(12), { status: 'pending' })]);
    await applyHoldSkips([held()]);
    expect(JSON.parse(mockState.tables.plan_holds[0].moved_visits)).toMatchObject({ unresolved: ['l1'], skipsFinal: false });

    mockTransition.mockClear();
    seedHeld([lawnVisit('l1', daysOut(5), { status: 'completed' }), lawnVisit('l2', daysOut(12), { status: 'cancelled' })]);
    await applyHoldSkips([held()]);
    expect(mockTransition).not.toHaveBeenCalled();
    expect(JSON.parse(mockState.tables.plan_holds[0].moved_visits)).toMatchObject({ unresolved: [], skipsFinal: true });
  });

  test('a rebook placeholder inside the pause is not a visit: no hold is needed for it and it is never skipped', async () => {
    seed({
      customers: [{ id: 'c1', monthly_rate: 150, billing_mode: 'monthly_membership', tier_protected_until: null }],
      components: [{ customer_id: 'c1', family_key: 'lawn_care', monthly_rate: 90 }],
      visits: [lawnVisit('ph', daysOut(6), { status: 'rescheduled' }), lawnVisit('back', daysOut(45))],
    });
    const out = await startHold({ customerId: 'c1', caseId: 'k', familyKey: 'lawn_care', resumeOn: daysOut(30) });
    expect(out).toMatchObject({ notNeeded: true, nextVisitOn: daysOut(45) });
    expect(mockState.tables.plan_holds || []).toHaveLength(0);
  });

  test('"nothing to pause" is re-checked under the writer lock: a visit booked into the pause meanwhile refuses it', async () => {
    seed({
      customers: [{ id: 'c1', monthly_rate: 150, billing_mode: 'monthly_membership', tier_protected_until: null }],
      components: [{ customer_id: 'c1', family_key: 'lawn_care', monthly_rate: 90 }],
      visits: [lawnVisit('back', daysOut(45))],
    });
    const db = require('../models/db');
    const openTrx = db.transaction;
    db.transaction = async (cb) => { mockState.tables.scheduled_services.push(lawnVisit('new', daysOut(8))); return openTrx(cb); };
    try {
      await expect(startHold({ customerId: 'c1', caseId: 'k', familyKey: 'lawn_care', resumeOn: daysOut(30) }))
        .rejects.toMatchObject({ code: 'hold_visits_changed' });
    } finally { db.transaction = openTrx; }
  });

  test('a skip that fails rings the office for that visit, the hold stands, and the other skips still run', async () => {
    seedHeld();
    mockTransition.mockRejectedValueOnce(new Error('one-way guard'));
    await expect(applyHoldSkips([held()])).resolves.toBeUndefined();
    expect(mockTransition).toHaveBeenCalledTimes(2);
    expect(bells('plan_hold_skip_failed')).toHaveLength(1);
    expect(bells('plan_hold_skip_failed')[0][3]).toMatchObject({ bell: true, dedupeKey: 'plan_hold_skip_failed:l1', metadata: { holdId: 'h1', visitId: 'l1' } });
    expect(mockState.tables.plan_holds[0].status).toBe('active');
    expect(record().skipped).toEqual(['l2']);
  });
});

describe('runPlanHoldLifecycle', () => {
  const { renderRequiredSmsTemplate } = require('../services/sms-template-renderer');
  const holdSeed = (holdOver = {}, visits = []) => seed({
    customers: [{ id: 'c1', first_name: 'Pat', phone: '+19415550000', monthly_rate: 60, billing_mode: 'monthly_membership', tier_protected_until: daysOut(20) }],
    components: [
      { customer_id: 'c1', family_key: 'lawn_care', monthly_rate: 0, source: 'plan_hold' },
      { customer_id: 'c1', family_key: 'pest_control', monthly_rate: 60 },
    ],
    holds: [{ id: 'h1', customer_id: 'c1', family_key: 'lawn_care', status: 'active', resume_on: daysOut(20), held_monthly_rate: 90, reminder_sent_at: null, created_at: new Date(), ...holdOver }],
    visits,
  });

  test('texts once, 7 days before the first visit back, naming that visit\'s date; resumes the rate on the return date', async () => {
    // The first visit back is a week AFTER the return date; the skipped
    // in-pause visit and a cancelled one do not count as "back".
    holdSeed({}, [lawnVisit('paused', daysOut(8), { status: 'skipped' }), lawnVisit('gone', daysOut(21), { status: 'cancelled' }),
      lawnVisit('back', daysOut(27)), lawnVisit('later', daysOut(57))]);
    expect((await runPlanHoldLifecycle({ today: TODAY })).reminded).toBe(0); // 27 days out
    expect(mockSms).not.toHaveBeenCalled();

    const first = await runPlanHoldLifecycle({ today: daysOut(20) }); // 7 days before daysOut(27), and the return date
    expect(first.reminded).toBe(1);
    expect(first.resumed).toBe(1);
    expect(mockSms).toHaveBeenCalledTimes(1);
    expect(renderRequiredSmsTemplate).toHaveBeenLastCalledWith('plan_hold_restart_first_visit',
      expect.objectContaining({ visit_date: displayOf(daysOut(27)) }), expect.anything());
    expect(mockSms.mock.calls[0][0]).toMatchObject({ metadata: expect.objectContaining({ plan_hold_id: 'h1', visit_id: 'back' }) });
    // The real policy takes the call. A trust level it does not know is a
    // contract refusal (the text never sends), and the mocked sender hides it.
    const policy = require('../services/messaging/policy');
    const sent = mockSms.mock.calls[0][0];
    expect(policy.IDENTITY_TRUST_LEVELS).toContain(sent.identityTrustLevel);
    expect(policy.trustAtLeast(sent.identityTrustLevel, policy.PURPOSE_POLICY[sent.purpose].minIdentityTrust)).toBe(true);

    expect((await runPlanHoldLifecycle({ today: daysOut(21) })).reminded).toBe(0); // stamped, never re-sent
    const lawn = mockState.tables.customer_plan_rates.find((c) => c.family_key === 'lawn_care');
    expect(Number(lawn.monthly_rate)).toBe(90);
    expect(Number(mockState.tables.customers[0].monthly_rate)).toBe(150);
    expect(mockState.tables.customers[0].tier_protected_until).toBe(null);
    expect(mockState.tables.plan_holds[0].status).toBe('resumed');
    expect(mockReschedule).not.toHaveBeenCalled(); // nothing is ever shifted to make room for the notice
  });

  test('an accept interrupted after its hold committed: the daily run carries out the unfinished skips once, and leaves an in-flight accept alone', async () => {
    const plan = (over = {}) => JSON.stringify({ moved: [], toSkip: [{ id: 'l1', status: 'confirmed', from: daysOut(5) }, { id: 'l2', status: 'confirmed', from: daysOut(9) }], skipped: ['l2'], skipsFinal: false, acceptCommitted: true, ...over });
    holdSeed({ created_at: new Date(Date.now() - 60 * 60 * 1000), starts_on: daysOut(-1), moved_visits: plan() },
      [lawnVisit('l1', daysOut(5)), lawnVisit('l2', daysOut(9), { status: 'skipped' }), lawnVisit('back', daysOut(40))]);
    // l1 was dated yesterday-in-the-pause territory too: a recovery the day
    // after still skips it rather than calling it "moved out".
    mockState.tables.scheduled_services.find((v) => v.id === 'l1').scheduled_date = daysOut(-1);
    const first = await runPlanHoldLifecycle({ today: TODAY });
    expect(first.skipsRecovered).toBe(1);
    expect(mockTransition).toHaveBeenCalledTimes(1);
    expect(mockTransition).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'l1', toStatus: 'skipped', notifyCustomer: false }));
    expect(JSON.parse(mockState.tables.plan_holds[0].moved_visits)).toMatchObject({ skipped: ['l2', 'l1'], skipsFinal: true });
    expect((await runPlanHoldLifecycle({ today: TODAY })).skipsRecovered).toBe(0);
    expect(mockTransition).toHaveBeenCalledTimes(1);

    mockTransition.mockClear();
    holdSeed({ created_at: new Date(), moved_visits: plan({ skipped: [] }) }, [lawnVisit('l1', daysOut(5)), lawnVisit('l2', daysOut(9))]);
    expect((await runPlanHoldLifecycle({ today: TODAY })).skipsRecovered).toBe(0);
    expect(mockTransition).not.toHaveBeenCalled();
  });

  test('a hold from an accept that died before it finished is undone by the daily run, never skipped, and the office hears', async () => {
    holdSeed({ created_at: new Date(Date.now() - 60 * 60 * 1000), resume_on: daysOut(30),
      moved_visits: JSON.stringify({ moved: [], toSkip: [{ id: 'l1', status: 'confirmed', from: daysOut(5) }], skipped: [], skipsFinal: false, acceptCommitted: false }) },
    [lawnVisit('l1', daysOut(5)), lawnVisit('back', daysOut(40))]);
    await runPlanHoldLifecycle({ today: TODAY });
    expect(mockTransition).not.toHaveBeenCalled();
    expect(mockState.tables.plan_holds[0].status).toBe('cancelled');
    expect(Number(mockState.tables.customer_plan_rates.find((c) => c.family_key === 'lawn_care').monthly_rate)).toBe(90);
    expect(bells('plan_hold_accept_interrupted')).toHaveLength(1);
  });

  test('a compensation never undoes a hold an accept already marked: dues stay suspended, nothing moves back', async () => {
    const { cancelHold } = require('../services/cancellation-resolution/holds');
    holdSeed({ moved_visits: JSON.stringify({ moved: [{ id: 'p1', from: daysOut(5), to: daysOut(20), window: { start: null, end: null } }], toSkip: [], skipped: [], skipsFinal: true, acceptCommitted: true }) });
    expect(await cancelHold('h1', { compensateVisits: true })).toBe(false);
    expect(mockState.tables.plan_holds[0].status).toBe('active');
    expect(Number(mockState.tables.customer_plan_rates.find((c) => c.family_key === 'lawn_care').monthly_rate)).toBe(0);
    expect(mockReschedule).not.toHaveBeenCalled();
  });

  test('the return date never resumes an unfinished accept: it stays active for recovery to finish or undo', async () => {
    holdSeed({ resume_on: daysOut(0), created_at: new Date(), moved_visits: JSON.stringify({ moved: [], toSkip: [], skipped: [], skipsFinal: false, acceptCommitted: false }) });
    const out = await runPlanHoldLifecycle({ today: TODAY });
    expect(out.resumed).toBe(0);
    expect(mockState.tables.plan_holds[0].status).toBe('active');
  });

  test('recovery never undoes a hold its accept marked after the bulk read; a hold being undone refuses a late marking', async () => {
    const { markHoldsAccepted } = require('../services/cancellation-resolution/holds');
    const unmarked = JSON.stringify({ moved: [], toSkip: [{ id: 'l1', status: 'confirmed', from: daysOut(5) }], skipped: [], skipsFinal: false, acceptCommitted: false });
    holdSeed({ created_at: new Date(Date.now() - 60 * 60 * 1000), starts_on: TODAY, moved_visits: unmarked }, [lawnVisit('l1', daysOut(5))]);
    const db = require('../models/db');
    const openTrx = db.transaction;
    let first = true;
    db.transaction = async (cb) => {
      if (first) { first = false; mockState.tables.plan_holds[0].moved_visits = JSON.stringify({ ...JSON.parse(unmarked), acceptCommitted: true }); }
      return openTrx(cb);
    };
    try {
      await runPlanHoldLifecycle({ today: TODAY });
    } finally { db.transaction = openTrx; }
    expect(mockState.tables.plan_holds[0].status).toBe('active');
    expect(bells('plan_hold_accept_interrupted')).toHaveLength(0);

    holdSeed({ moved_visits: JSON.stringify({ ...JSON.parse(unmarked), compensating: true }) });
    await expect(markHoldsAccepted(['h1'])).rejects.toThrow('no longer active');
  });

  test('a resumed hold with an unfinished skip plan is still retried; an unmarked resumed hold is never undone', async () => {
    const plan = (over) => JSON.stringify({ moved: [], toSkip: [{ id: 'l1', status: 'confirmed', from: daysOut(-3) }], skipped: [], skipsFinal: false, ...over });
    holdSeed({ status: 'resumed', created_at: new Date(Date.now() - 60 * 60 * 1000), starts_on: daysOut(-10), resume_on: daysOut(-1), moved_visits: plan({ acceptCommitted: true }) },
      [lawnVisit('l1', daysOut(-3)), lawnVisit('back', daysOut(30))]);
    expect((await runPlanHoldLifecycle({ today: TODAY })).skipsRecovered).toBe(1);
    expect(mockTransition).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'l1', toStatus: 'skipped' }));

    mockTransition.mockClear();
    holdSeed({ status: 'resumed', created_at: new Date(Date.now() - 60 * 60 * 1000), starts_on: daysOut(-10), resume_on: daysOut(-1), moved_visits: plan({ acceptCommitted: false }) },
      [lawnVisit('l1', daysOut(-3))]);
    await runPlanHoldLifecycle({ today: TODAY });
    expect(mockTransition).not.toHaveBeenCalled();
    expect(mockState.tables.plan_holds[0].status).toBe('resumed');
    expect(bells('plan_hold_accept_interrupted')).toHaveLength(0);
  });

  test('a failed paired accept restores Away Mode only while the row still holds the date it wrote', async () => {
    const { restoreAwayMode } = require('../services/cancellation-resolution/holds');
    seed({});
    mockState.tables.property_preferences = [{ id: 'pp1', customer_id: 'c1', away_mode_until: daysOut(30) }];
    await restoreAwayMode('c1', daysOut(5), daysOut(30));
    expect(mockState.tables.property_preferences[0].away_mode_until).toBe(daysOut(5));
    mockState.tables.property_preferences = [{ id: 'pp1', customer_id: 'c1', away_mode_until: daysOut(60) }];
    await restoreAwayMode('c1', daysOut(5), daysOut(30));
    expect(mockState.tables.property_preferences[0].away_mode_until).toBe(daysOut(60));
  });

  test('Away Mode reads the prior value, writes the preference and records it on the holds under one row lock; a same-case retry keeps its first attempt\'s value', async () => {
    const { startAwayMode } = require('../services/cancellation-resolution/holds');
    const lawn = JSON.stringify({ moved: [], toSkip: [], skipped: [], skipsFinal: false, acceptCommitted: false });
    holdSeed({ moved_visits: lawn });
    mockState.tables.property_preferences = [{ id: 'pp1', customer_id: 'c1', away_mode_until: daysOut(5) }];
    mockState.forUpdate = 0;
    expect(await startAwayMode({ customerId: 'c1', caseId: 'k', until: daysOut(30), holdIds: ['h1'] })).toMatchObject({ until: daysOut(30), previousUntil: daysOut(5) });
    expect(mockState.forUpdate).toBeGreaterThanOrEqual(2); // the preference row and the hold row
    expect(mockState.tables.property_preferences[0].away_mode_until).toBe(daysOut(30));
    expect(JSON.parse(mockState.tables.plan_holds[0].moved_visits).awayPairing).toEqual({ previousUntil: daysOut(5), until: daysOut(30) });
    // The retry finds the preference already at `until` and still restores the first value.
    expect(await startAwayMode({ customerId: 'c1', caseId: 'k', until: daysOut(30), holdIds: ['h1'] })).toMatchObject({ previousUntil: daysOut(5) });
    expect(JSON.parse(mockState.tables.plan_holds[0].moved_visits).awayPairing).toEqual({ previousUntil: daysOut(5), until: daysOut(30) });
  });

  test('a same-case Away Mode retry whose first attempt had no prior date records null, not the live preference value', async () => {
    const { startAwayMode } = require('../services/cancellation-resolution/holds');
    // The first attempt wrote this record when the customer had no prior
    // date: JSON.stringify dropped the undefined previousUntil key.
    holdSeed({ moved_visits: JSON.stringify({ moved: [], toSkip: [], skipped: [], skipsFinal: false, acceptCommitted: false, awayPairing: { until: daysOut(30) } }) });
    mockState.tables.property_preferences = [{ id: 'pp1', customer_id: 'c1', away_mode_until: daysOut(30) }];
    expect(await startAwayMode({ customerId: 'c1', caseId: 'k', until: daysOut(30), holdIds: ['h1'] })).toMatchObject({ until: daysOut(30), previousUntil: null });
    expect(JSON.parse(mockState.tables.plan_holds[0].moved_visits).awayPairing.previousUntil ?? null).toBe(null);
  });

  test('Away Mode creates a customer\'s first preferences row conflict-safely, and writes its staff note only when asked', async () => {
    const { startAwayMode, noteAwayMode } = require('../services/cancellation-resolution/holds');
    seed({});
    mockState.tables.property_preferences = [];
    expect(await startAwayMode({ customerId: 'c1', caseId: 'k', until: daysOut(30) })).toMatchObject({ previousUntil: null });
    expect(mockState.tables.property_preferences).toHaveLength(1);
    expect(mockState.tables.property_preferences[0].away_mode_until).toBe(daysOut(30));
    // A second accept finds the row the first created: still exactly one.
    await startAwayMode({ customerId: 'c1', caseId: 'k2', until: daysOut(40) });
    expect(mockState.tables.property_preferences).toHaveLength(1);
    // No note from the write itself: a rolled-back accept must leave none.
    expect(mockState.tables.customer_interactions).toHaveLength(0);
    await noteAwayMode({ customerId: 'c1', caseId: 'k', until: daysOut(40) });
    expect(mockState.tables.customer_interactions.map((n) => n.subject)).toEqual([`Away Mode until ${daysOut(40)} (cancel flow)`]);
  });

  test('undoing an unfinished paired accept also puts Away Mode back — unless the preference changed since', async () => {
    const seedPaired = (awayNow) => {
      holdSeed({ created_at: new Date(Date.now() - 60 * 60 * 1000),
        moved_visits: JSON.stringify({ moved: [], toSkip: [], skipped: [], skipsFinal: false, acceptCommitted: false, awayPairing: { previousUntil: null, until: daysOut(30) } }) });
      mockState.tables.property_preferences = [{ id: 'pp1', customer_id: 'c1', away_mode_until: awayNow }];
    };
    seedPaired(daysOut(30));
    await runPlanHoldLifecycle({ today: TODAY });
    expect(mockState.tables.property_preferences[0].away_mode_until).toBe(null);
    seedPaired(daysOut(60));
    await runPlanHoldLifecycle({ today: TODAY });
    expect(mockState.tables.property_preferences[0].away_mode_until).toBe(daysOut(60));
  });

  test('undoing an unfinished accept restores Away Mode from the locked row when a same-case retry paired it after the bulk read', async () => {
    // The bulk read sees no pairing; the retry records it before the undo's row lock.
    holdSeed({ created_at: new Date(Date.now() - 60 * 60 * 1000),
      moved_visits: JSON.stringify({ moved: [], toSkip: [], skipped: [], skipsFinal: false, acceptCommitted: false }) });
    mockState.tables.property_preferences = [{ id: 'pp1', customer_id: 'c1', away_mode_until: daysOut(30) }];
    const db = require('../models/db');
    const openTrx = db.transaction;
    db.transaction = async (cb) => {
      const rec = JSON.parse(mockState.tables.plan_holds[0].moved_visits);
      if (rec.awayPairing === undefined) {
        mockState.tables.plan_holds[0].moved_visits = JSON.stringify({ ...rec, awayPairing: { previousUntil: daysOut(5), until: daysOut(30) } });
      }
      return openTrx(cb);
    };
    try {
      await runPlanHoldLifecycle({ today: TODAY });
    } finally { db.transaction = openTrx; }
    expect(mockState.tables.property_preferences[0].away_mode_until).toBe(daysOut(5));
  });

  test('a resumed hold whose first visit back is months after the return date still gets its text a week before it', async () => {
    holdSeed({ status: 'resumed', resume_on: daysOut(-120) }, [lawnVisit('back', daysOut(5))]);
    expect((await runPlanHoldLifecycle({ today: TODAY })).reminded).toBe(1);
    expect(renderRequiredSmsTemplate).toHaveBeenLastCalledWith('plan_hold_restart_first_visit', expect.objectContaining({ visit_date: displayOf(daysOut(5)) }), expect.anything());
  });

  test('a send that does not go through gives its claim back for tomorrow; a claim whose send never confirmed rings the office once', async () => {
    holdSeed({ resume_on: daysOut(2) }, [lawnVisit('back', daysOut(3))]);
    mockSms.mockResolvedValueOnce({ sent: false });
    await sendDueRestartTexts(['h1']);
    expect(mockState.tables.plan_holds[0].reminder_sent_at).toBe(null);
    expect(JSON.parse(mockState.tables.plan_holds[0].moved_visits).reminderClaim).toBeUndefined();

    const claimed = new Date(Date.now() - 2 * 60 * 60 * 1000);
    holdSeed({ resume_on: daysOut(2), reminder_sent_at: claimed,
      moved_visits: JSON.stringify({ moved: [], toSkip: [], skipped: [], skipsFinal: true, acceptCommitted: true, reminderClaim: { at: claimed.toISOString(), visitId: 'back', delivered: false } }) },
    [lawnVisit('back', daysOut(3))]);
    mockSms.mockClear();
    await runPlanHoldLifecycle({ today: TODAY });
    await runPlanHoldLifecycle({ today: TODAY });
    expect(mockSms).not.toHaveBeenCalled();
    expect(bells('plan_hold_restart_text_unconfirmed')).toHaveLength(1);
  });

  test('no restart text for a hold whose accept has not finished, or one undone just before the send', async () => {
    holdSeed({ resume_on: daysOut(2), moved_visits: JSON.stringify({ moved: [], toSkip: [], skipped: [], skipsFinal: false, acceptCommitted: false }) }, [lawnVisit('back', daysOut(3))]);
    await runPlanHoldLifecycle({ today: TODAY });
    expect(mockSms).not.toHaveBeenCalled();

    holdSeed({ resume_on: daysOut(2) }, [lawnVisit('back', daysOut(3))]);
    const db = require('../models/db');
    const openTrx = db.transaction;
    db.transaction = async (cb) => { mockState.tables.plan_holds[0].status = 'cancelled'; return openTrx(cb); };
    try {
      await sendDueRestartTexts(['h1']);
    } finally { db.transaction = openTrx; }
    expect(mockSms).not.toHaveBeenCalled();
  });

  test('a first visit back that changed between the read and the send is not texted with the stale date', async () => {
    holdSeed({ resume_on: daysOut(2) }, [lawnVisit('back', daysOut(3))]);
    const db = require('../models/db');
    const openTrx = db.transaction;
    db.transaction = async (cb) => { mockState.tables.scheduled_services[0].scheduled_date = daysOut(6); return openTrx(cb); };
    try {
      await sendDueRestartTexts(['h1']);
    } finally { db.transaction = openTrx; }
    expect(mockSms).not.toHaveBeenCalled();
    expect(mockState.tables.plan_holds[0].reminder_sent_at).toBe(null);
    await sendDueRestartTexts(['h1']);
    expect(renderRequiredSmsTemplate).toHaveBeenLastCalledWith('plan_hold_restart_first_visit', expect.objectContaining({ visit_date: displayOf(daysOut(6)) }), expect.anything());
  });

  test('marking an accept fails when one of its holds was undone meanwhile — nothing gets marked', async () => {
    const { markHoldsAccepted } = require('../services/cancellation-resolution/holds');
    const rec = JSON.stringify({ moved: [], toSkip: [], skipped: [], skipsFinal: false, acceptCommitted: false });
    seed({ holds: [
      { id: 'h1', customer_id: 'c1', family_key: 'lawn_care', status: 'active', moved_visits: rec },
      { id: 'h2', customer_id: 'c1', family_key: 'mosquito', status: 'cancelled', moved_visits: rec },
    ] });
    await expect(markHoldsAccepted(['h1', 'h2'])).rejects.toThrow('no longer active');
    await expect(markHoldsAccepted(['h1', 'missing'])).rejects.toThrow('no longer active');
  });

  test('no restart text once the first visit back is underway', async () => {
    holdSeed({ resume_on: daysOut(-2), status: 'resumed' }, [lawnVisit('back', TODAY, { status: 'en_route' })]);
    await runPlanHoldLifecycle({ today: TODAY });
    holdSeed({ resume_on: daysOut(-2), status: 'resumed' }, [lawnVisit('back', TODAY, { track_state: 'on_property' })]);
    await runPlanHoldLifecycle({ today: TODAY });
    expect(mockSms).not.toHaveBeenCalled();
  });

  test.each(['voice_agent', 'ai_call_pipeline_followup'])('a %s booking still awaiting the office is not a visit: no hold for it, never skipped, never named as the first visit back', async (sourceAction) => {
    const review = { status: 'pending', source_action: sourceAction, customer_confirmed: false };
    seed({
      customers: [{ id: 'c1', monthly_rate: 150, billing_mode: 'monthly_membership' }],
      components: [{ customer_id: 'c1', family_key: 'lawn_care', monthly_rate: 90 }],
      visits: [lawnVisit('req', daysOut(6), review), lawnVisit('back', daysOut(45))],
    });
    expect(await startHold({ customerId: 'c1', caseId: 'k', familyKey: 'lawn_care', resumeOn: daysOut(30) })).toMatchObject({ notNeeded: true, nextVisitOn: daysOut(45) });

    holdSeed({ resume_on: daysOut(2) }, [lawnVisit('req', daysOut(3), review), lawnVisit('back', daysOut(6))]);
    await runPlanHoldLifecycle({ today: TODAY });
    expect(renderRequiredSmsTemplate).toHaveBeenLastCalledWith('plan_hold_restart_first_visit', expect.objectContaining({ visit_date: displayOf(daysOut(6)) }), expect.anything());
  });

  test('the restart text retires once its moment has passed or the office owns the restart: no daily re-asking, one bell', async () => {
    holdSeed({ status: 'resumed', resume_on: daysOut(-30) }, [lawnVisit('back', daysOut(-2), { status: 'completed' })]);
    await runPlanHoldLifecycle({ today: TODAY });
    expect(JSON.parse(mockState.tables.plan_holds[0].moved_visits)).toMatchObject({ reminderRetired: 'window_passed' });

    holdSeed({ resume_on: daysOut(0) }, []);
    await runPlanHoldLifecycle({ today: TODAY });
    await runPlanHoldLifecycle({ today: TODAY });
    expect(bells('plan_hold_no_visit_back')).toHaveLength(1);
    expect(JSON.parse(mockState.tables.plan_holds[0].moved_visits)).toMatchObject({ reminderRetired: 'no_visit_back' });
  });

  test('a churned customer\'s resumed hold retires its restart text for good', async () => {
    holdSeed({ status: 'resumed', resume_on: daysOut(-5) }, [lawnVisit('back', daysOut(3))]);
    mockState.tables.customers[0].pipeline_stage = 'churned';
    await runPlanHoldLifecycle({ today: TODAY });
    expect(JSON.parse(mockState.tables.plan_holds[0].moved_visits || '{}')).toMatchObject({ reminderRetired: 'customer_inactive' });
    mockState.tables.customers[0].pipeline_stage = 'active_customer';
    await runPlanHoldLifecycle({ today: TODAY });
    expect(mockSms).not.toHaveBeenCalled();
    expect(mockState.tables.plan_holds[0].status).toBe('resumed');
  });

  test('a first visit back moved right before the send gives the claim back quietly: no text, no alarm', async () => {
    holdSeed({ resume_on: daysOut(0) }, [lawnVisit('back', daysOut(1))]);
    const { renderRequiredSmsTemplate: render } = require('../services/sms-template-renderer');
    render.mockImplementationOnce(async () => 'body');
    const db = require('../models/db');
    const openTrx = db.transaction;
    db.transaction = async (cb) => { const r = await openTrx(cb); mockState.tables.scheduled_services[0].scheduled_date = daysOut(4); return r; };
    try {
      await sendDueRestartTexts(['h1']);
    } finally { db.transaction = openTrx; }
    expect(mockSms).not.toHaveBeenCalled();
    expect(mockState.tables.plan_holds[0].reminder_sent_at).toBe(null);
    expect(bells('plan_hold_restart_text_undelivered')).toHaveLength(0);
  });

  test('an earlier visit scheduled after the claim is caught at the send: the text is not sent naming the later one', async () => {
    holdSeed({ resume_on: daysOut(0) }, [lawnVisit('back', daysOut(4))]);
    const db = require('../models/db');
    const openTrx = db.transaction;
    db.transaction = async (cb) => {
      const r = await openTrx(cb);
      mockState.tables.scheduled_services.unshift(lawnVisit('earlier', daysOut(2))); // the mock does not sort by date
      return r;
    };
    try {
      await sendDueRestartTexts(['h1']);
    } finally { db.transaction = openTrx; }
    expect(mockSms).not.toHaveBeenCalled();
    expect(mockState.tables.plan_holds[0].reminder_sent_at).toBe(null);
    // The next run names the real first visit back.
    await sendDueRestartTexts(['h1']);
    expect(renderRequiredSmsTemplate).toHaveBeenLastCalledWith('plan_hold_restart_first_visit', expect.objectContaining({ visit_date: displayOf(daysOut(2)) }), expect.anything());
    expect(mockSms).toHaveBeenCalledTimes(1);
  });

  test('a rescheduled placeholder after the return date is not the first visit back — the text names the real visit', async () => {
    holdSeed({}, [lawnVisit('placeholder', daysOut(22), { status: 'rescheduled' }), lawnVisit('back', daysOut(25))]);
    expect((await runPlanHoldLifecycle({ today: daysOut(20) })).reminded).toBe(1);
    expect(renderRequiredSmsTemplate).toHaveBeenLastCalledWith('plan_hold_restart_first_visit', expect.objectContaining({ visit_date: displayOf(daysOut(25)) }), expect.anything());
    expect(mockSms.mock.calls[0][0].metadata).toMatchObject({ visit_id: 'back' });
  });

  test('accept-time send: a hold whose first visit back is inside the week is texted at once, claimed before the send, and never twice', async () => {
    holdSeed({ resume_on: daysOut(2) }, [lawnVisit('back', daysOut(3))]);
    mockSms.mockImplementationOnce(async () => {
      // The claim (the stamp) is committed before the provider is asked.
      expect(mockState.tables.plan_holds[0].reminder_sent_at).toBeTruthy();
      return { sent: true };
    });
    await sendDueRestartTexts(['h1']);
    expect(mockSms).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mockState.tables.plan_holds[0].moved_visits).reminderClaim).toMatchObject({ visitId: 'back', delivered: true });
    await sendDueRestartTexts(['h1']);
    expect((await runPlanHoldLifecycle({ today: TODAY })).reminded).toBe(0);
    expect(mockSms).toHaveBeenCalledTimes(1);
  });

  test('a short pause texts at once (first visit back under 7 days out); a RESUMED hold whose first visit back comes later still gets its text', async () => {
    holdSeed({ resume_on: daysOut(3), tier_protected_until: daysOut(3) }, [lawnVisit('back', daysOut(3))]);
    expect((await runPlanHoldLifecycle({ today: TODAY })).reminded).toBe(1);
    expect(renderRequiredSmsTemplate).toHaveBeenLastCalledWith('plan_hold_restart_first_visit', expect.objectContaining({ visit_date: displayOf(daysOut(3)) }), expect.anything());

    // Dues came back on the return date (3 days ago); the first visit back is in 4 days.
    mockSms.mockClear();
    holdSeed({ status: 'resumed', resume_on: daysOut(-3) }, [lawnVisit('back', daysOut(4))]);
    expect((await runPlanHoldLifecycle({ today: TODAY })).reminded).toBe(1);
    expect(mockSms).toHaveBeenCalledTimes(1);
    expect(mockState.tables.plan_holds[0].reminder_sent_at).toBeTruthy();

    // Once the first visit back has gone by, the moment for the text has
    // passed: nothing is sent late.
    mockSms.mockClear();
    holdSeed({ status: 'resumed', resume_on: daysOut(-30) }, [lawnVisit('back', daysOut(-2), { status: 'completed' })]);
    expect((await runPlanHoldLifecycle({ today: TODAY })).reminded).toBe(0);
    expect(mockSms).not.toHaveBeenCalled();
  });

  test('the return date restores dues even when no text went out (no visit back yet): bell for the office, no message', async () => {
    holdSeed({ resume_on: daysOut(0) }, []);
    const out = await runPlanHoldLifecycle({ today: TODAY });
    expect(out).toMatchObject({ reminded: 0, resumed: 1 });
    expect(mockSms).not.toHaveBeenCalled();
    expect(mockState.tables.plan_holds[0].status).toBe('resumed');
    expect(Number(mockState.tables.customer_plan_rates.find((c) => c.family_key === 'lawn_care').monthly_rate)).toBe(90);
    expect(bells('plan_hold_no_visit_back')).toHaveLength(1);
    expect(bells('plan_hold_no_visit_back')[0][3]).toMatchObject({ bell: true, dedupeKey: 'plan_hold_no_visit_back:h1' });

    // Before the return date, no visit yet is not a problem.
    mockNotifyAdmin.mockClear();
    holdSeed({ resume_on: daysOut(5) }, []);
    await runPlanHoldLifecycle({ today: TODAY });
    expect(bells('plan_hold_no_visit_back')).toHaveLength(0);
  });

  test('an undelivered text is retried next run and rings the office only when the first visit back is tomorrow or sooner', async () => {
    mockSms.mockResolvedValue({ sent: false });
    holdSeed({ resume_on: daysOut(5) }, [lawnVisit('back', daysOut(5))]);
    const week = await runPlanHoldLifecycle({ today: TODAY });
    expect(week).toMatchObject({ reminded: 0, errors: ['remind_unsent:h1'] });
    expect(mockState.tables.plan_holds[0].reminder_sent_at).toBeNull();
    expect(bells('plan_hold_restart_text_undelivered')).toHaveLength(0);

    await runPlanHoldLifecycle({ today: daysOut(4) }); // visit is tomorrow
    expect(mockState.tables.plan_holds[0].reminder_sent_at).toBeNull();
    expect(bells('plan_hold_restart_text_undelivered')).toHaveLength(1);
    expect(bells('plan_hold_restart_text_undelivered')[0][3]).toMatchObject({ bell: true, dedupeKey: 'plan_hold_restart_text_undelivered:h1' });
  });
});

describe('planScopedWindDown (ruling C-3)', () => {
  const visitRow = (family, extra = {}) => ({
    id: `v-${family}`, customer_id: 'c1', status: 'confirmed', scheduled_date: daysOut(10),
    recurring_ongoing: true, is_recurring: true, service_type: family === 'lawn_care' ? 'Lawn Care Service' : 'Quarterly Pest Control Service',
    ...extra,
  });

  test('fails closed on unowned scope, whole-account scope, and unattributed monthly lane', async () => {
    seed({ customers: [{ id: 'c1', waveguard_tier: 'Silver', monthly_rate: 150, billing_mode: 'monthly_membership', active: true }], visits: [visitRow('lawn_care'), visitRow('pest_control')] });
    expect((await planScopedWindDown('c1', ['mosquito'])).error).toBe('scope_not_owned');
    expect((await planScopedWindDown('c1', ['lawn_care', 'pest_control'])).error).toBe('scope_is_whole_account');
    expect((await planScopedWindDown('c1', ['lawn_care'])).error).toBe('scoped_unattributed');
  });

  test('demotes the tier and reprices the remaining family from its gross', async () => {
    seed({
      customers: [{ id: 'c1', waveguard_tier: 'Silver', monthly_rate: 150, billing_mode: 'monthly_membership', active: true }],
      components: [
        { customer_id: 'c1', family_key: 'lawn_care', monthly_rate: 90 },
        { customer_id: 'c1', family_key: 'pest_control', monthly_rate: 60 },
      ],
      visits: [visitRow('lawn_care'), visitRow('pest_control')],
    });
    const plan = await planScopedWindDown('c1', ['lawn_care']);
    expect(plan.ok).toBe(true);
    expect(plan.tierBefore).toBe('Silver');
    expect(plan.tierAfter).toBe('Bronze');
    expect(plan.remaining).toEqual(['pest_control']);
    // Component is net of the Silver discount; Bronze reprices from gross.
    const gross = 60 / (1 - plan.discountBefore);
    const expected = Math.round(gross * (1 - plan.discountAfter) * 100) / 100;
    expect(plan.remainingRates[0].after).toBe(expected);
    expect(plan.scalarAfter).toBe(expected);
    // Demotion never lowers the remaining family's rate.
    expect(plan.remainingRates[0].after).toBeGreaterThanOrEqual(60);
  });

  test('a HELD remaining family reprices its saved hold rate, not its zeroed component', async () => {
    seed({
      customers: [{ id: 'c1', waveguard_tier: 'Silver', monthly_rate: 60, billing_mode: 'monthly_membership', active: true }],
      components: [
        { customer_id: 'c1', family_key: 'lawn_care', monthly_rate: 0, source: 'plan_hold' },
        { customer_id: 'c1', family_key: 'pest_control', monthly_rate: 60 },
      ],
      holds: [{ id: 'h9', customer_id: 'c1', family_key: 'lawn_care', status: 'active', held_monthly_rate: 90, resume_on: daysOut(30), created_at: new Date() }],
      visits: [visitRow('lawn_care'), visitRow('pest_control')],
    });
    const plan = await planScopedWindDown('c1', ['pest_control']);
    expect(plan.ok).toBe(true);
    const lawn = plan.remainingRates.find((r) => r.family === 'lawn_care');
    expect(lawn.heldHoldId).toBe('h9');
    expect(lawn.before).toBe(90);
    expect(lawn.after).toBeGreaterThan(90); // Silver → Bronze from the HELD rate
    expect(plan.scalarAfter).toBe(0);      // held family contributes 0 until resume
  });

  test('a rate-bearing NON-monthly lane demotes the tier only — no attribution demand, scalar untouched (#3140)', async () => {
    // annual_prepay / per_visit rows carry a legacy monthly_rate; the old
    // rate>0 shortcut classified them monthly, failed closed on missing
    // components, and rewrote their monthly_rate (Codex #3669 r3 P2).
    seed({
      customers: [{ id: 'c1', waveguard_tier: 'Silver', monthly_rate: 150, billing_mode: 'annual_prepay', active: true }],
      visits: [visitRow('lawn_care'), visitRow('pest_control')],
    });
    const plan = await planScopedWindDown('c1', ['lawn_care']);
    expect(plan.ok).toBe(true); // no scoped_unattributed despite zero components
    expect(plan.monthlyLane).toBe(false);
    expect(plan.perApplicationLane).toBe(false);
    expect(plan.tierAfter).toBe('Bronze');
    // applyScopedWindDown writes monthly_rate only when plan.monthlyLane —
    // the passthrough scalar + false flag mean the legacy rate is never touched.
    expect(plan.scalarAfter).toBe(150);
    expect(plan.remainingRates[0].after).toBe(null); // no monthly reprice
  });

  test('per-application lane: surviving uninvoiced rows are repriced at the demoted tier', async () => {
    seed({
      customers: [{ id: 'c1', waveguard_tier: 'Silver', monthly_rate: null, billing_mode: 'per_application', active: true }],
      visits: [
        visitRow('lawn_care'),
        { ...visitRow('pest_control'), estimated_price: 90, primary_line_price: 90 },
      ],
    });
    const plan = await planScopedWindDown('c1', ['lawn_care']);
    expect(plan.ok).toBe(true);
    expect(plan.perApplicationLane).toBe(true);
    expect(plan.perAppRows).toHaveLength(1);
    expect(plan.perAppRows[0]).toMatchObject({ family: 'pest_control', before: 90 });
    expect(plan.perAppRows[0].after).toBeGreaterThan(90);
    // An already-INVOICED surviving row bills at its fixed terms — the
    // apply step skips it, so the plan (what the card shows, fingerprints,
    // and the operator approves) must not list it as a change (codex GH
    // r26 P1). A voided invoice does not fix the price.
    const invoicedId = plan.perAppRows[0].id;
    mockState.tables.invoices = [{ id: 'inv-1', scheduled_service_id: invoicedId, status: 'paid' }];
    const fixed = await planScopedWindDown('c1', ['lawn_care']);
    expect(fixed.ok).toBe(true);
    expect(fixed.perAppRows).toEqual([]);
    mockState.tables.invoices = [{ id: 'inv-1', scheduled_service_id: invoicedId, status: 'void' }];
    const voided = await planScopedWindDown('c1', ['lawn_care']);
    expect(voided.perAppRows).toHaveLength(1);
  });
});

describe('scoped wind-down under the rung-6 writer lock (#3666 r34 — the pricing race)', () => {
  const visitRow = (family, extra = {}) => ({
    id: `v-${family}`, customer_id: 'c1', status: 'confirmed', scheduled_date: daysOut(10),
    recurring_ongoing: true, is_recurring: true, service_type: family === 'lawn_care' ? 'Lawn Care Service' : 'Quarterly Pest Control Service',
    ...extra,
  });
  const perAppCustomer = () => ({ id: 'c1', waveguard_tier: 'Silver', monthly_rate: null, billing_mode: 'per_application', active: true });

  test('pinnedScope: after the sweep the swept family owns no live rows, yet the boundary re-plan keeps it in scope and re-derives ONLY the surviving side', async () => {
    seed({ customers: [perAppCustomer()], visits: [visitRow('lawn_care'), { ...visitRow('pest_control'), estimated_price: 90, primary_line_price: 90 }] });
    const entry = await planScopedWindDown('c1', ['lawn_care']);
    expect(entry.ok).toBe(true);
    // The sweep cancelled the lawn rows.
    mockState.tables.scheduled_services = [{ ...visitRow('pest_control'), estimated_price: 90, primary_line_price: 90 }];
    expect((await planScopedWindDown('c1', ['lawn_care'])).error).toBe('scope_not_owned');
    const fresh = await planScopedWindDown('c1', ['lawn_care'], require('../models/db'), { pinnedScope: entry.inScope });
    expect(fresh.ok).toBe(true);
    expect(fresh.inScope).toEqual(['lawn_care']);
    expect(fresh.remaining).toEqual(['pest_control']);
    expect(scopedPricingFingerprint(fresh)).toBe(scopedPricingFingerprint(entry));
    // A surviving-family visit that appeared during the sweep IS in the fresh plan.
    mockState.tables.scheduled_services.push({ ...visitRow('pest_control'), id: 'v-new', estimated_price: 90, primary_line_price: 90 });
    const drifted = await planScopedWindDown('c1', ['lawn_care'], require('../models/db'), { pinnedScope: entry.inScope });
    expect(drifted.perAppRows.map((r) => r.id).sort()).toEqual(['v-new', 'v-pest_control']);
    expect(scopedPricingFingerprint(drifted)).not.toBe(scopedPricingFingerprint(entry));
  });

  test('a surviving-family visit landing between approval and the boundary refuses the wind-down (scoped_pricing_changed) — no demote, no reprice', async () => {
    seed({ customers: [perAppCustomer()], visits: [visitRow('lawn_care'), { ...visitRow('pest_control'), estimated_price: 90, primary_line_price: 90 }] });
    const entry = await planScopedWindDown('c1', ['lawn_care']);
    const approved = scopedPricingFingerprint(entry);
    mockState.tables.scheduled_services = [
      { ...visitRow('pest_control'), estimated_price: 90, primary_line_price: 90 },
      { ...visitRow('pest_control'), id: 'v-new', estimated_price: 90, primary_line_price: 90 },
    ];
    mockState.tables.service_requests = [{ id: 'req-1', metadata: null }];
    await expect(applyScopedWindDown('c1', entry, { requestId: 'req-1', scopedFamilies: ['lawn_care'], approvedScopedPricing: approved }))
      .rejects.toMatchObject({ code: 'scoped_pricing_changed' });
    expect(mockState.tables.customers[0].waveguard_tier).toBe('Silver');
    expect(mockState.tables.scheduled_services.every((r) => r.estimated_price === 90)).toBe(true);
  });

  test('unchanged live state applies the FRESH plan under the lock — the lock is the first statement, the demote and reprice land, the request is stamped', async () => {
    seed({ customers: [perAppCustomer()], visits: [visitRow('lawn_care'), { ...visitRow('pest_control'), estimated_price: 90, primary_line_price: 90 }] });
    const entry = await planScopedWindDown('c1', ['lawn_care']);
    const approved = scopedPricingFingerprint(entry);
    mockState.tables.scheduled_services = [{ ...visitRow('pest_control'), estimated_price: 90, primary_line_price: 90 }];
    mockState.tables.service_requests = [{ id: 'req-1', metadata: null }];
    require('../models/db').raw.mockClear();
    const out = await applyScopedWindDown('c1', entry, { requestId: 'req-1', scopedFamilies: ['lawn_care'], approvedScopedPricing: approved });
    expect(lockCalls()[0]).toEqual(['customer-comms:c1']);
    expect(out.plan.remaining).toEqual(['pest_control']);
    expect(mockState.tables.customers[0].waveguard_tier).toBe('Bronze');
    expect(mockState.tables.scheduled_services[0].estimated_price).toBeGreaterThan(90);
    expect(JSON.parse(mockState.tables.service_requests[0].metadata).cancel_plan.scopedWindDownCommitted).toBe(true);
  });

  test('a plan hold takes the same writer lock before touching the ledger', async () => {
    seed({
      customers: [{ id: 'c1', waveguard_tier: 'Silver', monthly_rate: 150, billing_mode: 'monthly_membership', active: true, tier_protected_until: null }],
      components: [{ customer_id: 'c1', family_key: 'lawn_care', monthly_rate: 90 }, { customer_id: 'c1', family_key: 'pest_control', monthly_rate: 60 }],
      visits: [visitRow('lawn_care'), visitRow('pest_control')],
    });
    const db = require('../models/db');
    db.raw.mockClear();
    // A ledger writer commits just before the hold's transaction opens: the
    // rate the hold records must be the one read UNDER the lock, not the
    // eligibility read from before the visit moves.
    const openTrx = db.transaction;
    db.transaction = async (cb) => {
      mockState.tables.customer_plan_rates.find((c) => c.family_key === 'lawn_care').monthly_rate = 75;
      return openTrx(cb);
    };
    try {
      const res = await startHold({ customerId: 'c1', caseId: 'k', familyKey: 'lawn_care', resumeOn: daysOut(90) });
      expect(res.holdId).toBeTruthy();
    } finally { db.transaction = openTrx; }
    expect(lockCalls()).toContainEqual(['customer-comms:c1']);
    expect(Number(mockState.tables.plan_holds[0].held_monthly_rate)).toBe(75);
    expect(Number(mockState.tables.customers[0].monthly_rate)).toBe(60);
  });
});

test('a hold is refused under the lock when a visit to skip was cancelled in the gap, a moved prepaid visit is gone, or a concurrent hold landed', async () => {
  const db = require('../models/db');
  seed({
    customers: [{ id: 'c1', waveguard_tier: 'Silver', monthly_rate: null, billing_mode: 'per_application', active: true, tier_protected_until: null }],
    visits: [lawnVisit('l1', daysOut(5))],
  });
  const openTrx = db.transaction;
  // A scoped wind-down cancelled the lawn visits between the plan and the hold write.
  db.transaction = async (cb) => { mockState.tables.scheduled_services[0].status = 'cancelled'; return openTrx(cb); };
  try {
    await expect(startHold({ customerId: 'c1', caseId: 'k', familyKey: 'lawn_care', resumeOn: daysOut(90) })).rejects.toMatchObject({ code: 'hold_setup_failed' });
  } finally { db.transaction = openTrx; }
  expect(mockState.tables.plan_holds || []).toHaveLength(0);
  expect(mockState.tables.customers[0].tier_protected_until).toBeNull();

  // A prepaid visit already moved to the return date is cancelled in the gap: refused, the move is put back.
  seed({
    customers: [{ id: 'c1', monthly_rate: null, billing_mode: 'per_application', active: true, tier_protected_until: null }],
    visits: [lawnVisit('p1', daysOut(5)), lawnVisit('s1', daysOut(12))],
  });
  mockCovered.mockResolvedValue(new Set(['p1']));
  db.transaction = async (cb) => { mockState.tables.scheduled_services.find((v) => v.id === 'p1').status = 'cancelled'; return openTrx(cb); };
  try {
    await expect(startHold({ customerId: 'c1', caseId: 'k', familyKey: 'lawn_care', resumeOn: daysOut(90) })).rejects.toMatchObject({ code: 'hold_setup_failed' });
  } finally { db.transaction = openTrx; }
  expect(mockReschedule).toHaveBeenLastCalledWith('p1', daysOut(5), { start: '08:00', end: '10:00' }, 'plan_hold_revert', 'customer', { suppressTechNotice: true, seriesPolicy: 'single', visitPolicy: 'single', expect: { scheduled_date: daysOut(90), window_start: '08:00', window_end: '10:00', visit_id: null } });
  expect(mockState.tables.plan_holds || []).toHaveLength(0);

  // A concurrent hold for the same family committed first.
  seed({ customers: [{ id: 'c1', monthly_rate: null, billing_mode: 'per_application', active: true, tier_protected_until: null }], visits: [lawnVisit('l1', daysOut(5))] });
  db.transaction = async (cb) => { mockState.tables.plan_holds = [{ id: 'h-race', customer_id: 'c1', family_key: 'lawn_care', status: 'active', created_at: new Date() }]; return openTrx(cb); };
  try {
    await expect(startHold({ customerId: 'c1', caseId: 'k', familyKey: 'lawn_care', resumeOn: daysOut(90) })).rejects.toMatchObject({ code: 'hold_setup_failed' });
  } finally { db.transaction = openTrx; }
  expect(mockState.tables.plan_holds).toHaveLength(1);
});

test('a visit booked into the pause in the gap refuses the hold — the skip set must match the live in-pause set by identity', async () => {
  const db = require('../models/db');
  seed({
    customers: [{ id: 'c1', waveguard_tier: 'Silver', monthly_rate: null, billing_mode: 'per_application', active: true, tier_protected_until: null }],
    visits: [lawnVisit('l1', daysOut(5))],
  });
  const openTrx = db.transaction;
  db.transaction = async (cb) => {
    mockState.tables.scheduled_services.push(lawnVisit('l-new', daysOut(20)));
    return openTrx(cb);
  };
  try {
    await expect(startHold({ customerId: 'c1', caseId: 'k', familyKey: 'lawn_care', resumeOn: daysOut(90) })).rejects.toMatchObject({ code: 'hold_setup_failed' });
  } finally { db.transaction = openTrx; }
  expect(mockState.tables.plan_holds || []).toHaveLength(0);
  expect(mockTransition).not.toHaveBeenCalled();
});

describe('boundary re-plan refusals', () => {
  const visitRow = (family, extra = {}) => ({
    id: `v-${family}`, customer_id: 'c1', status: 'confirmed', scheduled_date: daysOut(10),
    recurring_ongoing: true, is_recurring: true, service_type: family === 'lawn_care' ? 'Lawn Care Service' : 'Quarterly Pest Control Service',
    ...extra,
  });
  const perAppCustomer = () => ({ id: 'c1', waveguard_tier: 'Silver', monthly_rate: null, billing_mode: 'per_application', active: true });

  test('a live row still in the swept (pinned) family — booked after the sweep — refuses the wind-down instead of demoting around it', async () => {
    seed({ customers: [perAppCustomer()], visits: [visitRow('lawn_care'), { ...visitRow('pest_control'), estimated_price: 90, primary_line_price: 90 }] });
    const entry = await planScopedWindDown('c1', ['lawn_care']);
    const approved = scopedPricingFingerprint(entry);
    // The sweep cancelled v-lawn_care; a new lawn visit was booked afterwards.
    mockState.tables.scheduled_services = [
      { ...visitRow('pest_control'), estimated_price: 90, primary_line_price: 90 },
      { ...visitRow('lawn_care'), id: 'lawn-new' },
    ];
    const fresh = await planScopedWindDown('c1', ['lawn_care'], require('../models/db'), { pinnedScope: entry.inScope });
    expect(fresh).toEqual(expect.objectContaining({ ok: false, error: 'scope_still_live', families: ['lawn_care'] }));
    mockState.tables.service_requests = [{ id: 'req-1', metadata: null }];
    await expect(applyScopedWindDown('c1', entry, { requestId: 'req-1', scopedFamilies: ['lawn_care'], approvedScopedPricing: approved }))
      .rejects.toMatchObject({ code: 'scoped_pricing_changed' });
    expect(mockState.tables.customers[0].waveguard_tier).toBe('Silver');
  });

  test('a read failure during the boundary re-plan is NOT pricing drift — it propagates as a plain wind-down failure', async () => {
    seed({ customers: [perAppCustomer()], visits: [visitRow('lawn_care'), { ...visitRow('pest_control'), estimated_price: 90, primary_line_price: 90 }] });
    const entry = await planScopedWindDown('c1', ['lawn_care']);
    const db = require('../models/db');
    const real = db.getMockImplementation();
    db.mockImplementation((table) => {
      if (String(table).startsWith('customers')) return { where() { return this; }, forUpdate() { return this; }, first: async () => { throw new Error('connection reset'); } };
      return real(table);
    });
    try {
      const err = await applyScopedWindDown('c1', entry, { requestId: 'req-1', scopedFamilies: ['lawn_care'], approvedScopedPricing: scopedPricingFingerprint(entry) }).catch((e) => e);
      expect(err.message).toMatch(/connection reset/);
      expect(err.code).toBeUndefined();
    } finally { db.mockImplementation(real); }
  });
});

describe('boundary inputs and holds under the lock (Codex r3)', () => {
  const visitRow = (family, extra = {}) => ({
    id: `v-${family}`, customer_id: 'c1', status: 'confirmed', scheduled_date: daysOut(10),
    recurring_ongoing: true, is_recurring: true, service_type: family === 'lawn_care' ? 'Lawn Care Service' : 'Quarterly Pest Control Service',
    ...extra,
  });
  const perAppCustomer = () => ({ id: 'c1', waveguard_tier: 'Silver', monthly_rate: null, billing_mode: 'per_application', active: true });

  test('the fingerprint carries the pre-cancel tier and billing mode — a tier or mode edit during the sweep is refused even with unchanged priced outputs', async () => {
    seed({ customers: [perAppCustomer()], visits: [visitRow('lawn_care'), visitRow('pest_control')] });
    const entry = await planScopedWindDown('c1', ['lawn_care']);
    const approved = scopedPricingFingerprint(entry);
    expect(approved).toMatch(/\|tierbefore=Silver\|mode=per_application\|templates=$/);
    // No priced rows (no per-app prices) → tier/monthly/rates/perapp identical…
    mockState.tables.scheduled_services = [visitRow('pest_control')];
    mockState.tables.customers[0].billing_mode = 'monthly_membership';
    mockState.tables.service_requests = [{ id: 'req-1', metadata: null }];
    // …but the lane changed: refused, nothing applied.
    await expect(applyScopedWindDown('c1', entry, { requestId: 'req-1', scopedFamilies: ['lawn_care'], approvedScopedPricing: approved }))
      .rejects.toMatchObject({ code: 'scoped_pricing_changed' });
    expect(mockState.tables.customers[0].waveguard_tier).toBe('Silver');
  });

  test('the wind-down transaction locks the customers row and retires an in-scope hold that slipped in after the unlocked invalidation pass', async () => {
    seed({
      customers: [perAppCustomer()],
      visits: [visitRow('lawn_care'), visitRow('pest_control')],
      holds: [{ id: 'h-late', customer_id: 'c1', family_key: 'lawn_care', status: 'active', resume_on: daysOut(30) },
        { id: 'h-keep', customer_id: 'c1', family_key: 'pest_control', status: 'active', resume_on: daysOut(30) }],
    });
    const entry = await planScopedWindDown('c1', ['lawn_care']);
    mockState.tables.scheduled_services = [visitRow('pest_control')];
    mockState.tables.service_requests = [{ id: 'req-1', metadata: null }];
    mockState.forUpdate = 0;
    await applyScopedWindDown('c1', entry, { requestId: 'req-1', scopedFamilies: ['lawn_care'], approvedScopedPricing: scopedPricingFingerprint(entry) });
    expect(mockState.forUpdate).toBeGreaterThan(0);
    expect(mockState.tables.plan_holds.find((h) => h.id === 'h-late').status).toBe('cancelled');
    expect(mockState.tables.plan_holds.find((h) => h.id === 'h-keep').status).toBe('active');
  });
});

describe('per-application tier drop reprices the series price template', () => {
  const { logger } = { logger: require('../services/logger') };
  let gateOn;
  beforeEach(() => {
    gateOn = true;
    jest.spyOn(require('../config/feature-gates'), 'isEnabled').mockImplementation((g) => (g === 'editApptPriceServiceScope' ? gateOn : false));
  });
  afterEach(() => jest.restoreAllMocks());
  const perAppCustomer = () => ({ id: 'c1', waveguard_tier: 'Silver', monthly_rate: null, billing_mode: 'per_application', active: true });
  const lawn = (extra = {}) => ({
    id: 'v-lawn', customer_id: 'c1', status: 'confirmed', scheduled_date: daysOut(10),
    recurring_ongoing: true, is_recurring: true, service_type: 'Lawn Care Service', ...extra,
  });
  const pestRoot = (extra = {}) => ({
    id: 'root-pest', customer_id: 'c1', status: 'completed', scheduled_date: daysOut(-60),
    recurring_ongoing: true, is_recurring: true, recurring_parent_id: null,
    service_type: 'Quarterly Pest Control Service', ...extra,
  });
  const pestChild = (extra = {}) => ({
    id: 'child-pest', customer_id: 'c1', status: 'confirmed', scheduled_date: daysOut(30),
    recurring_ongoing: false, is_recurring: true, recurring_parent_id: 'root-pest',
    service_type: 'Quarterly Pest Control Service', estimated_price: 115.2, primary_line_price: 115.2, ...extra,
  });
  const overridesOf = (id) => {
    const raw = mockState.tables.scheduled_services.find((r) => r.id === id).recurring_template_overrides;
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  };
  const rowOf = (id) => mockState.tables.scheduled_services.find((r) => r.id === id);
  async function run(customer, visits, opts = {}, { direct = false } = {}) {
    seed({ customers: [customer], visits, ...opts });
    mockState.tables.service_requests = [{ id: 'req-1', metadata: null }];
    const entry = await planScopedWindDown('c1', ['lawn_care']);
    expect(entry.ok).toBe(true);
    // The sweep cancelled the lawn visit.
    mockState.tables.scheduled_services = mockState.tables.scheduled_services.filter((r) => r.id !== 'v-lawn');
    logger.warn.mockClear();
    // direct = apply the entry plan as given (harness path): the in-scope
    // family's series root stays in the fixture to prove it is never touched.
    await applyScopedWindDown('c1', entry, direct
      ? { requestId: 'req-1' }
      : { requestId: 'req-1', scopedFamilies: ['lawn_care'], approvedScopedPricing: scopedPricingFingerprint(entry) });
    return entry;
  }
  const note = () => mockState.tables.customer_interactions[0]?.body || '';

  test('completed root with the anchored-split marker: child and marker go to the Bronze price, the completed root keeps its own price', async () => {
    await run(perAppCustomer(), [lawn(), pestRoot({ estimated_price: 115.2, recurring_template_overrides: { anchored_split_per_visit: 115.2, appointment_address: '1 Main St' } }), pestChild()]);
    expect(rowOf('child-pest').estimated_price).toBe(128);
    expect(rowOf('child-pest').primary_line_price).toBe(128);
    expect(overridesOf('root-pest')).toEqual({ anchored_split_per_visit: 128, appointment_address: '1 Main St' });
    expect(rowOf('root-pest').estimated_price).toBe(115.2);
    expect(note()).toContain('Future-visit price pest_control 115.2 → 128');
  });

  test('completed root with no override and an unstructured price gets an explicit estimated_price override', async () => {
    await run(perAppCustomer(), [lawn(), pestRoot({ estimated_price: 115.2 }), pestChild({ primary_line_price: null })]);
    expect(overridesOf('root-pest')).toEqual({ estimated_price: 128 });
    expect(rowOf('root-pest').estimated_price).toBe(115.2);
    expect(rowOf('root-pest').primary_line_price).toBeUndefined();
  });

  test('completed root with a structured primary price gets an explicit primary_line_price override', async () => {
    await run(perAppCustomer(), [lawn(), pestRoot({ estimated_price: 115.2, primary_line_price: 115.2 }), pestChild()]);
    expect(overridesOf('root-pest')).toEqual({ primary_line_price: 128 });
    expect(rowOf('root-pest').primary_line_price).toBe(115.2);
    expect(rowOf('root-pest').estimated_price).toBe(115.2);
  });

  test('an explicit price override is repriced in place and other keys survive', async () => {
    await run(perAppCustomer(), [lawn(), pestRoot({ estimated_price: 115.2, recurring_template_overrides: JSON.stringify({ estimated_price: 100, appointment_address: '2 Oak Ave', anchored_split_per_visit: 115.2 }) }), pestChild()]);
    // 100 / 0.9 = 111.11 (Silver 10% -> Bronze 0%); the marker is superseded and left alone.
    expect(overridesOf('root-pest')).toEqual({ estimated_price: 111.11, appointment_address: '2 Oak Ave', anchored_split_per_visit: 115.2 });
  });

  test('a root in the cancelled (in-scope) family is untouched', async () => {
    await run(perAppCustomer(), [
      lawn({ id: 'v-lawn' }),
      { ...lawn({ id: 'root-lawn', status: 'completed', recurring_parent_id: null, estimated_price: 80, scheduled_date: daysOut(-60) }) },
      pestRoot({ estimated_price: 115.2 }), pestChild(),
    ], {}, { direct: true });
    expect(rowOf('root-lawn').recurring_template_overrides).toBeUndefined();
    expect(overridesOf('root-pest')).toEqual({ estimated_price: 128 });
  });

  test('an upcoming root repriced as a visit row with no overrides leaves the jsonb untouched', async () => {
    await run(perAppCustomer(), [lawn(), pestRoot({ status: 'confirmed', scheduled_date: daysOut(20), estimated_price: 115.2, primary_line_price: 115.2 })]);
    expect(rowOf('root-pest').estimated_price).toBe(128);
    expect(rowOf('root-pest').recurring_template_overrides).toBeUndefined();
  });

  test('an invoiced upcoming root (skipped as a row) still gets the template override', async () => {
    await run(perAppCustomer(), [lawn(), pestRoot({ status: 'confirmed', scheduled_date: daysOut(20), estimated_price: 115.2 })],
      { invoices: [{ id: 'inv-9', scheduled_service_id: 'root-pest', status: 'sent' }] });
    expect(rowOf('root-pest').estimated_price).toBe(115.2);
    expect(overridesOf('root-pest')).toEqual({ estimated_price: 128 });
  });

  test('price-override gate off: an override-based template is left alone and named, the marker (read ungated) is still repriced', async () => {
    gateOn = false;
    await run(perAppCustomer(), [lawn(), pestRoot({ estimated_price: 115.2 }), pestChild()]);
    expect(rowOf('root-pest').recurring_template_overrides).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('price-override gate is off'));
    expect(note()).toContain('NOT changed');
    expect(mockState.tables.customers[0].waveguard_tier).toBe('Bronze');
    await run(perAppCustomer(), [lawn(), pestRoot({ estimated_price: 115.2, recurring_template_overrides: { anchored_split_per_visit: 115.2 } }), pestChild()]);
    expect(overridesOf('root-pest')).toEqual({ anchored_split_per_visit: 128 });
  });

  test('a tier that does not change writes no template', async () => {
    // Bronze with two families -> one family is still Bronze (0% -> 0%).
    await run({ ...perAppCustomer(), waveguard_tier: 'Bronze' }, [lawn(), pestRoot({ estimated_price: 115.2 }), pestChild()]);
    expect(rowOf('root-pest').recurring_template_overrides).toBeUndefined();
    expect(rowOf('child-pest').estimated_price).toBe(115.2);
  });

  test('a root with an add-on row, or a discount field, is left unchanged, warned, named in the note, and the cancel still completes', async () => {
    await run(perAppCustomer(), [lawn(), pestRoot({ estimated_price: 115.2 }), pestChild()], { });
    expect(overridesOf('root-pest')).toEqual({ estimated_price: 128 }); // control: clean root writes

    seed({ customers: [perAppCustomer()], visits: [lawn(), pestRoot({ estimated_price: 115.2 }), pestChild()] });
    mockState.tables.scheduled_service_addons = [{ id: 'a1', scheduled_service_id: 'root-pest' }];
    mockState.tables.service_requests = [{ id: 'req-1', metadata: null }];
    let entry = await planScopedWindDown('c1', ['lawn_care']);
    mockState.tables.scheduled_services = mockState.tables.scheduled_services.filter((r) => r.id !== 'v-lawn');
    logger.warn.mockClear();
    await applyScopedWindDown('c1', entry, { requestId: 'req-1', scopedFamilies: ['lawn_care'], approvedScopedPricing: scopedPricingFingerprint(entry) });
    expect(rowOf('root-pest').recurring_template_overrides).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('add-on rows'));
    expect(note()).toContain('NOT changed');
    expect(note()).toContain('root-pest');
    expect(mockState.tables.customers[0].waveguard_tier).toBe('Bronze');
    expect(rowOf('child-pest').estimated_price).toBe(128);

    mockState.tables.scheduled_service_addons = [];
    seed({ customers: [perAppCustomer()], visits: [lawn(), pestRoot({ estimated_price: 115.2, discount_type: 'percentage' }), pestChild()] });
    mockState.tables.service_requests = [{ id: 'req-1', metadata: null }];
    entry = await planScopedWindDown('c1', ['lawn_care']);
    mockState.tables.scheduled_services = mockState.tables.scheduled_services.filter((r) => r.id !== 'v-lawn');
    logger.warn.mockClear();
    await applyScopedWindDown('c1', entry, { requestId: 'req-1', scopedFamilies: ['lawn_care'], approvedScopedPricing: scopedPricingFingerprint(entry) });
    expect(rowOf('root-pest').recurring_template_overrides).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('discount field discount_type'));
    expect(mockState.tables.customers[0].waveguard_tier).toBe('Bronze');
  });

  test('a discount carried only in the override jsonb also leaves the template unchanged and named', async () => {
    const ov = { primary_line_price: 100, line_discount_dollars: 10, appointment_address: '3 Elm St' };
    await run(perAppCustomer(), [lawn(), pestRoot({ estimated_price: 115.2, recurring_template_overrides: ov }), pestChild()]);
    expect(overridesOf('root-pest')).toEqual(ov);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('discount field line_discount_dollars'));
    expect(note()).toContain('NOT changed');
    expect(mockState.tables.customers[0].waveguard_tier).toBe('Bronze');
  });

  test('monthly and annual-prepay lanes write no template', async () => {
    for (const mode of ['monthly_membership', 'annual_prepay']) {
      seed({
        customers: [{ ...perAppCustomer(), billing_mode: mode, monthly_rate: 150 }],
        components: [{ customer_id: 'c1', family_key: 'lawn_care', monthly_rate: 90 }, { customer_id: 'c1', family_key: 'pest_control', monthly_rate: 60 }],
        visits: [lawn(), pestRoot({ estimated_price: 115.2 }), pestChild()],
      });
      mockState.tables.service_requests = [{ id: 'req-1', metadata: null }];
      const entry = await planScopedWindDown('c1', ['lawn_care']);
      expect(entry.ok).toBe(true);
      mockState.tables.scheduled_services = mockState.tables.scheduled_services.filter((r) => r.id !== 'v-lawn');
      await applyScopedWindDown('c1', entry, { requestId: 'req-1', scopedFamilies: ['lawn_care'], approvedScopedPricing: scopedPricingFingerprint(entry) });
      expect(rowOf('root-pest').recurring_template_overrides).toBeUndefined();
      expect(rowOf('child-pest').estimated_price).toBe(115.2);
    }
  });

  test('the plan carries template rows and skips, and the fingerprint carries the templates part', async () => {
    seed({ customers: [perAppCustomer()], visits: [lawn(), pestRoot({ estimated_price: 115.2 }), pestChild()] });
    const entry = await planScopedWindDown('c1', ['lawn_care']);
    expect(entry.templateRows).toEqual([{ rootId: 'root-pest', family: 'pest_control', field: 'estimated_price', source: 'own', before: 115.2, after: 128 }]);
    expect(entry.templateSkips).toEqual([]);
    expect(scopedPricingFingerprint(entry)).toBe('tier=Bronze|monthly=|rates=pest_control:null:null|perapp=child-pest:115.2:128|tierbefore=Silver|mode=per_application|templates=root-pest:estimated_price:115.2:128');
    // Planning is read-only and quiet: nothing written, nothing warned.
    expect(rowOf('root-pest').recurring_template_overrides).toBeUndefined();
    seed({ customers: [perAppCustomer()], visits: [lawn(), pestRoot({ estimated_price: 115.2, recurring_template_overrides: { anchored_split_per_visit: 115.2 } }), pestChild()] });
    const marker = await planScopedWindDown('c1', ['lawn_care']);
    expect(marker.templateRows).toEqual([{ rootId: 'root-pest', family: 'pest_control', field: 'anchored_split_per_visit', source: 'marker', before: 115.2, after: 128 }]);
    seed({ customers: [perAppCustomer()], visits: [lawn(), pestRoot({ estimated_price: 115.2, discount_type: 'percentage' }), pestChild()] });
    const skipped = await planScopedWindDown('c1', ['lawn_care']);
    expect(skipped.templateRows).toEqual([]);
    expect(skipped.templateSkips).toEqual([{ rootId: 'root-pest', family: 'pest_control', reason: 'discount field discount_type' }]);
    // No template part content when nothing changes; the part is still present so both strings stay one shape.
    expect(scopedPricingFingerprint(skipped)).toMatch(/\|templates=$/);
  });

  test('a template edited after approval fails the per-root compare-and-set and aborts the whole wind-down', async () => {
    seed({ customers: [perAppCustomer()], visits: [lawn(), pestRoot({ estimated_price: 115.2, recurring_template_overrides: { estimated_price: 100 } }), pestChild()] });
    mockState.tables.service_requests = [{ id: 'req-1', metadata: null }];
    const entry = await planScopedWindDown('c1', ['lawn_care']);
    expect(entry.templateRows).toEqual([{ rootId: 'root-pest', family: 'pest_control', field: 'estimated_price', source: 'override', before: 100, after: 111.11 }]);
    const approved = scopedPricingFingerprint(entry);
    mockState.tables.scheduled_services = mockState.tables.scheduled_services.filter((r) => r.id !== 'v-lawn');
    // An operator edits the override between approval and commit: the boundary
    // re-plan sees a different fingerprint and refuses with scoped_pricing_changed.
    rowOf('root-pest').recurring_template_overrides = { estimated_price: 120 };
    await expect(applyScopedWindDown('c1', entry, { requestId: 'req-1', scopedFamilies: ['lawn_care'], approvedScopedPricing: approved }))
      .rejects.toMatchObject({ code: 'scoped_pricing_changed' });
    expect(mockState.tables.customers[0].waveguard_tier).toBe('Silver');
    expect(rowOf('child-pest').estimated_price).toBe(115.2);
    expect(overridesOf('root-pest')).toEqual({ estimated_price: 120 });
    // The same edit landing AFTER the boundary re-plan (harness path, plan applied
    // as given) trips the row-locked CAS and throws, leaving the tier alone.
    await expect(applyScopedWindDown('c1', entry, { requestId: 'req-1' })).rejects.toThrow(/series template CAS failed/);
    expect(mockState.tables.customers[0].waveguard_tier).toBe('Silver');
  });

  test('an override written after the re-plan changes WHICH value the scheduler reads: the locked re-check refuses even when the number matches', async () => {
    seed({ customers: [perAppCustomer()], visits: [lawn(), pestRoot({ estimated_price: 115.2 }), pestChild()] });
    mockState.tables.service_requests = [{ id: 'req-1', metadata: null }];
    const entry = await planScopedWindDown('c1', ['lawn_care']);
    expect(entry.templateRows).toEqual([{ rootId: 'root-pest', family: 'pest_control', field: 'estimated_price', source: 'own', before: 115.2, after: 128 }]);
    mockState.tables.scheduled_services = mockState.tables.scheduled_services.filter((r) => r.id !== 'v-lawn');
    // Same number, new source: the operator's explicit override now outranks the
    // root's own price, so writing the approved 'own' row would replace it.
    rowOf('root-pest').recurring_template_overrides = { estimated_price: 115.2 };
    await expect(applyScopedWindDown('c1', entry, { requestId: 'req-1' })).rejects.toThrow(/series template CAS failed/);
    expect(overridesOf('root-pest')).toEqual({ estimated_price: 115.2 });
    expect(mockState.tables.customers[0].waveguard_tier).toBe('Silver');
  });

  // #7303 A1: the flat tier reprice must never land on a series that just gained a discount.
  test.each([
    ['a discount', () => { rowOf('root-pest').discount_type = 'percentage'; rowOf('root-pest').discount_amount = 10; }, /discount field discount_type/],
    ['a line discount', () => { rowOf('root-pest').line_discount_dollars = 5; }, /discount field line_discount_dollars/],
    ['an add-on', () => { mockState.tables.scheduled_service_addons = [{ id: 'addon-1', scheduled_service_id: 'root-pest' }]; }, /add-on rows/],
  ])('%s saved after the re-plan, price unchanged, stops the whole wind-down', async (_name, save, reason) => {
    seed({ customers: [perAppCustomer()], visits: [lawn(), pestRoot({ estimated_price: 115.2 }), pestChild()] });
    mockState.tables.service_requests = [{ id: 'req-1', metadata: null }];
    const entry = await planScopedWindDown('c1', ['lawn_care']);
    expect(entry.templateRows).toHaveLength(1);
    mockState.tables.scheduled_services = mockState.tables.scheduled_services.filter((r) => r.id !== 'v-lawn');
    save();
    await expect(applyScopedWindDown('c1', entry, { requestId: 'req-1' })).rejects.toThrow(reason);
    expect(rowOf('root-pest').recurring_template_overrides).toBeUndefined();
    expect(mockState.tables.customers[0].waveguard_tier).toBe('Silver');
  });

  test('a root with the right current value is re-read FOR UPDATE and written', async () => {
    seed({ customers: [perAppCustomer()], visits: [lawn(), pestRoot({ estimated_price: 115.2 }), pestChild()] });
    mockState.tables.service_requests = [{ id: 'req-1', metadata: null }];
    const entry = await planScopedWindDown('c1', ['lawn_care']);
    mockState.forUpdate = 0;
    await applyScopedWindDown('c1', entry, { requestId: 'req-1' });
    expect(mockState.forUpdate).toBeGreaterThanOrEqual(2); // customers row + the root
    expect(overridesOf('root-pest')).toEqual({ estimated_price: 128 });
  });
});
