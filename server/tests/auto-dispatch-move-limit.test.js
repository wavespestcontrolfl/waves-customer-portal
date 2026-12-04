// move-limit.js (owner 2026-10-09: at most two automatic day moves per visit,
// counted from the durable move log) and needs-person-notice.js (the admin
// notice for a visit auto-dispatch cannot fix alone).
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/admin-alert-compose', () => ({
  ...jest.requireActual('../services/admin-alert-compose'),
  raiseAdminAlert: jest.fn(async () => ({ id: 1 })),
}));
// The far-conflict Activity row (D1) goes through the ops digest seam; faked.
const mockDigest = { MAX_ITEM_KEYS: 500 };
jest.mock('../services/ops-digest', () => ({
  deliverOpsDigest: jest.fn(async () => ({ ok: true, channel: 'in_app', id: 'digest-1' })),
  inAppEnabled: jest.fn(() => true),
  get MAX_ITEM_KEYS() { return mockDigest.MAX_ITEM_KEYS; },
}));
jest.mock('../services/ops-digest-fall-off', () => ({ retireIfClean: jest.fn(async () => 0) }));

// The shared ring allowance and the notice store reads (audit.js) are faked;
// the budget pick and the ring test are the real ones.
jest.mock('../services/auto-dispatch/audit', () => {
  const actual = jest.requireActual('../services/auto-dispatch/audit');
  return {
    withinRingBudget: actual.withinRingBudget,
    noticeRang: actual.noticeRang,
    soonEndFor: actual.soonEndFor,
    visitSubject: actual.visitSubject,
    ringsLeft: jest.fn(async () => 10),
    standingNoticeKeys: jest.fn(async () => new Set()),
    recentBudgetKeys: jest.fn(async () => new Set()),
    retireResolvedNotices: jest.fn(async () => {}),
    namedVisitAction: jest.fn(async (_id, _templates, generic) => generic),
  };
});

const moveLimit = require('../services/auto-dispatch/move-limit');
const notice = require('../services/auto-dispatch/needs-person-notice');
const audit = require('../services/auto-dispatch/audit');
const { raiseAdminAlert, composeAdminAlert } = require('../services/admin-alert-compose');
const { getAutoDispatchConfig } = require('../services/auto-dispatch/config');

// A knex-shaped conn that records the query and answers with `rows`.
function logConn(rows, { fail = false } = {}) {
  const calls = [];
  const c = new Proxy({}, {
    get: (_t, prop) => {
      if (prop === 'then') return (resolve, reject) => (fail ? Promise.reject(new Error('log down')) : Promise.resolve(rows)).then(resolve, reject);
      return (...args) => { calls.push([prop, ...args]); return c; };
    },
  });
  const conn = jest.fn((table) => { calls.push(['table', table]); return c; });
  conn.calls = calls;
  return conn;
}

describe('config', () => {
  afterEach(() => { delete process.env.AUTO_DISPATCH_MAX_MOVES_PER_VISIT; });
  // Owner 2026-11-22, "this is all too limiting": under the flex tier the default is 0 (no limit). The
  // route-tiers and legacy guards search around the current date, so there the 2026-10-09 cap of 2 stays.
  test('maxAutoMovesPerVisit defaults to 0 under the flex tier and 2 otherwise; the env overrides both', () => {
    const flex = { flexTierEnabled: true };
    const tiers = { flexTierEnabled: false, routeTiersEnabled: true };
    const legacy = { flexTierEnabled: false, routeTiersEnabled: false };
    expect(getAutoDispatchConfig(flex).maxAutoMovesPerVisit).toBe(0);
    expect(moveLimit.limitOf(getAutoDispatchConfig(flex))).toBe(0);
    expect(getAutoDispatchConfig(tiers).maxAutoMovesPerVisit).toBe(2);
    expect(getAutoDispatchConfig(legacy).maxAutoMovesPerVisit).toBe(2);
    process.env.AUTO_DISPATCH_MAX_MOVES_PER_VISIT = '2';
    expect(getAutoDispatchConfig(flex).maxAutoMovesPerVisit).toBe(2);
    process.env.AUTO_DISPATCH_MAX_MOVES_PER_VISIT = '3';
    expect(getAutoDispatchConfig(flex).maxAutoMovesPerVisit).toBe(3);
    expect(getAutoDispatchConfig(legacy).maxAutoMovesPerVisit).toBe(3);
    process.env.AUTO_DISPATCH_MAX_MOVES_PER_VISIT = '0';
    expect(moveLimit.limitOf(getAutoDispatchConfig(legacy))).toBe(0);
  });
});

