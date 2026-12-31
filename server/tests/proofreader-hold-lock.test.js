'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../utils/customer-comms-lock', () => ({
  tryLockCustomerComms: jest.fn(async () => true),
}));
jest.mock('../services/auto-dispatch/told-visits', () => ({
  NIGHT_FREEZE_ANY_PROMISE: false,
  loadSignupEmailToldVisitIds: jest.fn(async () => new Set()),
  loadToldVisitIds: jest.fn(async () => new Set()),
  loadPromiseFacts: jest.fn(async () => new Map()),
}));

const {
  PROOFREADER_HOLD_REASON_CODES,
  normalizeWindowStart,
  loadProofreaderHoldIds,
} = require('../services/auto-dispatch/proofreader-hold-lock');
const { _internals: dayReplanInternals } = require('../services/day-replan');
const { _internals: dayReplanApply } = require('../services/day-replan/apply');
const { assertAutomatedVisitMovesAllowed } = require('../services/scheduling/visit-promise-chokepoint');
const { detectProofreaderHoldBypassMoves } = require('../services/auto-dispatch/protected-move-audit');
const nightlyAuditEmail = require('../services/auto-dispatch/nightly-audit-email');
const { makeDb, row } = require('./helpers/day-replan-db');

const NOW = new Date('2026-12-15T09:40:00Z');

function makeAuditConn({ rows = [], fail = false, isTransaction = false } = {}) {
  const captured = { queries: 0, joins: [], wheres: [], whereIns: [], raws: [] };
  const conn = (table) => {
    const q = {
      join: (...args) => { captured.joins.push([table, ...args]); return q; },
      leftJoin: (...args) => { captured.joins.push([table, ...args]); return q; },
      where: (...args) => { captured.wheres.push(args); return q; },
      whereIn: (col, vals) => { captured.whereIns.push([col, vals]); return q; },
      whereNotNull: () => q,
      whereRaw: () => q,
      select: async () => {
        captured.queries += 1;
        if (fail) throw new Error('audit log down');
        return rows;
      },
    };
    return q;
  };
  conn.isTransaction = isTransaction;
  conn.transaction = jest.fn(async (fn) => fn(conn));
  conn.raw = async (sql) => {
    captured.raws.push(String(sql));
    return { rows: [] };
  };
  conn.captured = captured;
  return conn;
}

describe('1. loadProofreaderHoldIds ($0 deterministic lock reader)', () => {
  test('locks exact (date, window_start) matches for PROOFREADER_HOLD and PROOFREADER_PERSON_HELD, handles null start, and returns early on empty rows', async () => {
    const emptyConn = makeAuditConn();
    expect([...(await loadProofreaderHoldIds(emptyConn, [], '2026-12-17'))]).toEqual([]);
    expect(emptyConn.captured.queries).toBe(0);

    const conn = makeAuditConn({
      rows: [
        { scheduled_service_id: 'v-held', old_window_start: '11:00:00' },
        { scheduled_service_id: 'v-person', old_window_start: '14:00' },
        { scheduled_service_id: 'v-null', old_window_start: null },
        { scheduled_service_id: 'v-other-hour', old_window_start: '09:00:00' },
      ],
    });
    const locked = await loadProofreaderHoldIds(
      conn,
      [
        { id: 'v-held', window_start: '11:00:00' },
        { id: 'v-person', window_start: '14:00:00' },
        { id: 'v-null', window_start: null },
        { id: 'v-other-hour', window_start: '16:00:00' },
        { id: 'v-free', window_start: '10:00:00' },
      ],
      '2026-12-17',
    );
    expect([...locked].sort()).toEqual(['v-held', 'v-null', 'v-person']);
    expect(conn.captured.wheres).toContainEqual(['r.mode', 'apply']);
    expect(conn.captured.wheres).toContainEqual(['a.old_scheduled_date', '2026-12-17']);
    expect(conn.captured.whereIns).toContainEqual(['a.reason_code', PROOFREADER_HOLD_REASON_CODES]);
    expect(normalizeWindowStart('9:00:00')).toBe('09:00');
    expect(normalizeWindowStart(null)).toBeNull();
    expect(normalizeWindowStart(undefined)).toBeUndefined();
  });

  test('fails closed on missing window_start or DB error when throwOnError=false (using savepoint inside trx), and throws when throwOnError=true', async () => {
    const missingRow = { id: 'v-no-prop' };
    const cleanConn = makeAuditConn({ rows: [] });
    const closedMissing = await loadProofreaderHoldIds(cleanConn, [missingRow], '2026-12-17');
    expect([...closedMissing]).toEqual(['v-no-prop']);
    expect(cleanConn.captured.queries).toBe(0);

    await expect(loadProofreaderHoldIds(cleanConn, [missingRow], '2026-12-17', { throwOnError: true }))
      .rejects.toThrow(/requires window_start/);

    const failingTrx = makeAuditConn({ fail: true, isTransaction: true });
    const closedDbErr = await loadProofreaderHoldIds(
      failingTrx,
      [{ id: 'v1', window_start: '11:00:00' }, { id: 'v2', window_start: '12:00:00' }],
      '2026-12-17',
    );
    expect([...closedDbErr].sort()).toEqual(['v1', 'v2']);
    expect(failingTrx.transaction).toHaveBeenCalledTimes(1);

    await expect(loadProofreaderHoldIds(
      makeAuditConn({ fail: true, isTransaction: true }),
      [{ id: 'v1', window_start: '11:00:00' }],
      '2026-12-17',
      { throwOnError: true },
    )).rejects.toThrow('audit log down');
  });
});

