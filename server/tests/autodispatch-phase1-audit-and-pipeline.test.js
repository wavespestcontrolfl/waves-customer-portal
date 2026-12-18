'use strict';

const sameNightMoveLock = require('../services/auto-dispatch/same-night-move-lock');
const dayReplan = require('../services/day-replan/index');
const dayReplanApply = require('../services/day-replan/apply');
const nightlyAuditEmail = require('../services/auto-dispatch/nightly-audit-email');
const nightlyAuditPhase1 = require('../services/auto-dispatch/nightly-audit-phase1');
const proofreaderNightly = require('../services/auto-dispatch/proofreader/nightly');

function makeRescheduleConn({ rows = [], fail = false, isTransaction = false } = {}) {
  const queries = [];
  let savepointCalls = 0;
  const conn = (table) => {
    const state = { table, wheres: [], nested: [] };
    const chain = {
      where(...args) {
        if (typeof args[0] === 'function') {
          const sub = { branches: [] };
          const builder = {
            where(obj) { sub.branches.push(['where', obj]); return builder; },
            orWhere(obj) { sub.branches.push(['orWhere', obj]); return builder; },
          };
          args[0].call(builder, builder);
          state.nested.push(sub.branches);
        } else {
          state.wheres.push(args);
        }
        return chain;
      },
      whereIn(...args) { state.wheres.push(['in', ...args]); return chain; },
      select() {
        queries.push(state);
        if (fail) return Promise.reject(new Error('reschedule_log db error'));
        return Promise.resolve(table === 'reschedule_log' ? rows : []);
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

  test('locks transactional auto-dispatch moves and repack neighbors using exact reschedule_log writer signatures', async () => {
    const { conn, queries } = makeRescheduleConn({
      rows: [
        { scheduled_service_id: 'v-moved', new_window: '11:00:00-12:00:00' },
        { scheduled_service_id: 'v-retime-later', new_window: '09:00:00-10:00:00' },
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
    expect(queries).toHaveLength(1);
    expect(queries[0].table).toBe('reschedule_log');
    expect(queries[0].wheres).toContainEqual(['new_date', '2026-12-31']);
    expect(queries[0].nested).toEqual([[
      ['where', { initiated_by: 'auto_dispatch', reason_code: 'auto_dispatch' }],
      ['orWhere', { initiated_by: 'day_replan', reason_code: 'auto_dispatch_repack' }],
    ]]);
  });

  test('fails closed with savepoint in planning mode, and throws in strict apply transaction mode', async () => {
    const { conn, getSavepointCalls } = makeRescheduleConn({ fail: true, isTransaction: true });
    const rows = [{ id: 'v1', window_start: '10:00:00' }, { id: 'v2', window_start: '11:00:00' }];
    const locked = await sameNightMoveLock.loadSameNightAutoDispatchMoveIds(conn, rows, '2026-12-31', now, { throwOnError: false });
    expect([...locked].sort()).toEqual(['v1', 'v2']);
    expect(getSavepointCalls()).toBe(1);

    await expect(
      sameNightMoveLock.loadSameNightAutoDispatchMoveIds(conn, rows, '2026-12-31', now, { throwOnError: true }),
    ).rejects.toThrow('reschedule_log db error');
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

    // Default (booking-make-room / full-day-repack callers) does NOT enforce same-night lock
    const sharedPreloaded = await dayReplanApply._internals.preloadRecheckSets(mockTrx, deps, {
      moveIds: ['v-moved'],
      dateStr: '2026-12-31',
    });
    expect(sharedPreloaded.movedByAutoDispatchToday).toBeUndefined();
    expect(deps.loadSameNightAutoDispatchMoveIds).not.toHaveBeenCalled();

    // Nightly day-replan opts in explicitly on both preload and recheck
    const preloaded = await dayReplanApply._internals.preloadRecheckSets(mockTrx, deps, {
      moveIds: ['v-moved'],
      dateStr: '2026-12-31',
      lockSameNightAutoDispatch: true,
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
      lockSameNightAutoDispatch: true,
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

  test('explains 0-minute packing gains accurately and uses planned_drive_min for applied plans', () => {
    // Positive block widening reads stored baseline close_gaps.now.slots
    const gainTag = formatPackGainTag({
      reason: 'packed',
      close_gaps: {
        now: { biggestMin: 255, slots: 3 },
        p1: { endSavedMin: 105, gainMin: 90, packed: { biggestMin: 345, slots: 4 } },
      },
    });
    expect(gainTag).toBe(' (finishes 1h 45m earlier, widens open block +90m to 345m, +1 slot)');

    // Accepted for ends_earlier alone (no new block width) labels final availability accurately
    const finalOnlyTag = formatPackGainTag({
      reason: 'packed',
      close_gaps: {
        now: { biggestMin: 180, slots: 2 },
        p1: { endSavedMin: 60, gainMin: 0, packed: { biggestMin: 180, slots: 2 } },
      },
    });
    expect(finalOnlyTag).toBe(' (finishes 1h earlier, leaves 180-min open block / 2 slots)');

    const waste = extractHighWasteDays([
      { service_date: '2026-12-18', technician_id: 't1', stop_count: 7, current_drive_min: 212, apply_status: null },
      // Applied plan reduced drive to 15 min/stop -> must NOT warn using stale current_drive_min
      { service_date: '2026-12-21', technician_id: 't1', stop_count: 6, current_drive_min: 180, planned_drive_min: 90, apply_status: 'applied' },
      { service_date: '2026-12-22', technician_id: 't1', stop_count: 4, current_drive_min: 60 },
      { service_date: '2026-12-29', technician_id: 't1', stop_count: 5, current_drive_min: 159 },
    ]);
    expect(waste).toEqual([
      { date: '2026-12-29', stops: 5, driveMin: 159, perStop: 32 },
      { date: '2026-12-18', stops: 7, driveMin: 212, perStop: 30 },
    ]);
  });

  test('flags audit + repack double-moves, pairs only explicit co-visits, and deduplicates physical GPS stops', () => {
    const doubleIssues = buildDoubleMoveIssues(
      [
        { scheduled_service_id: 'svc-1', first_name: 'Casey', last_name: 'Rivera', city: 'Sarasota', new_scheduled_date: '2026-12-31' },
        { scheduled_service_id: 'svc-2', first_name: 'Morgan', last_name: 'Lee', city: 'Venice', new_date: '2026-12-31' },
      ],
      { appliedServiceIds: ['svc-1', 'svc-2'] },
    );
    expect(doubleIssues).toHaveLength(2);
    expect(doubleIssues[0].text).toMatch(/Same-night double-move: Casey Rivera \(Sarasota\) \(2026-12-31\)/);
    expect(doubleIssues[1].text).toMatch(/Same-night double-move: Morgan Lee \(Venice\) \(2026-12-31\)/);

    // Explicit visit_id pair collapses; unrelated holds for same customer name stay separate
    const holdIssues = buildUnsureHoldIssues([
      {
        scheduled_service_id: 'h1',
        customer_id: 'c-taylor',
        visit_id: 'vis-100',
        reason_code: 'PROOFREADER_UNSURE',
        first_name: 'Taylor',
        last_name: 'Brooks',
        city: 'Lakewood Ranch',
        old_scheduled_date: '2027-01-16',
        route_metrics_snapshot: { road: { saving_minutes: 24 } },
        constraints_checked: { proofreader: { why: 'record_incomplete', unread: [{ channel: 'email', reason: 'sender_not_verified', at: '2026-10-12 09:00' }] } },
      },
      {
        scheduled_service_id: 'h2',
        customer_id: 'c-taylor',
        visit_id: 'vis-100',
        reason_code: 'PROOFREADER_UNSURE',
        first_name: 'Taylor',
        last_name: 'Brooks',
        city: 'Lakewood Ranch',
        old_scheduled_date: '2027-01-16',
        route_metrics_snapshot: { road: { saving_minutes: 8 } },
        constraints_checked: { proofreader: { why: 'record_incomplete', unread: [{ channel: 'email', reason: 'sender_not_verified', at: '2026-10-12 09:00' }] } },
      },
      {
        scheduled_service_id: 'h3',
        customer_id: 'c-taylor',
        visit_id: null,
        reason_code: 'PROOFREADER_UNSURE',
        first_name: 'Taylor',
        last_name: 'Brooks',
        city: 'Lakewood Ranch',
        old_scheduled_date: '2027-01-22',
        route_metrics_snapshot: { road: { saving_minutes: 12 } },
        constraints_checked: { proofreader: { why: 'record_incomplete', unread: [{ channel: 'email', reason: 'sender_not_verified' }] } },
      },
      {
        scheduled_service_id: 'h4',
        customer_id: 'c-jordan',
        reason_code: 'PROOFREADER_UNSURE',
        first_name: 'Jordan',
        last_name: 'Park',
        city: 'Sarasota',
        old_scheduled_date: '2027-01-08',
        route_metrics_snapshot: { drive_saving_minutes: 55 },
        constraints_checked: { proofreader: { why: 'kept_unsure', entry_id: 'E1', unread: [{ channel: 'text', reason: 'time_masked' }] } },
      },
    ]);
    expect(holdIssues).toHaveLength(3);
    expect(holdIssues[0].text).toMatch(/Taylor Brooks.*~24 min.*\(\+1 paired visit\).*unverified email sender \(2026-10-12\)/);
    expect(holdIssues[1].text).toMatch(/Taylor Brooks \(Lakewood Ranch\) \(2027-01-22, ~12 min\):/);
    expect(holdIssues[2].text).toMatch(/Jordan Park.*~55 min.*time masked near access code in text/);

    // Physical GPS deduplication: drive counted once per arrival, on-site once per leg_group_key, null miles flagged partial
    const dedupGps = nightlyAuditPhase1.summarizePhysicalGpsRows([
      { scheduled_service_id: 's1', technician_id: 't1', service_date: '2026-12-16', gps_arrived_at: '2026-12-16T14:00:00Z', leg_group_key: 'g1', drive_minutes: 20, drive_miles: 10.5, gps_on_site_minutes: 15 },
      { scheduled_service_id: 's2', technician_id: 't1', service_date: '2026-12-16', gps_arrived_at: '2026-12-16T14:00:00Z', leg_group_key: 'g1', drive_minutes: 20, drive_miles: 10.5, gps_on_site_minutes: 15 },
      { scheduled_service_id: 's2b', technician_id: 't1', service_date: '2026-12-16', gps_arrived_at: '2026-12-16T14:00:00Z', leg_group_key: 'g1b', drive_minutes: 20, drive_miles: 10.5, gps_on_site_minutes: 15 },
      { scheduled_service_id: 's3', technician_id: 't1', service_date: '2026-12-16', gps_arrived_at: '2026-12-16T15:10:00Z', leg_group_key: 'g2', drive_minutes: 15, drive_miles: null, gps_on_site_minutes: 25 },
    ], '2026-12-16');
    expect(dedupGps).toEqual({ date: '2026-12-16', matched: 2, driveMin: 35, driveMiles: 10.5, milesIncomplete: true, onsiteMin: 55 });
    expect(formatGpsRealityLine(dedupGps)).toContain('(10.5+ mi partial)');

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

describe("4. Proofreader unsure hold deduplication", () => {
  const { buildUnsureHoldIssues } = nightlyAuditEmail._private;

  test('buildUnsureHoldIssues collapses reciprocal pairing holds while keeping distinct evidence, properties, and technicians separate', () => {
    const holdIssues = buildUnsureHoldIssues([
      // Reciprocal same-house pairing pair (both kept_unsure, same email evidence + tech) -> 1 issue picking 24 min
      {
        scheduled_service_id: 'p1', customer_id: 'c-pair', property_id: 'prop-1', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Morgan', last_name: 'Lee', city: 'Lakewood Ranch',
        old_scheduled_date: '2027-01-12', new_scheduled_date: '2027-01-16',
        route_metrics_snapshot: { road: { saving_minutes: 8 }, candidate_score_breakdown: { reason_codes: ['PAIRED_SAME_TECH_CO_VISIT'] } },
        constraints_checked: { proofreader: { why: 'kept_unsure', unread: [{ channel: 'email', reason: 'sender_not_verified' }] } },
      },
      {
        scheduled_service_id: 'p2', customer_id: 'c-pair', property_id: 'prop-1', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Morgan', last_name: 'Lee', city: 'Lakewood Ranch',
        old_scheduled_date: '2027-01-16', new_scheduled_date: '2027-01-12',
        route_metrics_snapshot: { road: { saving_minutes: 24 }, candidate_score_breakdown: { reason_codes: ['PAIRED_SAME_TECH_CO_VISIT'] } },
        constraints_checked: { proofreader: { why: 'kept_unsure', unread: [{ channel: 'email', reason: 'sender_not_verified' }] } },
      },
      // Duplicate audit log row for p2 (e.g., catch-up re-run) -> must NOT inflate (+1 paired visit) to (+2 paired visits)
      {
        scheduled_service_id: 'p2', customer_id: 'c-pair', property_id: 'prop-1', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Morgan', last_name: 'Lee', city: 'Lakewood Ranch',
        old_scheduled_date: '2027-01-16', new_scheduled_date: '2027-01-12',
        route_metrics_snapshot: { road: { saving_minutes: 24 }, candidate_score_breakdown: { reason_codes: ['PAIRED_SAME_TECH_CO_VISIT'] } },
        constraints_checked: { proofreader: { why: 'kept_unsure', unread: [{ channel: 'email', reason: 'sender_not_verified' }] } },
      },
      // Different property for same customer under same-house pairing -> stays separate
      {
        scheduled_service_id: 'p3', customer_id: 'c-pair', property_id: 'prop-2', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Morgan', last_name: 'Lee', city: 'Lakewood Ranch',
        old_scheduled_date: '2027-01-12', new_scheduled_date: '2027-01-16',
        route_metrics_snapshot: { road: { saving_minutes: 15 }, candidate_score_breakdown: { reason_codes: ['PAIRED_SAME_TECH_CO_VISIT'] } },
        constraints_checked: { proofreader: { why: 'kept_unsure', unread: [{ channel: 'email', reason: 'sender_not_verified' }] } },
      },
      // Nearby multi-property holds stay separate (no partner property identity in audit logs)
      {
        scheduled_service_id: 'm1', customer_id: 'c-multi', property_id: 'prop-a', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Jordan', last_name: 'Park', city: 'Sarasota',
        old_scheduled_date: '2027-01-08', new_scheduled_date: '2027-01-07',
        route_metrics_snapshot: { drive_saving_minutes: 55, candidate_score_breakdown: { reason_codes: ['PAIRED_NEARBY_MULTI_PROPERTY'] } },
        constraints_checked: { proofreader: { why: 'kept_unsure', unread: [{ channel: 'text', reason: 'time_masked' }] } },
      },
      {
        scheduled_service_id: 'm2', customer_id: 'c-multi', property_id: 'prop-b', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Jordan', last_name: 'Park', city: 'Sarasota',
        old_scheduled_date: '2027-01-07', new_scheduled_date: '2027-01-08',
        route_metrics_snapshot: { drive_saving_minutes: 18, candidate_score_breakdown: { reason_codes: ['PAIRED_NEARBY_MULTI_PROPERTY'] } },
        constraints_checked: { proofreader: { why: 'kept_unsure', unread: [{ channel: 'text', reason: 'time_masked' }] } },
      },
    ]);

    expect(holdIssues).toHaveLength(4);
    expect(holdIssues[0].text).toMatch(/Morgan Lee \(Lakewood Ranch\) \(2027-01-16, ~24 min\) \(\+1 paired visit\): kept_unsure \(unverified email sender\)\./);
    expect(holdIssues[1].text).toMatch(/Morgan Lee \(Lakewood Ranch\) \(2027-01-12, ~15 min\): kept_unsure \(unverified email sender\)\./);
    expect(holdIssues[2].text).toMatch(/Jordan Park \(Sarasota\) \(2027-01-08, ~55 min\): kept_unsure \(time masked near access code in text\)\./);
    expect(holdIssues[3].text).toMatch(/Jordan Park \(Sarasota\) \(2027-01-07, ~18 min\): kept_unsure \(time masked near access code in text\)\./);
  });

  test('buildUnsureHoldIssues enforces opposite direction, matching tech, full unread key, entry_id, and order-independent retries', () => {
    const fourReasonsA = [
      { channel: 'email', reason: 'sender_not_verified', at: '2026-10-01' },
      { channel: 'text', reason: 'time_masked', at: '2026-10-02' },
      { channel: 'call', reason: 'call_still_transcribing', at: '2026-10-03' },
      { channel: 'email', reason: 'attachment_unread', at: '2026-10-04' },
    ];
    const fourReasonsB = [
      ...fourReasonsA.slice(0, 3),
      { channel: 'email', reason: 'body_truncated', at: '2026-10-05' },
    ];
    const issues = buildUnsureHoldIssues([
      // Same-direction proposals -> must NOT collapse
      {
        scheduled_service_id: 'sd1', customer_id: 'c-sd', property_id: 'p1', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Sam', last_name: 'Reed', city: 'Sarasota',
        old_scheduled_date: '2027-01-12', new_scheduled_date: '2027-01-16',
        route_metrics_snapshot: { road: { saving_minutes: 10 }, candidate_score_breakdown: { reason_codes: ['PAIRED_SAME_TECH_CO_VISIT'] } },
        constraints_checked: { proofreader: { why: 'kept_unsure', unread: [{ channel: 'email', reason: 'sender_not_verified' }] } },
      },
      {
        scheduled_service_id: 'sd2', customer_id: 'c-sd', property_id: 'p1', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Sam', last_name: 'Reed', city: 'Sarasota',
        old_scheduled_date: '2027-01-12', new_scheduled_date: '2027-01-16',
        route_metrics_snapshot: { road: { saving_minutes: 12 }, candidate_score_breakdown: { reason_codes: ['PAIRED_SAME_TECH_CO_VISIT'] } },
        constraints_checked: { proofreader: { why: 'kept_unsure', unread: [{ channel: 'email', reason: 'sender_not_verified' }] } },
      },
      // Opposite dates but unrelated technicians (t1 vs t2) -> must NOT collapse
      {
        scheduled_service_id: 'tech-a', customer_id: 'c-tech', property_id: 'p2', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Alex', last_name: 'Stone', city: 'Bradenton',
        old_scheduled_date: '2027-01-12', new_scheduled_date: '2027-01-16',
        route_metrics_snapshot: { road: { saving_minutes: 10 }, candidate_score_breakdown: { reason_codes: ['PAIRED_SAME_TECH_CO_VISIT'] } },
        constraints_checked: { proofreader: { why: 'kept_unsure', unread: [{ channel: 'email', reason: 'sender_not_verified' }] } },
      },
      {
        scheduled_service_id: 'tech-b', customer_id: 'c-tech', property_id: 'p2', visit_id: null,
        old_technician_id: 't2', new_technician_id: 't2',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Alex', last_name: 'Stone', city: 'Bradenton',
        old_scheduled_date: '2027-01-16', new_scheduled_date: '2027-01-12',
        route_metrics_snapshot: { road: { saving_minutes: 20 }, candidate_score_breakdown: { reason_codes: ['PAIRED_SAME_TECH_CO_VISIT'] } },
        constraints_checked: { proofreader: { why: 'kept_unsure', unread: [{ channel: 'email', reason: 'sender_not_verified' }] } },
      },
      // Opposite directions but 4th unread reason differs -> must NOT collapse
      {
        scheduled_service_id: 'u4a', customer_id: 'c-u4', property_id: 'p4', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Casey', last_name: 'West', city: 'Venice',
        old_scheduled_date: '2027-01-12', new_scheduled_date: '2027-01-16',
        route_metrics_snapshot: { road: { saving_minutes: 10 }, candidate_score_breakdown: { reason_codes: ['PAIRED_SAME_TECH_CO_VISIT'] } },
        constraints_checked: { proofreader: { why: 'kept_unsure', unread: fourReasonsA } },
      },
      {
        scheduled_service_id: 'u4b', customer_id: 'c-u4', property_id: 'p4', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Casey', last_name: 'West', city: 'Venice',
        old_scheduled_date: '2027-01-16', new_scheduled_date: '2027-01-12',
        route_metrics_snapshot: { road: { saving_minutes: 20 }, candidate_score_breakdown: { reason_codes: ['PAIRED_SAME_TECH_CO_VISIT'] } },
        constraints_checked: { proofreader: { why: 'kept_unsure', unread: fourReasonsB } },
      },
      // Opposite directions with same unread evidence but different entry_id -> must NOT collapse
      {
        scheduled_service_id: 'e1a', customer_id: 'c-ent', property_id: 'p5', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Drew', last_name: 'Hale', city: 'Parrish',
        old_scheduled_date: '2027-01-12', new_scheduled_date: '2027-01-16',
        route_metrics_snapshot: { road: { saving_minutes: 10 }, candidate_score_breakdown: { reason_codes: ['PAIRED_SAME_TECH_CO_VISIT'] } },
        constraints_checked: { proofreader: { why: 'kept_unsure', entry_id: 'E1', unread: [{ channel: 'text', reason: 'time_masked' }] } },
      },
      {
        scheduled_service_id: 'e1b', customer_id: 'c-ent', property_id: 'p5', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Drew', last_name: 'Hale', city: 'Parrish',
        old_scheduled_date: '2027-01-16', new_scheduled_date: '2027-01-12',
        route_metrics_snapshot: { road: { saving_minutes: 15 }, candidate_score_breakdown: { reason_codes: ['PAIRED_SAME_TECH_CO_VISIT'] } },
        constraints_checked: { proofreader: { why: 'kept_unsure', entry_id: 'E9', unread: [{ channel: 'text', reason: 'time_masked' }] } },
      },
    ]);
    expect(issues).toHaveLength(8);

    // Order-independence: a higher-saving non-pairing retry must not inherit an earlier pairing match
    const retryRows = [
      {
        scheduled_service_id: 'r1', customer_id: 'c-ret', property_id: 'p9', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Quinn', last_name: 'Hart', city: 'Sarasota',
        old_scheduled_date: '2027-01-12', new_scheduled_date: '2027-01-16',
        route_metrics_snapshot: { road: { saving_minutes: 8 }, candidate_score_breakdown: { reason_codes: ['PAIRED_SAME_TECH_CO_VISIT'] } },
        constraints_checked: { proofreader: { why: 'kept_unsure', unread: [{ channel: 'email', reason: 'sender_not_verified' }] } },
      },
      {
        scheduled_service_id: 'r1', customer_id: 'c-ret', property_id: 'p9', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Quinn', last_name: 'Hart', city: 'Sarasota',
        old_scheduled_date: '2027-01-12', new_scheduled_date: '2027-01-14',
        route_metrics_snapshot: { road: { saving_minutes: 30 }, candidate_score_breakdown: { reason_codes: [] } },
        constraints_checked: { proofreader: { why: 'kept_unsure', unread: [{ channel: 'email', reason: 'sender_not_verified' }] } },
      },
      {
        scheduled_service_id: 'r2', customer_id: 'c-ret', property_id: 'p9', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Quinn', last_name: 'Hart', city: 'Sarasota',
        old_scheduled_date: '2027-01-16', new_scheduled_date: '2027-01-12',
        route_metrics_snapshot: { road: { saving_minutes: 20 }, candidate_score_breakdown: { reason_codes: ['PAIRED_SAME_TECH_CO_VISIT'] } },
        constraints_checked: { proofreader: { why: 'kept_unsure', unread: [{ channel: 'email', reason: 'sender_not_verified' }] } },
      },
    ];
    expect(buildUnsureHoldIssues(retryRows)).toHaveLength(2);
    expect(buildUnsureHoldIssues([...retryRows].reverse())).toHaveLength(2);

    // Ambiguous 4-property nearby holds (2 forward + 2 reverse) must stay separate and order-independent
    const mkNearby = (id, prop, fromD, toD, save) => ({
      scheduled_service_id: id, customer_id: 'c-ambig', property_id: prop, visit_id: null,
      old_technician_id: 't1', new_technician_id: 't1',
      reason_code: 'PROOFREADER_UNSURE', first_name: 'Pat', last_name: 'Bell', city: 'Sarasota',
      old_scheduled_date: fromD, new_scheduled_date: toD,
      route_metrics_snapshot: { drive_saving_minutes: save, candidate_score_breakdown: { reason_codes: ['PAIRED_NEARBY_MULTI_PROPERTY'] } },
      constraints_checked: { proofreader: { why: 'kept_unsure', unread: [{ channel: 'text', reason: 'time_masked' }] } },
    });
    const ambig = [
      mkNearby('a1', 'pa', '2027-01-08', '2027-01-07', 40),
      mkNearby('a2', 'pb', '2027-01-08', '2027-01-07', 10),
      mkNearby('a3', 'pc', '2027-01-07', '2027-01-08', 25),
      mkNearby('a4', 'pd', '2027-01-07', '2027-01-08', 15),
    ];
    expect(buildUnsureHoldIssues(ambig)).toHaveLength(4);
    expect(buildUnsureHoldIssues([...ambig].reverse())).toHaveLength(4);

    // Cached model_unsure -> kept_unsure retry with identical proofreader.question collapses order-independently
    const cachedRetry = [
      {
        scheduled_service_id: 'cr-1', customer_id: 'c-cr', property_id: 'p-cr', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Morgan', last_name: 'Lee', city: 'Bradenton',
        old_scheduled_date: '2027-01-12', new_scheduled_date: '2027-01-16',
        route_metrics_snapshot: { road: { saving_minutes: 15 } },
        constraints_checked: { proofreader: { why: 'model_unsure', question: 'sha256-same-q' } },
      },
      {
        scheduled_service_id: 'cr-1', customer_id: 'c-cr', property_id: 'p-cr', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Morgan', last_name: 'Lee', city: 'Bradenton',
        old_scheduled_date: '2027-01-12', new_scheduled_date: '2027-01-16',
        route_metrics_snapshot: { road: { saving_minutes: 20 } },
        constraints_checked: { proofreader: { why: 'kept_unsure', question: 'sha256-same-q' } },
      },
      {
        scheduled_service_id: 'cr-1', customer_id: 'c-cr', property_id: 'p-cr', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Morgan', last_name: 'Lee', city: 'Bradenton',
        old_scheduled_date: '2027-01-12', new_scheduled_date: '2027-01-16',
        route_metrics_snapshot: { road: { saving_minutes: 15 } },
        constraints_checked: { proofreader: { why: 'kept_unsure', question: 'sha256-diff-q' } },
      },
    ];
    const cachedFwd = buildUnsureHoldIssues(cachedRetry);
    const cachedRev = buildUnsureHoldIssues([...cachedRetry].reverse());
    expect(cachedFwd).toHaveLength(2);
    expect(cachedRev).toHaveLength(2);
    expect(cachedFwd.some((i) => i.text.includes('~20 min'))).toBe(true);
    expect(cachedRev.some((i) => i.text.includes('~20 min'))).toBe(true);
    expect(cachedFwd.some((i) => i.text.includes('model_unsure'))).toBe(true);
    expect(cachedRev.some((i) => i.text.includes('model_unsure'))).toBe(true);

    // Higher-saving kept_unsure retry must preserve model_unsure cause and NOT merge with reciprocal record_incomplete
    const preserveCauseRows = [
      {
        scheduled_service_id: 'pc-1', customer_id: 'c-pc', property_id: 'p-pc', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Taylor', last_name: 'Fox', city: 'Sarasota',
        old_scheduled_date: '2027-01-12', new_scheduled_date: '2027-01-16',
        route_metrics_snapshot: { road: { saving_minutes: 10 }, candidate_score_breakdown: { reason_codes: ['PAIRED_SAME_TECH_CO_VISIT'] } },
        constraints_checked: { proofreader: { why: 'model_unsure', question: 'sha-pc-1', unread: [{ channel: 'email', reason: 'sender_not_verified' }] } },
      },
      {
        scheduled_service_id: 'pc-1', customer_id: 'c-pc', property_id: 'p-pc', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Taylor', last_name: 'Fox', city: 'Sarasota',
        old_scheduled_date: '2027-01-12', new_scheduled_date: '2027-01-16',
        route_metrics_snapshot: { road: { saving_minutes: 25 }, candidate_score_breakdown: { reason_codes: ['PAIRED_SAME_TECH_CO_VISIT'] } },
        constraints_checked: { proofreader: { why: 'kept_unsure', question: 'sha-pc-1', unread: [{ channel: 'email', reason: 'sender_not_verified' }] } },
      },
      {
        scheduled_service_id: 'pc-2', customer_id: 'c-pc', property_id: 'p-pc', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Taylor', last_name: 'Fox', city: 'Sarasota',
        old_scheduled_date: '2027-01-16', new_scheduled_date: '2027-01-12',
        route_metrics_snapshot: { road: { saving_minutes: 18 }, candidate_score_breakdown: { reason_codes: ['PAIRED_SAME_TECH_CO_VISIT'] } },
        constraints_checked: { proofreader: { why: 'record_incomplete', question: 'sha-pc-2', unread: [{ channel: 'email', reason: 'sender_not_verified' }] } },
      },
    ];
    for (const ordered of [preserveCauseRows, [...preserveCauseRows].reverse()]) {
      const out = buildUnsureHoldIssues(ordered);
      expect(out).toHaveLength(2);
      expect(out.some((i) => i.text.includes('~25 min') && i.text.includes('model_unsure'))).toBe(true);
      expect(out.some((i) => i.text.includes('~18 min') && i.text.includes('record_incomplete'))).toBe(true);
    }

    // Non-null visit_id with two distinct proofreader questions for the same service must stay separate
    const visitDistinctQuestions = [
      {
        scheduled_service_id: 'vq-1', customer_id: 'c-vq', property_id: 'p-vq', visit_id: 'vis-single',
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Devon', last_name: 'Cole', city: 'Venice',
        old_scheduled_date: '2027-01-12', new_scheduled_date: '2027-01-16',
        route_metrics_snapshot: { road: { saving_minutes: 12 } },
        constraints_checked: { proofreader: { why: 'kept_unsure', question: 'sha-vq-A' } },
      },
      {
        scheduled_service_id: 'vq-1', customer_id: 'c-vq', property_id: 'p-vq', visit_id: 'vis-single',
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Devon', last_name: 'Cole', city: 'Venice',
        old_scheduled_date: '2027-01-12', new_scheduled_date: '2027-01-18',
        route_metrics_snapshot: { road: { saving_minutes: 19 } },
        constraints_checked: { proofreader: { why: 'kept_unsure', question: 'sha-vq-B' } },
      },
    ];
    expect(buildUnsureHoldIssues(visitDistinctQuestions)).toHaveLength(2);
    expect(buildUnsureHoldIssues([...visitDistinctQuestions].reverse())).toHaveLength(2);

    // Record-local entry_id ('E1') on two reciprocal services can cite different notes -> must NOT collapse
    const reciprocalEntryIds = [
      {
        scheduled_service_id: 're-1', customer_id: 'c-re', property_id: 'p-re', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Blake', last_name: 'Ross', city: 'Bradenton',
        old_scheduled_date: '2027-01-12', new_scheduled_date: '2027-01-16',
        route_metrics_snapshot: { road: { saving_minutes: 10 }, candidate_score_breakdown: { reason_codes: ['PAIRED_SAME_TECH_CO_VISIT'] } },
        constraints_checked: { proofreader: { why: 'model_unsure', entry_id: 'E1' } },
      },
      {
        scheduled_service_id: 're-2', customer_id: 'c-re', property_id: 'p-re', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Blake', last_name: 'Ross', city: 'Bradenton',
        old_scheduled_date: '2027-01-16', new_scheduled_date: '2027-01-12',
        route_metrics_snapshot: { road: { saving_minutes: 18 }, candidate_score_breakdown: { reason_codes: ['PAIRED_SAME_TECH_CO_VISIT'] } },
        constraints_checked: { proofreader: { why: 'model_unsure', entry_id: 'E1' } },
      },
    ];
    expect(buildUnsureHoldIssues(reciprocalEntryIds)).toHaveLength(2);

    // Identical cached proofreader.question deduplicates even if pairKind changed between runs
    const pairKindChangedRetry = [
      {
        scheduled_service_id: 'pk-1', customer_id: 'c-pk', property_id: 'p-pk', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Jamie', last_name: 'Lane', city: 'Sarasota',
        old_scheduled_date: '2027-01-12', new_scheduled_date: '2027-01-16',
        route_metrics_snapshot: { road: { saving_minutes: 10 }, candidate_score_breakdown: { reason_codes: ['PAIRED_SAME_TECH_CO_VISIT'] } },
        constraints_checked: { proofreader: { why: 'model_unsure', question: 'sha-pk-same' } },
      },
      {
        scheduled_service_id: 'pk-1', customer_id: 'c-pk', property_id: 'p-pk', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1',
        reason_code: 'PROOFREADER_UNSURE', first_name: 'Jamie', last_name: 'Lane', city: 'Sarasota',
        old_scheduled_date: '2027-01-12', new_scheduled_date: '2027-01-16',
        route_metrics_snapshot: { road: { saving_minutes: 22 }, candidate_score_breakdown: { reason_codes: [] } },
        constraints_checked: { proofreader: { why: 'kept_unsure', question: 'sha-pk-same' } },
      },
    ];
    for (const ordered of [pairKindChangedRetry, [...pairKindChangedRetry].reverse()]) {
      const out = buildUnsureHoldIssues(ordered);
      expect(out).toHaveLength(1);
      expect(out[0].text).toContain('~22 min');
      expect(out[0].text).toContain('model_unsure');
    }

    // Equal-saving cached retries with different pairing flags must be 100% order-independent across all permutations
    const eqA = {
      scheduled_service_id: 'eq-1', customer_id: 'c-eq', property_id: 'p-eq', visit_id: null,
      old_technician_id: 't1', new_technician_id: 't1', reason_code: 'PROOFREADER_UNSURE',
      first_name: 'Rowan', last_name: 'Gray', city: 'Bradenton',
      old_scheduled_date: '2027-01-12', new_scheduled_date: '2027-01-16',
      route_metrics_snapshot: { road: { saving_minutes: 10 } },
      constraints_checked: { proofreader: { why: 'model_unsure', question: 'sha-eq' } },
    };
    const eqB = {
      ...eqA, route_metrics_snapshot: { road: { saving_minutes: 20 }, candidate_score_breakdown: { reason_codes: ['PAIRED_SAME_TECH_CO_VISIT'] } },
      constraints_checked: { proofreader: { why: 'kept_unsure', question: 'sha-eq' } },
    };
    const eqC = {
      ...eqA, route_metrics_snapshot: { road: { saving_minutes: 20 }, candidate_score_breakdown: { reason_codes: [] } },
      constraints_checked: { proofreader: { why: 'kept_unsure', question: 'sha-eq' } },
    };
    const eqPartner = {
      scheduled_service_id: 'eq-2', customer_id: 'c-eq', property_id: 'p-eq', visit_id: null,
      old_technician_id: 't1', new_technician_id: 't1', reason_code: 'PROOFREADER_UNSURE',
      first_name: 'Rowan', last_name: 'Gray', city: 'Bradenton',
      old_scheduled_date: '2027-01-16', new_scheduled_date: '2027-01-12',
      route_metrics_snapshot: { road: { saving_minutes: 18 }, candidate_score_breakdown: { reason_codes: ['PAIRED_SAME_TECH_CO_VISIT'] } },
      constraints_checked: { proofreader: { why: 'model_unsure', question: 'sha-eq-2' } },
    };
    const eqExpected = buildUnsureHoldIssues([eqA, eqB, eqC, eqPartner]).map((i) => i.text).sort();
    for (const perm of [[eqA, eqC, eqB, eqPartner], [eqB, eqA, eqC, eqPartner], [eqC, eqB, eqA, eqPartner], [eqPartner, eqC, eqA, eqB]]) {
      expect(buildUnsureHoldIssues(perm).map((i) => i.text).sort()).toEqual(eqExpected);
    }

    // Two distinct questions for the SAME service with reversed dates must NOT collapse as reciprocal partners
    const sameSvcReversed = [
      {
        scheduled_service_id: 'sr-1', customer_id: 'c-sr', property_id: 'p-sr', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1', reason_code: 'PROOFREADER_UNSURE',
        first_name: 'Skyler', last_name: 'Bell', city: 'Venice',
        old_scheduled_date: '2027-01-12', new_scheduled_date: '2027-01-16',
        route_metrics_snapshot: { road: { saving_minutes: 10 }, candidate_score_breakdown: { reason_codes: ['PAIRED_SAME_TECH_CO_VISIT'] } },
        constraints_checked: { proofreader: { why: 'kept_unsure', question: 'sha-sr-A' } },
      },
      {
        scheduled_service_id: 'sr-1', customer_id: 'c-sr', property_id: 'p-sr', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1', reason_code: 'PROOFREADER_UNSURE',
        first_name: 'Skyler', last_name: 'Bell', city: 'Venice',
        old_scheduled_date: '2027-01-16', new_scheduled_date: '2027-01-12',
        route_metrics_snapshot: { road: { saving_minutes: 15 }, candidate_score_breakdown: { reason_codes: ['PAIRED_SAME_TECH_CO_VISIT'] } },
        constraints_checked: { proofreader: { why: 'kept_unsure', question: 'sha-sr-B' } },
      },
    ];
    expect(buildUnsureHoldIssues(sameSvcReversed)).toHaveLength(2);

    // Equal-saving retries with identical 4 unread reasons in different input order format identically regardless of row order
    const fourUnorderedA = [
      { channel: 'text', reason: 'time_masked', at: '2026-12-02' },
      { channel: 'email', reason: 'sender_not_verified', at: '2026-12-01' },
      { channel: 'call', reason: 'no_transcript', at: '2026-12-03' },
      { channel: 'email', reason: 'attachment_unread', at: '2026-12-04' },
    ];
    const fourUnorderedB = [...fourUnorderedA].reverse();
    const evOrderRows = [
      {
        scheduled_service_id: 'eo-1', customer_id: 'c-eo', property_id: 'p-eo', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1', reason_code: 'PROOFREADER_UNSURE',
        first_name: 'Avery', last_name: 'Vance', city: 'Bradenton',
        old_scheduled_date: '2027-01-12', new_scheduled_date: '2027-01-16',
        route_metrics_snapshot: { road: { saving_minutes: 15 } },
        constraints_checked: { proofreader: { why: 'kept_unsure', question: 'sha-eo', unread: fourUnorderedA } },
      },
      {
        scheduled_service_id: 'eo-1', customer_id: 'c-eo', property_id: 'p-eo', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1', reason_code: 'PROOFREADER_UNSURE',
        first_name: 'Avery', last_name: 'Vance', city: 'Bradenton',
        old_scheduled_date: '2027-01-12', new_scheduled_date: '2027-01-16',
        route_metrics_snapshot: { road: { saving_minutes: 15 } },
        constraints_checked: { proofreader: { why: 'kept_unsure', question: 'sha-eo', unread: fourUnorderedB } },
      },
    ];
    expect(buildUnsureHoldIssues(evOrderRows)).toEqual(buildUnsureHoldIssues([...evOrderRows].reverse()));

    // Unresolved prior-night kept_unsure (original model_unsure absent from tonight's runs) stays separate from reciprocal record_incomplete
    const priorNightKeptVsIncomplete = [
      {
        scheduled_service_id: 'pn-1', customer_id: 'c-pn', property_id: 'p-pn', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1', reason_code: 'PROOFREADER_UNSURE',
        first_name: 'Avery', last_name: 'Vance', city: 'Bradenton',
        old_scheduled_date: '2027-01-12', new_scheduled_date: '2027-01-16',
        route_metrics_snapshot: { road: { saving_minutes: 10 }, candidate_score_breakdown: { reason_codes: ['PAIRED_SAME_TECH_CO_VISIT'] } },
        constraints_checked: { proofreader: { why: 'kept_unsure', question: 'sha-prior-night', unread: [{ channel: 'email', reason: 'sender_not_verified' }] } },
      },
      {
        scheduled_service_id: 'pn-2', customer_id: 'c-pn', property_id: 'p-pn', visit_id: null,
        old_technician_id: 't1', new_technician_id: 't1', reason_code: 'PROOFREADER_UNSURE',
        first_name: 'Avery', last_name: 'Vance', city: 'Bradenton',
        old_scheduled_date: '2027-01-16', new_scheduled_date: '2027-01-12',
        route_metrics_snapshot: { road: { saving_minutes: 22 }, candidate_score_breakdown: { reason_codes: ['PAIRED_SAME_TECH_CO_VISIT'] } },
        constraints_checked: { proofreader: { why: 'record_incomplete', question: 'sha-tonight', unread: [{ channel: 'email', reason: 'sender_not_verified' }] } },
      },
    ];
    expect(buildUnsureHoldIssues(priorNightKeptVsIncomplete)).toHaveLength(2);

    // Same question with BOTH model_unsure and record_incomplete + kept_unsure keeps all 3 distinct across all 6 permutations
    const baseTri = {
      scheduled_service_id: 'tri-1', customer_id: 'c-tri', property_id: 'p-tri', visit_id: null,
      old_technician_id: 't1', new_technician_id: 't1', reason_code: 'PROOFREADER_UNSURE',
      first_name: 'Casey', last_name: 'West', city: 'Sarasota',
      old_scheduled_date: '2027-01-12', new_scheduled_date: '2027-01-16',
      route_metrics_snapshot: { road: { saving_minutes: 15 } },
    };
    const triM = { ...baseTri, constraints_checked: { proofreader: { why: 'model_unsure', question: 'sha-tri', unread: [{ channel: 'email', reason: 'sender_not_verified' }] } } };
    const triR = { ...baseTri, constraints_checked: { proofreader: { why: 'record_incomplete', question: 'sha-tri', unread: [{ channel: 'email', reason: 'sender_not_verified' }] } } };
    const triK = { ...baseTri, constraints_checked: { proofreader: { why: 'kept_unsure', question: 'sha-tri', unread: [{ channel: 'email', reason: 'sender_not_verified' }] } } };
    const triPerms = [
      [triM, triR, triK], [triM, triK, triR], [triR, triM, triK],
      [triR, triK, triM], [triK, triM, triR], [triK, triR, triM],
    ];
    for (const perm of triPerms) {
      const texts = buildUnsureHoldIssues(perm).map((i) => i.text).sort();
      expect(texts).toHaveLength(3);
      expect(texts.some((t) => t.includes('model_unsure'))).toBe(true);
      expect(texts.some((t) => t.includes('record_incomplete'))).toBe(true);
      expect(texts.some((t) => t.includes('kept_unsure'))).toBe(true);
    }
  });
});
