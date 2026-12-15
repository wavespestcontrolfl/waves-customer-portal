'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const db = require('../models/db');
const { isEligibleForAutoDispatch, isRecurringFirstVisit } = require('../services/auto-dispatch/eligibility');
const { revalidatePlacement, makeMoveGuard } = require('../services/auto-dispatch/apply');
const { _internals: dayReplanInternals } = require('../services/day-replan');
const { _internals: dayReplanApplyInternals } = require('../services/day-replan/apply');
const toldVisits = require('../services/auto-dispatch/told-visits');
const { buildCustomerRecord } = require('../services/auto-dispatch/proofreader/record');
const nightlyAuditEmail = require('../services/auto-dispatch/nightly-audit-email');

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
      loadPromiseFacts: async () => new Map([['svc-ot', { level: 'none', start: null }]]),
      loadSignupEmailToldVisitIds: async () => new Set(['svc-ot']),
      isPersonPlacedVisit: async () => ({ placed: false }),
    };
    await expect(dayReplanApplyInternals.recheckVisit(trx, deps, {
      id: 'svc-ot', dateStr: '2026-12-19', toStart: 11 * 60,
    })).rejects.toMatchObject({ code: 'NOT_MOVABLE', why: 'time_told' });
  });
});

describe('3. Proofreader visibility of signup confirmation emails (record.js)', () => {
  function fakeRecordConn(tables) {
    return (table) => {
      const name = String(table).split(' ')[0];
      const chain = new Proxy({}, {
        get: (_t, prop) => {
          if (prop === 'then') return (res) => Promise.resolve(tables[name] || []).then(res);
          if (prop === 'first') return async () => (tables[name] || [])[0] || null;
          return () => chain;
        },
      });
      return chain;
    };
  }

  test('buildCustomerRecord includes delivered estimate.accepted_* appointment_line as a system email entry', async () => {
    const conn = fakeRecordConn({
      customers: [{ email: 'alex@example.test', crm_notes: null, internal_notes: null, follow_up_notes: null, access_notes: null }],
      scheduled_services: [{ id: 's1', recurring_parent_id: null, notes: null, internal_notes: null }],
      email_messages: [
        {
          subject_snapshot: "You're booked with Waves Pest Control",
          payload_snapshot: { appointment_line: 'Your first visit is scheduled for Wednesday, December 16 with a 4:00 PM–6:00 PM arrival window.' },
          sent_at: '2026-12-14T17:21:00.000Z',
        },
        {
          subject_snapshot: 'No slot email',
          payload_snapshot: { appointment_line: '' },
          sent_at: '2026-12-14T17:22:00.000Z',
        },
      ],
    });
    const rec = await buildCustomerRecord(conn, { customerId: 'cust-1', serviceId: 's1', asOf: NOW });
    const emailEntries = rec.entries.filter((e) => e.channel === 'email' && e.from === 'system');
    expect(emailEntries).toHaveLength(1);
    expect(emailEntries[0].text).toContain('Wednesday, December 16');
    expect(emailEntries[0].text).toContain('4:00 PM');
  });
});