describe('the count', () => {
  test('reads the auto-dispatch writer signature in the durable log where the DAY changed (owner 2026-11-22: a same-day change of the hour is not a counted move)', async () => {
    const conn = logConn([{ scheduled_service_id: 's1', moves: '2' }, { scheduled_service_id: 's2', moves: '1' }]);
    const counts = await moveLimit.countAutoMoves(conn, ['s1', 's2', 's3']);
    expect(counts.get('s1')).toBe(2);
    expect(counts.get('s2')).toBe(1);
    expect(counts.get('s3')).toBeUndefined();
    expect(conn.calls).toEqual(expect.arrayContaining([
      ['table', 'reschedule_log'],
      ['where', 'reason_code', 'auto_dispatch'],
      ['where', 'initiated_by', 'auto_dispatch'],
      ['whereRaw', moveLimit.DAY_MOVE_SQL],
      ['groupBy', 'scheduled_service_id'],
    ]));
    // The predicate: a changed DATE only. A changed window alone (a same-day re-time) is not in it, and the
    // window test that remains is the first-placement rule (the visit had an arrival window before).
    expect(moveLimit.DAY_MOVE_SQL).toBe('original_date IS DISTINCT FROM new_date AND original_window IS NOT NULL');
    expect(moveLimit.DAY_MOVE_SQL).not.toMatch(/new_window/);
  });

  test('no ids reads nothing; the limit off reads nothing; a failed read is null (fail closed)', async () => {
    const conn = logConn([]);
    expect((await moveLimit.countAutoMoves(conn, [])).size).toBe(0);
    expect((await moveLimit.loadMoveCounts(conn, ['s1'], { maxAutoMovesPerVisit: 0 })).size).toBe(0);
    expect(conn).not.toHaveBeenCalled();
    expect(await moveLimit.loadMoveCounts(logConn([], { fail: true }), ['s1'], { maxAutoMovesPerVisit: 2 })).toBeNull();
  });
});

describe('the verdict', () => {
  const config = { maxAutoMovesPerVisit: 2 };
  test('under the limit moves; at it, skips with MOVE_LIMIT_REACHED; unknown counts fail closed; off never skips', () => {
    expect(moveLimit.limitSkip({ id: 's1' }, new Map([['s1', 1]]), config)).toBeNull();
    expect(moveLimit.limitSkip({ id: 's1' }, new Map(), config)).toBeNull();
    expect(moveLimit.limitSkip({ id: 's1' }, new Map([['s1', 2]]), config)).toMatchObject({ reason_code: 'MOVE_LIMIT_REACHED' });
    expect(moveLimit.limitSkip({ id: 's1' }, new Map([['s1', 5]]), config)).toMatchObject({ reason_code: 'MOVE_LIMIT_REACHED' });
    expect(moveLimit.limitSkip({ id: 's1' }, null, config)).toMatchObject({ reason_code: 'MOVE_COUNT_UNKNOWN', unknown: true });
    expect(moveLimit.limitSkip({ id: 's1' }, new Map([['s1', 9]]), { maxAutoMovesPerVisit: 0 })).toBeNull();
    expect(moveLimit.limitSkip({ id: 's1' }, null, { maxAutoMovesPerVisit: 0 })).toBeNull();
  });

  test('the write-transaction check refuses with the caller\'s refusal when any row is at the limit', async () => {
    const refuse = (id, why) => Object.assign(new Error(`${id} ${why}`), { statusCode: 409 });
    const rows = [{ id: 's1' }, { id: 's2' }];
    await expect(moveLimit.assertUnderLimit(logConn([{ scheduled_service_id: 's2', moves: '2' }]), rows, config, refuse))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/^s2 .*2 times/) });
    await expect(moveLimit.assertUnderLimit(logConn([{ scheduled_service_id: 's2', moves: '1' }]), rows, config, refuse)).resolves.toBeUndefined();
  });
});

