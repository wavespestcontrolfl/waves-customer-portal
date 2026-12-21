'use strict';

const fullDayRepackApply = require('../services/auto-dispatch/full-day-repack-apply');
const packageFollowupGuard = require('../services/auto-dispatch/package-followup-guard');
const nightlyAuditEmail = require('../services/auto-dispatch/nightly-audit-email');
const proofreaderRecord = require('../services/auto-dispatch/proofreader/record');

describe('1. Near-term full-day repack tidyOriginRouteOrder (real effectiveDayOrder)', () => {
  test('re-numbers origin day stops within the 14-day horizon without throwing', async () => {
    const updates = [];
    const originRows = [
      { id: 'stop-b', window_start: '13:00:00', route_order: 3 },
      { id: 'stop-a', window_start: '09:00:00', route_order: 1 },
    ];

    const makeChain = (state = {}) => {
      const chain = {
        where(arg) {
          if (arg && typeof arg === 'object' && arg.id) state.id = arg.id;
          return chain;
        },
        whereNotIn() { return chain; },
        whereNull() { return chain; },
        whereRaw() { return chain; },
        select() { return Promise.resolve(originRows); },
        update(vals) {
          updates.push({ id: state.id, route_order: vals.route_order });
          return Promise.resolve(1);
        },
      };
      return chain;
    };

    const trx = () => makeChain();
    await fullDayRepackApply._internals.tidyOriginRouteOrder(trx, {
      excludedStatuses: ['cancelled', 'completed', 'skipped', 'rescheduled'],
    }, {
      origDate: '2026-12-18',
      techId: 'tech-1',
      runNow: new Date('2026-12-04T09:11:00Z'), // exactly 14 days out
    });

    expect(updates).toEqual([
      { id: 'stop-a', route_order: 1 },
      { id: 'stop-b', route_order: 2 },
    ]);
  });
});

describe('2. Package follow-up guard (Visit 1 completion + 10-21d window + half-day lock)', () => {
  const mockConn = (visit1Row, shouldThrow = false) => () => ({
    where() {
      return {
        first(...cols) {
          if (shouldThrow) return Promise.reject(new Error('db down'));
          if (visit1Row && !cols.includes('completed_at')) {
            return Promise.reject(new Error('missing completed_at in select'));
          }
          return Promise.resolve(visit1Row);
        },
      };
    },
  });

  test('passes non-package visits and non-package linked follow-ups through untouched', async () => {
    const res1 = await packageFollowupGuard.checkPackageFollowupGuard({
      id: 'v1', source_action: 'recurring', followup_source_service_id: null,
    }, mockConn(null));
    expect(res1).toEqual({ skip: null, dateBounds: null, halfDayWindow: null });

    // Linked follow-up for a non-package service (e.g. lawn re-check) is not subject to 10-21d package rule
    const res2 = await packageFollowupGuard.checkPackageFollowupGuard({
      id: 'v2',
      source_action: 'completion_followup',
      followup_source_service_id: 'v1',
      service_key_snapshot: 'lawn_care',
    }, mockConn(null));
    expect(res2).toEqual({ skip: null, dateBounds: null, halfDayWindow: null });
  });

  test('skips package follow-up while Visit 1 is still pending', async () => {
    const res = await packageFollowupGuard.checkPackageFollowupGuard({
      id: 'v2',
      source_action: 'package_followup_auto',
      followup_source_service_id: 'v1',
      window_start: '07:00:00',
    }, mockConn({ id: 'v1', status: 'pending', scheduled_date: '2026-12-04', actual_end_time: null, completed_at: null }));

    expect(res.skip?.reason_code).toBe('PACKAGE_VISIT1_PENDING');
  });

  test('fails closed when Visit 1 lookup errors', async () => {
    const res = await packageFollowupGuard.checkPackageFollowupGuard({
      id: 'v2',
      source_action: 'package_followup_auto',
      followup_source_service_id: 'v1',
      window_start: '07:00:00',
    }, mockConn(null, true));

    expect(res.skip?.reason_code).toBe('PACKAGE_VISIT1_PENDING');
  });

  test('anchors completed Visit 1 on completed_at when actual_end_time is null', async () => {
    const guard = await packageFollowupGuard.checkPackageFollowupGuard({
      id: 'v2',
      source_action: 'package_followup_auto',
      followup_source_service_id: 'v1',
      window_start: '07:00:00',
    }, mockConn({
      id: 'v1',
      status: 'completed',
      scheduled_date: '2026-12-04',
      actual_end_time: null,
      completed_at: '2026-12-06T16:00:00Z', // completed 2 days later
    }));

    expect(guard.skip).toBeNull();
    expect(guard.dateBounds).toEqual({ minDate: '2026-12-16', maxDate: '2026-12-27' });
    expect(guard.halfDayWindow.key).toBe('morning');
    expect(guard.halfDayWindow.startMin).toBe(7 * 60);
    expect(guard.halfDayWindow.endMin).toBe(12 * 60);
  });

  test('recheckNeighborTimePrefs blocks shifting a package follow-up neighbor across noon', async () => {
    const trx = mockConn({
      id: 'v1',
      status: 'completed',
      scheduled_date: '2026-12-04',
      actual_end_time: '2026-12-04T13:00:00Z',
      completed_at: '2026-12-04T13:00:00Z',
    });
    const destRows = [{
      id: 'pkg-neighbor',
      customer_id: 'c1',
      service_type: 'Cockroach Treatment Service',
      source_action: 'package_followup_auto',
      followup_source_service_id: 'v1',
      window_start: '11:00:00',
    }];
    await expect(fullDayRepackApply._internals.recheckNeighborTimePrefs(
      trx,
      { getCustomerSchedulingPreferences: async () => ({ preferred_time_window: null }) },
      { destRows, neighborMoves: [{ id: 'pkg-neighbor', toStart: 12 * 60 }] },
    )).rejects.toThrow(/half-day boundary/);
  });
});

describe('3. Proofreader stale terminal no_transcription call handling', () => {
  const makeCallConn = (rows) => () => {
    const chain = {
      where() { return chain; },
      whereNot() { return chain; },
      whereRaw() { return chain; },
      modify() { return chain; },
      select() { return Promise.resolve(rows); },
    };
    return chain;
  };

  test('ignores >24h retry-exhausted no_transcription call but keeps retryable, recent, or pending calls fail-closed', async () => {
    const asOf = new Date('2026-12-04T09:10:00Z');
    const unread = [];
    const rows = [
      {
        direction: 'inbound',
        transcription: null,
        recording_sid: 'RE_OLD_TERMINAL',
        created_at: new Date('2026-10-24T15:46:47Z'),
        updated_at: new Date('2026-10-24T15:47:00Z'),
        call_outcome: 'completed',
        processing_status: 'no_transcription',
        extraction_attempts: 10,
      },
      {
        direction: 'inbound',
        transcription: null,
        recording_sid: 'RE_OLD_RETRYABLE',
        created_at: new Date('2026-10-24T15:46:47Z'),
        updated_at: new Date('2026-10-24T15:47:00Z'),
        call_outcome: 'completed',
        processing_status: 'no_transcription',
        extraction_attempts: 1,
      },
      {
        direction: 'inbound',
        transcription: null,
        recording_sid: 'RE_RECENT_NO_TX',
        created_at: new Date('2026-12-04T05:00:00Z'),
        updated_at: new Date('2026-12-04T05:01:00Z'),
        call_outcome: 'completed',
        processing_status: 'no_transcription',
        extraction_attempts: 10,
      },
      {
        direction: 'inbound',
        transcription: null,
        recording_sid: 'RE_OLD_PENDING',
        created_at: new Date('2026-11-01T15:00:00Z'),
        updated_at: new Date('2026-11-01T15:01:00Z'),
        call_outcome: 'completed',
        processing_status: 'pending',
        extraction_attempts: 10,
      },
    ];

    await proofreaderRecord._internals.readCalls(makeCallConn(rows), { customerId: 'c1', asOf }, unread);
    expect(unread).toHaveLength(3);
    expect(unread.every((u) => u.reason === 'not_transcribed')).toBe(true);
  });
});