describe('4. waves-lesson nightly audit check (nightly-audit-email.js)', () => {
  test('detectProtectedMoves flags recurring Visit 1 and signup-emailed root moves for both auto-dispatch and day-replan', async () => {
    const conn = () => {
      const chain = {};
      for (const m of ['join', 'where', 'whereIn', 'whereNull', 'whereNotNull', 'whereRaw']) chain[m] = () => chain;
      chain.select = async () => [{ visit_id: 'svc-onetime-emailed' }];
      return chain;
    };
    conn.raw = (sql) => sql;

    const autoFlagged = await nightlyAuditEmail._private.detectProtectedMoves(conn, [
      {
        scheduled_service_id: 'svc-v1',
        is_recurring: true,
        recurring_parent_id: null,
        source_estimate_id: 'est-v1',
        first_name: 'Jordan',
        last_name: 'Test',
        city: 'Parrish',
        old_scheduled_date: '2026-12-16',
        new_scheduled_date: '2026-12-22',
      },
      {
        scheduled_service_id: 'svc-onetime-emailed',
        is_recurring: false,
        recurring_parent_id: null,
        source_estimate_id: 'est-ot',
        first_name: 'Casey',
        last_name: 'Test',
        city: 'Venice',
        old_scheduled_date: '2026-12-18',
        new_scheduled_date: '2026-12-21',
      },
      {
        scheduled_service_id: 'svc-child',
        is_recurring: true,
        recurring_parent_id: 'svc-v1',
        source_estimate_id: 'est-v1',
        first_name: 'Jordan',
        last_name: 'Test',
        city: 'Parrish',
        old_scheduled_date: '2027-03-16',
        new_scheduled_date: '2027-03-17',
      },
    ], 'Auto-dispatch', NOW);

    expect(autoFlagged).toHaveLength(2);
    expect(autoFlagged[0]).toMatchObject({ source: 'Auto-dispatch', reason: 'recurring first visit', fromDate: '2026-12-16', toDate: '2026-12-22' });
    expect(autoFlagged[1]).toMatchObject({ source: 'Auto-dispatch', reason: 'visit with a delivered signup confirmation email' });

    const issues = nightlyAuditEmail._private.buildIssuesList({
      todayEt: '2026-12-15',
      run: { status: 'completed', total_failed: 0 },
      dayReplan: { status: 'ran', mode: 'apply' },
      protectedMoves: [
        ...autoFlagged,
        { source: 'Overnight route re-plan', customer: 'Taylor Test (Bradenton)', fromDate: '2026-12-19', toDate: '2026-12-19', reason: 'recurring first visit' },
      ],
      failures: [],
      unexpectedSms: [],
      overlaps: [],
      splitVisits: [],
      rainBlocks: [],
      proofreaderHolds: [],
    });
    expect(issues).toHaveLength(3);
    expect(issues.every((i) => i.severity === 'high')).toBe(true);
    expect(issues[0].text).toContain('Auto-dispatch moved a protected recurring first visit');
    expect(issues[1].text).toContain('delivered signup confirmation email');
    expect(issues[2].text).toContain('Overnight route re-plan moved a protected recurring first visit');
  });

  test('detectProtectedMoves evaluates each move against its own pre_move_at cutoff', async () => {
    const quotedLine = 'Your first visit is scheduled for Saturday, December 19 with a 3:00 PM–5:00 PM arrival window.';
    const conn = (table) => {
      const chain = {};
      for (const m of ['join', 'where', 'whereIn', 'whereNull', 'whereNotNull', 'whereRaw']) chain[m] = () => chain;
      chain.select = async () => {
        if (table === 'scheduled_services as sv') {
          return [
            { visit_id: 'svc-catchup', sent_at: '2026-12-15T09:30:00Z', date_exception_at: null, appointment_line: quotedLine },
            { visit_id: 'svc-earlier-moved', sent_at: '2026-12-14T17:00:00Z', date_exception_at: null, appointment_line: quotedLine },
          ];
        }
        if (table === 'reschedule_log as rl') {
          return [{ visit_id: 'svc-earlier-moved', created_at: '2026-12-15T09:20:00Z' }];
        }
        return [];
      };
      return chain;
    };
    conn.raw = (sql) => sql;

    const flagged = await nightlyAuditEmail._private.detectProtectedMoves(conn, [
      // Email sent at 09:30Z (between 09:10Z run 1 and 10:00Z catch-up run 2) protects the 10:00Z move.
      {
        scheduled_service_id: 'svc-catchup',
        is_recurring: false,
        recurring_parent_id: null,
        source_estimate_id: 'est-2',
        first_name: 'Morgan',
        last_name: 'Test',
        city: 'Parrish',
        old_scheduled_date: '2026-12-19',
        old_window_start: '15:00:00',
        new_scheduled_date: '2026-12-22',
        pre_move_at: '2026-12-15T10:00:00Z',
      },
      // Rescheduled at 09:20Z BEFORE the 10:00Z move -> superseded, must NOT false-alert.
      {
        scheduled_service_id: 'svc-earlier-moved',
        is_recurring: false,
        recurring_parent_id: null,
        source_estimate_id: 'est-3',
        first_name: 'Riley',
        last_name: 'Test',
        city: 'Venice',
        old_scheduled_date: '2026-12-19',
        old_window_start: '15:00:00',
        new_scheduled_date: '2026-12-23',
        pre_move_at: '2026-12-15T10:00:00Z',
      },
    ], 'Auto-dispatch', '2026-12-15T09:10:00Z');

    expect(flagged).toHaveLength(1);
    expect(flagged[0].customer).toContain('Morgan Test');
  });
});
