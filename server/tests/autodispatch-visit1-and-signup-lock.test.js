'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const db = require('../models/db');
const { isEligibleForAutoDispatch, isRecurringFirstVisit } = require('../services/auto-dispatch/eligibility');
const { revalidatePlacement, makeMoveGuard } = require('../services/auto-dispatch/apply');
const { _internals: dayReplanInternals } = require('../services/day-replan');
const { _internals: dayReplanApplyInternals } = require('../services/day-replan/apply');
const toldVisits = require('../services/auto-dispatch/told-visits');

const NOW = new Date('2026-12-15T09:10:00Z');

describe('1. Recurring first-visit lock (owner 2026-12-15)', () => {
  const baseService = {
    id: 'svc-v1',
    customer_id: 'cust-1',
    is_recurring: true,
    recurring_parent_id: null,
    status: 'confirmed',
    scheduled_date: '2026-12-28',
    window_start: '16:00:00',
    window_end: '17:00:00',
    technician_id: 'tech-1',
    auto_dispatch_locked: false,
    auto_dispatch_excluded: false,
    customer_active: true,
    lat: 27.45,
    lng: -82.42,
  };

  test('isRecurringFirstVisit distinguishes Visit 1 from Visit 2+ and one-time visits', () => {
    expect(isRecurringFirstVisit({ is_recurring: true, recurring_parent_id: null })).toBe(true);
    expect(isRecurringFirstVisit({ is_recurring: true, recurring_parent_id: undefined })).toBe(true);
    expect(isRecurringFirstVisit({ is_recurring: true, recurring_parent_id: 'parent-1' })).toBe(false);
    expect(isRecurringFirstVisit({ is_recurring: false, recurring_parent_id: null })).toBe(false);
    expect(isRecurringFirstVisit({ is_recurring: null, recurring_parent_id: null })).toBe(false);
    expect(isRecurringFirstVisit(null)).toBe(false);
  });

  test('isEligibleForAutoDispatch denies recurring Visit 1 under legacy and flex-tier contexts', () => {
    const legacy = isEligibleForAutoDispatch(baseService, { today: '2026-12-15', lockBoundary: '2026-12-20' });
    const flex = isEligibleForAutoDispatch(baseService, { today: '2026-12-15', flexTier: { enabled: true } });
    expect(legacy).toMatchObject({ eligible: false, reason_code: 'RECURRING_FIRST_VISIT' });
    expect(flex).toMatchObject({ eligible: false, reason_code: 'RECURRING_FIRST_VISIT' });

    const child = isEligibleForAutoDispatch({ ...baseService, recurring_parent_id: 'parent-1' }, { today: '2026-12-15', flexTier: { enabled: true } });
    expect(child).toMatchObject({ eligible: true });
  });

  test('revalidatePlacement rejects a recurring Visit 1 even if scored earlier', async () => {
    const qb = {
      where: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue({ ...baseService }),
    };
    db.mockImplementationOnce(() => qb);
    const res = await revalidatePlacement(baseService);
    expect(res).toMatchObject({ ok: false, code: 'STALE_PLACEMENT' });
    expect(res.reason).toMatch(/first visit/i);
    expect(qb.first.mock.calls[0]).toEqual(expect.arrayContaining(['is_recurring', 'recurring_parent_id']));
  });

  test('makeMoveGuard refuses a row concurrently converted into a recurring Visit 1 inside the transaction', async () => {
    const guard = makeMoveGuard({
      service: { ...baseService, is_recurring: false, recurring_parent_id: null },
      best: { date: '2026-12-29', start_time: '10:00', end_time: '11:00' },
      config: {},
    });
    await expect(guard({
      trx: {},
      service: { ...baseService, is_recurring: true, recurring_parent_id: null },
      destination: { date: '2026-12-29', windowStart: '10:00' },
    })).rejects.toMatchObject({ statusCode: 409, code: 'VISIT_AUTO_DISPATCH_CAPABILITY_GUARD' });
  });

  test('day-replan fixedReason locks recurring Visit 1 across unifiedNightLocks, dayTold, and quick make-room context', () => {
    const ctx = {
      dateStr: '2026-12-19',
      now: NOW,
      visitCounts: new Map(),
      customerCounts: new Map(),
      sent24: new Set(),
      toldLock: true,
      unifiedNightLocks: true,
      dayTold: new Set([baseService.id]),
      told: new Set(),
      personPlaced: new Set(),
      toldStart: new Map([[baseService.id, 16 * 60]]),
      toldCap: new Map([[baseService.id, 16 * 60]]),
    };
    expect(dayReplanInternals.fixedReason(baseService, ctx)).toBe('recurring_first_visit');
    // Quick context (booking-make-room first pass, toldLock: false) also locks Visit 1.
    expect(dayReplanInternals.fixedReason(baseService, { ...ctx, toldLock: false })).toBe('recurring_first_visit');
    // Recurring child stays movable under the same unified context.
    expect(dayReplanInternals.fixedReason({ ...baseService, recurring_parent_id: 'parent-1' }, ctx)).toBeNull();
  });
});