// Owner 2026-11-17 ("pick limit"): a pick fallback row (handed to the customer,
// pick-by passed, no window) may be placed at the limit. A placed row counts again.
describe('the pick fallback exemption', () => {
  const config = { maxAutoMovesPerVisit: 2 };
  const now = new Date('2026-11-17T12:00:00Z');
  const past = '2026-11-17T11:00:00Z';
  const future = '2026-11-17T13:00:00Z';
  const atLimit = new Map([['s1', 2]]);
  const refuse = (id, why) => Object.assign(new Error(`${id} ${why}`), { statusCode: 409 });
  // Counts come from reschedule_log; the exemption re-read comes from scheduled_services.
  function tableConn(logRows, serviceRows) {
    const conn = jest.fn((table) => {
      const rows = table === 'reschedule_log' ? logRows : serviceRows;
      const c = new Proxy({}, {
        get: (_t, prop) => (prop === 'then' ? (res, rej) => Promise.resolve(rows).then(res, rej) : () => c),
      });
      return c;
    });
    return conn;
  }

  test.each([
    ['deadline passed, no window', { id: 's1', customer_pick_by: past, window_start: null }, true],
    ['deadline passed, a window set (placed): counted', { id: 's1', customer_pick_by: past, window_start: '09:00:00' }, false],
    ['deadline in the future: counted', { id: 's1', customer_pick_by: future, window_start: null }, false],
    ['no pick deadline: counted', { id: 's1', customer_pick_by: null, window_start: null }, false],
    ['a Date deadline passed, window undefined', { id: 's1', customer_pick_by: new Date(past) }, true],
  ])('pickFallbackDue: %s', (_label, row, due) => {
    expect(moveLimit.pickFallbackDue(row, now)).toBe(due);
  });

  test('limitSkip lets a fallback row through at the limit and on unknown counts; every other row at the limit still skips', () => {
    const due = { id: 's1', customer_pick_by: new Date(Date.now() - 60000), window_start: null };
    expect(moveLimit.limitSkip(due, atLimit, config)).toBeNull();
    expect(moveLimit.limitSkip(due, null, config)).toBeNull();
    for (const row of [
      { id: 's1', customer_pick_by: new Date(Date.now() - 60000), window_start: '09:00:00' },
      { id: 's1', customer_pick_by: new Date(Date.now() + 3600000), window_start: null },
      { id: 's1', customer_pick_by: null, window_start: null },
    ]) {
      expect(moveLimit.limitSkip(row, atLimit, config)).toMatchObject({ reason_code: 'MOVE_LIMIT_REACHED' });
    }
    expect(moveLimit.limitSkip(due, atLimit, { maxAutoMovesPerVisit: 0 })).toBeNull();
  });

  test('assertUnderLimit: a fallback row at the limit passes; a placed one, a future one and a plain one are refused', async () => {
    const due = { id: 's1', customer_pick_by: new Date(Date.now() - 60000), window_start: null };
    const stillDue = [{ id: 's1', customer_pick_by: new Date(Date.now() - 60000), window_start: null }];
    const log = [{ scheduled_service_id: 's1', moves: '2' }];
    await expect(moveLimit.assertUnderLimit(tableConn(log, stillDue), [due], config, refuse)).resolves.toBeUndefined();
    for (const row of [
      { ...due, window_start: '09:00:00' },
      { ...due, customer_pick_by: new Date(Date.now() + 3600000) },
      { ...due, customer_pick_by: null },
    ]) {
      await expect(moveLimit.assertUnderLimit(tableConn(log, []), [row], config, refuse)).rejects.toMatchObject({ statusCode: 409 });
    }
    // The limit off reads nothing.
    const off = tableConn(log, stillDue);
    await moveLimit.assertUnderLimit(off, [{ ...due, window_start: '09:00:00' }], { maxAutoMovesPerVisit: 0 }, refuse);
    expect(off).not.toHaveBeenCalled();
  });

  test('a stale caller row: the transaction read decides (the customer picked meanwhile, so the row counts)', async () => {
    const stale = { id: 's1', customer_pick_by: new Date(Date.now() - 60000), window_start: null };
    const picked = [{ id: 's1', customer_pick_by: new Date(Date.now() - 60000), window_start: '09:00:00' }];
    await expect(moveLimit.assertUnderLimit(tableConn([{ scheduled_service_id: 's1', moves: '2' }], picked), [stale], config, refuse))
      .rejects.toMatchObject({ statusCode: 409 });
  });

  test('a grouped unit: the fallback row is exempt, but another member at the limit still refuses', async () => {
    const due = { id: 's1', customer_pick_by: new Date(Date.now() - 60000), window_start: null };
    const other = { id: 's2', customer_pick_by: null, window_start: '09:00:00' };
    const log = [{ scheduled_service_id: 's1', moves: '2' }, { scheduled_service_id: 's2', moves: '2' }];
    await expect(moveLimit.assertUnderLimit(tableConn(log, [{ ...due }]), [due, other], config, refuse))
      .rejects.toMatchObject({ message: expect.stringMatching(/^s2 /) });
  });

  test("the fallback placement's own log row (no original window) is not counted as a move", async () => {
    const conn = logConn([]);
    await moveLimit.countAutoMoves(conn, ['s1']);
    expect(conn.calls).toEqual(expect.arrayContaining([
      ['whereRaw', expect.stringContaining('original_window IS NOT NULL')],
    ]));
  });
});

