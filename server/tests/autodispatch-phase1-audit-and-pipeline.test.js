'use strict';

const sameNightMoveLock = require('../services/auto-dispatch/same-night-move-lock');
const dayReplan = require('../services/day-replan/index');
const dayReplanApply = require('../services/day-replan/apply');
const nightlyAuditEmail = require('../services/auto-dispatch/nightly-audit-email');
const proofreaderNightly = require('../services/auto-dispatch/proofreader/nightly');

function makeAuditConn({ auditRows = [], repackRows = [], failAudit = false, isTransaction = false } = {}) {
  const queries = [];
  let savepointCalls = 0;
  const conn = (table) => {
    const state = { table, wheres: [] };
    const chain = {
      join() { return chain; },
      where(...args) { state.wheres.push(args); return chain; },
      whereIn(...args) { state.wheres.push(['in', ...args]); return chain; },
      select() {
        queries.push(state);
        if (table.startsWith('auto_dispatch_audit_logs')) {
          if (failAudit) return Promise.reject(new Error('audit db error'));
          return Promise.resolve(auditRows);
        }
        if (table.startsWith('reschedule_log')) return Promise.resolve(repackRows);
        return Promise.resolve([]);
      },
    };
    return chain;
  };
  conn.isTransaction = isTransaction;
  conn.transaction = jest.fn(async (fn) => { savepointCalls += 1; return fn(conn); });
  return { conn, queries, getSavepointCalls: () => savepointCalls };
}