describe('2. Signup confirmation email told-lock (auto-dispatch & day-replan only)', () => {
  function fakeToldConn({ members = [], signupRows = [], messages = [], failSignup = false } = {}) {
    const sqlLog = [];
    const conn = (table) => {
      const filters = [];
      const chain = {};
      for (const m of ['join', 'leftJoin', 'whereRaw', 'whereBetween', 'whereNull', 'whereNotNull', 'where', 'distinct', 'orWhere']) {
        chain[m] = (...args) => {
          if (table === 'scheduled_services as sv') sqlLog.push([m, ...args]);
          if (m === 'join' && typeof args[1] === 'function') args[1].call({ on: (expr) => sqlLog.push(['join.on', expr]) });
          return chain;
        };
      }
      chain.whereIn = (col, vals) => {
        filters.push([col, (Array.isArray(vals) ? vals : []).map(String)]);
        if (table === 'scheduled_services as sv') sqlLog.push(['whereIn', col, vals]);
        return chain;
      };
      chain.select = async () => {
        if (table === 'scheduled_services as sv') {
          if (failSignup) throw new Error('signup email table down');
          return signupRows.filter((r) => filters.every(([col, vals]) => (col === 'sv.id' ? vals.includes(String(r.visit_id)) : true)));
        }
        if (table === 'scheduled_services') {
          return members.filter((r) => filters.every(([col, vals]) => r[col] != null && vals.includes(String(r[col]))));
        }
        if (table === 'messaging_audit_log as a') return messages;
        return [];
      };
      return chain;
    };
    conn.raw = (sql, bindings) => ({ sql, bindings });
    conn.isTransaction = true;
    conn.sqlLog = sqlLog;
    return conn;
  }

  test('loadToldVisitIds locks an unmoved root/one-time visit with a delivered signup confirmation email', async () => {
    const conn = fakeToldConn({
      members: [{ id: 'svc-root', visit_id: null, status: 'confirmed', scheduled_date: '2026-12-19' }],
      signupRows: [{ visit_id: 'svc-root', sent_at: '2026-12-14T17:21:00Z' }],
    });
    const told = await toldVisits.loadToldVisitIds(conn, ['svc-root', 'svc-other'], NOW);
    expect([...told]).toEqual(['svc-root']);

    // Verify SQL enforces text comparison (no UUID cast on split_part), root-only scope, non-empty appointment_line, and placementSql supersession.
    const rawSql = conn.sqlLog.map((entry) => JSON.stringify(entry)).join('\n');
    expect(rawSql).toContain("split_part(em.idempotency_key, ':', 2) = sv.source_estimate_id::text");
    expect(rawSql).toContain('sv.recurring_parent_id');
    expect(rawSql).toContain("em.payload_snapshot->>'appointment_line'");
    expect(rawSql).toContain('NOT EXISTS');
    expect(rawSql).toContain('reschedule_log');
    expect(rawSql).toContain("split_part(COALESCE(rl.original_window, ''), '-', 1)");
  });

  test('signupEmailMatchesVisitSlot locks only the quoted slot and unlocks unquoted multi-service siblings or direct admin moves', async () => {
    const quotedLine = 'Your first visit is scheduled for Saturday, December 19 with a 3:00 PM–5:00 PM arrival window.';
    expect(toldVisits.signupEmailMatchesVisitSlot(quotedLine, '2026-12-19', '15:00:00')).toBe(true);
    // Different date (e.g. second root service on multi-service estimate or direct admin move): not locked.
    expect(toldVisits.signupEmailMatchesVisitSlot(quotedLine, '2026-12-21', '15:00:00')).toBe(false);
    // Different start hour (direct admin re-time without reschedule_log): not locked.
    expect(toldVisits.signupEmailMatchesVisitSlot(quotedLine, '2026-12-19', '10:00:00')).toBe(false);

    const conn = fakeToldConn({
      members: [
        { id: 'svc-quoted', visit_id: null, status: 'confirmed', scheduled_date: '2026-12-19' },
        { id: 'svc-sibling', visit_id: null, status: 'confirmed', scheduled_date: '2026-12-21' },
      ],
      signupRows: [
        { visit_id: 'svc-quoted', scheduled_date: '2026-12-19', window_start: '15:00:00', sent_at: '2026-12-14T17:21:00Z', appointment_line: quotedLine },
        { visit_id: 'svc-sibling', scheduled_date: '2026-12-21', window_start: '09:00:00', sent_at: '2026-12-14T17:21:00Z', appointment_line: quotedLine },
      ],
    });
    const told = await toldVisits.loadToldVisitIds(conn, ['svc-quoted', 'svc-sibling'], NOW);
    expect([...told]).toEqual(['svc-quoted']);
  });

  test('loadToldVisitIds unlocks when a newer withdrawn pick hand-off text supersedes the signup email', async () => {
    const conn = fakeToldConn({
      members: [{ id: 'svc-root', visit_id: null, status: 'confirmed', scheduled_date: '2026-12-19' }],
      signupRows: [{ visit_id: 'svc-root', sent_at: '2026-12-14T17:21:00Z' }],
      messages: [{
        id: 'm1',
        appointment_id: 'svc-root',
        purpose: 'appointment',
        sent_at: '2026-12-15T01:00:00Z',
        metadata: { original_message_type: 'rain_out_customer_pick_v1' },
      }],
    });
    const told = await toldVisits.loadToldVisitIds(conn, ['svc-root'], NOW);
    expect([...told]).toEqual([]);
  });

  test('loadToldVisitIds propagates signup email lock across a grouped stop', async () => {
    const conn = fakeToldConn({
      members: [
        { id: 'svc-a', visit_id: 'stop-1', status: 'confirmed', scheduled_date: '2026-12-19' },
        { id: 'svc-b', visit_id: 'stop-1', status: 'confirmed', scheduled_date: '2026-12-19' },
      ],
      signupRows: [{ visit_id: 'svc-a', sent_at: '2026-12-14T17:21:00Z' }],
    });
    const told = await toldVisits.loadToldVisitIds(conn, ['svc-b'], NOW);
    expect([...told]).toEqual(['svc-b']);
  });

  test('loadToldVisitIds throws (fails closed upstream) when the signup email query fails', async () => {
    const conn = fakeToldConn({ failSignup: true });
    await expect(toldVisits.loadToldVisitIds(conn, ['svc-root'], NOW)).rejects.toThrow('signup email table down');
  });

  test('day-replan apply recheckVisit blocks a one-time visit locked by a delivered signup confirmation email', async () => {
    const row = {
      id: 'svc-ot',
      status: 'confirmed',
      technician_id: 'tech-1',
      window_start: '10:00:00',
      window_end: '11:00:00',
      customer_id: 'cust-1',
      property_id: null,
      visit_id: null,
      reservation_expires_at: null,
      auto_dispatch_locked: false,
      auto_dispatch_excluded: false,
      estimated_duration_minutes: 60,
      customer_confirmed: false,
      is_recurring: false,
      recurring_parent_id: null,
      scheduled_date: '2026-12-19',
      held_at: null,
    };
    const trx = (table) => {
      const chain = {};
      for (const m of ['where', 'whereNot', 'whereNotIn', 'whereRaw', 'whereNull']) chain[m] = () => chain;
      chain.first = async () => (table === 'scheduled_services' ? row : null);
      chain.select = async () => [];
      return chain;
    };
    const deps = {
      now: () => NOW,
      excludedStatuses: ['cancelled', 'completed', 'skipped', 'rescheduled', 'no_show'],
      fixedReason: dayReplanInternals.fixedReason,
      toldFactsOf: dayReplanInternals.toldFactsOf,
      loadReminder24hSent: async () => new Set(),
      loadManualSmsTimePromiseIds: async () => new Set(),
      loadProofreaderHoldIds: async () => new Set(),
      loadPromiseFacts: async () => new Map([['svc-ot', { level: 'none', start: null }]]),
      loadSignupEmailToldVisitIds: async () => new Set(['svc-ot']),
      isPersonPlacedVisit: async () => ({ placed: false }),
    };
    await expect(dayReplanApplyInternals.recheckVisit(trx, deps, {
      id: 'svc-ot', dateStr: '2026-12-19', toStart: 11 * 60,
    })).rejects.toMatchObject({ code: 'NOT_MOVABLE', why: 'time_told' });
  });
});