describe('needs-a-person notice', () => {
  const visit = (id, date) => ({ id, customer_id: `c-${id}`, scheduled_date: date });
  beforeEach(() => {
    raiseAdminAlert.mockClear();
    audit.ringsLeft.mockResolvedValue(10);
    audit.standingNoticeKeys.mockResolvedValue(new Set());
    audit.retireResolvedNotices.mockClear();
  });

  test('one notice per visit and date, soonest first, inside the shared allowance of 10', async () => {
    const bucket = new Map();
    for (let day = 12; day >= 1; day--) notice.collect(bucket, visit(`s${day}`, `2026-11-${String(day).padStart(2, '0')}`), 'move_limit', { kind: 'overlap' });
    notice.collect(bucket, visit('s1', '2026-11-01'), 'move_limit', { kind: 'overlap' }); // the same visit and date again
    expect(bucket.size).toBe(12);
    expect(await notice.raiseNotices(bucket)).toBe(10);
    const dates = raiseAdminAlert.mock.calls.map(([, , opts]) => opts.metadata.scheduledDate);
    expect(dates).toEqual([...dates].sort());
    expect(dates[0]).toBe('2026-11-01');
    expect(dates).not.toContain('2026-11-11');
    expect(raiseAdminAlert.mock.calls[0][2].dedupeKey).toBe('auto-dispatch-needs-person:s1:2026-11-01');
  });

  // The lane shares the allowance with every auto-dispatch lane (#6208): a
  // day another lane filled leaves nothing, and a standing notice is free.
  test('the shared allowance: 3 left rings 3; a standing notice is refreshed free; a deduped write spends nothing', async () => {
    const bucket = new Map();
    for (let day = 1; day <= 5; day++) notice.collect(bucket, visit(`s${day}`, `2026-11-0${day}`), 'no_slot', { kind: 'overlap' });
    audit.ringsLeft.mockResolvedValue(3);
    audit.standingNoticeKeys.mockResolvedValue(new Set(['auto-dispatch-needs-person:s1:2026-11-01']));
    raiseAdminAlert.mockResolvedValueOnce({ id: 9, deduped: true }); // s1: standing, refreshed, no ring
    expect(await notice.raiseNotices(bucket)).toBe(3);
    expect(raiseAdminAlert.mock.calls.map(([, , opts]) => opts.dedupeKey.split(':')[1])).toEqual(['s1', 's2', 's3', 's4']);
    raiseAdminAlert.mockClear();
    audit.ringsLeft.mockResolvedValue(0);
    expect(await notice.raiseNotices(bucket)).toBe(0);
    expect(raiseAdminAlert).not.toHaveBeenCalled();
  });

  // Codex #6253 r1 P2: a notice closes on PROOF (the run moved the visit, or
  // evaluated it and read no conflict), never because a run did not collect it.
  test('a notice closes only for a visit the run proved clear; a visit still collected stays', async () => {
    const bucket = new Map();
    notice.collect(bucket, visit('kept', '2026-11-01'), 'no_slot', { kind: 'overlap' });
    const clearedOf = () => {
      const q = { whereRaw: jest.fn(() => q), whereIn: jest.fn(() => q), whereNotIn: jest.fn(() => q) };
      audit.retireResolvedNotices.mock.calls[audit.retireResolvedNotices.mock.calls.length - 1][0].stillOpen(q);
      return { cleared: q.whereNotIn.mock.calls, sql: q.whereRaw.mock.calls.map(([text]) => text).join(' ') };
    };
    await notice.raiseNotices(bucket, { clearedIds: new Set(['kept', 'fixed']) });
    expect(clearedOf().cleared).toEqual([['s.id', ['fixed']]]);
    // No proof (a degraded run, a skipped visit): nothing closes by evaluation.
    await notice.raiseNotices(bucket, {});
    expect(clearedOf().cleared).toEqual([]);
    // The visit's own row decides the rest: its date and its status.
    expect(clearedOf().sql).toMatch(/scheduled_date::text = notifications\.metadata->>'scheduledDate'/);
    // A visit whose arrival time was removed has nothing to overlap.
    expect(clearedOf().sql).toMatch(/s\.window_start IS NOT NULL/);
  });

  test('a key that already rang in the last 24 hours is not written again', async () => {
    const bucket = new Map();
    notice.collect(bucket, visit('rang', '2026-11-01'), 'no_slot', { kind: 'overlap' });
    notice.collect(bucket, visit('fresh', '2026-11-02'), 'no_slot', { kind: 'overlap' });
    audit.recentBudgetKeys.mockResolvedValueOnce(new Set(['auto-dispatch-needs-person:rang:2026-11-01']));
    expect(await notice.raiseNotices(bucket)).toBe(1);
    expect(raiseAdminAlert.mock.calls.map(([, spec]) => spec.subject.id)).toEqual(['fresh']);
  });

  test('an empty run still closes what its proof allows, and raises nothing', async () => {
    expect(await notice.raiseNotices(new Map(), { clearedIds: new Set(['fixed']) })).toBe(0);
    expect(audit.retireResolvedNotices).toHaveBeenCalledTimes(1);
    expect(raiseAdminAlert).not.toHaveBeenCalled();
  });

  test('a failed notice is logged, the rest still go, and nothing throws', async () => {
    const bucket = new Map();
    notice.collect(bucket, visit('a', '2026-11-01'), 'no_slot', { kind: 'overlap' });
    notice.collect(bucket, visit('b', '2026-11-02'), 'no_slot', { kind: 'overlap' });
    raiseAdminAlert.mockRejectedValueOnce(new Error('down'));
    expect(await notice.raiseNotices(bucket)).toBe(1);
  });

  test('every wording passes the admin-notification rules, with and without a customer name', async () => {
    const bucket = new Map();
    const conflicts = [{ kind: 'overlap' }, { kind: 'closed_day' }];
    let n = 0;
    // No conflict, no notice: a visit with no arrival time is not this lane's.
    notice.collect(bucket, visit('unplaced', '2026-11-26'), 'move_limit', null);
    for (const kind of ['move_limit', 'no_near_slot', 'no_slot', 'not_moved']) {
      for (const conflict of conflicts) {
        n += 1;
        notice.collect(bucket, { ...visit(`s${n}`, '2026-11-26'), first_name: 'Pat', last_name: 'Example' }, kind, conflict);
      }
    }
    // Dated within 14 days of the run, so each one rings (a farther conflict is a quiet list line):
    // 14 days out (the old words) and 6 days out (the soon words of Fix 1, the longest).
    for (const nowDate of [new Date('2026-11-12T12:00:00Z'), new Date('2026-11-20T12:00:00Z')]) {
      raiseAdminAlert.mockClear();
      await notice.raiseNotices(bucket, { nowDate });
      expect(raiseAdminAlert).toHaveBeenCalledTimes(n);
      for (const [category, spec] of raiseAdminAlert.mock.calls) {
        expect(category).toBe('schedule_conflict');
        expect(() => composeAdminAlert(spec)).not.toThrow();
      }
    }
    // The named headline of each kind fits the composer's rules too.
    const { fitAction } = jest.requireActual('../services/admin-alert-names');
    audit.namedVisitAction.mockImplementation(async (_id, templates) => fitAction('Schedule', 'Sample Tester', templates));
    raiseAdminAlert.mockClear();
    await notice.raiseNotices(bucket);
    for (const [, spec] of raiseAdminAlert.mock.calls) {
      expect(spec.action).toContain('Sample Tester');
      expect(() => composeAdminAlert(spec)).not.toThrow();
    }
    audit.namedVisitAction.mockImplementation(async (_id, _templates, generic) => generic);
  });

  // Dispatch audit Fix 1 (owner 2026-11-08): the words change once, 7 days before the visit. A notice
  // closed while the conflict stands (a Done, or the 72-hour quiet close) then rings one more time
  // (notifyAdmin: changed words ring and clear done). A later visit keeps the old words byte for byte,
  // so the deploy re-rings no standing notice.
  test('a conflict 7 days away or less gets the soon words; one 8 days away keeps the old words', async () => {
    const bucket = new Map();
    notice.collect(bucket, visit('soon', '2026-11-27'), 'not_moved', { kind: 'overlap' });
    notice.collect(bucket, visit('later', '2026-11-28'), 'move_limit', { kind: 'closed_day' });
    await notice.raiseNotices(bucket, { nowDate: new Date('2026-11-20T12:00:00Z') });
    const whyOf = (id) => raiseAdminAlert.mock.calls.find(([, spec]) => spec.subject.id === id)[1].why;
    expect(whyOf('soon')).toBe('The Nov 27 visit, 7 days away or less, overlaps another stop, and auto-dispatch did not move it.');
    expect(whyOf('later')).toBe('The Nov 28 visit used all its automatic day moves and is still on a closed day.');
  });

  // Codex #6253 r1: a list of reason codes missed two of them. One rule now:
  // in conflict and not moved = a person is told; the reason picks the wording.
  test('every visit left in conflict is collected, whatever the reason; no conflict, nothing', () => {
    const bucket = new Map();
    const conflict = { kind: 'overlap' };
    notice.collectUnmoved(bucket, visit('a', '2026-11-01'), 'CONFLICT_NO_NEAR_SLOT', null);
    notice.collectUnmoved(bucket, visit('b', '2026-11-01'), 'GROUP_MEMBER_GUARD', undefined);
    expect(bucket.size).toBe(0);
    const reasons = ['CONFLICT_NO_NEAR_SLOT', 'NO_VALID_SLOT', 'NO_SLOT_MATCHING_PREFERENCE', 'DRIFT_ANCHOR_STALE', 'MOVE_LIMIT_REACHED', 'GROUP_MEMBER_GUARD', 'ERROR', 'A_REASON_ADDED_LATER'];
    reasons.forEach((reason, i) => notice.collectUnmoved(bucket, visit(`v${i}`, '2026-11-01'), reason, conflict));
    expect([...bucket.values()].map((i) => i.kind)).toEqual(['no_near_slot', 'no_slot', 'no_slot', 'no_slot', 'move_limit', 'not_moved', 'not_moved', 'not_moved']);
  });

});