describe('2. Day-replan planning, apply recheck, and writer-level chokepoint enforcement', () => {
  test('day-replan fixedReason locks proofreaderHeld visits and limitToldShift does NOT loosen proofreader_hold', () => {
    const svc = row('v-held-wdo', 0.01, 11, { scheduled_date: '2026-12-17' });
    const ctx = {
      dateStr: '2026-12-17',
      now: NOW,
      visitCounts: new Map(),
      customerCounts: new Map(),
      sent24: new Set(),
      proofreaderHeld: new Set(['v-held-wdo']),
      toldLock: true,
      unifiedNightLocks: true,
      told: new Set(),
      personPlaced: new Set(),
      toldStart: new Map([['v-held-wdo', 11 * 60]]),
      toldCap: new Map([['v-held-wdo', 11 * 60]]),
    };
    const why = dayReplanInternals.fixedReason(svc, ctx);
    expect(why).toBe('proofreader_hold');

    const entries = [{ row: svc, why, pref: null, prefSource: null }];
    dayReplanInternals.limitToldShift(entries, ctx.toldStart, ctx.toldCap);
    expect(entries[0].why).toBe('proofreader_hold');
  });

  test('day-replan apply preloadRecheckSets and recheckVisit fail closed if loadProofreaderHoldIds is missing or throws (no silent fallback)', async () => {
    const trx = () => ({
      whereIn: () => ({ select: async () => [{ id: 'v1', customer_id: 'c1', window_start: '11:00:00' }] }),
    });
    await expect(dayReplanApply.preloadRecheckSets(
      trx,
      { now: () => NOW },
      { moveIds: ['v1'], dateStr: '2026-12-17' },
    )).rejects.toMatchObject({ code: 'NOT_MOVABLE', why: 'proofreader_hold_check_missing' });

    await expect(dayReplanApply.preloadRecheckSets(
      trx,
      {
        now: () => NOW,
        loadProofreaderHoldIds: async () => { throw new Error('audit_read_boom'); },
      },
      { moveIds: ['v1'], dateStr: '2026-12-17' },
    )).rejects.toThrow('audit_read_boom');
  });

  test('visit-promise-chokepoint blocks day_replan & booking_make_room on held slot, allows human & auto_dispatch, and fails closed on DB error', async () => {
    const heldWdo = row('v-held-wdo', 0.01, 11, { scheduled_date: '2026-12-17', window_start: '11:00:00' });
    const makeTrxWithHolds = (holdRows, { failAudit = false } = {}) => {
      const { conn, db } = makeDb({ rows: [heldWdo] });
      const trx = (table) => {
        if (table === 'auto_dispatch_audit_logs as a') {
          const q = {
            join: () => q,
            where: () => q,
            whereIn: () => q,
            select: async () => {
              if (failAudit) throw new Error('audit_table_down');
              return holdRows;
            },
          };
          return q;
        }
        return conn(table);
      };
      Object.assign(trx, conn, { isTransaction: true });
      return { trx, db };
    };

    const heldRows = [{ scheduled_service_id: 'v-held-wdo', old_window_start: '11:00:00' }];

    // day_replan blocked
    const w1 = makeTrxWithHolds(heldRows);
    await expect(assertAutomatedVisitMovesAllowed(
      w1.trx,
      [{ id: 'v-held-wdo', date: '2026-12-17', windowStart: '16:00' }],
      { initiatedBy: 'day_replan', now: NOW },
    )).rejects.toMatchObject({ code: 'NOT_MOVABLE', why: 'proofreader_hold' });

    // booking_make_room blocked
    const w2 = makeTrxWithHolds(heldRows);
    await expect(assertAutomatedVisitMovesAllowed(
      w2.trx,
      [{ id: 'v-held-wdo', date: '2026-12-17', windowStart: '13:00' }],
      { initiatedBy: 'booking_make_room', now: NOW },
    )).rejects.toMatchObject({ code: 'NOT_MOVABLE', why: 'proofreader_hold' });

    // writeMoves bare call blocked with 0 updates
    const w3 = makeTrxWithHolds(heldRows);
    await expect(dayReplanApply.writeMoves(
      w3.trx,
      { now: () => NOW, trackTokenExpiry: () => new Date('2026-12-20T00:00:00Z') },
      { dateStr: '2026-12-17', moves: [{ id: 'v-held-wdo', toStart: 16 * 60, widthMin: 60 }] },
    )).rejects.toMatchObject({ code: 'NOT_MOVABLE', why: 'proofreader_hold' });
    expect(w3.db.updates).toHaveLength(0);

    // Human admin move stays exempt
    await expect(assertAutomatedVisitMovesAllowed(
      makeTrxWithHolds(heldRows).trx,
      [{ id: 'v-held-wdo', date: '2026-12-17', windowStart: '16:00' }],
      { initiatedBy: 'admin', now: NOW },
    )).resolves.toMatchObject({ checked: false, reason: 'exempt_initiator' });

    // auto_dispatch uses its own live proofreader (not permanently locked out if record later changes)
    await expect(assertAutomatedVisitMovesAllowed(
      makeTrxWithHolds(heldRows).trx,
      [{ id: 'v-held-wdo', date: '2026-12-21', windowStart: '12:00' }],
      { initiatedBy: 'auto_dispatch', now: NOW },
    )).resolves.toMatchObject({ checked: true, changed: 1 });

    // DB read error on proofreader-hold check inside chokepoint fails closed
    await expect(assertAutomatedVisitMovesAllowed(
      makeTrxWithHolds([], { failAudit: true }).trx,
      [{ id: 'v-held-wdo', date: '2026-12-17', windowStart: '16:00' }],
      { initiatedBy: 'day_replan', now: NOW },
    )).rejects.toMatchObject({ code: 'NOT_MOVABLE', why: 'promise_check_failed' });

    // First placement (null -> timed) on an untimed visit held at null window_start MUST still be blocked for same_day_tolerant
    const untimedHeld = row('v-untimed', 0.01, 11, { scheduled_date: '2026-12-17', window_start: null, window_end: null });
    const { conn: uConn } = makeDb({ rows: [untimedHeld] });
    const uTrx = (table) => {
      if (table === 'auto_dispatch_audit_logs as a') {
        const q = {
          join: () => q,
          where: () => q,
          whereIn: () => q,
          select: async () => [{ scheduled_service_id: 'v-untimed', old_window_start: null }],
        };
        return q;
      }
      return uConn(table);
    };
    Object.assign(uTrx, uConn, { isTransaction: true });
    await expect(assertAutomatedVisitMovesAllowed(
      uTrx,
      [{ id: 'v-untimed', date: '2026-12-17', windowStart: '11:00' }],
      { initiatedBy: 'day_replan', now: NOW },
    )).rejects.toMatchObject({ code: 'NOT_MOVABLE', why: 'proofreader_hold' });
  });
});