describe('4. Nightly auto-dispatch audit email & non-silent failure alert', () => {
  const cleanData = {
    todayEt: '2026-12-04',
    run: {
      id: 'r1',
      status: 'completed',
      started_at: '2026-12-04T09:10:00Z',
      completed_at: '2026-12-04T09:11:05Z',
      total_evaluated: 120,
      total_skipped: 28,
      total_changed: 1,
      total_failed: 0,
    },
    moves: [{
      scheduled_service_id: 'svc-1',
      first_name: 'Sample',
      last_name: 'CustomerA',
      city: 'ZoneNorth',
      service_type: 'Quarterly Pest Control Service',
      old_scheduled_date: new Date('2026-12-26T00:00:00.000Z'),
      old_window_start: '12:00:00',
      new_scheduled_date: new Date('2026-12-21T00:00:00.000Z'),
      new_window_start: '10:00:00',
      route_metrics_snapshot: { road: { saving_minutes: 35 } },
    }],
    failures: [],
    proofreaderHolds: [],
    unexpectedSms: [],
    overlaps: [],
    splitVisits: [],
  };

  test('sends clean daily email with UTC-DATE calendar dates preserved (no off-by-one shift)', async () => {
    const sent = [];
    const alerts = [];
    let stamped = false;

    const res = await nightlyAuditEmail.runAutoDispatchAuditEmail({
      nowDate: new Date('2026-12-04T09:25:00Z'),
      alreadySentToday: async () => false,
      loadData: async () => cleanData,
      sendgrid: { isConfigured: () => true, sendOne: async (msg) => { sent.push(msg); } },
      raiseAdminAlert: async (...args) => { alerts.push(args); },
      stampSentToday: async () => { stamped = true; },
    });

    expect(res.sent).toBe(true);
    expect(res.subject).toMatch(/^Auto-Dispatch Audit \(2026-12-04\)/);
    expect(res.text).toContain('2026-12-26 12 PM → 2026-12-21 10 AM');
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('contact@wavespestcontrol.com');
    expect(alerts).toHaveLength(0);
    expect(stamped).toBe(true);
  });

  test('escalates subject to FIX: and raises a valid composed admin alert via raiseAdminAlert', async () => {
    const { composeAdminAlert } = require('../services/admin-alert-compose');
    const sent = [];
    const alerts = [];
    const raiseAdminAlert = async (category, spec, opts) => {
      const composedAlert = composeAdminAlert(spec);
      alerts.push({ category, spec, composedAlert, opts });
    };
    const failedData = {
      ...cleanData,
      run: { ...cleanData.run, status: 'completed_with_errors', total_failed: 1 },
      failures: [{
        first_name: 'Sample',
        last_name: 'CustomerB',
        city: 'ZoneEast',
        old_scheduled_date: '2026-12-18',
        new_scheduled_date: '2026-12-19',
        error_message: 'Synthetic apply error',
      }],
      proofreaderHolds: [{
        first_name: 'Sample',
        last_name: 'CustomerC',
        city: 'ZoneWest',
        old_scheduled_date: '2026-12-22',
        reason_code: 'PROOFREADER_HOLD',
        constraints_checked: { proofreader: { why: 'customer_rule' } },
      }],
    };

    const res = await nightlyAuditEmail.runAutoDispatchAuditEmail({
      nowDate: new Date('2026-12-04T09:25:00Z'),
      alreadySentToday: async () => false,
      loadData: async () => failedData,
      sendgrid: { isConfigured: () => true, sendOne: async (msg) => { sent.push(msg); } },
      raiseAdminAlert,
      stampSentToday: async () => {},
    });

    expect(res.sent).toBe(true);
    expect(res.subject).toMatch(/^FIX: Auto-Dispatch Audit \(2026-12-04\)/);
    expect(res.text).toContain('Proofreader held (rule)');
    expect(alerts).toHaveLength(1);
    expect(alerts[0].category).toBe('ops_digest');
    expect(alerts[0].composedAlert.headline).toBe('Schedule — Auto-dispatch found issues');
    expect(alerts[0].opts.dedupeKey).toBe('auto-dispatch-audit-issues:2026-12-04');
  });

  test('supersedes prior auto-dispatch-audit-issues bells on clean and issue runs, skipping supersede if raising today fails', async () => {
    const supersedeCalls = [];
    const failedData = {
      ...cleanData,
      run: { ...cleanData.run, status: 'completed_with_errors', total_failed: 1 },
      failures: [{
        first_name: 'Sample',
        last_name: 'CustomerB',
        city: 'ZoneEast',
        old_scheduled_date: '2026-12-18',
        new_scheduled_date: '2026-12-19',
        error_message: 'Synthetic apply error',
      }],
    };
    const common = {
      nowDate: new Date('2026-12-04T09:25:00Z'),
      alreadySentToday: async () => false,
      sendgrid: { isConfigured: () => true, sendOne: async () => {} },
      stampSentToday: async () => {},
      supersedePriorAlerts: async (_conn, todayEt, opts) => { supersedeCalls.push({ todayEt, ...opts }); },
    };

    // Issue run where raising today persists a row -> supersedes strictly earlier dates (keepToday: true)
    await nightlyAuditEmail.runAutoDispatchAuditEmail({ ...common, loadData: async () => failedData, raiseAdminAlert: async () => ({ id: 'alert-today' }) });
    // Clean run -> supersedes today and earlier dates (keepToday: false)
    await nightlyAuditEmail.runAutoDispatchAuditEmail({ ...common, loadData: async () => cleanData, raiseAdminAlert: async () => ({ id: 'unused' }) });
    // Issue run where raising today throws, resolves null, returns suppressed, or returns an already-closed row -> must NOT supersede
    await nightlyAuditEmail.runAutoDispatchAuditEmail({ ...common, loadData: async () => failedData, raiseAdminAlert: async () => { throw new Error('bell down'); } });
    await nightlyAuditEmail.runAutoDispatchAuditEmail({ ...common, loadData: async () => failedData, raiseAdminAlert: async () => null });
    await nightlyAuditEmail.runAutoDispatchAuditEmail({ ...common, loadData: async () => failedData, raiseAdminAlert: async () => ({ notification: { suppressed: true }, deduped: true }) });
    await nightlyAuditEmail.runAutoDispatchAuditEmail({ ...common, loadData: async () => failedData, raiseAdminAlert: async () => ({ notification: { id: 'closed-today', done_at: '2026-12-04T10:00:00Z' }, deduped: true }) });

    expect(supersedeCalls).toEqual([
      { todayEt: '2026-12-04', keepToday: true },
      { todayEt: '2026-12-04', keepToday: false },
    ]);

    // Direct SQL contract on supersedePriorAuditIssueBells: uses doneColumns + strict lexicographic date fence
    const calls = [];
    const fakeConn = (table) => {
      const q = {
        where: (...a) => { calls.push(['where', table, ...a]); return q; },
        whereRaw: (...a) => { calls.push(['whereRaw', ...a]); return q; },
        whereNull: (...a) => { calls.push(['whereNull', ...a]); return q; },
        orWhereRaw: (...a) => { calls.push(['orWhereRaw', ...a]); return q; },
        update: async (patch) => { calls.push(['update', patch]); return 2; },
      };
      return q;
    };
    fakeConn.raw = (sql, bindings) => ({ __raw: sql, bindings });
    const closed = await nightlyAuditEmail._private.supersedePriorAuditIssueBells(fakeConn, '2026-12-20', { keepToday: true });
    expect(closed).toBe(2);
    expect(calls.some(([op, sql, args]) => op === 'whereRaw' && String(sql).includes("COALESCE(metadata->>'dedupeKey', '') < ?") && args?.[0] === 'auto-dispatch-audit-issues:2026-12-20')).toBe(true);
    const updateCall = calls.find(([op]) => op === 'update');
    expect(updateCall[1]).toMatchObject({ done_by: 'auto-dispatch' });
  });

  test('deduplicates paired two-way-swap and two_stop_pair_clear savings and preserves estimate fallback', () => {
    const swapTotal = nightlyAuditEmail._private.sumNetDriveMinutes([
      { scheduled_service_id: 'a', constraints_checked: { two_way_swap: { partner_id: 'b', road_saving_minutes: null, net_saving_minutes: 18 } } },
      { scheduled_service_id: 'b', constraints_checked: { two_way_swap: { partner_id: 'a', road_saving_minutes: null, net_saving_minutes: 18 } } },
    ]);
    expect(swapTotal).toBe(18);
    const swapMeta = nightlyAuditEmail._private.driveSavedMinutes({
      scheduled_service_id: 'a',
      constraints_checked: { two_way_swap: { partner_id: 'b', road_saving_minutes: null, net_saving_minutes: 18 } },
    });
    expect(swapMeta.source).toBe('est');

    const pairClearTotal = nightlyAuditEmail._private.sumNetDriveMinutes([
      { scheduled_service_id: 'x', constraints_checked: { two_stop_pair_clear: { partner_service_id: 'y', pair_drive_saving_minutes: 31 } } },
      { scheduled_service_id: 'y', constraints_checked: { two_stop_pair_clear: { partner_service_id: 'x', pair_drive_saving_minutes: 31 } } },
    ]);
    expect(pairClearTotal).toBe(31);
    expect(nightlyAuditEmail._private.driveSavedMinutes({
      scheduled_service_id: 'x',
      constraints_checked: { two_stop_pair_clear: { partner_service_id: 'y', pair_drive_saving_minutes: 20, road_source: 'estimate' } },
    }).source).toBe('est');
    expect(nightlyAuditEmail._private.driveSavedMinutes({
      scheduled_service_id: 'x',
      constraints_checked: { two_stop_pair_clear: { partner_service_id: 'y', pair_drive_saving_minutes: 20, road_source: 'google' } },
    }).source).toBe('road');
  });

  test('does not suppress 2-hour overlapping jobs or >2 stops in the same hour as approved shared windows', () => {
    const savedGate = process.env.GATE_SHARED_ARRIVAL_WINDOWS;
    process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'true';
    try {
      const twoHourConflict = {
        scheduled_date: '2026-12-18',
        technician_id: 'tech-1',
        id_a: 's1', visit_id_a: null, status_a: 'confirmed', start_a: '09:00:00', end_a: '11:00:00', dur_a: 120, svc_a: 'Quarterly Pest Control Service', rpv_a: null, held_a: null,
        id_b: 's2', visit_id_b: null, status_b: 'confirmed', start_b: '09:00:00', end_b: '10:00:00', dur_b: 60, svc_b: 'Quarterly Pest Control Service', rpv_b: null, held_b: null,
      };
      expect(nightlyAuditEmail._private.isApprovedSharedOverlap(twoHourConflict)).toBe(false);

      const threeInHour = {
        scheduled_date: '2026-12-18',
        technician_id: 'tech-1',
        id_a: 's1', visit_id_a: null, status_a: 'confirmed', start_a: '09:00:00', end_a: '10:00:00', dur_a: 45, svc_a: 'Quarterly Pest Control Service', rpv_a: null, held_a: null,
        id_b: 's2', visit_id_b: null, status_b: 'confirmed', start_b: '09:00:00', end_b: '10:00:00', dur_b: 45, svc_b: 'Quarterly Pest Control Service', rpv_b: null, held_b: null,
      };
      const counts = new Map([['2026-12-18|tech-1|09:00', new Set(['s1', 's2', 's3'])]]);
      expect(nightlyAuditEmail._private.isApprovedSharedOverlap(threeInHour, counts)).toBe(false);
    } finally {
      if (savedGate === undefined) delete process.env.GATE_SHARED_ARRIVAL_WINDOWS;
      else process.env.GATE_SHARED_ARRIVAL_WINDOWS = savedGate;
    }
  });

  test('fails closed for non-internal email recipients', async () => {
    const sent = [];
    const res = await nightlyAuditEmail.runAutoDispatchAuditEmail({
      nowDate: new Date('2026-12-04T09:25:00Z'),
      to: 'external.user@example.com',
      alreadySentToday: async () => false,
      loadData: async () => cleanData,
      sendgrid: { isConfigured: () => true, sendOne: async (msg) => { sent.push(msg); } },
      raiseAdminAlert: async () => {},
      stampSentToday: async () => {},
    });

    expect(res.skipped).toBe('recipient');
    expect(sent).toHaveLength(0);
  });

  test('defers 4:40 AM chained tick if run is missing or hard-failed, then reports on 5:15 AM catch-up tick', async () => {
    const sent = [];
    const hardFailedData = { ...cleanData, run: { ...cleanData.run, status: 'failed' }, moves: [] };

    const early = await nightlyAuditEmail.runAutoDispatchAuditEmail({
      nowDate: new Date('2026-12-04T09:25:00Z'),
      isCatchUpTick: false,
      alreadySentToday: async () => false,
      loadData: async () => hardFailedData,
      sendgrid: { isConfigured: () => true, sendOne: async (msg) => { sent.push(msg); } },
      raiseAdminAlert: async () => {},
      stampSentToday: async () => {},
    });
    expect(early.skipped).toBe('waiting_for_catchup');
    expect(sent).toHaveLength(0);

    const late = await nightlyAuditEmail.runAutoDispatchAuditEmail({
      nowDate: new Date('2026-12-04T10:15:00Z'),
      isCatchUpTick: true,
      alreadySentToday: async () => false,
      loadData: async () => hardFailedData,
      sendgrid: { isConfigured: () => true, sendOne: async (msg) => { sent.push(msg); } },
      raiseAdminAlert: async () => {},
      stampSentToday: async () => {},
    });
    expect(late.sent).toBe(true);
    expect(late.subject).toMatch(/^FIX: Auto-Dispatch Audit/);
    expect(sent).toHaveLength(1);
  });

  test('split same-house query scopes to same property instead of flagging multi-property customers', async () => {
    const rawSqls = [];
    const fakeConn = (table) => {
      if (table === 'auto_dispatch_runs' || table === 'day_replan_plans' || table === 'job_health' || table === 'reschedule_log as rl') {
        const q = {
          join: () => q,
          leftJoin: () => q,
          whereIn: () => q,
          where: () => q,
          whereNotNull: () => q,
          whereRaw: () => q,
          select: async () => [],
          orderBy: async () => [],
        };
        return q;
      }
      throw new Error(`unexpected table ${table}`);
    };
    fakeConn.raw = async (sql) => {
      rawSqls.push(sql);
      return { rows: [] };
    };

    await nightlyAuditEmail._private.loadNightAuditData(fakeConn, new Date('2026-12-06T09:25:00Z'));
    const splitSql = rawSqls.find((s) => s.includes('a.customer_id = b.customer_id'));
    expect(splitSql).toBeTruthy();
    expect(splitSql).toMatch(/a\.property_id\s*=\s*b\.property_id/);
    // Intervening stop compares against BOTH endpoints a and b (property_id + coordinate fallback)
    expect(splitSql).toMatch(/mid\.property_id\s*<>\s*a\.property_id/);
    expect(splitSql).toMatch(/mid\.property_id\s*<>\s*b\.property_id/);
    expect(splitSql).toMatch(/ABS\(a\.lat::float\s*-\s*mid\.lat::float\)\s*>=\s*1e-5/);
    expect(splitSql).toMatch(/ABS\(b\.lat::float\s*-\s*mid\.lat::float\)\s*>=\s*1e-5/);
    const overlapSql = rawSqls.find((s) => s.includes('FROM scheduled_services s'));
    expect(overlapSql).toMatch(/s\.auto_dispatch_locked/);
    expect(overlapSql).toMatch(/s\.reservation_service_mix/);
  });

  test('renders rain moves and missing drive metrics without null-to-zero coercion', () => {
    expect(nightlyAuditEmail._private.driveSavedMinutes({ route_metrics_snapshot: {} })).toEqual({
      minutes: null, source: null, pairKey: null,
    });
    expect(nightlyAuditEmail._private.driveSavedMinutes({
      scheduled_service_id: 'a',
      constraints_checked: { two_way_swap: { partner_id: 'b', road_saving_minutes: null, net_saving_minutes: null } },
    })).toEqual({ minutes: null, source: null, pairKey: 'swap:a:b' });

    const composed = nightlyAuditEmail._private.composeNightlyAuditEmail({
      todayEt: '2026-12-07',
      run: { status: 'completed', total_evaluated: 109, total_skipped: 32, total_failed: 0 },
      moves: [
        {
          first_name: 'Sample', last_name: 'RainA', city: 'ZoneNorth',
          service_type: 'Every 6 Weeks Lawn Care Service',
          reason_code: 'RAIN_TERM_MOVED',
          old_scheduled_date: '2026-12-10', old_window_start: '11:00:00',
          new_scheduled_date: '2026-12-11', new_window_start: '08:00:00',
          route_metrics_snapshot: {},
          constraints_checked: { rain_term: { wet_date: '2026-12-10', dry_date: '2026-12-11' } },
        },
        {
          first_name: 'Sample', last_name: 'DriveB', city: 'ZoneNorth',
          service_type: 'Every 6 Weeks Lawn Care Service',
          reason_code: 'CHANGE_APPLIED',
          old_scheduled_date: '2027-01-06', old_window_start: '08:00:00',
          new_scheduled_date: '2027-01-04', new_window_start: '11:00:00',
          route_metrics_snapshot: { road: { saving_minutes: 52 } },
        },
        {
          first_name: 'Sample', last_name: 'UntimedC', city: 'ZoneEast',
          service_type: 'Every 6 Weeks Lawn Care Service',
          reason_code: 'CHANGE_APPLIED',
          old_scheduled_date: '2027-01-06', old_window_start: null,
          new_scheduled_date: '2027-01-06', new_window_start: '12:00:00',
          route_metrics_snapshot: { drive_saving_minutes: -1 },
        },
        {
          first_name: 'Sample', last_name: 'NoMetricD', city: 'ZoneWest',
          service_type: 'Quarterly Pest Control Service',
          reason_code: 'CHANGE_APPLIED',
          old_scheduled_date: '2027-01-05', old_window_start: '09:00:00',
          new_scheduled_date: '2027-01-05', new_window_start: '10:00:00',
          route_metrics_snapshot: {},
        },
      ],
      failures: [],
      proofreaderHolds: [],
      unexpectedSms: [],
      overlaps: [],
      splitVisits: [],
    });

    expect(composed.netMin).toBe(51);
    expect(composed.measuredMoveCount).toBe(2);
    expect(composed.subject).toContain('~51 min (~$43) saved (2/4 measured)');
    expect(composed.text).toContain('Net drive saved: ~51 min (~$43; 2/4 measured).');
    expect(composed.text).toContain('(rain move off wet 2026-12-10).');
    expect(composed.text).toContain('(saves 52 road min).');
    expect(composed.text).toContain('(untimed visit placed; adds 1 est min).');
    expect(composed.text).toContain('(no drive figure).');
    expect(composed.text).not.toContain('saves 0 est min');

    // Run with ONLY unmeasured rain moves reports unmeasured instead of fake ~0 min saved
    const unmeasuredOnly = nightlyAuditEmail._private.composeNightlyAuditEmail({
      todayEt: '2026-12-07',
      run: { status: 'completed', total_evaluated: 40, total_skipped: 5, total_failed: 0 },
      moves: [
        {
          first_name: 'Sample', last_name: 'RainOnly', city: 'ZoneNorth',
          service_type: 'Every 6 Weeks Lawn Care Service',
          reason_code: 'RAIN_TERM_MOVED',
          old_scheduled_date: '2026-12-10', old_window_start: '11:00:00',
          new_scheduled_date: '2026-12-11', new_window_start: '08:00:00',
          route_metrics_snapshot: {},
          constraints_checked: { rain_term: { wet_date: '2026-12-10', dry_date: '2026-12-11' } },
        },
      ],
      failures: [],
      proofreaderHolds: [],
      unexpectedSms: [],
      overlaps: [],
      splitVisits: [],
    });
    expect(unmeasuredOnly.measuredMoveCount).toBe(0);
    expect(unmeasuredOnly.subject).toBe('Auto-Dispatch Audit (2026-12-07) — 1 move, drive savings unmeasured');
    expect(unmeasuredOnly.text).toContain('Net drive saved: n/a (1 unmeasured).');
    expect(unmeasuredOnly.text).not.toContain('~0 min');

    // A measured two-way swap (2 moves) + 1 unmeasured rain move => 3 moves total, 2/3 measured, pair minutes summed once.
    const swapPlusRain = nightlyAuditEmail._private.composeNightlyAuditEmail({
      todayEt: '2026-12-07',
      run: { status: 'completed', total_evaluated: 50, total_skipped: 10, total_failed: 0 },
      moves: [
        {
          scheduled_service_id: 'swap-a', first_name: 'Swap', last_name: 'One', service_type: 'Pest',
          old_scheduled_date: '2026-12-10', old_window_start: '09:00:00',
          new_scheduled_date: '2026-12-11', new_window_start: '09:00:00',
          constraints_checked: { two_way_swap: { partner_id: 'swap-b', road_saving_minutes: 25 } },
        },
        {
          scheduled_service_id: 'swap-b', first_name: 'Swap', last_name: 'Two', service_type: 'Pest',
          old_scheduled_date: '2026-12-11', old_window_start: '09:00:00',
          new_scheduled_date: '2026-12-10', new_window_start: '09:00:00',
          constraints_checked: { two_way_swap: { partner_id: 'swap-a', road_saving_minutes: 25 } },
        },
        {
          scheduled_service_id: 'rain-c', reason_code: 'RAIN_TERM_MOVED',
          first_name: 'Rain', last_name: 'Three', service_type: 'Lawn',
          old_scheduled_date: '2026-12-10', old_window_start: '11:00:00',
          new_scheduled_date: '2026-12-12', new_window_start: '08:00:00',
          route_metrics_snapshot: {}, constraints_checked: { rain_term: { wet_date: '2026-12-10' } },
        },
      ],
      failures: [], proofreaderHolds: [], unexpectedSms: [], overlaps: [], splitVisits: [],
    });
    expect(swapPlusRain.netMin).toBe(25);
    expect(swapPlusRain.moveCount).toBe(3);
    expect(swapPlusRain.measuredMoveCount).toBe(2);
    expect(swapPlusRain.subject).toBe('Auto-Dispatch Audit (2026-12-07) — 3 moves, ~25 min (~$21) saved (2/3 measured)');
    expect(swapPlusRain.text).toContain('Net drive saved: ~25 min (~$21; 2/3 measured).');
  });

  test('apply.assertRainTermNoSameHousePartner blocks cross-tech same-house split under lock and fails closed', async () => {
    const { assertRainTermNoSameHousePartner } = require('../services/auto-dispatch/apply');
    const refuse = (id, why) => Object.assign(new Error(`${id}: ${why}`), { statusCode: 409, code: 'VISIT_AUTO_DISPATCH_CAPABILITY_GUARD' });
    let forShareCalls = 0;
    const makeTrx = (siblingRows, throwOnRead = false) => (table) => {
      if (throwOnRead) throw new Error('trx read failed');
      if (table === 'customers') {
        const c = { where: () => c, first: async () => ({ id: 'cust-1', latitude: 27.45, longitude: -82.40 }) };
        return c;
      }
      const q = {
        where: (arg) => {
          if (typeof arg === 'function') arg({ whereNull: () => ({ orWhereNotIn: () => {}, orWhere: () => {} }) });
          return q;
        },
        whereNot: () => q,
        whereNull: () => q,
        orderBy: () => q,
        forShare: () => {
          forShareCalls += 1;
          return q;
        },
        select: async () => siblingRows,
      };
      return q;
    };
    const row = {
      id: 'svc-1', customer_id: 'cust-1', property_id: 'prop-A', scheduled_date: '2026-12-10',
      technician_id: 'tech-1', lat: 27.45, lng: -82.40, status: 'pending',
    };
    const best = { date: '2026-12-11', start_time: '08:00', technician_id: 'tech-1' };

    // Cross-tech same-house sibling added before commit -> refused (409) under FOR SHARE lock
    await expect(assertRainTermNoSameHousePartner(
      makeTrx([{ id: 'svc-2', customer_id: 'cust-1', property_id: 'prop-A', technician_id: 'tech-2', status: 'confirmed', held_at: null, lat: 27.45, lng: -82.40 }]),
      row, best, { date: '2026-12-11' }, refuse,
    )).rejects.toMatchObject({ statusCode: 409, code: 'VISIT_AUTO_DISPATCH_CAPABILITY_GUARD' });
    expect(forShareCalls).toBe(1);

    // Multi-property customer at different property -> allowed
    await expect(assertRainTermNoSameHousePartner(
      makeTrx([{ id: 'svc-3', customer_id: 'cust-1', property_id: 'prop-B', technician_id: 'tech-2', status: 'confirmed', held_at: null, lat: 27.30, lng: -82.50 }]),
      row, best, { date: '2026-12-11' }, refuse,
    )).resolves.toBeUndefined();

    // Unreadable DB under lock -> fails closed (409 refusal)
    await expect(assertRainTermNoSameHousePartner(
      makeTrx([], true), row, best, { date: '2026-12-11' }, refuse,
    )).rejects.toMatchObject({ statusCode: 409, code: 'VISIT_AUTO_DISPATCH_CAPABILITY_GUARD' });
  });

  test('rain-term move spec enables lockSourceDate and opposing moves acquire occupancy locks in identical canonical date order', async () => {
    const { buildSingleMoveSpec } = require('../services/auto-dispatch/apply');
    const { acquireOccupancyLocks } = require('../services/scheduling/occupancy');
    const svc = {
      id: 'svc-rain-1', status: 'pending', scheduled_date: '2026-12-10',
      window_start: '11:00:00', window_end: '12:00:00', technician_id: 'tech-1',
    };
    const best = { date: '2026-12-11', start_time: '08:00', end_time: '09:00', technician_id: 'tech-1' };

    const rainSpec = buildSingleMoveSpec(svc, best, svc, { rainTermOutdoorCheck: true });
    const driveSpec = buildSingleMoveSpec(svc, best, svc, { rainTermOutdoorCheck: false });
    expect(rainSpec.options.lockSourceDate).toBe(true);
    expect(driveSpec.options.lockSourceDate).toBeUndefined();

    // Two opposing transactions (Dec 10 -> Dec 11 vs Dec 11 -> Dec 10) must acquire date
    // advisory locks in the exact same ascending order so they serialize without deadlocking.
    const recordOrder = async (dates) => {
      const order = [];
      const fakeTrx = {
        raw: async (_sql, bindings) => {
          order.push(bindings[1]);
          return { rows: [] };
        },
      };
      await acquireOccupancyLocks(fakeTrx, dates);
      return order;
    };
    const [txAOrder, txBOrder] = await Promise.all([
      recordOrder(['2026-12-10', '2026-12-11']),
      recordOrder(['2026-12-11', '2026-12-10']),
    ]);
    expect(txAOrder).toEqual(['occupancy:2026-12-10', 'occupancy:2026-12-11']);
    expect(txBOrder).toEqual(['occupancy:2026-12-10', 'occupancy:2026-12-11']);
  });

  test('aligns subject and body issue counts, demotes today/both-locked overlaps, and separates PROOFREADER_HOLD', async () => {
    const overlapToday = {
      scheduled_date: '2026-12-07', tech: 'TechA',
      cust_a: 'Sample One', start_a: '10:00:00', locked_a: false,
      cust_b: 'Sample Two', start_b: '10:00:00', locked_b: false,
    };
    const overlapBothLocked = {
      scheduled_date: '2026-12-12', tech: 'TechA',
      cust_a: 'Sample Three', start_a: '14:00:00', locked_a: true,
      cust_b: 'Sample Four', start_b: '14:00:00', locked_b: true,
    };
    const overlapFutureActionable = {
      scheduled_date: '2026-12-10', tech: 'TechA',
      cust_a: 'Sample Five', start_a: '09:00:00', locked_a: false,
      cust_b: 'Sample Six', start_b: '09:00:00', locked_b: true,
    };
    const ruleHold = {
      first_name: 'Sample', last_name: 'RuleHold', city: 'ZoneA',
      old_scheduled_date: '2026-12-10', reason_code: 'PROOFREADER_HOLD',
      constraints_checked: { proofreader: { why: 'quoted_statement' } },
    };
    const unsureHold = {
      first_name: 'Sample', last_name: 'UnsureHold', city: 'ZoneB',
      old_scheduled_date: '2026-12-11', reason_code: 'PROOFREADER_UNSURE',
      constraints_checked: { proofreader: { why: 'record_unreadable' } },
    };

    const composed = nightlyAuditEmail._private.composeNightlyAuditEmail({
      todayEt: '2026-12-07',
      run: { status: 'completed', total_evaluated: 50, total_skipped: 10, total_failed: 0 },
      moves: [],
      failures: [],
      proofreaderHolds: [ruleHold, unsureHold],
      unexpectedSms: [],
      overlaps: [overlapToday, overlapBothLocked, overlapFutureActionable],
      splitVisits: [],
    });

    expect(composed.issueCount).toBe(2);
    expect(composed.highCount).toBe(1);
    expect(composed.subject).toBe('FIX: Auto-Dispatch Audit (2026-12-07) — 2 issues, 0 moves');
    expect(composed.text).toContain('Bugs & Issues (2):');
    expect(composed.text).toContain('Today / Staff-Locked Overlaps — Needs Person (2):');
    expect(composed.text).toContain('(today — needs person)');
    expect(composed.text).toContain('(staff-locked — needs person)');
    expect(composed.text).toContain('Protected / Held by Proofreader (1):');
    expect(composed.text).toContain('Proofreader held (rule) Sample RuleHold');
    expect(composed.text).toContain('[LOW] Proofreader held (unsure) Sample UnsureHold');
    expect(composed.text).toContain('[HIGH] Same-tech overlap on 2026-12-10');

    // When only today/both-locked overlaps and PROOFREADER_HOLD exist: no FIX: subject and no admin alert
    const alerts = [];
    const quiet = await nightlyAuditEmail.runAutoDispatchAuditEmail({
      nowDate: new Date('2026-12-07T09:25:00Z'),
      alreadySentToday: async () => false,
      loadData: async () => ({
        todayEt: '2026-12-07',
        run: { status: 'completed', total_evaluated: 50, total_skipped: 10, total_failed: 0 },
        moves: [],
        failures: [],
        proofreaderHolds: [ruleHold],
        unexpectedSms: [],
        overlaps: [overlapToday, overlapBothLocked],
        splitVisits: [],
      }),
      sendgrid: { isConfigured: () => true, sendOne: async () => {} },
      raiseAdminAlert: async (...args) => { alerts.push(args); },
      stampSentToday: async () => {},
    });
    expect(quiet.issueCount).toBe(0);
    expect(quiet.highCount).toBe(0);
    expect(quiet.subject).not.toMatch(/^FIX:/);
    expect(alerts).toHaveLength(0);
  });

  test('exports top-level isApprovedSharedOverlap matching _private helper', () => {
    expect(typeof nightlyAuditEmail.isApprovedSharedOverlap).toBe('function');
    expect(nightlyAuditEmail.isApprovedSharedOverlap).toBe(nightlyAuditEmail._private.isApprovedSharedOverlap);
  });

  test('surfaces blocked rain moves by defect/capacity/benign groups with proper severity and dedupe', () => {
    const refusedLead4 = {
      scheduled_service_id: 'svc-r1',
      first_name: 'Sample',
      last_name: 'RainOne',
      city: 'ZoneEast',
      action: 'no_change',
      reason_code: 'ROUTE_ORDER_CHANGED',
      old_scheduled_date: '2026-12-15',
      new_scheduled_date: '2026-12-16',
      constraints_checked: { rain_term: { mode: 'true', lead_days: 4, apply_status: 'refused', wet_date: '2026-12-15' } },
    };
    const refusedLead4Second = {
      ...refusedLead4,
      scheduled_service_id: 'svc-r2',
      last_name: 'RainTwo',
    };
    const refusedLead3 = {
      ...refusedLead4,
      scheduled_service_id: 'svc-r3',
      last_name: 'RainLastNight',
      constraints_checked: { rain_term: { mode: 'true', lead_days: 3, apply_status: 'refused', wet_date: '2026-12-15' } },
    };
    const lastNightNoDryNullCode = {
      scheduled_service_id: 'svc-nodry',
      first_name: 'Sample',
      last_name: 'NoDryDay',
      city: 'ZoneNorth',
      action: 'no_change',
      reason_code: null,
      old_scheduled_date: '2026-12-15',
      new_scheduled_date: null,
      constraints_checked: { rain_term: { mode: 'true', lead_days: 3, reason: 'no_drier_date', current: { date: '2026-12-15' } } },
    };
    const shadowRow = {
      ...refusedLead3,
      scheduled_service_id: 'svc-shadow',
      constraints_checked: { rain_term: { mode: 'shadow', lead_days: 3, apply_status: 'refused' } },
    };
    const benignRow = {
      scheduled_service_id: 'svc-benign',
      first_name: 'Sample',
      last_name: 'Benign',
      action: 'no_change',
      reason_code: 'SUPERSEDED_DURING_RUN',
      old_scheduled_date: '2026-12-15',
      constraints_checked: { rain_term: { mode: 'true', lead_days: 4, apply_status: 'superseded' } },
    };
    const prefChangedRow = {
      scheduled_service_id: 'svc-pref-changed',
      first_name: 'Sample',
      last_name: 'PrefChanged',
      action: 'no_change',
      reason_code: 'SUPERSEDED_DURING_RUN',
      old_scheduled_date: '2026-12-15',
      constraints_checked: { rain_term: { mode: 'true', lead_days: 4, apply_status: 'preferences_changed' } },
    };

    // 1. Deduplication + shadow exclusion + already-moved exclusion + NULL reason_code preservation
    const movedRow = { scheduled_service_id: 'svc-moved', action: 'changed' };
    const stalePass1ForMoved = {
      scheduled_service_id: 'svc-moved',
      action: 'no_change',
      reason_code: null,
      constraints_checked: { rain_term: { mode: 'true', lead_days: 3, reason: 'no_drier_date' } },
    };
    const extracted = nightlyAuditEmail._private.extractRainBlocks(
      [stalePass1ForMoved, lastNightNoDryNullCode, refusedLead4, shadowRow, benignRow, prefChangedRow],
      [movedRow],
      [],
      [],
    );
    expect(extracted.map((r) => r.scheduled_service_id)).toEqual(['svc-nodry', 'svc-r1', 'svc-benign', 'svc-pref-changed']);

    // 2. Single lead-4 defect refusal = MEDIUM (no FIX: escalation); benign + preferences_changed stay out of Bugs & Issues
    const singleDefect = nightlyAuditEmail._private.composeNightlyAuditEmail({
      todayEt: '2026-12-10',
      run: { status: 'completed', total_evaluated: 50, total_skipped: 5, total_failed: 0 },
      moves: [],
      failures: [],
      proofreaderHolds: [],
      rainBlocks: [refusedLead4, lastNightNoDryNullCode, benignRow, prefChangedRow],
      unexpectedSms: [],
      overlaps: [],
      splitVisits: [],
    });
    expect(singleDefect.issueCount).toBe(2);
    expect(singleDefect.highCount).toBe(0);
    expect(singleDefect.subject).not.toMatch(/^FIX:/);
    expect(singleDefect.text).toContain('[MEDIUM] Rain move blocked for Sample RainOne');
    expect(singleDefect.text).toContain('[MEDIUM] Wet outdoor stop stayed on 2026-12-15 (final automatic rain check)');
    expect(singleDefect.text).toContain('Rain moves skipped (schedule changed / grouped / guard): 2.');

    // 3. Two defect refusals in one run -> HIGH (FIX: subject)
    const multiDefect = nightlyAuditEmail._private.composeNightlyAuditEmail({
      todayEt: '2026-12-10',
      run: { status: 'completed', total_evaluated: 50, total_skipped: 5, total_failed: 0 },
      moves: [],
      failures: [],
      proofreaderHolds: [],
      rainBlocks: [refusedLead4, refusedLead4Second],
      unexpectedSms: [],
      overlaps: [],
      splitVisits: [],
    });
    expect(multiDefect.highCount).toBe(2);
    expect(multiDefect.subject).toMatch(/^FIX:/);

    // 4. Single defect refusal on lead_days === 3 (last night before 72h lock) -> HIGH
    const lastNightDefect = nightlyAuditEmail._private.composeNightlyAuditEmail({
      todayEt: '2026-12-12',
      run: { status: 'completed', total_evaluated: 50, total_skipped: 5, total_failed: 0 },
      moves: [],
      failures: [],
      proofreaderHolds: [],
      rainBlocks: [refusedLead3],
      unexpectedSms: [],
      overlaps: [],
      splitVisits: [],
    });
    expect(lastNightDefect.highCount).toBe(1);
    expect(lastNightDefect.subject).toMatch(/^FIX:/);

    // 5. Five cap_held rows stay MEDIUM and NEVER escalate to HIGH
    const fiveCapHeld = Array.from({ length: 5 }, (_, i) => ({
      scheduled_service_id: `svc-cap-${i}`,
      first_name: 'Sample',
      last_name: `Cap${i}`,
      action: 'recommended',
      reason_code: 'MAX_CHANGES_REACHED',
      old_scheduled_date: '2026-12-15',
      constraints_checked: { rain_term: { mode: 'true', lead_days: 3, apply_status: 'cap_held', wet_date: '2026-12-15' } },
    }));
    const capReport = nightlyAuditEmail._private.composeNightlyAuditEmail({
      todayEt: '2026-12-12',
      run: { status: 'completed', total_evaluated: 50, total_skipped: 5, total_failed: 0 },
      moves: [],
      failures: [],
      proofreaderHolds: [],
      rainBlocks: fiveCapHeld,
      unexpectedSms: [],
      overlaps: [],
      splitVisits: [],
    });
    expect(capReport.issueCount).toBe(5);
    expect(capReport.highCount).toBe(0);
    expect(capReport.subject).not.toMatch(/^FIX:/);
  });

  test('loadNightAuditData queries live rain_term blocks for apply runs only and excludes dry_run rows', async () => {
    const rawClauses = [];
    const sampleAuditRows = [
      {
        auto_dispatch_run_id: 'run-1',
        scheduled_service_id: 'svc-live-refused',
        action: 'no_change',
        reason_code: 'ROUTE_ORDER_CHANGED',
        old_scheduled_date: '2026-12-15',
        new_scheduled_date: '2026-12-16',
        first_name: 'Sample',
        last_name: 'LoaderOne',
        city: 'ZoneEast',
        constraints_checked: { rain_term: { mode: 'true', lead_days: 3, apply_status: 'refused', wet_date: '2026-12-15' } },
      },
      {
        auto_dispatch_run_id: 'run-1',
        scheduled_service_id: 'svc-live-null',
        action: 'no_change',
        reason_code: null,
        old_scheduled_date: '2026-12-15',
        new_scheduled_date: null,
        first_name: 'Sample',
        last_name: 'LoaderTwo',
        city: 'ZoneNorth',
        constraints_checked: { rain_term: { mode: 'true', lead_days: 3, reason: 'no_drier_date', current: { date: '2026-12-15' } } },
      },
      {
        auto_dispatch_run_id: 'run-dry',
        scheduled_service_id: 'svc-dry-only',
        action: 'no_change',
        reason_code: null,
        old_scheduled_date: '2026-12-15',
        new_scheduled_date: null,
        first_name: 'Sample',
        last_name: 'DryRunStop',
        city: 'ZoneSouth',
        constraints_checked: { rain_term: { mode: 'true', lead_days: 3, reason: 'no_drier_date', current: { date: '2026-12-15' } } },
      },
    ];
    const makeConn = (runsList) => {
      const makeTable = (name) => {
        const chain = {
          leftJoin: () => chain,
          whereIn: () => chain,
          join: () => chain,
          whereNotNull: () => chain,
          where(arg) {
            if (typeof arg === 'function') arg.call(chain);
            return chain;
          },
          orWhere(arg) {
            if (typeof arg === 'function') arg.call(chain);
            return chain;
          },
          orWhereIn: () => chain,
          whereRaw(sql) {
            if (name === 'auto_dispatch_audit_logs as l') rawClauses.push(sql);
            return chain;
          },
          orderBy() {
            if (name === 'auto_dispatch_runs') return Promise.resolve(runsList);
            if (name === 'auto_dispatch_audit_logs as l') return Promise.resolve(sampleAuditRows);
            return chain;
          },
          select() {
            if (name === 'reschedule_log as rl' || name === 'day_replan_plans' || name === 'job_health') {
              return Promise.resolve([]);
            }
            return chain;
          },
        };
        return chain;
      };
      return Object.assign((tbl) => makeTable(tbl), {
        raw: jest.fn(async () => ({ rows: [] })),
      });
    };

    const data = await nightlyAuditEmail._private.loadNightAuditData(
      makeConn([
        { id: 'run-1', mode: 'apply', status: 'completed', started_at: '2026-12-12T09:10:00Z' },
        { id: 'run-dry', mode: 'dry_run', status: 'completed', started_at: '2026-12-12T09:05:00Z' },
      ]),
      new Date('2026-12-12T09:25:00Z'),
    );
    expect(rawClauses.some((s) => s.includes("rain_term'->>'mode' = 'true'") && s.includes('apply_status'))).toBe(true);
    expect(data.rainBlocks.map((r) => r.scheduled_service_id)).toEqual(['svc-live-refused', 'svc-live-null']);

    rawClauses.length = 0;
    const dryOnly = await nightlyAuditEmail._private.loadNightAuditData(
      makeConn([{ id: 'run-dry', mode: 'dry_run', status: 'completed', started_at: '2026-12-12T09:05:00Z' }]),
      new Date('2026-12-12T09:25:00Z'),
    );
    expect(rawClauses).toHaveLength(0);
    expect(dryOnly.rainBlocks).toEqual([]);
  });

  test('handles Pass-1 search_budget, PROOFREADER_NOT_ASKED, per-run defect counts, and catch-up refusals cleanly', () => {
    const pass1Budget = {
      auto_dispatch_run_id: 'run-1',
      scheduled_service_id: 'svc-p1-budget',
      first_name: 'Sample',
      last_name: 'BudgetPass1',
      action: 'no_change',
      reason_code: 'NO_SCORE_IMPROVEMENT',
      old_scheduled_date: '2026-12-15',
      constraints_checked: { rain_term: { mode: 'true', lead_days: 4, reason: 'search_budget' } },
    };
    const proofNotAsked = {
      auto_dispatch_run_id: 'run-1',
      scheduled_service_id: 'svc-not-asked',
      first_name: 'Sample',
      last_name: 'NotAsked',
      action: 'no_change',
      reason_code: 'PROOFREADER_NOT_ASKED',
      old_scheduled_date: '2026-12-15',
      constraints_checked: { rain_term: { mode: 'true', lead_days: 4, apply_status: 'proofreader_blocked', wet_date: '2026-12-15' } },
    };
    const earlierRunFail = { auto_dispatch_run_id: 'run-1', scheduled_service_id: 'svc-catchup', action: 'failed' };
    const laterCatchupRefusal = {
      auto_dispatch_run_id: 'run-2',
      scheduled_service_id: 'svc-catchup',
      first_name: 'Sample',
      last_name: 'CatchupRefused',
      action: 'no_change',
      reason_code: 'ROUTE_ORDER_CHANGED',
      old_scheduled_date: '2026-12-15',
      new_scheduled_date: '2026-12-16',
      constraints_checked: { rain_term: { mode: 'true', lead_days: 4, apply_status: 'refused', wet_date: '2026-12-15' } },
    };
    const run1SingleRefusal = {
      ...laterCatchupRefusal,
      auto_dispatch_run_id: 'run-1',
      scheduled_service_id: 'svc-run1-only',
      last_name: 'RunOneRefused',
    };

    const extracted = nightlyAuditEmail._private.extractRainBlocks(
      [pass1Budget, proofNotAsked, earlierRunFail, run1SingleRefusal, laterCatchupRefusal],
      [],
      [earlierRunFail],
      [],
      new Set(['run-1', 'run-2']),
    );
    expect(extracted.map((r) => r.scheduled_service_id)).toEqual([
      'svc-p1-budget', 'svc-not-asked', 'svc-run1-only', 'svc-catchup',
    ]);

    // 1 lead-4 refusal in run-1 + 1 lead-4 refusal in run-2 do NOT combine across runs into a 2-defect HIGH alert.
    const issues = nightlyAuditEmail._private.buildRainIssues(extracted);
    expect(issues).toHaveLength(4);
    expect(issues.every((i) => i.severity === 'medium')).toBe(true);
    expect(issues.some((i) => i.text.includes('nightly rain search budget reached'))).toBe(true);
    expect(issues.some((i) => i.text.includes('move check ran out of time or calls'))).toBe(true);

    // Commit-time SLOT_TAKEN (apply_status: 'refused') classifies as capacity (medium), not defect (high).
    const commitSlotTaken = {
      auto_dispatch_run_id: 'run-1',
      scheduled_service_id: 'svc-st',
      first_name: 'Sample',
      last_name: 'SlotTaken',
      action: 'no_change',
      reason_code: 'SLOT_TAKEN',
      old_scheduled_date: '2026-12-15',
      constraints_checked: { rain_term: { mode: 'true', lead_days: 3, apply_status: 'refused', wet_date: '2026-12-15' } },
    };
    expect(nightlyAuditEmail._private.classifyRainBlock(commitSlotTaken)).toBe('capacity');
    expect(nightlyAuditEmail._private.buildRainIssues([commitSlotTaken])[0].severity).toBe('medium');

    // Operator edit during proofreading (SUPERSEDED_DURING_RUN with apply_status: 'refused') is benign, not a defect.
    const supersededRefusal = {
      ...commitSlotTaken,
      scheduled_service_id: 'svc-sup',
      reason_code: 'SUPERSEDED_DURING_RUN',
      constraints_checked: { rain_term: { mode: 'true', lead_days: 3, apply_status: 'refused', wet_date: '2026-12-15' } },
    };
    expect(nightlyAuditEmail._private.classifyRainBlock(supersededRefusal)).toBe('benign');
    expect(nightlyAuditEmail._private.buildRainIssues([supersededRefusal])).toEqual([]);

    // A later catch-up block after an earlier move is preserved (only a same-run or later move clears it).
    const earlierMove = { auto_dispatch_run_id: 'run-1', scheduled_service_id: 'svc-reblocked', action: 'changed' };
    const laterBlock = { ...laterCatchupRefusal, auto_dispatch_run_id: 'run-2', scheduled_service_id: 'svc-reblocked' };
    expect(
      nightlyAuditEmail._private.extractRainBlocks([earlierMove, laterBlock], [earlierMove], [], [], new Set(['run-1', 'run-2'])).map((r) => r.scheduled_service_id),
    ).toEqual(['svc-reblocked']);
  });
});