// D1 (owner 2026-10-22): a conflict
// more than 14 days out does not ring; one standing Activity row lists the
// run's far conflicts and retires on a run with none.
describe('needs-a-person notice: far double bookings are listed quietly until 14 days out', () => {
  const { deliverOpsDigest, inAppEnabled } = require('../services/ops-digest');
  const { retireIfClean } = require('../services/ops-digest-fall-off');
  const NOW = new Date('2026-11-01T12:00:00Z'); // the last date that rings: 2026-11-15
  const visit = (id, date) => ({ id, customer_id: `c-${id}`, scheduled_date: date });
  beforeEach(() => {
    raiseAdminAlert.mockClear();
    deliverOpsDigest.mockClear();
    retireIfClean.mockClear();
    inAppEnabled.mockReturnValue(true);
    audit.ringsLeft.mockResolvedValue(10);
    audit.standingNoticeKeys.mockResolvedValue(new Set());
    audit.recentBudgetKeys.mockResolvedValue(new Set());
  });

  test('near conflicts ring; far ones are lines on one Activity row (fyi, never the bell)', async () => {
    const bucket = new Map();
    notice.collect(bucket, visit('near', '2026-11-10'), 'no_slot', { kind: 'overlap' });
    notice.collect(bucket, visit('edge', '2026-11-15'), 'no_slot', { kind: 'overlap' });
    notice.collect(bucket, visit('far2', '2026-12-01'), 'move_limit', { kind: 'closed_day' });
    notice.collect(bucket, visit('far1', '2026-11-20'), 'no_slot', { kind: 'overlap' });
    expect(await notice.raiseNotices(bucket, { nowDate: NOW, scanComplete: true })).toBe(2);
    expect(raiseAdminAlert.mock.calls.map(([, , opts]) => opts.dedupeKey))
      .toEqual(['auto-dispatch-needs-person:near:2026-11-10', 'auto-dispatch-needs-person:edge:2026-11-15']);
    expect(deliverOpsDigest).toHaveBeenCalledTimes(1);
    const digest = deliverOpsDigest.mock.calls[0][0];
    expect(digest).toMatchObject({
      key: 'auto-dispatch-far-conflicts', audience: 'fyi', fallOff: true, count: 2, refreshOnDedupe: true,
      dedupeKey: 'ops-digest:auto-dispatch-far-conflicts', itemKeys: ['far1:2026-11-20', 'far2:2026-12-01'],
      headline: 'Schedule — 2 double bookings more than 2 weeks out',
    });
    expect(digest.headline.length).toBeLessThanOrEqual(60);
    expect(digest.summary.length).toBeLessThanOrEqual(110);
    expect(digest.text.split('\n').slice(2)).toEqual([
      'Nov 20: A visit overlaps another stop.',
      'Dec 1: A visit is on a closed day.',
    ]);
    expect(retireIfClean).not.toHaveBeenCalled();
    // In-app only: the email fallback never sends.
    expect((await digest.sendEmail()).ok).toBe(false);
  });

  test('far conflicts take nothing from the ring allowance', async () => {
    audit.ringsLeft.mockResolvedValue(0);
    const bucket = new Map();
    notice.collect(bucket, visit('near', '2026-11-03'), 'no_slot', { kind: 'overlap' });
    for (let d = 20; d <= 25; d++) notice.collect(bucket, visit(`f${d}`, `2026-11-${d}`), 'no_slot', { kind: 'overlap' });
    expect(await notice.raiseNotices(bucket, { nowDate: NOW, scanComplete: true })).toBe(0);
    expect(raiseAdminAlert).not.toHaveBeenCalled();
    // The six far ones, and the near one that could not ring yet: it stays
    // listed (tracked and re-read) until its notice is written.
    const digest = deliverOpsDigest.mock.calls[0][0];
    expect(digest.count).toBe(7);
    expect(digest.itemKeys).toContain('near:2026-11-03');
    // The copy says which ones ring when: the near one is not "more than 2 weeks out".
    expect(digest.headline).toBe('Schedule — 7 double bookings not alerted yet');
    expect(digest.summary).toBe('1 within 2 weeks rings on a later dispatch run. 6 ring once they are 2 weeks out.');
    expect(digest.summary.length).toBeLessThanOrEqual(110);
  });

  test("an internal test customer's conflict is never listed, far or waiting for a notice", async () => {
    const { INTERNAL_TEST_CUSTOMER_IDS } = require('../services/internal-test-customers');
    const demo = (id, date) => ({ id, customer_id: INTERNAL_TEST_CUSTOMER_IDS[0], scheduled_date: date });
    const bucket = new Map();
    // The allowance skips the demo account's near conflict, so its notice is never written.
    notice.collect(bucket, demo('demo-near', '2026-11-03'), 'no_slot', { kind: 'overlap' });
    notice.collect(bucket, demo('demo-far', '2026-11-20'), 'no_slot', { kind: 'overlap' });
    await notice.raiseNotices(bucket, { nowDate: NOW, scanComplete: true });
    expect(raiseAdminAlert).not.toHaveBeenCalled();
    expect(deliverOpsDigest).not.toHaveBeenCalled();
    expect(retireIfClean).toHaveBeenCalledTimes(1);
  });

  test('a near conflict whose notice stands is not listed; one whose write failed is', async () => {
    audit.standingNoticeKeys.mockResolvedValue(new Set(['auto-dispatch-needs-person:stands:2026-11-03']));
    raiseAdminAlert.mockImplementation(async (_category, spec) => {
      if (spec.subject.id === 'fails') throw new Error('down');
      return { id: 1 };
    });
    const bucket = new Map();
    notice.collect(bucket, visit('stands', '2026-11-03'), 'no_slot', { kind: 'overlap' });
    notice.collect(bucket, visit('fails', '2026-11-04'), 'no_slot', { kind: 'overlap' });
    notice.collect(bucket, visit('far', '2026-11-20'), 'no_slot', { kind: 'overlap' });
    await notice.raiseNotices(bucket, { nowDate: NOW, scanComplete: true });
    expect(deliverOpsDigest.mock.calls[0][0]).toMatchObject({
      itemKeys: ['fails:2026-11-04', 'far:2026-11-20'],
      headline: 'Schedule — 2 double bookings not alerted yet',
      summary: '1 within 2 weeks rings on a later dispatch run. 1 rings once it is 2 weeks out.',
    });
  });

  test('the list keeps at most the digest key cap, soonest first, and says how many more', async () => {
    mockDigest.MAX_ITEM_KEYS = 2;
    try {
      const bucket = new Map();
      for (const d of [20, 21, 22, 23]) notice.collect(bucket, visit(`f${d}`, `2026-11-${d}`), 'no_slot', { kind: 'overlap' });
      await notice.raiseNotices(bucket, { nowDate: NOW, scanComplete: true });
      const digest = deliverOpsDigest.mock.calls[0][0];
      expect(digest.count).toBe(4);
      expect(digest.text).toContain('And 2 more after the last date above.');
      expect(digest.text).not.toContain('Nov 22');
      // Every one past the cap: in the change fingerprint (itemKeys -> itemSetHash) and in the re-read set.
      const every = ['f20:2026-11-20', 'f21:2026-11-21', 'f22:2026-11-22', 'f23:2026-11-23'];
      expect(digest.itemKeys).toEqual(every);
      expect(digest.metadata.farVisits).toEqual(every);
    } finally {
      mockDigest.MAX_ITEM_KEYS = 500;
    }
  });

  test('a run with no far conflict retires the Activity row', async () => {
    const bucket = new Map();
    notice.collect(bucket, visit('near', '2026-11-03'), 'no_slot', { kind: 'overlap' });
    await notice.raiseNotices(bucket, { nowDate: NOW, scanComplete: true });
    expect(deliverOpsDigest).not.toHaveBeenCalled();
    expect(retireIfClean).toHaveBeenCalledWith('auto-dispatch-far-conflicts', { lockKey: 'ops-digest:auto-dispatch-far-conflicts' });
  });

  test('no in-app Activity feed: every conflict rings as before, no list', async () => {
    inAppEnabled.mockReturnValue(false);
    const bucket = new Map();
    notice.collect(bucket, visit('far', '2026-11-20'), 'no_slot', { kind: 'overlap' });
    expect(await notice.raiseNotices(bucket, { nowDate: NOW, scanComplete: true })).toBe(1);
    expect(raiseAdminAlert.mock.calls[0][2].dedupeKey).toBe('auto-dispatch-needs-person:far:2026-11-20');
    expect(deliverOpsDigest).not.toHaveBeenCalled();
    // Any list left from before retires.
    expect(retireIfClean).toHaveBeenCalledTimes(1);
  });

  test("a line names the customer when the name is known", async () => {
    const { fitAction } = jest.requireActual('../services/admin-alert-names');
    audit.namedVisitAction.mockImplementation(async (_id, templates) => fitAction('Schedule', 'Sample Tester', templates));
    const bucket = new Map();
    notice.collect(bucket, visit('far', '2026-11-20'), 'no_slot', { kind: 'overlap' });
    await notice.raiseNotices(bucket, { nowDate: NOW, scanComplete: true });
    expect(deliverOpsDigest.mock.calls[0][0].text).toContain("Nov 20: Sample Tester's visit overlaps another stop.");
    audit.namedVisitAction.mockImplementation(async (_id, _templates, generic) => generic);
  });

  test('an incomplete conflict scan leaves the list as it is: no refresh, no retire; far conflicts still do not ring', async () => {
    const bucket = new Map();
    notice.collect(bucket, visit('near', '2026-11-03'), 'no_slot', { kind: 'overlap' });
    notice.collect(bucket, visit('far', '2026-11-20'), 'no_slot', { kind: 'overlap' });
    expect(await notice.raiseNotices(bucket, { nowDate: NOW, scanComplete: false })).toBe(1);
    expect(deliverOpsDigest).not.toHaveBeenCalled();
    expect(retireIfClean).not.toHaveBeenCalled();
    expect(raiseAdminAlert.mock.calls.map(([, , opts]) => opts.dedupeKey)).toEqual(['auto-dispatch-needs-person:near:2026-11-03']);
    // The default is incomplete: no caller retires the list by forgetting the flag.
    await notice.raiseNotices(new Map(), { nowDate: NOW });
    expect(retireIfClean).not.toHaveBeenCalled();
  });

  test('farListedVisitIds reads the standing list: its visits, none, too long to key, unreadable', async () => {
    const conn = (row, fail = false) => jest.fn(() => {
      const q = { where: () => q, whereRaw: () => q, orderBy: () => q, first: async () => { if (fail) throw new Error('db down'); return row; } };
      return q;
    });
    expect(await notice.farListedVisitIds(conn({ metadata: { itemKeys: ['a:2026-11-20', 'b:2026-11-21', 'a:2026-11-27'] } })))
      .toEqual(['a', 'b']);
    // The uncapped set wins over ops-digest's capped itemKeys.
    expect(await notice.farListedVisitIds(conn({ metadata: { itemKeys: null, farVisits: ['a:2026-11-20', 'c:2026-12-01'] } })))
      .toEqual(['a', 'c']);
    expect(await notice.farListedVisitIds(conn(undefined))).toEqual([]);
    // No stored keys is not a freeze: read as empty; the next complete scan rewrites the list.
    expect(await notice.farListedVisitIds(conn({ metadata: { itemKeys: null, count: 600 } }))).toEqual([]);
    expect(await notice.farListedVisitIds(conn(null, true))).toBeNull();
  });

  test('no Activity feed with a list standing: a conflict whose notice could not be written stays listed; then the list retires', async () => {
    inAppEnabled.mockReturnValue(false);
    const listSpy = jest.spyOn(notice, 'farListedVisitIds').mockResolvedValue(['held']);
    try {
      audit.ringsLeft.mockResolvedValue(0);
      const bucket = new Map();
      notice.collect(bucket, visit('held', '2026-11-20'), 'no_slot', { kind: 'overlap' });
      expect(await notice.raiseNotices(bucket, { nowDate: NOW, scanComplete: true })).toBe(0);
      // No Activity feed, every conflict rings when the allowance allows: none is "2 weeks out".
      expect(deliverOpsDigest.mock.calls[0][0]).toMatchObject({
        itemKeys: ['held:2026-11-20'],
        headline: 'Schedule — 1 double booking not alerted yet',
        summary: 'Each one rings as a dispatch alert on a later dispatch run.',
      });
      expect(retireIfClean).not.toHaveBeenCalled();
      // The next run's notice is written: the list retires.
      deliverOpsDigest.mockClear();
      audit.ringsLeft.mockResolvedValue(10);
      expect(await notice.raiseNotices(bucket, { nowDate: NOW, scanComplete: true })).toBe(1);
      expect(deliverOpsDigest).not.toHaveBeenCalled();
      expect(retireIfClean).toHaveBeenCalledTimes(1);
    } finally {
      listSpy.mockRestore();
    }
  });

  test('no Activity feed with a list standing: an internal test customer\'s conflict does not keep it standing', async () => {
    inAppEnabled.mockReturnValue(false);
    const { INTERNAL_TEST_CUSTOMER_IDS } = require('../services/internal-test-customers');
    const listSpy = jest.spyOn(notice, 'farListedVisitIds').mockResolvedValue(['demo']);
    try {
      const bucket = new Map();
      notice.collect(bucket, { id: 'demo', customer_id: INTERNAL_TEST_CUSTOMER_IDS[0], scheduled_date: '2026-11-20' }, 'no_slot', { kind: 'overlap' });
      await notice.raiseNotices(bucket, { nowDate: NOW, scanComplete: true });
      expect(deliverOpsDigest).not.toHaveBeenCalled();
      expect(retireIfClean).toHaveBeenCalledTimes(1);
    } finally {
      listSpy.mockRestore();
    }
  });

  test('no Activity feed and no list standing: a notice that could not be written starts no list', async () => {
    inAppEnabled.mockReturnValue(false);
    const listSpy = jest.spyOn(notice, 'farListedVisitIds').mockResolvedValue([]);
    try {
      audit.ringsLeft.mockResolvedValue(0);
      const bucket = new Map();
      notice.collect(bucket, visit('held', '2026-11-20'), 'no_slot', { kind: 'overlap' });
      await notice.raiseNotices(bucket, { nowDate: NOW, scanComplete: true });
      expect(deliverOpsDigest).not.toHaveBeenCalled();
    } finally {
      listSpy.mockRestore();
    }
  });

  test('a failed list is logged and the near notices still ring', async () => {
    deliverOpsDigest.mockRejectedValueOnce(new Error('down'));
    const bucket = new Map();
    notice.collect(bucket, visit('near', '2026-11-03'), 'no_slot', { kind: 'overlap' });
    notice.collect(bucket, visit('far', '2026-11-20'), 'no_slot', { kind: 'overlap' });
    expect(await notice.raiseNotices(bucket, { nowDate: NOW, scanComplete: true })).toBe(1);
  });

  test('retireResolvedAfterChange clears same-day repaired overlaps, keeps real conflicts, and fails closed on read error', async () => {
    audit.retireResolvedNotices.mockClear();
    const openNotices = [
      { metadata: { scheduledServiceId: 'v-clear', scheduledDate: '2026-12-04' } },
      { metadata: { scheduledServiceId: 'v-still', scheduledDate: '2026-12-04' } },
      { metadata: { scheduledServiceId: 'v-err', scheduledDate: '2026-12-04' } },
      { metadata: { scheduledServiceId: 'v-other-day', scheduledDate: '2026-12-09' } },
    ];
    const visits = [
      { id: 'v-clear', scheduled_date: '2026-12-04', window_start: '10:00:00', status: 'confirmed' },
      { id: 'v-still', scheduled_date: '2026-12-04', window_start: '08:00:00', status: 'confirmed' },
      { id: 'v-err', scheduled_date: '2026-12-04', window_start: '09:00:00', status: 'confirmed' },
    ];
    const conn = jest.fn((table) => {
      const q = {
        where: () => q,
        whereNot: () => q,
        whereNull: () => q,
        whereNotNull: () => q,
        whereRaw: () => q,
        whereIn: () => q,
        select: async () => (table === 'notifications' ? openNotices : visits),
      };
      return q;
    });
    const readConflict = jest.fn(async (svc) => {
      if (svc.id === 'v-clear') return null;
      if (svc.id === 'v-still') return { kind: 'overlap' };
      throw new Error('conflict read failed');
    });

    await notice.retireResolvedAfterChange({ dates: ['2026-12-04'], nowDate: NOW, conn, readConflict });
    expect(readConflict).toHaveBeenCalledTimes(3);
    expect(audit.retireResolvedNotices).toHaveBeenCalledTimes(1);
    const [spec] = audit.retireResolvedNotices.mock.calls[0];
    const q = { whereRaw: jest.fn(() => q), whereIn: jest.fn(() => q), whereNotIn: jest.fn(() => q) };
    spec.stillOpen(q);
    expect(q.whereNotIn).toHaveBeenCalledWith('s.id', ['v-clear']);
  });
});
