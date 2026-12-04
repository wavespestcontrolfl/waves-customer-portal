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

    const makeChain = (mode, state = {}) => {
      const chain = {
        where(arg) {
          if (arg && typeof arg === 'object' && arg.id) state.id = arg.id;
          return chain;
        },
        whereNotIn() { return chain; },
        whereNull() { return chain; },
        whereRaw(sql, bindings) {
          if (bindings && bindings.length) state.nextOrder = bindings[0];
          return chain;
        },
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
        first() {
          if (shouldThrow) return Promise.reject(new Error('db down'));
          return Promise.resolve(visit1Row);
        },
      };
    },
  });

  test('passes non-package visits through untouched', async () => {
    const res = await packageFollowupGuard.checkPackageFollowupGuard({
      id: 'v1', source_action: 'recurring', followup_source_service_id: null,
    }, mockConn(null));
    expect(res).toEqual({ skip: null, dateBounds: null, halfDayWindow: null });
  });

  test('skips package follow-up while Visit 1 is still pending', async () => {
    const res = await packageFollowupGuard.checkPackageFollowupGuard({
      id: 'v2',
      source_action: 'package_followup_auto',
      followup_source_service_id: 'v1',
      window_start: '07:00:00',
    }, mockConn({ id: 'v1', status: 'pending', scheduled_date: '2026-12-04', actual_end_time: null }));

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

  test('allows completed Visit 1 and clamps window to 10-21d + same half-day', async () => {
    const guard = await packageFollowupGuard.checkPackageFollowupGuard({
      id: 'v2',
      source_action: 'package_followup_auto',
      followup_source_service_id: 'v1',
      window_start: '07:00:00',
    }, mockConn({
      id: 'v1',
      status: 'completed',
      scheduled_date: '2026-12-04',
      actual_end_time: '2026-12-04T13:30:00Z',
    }));

    expect(guard.skip).toBeNull();
    expect(guard.dateBounds).toEqual({ minDate: '2026-12-14', maxDate: '2026-12-25' });
    expect(guard.halfDayWindow.key).toBe('morning');

    const { prefs, tierWindow } = packageFollowupGuard.applyPackageFollowupConstraints(
      guard,
      { preferred_time_window: null },
      { dateFrom: '2026-12-10', dateTo: '2026-12-28' },
    );
    expect(tierWindow).toEqual({ dateFrom: '2026-12-14', dateTo: '2026-12-25' });
    expect(prefs.preferred_time_window.startMin).toBe(7 * 60);
    expect(prefs.preferred_time_window.endMin).toBe(12 * 60);
  });

  test('preserves customer explicit preferred_time_window over half-day default', () => {
    const explicit = { key: 'late_morning', startMin: 10 * 60, endMin: 12 * 60 };
    const { prefs } = packageFollowupGuard.applyPackageFollowupConstraints(
      { dateBounds: { minDate: '2026-12-14', maxDate: '2026-12-25' }, halfDayWindow: packageFollowupGuard.halfDayWindowFor('14:00:00') },
      { preferred_time_window: explicit },
      null,
    );
    expect(prefs.preferred_time_window).toBe(explicit);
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

  test('ignores >24h terminal no_transcription call but keeps recent or pending calls fail-closed', async () => {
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
      },
      {
        direction: 'inbound',
        transcription: null,
        recording_sid: 'RE_RECENT_NO_TX',
        created_at: new Date('2026-12-04T05:00:00Z'),
        updated_at: new Date('2026-12-04T05:01:00Z'),
        call_outcome: 'completed',
        processing_status: 'no_transcription',
      },
      {
        direction: 'inbound',
        transcription: null,
        recording_sid: 'RE_OLD_PENDING',
        created_at: new Date('2026-11-01T15:00:00Z'),
        updated_at: new Date('2026-11-01T15:01:00Z'),
        call_outcome: 'completed',
        processing_status: 'pending',
      },
    ];

    await proofreaderRecord._internals.readCalls(makeCallConn(rows), { customerId: 'c1', asOf }, unread);
    expect(unread).toHaveLength(2);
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
      first_name: 'Allen',
      last_name: 'Adkins',
      city: 'Ellenton',
      service_type: 'Quarterly Pest Control Service',
      old_scheduled_date: '2026-12-26',
      old_window_start: '12:00:00',
      new_scheduled_date: '2026-12-21',
      new_window_start: '10:00:00',
      route_metrics_snapshot: { road: { saving_minutes: 35 } },
    }],
    failures: [],
    proofreaderHolds: [],
    unexpectedSms: [],
    overlaps: [],
    splitVisits: [],
  };

  test('sends clean daily email without raising an error bell', async () => {
    const sent = [];
    const alerts = [];
    let stamped = false;

    const res = await nightlyAuditEmail.runAutoDispatchAuditEmail({
      nowDate: new Date('2026-12-04T09:25:00Z'),
      alreadySentToday: async () => false,
      loadData: async () => cleanData,
      sendgrid: { isConfigured: () => true, sendOne: async (msg) => { sent.push(msg); } },
      notifyAdmin: async (a) => { alerts.push(a); },
      stampSentToday: async () => { stamped = true; },
    });

    expect(res.sent).toBe(true);
    expect(res.subject).toMatch(/^Auto-Dispatch Audit \(2026-12-04\)/);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('contact@wavespestcontrol.com');
    expect(alerts).toHaveLength(0);
    expect(stamped).toBe(true);
  });

  test('escalates subject to FIX: and raises admin alert when a move fails', async () => {
    const sent = [];
    const alerts = [];
    const failedData = {
      ...cleanData,
      run: { ...cleanData.run, status: 'completed_with_errors', total_failed: 1 },
      failures: [{
        first_name: 'John',
        last_name: 'Natoli',
        city: 'Lakewood Ranch',
        old_scheduled_date: '2026-12-18',
        new_scheduled_date: '2026-12-19',
        error_message: "Cannot read properties of undefined (reading 'length')",
      }],
    };

    const res = await nightlyAuditEmail.runAutoDispatchAuditEmail({
      nowDate: new Date('2026-12-04T09:25:00Z'),
      alreadySentToday: async () => false,
      loadData: async () => failedData,
      sendgrid: { isConfigured: () => true, sendOne: async (msg) => { sent.push(msg); } },
      notifyAdmin: async (a) => { alerts.push(a); },
      stampSentToday: async () => {},
    });

    expect(res.sent).toBe(true);
    expect(res.subject).toMatch(/^FIX: Auto-Dispatch Audit \(2026-12-04\)/);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].dedupeKey).toBe('auto-dispatch-audit-issues:2026-12-04');
  });

  test('fails closed for non-internal email recipients', async () => {
    const sent = [];
    const res = await nightlyAuditEmail.runAutoDispatchAuditEmail({
      nowDate: new Date('2026-12-04T09:25:00Z'),
      to: 'random.customer@gmail.com',
      alreadySentToday: async () => false,
      loadData: async () => cleanData,
      sendgrid: { isConfigured: () => true, sendOne: async (msg) => { sent.push(msg); } },
      notifyAdmin: async () => {},
      stampSentToday: async () => {},
    });

    expect(res.skipped).toBe('recipient');
    expect(sent).toHaveLength(0);
  });

  test('defers 4:25 AM tick if run is missing/running, then reports missed run on 5:15 AM catch-up tick', async () => {
    const sent = [];
    const missingData = { ...cleanData, run: null, moves: [] };

    const early = await nightlyAuditEmail.runAutoDispatchAuditEmail({
      nowDate: new Date('2026-12-04T09:25:00Z'),
      isCatchUpTick: false,
      alreadySentToday: async () => false,
      loadData: async () => missingData,
      sendgrid: { isConfigured: () => true, sendOne: async (msg) => { sent.push(msg); } },
      notifyAdmin: async () => {},
      stampSentToday: async () => {},
    });
    expect(early.skipped).toBe('waiting_for_catchup');
    expect(sent).toHaveLength(0);

    const late = await nightlyAuditEmail.runAutoDispatchAuditEmail({
      nowDate: new Date('2026-12-04T10:15:00Z'),
      isCatchUpTick: true,
      alreadySentToday: async () => false,
      loadData: async () => missingData,
      sendgrid: { isConfigured: () => true, sendOne: async (msg) => { sent.push(msg); } },
      notifyAdmin: async () => {},
      stampSentToday: async () => {},
    });
    expect(late.sent).toBe(true);
    expect(late.subject).toMatch(/^FIX: Auto-Dispatch Audit/);
    expect(sent).toHaveLength(1);
  });
});