describe('1. Same-night auto-dispatch move lock ($0 single-pipeline guard)', () => {
  const now = new Date('2026-12-17T09:40:00Z'); // 4:40 AM ET

  test('locks visits moved onto (date, window_start) earlier the same ET day by auto-dispatch or repack', async () => {
    const { conn, queries } = makeAuditConn({
      auditRows: [
        { scheduled_service_id: 'v-moved', new_window_start: '11:00:00' },
        { scheduled_service_id: 'v-retime-later', new_window_start: '09:00:00' },
      ],
      repackRows: [
        { scheduled_service_id: 'v-repack-neighbor', new_window: '13:00:00-14:00:00' },
      ],
    });
    const rows = [
      { id: 'v-moved', window_start: '11:00:00' },
      { id: 'v-retime-later', window_start: '14:00:00' }, // human changed hour later -> no stale lock
      { id: 'v-repack-neighbor', window_start: '13:00:00' },
      { id: 'v-untouched', window_start: '10:00:00' },
    ];
    const locked = await sameNightMoveLock.loadSameNightAutoDispatchMoveIds(conn, rows, '2026-12-31', now);
    expect([...locked].sort()).toEqual(['v-moved', 'v-repack-neighbor']);
    expect(queries).toHaveLength(2);
    // Verifies ET calendar day bounds passed into audit query
    const auditWheres = queries[0].wheres;
    expect(auditWheres).toContainEqual(['r.mode', 'apply']);
    expect(auditWheres).toContainEqual(['a.action', 'changed']);
    expect(auditWheres).toContainEqual(['a.new_scheduled_date', '2026-12-31']);
  });

  test('fails closed with savepoint in planning mode, and throws in strict apply transaction mode', async () => {
    const { conn, getSavepointCalls } = makeAuditConn({ failAudit: true, isTransaction: true });
    const rows = [{ id: 'v1', window_start: '10:00:00' }, { id: 'v2', window_start: '11:00:00' }];
    const locked = await sameNightMoveLock.loadSameNightAutoDispatchMoveIds(conn, rows, '2026-12-31', now, { throwOnError: false });
    expect([...locked].sort()).toEqual(['v1', 'v2']);
    expect(getSavepointCalls()).toBe(1);

    await expect(
      sameNightMoveLock.loadSameNightAutoDispatchMoveIds(conn, rows, '2026-12-31', now, { throwOnError: true }),
    ).rejects.toThrow('audit db error');
  });

  test('day-replan fixedReason locks moved_by_auto_dispatch_today and limitToldShift does not loosen it', () => {
    const row = {
      id: 'v-moved',
      status: 'confirmed',
      is_recurring: true,
      recurring_parent_id: 'parent-1',
      window_start: '11:00:00',
      technician_id: 'tech-1',
      customer_id: 'cust-1',
    };
    const ctx = {
      dateStr: '2026-12-31',
      now,
      visitCounts: new Map(),
      customerCounts: new Map(),
      sent24: new Set(),
      reminder24hOff: new Set(),
      manualSmsLocked: new Set(),
      proofreaderHeld: new Set(),
      movedByAutoDispatchToday: new Set(['v-moved']),
      toldLock: false,
    };
    expect(dayReplan._internals.fixedReason(row, ctx)).toBe('moved_by_auto_dispatch_today');

    // limitToldShift only loosens time_told / first_or_one_time, never moved_by_auto_dispatch_today
    const entries = [{ row, why: 'moved_by_auto_dispatch_today', pref: null, prefSource: null }];
    dayReplan._internals.limitToldShift(entries, new Map([['v-moved', 11 * 60]]), new Map([['v-moved', 11 * 60]]));
    expect(entries[0].why).toBe('moved_by_auto_dispatch_today');
  });

  test('day-replan apply preloadRecheckSets and recheckVisit block visits moved by auto-dispatch tonight', async () => {
    const mockTrx = (table) => {
      let excludedSelf = false;
      const chain = {
        where() { return chain; },
        whereIn() { return chain; },
        whereNot() { excludedSelf = true; return chain; },
        whereNotIn() { return chain; },
        whereRaw() { return chain; },
        whereNull() { return chain; },
        select() {
          if (table === 'scheduled_services' && !excludedSelf) {
            return Promise.resolve([{ id: 'v-moved', customer_id: 'cust-1', window_start: '11:00:00' }]);
          }
          return Promise.resolve([]);
        },
        first() {
          if (table === 'scheduled_services') {
            return Promise.resolve({
              id: 'v-moved',
              status: 'confirmed',
              technician_id: 'tech-1',
              window_start: '11:00:00',
              window_end: '12:00:00',
              customer_id: 'cust-1',
              property_id: null,
              visit_id: null,
              reservation_expires_at: null,
              auto_dispatch_locked: false,
              auto_dispatch_excluded: false,
              estimated_duration_minutes: 60,
              is_recurring: true,
              recurring_parent_id: 'parent-1',
            });
          }
          return Promise.resolve(null);
        },
      };
      return chain;
    };
    const deps = {
      now: () => now,
      fixedReason: dayReplan._internals.fixedReason,
      toldFactsOf: dayReplan._internals.toldFactsOf,
      excludedStatuses: ['cancelled', 'completed', 'skipped', 'rescheduled', 'no_show'],
      loadReminder24hSent: jest.fn(async () => new Set()),
      loadProofreaderHoldIds: jest.fn(async () => new Set()),
      loadSameNightAutoDispatchMoveIds: jest.fn(async () => new Set(['v-moved'])),
      loadPromiseFacts: jest.fn(async () => new Map()),
      loadSetTime: jest.fn(async () => new Map()),
      isPersonPlacedVisit: jest.fn(async () => ({ placed: false })),
    };

    const preloaded = await dayReplanApply._internals.preloadRecheckSets(mockTrx, deps, {
      moveIds: ['v-moved'],
      dateStr: '2026-12-31',
    });
    expect(preloaded.movedByAutoDispatchToday.has('v-moved')).toBe(true);
    expect(deps.loadSameNightAutoDispatchMoveIds).toHaveBeenCalledWith(
      mockTrx,
      [{ id: 'v-moved', customer_id: 'cust-1', window_start: '11:00:00' }],
      '2026-12-31',
      now,
      { throwOnError: true },
    );

    await expect(dayReplanApply._internals.recheckVisit(mockTrx, deps, {
      id: 'v-moved',
      dateStr: '2026-12-31',
      toStart: 9 * 60,
      ...preloaded,
    })).rejects.toThrow(/moved_by_auto_dispatch_today/);
  });
});