describe('5. Day replan DB status, plain owner copy, unnetted savings, and combined #9383/#9325 regression', () => {
  const makeReplanConn = ({ plans = [], healthRows = [], svcRows = [], throwOnTable = null } = {}) => (table) => {
    const q = {
      where: () => q,
      leftJoin: () => q,
      whereIn: () => q,
      select: async () => {
        if (throwOnTable && table.startsWith(throwOnTable)) throw new Error(`${table} unreadable`);
        if (table === 'day_replan_plans') return plans;
        if (table === 'job_health') return healthRows;
        return svcRows;
      },
    };
    return q;
  };

  test('distinguishes ran (0 moves) from did_not_run, failed, interrupted, and N plans failed using DB state', async () => {
    const dayStart = new Date('2026-12-10T05:00:00Z');
    const dayEnd = new Date('2026-12-11T05:00:00Z');

    const ranZero = await nightlyAuditEmail._private.loadDayReplanAuditData(
      makeReplanConn({
        plans: [],
        healthRows: [{ last_started_at: '2026-12-10T09:40:00Z', last_success_at: '2026-12-10T09:41:00Z', last_status: 'success', last_error: null }],
      }),
      dayStart, dayEnd, '2026-12-10', 'apply',
    );
    expect(ranZero.status).toBe('ran');
    const ranEmail = nightlyAuditEmail._private.composeNightlyAuditEmail({
      todayEt: '2026-12-10',
      run: { status: 'completed', total_evaluated: 50, total_skipped: 50, total_failed: 0 },
      moves: [], failures: [], proofreaderHolds: [], unexpectedSms: [], overlaps: [], splitVisits: [],
      dayReplan: ranZero,
    });
    expect(ranEmail.highCount).toBe(0);
    expect(ranEmail.subject).not.toMatch(/^FIX:/);
    expect(ranEmail.text).toContain('Overnight route re-plan: ran.');
    expect(ranEmail.text).toContain('Visits moved overnight (0 customers):');
    expect(ranEmail.text).toContain('- No visits moved overnight.');

    const didNotRun = await nightlyAuditEmail._private.loadDayReplanAuditData(
      makeReplanConn({
        plans: [],
        healthRows: [{ last_started_at: '2026-12-09T09:40:00Z', last_success_at: '2026-12-09T09:41:00Z', last_status: 'success', last_error: null }],
      }),
      dayStart, dayEnd, '2026-12-10', 'apply',
    );
    expect(didNotRun.status).toBe('did_not_run');
    const missingEmail = nightlyAuditEmail._private.composeNightlyAuditEmail({
      todayEt: '2026-12-10',
      run: { status: 'completed', total_evaluated: 50, total_skipped: 50, total_failed: 0 },
      moves: [], failures: [], proofreaderHolds: [], unexpectedSms: [], overlaps: [], splitVisits: [],
      dayReplan: didNotRun,
    });
    expect(missingEmail.highCount).toBe(1);
    expect(missingEmail.subject).toMatch(/^FIX:/);
    expect(missingEmail.text).toContain('Overnight route re-plan: did not run.');
    expect(missingEmail.text).toContain('[HIGH] Overnight route re-plan did not run on 2026-12-10.');
    expect(missingEmail.text).not.toContain('- No visits moved overnight.');

    const plansFailed = await nightlyAuditEmail._private.loadDayReplanAuditData(
      makeReplanConn({
        plans: [{ id: 'p-fail', mode: 'apply', service_date: '2026-12-12', accepted: true, reason: 'accepted', saved_min: 14, changes: [], apply_status: 'failed' }],
        healthRows: [{ last_started_at: '2026-12-10T09:40:00Z', last_status: 'failed', last_error: 'day-replan run unhealthy: status=completed_with_errors failed=1' }],
      }),
      dayStart, dayEnd, '2026-12-10', 'apply',
    );
    expect(plansFailed.status).toBe('plans_failed');
    expect(plansFailed.failedPlanCount).toBe(2);
    expect(nightlyAuditEmail._private.formatDayReplanStatusLine(plansFailed)).toBe('Overnight route re-plan: 2 plans failed.');

    const failedLock = await nightlyAuditEmail._private.loadDayReplanAuditData(
      makeReplanConn({
        plans: [],
        healthRows: [{ last_started_at: '2026-12-10T09:40:00Z', last_status: 'failed', last_error: 'day-replan tick skipped (lease_held) - the run lock was held' }],
      }),
      dayStart, dayEnd, '2026-12-10', 'apply',
    );
    expect(failedLock.status).toBe('failed');
    const lockEmail = nightlyAuditEmail._private.composeNightlyAuditEmail({
      todayEt: '2026-12-10',
      run: { status: 'completed', total_evaluated: 50, total_skipped: 50, total_failed: 0 },
      moves: [], failures: [], proofreaderHolds: [], unexpectedSms: [], overlaps: [], splitVisits: [],
      dayReplan: failedLock,
    });
    expect(lockEmail.text).toContain('Overnight route re-plan: failed to run.');
    expect(lockEmail.text).toContain('[HIGH] Overnight route re-plan failed on 2026-12-10 (previous overnight job still running).');

    const interrupted = await nightlyAuditEmail._private.loadDayReplanAuditData(
      makeReplanConn({
        plans: [],
        healthRows: [{ last_started_at: '2026-12-10T09:40:00Z', last_status: 'deploy_interrupted', last_error: 'process exited mid-run' }],
      }),
      dayStart, dayEnd, '2026-12-10', 'apply',
    );
    expect(interrupted.status).toBe('interrupted');
    expect(nightlyAuditEmail._private.formatDayReplanStatusLine(interrupted)).toBe('Overnight route re-plan: interrupted by a server restart.');

    const offState = await nightlyAuditEmail._private.loadDayReplanAuditData(
      makeReplanConn({ plans: [], healthRows: [] }),
      dayStart, dayEnd, '2026-12-10', 'off',
    );
    expect(offState.status).toBe('off');
    const offEmail = nightlyAuditEmail._private.composeNightlyAuditEmail({
      todayEt: '2026-12-10',
      run: { status: 'completed', total_evaluated: 10, total_skipped: 10, total_failed: 0 },
      moves: [], failures: [], proofreaderHolds: [], unexpectedSms: [], overlaps: [], splitVisits: [],
      dayReplan: offState,
    });
    expect(offEmail.highCount).toBe(0);
    expect(offEmail.text).toContain('Overnight route re-plan: off.');
    expect(offEmail.text).not.toContain('Visits moved overnight');

    await expect(
      nightlyAuditEmail._private.loadDayReplanAuditData(
        makeReplanConn({ throwOnTable: 'day_replan_plans' }),
        dayStart, dayEnd, '2026-12-10', 'apply',
      ),
    ).rejects.toThrow('day_replan_plans unreadable');
  });

  test('renders plain owner copy with zero internal jargon, unnetted savings vs double-booking spend, overflow plans, and negative savings tolerance', async () => {
    const dayReplan = await nightlyAuditEmail._private.loadDayReplanAuditData(
      makeReplanConn({
        plans: [
          {
            id: 'p-save', mode: 'apply', service_date: '2026-12-11', accepted: true, reason: 'accepted',
            saved_min: '27.00', apply_status: 'applied',
            changes: [{ id: 's-alpha', from: '13:00', to: '11:00' }],
          },
          {
            id: 'p-overlap-applied', mode: 'apply', service_date: '2026-12-10', accepted: true, reason: 'overlap_cleared',
            saved_min: '-7.00', apply_status: 'applied',
            changes: [
              { id: 's-beta-1', from: '09:00', to: '10:00' },
              { id: 's-beta-2', from: '09:00', to: '10:00' },
            ],
          },
          {
            id: 'p-overlap-overflow', mode: 'apply', service_date: '2026-12-12', accepted: true, reason: 'overlap_cleared',
            saved_min: '-5.00', apply_status: 'skipped', apply_reason: 'overlap_cap_reached',
            changes: [{ id: 's-gamma', from: '09:00', to: '10:00' }],
          },
        ],
        healthRows: [{ last_started_at: '2026-12-10T09:40:00Z', last_success_at: '2026-12-10T09:41:00Z', last_status: 'success' }],
        svcRows: [
          { id: 's-alpha', customer_id: 'c-alpha', first_name: 'Sample', last_name: 'Alpha', city: 'Sarasota' },
          { id: 's-beta-1', customer_id: 'c-beta', first_name: 'Sample', last_name: 'Beta', city: 'Bradenton' },
          { id: 's-beta-2', customer_id: 'c-beta', first_name: 'Sample', last_name: 'Beta', city: 'Bradenton' },
          { id: 's-gamma', customer_id: 'c-gamma', first_name: 'Sample', last_name: 'Gamma', city: 'Parrish' },
        ],
      }),
      new Date('2026-12-10T05:00:00Z'),
      new Date('2026-12-11T05:00:00Z'),
      '2026-12-10',
      'apply',
    );

    const composed = nightlyAuditEmail._private.composeNightlyAuditEmail({
      todayEt: '2026-12-10',
      run: { status: 'completed', total_evaluated: 80, total_skipped: 79, total_failed: 0 },
      moves: [{
        scheduled_service_id: 'svc-neg',
        first_name: 'Sample', last_name: 'Delta', city: 'Venice',
        service_type: 'Quarterly Pest Control Service',
        old_scheduled_date: '2026-12-15', old_window_start: null,
        new_scheduled_date: '2026-12-15', new_window_start: '10:00:00',
        route_metrics_snapshot: { drive_saving_minutes: -5 },
      }],
      failures: [], proofreaderHolds: [], unexpectedSms: [], overlaps: [], splitVisits: [],
      dayReplan,
    });

    // Co-visit pair counted once -> 2 customers moved total, grouped cleanly per plan
    expect(composed.dayReplanCustomerCount).toBe(2);
    expect(composed.text).toContain('Visits moved overnight (2 customers):');
    expect(composed.html).toContain('<h3>Visits moved overnight (2 customers)</h3>');
    expect(composed.text).toContain('Fri Dec 11, Sample Alpha (Sarasota): 1 PM → 11 AM. Shorter route. Saved 27 min (est.).');
    expect(composed.text).toContain('Thu Dec 10, Sample Beta (Bradenton): 9 AM → 10 AM. Fixed a double-booking. Drive +7 min (est.).');
    // Unnetted separate savings vs double-booking spend lines
    expect(composed.text).toContain('Saved ~$23 (~27 min estimated) on 1 day.');
    expect(composed.text).toContain('Spent ~$6 (+7 min estimated) fixing 1 double-booking.');
    expect(composed.text).not.toContain('$17');
    // Overflow overlap plan surfaced clearly for PR 2B cap of 3/night
    expect(composed.text).toContain('Double-Booking Fixes Not Applied — Needs Person (1):');
    expect(composed.text).toContain('Sat Dec 12: Sample Gamma (Parrish) (9 AM → 10 AM) — nightly cap reached — not applied. Drive +5 min (est.).');
    expect(composed.html).toContain('<h3>Double-Booking Fixes Not Applied — Needs Person (1)</h3>');
    // Zero internal jargon in owner copy
    for (const jargon of ['Day Replan Applied', 'overlap_cleared', 'model-min', 'model min']) {
      expect(composed.text).not.toContain(jargon);
      expect(composed.html).not.toContain(jargon);
    }
    // Negative 4:10 AM savings total tolerated without ugly "~$-4" or "~-5 min saved"
    expect(composed.netMin).toBe(-5);
    expect(composed.subject).toContain('+5 min (~$4) added');
    expect(composed.text).toContain('Net drive added: +5 min (~$4).');
    expect(composed.text).not.toContain('~$-4');
    expect(composed.subject).not.toContain('~$-4');
  });

  test('combined regression: preserves #9383 rain blocks + #9325 bell:true + DB day-replan status/copy + fail-closed internal-only send', async () => {
    const { bellAllowed } = require('../services/notification-bell-policy');
    const sent = [];
    const alerts = [];
    const dayReplan = await nightlyAuditEmail._private.loadDayReplanAuditData(
      makeReplanConn({
        plans: [
          {
            id: 'p-zero', mode: 'apply', service_date: '2026-12-10', accepted: true, reason: 'overlap_cleared',
            saved_min: '0.00', apply_status: 'applied',
            changes: [{ id: 's-one', from: '09:00', to: '10:00' }],
          },
        ],
        healthRows: [{ last_started_at: '2026-12-10T09:40:00Z', last_success_at: '2026-12-10T09:41:00Z', last_status: 'success' }],
        svcRows: [{ id: 's-one', customer_id: 'c-one', first_name: 'Sample', last_name: 'OverlapFixed', city: 'Bradenton' }],
      }),
      new Date('2026-12-10T05:00:00Z'),
      new Date('2026-12-11T05:00:00Z'),
      '2026-12-10',
      'apply',
    );

    const combinedData = {
      todayEt: '2026-12-10',
      run: { status: 'completed', total_evaluated: 60, total_skipped: 58, total_failed: 0 },
      moves: [],
      failures: [],
      proofreaderHolds: [],
      rainBlocks: [
        {
          scheduled_service_id: 'svc-rain-high',
          first_name: 'Sample', last_name: 'RainBlocked', city: 'Parrish',
          action: 'no_change', reason_code: 'ROUTE_ORDER_CHANGED',
          old_scheduled_date: '2026-12-13', new_scheduled_date: '2026-12-14',
          constraints_checked: { rain_term: { mode: 'true', lead_days: 3, apply_status: 'refused', wet_date: '2026-12-13' } },
        },
        {
          scheduled_service_id: 'svc-rain-benign',
          first_name: 'Sample', last_name: 'RainSkipped', city: 'Bradenton',
          action: 'no_change', reason_code: 'SUPERSEDED_DURING_RUN',
          old_scheduled_date: '2026-12-13',
          constraints_checked: { rain_term: { mode: 'true', lead_days: 4, apply_status: 'superseded' } },
        },
      ],
      unexpectedSms: [],
      overlaps: [
        {
          scheduled_date: '2026-12-14', tech: 'TechOne',
          cust_a: 'Sample StillOpenA', start_a: '11:00:00', locked_a: false,
          cust_b: 'Sample StillOpenB', start_b: '11:00:00', locked_b: true,
        },
      ],
      splitVisits: [],
      dayReplan,
    };

    const res = await nightlyAuditEmail.runAutoDispatchAuditEmail({
      nowDate: new Date('2026-12-10T09:45:00Z'),
      alreadySentToday: async () => false,
      loadData: async () => combinedData,
      sendgrid: { isConfigured: () => true, sendOne: async (msg) => { sent.push(msg); } },
      raiseAdminAlert: async (category, card, opts) => { alerts.push({ category, card, opts }); },
      stampSentToday: async () => {},
    });

    expect(res.sent).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('contact@wavespestcontrol.com');
    // #9383 rain-block reporting intact
    expect(res.text).toContain('[HIGH] Rain move blocked for Sample RainBlocked');
    expect(res.text).toContain('Rain moves skipped (schedule changed / grouped / guard): 1.');
    // Remaining unresolved overlap still surfaced for a person
    expect(res.text).toContain('[HIGH] Same-tech overlap on 2026-12-14 (TechOne): Sample StillOpenA (11 AM) vs Sample StillOpenB (11 AM) (unresolved — needs person).');
    // New DB status + plain-English overnight moves intact
    expect(res.text).toContain('Overnight route re-plan: ran.');
    expect(res.text).toContain('Visits moved overnight (1 customer):');
    expect(res.text).toContain('Fixed 1 double-booking with $0 extra drive (+0 min estimated).');
    expect(res.text).toContain('Thu Dec 10, Sample OverlapFixed (Bradenton): 9 AM → 10 AM. Fixed a double-booking. Drive +0 min (est.).');
    // #9325 bell: true intact and passes real bellAllowed policy
    expect(alerts).toHaveLength(1);
    expect(alerts[0].opts.bell).toBe(true);
    expect(await bellAllowed({ category: alerts[0].category, options: alerts[0].opts })).toBe(true);

    // Fail-closed guard: never emails an external customer address
    const extSent = [];
    const blocked = await nightlyAuditEmail.runAutoDispatchAuditEmail({
      nowDate: new Date('2026-12-10T09:45:00Z'),
      to: 'customer@example.com',
      alreadySentToday: async () => false,
      loadData: async () => combinedData,
      sendgrid: { isConfigured: () => true, sendOne: async (msg) => { extSent.push(msg); } },
      raiseAdminAlert: async () => {},
      stampSentToday: async () => {},
    });
    expect(blocked.skipped).toBe('recipient');
    expect(extSent).toHaveLength(0);
  });

  test('uses persisted plan mode over current gate when GATE_DAY_REPLAN flips between 4:40 AM run and 5:15 AM catch-up', async () => {
    const dayStart = new Date('2026-12-10T05:00:00Z');
    const dayEnd = new Date('2026-12-11T05:00:00Z');

    // Gate flipped apply -> shadow after 4:40 AM applied a move: report must NOT claim "shadow only — no visits moved"
    const applyThenShadow = await nightlyAuditEmail._private.loadDayReplanAuditData(
      makeReplanConn({
        plans: [{
          id: 'p-1', mode: 'apply', service_date: '2026-12-11', accepted: true, reason: 'accepted',
          saved_min: '15.00', apply_status: 'applied',
          changes: [{ id: 's-1', from: '13:00', to: '11:00' }],
        }],
        healthRows: [{ last_started_at: '2026-12-10T09:40:00Z', last_success_at: '2026-12-10T09:41:00Z', last_status: 'success' }],
        svcRows: [{ id: 's-1', customer_id: 'c-1', first_name: 'Sample', last_name: 'FlippedGate', city: 'Bradenton' }],
      }),
      dayStart, dayEnd, '2026-12-10', 'shadow',
    );
    expect(applyThenShadow.mode).toBe('apply');
    expect(nightlyAuditEmail._private.formatDayReplanStatusLine(applyThenShadow)).toBe('Overnight route re-plan: ran.');

    // Gate flipped shadow -> apply after 4:40 AM ran in shadow: report accurately says shadow only
    const shadowThenApply = await nightlyAuditEmail._private.loadDayReplanAuditData(
      makeReplanConn({
        plans: [{
          id: 'p-2', mode: 'shadow', service_date: '2026-12-11', accepted: true, reason: 'accepted',
          saved_min: '15.00', apply_status: null, changes: [],
        }],
        healthRows: [{ last_started_at: '2026-12-10T09:40:00Z', last_success_at: '2026-12-10T09:41:00Z', last_status: 'success' }],
      }),
      dayStart, dayEnd, '2026-12-10', 'apply',
    );
    expect(shadowThenApply.mode).toBe('shadow');
    expect(nightlyAuditEmail._private.formatDayReplanStatusLine(shadowThenApply)).toBe('Overnight route re-plan: ran (shadow only — no visits moved).');
  });

  test('counts distinct service dates in impact summary when two technicians save drive time on the same calendar date', () => {
    const impact = nightlyAuditEmail._private.summarizeDayReplanImpact([
      { id: 'p-tech1', technician_id: 't1', service_date: '2026-12-11', reason: 'accepted', saved_min: 18 },
      { id: 'p-tech2', technician_id: 't2', service_date: '2026-12-11', reason: 'accepted', saved_min: 22 },
    ]);
    expect(impact.savedDays).toBe(1);
    expect(impact.savedMin).toBe(40);
    expect(impact.lines).toEqual(['Saved ~$34 (~40 min estimated) on 1 day.']);
  });
});