describe('3. Signup email bounce-recovery, in-flight race, and sibling withdrawal isolation', () => {
  test('resolveSignupEmailEffectiveMs handles bounce-recovery deliveries, active in-flight queued sends, and rejects stale abandoned queued rows', () => {
    const { resolveSignupEmailEffectiveMs, QUEUED_IN_FLIGHT_MS } = require('../services/auto-dispatch/told-visits');
    const now = new Date('2026-12-15T09:10:00.000Z');
    // Bounced original + delivered bounce-recovery resend -> resolves to recovery_sent_at.
    const recoveredMs = resolveSignupEmailEffectiveMs({
      status: 'bounced',
      sent_at: '2026-12-14T17:00:00.000Z',
      recovery_status: 'delivered',
      recovery_sent_at: '2026-12-14T18:30:00.000Z',
    }, now);
    expect(recoveredMs).toBe(new Date('2026-12-14T18:30:00.000Z').getTime());
    // Delivered via webhook with delivered_at populated while sent_at is null -> still locks.
    const deliveredFallbackMs = resolveSignupEmailEffectiveMs({
      status: 'delivered',
      sent_at: null,
      delivered_at: '2026-12-14T18:45:00.000Z',
    }, now);
    expect(deliveredFallbackMs).toBe(new Date('2026-12-14T18:45:00.000Z').getTime());
    // Active in-flight queued send (30s old) -> held conservatively.
    const inFlightMs = resolveSignupEmailEffectiveMs({
      status: 'queued',
      queued_at: new Date(now.getTime() - 30 * 1000).toISOString(),
    }, now);
    expect(inFlightMs).toBe(now.getTime() - 30 * 1000);
    // Abandoned queued row older than QUEUED_IN_FLIGHT_MS -> does not lock forever.
    const staleQueuedMs = resolveSignupEmailEffectiveMs({
      status: 'queued',
      queued_at: new Date(now.getTime() - QUEUED_IN_FLIGHT_MS - 5000).toISOString(),
    }, now);
    expect(Number.isNaN(staleQueuedMs)).toBe(true);
  });

  test('loadToldVisitIds scopes withdrawal supersession per visit_id so a sibling withdrawal never clears another visit signup lock', async () => {
    const detector = require('../services/no-show-detector');
    const { loadToldVisitIds } = require('../services/auto-dispatch/told-visits');
    const spyEvents = jest.spyOn(detector, 'loadPromiseEvents').mockResolvedValue([
      // Sibling svc-child joined the stop and had a newer withdrawal AFTER svc-root's signup email.
      { visit_id: 'svc-child', communicated_at: '2026-12-15T08:00:00.000Z', start_at: null, withdrawn: true, level: 'none' },
    ]);
    const spyLatest = jest.spyOn(detector, 'latestPromises').mockReturnValue(new Map([
      ['svc-child', { visit_id: 'svc-child', communicated_at: '2026-12-15T08:00:00.000Z', start_at: null, withdrawn: true, level: 'none' }],
    ]));
    const spyByVisit = jest.spyOn(detector, 'byVisit').mockReturnValue(new Map([
      ['svc-child', [{ visit_id: 'svc-child', communicated_at: '2026-12-15T08:00:00.000Z', start_at: null, withdrawn: true, level: 'none' }]],
    ]));
    const spyStop = jest.spyOn(detector, 'stopPromise').mockImplementation((_stop, _ev, _now, opts) => {
      const w = { visit_id: 'svc-child', communicated_at: '2026-12-15T08:00:00.000Z', start_at: null, withdrawn: true };
      if (opts?.onCandidates) opts.onCandidates([w]);
      return w;
    });
    try {
      const conn = (table) => {
        const chain = {};
        for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNull', 'whereNotNull', 'whereRaw']) chain[m] = () => chain;
        chain.select = async () => {
          if (table === 'scheduled_services') {
            return [
              { id: 'svc-root', visit_id: 'grp-1', scheduled_date: '2026-12-19', status: 'pending' },
              { id: 'svc-child', visit_id: 'grp-1', scheduled_date: '2026-12-19', status: 'pending' },
            ];
          }
          if (table === 'scheduled_services as sv') {
            return [{
              visit_id: 'svc-root',
              scheduled_date: '2026-12-19',
              window_start: '15:00:00',
              status: 'delivered',
              sent_at: '2026-12-14T17:00:00.000Z',
              appointment_line: 'Your first visit is scheduled for Saturday, December 19 with a 3:00 PM–5:00 PM arrival window.',
            }];
          }
          return [];
        };
        return chain;
      };
      conn.raw = (sql) => sql;
      const told = await loadToldVisitIds(conn, ['svc-root', 'svc-child'], NOW);
      expect(told.has('svc-root')).toBe(true);
      expect(told.has('svc-child')).toBe(true);
    } finally {
      spyEvents.mockRestore();
      spyLatest.mockRestore();
      spyByVisit.mockRestore();
      spyStop.mockRestore();
    }
  });
});
