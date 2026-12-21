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

describe("5. Audit overlap duration detection and co-visit deduplication", () => {
  const { composeNightlyAuditEmail, findScheduledOverlaps } = nightlyAuditEmail._private;

  test('queryScheduledOverlaps loads active stops with reservation_service_mix and detects duration + v2 allocation overlaps', async () => {
    let capturedSql = '';
    let capturedBindings = null;
    const fakeConn = {
      raw(sql, bindings) {
        capturedSql = sql;
        capturedBindings = bindings;
        return Promise.resolve({ rows: [] });
      },
    };
    await nightlyAuditEmail._private.queryScheduledOverlaps(fakeConn, '2026-12-18', '2027-01-17');
    expect(capturedBindings).toEqual(['2027-01-17', '2026-12-17', '2026-12-17', '2026-12-18']);
    expect(capturedSql).toContain('make_interval');
    expect(capturedSql).toContain('s.scheduled_date::date + COALESCE(s.window_start');
    expect(capturedSql).not.toContain('s.scheduled_date::timestamp +');
    expect(capturedSql).toContain('s.reservation_service_mix');
    expect(capturedSql).toContain('s.estimated_duration_minutes');
    expect(capturedSql).toContain('s.property_id');
    expect(capturedSql).toContain('s.created_at');
    expect(capturedSql).toContain('s.is_recurring');
    expect(capturedSql).toContain('t.ramp_extra_minutes');
    expect(capturedSql).toContain('(s.window_start IS NOT NULL OR s.visit_id IS NOT NULL)');
    expect(capturedSql).not.toContain('s.technician_id IS NOT NULL');

    // Long job with short calendar window_end (07:00-08:00, 180m) collides with 09:00 stop
    const longJobOverlaps = findScheduledOverlaps([
      {
        id: 'a1', scheduled_date: '2026-12-18', technician_id: 't1', tech: 'TechA',
        customer_id: 'c1', property_id: 'p1', status: 'confirmed',
        window_start: '07:00:00', window_end: '08:00:00', estimated_duration_minutes: 180,
        service_type: 'Wood Treatment Service', customer_name: 'Avery Vance',
      },
      {
        id: 'b1', scheduled_date: '2026-12-18', technician_id: 't1', tech: 'TechA',
        customer_id: 'c2', property_id: 'p2', status: 'confirmed',
        window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
        service_type: 'Quarterly Pest Control Service', customer_name: 'Riley Chen',
      },
      {
        id: 'c3', scheduled_date: '2026-12-18', technician_id: 't1', tech: 'TechA',
        customer_id: 'c3', property_id: 'p3', status: 'confirmed',
        window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60,
        service_type: 'Quarterly Pest Control Service', customer_name: 'Morgan Lee',
      },
    ]);
    expect(longJobOverlaps).toHaveLength(1);
    expect(longJobOverlaps[0]).toMatchObject({ cust_a: 'Avery Vance', cust_b: 'Riley Chen' });

    // Version-2 combined allocation (two 60m members at 10:00 -> occupies until 12:00) catches 11:00 conflict
    const v2Mix = { version: 2, allocatedServiceIds: ['v2-a', 'v2-b'] };
    const v2Overlaps = findScheduledOverlaps([
      {
        id: 'v2-a', scheduled_date: '2026-12-19', technician_id: 't1', tech: 'TechA',
        customer_id: 'c1', property_id: 'p1', status: 'confirmed',
        window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60,
        reservation_service_mix: v2Mix, customer_name: 'Avery Vance',
      },
      {
        id: 'v2-b', scheduled_date: '2026-12-19', technician_id: 't1', tech: 'TechA',
        customer_id: 'c1', property_id: 'p1', status: 'confirmed',
        window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60,
        reservation_service_mix: v2Mix, customer_name: 'Avery Vance',
      },
      {
        id: 'other-11', scheduled_date: '2026-12-19', technician_id: 't1', tech: 'TechA',
        customer_id: 'c2', property_id: 'p2', status: 'confirmed',
        window_start: '11:00:00', window_end: '12:00:00', estimated_duration_minutes: 60,
        customer_name: 'Riley Chen',
      },
    ]);
    expect(v2Overlaps).toHaveLength(2);
    expect(nightlyAuditEmail._private.dedupeOverlaps(v2Overlaps)).toHaveLength(1);
  });

  test('isApprovedSharedOverlap refuses >60m estimated_duration_minutes even when calendar window_end is 1h', () => {
    const prevGate = process.env.GATE_SHARED_ARRIVAL_WINDOWS;
    process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'true';
    try {
      const longDurShortWindow = {
        scheduled_date: '2026-12-18',
        technician_id: 'tech-1',
        id_a: 's1', visit_id_a: null, status_a: 'confirmed',
        start_a: '07:00:00', end_a: '08:00:00', dur_a: 180,
        svc_a: 'Quarterly Pest Control Service', rpv_a: null, held_a: null,
        id_b: 's2', visit_id_b: null, status_b: 'confirmed',
        start_b: '07:00:00', end_b: '08:00:00', dur_b: 60,
        svc_b: 'Quarterly Pest Control Service', rpv_b: null, held_b: null,
      };
      expect(nightlyAuditEmail.isApprovedSharedOverlap(longDurShortWindow)).toBe(false);

      const standardShared = { ...longDurShortWindow, dur_a: 45, dur_b: 45 };
      expect(nightlyAuditEmail.isApprovedSharedOverlap(standardShared)).toBe(true);
    } finally {
      if (prevGate === undefined) delete process.env.GATE_SHARED_ARRIVAL_WINDOWS;
      else process.env.GATE_SHARED_ARRIVAL_WINDOWS = prevGate;
    }
  });

  test('dedupeOverlaps collapses symmetric co-visit rows, keeps distinct properties, and fails safe on lock mismatch', () => {
    const todayCoVisitA = {
      scheduled_date: '2026-12-18', technician_id: 't1', tech: 'TechA',
      id_a: 'svc-1', customer_id_a: 'c-covisit', property_id_a: 'prop-1', start_a: '14:00:00', locked_a: false, cust_a: 'Avery Vance',
      id_b: 'svc-2', customer_id_b: 'c-other', property_id_b: 'prop-2', start_b: '14:00:00', locked_b: true, cust_b: 'Riley Chen',
    };
    const todayCoVisitB = {
      scheduled_date: '2026-12-18', technician_id: 't1', tech: 'TechA',
      id_a: 'svc-2', customer_id_a: 'c-other', property_id_a: 'prop-2', start_a: '14:00:00', locked_a: true, cust_a: 'Riley Chen',
      id_b: 'svc-3', customer_id_b: 'c-covisit', property_id_b: 'prop-1', start_b: '14:00:00', locked_b: false, cust_b: 'Avery Vance',
    };
    // Distinct property for same customer stays separate
    const todaySecondProp = {
      scheduled_date: '2026-12-18', technician_id: 't1', tech: 'TechA',
      id_a: 'svc-4', customer_id_a: 'c-covisit', property_id_a: 'prop-99', start_a: '14:00:00', locked_a: false, cust_a: 'Avery Vance',
      id_b: 'svc-2', customer_id_b: 'c-other', property_id_b: 'prop-2', start_b: '14:00:00', locked_b: true, cust_b: 'Riley Chen',
    };
    // Future pair where first co-visit row is both-locked but sibling is unlocked -> must remain HIGH unresolved
    const futureLockedRow = {
      scheduled_date: '2026-12-20', technician_id: 't1', tech: 'TechA',
      id_a: 'svc-5', customer_id_a: 'c-covisit', property_id_a: 'prop-1', start_a: '10:00:00', locked_a: true, cust_a: 'Avery Vance',
      id_b: 'svc-6', customer_id_b: 'c-other', property_id_b: 'prop-2', start_b: '10:00:00', locked_b: true, cust_b: 'Riley Chen',
    };
    const futureUnlockedSibling = {
      scheduled_date: '2026-12-20', technician_id: 't1', tech: 'TechA',
      id_a: 'svc-6', customer_id_a: 'c-other', property_id_a: 'prop-2', start_a: '10:00:00', locked_a: true, cust_a: 'Riley Chen',
      id_b: 'svc-7', customer_id_b: 'c-covisit', property_id_b: 'prop-1', start_b: '10:00:00', locked_b: false, cust_b: 'Avery Vance',
    };

    const composed = composeNightlyAuditEmail({
      todayEt: '2026-12-18',
      run: { status: 'completed', total_evaluated: 50, total_skipped: 5, total_failed: 0 },
      moves: [], failures: [], proofreaderHolds: [], unexpectedSms: [], splitVisits: [],
      overlaps: [todayCoVisitA, todayCoVisitB, todaySecondProp, futureLockedRow, futureUnlockedSibling],
    });

    expect(composed.manualOverlaps).toHaveLength(2);
    expect(composed.issueCount).toBe(1);
    expect(composed.highCount).toBe(1);
    expect(composed.text).toContain('Today / Staff-Locked Overlaps — Needs Person (2):');
    expect(composed.text).toContain('[HIGH] Same-tech overlap on 2026-12-20 (TechA): Riley Chen (10 AM) vs Avery Vance (10 AM) (unresolved — needs person).');
  });


  test('dedupeOverlaps uses samePlace when property_id is null so distinct or unverified premises never collapse', () => {
    const { dedupeOverlaps } = nightlyAuditEmail._private;
    const base = { scheduled_date: '2026-12-18', technician_id: 't1', tech: 'TechA', start_a: '14:00:00', start_b: '14:00:00', locked_a: false, locked_b: false };
    const diffAddrA = { ...base, id_a: 's1', customer_id_a: 'c1', property_id_a: null, addr1_a: '100 Oak Ln', addr_city_a: 'Bradenton', addr_zip_a: '34211', cust_a: 'Avery Vance', id_b: 's9', customer_id_b: 'c2', property_id_b: 'p2', cust_b: 'Riley Chen' };
    const diffAddrB = { ...base, id_a: 's2', customer_id_a: 'c1', property_id_a: null, addr1_a: '200 Pine Rd', addr_city_a: 'Bradenton', addr_zip_a: '34211', cust_a: 'Avery Vance', id_b: 's9', customer_id_b: 'c2', property_id_b: 'p2', cust_b: 'Riley Chen' };
    expect(dedupeOverlaps([diffAddrA, diffAddrB])).toHaveLength(2);

    const sameAddrB = { ...diffAddrB, addr1_a: '100 Oak Ln' };
    expect(dedupeOverlaps([diffAddrA, sameAddrB])).toHaveLength(1);

    const unknownA = { ...base, id_a: 's3', customer_id_a: 'c1', property_id_a: null, cust_a: 'Avery Vance', id_b: 's9', customer_id_b: 'c2', property_id_b: 'p2', cust_b: 'Riley Chen' };
    const unknownB = { ...base, id_a: 's4', customer_id_a: 'c1', property_id_a: null, cust_a: 'Avery Vance', id_b: 's9', customer_id_b: 'c2', property_id_b: 'p2', cust_b: 'Riley Chen' };
    expect(dedupeOverlaps([unknownA, unknownB])).toHaveLength(2);
  });

  test('findScheduledOverlaps excludes null-customer holds, keeps same-customer different-property overlaps, and respects physical-stop shared hours', async () => {
    const prevGate = process.env.GATE_SHARED_ARRIVAL_WINDOWS;
    process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'true';
    try {
      // Null-customer reservation must never trigger an overlap
      const withNullCust = findScheduledOverlaps([
        {
          id: 'res-null', scheduled_date: '2026-12-20', technician_id: 't1', customer_id: null,
          status: 'pending', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
        },
        {
          id: 'booked-1', scheduled_date: '2026-12-20', technician_id: 't1', customer_id: 'c1', property_id: 'p1',
          status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60, customer_name: 'Avery Vance',
        },
      ]);
      expect(withNullCust).toHaveLength(0);

      // Same customer at two DIFFERENT properties overlapping -> must be caught
      const sameCustDiffProp = findScheduledOverlaps([
        {
          id: 'm1', scheduled_date: '2026-12-20', technician_id: 't1', customer_id: 'c1', property_id: 'p1', visit_id: null,
          status: 'confirmed', window_start: '10:00:00', window_end: '12:00:00', estimated_duration_minutes: 120,
          service_address_line1: '100 Oak Ln', customer_name: 'Avery Vance',
        },
        {
          id: 'm2', scheduled_date: '2026-12-20', technician_id: 't1', customer_id: 'c1', property_id: 'p2', visit_id: null,
          status: 'confirmed', window_start: '11:00:00', window_end: '12:00:00', estimated_duration_minutes: 60,
          service_address_line1: '200 Pine Rd', customer_name: 'Avery Vance',
        },
      ]);
      expect(sameCustDiffProp).toHaveLength(1);

      // Two short co-visit services at one premise (adjacent route_order 1,2, combined <=60m) + 1 nearby short stop -> approved shared
      const shortCoVisitHour = findScheduledOverlaps([
        {
          id: 'cv-1', scheduled_date: '2026-12-21', technician_id: 't1', customer_id: 'c1', property_id: 'p1', visit_id: null, route_order: 1,
          status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 20,
          service_type: 'Quarterly Pest Control Service', lat: 27.4, lng: -82.5,
          service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        },
        {
          id: 'cv-2', scheduled_date: '2026-12-21', technician_id: 't1', customer_id: 'c1', property_id: 'p1', visit_id: null, route_order: 2,
          status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 20,
          service_type: 'Monthly Lawn Care Service', lat: 27.4, lng: -82.5,
          service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        },
        {
          id: 'other-9', scheduled_date: '2026-12-21', technician_id: 't1', customer_id: 'c2', property_id: 'p2', visit_id: null, route_order: 3,
          status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 25,
          service_type: 'Quarterly Pest Control Service', lat: 27.41, lng: -82.51,
          service_address_line1: '300 Elm St', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Riley Chen',
        },
      ]);
      expect(shortCoVisitHour.every((r) => nightlyAuditEmail.isApprovedSharedOverlap(r))).toBe(true);

      // Same stops ordered A-B-A (route_order 1, 3, 2) -> 3 physical stops, NOT approved shared
      const abaRouteOrder = findScheduledOverlaps([
        {
          id: 'aba-1', scheduled_date: '2026-12-21', technician_id: 't1', customer_id: 'c1', property_id: 'p1', visit_id: null, route_order: 1,
          status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 20,
          service_type: 'Quarterly Pest Control Service', lat: 27.4, lng: -82.5,
          service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        },
        {
          id: 'aba-b', scheduled_date: '2026-12-21', technician_id: 't1', customer_id: 'c2', property_id: 'p2', visit_id: null, route_order: 2,
          status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 25,
          service_type: 'Quarterly Pest Control Service', lat: 27.41, lng: -82.51,
          service_address_line1: '300 Elm St', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Riley Chen',
        },
        {
          id: 'aba-2', scheduled_date: '2026-12-21', technician_id: 't1', customer_id: 'c1', property_id: 'p1', visit_id: null, route_order: 3,
          status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 20,
          service_type: 'Monthly Lawn Care Service', lat: 27.4, lng: -82.5,
          service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        },
      ]);
      expect(abaRouteOrder.every((r) => !nightlyAuditEmail.isApprovedSharedOverlap(r))).toBe(true);

      // Missing coordinates fail closed (not approved shared)
      const missingCoords = findScheduledOverlaps([
        {
          id: 'mc-1', scheduled_date: '2026-12-21', technician_id: 't1', customer_id: 'c1', property_id: 'p1', visit_id: null,
          status: 'confirmed', window_start: '11:00:00', window_end: '12:00:00', estimated_duration_minutes: 30,
          service_type: 'Quarterly Pest Control Service', lat: null, lng: null, customer_name: 'Avery Vance',
        },
        {
          id: 'mc-2', scheduled_date: '2026-12-21', technician_id: 't1', customer_id: 'c2', property_id: 'p2', visit_id: null,
          status: 'confirmed', window_start: '11:00:00', window_end: '12:00:00', estimated_duration_minutes: 30,
          service_type: 'Quarterly Pest Control Service', lat: 27.41, lng: -82.51, customer_name: 'Riley Chen',
        },
      ]);
      expect(missingCoords).toHaveLength(1);
      expect(nightlyAuditEmail.isApprovedSharedOverlap(missingCoords[0])).toBe(false);

      // Grouped visit_id with two 60m services at 09:00 occupies until 11:00 -> catches 10:00 conflict
      const groupedVisitConflict = findScheduledOverlaps([
        {
          id: 'gv-1', scheduled_date: '2026-12-22', technician_id: 't1', customer_id: 'c1', property_id: 'p1', visit_id: 'vis-99',
          status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60, customer_name: 'Avery Vance',
        },
        {
          id: 'gv-2', scheduled_date: '2026-12-22', technician_id: 't1', customer_id: 'c1', property_id: 'p1', visit_id: 'vis-99',
          status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60, customer_name: 'Avery Vance',
        },
        {
          id: 'gv-other', scheduled_date: '2026-12-22', technician_id: 't1', customer_id: 'c2', property_id: 'p2', visit_id: null,
          status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60, customer_name: 'Riley Chen',
        },
      ]);
      expect(nightlyAuditEmail._private.dedupeOverlaps(groupedVisitConflict)).toHaveLength(1);

      // Grouped visit_id that is ALSO a v2 allocation (two 60m members at 09:00) must NOT double-count to 13:00 (no false 11:00 conflict)
      const groupedV2Mix = { version: 2, allocatedServiceIds: ['gv2-1', 'gv2-2'] };
      const groupedV2NoFalse = findScheduledOverlaps([
        {
          id: 'gv2-1', scheduled_date: '2026-12-22', technician_id: 't1', customer_id: 'c1', property_id: 'p1', visit_id: 'vis-v2',
          status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          reservation_service_mix: groupedV2Mix, customer_name: 'Avery Vance',
        },
        {
          id: 'gv2-2', scheduled_date: '2026-12-22', technician_id: 't1', customer_id: 'c1', property_id: 'p1', visit_id: 'vis-v2',
          status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          reservation_service_mix: groupedV2Mix, customer_name: 'Avery Vance',
        },
        {
          id: 'gv2-11am', scheduled_date: '2026-12-22', technician_id: 't1', customer_id: 'c2', property_id: 'p2', visit_id: null,
          status: 'confirmed', window_start: '11:00:00', window_end: '12:00:00', estimated_duration_minutes: 60, customer_name: 'Riley Chen',
        },
      ]);
      expect(groupedV2NoFalse).toHaveLength(0);

      // Unnumbered A-B-A ordered by created_at (route_order null) must stay 3 physical stops (not approved shared)
      const unnumberedAba = findScheduledOverlaps([
        {
          id: 'z-1', scheduled_date: '2026-12-23', technician_id: 't1', customer_id: 'c1', property_id: 'p1', visit_id: null, route_order: null,
          created_at: '2026-12-01T10:00:00Z', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 20,
          service_type: 'Quarterly Pest Control Service', lat: 27.4, lng: -82.5,
          service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        },
        {
          id: 'a-mid', scheduled_date: '2026-12-23', technician_id: 't1', customer_id: 'c2', property_id: 'p2', visit_id: null, route_order: null,
          created_at: '2026-12-02T10:00:00Z', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 25,
          service_type: 'Quarterly Pest Control Service', lat: 27.41, lng: -82.51,
          service_address_line1: '300 Elm St', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Riley Chen',
        },
        {
          id: 'z-2', scheduled_date: '2026-12-23', technician_id: 't1', customer_id: 'c1', property_id: 'p1', visit_id: null, route_order: null,
          created_at: '2026-12-03T10:00:00Z', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 20,
          service_type: 'Monthly Lawn Care Service', lat: 27.4, lng: -82.5,
          service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        },
      ]);
      expect(unnumberedAba.every((r) => !nightlyAuditEmail.isApprovedSharedOverlap(r))).toBe(true);

      // Ungrouped physical co-visit chain (three 60m services at 09:00) catches 10:00 conflict
      const ungroupedThreeChain = findScheduledOverlaps([
        {
          id: 'uc-1', scheduled_date: '2026-12-24', technician_id: 't1', customer_id: 'c1', property_id: 'p1', visit_id: null, route_order: 1,
          status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          service_type: 'Rodent Control Service', lat: 27.4, lng: -82.5,
          service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        },
        {
          id: 'uc-2', scheduled_date: '2026-12-24', technician_id: 't1', customer_id: 'c1', property_id: 'p1', visit_id: null, route_order: 2,
          status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          service_type: 'WDO Inspection Service', lat: 27.4, lng: -82.5,
          service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        },
        {
          id: 'uc-3', scheduled_date: '2026-12-24', technician_id: 't1', customer_id: 'c1', property_id: 'p1', visit_id: null, route_order: 3,
          status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          service_type: 'Flea Control Service', lat: 27.4, lng: -82.5,
          service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        },
        {
          id: 'uc-10am', scheduled_date: '2026-12-24', technician_id: 't1', customer_id: 'c2', property_id: 'p2', visit_id: null, route_order: 4,
          status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60,
          service_type: 'Quarterly Pest Control Service', lat: 27.41, lng: -82.51,
          service_address_line1: '300 Elm St', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Riley Chen',
        },
      ]);
      expect(nightlyAuditEmail._private.dedupeOverlaps(ungroupedThreeChain)).toHaveLength(1);

      // Grouped visit_id with a windowless 60m sibling at 09:00 occupies until 11:00 -> catches 10:00 conflict
      const windowlessGrouped = findScheduledOverlaps([
        {
          id: 'wg-1', scheduled_date: '2026-12-22', technician_id: 't1', customer_id: 'c1', property_id: 'p1', visit_id: 'vis-wl',
          status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60, customer_name: 'Avery Vance',
        },
        {
          id: 'wg-2', scheduled_date: '2026-12-22', technician_id: 't1', customer_id: 'c1', property_id: 'p1', visit_id: 'vis-wl',
          status: 'confirmed', window_start: null, window_end: null, estimated_duration_minutes: 60, customer_name: 'Avery Vance',
        },
        {
          id: 'wg-10am', scheduled_date: '2026-12-22', technician_id: 't1', customer_id: 'c2', property_id: 'p2', visit_id: null,
          status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60, customer_name: 'Riley Chen',
        },
      ]);
      expect(windowlessGrouped).toHaveLength(1);
      expect(windowlessGrouped[0]).toMatchObject({ cust_a: 'Avery Vance', cust_b: 'Riley Chen' });

      // Grouped visit_id spanning 09:00-10:00 and 10:00-11:00 deduplicates to 1 alert against one 10:00 stop
      const multiStartGrouped = findScheduledOverlaps([
        {
          id: 'mg-1', scheduled_date: '2026-12-22', technician_id: 't1', customer_id: 'c1', property_id: 'p1', visit_id: 'vis-ms',
          status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60, customer_name: 'Avery Vance',
        },
        {
          id: 'mg-2', scheduled_date: '2026-12-22', technician_id: 't1', customer_id: 'c1', property_id: 'p1', visit_id: 'vis-ms',
          status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60, customer_name: 'Avery Vance',
        },
        {
          id: 'mg-10am', scheduled_date: '2026-12-22', technician_id: 't1', customer_id: 'c2', property_id: 'p2', visit_id: null,
          status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60, customer_name: 'Riley Chen',
        },
      ]);
      expect(multiStartGrouped).toHaveLength(2);
      expect(nightlyAuditEmail._private.dedupeOverlaps(multiStartGrouped)).toHaveLength(1);

      // Bad Pair vs Day Runs Late split (owner 2026-12-19): an earlier heavy job
      // makes the day run late (caught by findProjectedLateStops), NOT a false
      // double-booking on a clean nearby (<= 4.0 mi) 11 AM pair.
      const lateFullDayStops = [
        {
          id: 'fd-0', scheduled_date: '2026-12-26', technician_id: 't1', customer_id: 'c0', property_id: 'p0', visit_id: null, route_order: 1,
          status: 'confirmed', window_start: '08:00:00', window_end: '11:00:00', estimated_duration_minutes: 180,
          service_type: 'Wood Treatment Service', lat: 27.1, lng: -82.4, customer_name: 'Sam Reed',
        },
        {
          id: 'fd-1', scheduled_date: '2026-12-26', technician_id: 't1', customer_id: 'c1', property_id: 'p1', visit_id: null, route_order: 2,
          status: 'confirmed', window_start: '11:00:00', window_end: '12:00:00', estimated_duration_minutes: 45,
          service_type: 'Quarterly Pest Control Service', lat: 27.55, lng: -82.55, customer_name: 'Avery Vance',
        },
        {
          id: 'fd-2', scheduled_date: '2026-12-26', technician_id: 't1', customer_id: 'c2', property_id: 'p2', visit_id: null, route_order: 3,
          status: 'confirmed', window_start: '11:00:00', window_end: '12:00:00', estimated_duration_minutes: 45,
          service_type: 'Quarterly Pest Control Service', lat: 27.56, lng: -82.56, customer_name: 'Riley Chen',
        },
      ];
      const lateFullDay = findScheduledOverlaps(lateFullDayStops);
      expect(lateFullDay).toHaveLength(1);
      expect(nightlyAuditEmail.isApprovedSharedOverlap(lateFullDay[0])).toBe(true);
      const { findProjectedLateStops } = require('../services/scheduling/shared-arrival-windows');
      expect(findProjectedLateStops(lateFullDayStops, { origin: { lat: 27.1, lng: -82.4 }, departureMin: 8 * 60 }).length).toBeGreaterThan(0);

      // Same premise co-visit whose combined work >60m + 1 other stop -> NOT approved shared (exclusive!)
      const longCoVisitHour = findScheduledOverlaps([
        {
          id: 'lv-1', scheduled_date: '2026-12-21', technician_id: 't1', customer_id: 'c1', property_id: 'p1', visit_id: null,
          status: 'confirmed', window_start: '14:00:00', window_end: '15:00:00', estimated_duration_minutes: 45,
          service_type: 'Rodent Control Service', lat: 27.4, lng: -82.5,
          service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        },
        {
          id: 'lv-2', scheduled_date: '2026-12-21', technician_id: 't1', customer_id: 'c1', property_id: 'p1', visit_id: null,
          status: 'confirmed', window_start: '14:00:00', window_end: '15:00:00', estimated_duration_minutes: 45,
          service_type: 'WDO Inspection Service', lat: 27.4, lng: -82.5,
          service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        },
        {
          id: 'other-14', scheduled_date: '2026-12-21', technician_id: 't1', customer_id: 'c2', property_id: 'p2', visit_id: null,
          status: 'confirmed', window_start: '14:00:00', window_end: '15:00:00', estimated_duration_minutes: 30,
          service_type: 'Quarterly Pest Control Service', lat: 27.41, lng: -82.51,
          service_address_line1: '300 Elm St', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Riley Chen',
        },
      ]);
      expect(longCoVisitHour.every((r) => !nightlyAuditEmail.isApprovedSharedOverlap(r))).toBe(true);

      // Unassigned visit overlapping an assigned stop is always a hard conflict (and blocks that hour from shared approval)
      const unassignedBlocked = findScheduledOverlaps([
        {
          id: 'ua-assigned-1', scheduled_date: '2026-12-27', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'p1',
          status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 30,
          service_type: 'Quarterly Pest Control Service', lat: 27.4, lng: -82.5, customer_name: 'Avery Vance',
        },
        {
          id: 'ua-assigned-2', scheduled_date: '2026-12-27', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'p2',
          status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 30,
          service_type: 'Quarterly Pest Control Service', lat: 27.41, lng: -82.51, customer_name: 'Riley Chen',
        },
        {
          id: 'ua-null', scheduled_date: '2026-12-27', technician_id: null, tech: null, customer_id: 'c3', property_id: 'p3',
          status: 'pending', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 30,
          service_type: 'Quarterly Pest Control Service', lat: 27.42, lng: -82.52, customer_name: 'Jordan Park',
        },
      ]);
      expect(unassignedBlocked.length).toBe(3);
      expect(unassignedBlocked.every((r) => !nightlyAuditEmail.isApprovedSharedOverlap(r))).toBe(true);
      expect(unassignedBlocked.every((r) => r.technician_id === 't1' && r.tech === 'TechA')).toBe(true);

      // Single assigned stop colliding with a single unassigned stop is caught even when tech has only 1 stop that day
      const soloVsUnassigned = findScheduledOverlaps([
        {
          id: 'solo-a', scheduled_date: '2026-12-28', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'p1',
          status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60, customer_name: 'Avery Vance',
        },
        {
          id: 'solo-u', scheduled_date: '2026-12-28', technician_id: null, tech: null, customer_id: 'c2', property_id: 'p2',
          status: 'pending', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60, customer_name: 'Riley Chen',
        },
      ]);
      expect(soloVsUnassigned).toHaveLength(1);
      expect(soloVsUnassigned[0]).toMatchObject({ technician_id: 't1', tech: 'TechA', physical_hour_ok: false });

      // Two overlapping unassigned visits on the same date emit once with tech = 'Unassigned'
      const unassignedPair = findScheduledOverlaps([
        {
          id: 'un-1', scheduled_date: '2026-12-29', technician_id: null, tech: null, customer_id: 'c1', property_id: 'p1',
          status: 'pending', window_start: '13:00:00', window_end: '14:00:00', estimated_duration_minutes: 60, customer_name: 'Avery Vance',
        },
        {
          id: 'un-2', scheduled_date: '2026-12-29', technician_id: null, tech: null, customer_id: 'c2', property_id: 'p2',
          status: 'pending', window_start: '13:00:00', window_end: '14:00:00', estimated_duration_minutes: 60, customer_name: 'Riley Chen',
        },
      ]);
      expect(unassignedPair).toHaveLength(1);
      expect(unassignedPair[0]).toMatchObject({ technician_id: null, tech: 'Unassigned', physical_hour_ok: false });

      // Windowless unlocked visit_id sibling keeps a future overlap HIGH unresolved (not downgraded to staff-locked)
      const unlockedWindowlessSibling = findScheduledOverlaps([
        {
          id: 'wul-1', scheduled_date: '2026-12-30', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'p1',
          visit_id: 'vis-wul', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
          estimated_duration_minutes: 60, auto_dispatch_locked: true, customer_name: 'Avery Vance',
        },
        {
          id: 'wul-2', scheduled_date: '2026-12-30', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'p1',
          visit_id: 'vis-wul', status: 'confirmed', window_start: null, window_end: null,
          estimated_duration_minutes: 60, auto_dispatch_locked: false, customer_name: 'Avery Vance',
        },
        {
          id: 'wul-3', scheduled_date: '2026-12-30', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'p2',
          visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00',
          estimated_duration_minutes: 60, auto_dispatch_locked: true, customer_name: 'Riley Chen',
        },
      ]);
      expect(unlockedWindowlessSibling).toHaveLength(1);
      expect(unlockedWindowlessSibling[0].locked_a && unlockedWindowlessSibling[0].locked_b).toBe(false);
      const composedWul = composeNightlyAuditEmail({
        todayEt: '2026-12-18',
        run: { status: 'completed', total_evaluated: 10, total_skipped: 10, total_failed: 0 },
        overlaps: unlockedWindowlessSibling,
      });
      expect(composedWul.highCount).toBe(1);
      expect(composedWul.text).toContain('unresolved — needs person');

      // Combined v2 allocation with null property_id and null addresses must not self-conflict and must dedupe to 1 alert
      const v2NullAddrMix = { version: 2, allocatedServiceIds: ['v2n-1', 'v2n-2'] };
      const v2NullAddrOverlaps = findScheduledOverlaps([
        {
          id: 'v2n-1', scheduled_date: '2026-12-30', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: null,
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
          estimated_duration_minutes: 60, reservation_service_mix: v2NullAddrMix, customer_name: 'Avery Vance',
        },
        {
          id: 'v2n-2', scheduled_date: '2026-12-30', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: null,
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
          estimated_duration_minutes: 60, reservation_service_mix: v2NullAddrMix, customer_name: 'Avery Vance',
        },
        {
          id: 'v2n-other', scheduled_date: '2026-12-30', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: null,
          visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00',
          estimated_duration_minutes: 60, customer_name: 'Riley Chen',
        },
      ]);
      expect(v2NullAddrOverlaps.every((r) => r.customer_id_a !== r.customer_id_b)).toBe(true);
      expect(nightlyAuditEmail._private.dedupeOverlaps(v2NullAddrOverlaps)).toHaveLength(1);

      // Grouped visit_id with wider booked spans (two 60m windows, 30m estimates) occupies summed 120m span -> catches 10:00 overlap
      const groupedSpanOverlap = findScheduledOverlaps([
        {
          id: 'gs-1', scheduled_date: '2026-12-30', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'p1',
          visit_id: 'vis-span', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
          estimated_duration_minutes: 30, customer_name: 'Avery Vance',
        },
        {
          id: 'gs-2', scheduled_date: '2026-12-30', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'p1',
          visit_id: 'vis-span', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
          estimated_duration_minutes: 30, customer_name: 'Avery Vance',
        },
        {
          id: 'gs-10am', scheduled_date: '2026-12-30', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'p2',
          visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00',
          estimated_duration_minutes: 30, customer_name: 'Riley Chen',
        },
      ]);
      expect(nightlyAuditEmail._private.dedupeOverlaps(groupedSpanOverlap)).toHaveLength(1);

      // Partially split v2 allocation (2 members in visit_id + 1 member split off) still occupies 3h (09:00-12:00) -> catches 11:00 conflict
      const splitV2Mix = { version: 2, allocatedServiceIds: ['sv2-1', 'sv2-2', 'sv2-3'] };
      const splitV2Overlaps = findScheduledOverlaps([
        {
          id: 'sv2-1', scheduled_date: '2026-12-30', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'p1',
          visit_id: 'vis-part', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
          estimated_duration_minutes: 60, reservation_service_mix: splitV2Mix, auto_dispatch_locked: true, customer_name: 'Avery Vance',
        },
        {
          id: 'sv2-2', scheduled_date: '2026-12-30', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'p1',
          visit_id: 'vis-part', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
          estimated_duration_minutes: 60, reservation_service_mix: splitV2Mix, auto_dispatch_locked: true, customer_name: 'Avery Vance',
        },
        {
          id: 'sv2-3', scheduled_date: '2026-12-30', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'p1',
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
          estimated_duration_minutes: 60, reservation_service_mix: splitV2Mix, auto_dispatch_locked: false, customer_name: 'Avery Vance',
        },
        {
          id: 'sv2-11am', scheduled_date: '2026-12-30', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'p2',
          visit_id: null, status: 'confirmed', window_start: '11:00:00', window_end: '12:00:00',
          estimated_duration_minutes: 60, auto_dispatch_locked: true, customer_name: 'Riley Chen',
        },
        {
          id: 'sv2-12pm', scheduled_date: '2026-12-30', technician_id: 't1', tech: 'TechA', customer_id: 'c3', property_id: 'p3',
          visit_id: null, status: 'confirmed', window_start: '12:00:00', window_end: '13:00:00',
          estimated_duration_minutes: 60, customer_name: 'Jordan Park',
        },
      ]);
      const dedupedSplitV2 = nightlyAuditEmail._private.dedupeOverlaps(splitV2Overlaps);
      expect(dedupedSplitV2).toHaveLength(1);
      expect(dedupedSplitV2[0]).toMatchObject({ cust_a: 'Avery Vance', cust_b: 'Riley Chen' });
      expect(dedupedSplitV2[0].locked_a && dedupedSplitV2[0].locked_b).toBe(false);

      // Unassigned overlap email formatting explicitly labels unassigned visit(s) and never gets hidden by >20 today overlaps
      const manyTodayPlusFuture = [
        ...Array.from({ length: 7 }, (_, i) => ({
          id: `today-u-${i}`, scheduled_date: '2026-12-18', technician_id: null, tech: null,
          customer_id: `cu-${i}`, property_id: `pu-${i}`, status: 'pending',
          window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          customer_name: `Today Cust ${i}`,
        })),
        {
          id: 'fut-a', scheduled_date: '2026-12-19', technician_id: 't1', tech: 'TechA',
          customer_id: 'cf-1', property_id: 'pf-1', status: 'confirmed',
          window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60,
          customer_name: 'Avery Vance',
        },
        {
          id: 'fut-u', scheduled_date: '2026-12-19', technician_id: null, tech: null,
          customer_id: 'cf-2', property_id: 'pf-2', status: 'pending',
          window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60,
          customer_name: 'Riley Chen',
        },
      ];
      const allFound = nightlyAuditEmail._private.dedupeOverlaps(findScheduledOverlaps(manyTodayPlusFuture));
      expect(allFound.length).toBe(22);
      const composedMany = composeNightlyAuditEmail({
        todayEt: '2026-12-18',
        run: { status: 'completed', total_evaluated: 10, total_skipped: 10, total_failed: 0 },
        overlaps: allFound,
      });
      expect(composedMany.highCount).toBe(1);
      expect(composedMany.text).toContain('Unassigned overlap on 2026-12-19 (TechA): Avery Vance (10 AM) vs Riley Chen (10 AM, unassigned)');
      expect(composedMany.text).toContain('Today / Staff-Locked Overlaps — Needs Person (20):');

      // Conflicting property_ids sharing fallback address/coords must NOT collapse for shared-hour approval (even with deferRouteCheck)
      const conflictingPropStops = [
        {
          id: 'cp-1', scheduled_date: '2026-12-30', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-A',
          visit_id: null, route_order: 1, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
          estimated_duration_minutes: 20, service_type: 'Quarterly Pest Control Service', lat: 27.4, lng: -82.5,
          service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        },
        {
          id: 'cp-2', scheduled_date: '2026-12-30', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-B',
          visit_id: null, route_order: 2, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
          estimated_duration_minutes: 20, service_type: 'Quarterly Pest Control Service', lat: 27.4, lng: -82.5,
          service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        },
        {
          id: 'cp-3', scheduled_date: '2026-12-30', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-C',
          visit_id: null, route_order: 3, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
          estimated_duration_minutes: 20, service_type: 'Quarterly Pest Control Service', lat: 27.41, lng: -82.51,
          service_address_line1: '300 Elm St', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Riley Chen',
        },
      ];
      const cpInMemory = findScheduledOverlaps(conflictingPropStops);
      const cpDeferred = findScheduledOverlaps(conflictingPropStops, { deferRouteCheck: true });
      expect(cpInMemory).toHaveLength(3);
      expect(cpInMemory.every((r) => !nightlyAuditEmail.isApprovedSharedOverlap(r))).toBe(true);
      expect(cpDeferred.every((r) => r.physical_hour_ok === false)).toBe(true);

      // 35 simultaneous unassigned visits (595 pairs) deduplicate in O(pairs) without blocking the event loop
      const busyUnassigned = Array.from({ length: 35 }, (_, i) => ({
        id: `bu-${i}`, scheduled_date: '2026-12-31', technician_id: null, tech: null,
        customer_id: `bu-c-${i}`, property_id: `bu-p-${i}`, status: 'pending',
        window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
        customer_name: `Busy Cust ${i}`,
      }));
      const busyPairs = findScheduledOverlaps(busyUnassigned);
      const t0 = Date.now();
      const busyDeduped = nightlyAuditEmail._private.dedupeOverlaps(busyPairs);
      const elapsedMs = Date.now() - t0;
      expect(busyDeduped).toHaveLength((35 * 34) / 2);
      expect(nightlyAuditEmail._private.dedupeOverlaps(busyDeduped)).toBe(busyDeduped);
      expect(elapsedMs).toBeLessThan(1500);

      // Single-stop occupancy includes technician ramp_extra_minutes (60m + 30m ramp at 09:00 catches 10:00 conflict)
      const rampSingleStop = findScheduledOverlaps([
        {
          id: 'rmp-1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'p1',
          status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          ramp_extra_minutes: 30, service_type: 'Custom Inspection Service', customer_name: 'Avery Vance',
        },
        {
          id: 'rmp-2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'p2',
          status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60,
          service_type: 'Custom Inspection Service', customer_name: 'Riley Chen',
        },
      ]);
      expect(rampSingleStop).toHaveLength(1);
      expect(rampSingleStop[0]).toMatchObject({ cust_a: 'Avery Vance', cust_b: 'Riley Chen' });

      // Conflicting property_ids sharing address/coords do NOT combine occupancy into false 10:00 conflicts or leak unlocked state
      const splitConflictProps = findScheduledOverlaps([
        {
          id: 'scp-1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-A',
          route_order: 1, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          auto_dispatch_locked: true, lat: 27.4, lng: -82.5, service_address_line1: '100 Oak Ln',
          service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        },
        {
          id: 'scp-2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-B',
          route_order: 2, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          auto_dispatch_locked: false, lat: 27.4, lng: -82.5, service_address_line1: '100 Oak Ln',
          service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        },
        {
          id: 'scp-10am', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-C',
          route_order: 3, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60,
          auto_dispatch_locked: true, lat: 27.41, lng: -82.51, service_address_line1: '300 Elm St',
          service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Riley Chen',
        },
      ]);
      // Only the real 09:00 prop-A vs prop-B conflict should appear — ZERO false 10:00 conflicts
      expect(splitConflictProps).toHaveLength(1);
      expect(splitConflictProps[0]).toMatchObject({ id_a: 'scp-1', id_b: 'scp-2', locked_a: true, locked_b: false });

      // Order-independent dedupe when an address-only row shares an address with two distinct known property_ids
      const baseOrd = {
        scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', start_a: '09:00:00', start_b: '09:00:00',
        addr1_a: '100 Oak Ln', addr_city_a: 'Bradenton', addr_zip_a: '34211',
        customer_id_a: 'c1', cust_a: 'Avery Vance', id_b: 'other-9', customer_id_b: 'c2', property_id_b: 'prop-other', cust_b: 'Riley Chen',
        locked_a: false, locked_b: false,
      };
      const rowNull = { ...baseOrd, id_a: 'o-null', property_id_a: null };
      const rowP1 = { ...baseOrd, id_a: 'o-p1', property_id_a: 'prop-1' };
      const rowP2 = { ...baseOrd, id_a: 'o-p2', property_id_a: 'prop-2' };
      const perms = [
        [rowNull, rowP1, rowP2], [rowNull, rowP2, rowP1],
        [rowP1, rowNull, rowP2], [rowP1, rowP2, rowNull],
        [rowP2, rowNull, rowP1], [rowP2, rowP1, rowNull],
      ];
      for (const perm of perms) {
        expect(nightlyAuditEmail._private.dedupeOverlaps(perm)).toHaveLength(3);
      }

      // Two distinct properties sharing address/coords: verifier returns fits=true, sharedHours=[] -> must NOT suppress conflict
      const twoDistinctPropsSameCoords = conflictingPropStops.slice(0, 2);
      const twoPropInMemory = findScheduledOverlaps(twoDistinctPropsSameCoords);
      expect(twoPropInMemory).toHaveLength(1);
      expect(twoPropInMemory[0].physical_hour_ok).toBe(false);
      expect(nightlyAuditEmail.isApprovedSharedOverlap(twoPropInMemory[0])).toBe(false);

      // DB verifier path also requires candidate hour in verdict.sharedHours (fits=true with sharedHours=[] rejects)
      const sharedWindows = require('../services/scheduling/shared-arrival-windows');
      const { verifyDbSharedOverlapCandidates } = require('../services/auto-dispatch/nightly-audit-overlaps');
      const twoPropDeferred = findScheduledOverlaps(twoDistinctPropsSameCoords, { deferRouteCheck: true });
      const verifySpy = jest.spyOn(sharedWindows, 'verifyTechDaySharedHours').mockResolvedValueOnce({ fits: true, sharedHours: [] });
      try {
        const verifiedEmpty = await verifyDbSharedOverlapCandidates({}, twoPropDeferred);
        expect(verifiedEmpty).toHaveLength(1);
        expect(verifiedEmpty[0].physical_hour_ok).toBe(false);
      } finally {
        verifySpy.mockRestore();
      }

      // Grouped visit_id with 2x 09:00-10:00 (30m est each) + 30m ramp occupies 150m (until 11:30) -> catches 11:00 conflict
      const groupedRampOverlap = findScheduledOverlaps([
        {
          id: 'gr-1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'p1',
          visit_id: 'vis-ramp', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
          estimated_duration_minutes: 30, ramp_extra_minutes: 30, service_type: 'Custom Inspection Service', customer_name: 'Avery Vance',
        },
        {
          id: 'gr-2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'p1',
          visit_id: 'vis-ramp', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
          estimated_duration_minutes: 30, ramp_extra_minutes: 30, service_type: 'Custom Inspection Service', customer_name: 'Avery Vance',
        },
        {
          id: 'gr-11am', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'p2',
          visit_id: null, status: 'confirmed', window_start: '11:00:00', window_end: '12:00:00',
          estimated_duration_minutes: 60, service_type: 'Custom Inspection Service', customer_name: 'Riley Chen',
        },
      ]);
      expect(nightlyAuditEmail._private.dedupeOverlaps(groupedRampOverlap)).toHaveLength(1);

      // Same-property co-visit with missing/different coords still preserves additive occupancy and catches 10:00 conflict
      const missingCoordCoVisit = findScheduledOverlaps([
        {
          id: 'mcc-1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'p1',
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
          estimated_duration_minutes: 60, lat: 27.4, lng: -82.5, customer_name: 'Avery Vance',
        },
        {
          id: 'mcc-2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'p1',
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
          estimated_duration_minutes: 60, lat: null, lng: null, customer_name: 'Avery Vance',
        },
        {
          id: 'mcc-10am', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'p2',
          visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00',
          estimated_duration_minutes: 60, lat: 27.41, lng: -82.51, customer_name: 'Riley Chen',
        },
      ]);
      expect(nightlyAuditEmail._private.dedupeOverlaps(missingCoordCoVisit)).toHaveLength(1);
      expect(missingCoordCoVisit.every((r) => r.physical_hour_ok === false)).toBe(true);

      // Shared stale visit_id across conflicting property_ids reports their real 09:00 conflict and does NOT invent a 10:00 conflict
      const staleVisitConflictProps = findScheduledOverlaps([
        {
          id: 'sv-1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-A',
          visit_id: 'vis-stale', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
          estimated_duration_minutes: 60, customer_name: 'Avery Vance',
        },
        {
          id: 'sv-2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-B',
          visit_id: 'vis-stale', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
          estimated_duration_minutes: 60, customer_name: 'Avery Vance',
        },
        {
          id: 'sv-10am', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-C',
          visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00',
          estimated_duration_minutes: 60, customer_name: 'Riley Chen',
        },
      ]);
      expect(staleVisitConflictProps).toHaveLength(1);
      expect(staleVisitConflictProps[0]).toMatchObject({ id_a: 'sv-1', id_b: 'sv-2' });

      // Stale frozen visit_id with disconnected windows (09:00-10:00 and 14:00-15:00) must NOT sum durations into 10:00
      const disconnectedVisit = findScheduledOverlaps([
        {
          id: 'dv-1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-A',
          visit_id: 'vis-disc', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
          estimated_duration_minutes: 60, customer_name: 'Avery Vance',
        },
        {
          id: 'dv-2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-A',
          visit_id: 'vis-disc', status: 'confirmed', window_start: '14:00:00', window_end: '15:00:00',
          estimated_duration_minutes: 60, customer_name: 'Avery Vance',
        },
        {
          id: 'dv-10am', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-B',
          visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00',
          estimated_duration_minutes: 60, customer_name: 'Riley Chen',
        },
      ]);
      expect(disconnectedVisit).toHaveLength(0);

      // Connected same-property co-visit chain (09:00-11:00, 10:00-12:00, 11:00-12:00) vs 13:00 yields 1 deduped alert in all 6 route orders
      const chA = {
        id: 'ch-1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
        visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '11:00:00',
        estimated_duration_minutes: 120, customer_name: 'Avery Vance',
      };
      const chB = {
        id: 'ch-2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
        visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '12:00:00',
        estimated_duration_minutes: 120, customer_name: 'Avery Vance',
      };
      const chC = {
        id: 'ch-3', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
        visit_id: null, status: 'confirmed', window_start: '11:00:00', window_end: '12:00:00',
        estimated_duration_minutes: 60, customer_name: 'Avery Vance',
      };
      const chOther = {
        id: 'ch-13', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
        visit_id: null, route_order: 4, status: 'confirmed', window_start: '13:00:00', window_end: '14:00:00',
        estimated_duration_minutes: 60, customer_name: 'Riley Chen',
      };
      const chainOrders = [
        [chA, chB, chC], [chA, chC, chB], [chB, chA, chC],
        [chB, chC, chA], [chC, chA, chB], [chC, chB, chA],
      ];
      for (const order of chainOrders) {
        const tagged = order.map((s, idx) => ({ ...s, route_order: idx + 1 }));
        const deduped = nightlyAuditEmail._private.dedupeOverlaps(findScheduledOverlaps([...tagged, chOther]));
        expect(deduped).toHaveLength(1);
        expect(deduped[0]).toMatchObject({ cust_a: 'Avery Vance', cust_b: 'Riley Chen' });
      }

      // Unrelated customer at the same address at 2 PM must NOT suppress Customer 1's 9 AM co-visit occupancy
      const unrelatedCustSameAddr = findScheduledOverlaps([
        {
          id: 'ucsa-1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        },
        {
          id: 'ucsa-2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: null,
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        },
        {
          id: 'ucsa-10am', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
          visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60,
          service_address_line1: '300 Elm St', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Riley Chen',
        },
        {
          id: 'ucsa-2pm-other-cust', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c3', property_id: 'prop-other-at-oak',
          visit_id: null, status: 'confirmed', window_start: '14:00:00', window_end: '15:00:00', estimated_duration_minutes: 60,
          service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Jordan Park',
        },
      ]);
      expect(nightlyAuditEmail._private.dedupeOverlaps(unrelatedCustSameAddr)).toHaveLength(1);

      // Disconnected visit_id (9 AM + 2 PM) with an unlocked windowless sibling STILL catches 10 AM conflict as unresolved
      const discVisitWithWindowless = findScheduledOverlaps([
        {
          id: 'dvw-1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: 'vis-disc-wl', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
          estimated_duration_minutes: 60, auto_dispatch_locked: true, customer_name: 'Avery Vance',
        },
        {
          id: 'dvw-wl', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: 'vis-disc-wl', status: 'confirmed', window_start: null, window_end: null,
          estimated_duration_minutes: 60, auto_dispatch_locked: false, customer_name: 'Avery Vance',
        },
        {
          id: 'dvw-2pm', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: 'vis-disc-wl', status: 'confirmed', window_start: '14:00:00', window_end: '15:00:00',
          estimated_duration_minutes: 60, auto_dispatch_locked: true, customer_name: 'Avery Vance',
        },
        {
          id: 'dvw-10am', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
          visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00',
          estimated_duration_minutes: 60, auto_dispatch_locked: true, customer_name: 'Riley Chen',
        },
      ]);
      expect(discVisitWithWindowless).toHaveLength(1);
      expect(discVisitWithWindowless[0].locked_a && discVisitWithWindowless[0].locked_b).toBe(false);

      // Unlocked 9 AM visit member with missing window_end (60m est) stays connected to locked 10 AM sibling -> 10 AM conflict stays unresolved
      const missingEndConnectedVisit = findScheduledOverlaps([
        {
          id: 'mec-1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: 'vis-mec', status: 'confirmed', window_start: '09:00:00', window_end: null,
          estimated_duration_minutes: 60, auto_dispatch_locked: false, customer_name: 'Avery Vance',
        },
        {
          id: 'mec-2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: 'vis-mec', status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00',
          estimated_duration_minutes: 60, auto_dispatch_locked: true, customer_name: 'Avery Vance',
        },
        {
          id: 'mec-10am', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
          visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00',
          estimated_duration_minutes: 60, auto_dispatch_locked: true, customer_name: 'Riley Chen',
        },
      ]);
      const dedupedMec = nightlyAuditEmail._private.dedupeOverlaps(missingEndConnectedVisit);
      expect(dedupedMec).toHaveLength(1);
      expect(dedupedMec[0].locked_a && dedupedMec[0].locked_b).toBe(false);

      // Conflicting properties sharing a stale v2 allocation stay partitioned (real 9 AM conflict, ZERO false 10 AM alerts, no lock leak)
      const staleV2Mix = { version: 2, allocatedServiceIds: ['sv2c-1', 'sv2c-2'] };
      const staleV2ConflictProps = findScheduledOverlaps([
        {
          id: 'sv2c-1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-A',
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
          estimated_duration_minutes: 60, reservation_service_mix: staleV2Mix, auto_dispatch_locked: true, customer_name: 'Avery Vance',
        },
        {
          id: 'sv2c-2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-B',
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
          estimated_duration_minutes: 60, reservation_service_mix: staleV2Mix, auto_dispatch_locked: false, customer_name: 'Avery Vance',
        },
        {
          id: 'sv2c-10am', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-C',
          visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00',
          estimated_duration_minutes: 60, auto_dispatch_locked: true, customer_name: 'Riley Chen',
        },
      ]);
      expect(staleV2ConflictProps).toHaveLength(1);
      expect(staleV2ConflictProps[0]).toMatchObject({ id_a: 'sv2c-1', id_b: 'sv2c-2', locked_a: true, locked_b: false });

      // Staggered starts (09:00-11:00 missing est + two 60m at 10:00) preserve noon occupied end and catch 11:00 conflict in all orders
      const stgA = {
        id: 'stg-1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
        visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '11:00:00',
        estimated_duration_minutes: null, customer_name: 'Avery Vance',
      };
      const stgB = {
        id: 'stg-2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
        visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00',
        estimated_duration_minutes: 60, customer_name: 'Avery Vance',
      };
      const stgC = {
        id: 'stg-3', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
        visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00',
        estimated_duration_minutes: 60, customer_name: 'Avery Vance',
      };
      const stg11 = {
        id: 'stg-11am', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
        visit_id: null, route_order: 4, status: 'confirmed', window_start: '11:00:00', window_end: '12:00:00',
        estimated_duration_minutes: 60, customer_name: 'Riley Chen',
      };
      for (const order of [[stgA, stgB, stgC], [stgB, stgC, stgA], [stgB, stgA, stgC]]) {
        const tagged = order.map((s, idx) => ({ ...s, route_order: idx + 1 }));
        const deduped = nightlyAuditEmail._private.dedupeOverlaps(findScheduledOverlaps([...tagged, stg11]));
        expect(deduped).toHaveLength(1);
        expect(deduped[0]).toMatchObject({ cust_a: 'Avery Vance', cust_b: 'Riley Chen' });
      }

      // Ambiguous address-only sibling with two distinct properties at same address stays uncollapsed across all route orders (no false 10 AM)
      const ambP1 = {
        id: 'amb-p1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-A',
        visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
        auto_dispatch_locked: true, lat: 27.4, lng: -82.5, service_address_line1: '100 Oak Ln',
        service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
      };
      const ambNull = {
        id: 'amb-null', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: null,
        visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
        auto_dispatch_locked: false, lat: 27.4, lng: -82.5, service_address_line1: '100 Oak Ln',
        service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
      };
      const ambP2 = {
        id: 'amb-p2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-B',
        visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
        auto_dispatch_locked: true, lat: 27.4, lng: -82.5, service_address_line1: '100 Oak Ln',
        service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
      };
      const amb10 = {
        id: 'amb-10am', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-C',
        visit_id: null, route_order: 4, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60,
        auto_dispatch_locked: true, lat: 27.41, lng: -82.51, service_address_line1: '300 Elm St',
        service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Riley Chen',
      };
      for (const order of [[ambP1, ambNull, ambP2], [ambP1, ambP2, ambNull], [ambNull, ambP1, ambP2]]) {
        const tagged = order.map((s, idx) => ({ ...s, route_order: idx + 1 }));
        const found = findScheduledOverlaps([...tagged, amb10]);
        expect(found.every((r) => r.id_a !== 'amb-10am' && r.id_b !== 'amb-10am')).toBe(true);
        const propPair = found.find((r) => [r.id_a, r.id_b].sort().join('|') === 'amb-p1|amb-p2');
        expect(propPair).toMatchObject({ locked_a: true, locked_b: true });
        // Ambiguous unlocked address-only stop also flags unresolved overlap against the locked properties
        expect(found.some((r) => !(r.locked_a && r.locked_b) && (r.id_a === 'amb-null' || r.id_b === 'amb-null'))).toBe(true);
      }

      // Stale visit_id containing two conflicting property_ids + address-only sibling stays route-order-independent (no false 10 AM)
      const ambVisRows = [
        { ...ambP1, id: 'av-p1', visit_id: 'vis-amb' },
        { ...ambNull, id: 'av-null', visit_id: 'vis-amb' },
        { ...ambP2, id: 'av-p2', visit_id: 'vis-amb' },
      ];
      for (const order of [
        [ambVisRows[0], ambVisRows[1], ambVisRows[2]],
        [ambVisRows[2], ambVisRows[1], ambVisRows[0]],
        [ambVisRows[1], ambVisRows[0], ambVisRows[2]],
      ]) {
        const tagged = order.map((s, idx) => ({ ...s, route_order: idx + 1 }));
        const found = findScheduledOverlaps([...tagged, amb10]);
        expect(found.every((r) => r.id_a !== 'amb-10am' && r.id_b !== 'amb-10am')).toBe(true);
        // Final deduplicated output must preserve all 3 distinct conflicts (never collapse known prop-A vs prop-B)
        const deduped = nightlyAuditEmail._private.dedupeOverlaps(found);
        expect(deduped).toHaveLength(3);
        expect(deduped.some((r) => [r.id_a, r.id_b].sort().join('|') === 'av-p1|av-p2')).toBe(true);
      }

      // Unrelated 2 PM visit at another property sharing address must NOT detach a 9 AM windowless visit sibling
      const windowlessWithUnrelated2pm = findScheduledOverlaps([
        {
          id: 'wlu-1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-A',
          visit_id: 'vis-wlu', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        },
        {
          id: 'wlu-wl', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: null,
          visit_id: 'vis-wlu', status: 'confirmed', window_start: null, window_end: null, estimated_duration_minutes: 60,
          service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        },
        {
          id: 'wlu-10am', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-C',
          visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60,
          service_address_line1: '300 Elm St', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Riley Chen',
        },
        {
          id: 'wlu-2pm', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-B',
          visit_id: null, status: 'confirmed', window_start: '14:00:00', window_end: '15:00:00', estimated_duration_minutes: 60,
          service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        },
      ]);
      expect(windowlessWithUnrelated2pm).toHaveLength(1);
      expect(windowlessWithUnrelated2pm[0]).toMatchObject({ cust_a: 'Avery Vance', cust_b: 'Riley Chen' });

      // Midnight-ending visit (16:00-00:00 or 24:00:00 with 60m est) catches overlapping 18:00 visit
      for (const endStr of ['00:00:00', '24:00:00']) {
        const midnightOverlaps = findScheduledOverlaps([
          {
            id: 'mid-1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
            visit_id: null, status: 'confirmed', window_start: '16:00:00', window_end: endStr,
            estimated_duration_minutes: 60, customer_name: 'Avery Vance',
          },
          {
            id: 'mid-2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
            visit_id: null, status: 'confirmed', window_start: '18:00:00', window_end: '19:00:00',
            estimated_duration_minutes: 60, customer_name: 'Riley Chen',
          },
        ]);
        expect(midnightOverlaps).toHaveLength(1);
      }

      // Same-start midnight-ending booking (16:00-00:00 with 60m est) + nearby 16:00 stop must NOT qualify as shared hour
      const midnightSameStart = findScheduledOverlaps([
        {
          id: 'ms-1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: null, status: 'confirmed', window_start: '16:00:00', window_end: '00:00:00',
          estimated_duration_minutes: 60, lat: 27.4, lng: -82.5, customer_name: 'Avery Vance',
        },
        {
          id: 'ms-2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
          visit_id: null, status: 'confirmed', window_start: '16:00:00', window_end: '17:00:00',
          estimated_duration_minutes: 30, lat: 27.41, lng: -82.51, customer_name: 'Riley Chen',
        },
      ]);
      expect(midnightSameStart).toHaveLength(1);
      expect(midnightSameStart[0].physical_hour_ok).toBe(false);
      expect(nightlyAuditEmail.isApprovedSharedOverlap(midnightSameStart[0])).toBe(false);

      // Cross-tech overlap respects GATE_MULTI_TECH_CONFIRM (caught when off, allowed when on)
      const prevMultiTech = process.env.GATE_MULTI_TECH_CONFIRM;
      const twoTechRows = [
        {
          id: 'mt-1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
          estimated_duration_minutes: 60, customer_name: 'Avery Vance',
        },
        {
          id: 'mt-2', scheduled_date: '2026-12-31', technician_id: 't2', tech: 'TechB', customer_id: 'c2', property_id: 'prop-2',
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
          estimated_duration_minutes: 60, customer_name: 'Riley Chen',
        },
      ];
      try {
        process.env.GATE_MULTI_TECH_CONFIRM = 'false';
        const crossFound = findScheduledOverlaps(twoTechRows);
        expect(crossFound).toHaveLength(1);
        expect(crossFound[0]).toMatchObject({ tech: 'TechA / TechB', physical_hour_ok: false });
        const crossComposed = composeNightlyAuditEmail({
          todayEt: '2026-12-18',
          run: { status: 'completed', total_evaluated: 10, total_skipped: 10, total_failed: 0 },
          overlaps: crossFound,
        });
        expect(crossComposed.text).toContain('Cross-tech overlap on 2026-12-31 (TechA / TechB):');

        process.env.GATE_MULTI_TECH_CONFIRM = 'true';
        expect(findScheduledOverlaps(twoTechRows)).toHaveLength(0);

        // Unassigned address-only sibling with 2 techs at distinct properties sharing that address still alerts both techs
        const crossTechUnassignedAmbig = findScheduledOverlaps([
          {
            id: 'ctu-t1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-A',
            visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
            service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
          },
          {
            id: 'ctu-t2', scheduled_date: '2026-12-31', technician_id: 't2', tech: 'TechB', customer_id: 'c1', property_id: 'prop-B',
            visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
            service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
          },
          {
            id: 'ctu-u', scheduled_date: '2026-12-31', technician_id: null, tech: null, customer_id: 'c1', property_id: null,
            visit_id: null, status: 'pending', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
            service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
          },
        ]);
        expect(crossTechUnassignedAmbig).toHaveLength(2);

        // Expanded 9 AM co-visit on tech 1 extending to 11 AM + 10 AM prop-B on tech 2 + 10 AM unassigned address-only -> alerts BOTH techs
        const expandedCrossTechUnassigned = findScheduledOverlaps([
          {
            id: 'ectu-1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-A',
            visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
            service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
          },
          {
            id: 'ectu-2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-A',
            visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
            service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
          },
          {
            id: 'ectu-t2', scheduled_date: '2026-12-31', technician_id: 't2', tech: 'TechB', customer_id: 'c1', property_id: 'prop-B',
            visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60,
            service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
          },
          {
            id: 'ectu-u', scheduled_date: '2026-12-31', technician_id: null, tech: null, customer_id: 'c1', property_id: null,
            visit_id: null, status: 'pending', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60,
            service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
          },
        ]);
        const dedupedEctu = nightlyAuditEmail._private.dedupeOverlaps(expandedCrossTechUnassigned);
        expect(dedupedEctu).toHaveLength(2);
        expect(dedupedEctu.map((r) => r.technician_id).sort()).toEqual(['t1', 't2']);

        // Expanded locked unassigned co-visit (9-11 prop A) + locked unassigned 10 AM prop B + unlocked assigned 10 AM address-only -> surfaces HIGH conflicts
        const expandedUnassignedVsAssigned = findScheduledOverlaps([
          {
            id: 'eua-u1', scheduled_date: '2026-12-31', technician_id: null, tech: null, customer_id: 'c1', property_id: 'prop-A',
            visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
            auto_dispatch_locked: true, service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
          },
          {
            id: 'eua-u2', scheduled_date: '2026-12-31', technician_id: null, tech: null, customer_id: 'c1', property_id: 'prop-A',
            visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
            auto_dispatch_locked: true, service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
          },
          {
            id: 'eua-u3', scheduled_date: '2026-12-31', technician_id: null, tech: null, customer_id: 'c1', property_id: 'prop-B',
            visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60,
            auto_dispatch_locked: true, service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
          },
          {
            id: 'eua-a1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: null,
            visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60,
            auto_dispatch_locked: false, service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
          },
        ]);
        const composedEua = composeNightlyAuditEmail({
          todayEt: '2026-12-18',
          run: { status: 'completed', total_evaluated: 10, total_skipped: 10, total_failed: 0 },
          overlaps: expandedUnassignedVsAssigned,
        });
        expect(composedEua.highCount).toBe(2);
      } finally {
        if (prevMultiTech === undefined) delete process.env.GATE_MULTI_TECH_CONFIRM;
        else process.env.GATE_MULTI_TECH_CONFIRM = prevMultiTech;
      }

      // Sub-minute stored seconds: 09:00-10:00:30 overlaps 10:00 AND cannot pass shared-hour approval (same for non-aligned bounds)
      const subMinOverlap = findScheduledOverlaps([
        {
          id: 'sm-1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:30', estimated_duration_minutes: 60,
          lat: 27.4, lng: -82.5, customer_name: 'Avery Vance',
        },
        {
          id: 'sm-2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
          visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 30,
          lat: 27.41, lng: -82.51, customer_name: 'Riley Chen',
        },
        {
          id: 'sm-3', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c3', property_id: 'prop-3',
          visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 30,
          lat: 27.42, lng: -82.52, customer_name: 'Jordan Park',
        },
      ]);
      expect(subMinOverlap).toHaveLength(3);
      expect(subMinOverlap.every((r) => !nightlyAuditEmail.isApprovedSharedOverlap(r))).toBe(true);

      const nonAlignedShared = findScheduledOverlaps([
        {
          id: 'na-1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:30', estimated_duration_minutes: 30,
          lat: 27.4, lng: -82.5, customer_name: 'Avery Vance',
        },
        {
          id: 'na-2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 30,
          lat: 27.41, lng: -82.51, customer_name: 'Riley Chen',
        },
      ]);
      expect(nonAlignedShared).toHaveLength(1);
      expect(nonAlignedShared[0].physical_hour_ok).toBe(false);
      expect(nightlyAuditEmail.isApprovedSharedOverlap(nonAlignedShared[0])).toBe(false);

      const nonAlignedStart = findScheduledOverlaps([
        {
          id: 'nas-1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: null, status: 'confirmed', window_start: '09:00:30', window_end: '10:00:00', estimated_duration_minutes: 30,
          lat: 27.4, lng: -82.5, customer_name: 'Avery Vance',
        },
        {
          id: 'nas-2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
          visit_id: null, status: 'confirmed', window_start: '09:00:30', window_end: '10:00:00', estimated_duration_minutes: 30,
          lat: 27.41, lng: -82.51, customer_name: 'Riley Chen',
        },
      ]);
      expect(nonAlignedStart).toHaveLength(1);
      expect(nonAlignedStart[0].physical_hour_ok).toBe(false);
      expect(nightlyAuditEmail.isApprovedSharedOverlap(nonAlignedStart[0])).toBe(false);

      // Merged 9 AM occupancy (2x 40m at same property with slightly different coords -> 10:20) blocks 10 AM shared-hour approval
      const mergedBlocksShared = findScheduledOverlaps([
        {
          id: 'mbs-1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 40,
          lat: 27.400, lng: -82.500, customer_name: 'Avery Vance',
        },
        {
          id: 'mbs-2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 40,
          lat: 27.405, lng: -82.505, customer_name: 'Avery Vance',
        },
        {
          id: 'mbs-3', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
          visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 30,
          lat: 27.410, lng: -82.510, customer_name: 'Riley Chen',
        },
        {
          id: 'mbs-4', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c3', property_id: 'prop-3',
          visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 30,
          lat: 27.411, lng: -82.511, customer_name: 'Jordan Park',
        },
      ]);
      expect(mergedBlocksShared.some((r) => (r.id_a === 'mbs-3' && r.id_b === 'mbs-4') || (r.id_a === 'mbs-4' && r.id_b === 'mbs-3'))).toBe(true);
      expect(mergedBlocksShared.every((r) => !nightlyAuditEmail.isApprovedSharedOverlap(r))).toBe(true);

      // Mixed grouped (2x 30m in visit_id = 2h span) + ungrouped (2x 15m = 30m work) occupies 09:00-11:00, NOT 09:00-12:00 (no false 11 AM alert)
      const mixedGroupUngrouped = findScheduledOverlaps([
        {
          id: 'mgu-g1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: 'vis-mix', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 30,
          customer_name: 'Avery Vance',
        },
        {
          id: 'mgu-g2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: 'vis-mix', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 30,
          customer_name: 'Avery Vance',
        },
        {
          id: 'mgu-u1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 15,
          customer_name: 'Avery Vance',
        },
        {
          id: 'mgu-u2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 15,
          customer_name: 'Avery Vance',
        },
        {
          id: 'mgu-11am', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
          visit_id: null, status: 'confirmed', window_start: '11:00:00', window_end: '12:00:00', estimated_duration_minutes: 60,
          customer_name: 'Riley Chen',
        },
      ]);
      expect(mixedGroupUngrouped).toHaveLength(0);

      // Overnight job (23:00-01:00 on Dec 30) spills into Dec 31 00:00-01:00 and catches midnight booking (including across minDate boundary)
      const overnightSpill = findScheduledOverlaps([
        {
          id: 'ov-prev-daytime', scheduled_date: '2026-12-30', technician_id: 't1', tech: 'TechA', customer_id: 'c9', property_id: 'prop-9',
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          customer_name: 'Taylor Ross',
        },
        {
          id: 'ov-prev-daytime-2', scheduled_date: '2026-12-30', technician_id: 't1', tech: 'TechA', customer_id: 'c10', property_id: 'prop-10',
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          customer_name: 'Morgan Shaw',
        },
        {
          id: 'ov-night', scheduled_date: '2026-12-30', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: null, status: 'confirmed', window_start: '23:00:00', window_end: '01:00:00', estimated_duration_minutes: 120,
          customer_name: 'Avery Vance',
        },
        {
          id: 'ov-next', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
          visit_id: null, status: 'confirmed', window_start: '00:00:00', window_end: '01:00:00', estimated_duration_minutes: 60,
          customer_name: 'Riley Chen',
        },
      ], { minDate: '2026-12-31' });
      expect(overnightSpill).toHaveLength(1);
      expect(overnightSpill[0]).toMatchObject({
        scheduled_date: '2026-12-31', date_a: '2026-12-31', date_b: '2026-12-30',
        id_a: 'ov-next', id_b: 'ov-night', physical_hour_ok: false,
      });
      const composedOvernight = composeNightlyAuditEmail({
        todayEt: '2026-12-18',
        run: { status: 'completed', total_evaluated: 10, total_skipped: 10, total_failed: 0 },
        overlaps: overnightSpill,
      });
      expect(composedOvernight.text).toContain('Riley Chen (2026-12-31 12 AM) vs Avery Vance (2026-12-30 11 PM)');

      // Assigned vs unassigned for the SAME customer and property must still raise an Unassigned overlap alert
      const sameHouseUnassigned = findScheduledOverlaps([
        {
          id: 'shu-assigned', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          customer_name: 'Avery Vance',
        },
        {
          id: 'shu-unassigned', scheduled_date: '2026-12-31', technician_id: null, tech: null, customer_id: 'c1', property_id: 'prop-1',
          visit_id: null, status: 'pending', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          customer_name: 'Avery Vance',
        },
      ]);
      expect(sameHouseUnassigned).toHaveLength(1);
      expect(sameHouseUnassigned[0]).toMatchObject({ technician_id: 't1', tech: 'TechA', physical_hour_ok: false });
      const composedShu = composeNightlyAuditEmail({
        todayEt: '2026-12-18',
        run: { status: 'completed', total_evaluated: 10, total_skipped: 10, total_failed: 0 },
        overlaps: sameHouseUnassigned,
      });
      expect(composedShu.highCount).toBe(1);
      expect(composedShu.text).toContain('Unassigned overlap on 2026-12-31 (TechA):');

      // Unrelated afternoon 75m booked window (14:00-15:15) overlapping 15:00 must NOT invalidate a valid 9 AM shared pair (in-memory & DB paths)
      const validMorningStops = [
        {
          id: 'vma-9a', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 30,
          lat: 27.400, lng: -82.500, customer_name: 'Avery Vance',
        },
        {
          id: 'vma-9b', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 30,
          lat: 27.405, lng: -82.505, customer_name: 'Riley Chen',
        },
        {
          id: 'vma-14', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c3', property_id: 'prop-3',
          visit_id: null, status: 'confirmed', window_start: '14:00:00', window_end: '15:15:00', estimated_duration_minutes: 75,
          lat: 27.410, lng: -82.510, customer_name: 'Jordan Park',
        },
        {
          id: 'vma-15', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c4', property_id: 'prop-4',
          visit_id: null, status: 'confirmed', window_start: '15:00:00', window_end: '16:00:00', estimated_duration_minutes: 30,
          lat: 27.415, lng: -82.515, customer_name: 'Taylor Ross',
        },
      ];
      const validMorningWithAfternoonConflict = findScheduledOverlaps(validMorningStops);
      const pair9 = validMorningWithAfternoonConflict.find((r) => r.id_a === 'vma-9a' && r.id_b === 'vma-9b');
      const pair14 = validMorningWithAfternoonConflict.find((r) => r.id_a === 'vma-14' && r.id_b === 'vma-15');
      expect(pair9?.physical_hour_ok).toBe(true);
      expect(pair14?.physical_hour_ok).toBe(false);
      const deferredMorning = findScheduledOverlaps(validMorningStops, { deferRouteCheck: true });
      const verifySpy2 = jest.spyOn(sharedWindows, 'verifyTechDaySharedHours').mockResolvedValue({ fits: false, reason: 'exclusive_stop_overlap', hour: 15 });
      const loadSpy2 = jest.spyOn(sharedWindows, 'loadTechDayForSharedCheck').mockResolvedValue({
        stops: validMorningStops, origin: { lat: 27.400, lng: -82.500 }, departureMin: 540, blockedIntervals: [],
      });
      try {
        const verifiedDb = await verifyDbSharedOverlapCandidates({}, deferredMorning);
        expect(verifiedDb.find((r) => r.id_a === 'vma-9a' && r.id_b === 'vma-9b')?.physical_hour_ok).toBe(true);
        expect(verifiedDb.find((r) => r.id_a === 'vma-14' && r.id_b === 'vma-15')?.physical_hour_ok).toBe(false);
      } finally {
        verifySpy2.mockRestore();
        loadSpy2.mockRestore();
      }

      // Connected visit_id with 2x 9 AM (60m each -> 11 AM) + locked 11 AM sibling keeps earlier unlocked member in lock aggregation
      const accumVisitLock = findScheduledOverlaps([
        {
          id: 'avl-1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: 'vis-avl', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
          estimated_duration_minutes: 60, auto_dispatch_locked: false, customer_name: 'Avery Vance',
        },
        {
          id: 'avl-2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: 'vis-avl', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
          estimated_duration_minutes: 60, auto_dispatch_locked: true, customer_name: 'Avery Vance',
        },
        {
          id: 'avl-3', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: 'vis-avl', status: 'confirmed', window_start: '11:00:00', window_end: '12:00:00',
          estimated_duration_minutes: 60, auto_dispatch_locked: true, customer_name: 'Avery Vance',
        },
        {
          id: 'avl-other', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
          visit_id: null, status: 'confirmed', window_start: '11:00:00', window_end: '12:00:00',
          estimated_duration_minutes: 60, auto_dispatch_locked: true, customer_name: 'Riley Chen',
        },
      ]);
      const composedAvl = composeNightlyAuditEmail({
        todayEt: '2026-12-18',
        run: { status: 'completed', total_evaluated: 10, total_skipped: 10, total_failed: 0 },
        overlaps: accumVisitLock,
      });
      expect(composedAvl.highCount).toBe(1);

      // Equivalent midnight bounds (00:00 vs 24:00) under GATE_SCHEDULING_CAPACITY=plan produce identical ramp occupancy
      const prevCapGate = process.env.GATE_SCHEDULING_CAPACITY;
      try {
        process.env.GATE_SCHEDULING_CAPACITY = 'plan';
        const makeMidnightPair = (endVal) => findScheduledOverlaps([
          {
            id: 'mp-1', scheduled_date: '2026-12-30', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
            visit_id: null, status: 'confirmed', window_start: '22:00:00', window_end: endVal,
            estimated_duration_minutes: 60, ramp_extra_minutes: 30, service_type: 'Quarterly Pest Control Service', customer_name: 'Avery Vance',
          },
          {
            id: 'mp-2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
            visit_id: null, status: 'confirmed', window_start: '00:00:00', window_end: '01:00:00',
            estimated_duration_minutes: 60, service_type: 'Quarterly Pest Control Service', customer_name: 'Riley Chen',
          },
        ]);
        expect(makeMidnightPair('00:00:00')).toEqual(makeMidnightPair('24:00:00'));
      } finally {
        if (prevCapGate === undefined) delete process.env.GATE_SCHEDULING_CAPACITY;
        else process.env.GATE_SCHEDULING_CAPACITY = prevCapGate;
      }

      // Overnight 23:00-01:00 visit with 60m estimate + 30m ramp extends to 01:30 and catches a 01:00 next-day conflict
      const overnightRamp = findScheduledOverlaps([
        {
          id: 'ovr-1', scheduled_date: '2026-12-30', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: null, status: 'confirmed', window_start: '23:00:00', window_end: '01:00:00',
          estimated_duration_minutes: 60, ramp_extra_minutes: 30, service_type: 'Custom Inspection Service', customer_name: 'Avery Vance',
        },
        {
          id: 'ovr-2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
          visit_id: null, status: 'confirmed', window_start: '01:00:00', window_end: '02:00:00',
          estimated_duration_minutes: 60, service_type: 'Custom Inspection Service', customer_name: 'Riley Chen',
        },
      ]);
      expect(overnightRamp).toHaveLength(1);
      expect(overnightRamp[0]).toMatchObject({ scheduled_date: '2026-12-31', date_a: '2026-12-30', date_b: '2026-12-31' });

      // Malformed huge estimated_duration_minutes (normal, missing, and midnight window_end) stays bounded and completes immediately
      const tHuge = Date.now();
      for (const endVal of ['10:00:00', null, '00:00:00']) {
        const hugeDur = findScheduledOverlaps([
          {
            id: 'hd-1', scheduled_date: '2026-12-30', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
            visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: endVal,
            estimated_duration_minutes: 600000, customer_name: 'Avery Vance',
          },
          {
            id: 'hd-2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
            visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
            estimated_duration_minutes: 60, customer_name: 'Riley Chen',
          },
        ], { maxDate: '2026-12-31' });
        expect(hugeDur).toHaveLength(1);
      }
      expect(Date.now() - tHuge).toBeLessThan(500);

      // Out-of-order route: real 14:00-15:15 vs 15:00 conflict stays flagged as Bad Pair, while nearby 9 AM pair clears Bad Pair and late arrivals surface in findProjectedLateStops
      const lateMorningStops = [
        {
          id: 'lm-14', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c3', property_id: 'prop-3',
          route_order: 1, visit_id: null, status: 'confirmed', window_start: '14:00:00', window_end: '15:15:00', estimated_duration_minutes: 75,
          lat: 27.410, lng: -82.510, customer_name: 'Jordan Park',
        },
        {
          id: 'lm-15', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c4', property_id: 'prop-4',
          route_order: 2, visit_id: null, status: 'confirmed', window_start: '15:00:00', window_end: '16:00:00', estimated_duration_minutes: 30,
          lat: 27.415, lng: -82.515, customer_name: 'Taylor Ross',
        },
        {
          id: 'lm-9a', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          route_order: 3, visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 30,
          lat: 27.400, lng: -82.500, customer_name: 'Avery Vance',
        },
        {
          id: 'lm-9b', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
          route_order: 4, visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 30,
          lat: 27.405, lng: -82.505, customer_name: 'Riley Chen',
        },
      ];
      const lateMorningBehindAfternoon = findScheduledOverlaps(lateMorningStops);
      expect(lateMorningBehindAfternoon.find((r) => r.id_a === 'lm-14' && r.id_b === 'lm-15')?.physical_hour_ok).toBe(false);
      expect(lateMorningBehindAfternoon.find((r) => r.id_a === 'lm-9a' && r.id_b === 'lm-9b')?.physical_hour_ok).toBe(true);
      expect(findProjectedLateStops(lateMorningStops, { origin: { lat: 27.400, lng: -82.500 }, departureMin: 8 * 60 }).length).toBeGreaterThan(0);

      // Two distinct properties sharing an address/coords stay unapproved even when an unrelated afternoon conflict triggers fallback
      const sameAddrDiffPropWithAfternoon = findScheduledOverlaps([
        {
          id: 'sadp-1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-A',
          route_order: 1, visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 30,
          lat: 27.400, lng: -82.500, service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        },
        {
          id: 'sadp-2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-B',
          route_order: 2, visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 30,
          lat: 27.400, lng: -82.500, service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        },
        {
          id: 'sadp-14', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c3', property_id: 'prop-3',
          route_order: 3, visit_id: null, status: 'confirmed', window_start: '14:00:00', window_end: '15:15:00', estimated_duration_minutes: 75,
          lat: 27.410, lng: -82.510, customer_name: 'Jordan Park',
        },
        {
          id: 'sadp-15', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c4', property_id: 'prop-4',
          route_order: 4, visit_id: null, status: 'confirmed', window_start: '15:00:00', window_end: '16:00:00', estimated_duration_minutes: 30,
          lat: 27.415, lng: -82.515, customer_name: 'Taylor Ross',
        },
      ]);
      expect(sameAddrDiffPropWithAfternoon.find((r) => r.id_a === 'sadp-1' && r.id_b === 'sadp-2')?.physical_hour_ok).toBe(false);

      // Bad Pair vs Day Runs Late split: real 10:00-11:15 vs 11:00 conflict stays Bad Pair, nearby 9 AM pair clears Bad Pair, and downstream lateness surfaces in findProjectedLateStops
      const lateAfterConflictStops = [
        {
          id: 'lac-9a', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          route_order: 1, visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          lat: 27.400, lng: -82.500, customer_name: 'Avery Vance',
        },
        {
          id: 'lac-9b', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
          route_order: 2, visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          lat: 27.410, lng: -82.510, customer_name: 'Riley Chen',
        },
        {
          id: 'lac-10', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c3', property_id: 'prop-3',
          route_order: 3, visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:15:00', estimated_duration_minutes: 75,
          lat: 27.420, lng: -82.520, customer_name: 'Jordan Park',
        },
        {
          id: 'lac-11', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c4', property_id: 'prop-4',
          route_order: 4, visit_id: null, status: 'confirmed', window_start: '11:00:00', window_end: '12:00:00', estimated_duration_minutes: 60,
          lat: 27.430, lng: -82.530, customer_name: 'Taylor Ross',
        },
        {
          id: 'lac-12', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c5', property_id: 'prop-5',
          route_order: 5, visit_id: null, status: 'confirmed', window_start: '12:00:00', window_end: '13:00:00', estimated_duration_minutes: 60,
          lat: 27.440, lng: -82.540, customer_name: 'Morgan Shaw',
        },
      ];
      const lateAfterConflict = findScheduledOverlaps(lateAfterConflictStops);
      expect(lateAfterConflict.find((r) => r.id_a === 'lac-10' && r.id_b === 'lac-11')?.physical_hour_ok).toBe(false);
      expect(lateAfterConflict.find((r) => r.id_a === 'lac-9a' && r.id_b === 'lac-9b')?.physical_hour_ok).toBe(true);

      // 09:00:30-10:00:00 (59.5m) with 30m estimate ends cleanly at 10:00:00 (no false 10 AM overlap and does not block 10 AM sharing)
      const subMinStartNoSpill = findScheduledOverlaps([
        {
          id: 'sms-1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          route_order: 1, visit_id: null, status: 'confirmed', window_start: '09:00:30', window_end: '10:00:00', estimated_duration_minutes: 30,
          lat: 27.400, lng: -82.500, customer_name: 'Avery Vance',
        },
        {
          id: 'sms-2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
          route_order: 2, visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 30,
          lat: 27.405, lng: -82.505, customer_name: 'Riley Chen',
        },
        {
          id: 'sms-3', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c3', property_id: 'prop-3',
          route_order: 3, visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 30,
          lat: 27.406, lng: -82.506, customer_name: 'Jordan Park',
        },
      ]);
      expect(subMinStartNoSpill).toHaveLength(1);
      expect(subMinStartNoSpill[0]).toMatchObject({ id_a: 'sms-2', id_b: 'sms-3', physical_hour_ok: true });

      // Windowless visit_id member with huge malformed estimate stays bounded during collapse
      const tWinHuge = Date.now();
      const winHuge = findScheduledOverlaps([
        {
          id: 'wh-1', scheduled_date: '2026-12-30', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: 'vis-wh', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
          estimated_duration_minutes: 60, customer_name: 'Avery Vance',
        },
        {
          id: 'wh-2', scheduled_date: '2026-12-30', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: 'vis-wh', status: 'confirmed', window_start: null, window_end: null,
          estimated_duration_minutes: 600000, customer_name: 'Avery Vance',
        },
        {
          id: 'wh-3', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00',
          estimated_duration_minutes: 60, customer_name: 'Riley Chen',
        },
      ], { maxDate: '2026-12-31' });
      expect(winHuge).toHaveLength(1);
      expect(Date.now() - tWinHuge).toBeLessThan(500);

      // Stale visit (prop-A 9 AM, prop-B 10 AM, unknown-prop 10 AM) catches 11 AM collision identically in any route order
      const svPropA = {
        id: 'svo-a', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-A',
        visit_id: 'vis-svo', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60, customer_name: 'Avery Vance',
      };
      const svPropB = {
        id: 'svo-b', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-B',
        visit_id: 'vis-svo', status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60, customer_name: 'Avery Vance',
      };
      const svUnknown = {
        id: 'svo-u', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: null,
        visit_id: 'vis-svo', status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60, customer_name: 'Avery Vance',
      };
      const sv11 = {
        id: 'svo-11', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
        visit_id: null, status: 'confirmed', window_start: '11:00:00', window_end: '12:00:00', estimated_duration_minutes: 60, customer_name: 'Riley Chen',
      };
      for (const order of [[svPropA, svUnknown, svPropB], [svPropB, svUnknown, svPropA]]) {
        const tagged = order.map((s, i) => ({ ...s, route_order: i + 1 }));
        const found = nightlyAuditEmail._private.dedupeOverlaps(findScheduledOverlaps([...tagged, { ...sv11, route_order: 4 }]));
        expect(found.some((r) => r.id_a === 'svo-11' || r.id_b === 'svo-11')).toBe(true);
      }

      // Partial v2 allocation (2x 9 AM -> 11 AM, one unlocked) reconnects touching 11 AM visit_id sibling so 11 AM conflict stays HIGH
      const pvaMix = { version: 2, allocatedServiceIds: ['pva-1', 'pva-2'] };
      const partialV2VisitLock = findScheduledOverlaps([
        {
          id: 'pva-1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: 'vis-pva', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          reservation_service_mix: pvaMix, auto_dispatch_locked: true, customer_name: 'Avery Vance',
        },
        {
          id: 'pva-2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          reservation_service_mix: pvaMix, auto_dispatch_locked: false, customer_name: 'Avery Vance',
        },
        {
          id: 'pva-3', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: 'vis-pva', status: 'confirmed', window_start: '11:00:00', window_end: '12:00:00', estimated_duration_minutes: 60,
          auto_dispatch_locked: true, customer_name: 'Avery Vance',
        },
        {
          id: 'pva-other', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
          visit_id: null, status: 'confirmed', window_start: '11:00:00', window_end: '12:00:00', estimated_duration_minutes: 60,
          auto_dispatch_locked: true, customer_name: 'Riley Chen',
        },
      ]);
      const composedPva = composeNightlyAuditEmail({
        todayEt: '2026-12-18',
        run: { status: 'completed', total_evaluated: 10, total_skipped: 10, total_failed: 0 },
        overlaps: partialV2VisitLock,
      });
      expect(composedPva.highCount).toBe(1);

      // Malformed >24h later stop with missing window_end does NOT trigger uncapped shared-hour verifier on a valid morning pair
      const tSharedHuge = Date.now();
      const sharedWithHugeLater = findScheduledOverlaps([
        {
          id: 'swh-9a', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 30,
          lat: 27.400, lng: -82.500, customer_name: 'Avery Vance',
        },
        {
          id: 'swh-9b', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 30,
          lat: 27.405, lng: -82.505, customer_name: 'Riley Chen',
        },
        {
          id: 'swh-huge', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c3', property_id: 'prop-3',
          visit_id: null, status: 'confirmed', window_start: '14:00:00', window_end: null, estimated_duration_minutes: 600000,
          lat: 27.410, lng: -82.510, customer_name: 'Jordan Park',
        },
      ]);
      expect(sharedWithHugeLater).toHaveLength(1);
      expect(sharedWithHugeLater[0].physical_hour_ok).toBe(false);
      expect(Date.now() - tSharedHuge).toBeLessThan(500);

      // Two distinct properties at 9 AM flag 9 AM as Bad Pair, while a clean nearby 10 AM pair stays isolated (owner 2026-12-19)
      const splitCoordsInfeasible10 = [
        {
          id: 'sci-9a', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-A',
          route_order: 1, visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          lat: 27.400, lng: -82.500, service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        },
        {
          id: 'sci-9b', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-B',
          route_order: 2, visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          lat: 27.400, lng: -82.500, service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        },
        {
          id: 'sci-10a', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
          route_order: 3, visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 45,
          lat: 27.410, lng: -82.510, customer_name: 'Riley Chen',
        },
        {
          id: 'sci-10b', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c3', property_id: 'prop-3',
          route_order: 4, visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 45,
          lat: 27.420, lng: -82.520, customer_name: 'Jordan Park',
        },
      ];
      const sciRes = findScheduledOverlaps(splitCoordsInfeasible10);
      expect(sciRes.find((r) => r.id_a === 'sci-9a' && r.id_b === 'sci-9b')?.physical_hour_ok).toBe(false);
      expect(sciRes.find((r) => r.id_a === 'sci-10a' && r.id_b === 'sci-10b')?.physical_hour_ok).toBe(false);
      const loadSpySci = jest.spyOn(sharedWindows, 'loadTechDayForSharedCheck').mockResolvedValue({
        stops: splitCoordsInfeasible10, origin: { lat: 27.400, lng: -82.500 }, departureMin: 540, blockedIntervals: [],
      });
      try {
        const dbSci = await verifyDbSharedOverlapCandidates({}, findScheduledOverlaps(splitCoordsInfeasible10, { deferRouteCheck: true }));
        expect(dbSci.find((r) => r.id_a === 'sci-9a' && r.id_b === 'sci-9b')?.physical_hour_ok).toBe(false);
        expect(dbSci.find((r) => r.id_a === 'sci-10a' && r.id_b === 'sci-10b')?.physical_hour_ok).toBe(false);
      } finally {
        loadSpySci.mockRestore();
      }

      // Stale disconnected visit_id spanning 9 AM and 2 PM does NOT break a valid 11 AM shared pair (in-memory & DB)
      const staleVisitValid11 = [
        {
          id: 'svv-9', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          route_order: 1, visit_id: 'vis-stale', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          lat: 27.400, lng: -82.500, customer_name: 'Avery Vance',
        },
        {
          id: 'svv-11a', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
          route_order: 2, visit_id: null, status: 'confirmed', window_start: '11:00:00', window_end: '12:00:00', estimated_duration_minutes: 30,
          lat: 27.405, lng: -82.505, customer_name: 'Riley Chen',
        },
        {
          id: 'svv-11b', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c3', property_id: 'prop-3',
          route_order: 3, visit_id: null, status: 'confirmed', window_start: '11:00:00', window_end: '12:00:00', estimated_duration_minutes: 30,
          lat: 27.406, lng: -82.506, customer_name: 'Jordan Park',
        },
        {
          id: 'svv-14', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          route_order: 4, visit_id: 'vis-stale', status: 'confirmed', window_start: '14:00:00', window_end: '15:00:00', estimated_duration_minutes: 60,
          lat: 27.400, lng: -82.500, customer_name: 'Avery Vance',
        },
      ];
      expect(findScheduledOverlaps(staleVisitValid11).find((r) => r.id_a === 'svv-11a' && r.id_b === 'svv-11b')?.physical_hour_ok).toBe(true);
      const loadSpySvv = jest.spyOn(sharedWindows, 'loadTechDayForSharedCheck').mockResolvedValue({
        stops: staleVisitValid11, origin: { lat: 27.400, lng: -82.500 }, departureMin: 540, blockedIntervals: [],
      });
      try {
        const dbSvv = await verifyDbSharedOverlapCandidates({}, findScheduledOverlaps(staleVisitValid11, { deferRouteCheck: true }));
        expect(dbSvv.find((r) => r.id_a === 'svv-11a' && r.id_b === 'svv-11b')?.physical_hour_ok).toBe(true);
      } finally {
        loadSpySvv.mockRestore();
      }

      // Chained visit_id (A-B) + v2 allocation (B-C) with missing premise data preserves combined occupancy (0 false 9 AM alerts, catches 10 AM)
      const chainMix = { version: 2, allocatedServiceIds: ['ch-b', 'ch-c'] };
      const chainedNoPremise = nightlyAuditEmail._private.dedupeOverlaps(findScheduledOverlaps([
        {
          id: 'ch-a', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: null,
          visit_id: 'vis-ch', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          customer_name: 'Avery Vance',
        },
        {
          id: 'ch-b', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: null,
          visit_id: 'vis-ch', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          reservation_service_mix: chainMix, customer_name: 'Avery Vance',
        },
        {
          id: 'ch-c', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: null,
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          reservation_service_mix: chainMix, customer_name: 'Avery Vance',
        },
        {
          id: 'ch-10am', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
          visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60,
          customer_name: 'Riley Chen',
        },
      ]));
      expect(chainedNoPremise).toHaveLength(1);
      expect(chainedNoPremise[0].id_a === 'ch-10am' || chainedNoPremise[0].id_b === 'ch-10am').toBe(true);

      // Failed DB day load fails CLOSED (never falls back to unsplit verifier that could approve infeasible 10 AM pair)
      const loadFailSpy = jest.spyOn(sharedWindows, 'loadTechDayForSharedCheck').mockRejectedValue(new Error('db down'));
      const rawVerSpy = jest.spyOn(sharedWindows, 'verifyTechDaySharedHours').mockResolvedValue({ fits: true, sharedHours: [10] });
      try {
        const failClosedDb = await verifyDbSharedOverlapCandidates({}, findScheduledOverlaps(splitCoordsInfeasible10, { deferRouteCheck: true }));
        expect(failClosedDb.find((r) => r.id_a === 'sci-10a' && r.id_b === 'sci-10b')?.physical_hour_ok).toBe(false);
        expect(rawVerSpy).not.toHaveBeenCalled();
      } finally {
        loadFailSpy.mockRestore();
        rawVerSpy.mockRestore();
      }

      // Disconnected stale visit (9 AM + 2 PM) with 1 untimed 60m sibling counts that sibling ONCE (hits 10 AM only, NOT 3 PM)
      const disconnectedWindowless = findScheduledOverlaps([
        {
          id: 'dw-9', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: 'vis-dw', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60, customer_name: 'Avery Vance',
        },
        {
          id: 'dw-14', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: 'vis-dw', status: 'confirmed', window_start: '14:00:00', window_end: '15:00:00', estimated_duration_minutes: 60, customer_name: 'Avery Vance',
        },
        {
          id: 'dw-null', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-1',
          visit_id: 'vis-dw', status: 'confirmed', window_start: null, window_end: null, estimated_duration_minutes: 60, customer_name: 'Avery Vance',
        },
        {
          id: 'dw-10', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c2', property_id: 'prop-2',
          visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60, customer_name: 'Riley Chen',
        },
        {
          id: 'dw-15', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c3', property_id: 'prop-3',
          visit_id: null, status: 'confirmed', window_start: '15:00:00', window_end: '16:00:00', estimated_duration_minutes: 60, customer_name: 'Jordan Park',
        },
      ]);
      expect(disconnectedWindowless).toHaveLength(1);
      expect(disconnectedWindowless[0].id_a === 'dw-10' || disconnectedWindowless[0].id_b === 'dw-10').toBe(true);

      // Extended 9 AM merged stop touching 10 AM second property repartitions cleanly (no false self-overlap on shared stop_key)
      const lateAmbigRepartition = findScheduledOverlaps([
        {
          id: 'lar-p1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-A',
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          auto_dispatch_locked: true, service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        },
        {
          id: 'lar-null', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: null,
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
          auto_dispatch_locked: false, service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        },
        {
          id: 'lar-p2-10am', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-B',
          visit_id: null, status: 'confirmed', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60,
          auto_dispatch_locked: true, service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        },
      ]);
      // Once repartitioned, lar-p1 (09:00-10:00) and lar-null (09:00-10:00) no longer falsely collide with 10:00 prop-B, and only conflict with each other as separate stop_keys
      expect(lateAmbigRepartition).toHaveLength(1);
      expect(lateAmbigRepartition[0]).toMatchObject({ id_a: 'lar-null', id_b: 'lar-p1' });
      expect(lateAmbigRepartition[0].stop_key_a).not.toBe(lateAmbigRepartition[0].stop_key_b);

      // 9 address-only services per customer (81 cross pairs in one bucket) deduplicate cleanly in fast time
      const ninePerCust = [
        ...Array.from({ length: 9 }, (_, i) => ({
          id: `nc-a-${i}`, scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c-nc-1', property_id: null,
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 10,
          service_address_line1: '100 Oak Ln', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Avery Vance',
        })),
        ...Array.from({ length: 9 }, (_, i) => ({
          id: `nc-b-${i}`, scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c-nc-2', property_id: null,
          visit_id: null, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 10,
          service_address_line1: '300 Elm St', service_address_city: 'Bradenton', service_address_zip: '34211', customer_name: 'Riley Chen',
        })),
      ];
      const ninePairs = findScheduledOverlaps(ninePerCust);
      expect(ninePairs).toHaveLength(81);
      const tNine = Date.now();
      expect(nightlyAuditEmail._private.dedupeOverlaps(ninePairs)).toHaveLength(1);
      expect(Date.now() - tNine).toBeLessThan(500);

      // Stale visit_id with two distinct properties and an address-less null-property sibling is route-order-independent (no false 10 AM)
      const noAddrVisP1 = {
        id: 'nav-p1', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-A',
        visit_id: 'vis-noaddr', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60, customer_name: 'Avery Vance',
      };
      const noAddrVisP2 = {
        id: 'nav-p2', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: 'prop-B',
        visit_id: 'vis-noaddr', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60, customer_name: 'Avery Vance',
      };
      const noAddrVisNull = {
        id: 'nav-null', scheduled_date: '2026-12-31', technician_id: 't1', tech: 'TechA', customer_id: 'c1', property_id: null,
        visit_id: 'vis-noaddr', status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60, customer_name: 'Avery Vance',
      };
      for (const order of [[noAddrVisP1, noAddrVisP2, noAddrVisNull], [noAddrVisP2, noAddrVisP1, noAddrVisNull]]) {
        const tagged = order.map((s, idx) => ({ ...s, route_order: idx + 1 }));
        const found = findScheduledOverlaps([...tagged, amb10]);
        expect(found.every((r) => r.id_a !== 'amb-10am' && r.id_b !== 'amb-10am')).toBe(true);
        expect(nightlyAuditEmail._private.dedupeOverlaps(found)).toHaveLength(3);
      }
    } finally {
      if (prevGate === undefined) delete process.env.GATE_SHARED_ARRIVAL_WINDOWS;
      else process.env.GATE_SHARED_ARRIVAL_WINDOWS = prevGate;
    }
  });
});