describe('3. Daily live audit (detectProofreaderHoldBypassMoves)', () => {
  test('flags day_replan, auto_dispatch_repack, and booking_make_room moves after PROOFREADER_HOLD, dedupes multi-night holds, and separates model_unsure', async () => {
    const mockRows = [
      // Multi-night holds on same move -> deduped to 1 bypass
      {
        scheduled_service_id: 'v-1',
        initiated_by: 'day_replan',
        reason_code: 'day_replan',
        original_date: '2026-12-17',
        original_window: '11:00:00-12:00:00',
        new_date: '2026-12-17',
        new_window: '16:00-17:00',
        moved_at: '2026-12-15T09:40:04Z',
        hold_reason_code: 'PROOFREADER_HOLD',
        hold_window_start: '11:00:00',
        hold_why: 'quoted_statement',
        first_name: 'Jordan',
        last_name: 'Test',
        city: 'Bradenton',
      },
      {
        scheduled_service_id: 'v-1',
        initiated_by: 'day_replan',
        reason_code: 'day_replan',
        original_date: '2026-12-17',
        original_window: '11:00:00-12:00:00',
        new_date: '2026-12-17',
        new_window: '16:00-17:00',
        moved_at: '2026-12-15T09:40:04Z',
        hold_reason_code: 'PROOFREADER_HOLD',
        hold_window_start: '11:00:00',
        hold_why: 'kept_hold',
        first_name: 'Jordan',
        last_name: 'Test',
        city: 'Bradenton',
      },
      // Booking make-room bypass
      {
        scheduled_service_id: 'v-2',
        initiated_by: 'booking_make_room',
        reason_code: 'booking_make_room',
        original_date: '2026-12-18',
        original_window: '09:00:00-10:00:00',
        new_date: '2026-12-18',
        new_window: '10:00-11:00',
        moved_at: '2026-12-15T18:10:00Z',
        hold_reason_code: 'PROOFREADER_PERSON_HELD',
        hold_window_start: '09:00:00',
        hold_why: 'person_held',
        first_name: 'Sam',
        last_name: 'Test',
        city: 'Parrish',
      },
      // Mismatched window -> ignored
      {
        scheduled_service_id: 'v-3',
        initiated_by: 'day_replan',
        reason_code: 'day_replan',
        original_date: '2026-12-18',
        original_window: '14:00:00-15:00:00',
        new_date: '2026-12-18',
        new_window: '15:00-16:00',
        moved_at: '2026-12-15T09:40:04Z',
        hold_reason_code: 'PROOFREADER_HOLD',
        hold_window_start: '09:00:00',
        hold_why: 'quoted_statement',
        first_name: 'Mismatch',
        last_name: 'Test',
        city: 'Sarasota',
      },
      // model_unsure -> counted separately in unsureMoves (not high-severity holdBypasses)
      {
        scheduled_service_id: 'v-4',
        initiated_by: 'day_replan',
        reason_code: 'auto_dispatch_repack',
        original_date: '2026-12-19',
        original_window: '12:00:00-13:00:00',
        new_date: '2026-12-19',
        new_window: '13:00-14:00',
        moved_at: '2026-12-15T09:12:00Z',
        hold_reason_code: 'PROOFREADER_UNSURE',
        hold_window_start: '12:00:00',
        hold_why: 'model_unsure',
        first_name: 'Unsure',
        last_name: 'Test',
        city: 'Bradenton',
      },
      // record_incomplete and a subsequent cached kept_unsure on the same slot -> ignored
      {
        scheduled_service_id: 'v-5',
        initiated_by: 'day_replan',
        reason_code: 'day_replan',
        original_date: '2026-12-19',
        original_window: '13:00:00-14:00:00',
        new_date: '2026-12-19',
        new_window: '14:00-15:00',
        moved_at: '2026-12-15T09:40:04Z',
        hold_reason_code: 'PROOFREADER_UNSURE',
        hold_window_start: '13:00:00',
        hold_why: 'record_incomplete',
        first_name: 'Incomplete',
        last_name: 'Test',
        city: 'Bradenton',
      },
      {
        scheduled_service_id: 'v-5',
        initiated_by: 'day_replan',
        reason_code: 'day_replan',
        original_date: '2026-12-19',
        original_window: '13:00:00-14:00:00',
        new_date: '2026-12-19',
        new_window: '14:00-15:00',
        moved_at: '2026-12-15T09:40:04Z',
        hold_reason_code: 'PROOFREADER_UNSURE',
        hold_window_start: '13:00:00',
        hold_why: 'kept_unsure',
        first_name: 'Incomplete',
        last_name: 'Test',
        city: 'Bradenton',
      },
    ];
    const conn = makeAuditConn({ rows: mockRows });
    const res = await detectProofreaderHoldBypassMoves(conn, new Date('2026-12-14T05:00:00Z'), new Date('2026-12-16T05:00:00Z'));
    expect(res.holdBypasses).toEqual([
      {
        source: 'Overnight route re-plan',
        customer: 'Jordan Test (Bradenton)',
        fromDate: '2026-12-17',
        toDate: '2026-12-17',
        reason: 'proofreader-held visit',
      },
      {
        source: 'Booking make-room',
        customer: 'Sam Test (Parrish)',
        fromDate: '2026-12-18',
        toDate: '2026-12-18',
        reason: 'proofreader-held visit',
      },
    ]);
    expect(res.unsureMoves).toEqual([
      {
        source: 'Auto-dispatch repack',
        customer: 'Unsure Test (Bradenton)',
        fromDate: '2026-12-19',
        toDate: '2026-12-19',
        reason: 'proofreader-unsure visit',
      },
    ]);
  });

  test('loadNightAuditData queries a full rolling 48h window (nowDate - 48h .. nowDate) and propagates bypass-audit failures', async () => {
    const nowAtRun = new Date('2026-12-15T09:40:00Z');
    const capturedWheres = [];
    const makeConn = ({ failBypass = false } = {}) => {
      const conn = (table) => {
        const q = {
          join: () => q,
          leftJoin: () => q,
          where: (...args) => { if (table === 'reschedule_log as rl') capturedWheres.push(args); return q; },
          whereIn: () => q,
          whereNotNull: () => q,
          whereRaw: () => q,
          orderBy: async () => [],
          select: async () => {
            if (table === 'reschedule_log as rl' && failBypass) throw new Error('bypass_audit_db_down');
            return [];
          },
        };
        return q;
      };
      conn.raw = async () => ({ rows: [] });
      return conn;
    };

    await nightlyAuditEmail._private.loadNightAuditData(makeConn(), nowAtRun);
    const startBound = capturedWheres.find((w) => w[0] === 'rl.created_at' && w[1] === '>=');
    const endBound = capturedWheres.find((w) => w[0] === 'rl.created_at' && w[1] === '<');
    expect(startBound[2]).toEqual(new Date('2026-12-13T09:40:00Z'));
    expect(endBound[2]).toEqual(nowAtRun);

    await expect(nightlyAuditEmail._private.loadNightAuditData(makeConn({ failBypass: true }), nowAtRun))
      .rejects.toThrow('bypass_audit_db_down');
  });
});