describe('2. Nightly auto-dispatch audit email (Phase 1 visibility & signal cleanup)', () => {
  const {
    composeNightlyAuditEmail,
    buildUnplannableDayIssues,
    buildDoubleMoveIssues,
    buildUnsureHoldIssues,
    formatPackGainTag,
    formatGpsRealityLine,
    extractUnplannablePlans,
    extractHighWasteDays,
  } = nightlyAuditEmail._private;

  test('surfaces no_feasible_order and search_budget_exceeded with near-term high severity', () => {
    const plans = [
      { service_date: '2026-12-19', technician_id: 't1', stop_count: 10, current_drive_min: 228, accepted: false, reason: 'no_feasible_order' },
      { service_date: '2026-12-30', technician_id: 't1', stop_count: 10, current_drive_min: 200, accepted: false, reason: 'no_feasible_order' },
      { service_date: '2026-12-28', technician_id: 't1', stop_count: 11, current_drive_min: 190, accepted: false, reason: 'search_budget_exceeded' },
      { service_date: '2026-12-26', technician_id: 't1', stop_count: 1, current_drive_min: 30, accepted: false, reason: 'no_feasible_order' },
    ];
    const unplannable = extractUnplannablePlans(plans);
    expect(unplannable).toHaveLength(3);

    const issues = buildUnplannableDayIssues({ unplannablePlans: unplannable }, '2026-12-17');
    expect(issues).toEqual([
      expect.objectContaining({ severity: 'high', text: expect.stringMatching(/no feasible order on Sat Dec 19.*10 stops.*228 est\. drive min/) }),
      expect.objectContaining({ severity: 'medium', text: expect.stringMatching(/hit its search cap on Mon Dec 28.*11 stops/) }),
      expect.objectContaining({ severity: 'medium', text: expect.stringMatching(/no feasible order on Wed Dec 30.*10 stops.*200 est\. drive min/) }),
    ]);
  });

  test('explains 0-minute packing gains from close_gaps and flags high-drive upcoming days', () => {
    const tag = formatPackGainTag({
      reason: 'packed',
      close_gaps: { p1: { endSavedMin: 105, packed: { biggestMin: 345, slots: 4 } } },
    });
    expect(tag).toBe(' (finishes 1h 45m earlier, opens 345-min block / 4 slots)');

    const waste = extractHighWasteDays([
      { service_date: '2026-12-18', technician_id: 't1', stop_count: 7, current_drive_min: 212 },
      { service_date: '2026-12-22', technician_id: 't1', stop_count: 4, current_drive_min: 60 },
      { service_date: '2026-12-29', technician_id: 't1', stop_count: 5, current_drive_min: 159 },
    ]);
    expect(waste).toEqual([
      { date: '2026-12-29', stops: 5, driveMin: 159, perStop: 32 },
      { date: '2026-12-18', stops: 7, driveMin: 212, perStop: 30 },
    ]);
  });

  test('flags same-night double-moves, deduplicates paired unsure holds with evidence, and prints yesterday GPS', () => {
    const doubleIssues = buildDoubleMoveIssues(
      [{ scheduled_service_id: 'svc-1', first_name: 'Casey', last_name: 'Rivera', city: 'Sarasota', new_scheduled_date: '2026-12-31' }],
      { appliedServiceIds: ['svc-1', 'svc-2'] },
    );
    expect(doubleIssues).toHaveLength(1);
    expect(doubleIssues[0].severity).toBe('medium');
    expect(doubleIssues[0].text).toMatch(/Same-night double-move: Casey Rivera \(Sarasota\) \(2026-12-31\)/);

    const holdIssues = buildUnsureHoldIssues([
      {
        reason_code: 'PROOFREADER_UNSURE',
        first_name: 'Taylor',
        last_name: 'Brooks',
        city: 'Lakewood Ranch',
        old_scheduled_date: '2027-01-16',
        route_metrics_snapshot: { road: { saving_minutes: 24 } },
        constraints_checked: { proofreader: { why: 'record_incomplete', unread: [{ channel: 'email', reason: 'sender_not_verified', at: '2026-10-12 09:00' }] } },
      },
      {
        reason_code: 'PROOFREADER_UNSURE',
        first_name: 'Taylor',
        last_name: 'Brooks',
        city: 'Lakewood Ranch',
        old_scheduled_date: '2027-01-12',
        route_metrics_snapshot: { road: { saving_minutes: 8 } },
        constraints_checked: { proofreader: { why: 'record_incomplete', unread: [{ channel: 'email', reason: 'sender_not_verified', at: '2026-10-12 09:00' }] } },
      },
      {
        reason_code: 'PROOFREADER_UNSURE',
        first_name: 'Jordan',
        last_name: 'Park',
        city: 'Sarasota',
        old_scheduled_date: '2027-01-08',
        route_metrics_snapshot: { drive_saving_minutes: 55 },
        constraints_checked: { proofreader: { why: 'kept_unsure', entry_id: 'E1', unread: [{ channel: 'text', reason: 'time_masked' }] } },
      },
    ]);
    expect(holdIssues).toHaveLength(2);
    expect(holdIssues[0].text).toMatch(/Taylor Brooks.*~24 min.*\(\+1 paired visit\).*unverified email sender \(2026-10-12\)/);
    expect(holdIssues[1].text).toMatch(/Jordan Park.*~55 min.*time masked near access code in text/);

    const gpsLine = formatGpsRealityLine({ date: '2026-12-16', matched: 7, driveMin: 144, driveMiles: 66.4, onsiteMin: 181 });
    expect(gpsLine).toBe("Yesterday's truck GPS (Wed Dec 16): 7 matched stops · 144 min driving (66.4 mi) · 181 min on-site · 44% windshield.");

    const composed = composeNightlyAuditEmail({
      todayEt: '2026-12-17',
      run: { status: 'completed', total_evaluated: 103, total_skipped: 27, total_failed: 0 },
      moves: [],
      failures: [],
      proofreaderHolds: [],
      unexpectedSms: [],
      overlaps: [],
      splitVisits: [],
      yesterdayGps: { date: '2026-12-16', matched: 7, driveMin: 144, driveMiles: 66.4, onsiteMin: 181 },
      dayReplan: {
        status: 'ran',
        mode: 'apply',
        appliedLines: ['Thu Dec 31: Casey Rivera 11 AM → 9 AM. Tighter schedule (finishes 1h 45m earlier). Drive +0 min (est.).'],
        appliedCustomerCount: 1,
        appliedServiceIds: ['svc-1'],
        unappliedOverlapLines: [],
        unplannablePlans: [{ service_date: '2026-12-30', stop_count: 10, current_drive_min: 200, accepted: false, reason: 'no_feasible_order' }],
        highWasteDays: [{ date: '2026-12-18', stops: 7, driveMin: 212, perStop: 30 }],
        impact: { lines: [] },
      },
    });
    expect(composed.text).toContain("Yesterday's truck GPS (Wed Dec 16):");
    expect(composed.text).toContain('no feasible order on Wed Dec 30');
    expect(composed.text).toContain('High-Drive Upcoming Days (1):');
    expect(composed.text).toContain('Fri Dec 18: 7 stops, ~212 est. drive min (~30 min/stop).');
    expect(composed.text).not.toContain('Needs Adam');
  });
});

describe('3. Repeated proofreader hold alert includes exact unread evidence (without weakening locks)', () => {
  test('formatUnreadEvidence renders plain channel + reason without leaking raw customer words', () => {
    const text = proofreaderNightly._internals.formatUnreadEvidence([
      { channel: 'email', reason: 'sender_not_verified', at: '2026-10-12 09:00' },
      { channel: 'text', reason: 'time_masked' },
    ]);
    expect(text).toBe('unverified email sender (2026-10-12); time masked near access code in text');
  });
});