describe('4. Hard-hold audit persistence fails loud (audit.logDecision)', () => {
  test('rethrows DB insert errors for PROOFREADER_HOLD / PROOFREADER_PERSON_HELD while keeping non-hold logs best-effort', async () => {
    const db = require('../models/db');
    const auditMod = require('../services/auto-dispatch/audit');
    const insertErr = Object.assign(new Error('insert ... values (the row)'), { code: 'audit_insert_db_down' });
    db.mockImplementation(() => ({ insert: jest.fn(async () => { throw insertErr; }) }));
    try {
      const svc = { id: 'v-held-wdo', customer_id: 'c-1', scheduled_date: '2026-12-17', window_start: '11:00:00' };
      await expect(auditMod.logDecision('run-1', { action: 'no_change', service: svc, reason_code: 'PROOFREADER_HOLD' }))
        .rejects.toThrow('audit_insert_db_down');
      await expect(auditMod.logDecision('run-1', { action: 'no_change', service: svc, reason_code: 'PROOFREADER_PERSON_HELD' }))
        .rejects.toThrow('audit_insert_db_down');
      await expect(auditMod.logDecision('run-1', { action: 'no_change', service: svc, reason_code: 'NO_IMPROVEMENT' }))
        .resolves.toBeUndefined();
    } finally {
      db.mockReset();
    }
  });
});
