jest.mock('../models/db', () => {
  // Callable knex mock: db('job_health') feeds the job-health recorder,
  // db.client feeds the advisory-lock plumbing.
  const builder = {
    insert: jest.fn(() => builder),
    onConflict: jest.fn(() => builder),
    merge: jest.fn(async () => undefined),
    where: jest.fn(() => builder),
    update: jest.fn(async () => 1),
  };
  const fn = jest.fn(() => builder);
  fn.client = {
    acquireConnection: jest.fn(),
    releaseConnection: jest.fn(),
  };
  fn.raw = jest.fn((sql) => ({ __raw: sql }));
  fn.__builder = builder;
  return fn;
});
jest.mock('node-cron', () => ({ schedule: jest.fn() }));
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const db = require('../models/db');
const logger = require('../services/logger');
const {
  runExclusive, holdLockSlot, lockHeldByAnySession, recordJobStart, recordJobEnd,
} = require('../utils/cron-lock');

function mockConnection(lockGranted) {
  return {
    query: jest.fn(async ({ text }) => {
      if (text.includes('pg_try_advisory_lock')) {
        return { rows: [{ locked: lockGranted }] };
      }
      return { rows: [] };
    }),
  };
}

const healthCalls = (conn) =>
  conn.query.mock.calls.map(([arg]) => arg).filter((arg) => arg.text.includes('job_health'));

describe('cron-lock non-mutating lease probe', () => {
  beforeEach(() => jest.clearAllMocks());

  test('uses an injected transaction instead of checking out through the global pool', async () => {
    const trx = {
      raw: jest.fn(async () => ({ rows: [{ held: true }] })),
    };

    await expect(lockHeldByAnySession('qualification:run-1', trx)).resolves.toBe(true);
    expect(trx.raw).toHaveBeenCalledWith(expect.stringContaining('FROM pg_locks'), [
      'cron:qualification:run-1',
    ]);
    expect(db.raw).not.toHaveBeenCalled();
  });
});

describe('cron-lock runExclusive', () => {
  beforeEach(() => jest.clearAllMocks());

  test('runs the body and unlocks when the lease is acquired', async () => {
    const conn = mockConnection(true);
    db.client.acquireConnection.mockResolvedValue(conn);

    const body = jest.fn().mockResolvedValue({ sent: 3 });
    const result = await runExclusive('test-job', body);

    expect(body).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ sent: 3 });
    const calls = conn.query.mock.calls.map(([arg]) => arg.text);
    expect(calls.some((t) => t.includes('pg_try_advisory_lock'))).toBe(true);
    expect(calls.some((t) => t.includes('pg_advisory_unlock'))).toBe(true);
    expect(db.client.releaseConnection).toHaveBeenCalledWith(conn);
  });

  test('skips the body when another holder has the lease', async () => {
    const conn = mockConnection(false);
    db.client.acquireConnection.mockResolvedValue(conn);

    const body = jest.fn();
    const result = await runExclusive('test-job', body);

    expect(body).not.toHaveBeenCalled();
    expect(result).toEqual({ skipped: true, reason: 'lease_held' });
    // No unlock for a lock we never held.
    const calls = conn.query.mock.calls.map(([arg]) => arg.text);
    expect(calls.some((t) => t.includes('pg_advisory_unlock'))).toBe(false);
    expect(db.client.releaseConnection).toHaveBeenCalledWith(conn);
  });

  test('unlocks and releases even when the body throws', async () => {
    const conn = mockConnection(true);
    db.client.acquireConnection.mockResolvedValue(conn);

    await expect(
      runExclusive('test-job', async () => { throw new Error('boom'); }),
    ).rejects.toThrow('boom');

    const calls = conn.query.mock.calls.map(([arg]) => arg.text);
    expect(calls.some((t) => t.includes('pg_advisory_unlock'))).toBe(true);
    expect(db.client.releaseConnection).toHaveBeenCalledWith(conn);
  });

  test('flags the connection for destruction when unlock fails', async () => {
    const conn = {
      query: jest.fn(async ({ text }) => {
        if (text.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
        if (text.includes('pg_advisory_unlock')) throw new Error('connection reset');
        return { rows: [] };
      }),
    };
    db.client.acquireConnection.mockResolvedValue(conn);

    const result = await runExclusive('test-job', async () => 'ok');

    expect(result).toBe('ok');
    // A session that may still hold the advisory lock must not be reused
    // by the pool — knex destroys connections with __knex__disposed set.
    expect(conn.__knex__disposed).toMatch(/unlock failed/);
    expect(db.client.releaseConnection).toHaveBeenCalledWith(conn);
  });

  test('over-cap jobs WAIT for a slot without a connection — and never drop the tick', async () => {
    const conn = mockConnection(true);
    db.client.acquireConnection.mockResolvedValue(conn);

    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const herd = Array.from({ length: 8 }, (_, i) =>
      runExclusive(`herd-${i}`, () => gate, { recordHealth: false, waitForSlot: true }));

    // 9th distinct scheduled job while 8 scheduled slots are pinned (2 of 10
    // reserved for interactive HTTP routes): it must wait without a connection.
    const overflowBody = jest.fn(async () => 'billed');
    const overflow = runExclusive('billing-monthly', overflowBody, { recordHealth: false, waitForSlot: true });
    await new Promise((resolve) => setImmediate(resolve));
    expect(overflowBody).not.toHaveBeenCalled();
    // No 9th scheduled pool connection was checked out while waiting.
    expect(db.client.acquireConnection).toHaveBeenCalledTimes(8);

    // Interactive HTTP lock STILL succeeds using one of the 2 reserved slots
    // even while scheduled crons are at their cap.
    const interactiveBody = jest.fn(async () => 'sent-now');
    await expect(runExclusive('review-send:cust-99', interactiveBody, { recordHealth: false })).resolves.toBe('sent-now');
    expect(interactiveBody).toHaveBeenCalledTimes(1);

    release('swept');
    await expect(Promise.all(herd)).resolves.toEqual(Array(8).fill('swept'));
    // The waiter gets the freed slot and runs to completion.
    await expect(overflow).resolves.toBe('billed');
    expect(overflowBody).toHaveBeenCalledTimes(1);

    // Slots are returned: the next tick runs normally.
    const after = await runExclusive('after-herd', async () => 'ran', { recordHealth: false, waitForSlot: true });
    expect(after).toBe('ran');
  });

  test('the holder cap scales down with the active pool size (small dev/test pools)', async () => {
    const conn = mockConnection(true);
    db.client.acquireConnection.mockResolvedValue(conn);
    // Dev/test pools max out at 10 -> cap 5 total (3 scheduled + 2 reserved interactive).
    db.client.pool = { max: 10 };
    try {
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const herd = Array.from({ length: 3 }, (_, i) =>
        runExclusive(`small-${i}`, () => gate, { recordHealth: false, waitForSlot: true }));

      const overflowBody = jest.fn(async () => 'ran');
      const overflow = runExclusive('small-overflow', overflowBody, { recordHealth: false, waitForSlot: true });
      await new Promise((resolve) => setImmediate(resolve));
      expect(overflowBody).not.toHaveBeenCalled();
      expect(db.client.acquireConnection).toHaveBeenCalledTimes(3);

      release('swept');
      await expect(Promise.all(herd)).resolves.toEqual(Array(3).fill('swept'));
      await expect(overflow).resolves.toBe('ran');
    } finally {
      delete db.client.pool;
    }
  });

  test("an ACTIVE job's next tick coalesces — it never queues a replay of the sweep", async () => {
    const conn = mockConnection(true);
    db.client.acquireConnection.mockResolvedValue(conn);

    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const first = runExclusive('sms-sweep', () => gate, { recordHealth: false, waitForSlot: true });
    await new Promise((resolve) => setImmediate(resolve));

    // Second tick while the first still runs: it must never rerun the
    // sweep — a queued replay right after the first run releases the
    // advisory lock risks duplicate sends.
    const replayBody = jest.fn();
    // Resolves as soon as the first run's LEASE is known, not when its body
    // finishes — a hung body must not retain every later tick behind it.
    const second = await runExclusive('sms-sweep', replayBody, { recordHealth: false, waitForSlot: true });
    expect(second).toEqual({ skipped: true, reason: 'lease_held' });

    release('swept');
    await expect(first).resolves.toBe('swept');
    expect(replayBody).not.toHaveBeenCalled();
  });

  test('a coalesced tick inherits a leaseless outcome and does the work itself', async () => {
    const conn = mockConnection(true);
    // First run gets its slot but its connection acquire FAILS — it never
    // held the lease, so its work was not done. The overlapping tick must
    // not report lease_held over a run that ran nothing (deploy overlap on
    // a once-daily job would drop both invocations).
    let failAcquire;
    const pendingAcquire = new Promise((resolve, reject) => { failAcquire = reject; });
    db.client.acquireConnection
      .mockReturnValueOnce(pendingAcquire)
      .mockResolvedValue(conn);

    const firstBody = jest.fn();
    const first = runExclusive('billing-monthly', firstBody, { recordHealth: false, waitForSlot: true });
    await new Promise((resolve) => setImmediate(resolve));

    const secondBody = jest.fn(async () => 'billed');
    const second = runExclusive('billing-monthly', secondBody, { recordHealth: false, waitForSlot: true });
    await new Promise((resolve) => setImmediate(resolve));

    failAcquire(new Error('pool exhausted'));
    await expect(first).resolves.toEqual({ skipped: true, reason: 'no_connection' });
    await expect(second).resolves.toBe('billed');
    expect(firstBody).not.toHaveBeenCalled();
    expect(secondBody).toHaveBeenCalledTimes(1);
  });

  test('a coalesced tick retries when the in-flight run threw BEFORE holding the lease', async () => {
    // The try-lock query itself fails (connection reset mid-acquire): the
    // first run throws with no body executed. That is a machinery failure,
    // not "covered" — the overlapping tick must run the job.
    let failLock;
    const pendingLock = new Promise((resolve, reject) => { failLock = reject; });
    const brokenConn = { query: jest.fn(() => pendingLock) };
    const goodConn = mockConnection(true);
    db.client.acquireConnection
      .mockResolvedValueOnce(brokenConn)
      .mockResolvedValue(goodConn);

    const firstBody = jest.fn();
    const first = runExclusive('billing-monthly', firstBody, { recordHealth: false, waitForSlot: true });
    await new Promise((resolve) => setImmediate(resolve));
    const secondBody = jest.fn(async () => 'billed');
    const second = runExclusive('billing-monthly', secondBody, { recordHealth: false, waitForSlot: true });
    await new Promise((resolve) => setImmediate(resolve));

    failLock(new Error('connection terminated'));
    await expect(first).rejects.toThrow('connection terminated');
    await expect(second).resolves.toBe('billed');
    expect(firstBody).not.toHaveBeenCalled();
    expect(secondBody).toHaveBeenCalledTimes(1);
  });

  test('a coalesced tick stays coalesced when the in-flight BODY threw (lease was held)', async () => {
    const conn = mockConnection(true);
    db.client.acquireConnection.mockResolvedValue(conn);
    let failBody;
    const gate = new Promise((resolve, reject) => { failBody = reject; });

    const first = runExclusive('sms-sweep', () => gate, { recordHealth: false, waitForSlot: true });
    await new Promise((resolve) => setImmediate(resolve));
    const replayBody = jest.fn();
    const second = runExclusive('sms-sweep', replayBody, { recordHealth: false, waitForSlot: true });

    failBody(new Error('provider 500'));
    await expect(first).rejects.toThrow('provider 500');
    await expect(second).resolves.toEqual({ skipped: true, reason: 'lease_held' });
    expect(replayBody).not.toHaveBeenCalled();
  });

  test('a coalesced retry keeps the ORIGINAL deadline — it never runs late after a timeout', async () => {
    jest.useFakeTimers();
    try {
      const conn = mockConnection(true);
      db.client.acquireConnection.mockResolvedValue(conn);

      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const herd = Array.from({ length: 8 }, (_, i) =>
        runExclusive(`herd-${i}`, () => gate, { recordHealth: false, waitForSlot: true }));
      await Promise.resolve();

      const firstBody = jest.fn();
      const first = runExclusive('billing-monthly', firstBody, { recordHealth: false, waitForSlot: true });
      await jest.advanceTimersByTimeAsync(1000);
      // A second tick coalesces behind the first (deadline fixed at ITS
      // arrival, ~1s after the first).
      const secondBody = jest.fn(async () => 'billed-late');
      const secondArrivedAt = Date.now();
      const second = runExclusive('billing-monthly', secondBody, { waitForSlot: true });

      // Both deadlines pass with the cap still full; the first times out.
      await jest.advanceTimersByTimeAsync(10 * 60 * 1000);
      await expect(first).resolves.toEqual({ skipped: true, reason: 'no_connection' });
      // The second inherits no_connection and retries — but its own
      // deadline has passed too, so it must NOT start a fresh 10-minute
      // wait and run whenever a slot opens.
      await expect(second).resolves.toEqual({ skipped: true, reason: 'no_connection' });
      // …and its failure record is stamped with its ORIGINAL arrival, not
      // the retry time — so a replica that handled the occurrence near the
      // tick is still recognised as newer and not overwritten.
      const [, bindings] = db.raw.mock.calls.find(([q]) => typeof q === 'string' && q.includes('job_health'));
      expect(bindings[0]).toBe('billing-monthly');
      expect(bindings[1].getTime()).toBe(secondArrivedAt);

      release('swept');
      await expect(Promise.all(herd)).resolves.toEqual(Array(8).fill('swept'));
      expect(firstBody).not.toHaveBeenCalled();
      expect(secondBody).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('a slot timeout is recorded as a FAILED run in job_health', async () => {
    jest.useFakeTimers();
    try {
      const conn = mockConnection(true);
      db.client.acquireConnection.mockResolvedValue(conn);

      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const herd = Array.from({ length: 8 }, (_, i) =>
        runExclusive(`herd-${i}`, () => gate, { recordHealth: false, waitForSlot: true }));
      await Promise.resolve();

      // recordHealth on (a real scheduled job): the lost tick must not
      // leave job_health showing the previous success.
      const late = runExclusive('billing-monthly', jest.fn(), { waitForSlot: true });
      await jest.advanceTimersByTimeAsync(10 * 60 * 1000 + 1);
      await expect(late).resolves.toEqual({ skipped: true, reason: 'no_connection' });

      const [sql, bindings] = db.raw.mock.calls.find(([q]) => typeof q === 'string' && q.includes('job_health'));
      expect(sql).toContain("last_status = 'failed'");
      expect(sql).toMatch(/last_started_at < EXCLUDED\.last_started_at/);
      // The guarded update advances last_started_at so a second pod / a
      // coalesced retry for the same occurrence dedups instead of bumping
      // the failure streak again.
      expect(sql).toMatch(/DO UPDATE SET\s+last_started_at = EXCLUDED\.last_started_at/);
      expect(bindings[0]).toBe('billing-monthly');
      expect(bindings.at(-1)).toContain('no lock slot');

      release('swept');
      await Promise.all(herd);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a queued tick fails (no_connection) instead of running past the wait bound', async () => {
    jest.useFakeTimers();
    try {
      const conn = mockConnection(true);
      db.client.acquireConnection.mockResolvedValue(conn);

      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const herd = Array.from({ length: 8 }, (_, i) =>
        runExclusive(`herd-${i}`, () => gate, { recordHealth: false, waitForSlot: true }));
      await Promise.resolve();

      const lateBody = jest.fn();
      const late = runExclusive('billing-monthly', lateBody, { recordHealth: false, waitForSlot: true });

      // Ten minutes pass with no slot: the tick must FAIL visibly, not run
      // whenever a slot opens — date-sensitive bodies recompute their
      // target date at execution time and would charge the wrong cohort.
      await jest.advanceTimersByTimeAsync(10 * 60 * 1000 + 1);
      await expect(late).resolves.toEqual({ skipped: true, reason: 'no_connection' });
      expect(lateBody).not.toHaveBeenCalled();

      release('swept');
      await expect(Promise.all(herd)).resolves.toEqual(Array(8).fill('swept'));
    } finally {
      jest.useRealTimers();
    }
  });

  test('request-scoped locks (recordHealth: false) use reserved interactive slots and fail fast once full cap is hit', async () => {
    const conn = mockConnection(true);
    db.client.acquireConnection.mockResolvedValue(conn);
    db.client.pool = { max: 10 };
    try {
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const herd = [
        ...Array.from({ length: 3 }, (_, i) =>
          runExclusive(`herd-${i}`, () => gate, { recordHealth: false, waitForSlot: true })),
        ...Array.from({ length: 2 }, (_, i) =>
          runExclusive(`interactive-${i}`, () => gate, { recordHealth: false, waitForSlot: false })),
      ];

      // Full cap (3 scheduled + 2 reserved interactive = 5) is full: a 3rd
      // concurrent admin-route dynamic lock must fail fast without waiting.
      const sendBody = jest.fn(async () => 'sent');
      const denied = await runExclusive('review-send:cust-42', sendBody, { recordHealth: false });
      expect(denied).toEqual({ skipped: true, reason: 'no_connection' });
      expect(sendBody).not.toHaveBeenCalled();
      expect(db.client.acquireConnection).toHaveBeenCalledTimes(5);

      release('swept');
      await Promise.all(herd);

      // Slot free again: it runs, and returns its slot.
      const sent = await runExclusive('review-send:cust-42', sendBody, { recordHealth: false });
      expect(sent).toBe('sent');
      const again = await runExclusive('review-send:cust-43', async () => 'sent-too', { recordHealth: false });
      expect(again).toBe('sent-too');
    } finally {
      delete db.client.pool;
    }
  });

  test('waiting is the default ONLY inside a scheduled cron tick; HTTP paths fail fast', async () => {
    const nodeCron = require('node-cron');
    const scheduledCron = require('../utils/scheduled-cron');
    const conn = mockConnection(true);
    db.client.acquireConnection.mockResolvedValue(conn);

    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const herd = [
      ...Array.from({ length: 8 }, (_, i) =>
        runExclusive(`herd-${i}`, () => gate, { recordHealth: false, waitForSlot: true })),
      ...Array.from({ length: 2 }, (_, i) =>
        runExclusive(`http-hold-${i}`, () => gate, { recordHealth: false, waitForSlot: false })),
    ];
    await new Promise((resolve) => setImmediate(resolve));

    // Same shared entry point, no options — reached from an admin route:
    // must NOT park behind the herd.
    const httpBody = jest.fn(async () => 'ran');
    const fromHttp = await runExclusive('billing-monthly', httpBody);
    expect(fromHttp).toEqual({ skipped: true, reason: 'no_connection' });
    expect(httpBody).not.toHaveBeenCalled();
    expect(scheduledCron.isScheduledTick()).toBe(false);

    // Reached from a cron tick registered through scheduled-cron: waits.
    const tickBody = jest.fn(async () => 'billed');
    let fromTick;
    scheduledCron.schedule('0 8 * * *', async () => {
      expect(scheduledCron.isScheduledTick()).toBe(true);
      fromTick = runExclusive('billing-monthly', tickBody);
    }, { timezone: 'America/New_York' });
    const [expr, wrappedTick, opts] = nodeCron.schedule.mock.calls.at(-1);
    expect(expr).toBe('0 8 * * *');
    expect(opts).toEqual({ recoverMissedExecutions: true, timezone: 'America/New_York' });
    await wrappedTick();
    await new Promise((resolve) => setImmediate(resolve));
    expect(tickBody).not.toHaveBeenCalled(); // waiting, not failed

    // A scheduled sweep that opts out of job_health (link-registry-catchup)
    // is still scheduled work: it waits too.
    const unrecordedBody = jest.fn(async () => 'caught-up');
    let fromUnrecorded;
    scheduledCron.schedule('*/5 * * * *', async () => {
      fromUnrecorded = runExclusive('link-registry-catchup', unrecordedBody, { recordHealth: false });
    });
    await nodeCron.schedule.mock.calls.at(-1)[1]();
    await new Promise((resolve) => setImmediate(resolve));
    expect(unrecordedBody).not.toHaveBeenCalled(); // waiting, not failed

    release('swept');
    await Promise.all(herd);
    await expect(fromTick).resolves.toBe('billed');
    await expect(fromUnrecorded).resolves.toBe('caught-up');

    // Default timezone is enforced at the scheduled-cron boundary and non-ET zones throw.
    scheduledCron.schedule('0 9 * * *', tickBody);
    expect(nodeCron.schedule.mock.calls.at(-1)[2]).toEqual({ recoverMissedExecutions: true, timezone: 'America/New_York' });
    scheduledCron.schedule('0 9 * * *', tickBody, { timezone: undefined });
    expect(nodeCron.schedule.mock.calls.at(-1)[2]).toEqual({ recoverMissedExecutions: true, timezone: 'America/New_York' });
    expect(() => scheduledCron.schedule('0 9 * * *', tickBody, { timezone: 'UTC' })).toThrow(/America\/New_York/);
  });

  test('a lease won AFTER the tick deadline does not run — recorded as a failed run', async () => {
    jest.useFakeTimers();
    try {
      // Slot is free, but the pool acquire stalls past the deadline.
      let giveConn;
      const stalledAcquire = new Promise((resolve) => { giveConn = resolve; });
      db.client.acquireConnection.mockReturnValueOnce(stalledAcquire);
      const conn = mockConnection(true);

      const body = jest.fn(async () => 'snapshotted');
      const run = runExclusive('mrr-month-end', body, { waitForSlot: true });
      await jest.advanceTimersByTimeAsync(10 * 60 * 1000 + 1);
      giveConn(conn);

      await expect(run).resolves.toEqual({ skipped: true, reason: 'no_connection' });
      expect(body).not.toHaveBeenCalled();
      const texts = conn.query.mock.calls.map(([arg]) => arg.text);
      expect(texts.some((x) => x.includes('pg_try_advisory_lock'))).toBe(true);
      expect(texts.some((x) => x.includes('pg_advisory_unlock'))).toBe(true); // lease released
      const fail = healthCalls(conn).find((c) => c.text.includes("last_status = 'failed'"));
      expect(fail.values.at(-1)).toContain('after tick deadline');
      // Conditional: never overwrite a start/success by another replica for
      // the same occurrence — replicas fire within ms of each other, so
      // the comparison tolerates a tick window before this pod's arrival.
      expect(fail.text).toMatch(/last_started_at < EXCLUDED\.last_started_at - interval '60 seconds'/);
      expect(fail.text).toMatch(/last_success_at < EXCLUDED\.last_started_at - interval '60 seconds'/);
      expect(db.client.releaseConnection).toHaveBeenCalledWith(conn);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a tick fired late in the ET day cannot wait past ET midnight', async () => {
    jest.useFakeTimers();
    try {
      const { parseETDateTime } = require('../utils/datetime-et');
      jest.setSystemTime(parseETDateTime('2026-08-31T23:56:00'));
      const conn = mockConnection(true);
      db.client.acquireConnection.mockResolvedValue(conn);

      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const herd = Array.from({ length: 8 }, (_, i) =>
        runExclusive(`herd-${i}`, () => gate, { recordHealth: false, waitForSlot: true }));
      await Promise.resolve();

      const body = jest.fn(async () => 'snapshotted');
      const late = runExclusive('mrr-month-end', body, { recordHealth: false, waitForSlot: true });
      // Only 4 minutes to midnight — the tick fails THEN, not at +10 min.
      await jest.advanceTimersByTimeAsync(4 * 60 * 1000 + 1);
      await expect(late).resolves.toEqual({ skipped: true, reason: 'no_connection' });
      expect(body).not.toHaveBeenCalled();

      release('swept');
      await Promise.all(herd);
    } finally {
      jest.useRealTimers();
    }
  });

  test('the deadline is re-checked right before the body, after the start record', async () => {
    jest.useFakeTimers();
    try {
      let finishStart;
      const conn = {
        query: jest.fn(async ({ text }) => {
          if (text.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
          if (text.includes('INSERT INTO job_health')) return new Promise((resolve) => { finishStart = resolve; });
          return { rows: [] };
        }),
      };
      db.client.acquireConnection.mockResolvedValue(conn);

      const body = jest.fn(async () => 'snapshotted');
      const run = runExclusive('mrr-month-end', body, { waitForSlot: true });
      // (fake timers fake setImmediate too — flush via the timer API)
      await jest.advanceTimersByTimeAsync(1);
      // The start record stalls across the deadline.
      await jest.advanceTimersByTimeAsync(10 * 60 * 1000 + 1);
      finishStart({ rows: [] });

      await expect(run).resolves.toEqual({ skipped: true, reason: 'no_connection' });
      expect(body).not.toHaveBeenCalled();
      const fail = conn.query.mock.calls.map(([a]) => a).find((a) => a.text.includes("last_status = 'failed'"));
      expect(fail.values.at(-1)).toContain('before body start');
      const texts = conn.query.mock.calls.map(([a]) => a.text);
      expect(texts.some((x) => x.includes('pg_advisory_unlock'))).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  test('timer-driven sweeps registered through scheduled-cron run as scheduled ticks', async () => {
    jest.useFakeTimers();
    try {
      const scheduledCron = require('../utils/scheduled-cron');
      const seen = [];
      const timer = scheduledCron.scheduleTimeout(() => seen.push(scheduledCron.isScheduledTick()), 5);
      const interval = scheduledCron.scheduleInterval(() => seen.push(scheduledCron.isScheduledTick()), 7);
      expect(typeof timer.unref).toBe('function'); // index.js chains .unref()
      await jest.advanceTimersByTimeAsync(8);
      clearInterval(interval);
      expect(seen).toEqual([true, true]);
      expect(scheduledCron.isScheduledTick()).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a dead lock session detected by the start record aborts the body (lease is gone)', async () => {
    const conn = {
      query: jest.fn(async ({ text }) => {
        if (text.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
        if (text.includes('INSERT INTO job_health')) throw new Error('Connection terminated unexpectedly');
        return { rows: [] };
      }),
    };
    db.client.acquireConnection.mockResolvedValue(conn);

    const body = jest.fn(async () => 'sent');
    const result = await runExclusive('sms-sweep', body);
    expect(result).toEqual({ skipped: true, reason: 'no_connection' });
    expect(body).not.toHaveBeenCalled();
    expect(conn.__knex__disposed).toMatch(/session lost/);
  });

  test('a ledger-only start-record error (undefined table) stays best-effort — the body runs', async () => {
    const conn = {
      query: jest.fn(async ({ text }) => {
        if (text.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
        if (text.includes('INSERT INTO job_health')) {
          const err = new Error('relation "job_health" does not exist');
          err.code = '42P01';
          throw err;
        }
        return { rows: [] };
      }),
    };
    db.client.acquireConnection.mockResolvedValue(conn);

    const body = jest.fn(async () => 'sent');
    await expect(runExclusive('sms-sweep', body)).resolves.toBe('sent');
    expect(body).toHaveBeenCalledTimes(1);
    expect(conn.__knex__disposed).toBeUndefined();
  });

  test('a cancelled/timed-out start-record query (57014) is recoverable — the body runs', async () => {
    const conn = {
      query: jest.fn(async ({ text }) => {
        if (text.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
        if (text.includes('INSERT INTO job_health')) {
          const err = new Error('canceling statement due to statement timeout');
          err.code = '57014';
          throw err;
        }
        return { rows: [] };
      }),
    };
    db.client.acquireConnection.mockResolvedValue(conn);
    const body = jest.fn(async () => 'billed');
    await expect(runExclusive('billing-monthly', body)).resolves.toBe('billed');
    expect(conn.__knex__disposed).toBeUndefined();
  });

  test('coalesced ticks behind a run that lost the lease to ANOTHER instance skip as lease_held', async () => {
    const conn = mockConnection(false); // other pod holds the advisory lock
    db.client.acquireConnection.mockResolvedValue(conn);
    const a = runExclusive('sms-sweep', jest.fn(), { recordHealth: false, waitForSlot: true });
    const b = runExclusive('sms-sweep', jest.fn(), { recordHealth: false, waitForSlot: true });
    await expect(a).resolves.toEqual({ skipped: true, reason: 'lease_held' });
    await expect(b).resolves.toEqual({ skipped: true, reason: 'lease_held' });
    expect(db.client.acquireConnection).toHaveBeenCalledTimes(1); // b never retried
  });

  test('nested runExclusive is reentrant — no self-deadlock at the minimum cap', async () => {
    const conn = mockConnection(true);
    db.client.acquireConnection.mockResolvedValue(conn);
    // DB_POOL_MAX floor is 2 → cap 1: the outer job holds the only slot,
    // so a non-reentrant inner call would wait on itself forever.
    db.client.pool = { max: 2 };
    try {
      const result = await runExclusive('outer-job', async () =>
        runExclusive('inner-job', async () => 'nested-ok', { recordHealth: false }),
      { recordHealth: false });
      expect(result).toBe('nested-ok');
      // The nested lock must ride the OUTER session — a second pooled
      // connection at max 2 pins the whole pool before the inner body
      // ever queries it.
      expect(db.client.acquireConnection).toHaveBeenCalledTimes(1);
      const conn = await db.client.acquireConnection.mock.results[0].value;
      const lockCalls = conn.query.mock.calls
        .map(([arg]) => arg)
        .filter((arg) => arg.text.includes('pg_try_advisory_lock'));
      expect(lockCalls.map((c) => c.values[0])).toEqual(['cron:outer-job', 'cron:inner-job']);
      // Owner releases once; the nested call must not double-release.
      expect(db.client.releaseConnection).toHaveBeenCalledTimes(1);
    } finally {
      delete db.client.pool;
    }
  });

  test('a second tick of a job already queued for a slot coalesces into a lease_held skip', async () => {
    const conn = mockConnection(true);
    db.client.acquireConnection.mockResolvedValue(conn);

    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const herd = Array.from({ length: 10 }, (_, i) =>
      runExclusive(`herd-${i}`, () => gate, { recordHealth: false, waitForSlot: true }));

    const queuedBody = jest.fn(async () => 'ran-once');
    const queued = runExclusive('minute-job', queuedBody, { recordHealth: false, waitForSlot: true });
    await new Promise((resolve) => setImmediate(resolve));
    // Cron fires again while the first tick still waits: coalesce, don't
    // stack a backlog of stale ticks behind the queued one.
    const repeatBody = jest.fn();
    const repeat = runExclusive('minute-job', repeatBody, { recordHealth: false, waitForSlot: true });

    release('swept');
    await Promise.all(herd);
    await expect(queued).resolves.toBe('ran-once');
    await expect(repeat).resolves.toEqual({ skipped: true, reason: 'lease_held' });
    expect(queuedBody).toHaveBeenCalledTimes(1);
    expect(repeatBody).not.toHaveBeenCalled();
  });

  test('skips (without throwing) when no DB connection is available', async () => {
    db.client.acquireConnection.mockRejectedValue(new Error('pool exhausted'));

    const body = jest.fn();
    const result = await runExclusive('test-job', body);

    expect(body).not.toHaveBeenCalled();
    expect(result).toEqual({ skipped: true, reason: 'no_connection' });
  });

  describe('a scheduled run that never started is written to job health', () => {
    const missed = () => db.raw.mock.calls.filter(([sql]) => sql.includes("'failed'")).map(([, values]) => [values[0], values[4]]);

    test('when the pool has no connection to give', async () => {
      db.client.acquireConnection.mockRejectedValue(new Error('pool exhausted'));
      await expect(runExclusive('nightly', jest.fn(), { waitForSlot: true })).resolves.toEqual({ skipped: true, reason: 'no_connection' });
      expect(missed()).toEqual([['nightly', expect.stringContaining('pool exhausted')]]);
    });

    test('when the lock check itself fails, and the error still reaches the caller', async () => {
      const conn = { query: jest.fn().mockRejectedValue(new Error('server closed the connection')) };
      db.client.acquireConnection.mockResolvedValue(conn);
      await expect(runExclusive('nightly', jest.fn(), { waitForSlot: true })).rejects.toThrow('server closed the connection');
      expect(missed()).toEqual([['nightly', expect.stringContaining('server closed the connection')]]);
    });

    test('when the session is lost before the job starts', async () => {
      const conn = { query: jest.fn(async ({ text }) => {
        if (text.includes('INSERT INTO job_health')) throw new Error('connection reset');
        return { rows: [{ locked: true }] };
      }) };
      db.client.acquireConnection.mockResolvedValue(conn);
      const body = jest.fn();
      await expect(runExclusive('nightly', body, { waitForSlot: true })).resolves.toEqual({ skipped: true, reason: 'no_connection' });
      expect(body).not.toHaveBeenCalled();
      expect(missed()).toEqual([['nightly', expect.stringContaining('connection reset')]]);
    });

    test('but not when another server is running it, when the job itself fails, or when health is off', async () => {
      db.client.acquireConnection.mockResolvedValue(mockConnection(false));
      await runExclusive('nightly', jest.fn(), { waitForSlot: true });
      db.client.acquireConnection.mockResolvedValue(mockConnection(true));
      await expect(runExclusive('nightly', async () => { throw new Error('body broke'); }, { waitForSlot: true })).rejects.toThrow('body broke');
      db.client.acquireConnection.mockRejectedValue(new Error('pool exhausted'));
      await runExclusive('nightly', jest.fn(), { waitForSlot: true, recordHealth: false });
      expect(missed()).toEqual([]);
    });
  });
});

// #8256: a transaction that pins one pool connection and reads through the pool beside it (a plan mint on a
// pool under four connections) takes its slot from the lock holders' cap. It never waits for one.
describe('cron-lock holdLockSlot (a holder that is not a job lock)', () => {
  // The knexfile floor: a pool of two, so a cap of one.
  beforeEach(() => { jest.clearAllMocks(); db.client.pool = { max: 2 }; });
  afterEach(() => { delete db.client.pool; });
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  test('its slot comes from the lock holders\' cap: while it holds, a scheduled tick waits and a request-scoped lock is skipped', async () => {
    db.client.acquireConnection.mockResolvedValue(mockConnection(true));
    const giveBack = holdLockSlot();
    expect(giveBack).toEqual(expect.any(Function));

    const tickBody = jest.fn(async () => 'swept');
    const tick = runExclusive('tick-behind-a-mint', tickBody, { recordHealth: false, waitForSlot: true });
    await expect(runExclusive('request-behind-a-mint', jest.fn(), { recordHealth: false, waitForSlot: false }))
      .resolves.toEqual({ skipped: true, reason: 'no_connection' });
    await settle();
    // The tick waits with no connection: only the holder pins one.
    expect(tickBody).not.toHaveBeenCalled();
    expect(db.client.acquireConnection).not.toHaveBeenCalled();

    giveBack();
    await expect(tick).resolves.toBe('swept');
  });

  test('it never waits: while a job runs it gets null at once, and the slot once the job has ended', async () => {
    db.client.acquireConnection.mockResolvedValue(mockConnection(true));
    let release;
    const job = runExclusive('long-job', () => new Promise((resolve) => { release = resolve; }), { recordHealth: false, waitForSlot: true });
    await settle();
    expect(holdLockSlot()).toBeNull();

    release('swept');
    await expect(job).resolves.toBe('swept');
    const giveBack = holdLockSlot();
    expect(giveBack).toEqual(expect.any(Function));
    // Still one slot: a request-scoped lock is skipped until the holder gives it back.
    await expect(runExclusive('request-behind-a-mint', jest.fn(), { recordHealth: false, waitForSlot: false }))
      .resolves.toEqual({ skipped: true, reason: 'no_connection' });
    giveBack();
    await expect(runExclusive('after-the-mint', async () => 'ran', { recordHealth: false, waitForSlot: false })).resolves.toBe('ran');
  });
});

describe('cron-lock runExclusive waitForLockMs (opt-in wait for a busy lease)', () => {
  const lockQueries = (conn) => conn.query.mock.calls
    .map(([arg]) => arg).filter((arg) => arg.text.includes('pg_try_advisory_lock'));

  // A held lock that frees after `busyAnswers` busy try-lock answers.
  function connBusyThenFree(busyAnswers) {
    let busyLeft = busyAnswers;
    return {
      query: jest.fn(async ({ text }) => {
        if (text.includes('pg_try_advisory_lock')) {
          if (busyLeft > 0) { busyLeft -= 1; return { rows: [{ locked: false }] }; }
          return { rows: [{ locked: true }] };
        }
        return { rows: [] };
      }),
    };
  }

  beforeEach(() => { jest.clearAllMocks(); jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });

  test('busy lock then free: waits, retries every 15 s, runs the body, unlocks', async () => {
    const conn = connBusyThenFree(3); // first try + two retries busy, the 3rd retry wins
    db.client.acquireConnection.mockResolvedValue(conn);
    const body = jest.fn().mockResolvedValue({ status: 'completed' });

    const pending = runExclusive('wait-job', body, { recordHealth: false, waitForLockMs: 25 * 60 * 1000 });
    await jest.advanceTimersByTimeAsync(14 * 1000);
    expect(body).not.toHaveBeenCalled();
    expect(lockQueries(conn)).toHaveLength(1); // no retry before 15 s
    await jest.advanceTimersByTimeAsync(2 * 1000);
    expect(lockQueries(conn)).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(30 * 1000);

    await expect(pending).resolves.toEqual({ status: 'completed' });
    expect(body).toHaveBeenCalledTimes(1);
    expect(lockQueries(conn)).toHaveLength(4);
    expect(lockQueries(conn).every((q) => q.values[0] === 'cron:wait-job')).toBe(true);
    expect(conn.query.mock.calls.map(([a]) => a.text).some((t) => t.includes('pg_advisory_unlock'))).toBe(true);
    expect(db.client.releaseConnection).toHaveBeenCalledWith(conn);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('lease acquired after waiting'));
  });

  test('busy past the deadline: same lease_held skip shape, body never runs, no unlock', async () => {
    const conn = mockConnection(false);
    db.client.acquireConnection.mockResolvedValue(conn);
    const body = jest.fn();

    const pending = runExclusive('wait-job', body, { recordHealth: false, waitForLockMs: 60 * 1000 });
    await jest.advanceTimersByTimeAsync(61 * 1000);

    await expect(pending).resolves.toEqual({ skipped: true, reason: 'lease_held' });
    expect(body).not.toHaveBeenCalled();
    expect(lockQueries(conn)).toHaveLength(5); // first try + retries at 15, 30, 45, 60 s
    expect(conn.query.mock.calls.map(([a]) => a.text).some((t) => t.includes('pg_advisory_unlock'))).toBe(false);
    expect(db.client.releaseConnection).toHaveBeenCalledWith(conn);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('gave up waiting for the lease'));
  });

  test('option absent: a busy lock skips at once with a single try-lock (unchanged)', async () => {
    const conn = mockConnection(false);
    db.client.acquireConnection.mockResolvedValue(conn);
    const body = jest.fn();

    await expect(runExclusive('wait-job', body, { recordHealth: false })).resolves.toEqual({ skipped: true, reason: 'lease_held' });
    expect(lockQueries(conn)).toHaveLength(1);
    expect(jest.getTimerCount()).toBe(0);
    expect(body).not.toHaveBeenCalled();
  });

  test('a free lock never waits even with the option on', async () => {
    const conn = mockConnection(true);
    db.client.acquireConnection.mockResolvedValue(conn);
    const body = jest.fn().mockResolvedValue('ran');

    await expect(runExclusive('wait-job', body, { recordHealth: false, waitForLockMs: 60 * 1000 })).resolves.toBe('ran');
    expect(lockQueries(conn)).toHaveLength(1);
    expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('waiting up to'));
  });

  test('nested call (the real 4:20 / 4:40 shape) waits on the OUTER session, no second connection', async () => {
    const answers = { 'cron:outer-job': [true], 'cron:inner-job': [false, false, true] };
    const conn = {
      query: jest.fn(async ({ text, values }) => {
        if (text.includes('pg_try_advisory_lock')) return { rows: [{ locked: answers[values[0]].shift() }] };
        return { rows: [] };
      }),
    };
    db.client.acquireConnection.mockResolvedValue(conn);

    const pending = runExclusive('outer-job', async () =>
      runExclusive('inner-job', async () => 'nested-ok', { recordHealth: false, waitForLockMs: 5 * 60 * 1000 }),
    { recordHealth: false });
    await jest.advanceTimersByTimeAsync(40 * 1000);

    await expect(pending).resolves.toBe('nested-ok');
    expect(db.client.acquireConnection).toHaveBeenCalledTimes(1);
    expect(lockQueries(conn).map((q) => q.values[0])).toEqual(['cron:outer-job', 'cron:inner-job', 'cron:inner-job', 'cron:inner-job']);
  });
});

describe('cron-lock job-health recorder', () => {
  beforeEach(() => jest.clearAllMocks());

  test('a successful run records start (upsert) and success end ON THE HELD CONNECTION', async () => {
    const conn = mockConnection(true);
    db.client.acquireConnection.mockResolvedValue(conn);

    await runExclusive('lawn-pricing-sweep', async () => 'ok');

    const writes = healthCalls(conn);
    // Start: upsert with running status
    expect(writes[0].text).toContain('INSERT INTO job_health');
    expect(writes[0].text).toContain('ON CONFLICT (job_name)');
    expect(writes[0].text).toContain("'running'");
    expect(writes[0].values).toEqual(['lawn-pricing-sweep', expect.any(Date)]);
    // End: success clears the failure streak and stamps last_success_at
    expect(writes[1].text).toContain("last_status = 'success'");
    expect(writes[1].text).toContain('consecutive_failures = 0');
    expect(writes[1].text).toContain('last_error = NULL');
    expect(writes[1].values).toEqual(['lawn-pricing-sweep', expect.any(Date), expect.any(Number)]);
  });

  test('NEVER acquires a second pool connection while the lock connection is held', async () => {
    // The regression this file exists to prevent: job_health writes through
    // the shared pool while the advisory-lock connection is pinned let a
    // top-of-hour cron herd drain the pool and self-deadlock (prod outage
    // 08-30: KnexTimeout on /api/pay and /api/auth/refresh).
    const conn = mockConnection(true);
    db.client.acquireConnection.mockResolvedValue(conn);

    await runExclusive('herd-job', async () => 'ok');
    await expect(
      runExclusive('herd-job', async () => { throw new Error('boom'); }),
    ).rejects.toThrow('boom');

    expect(db).not.toHaveBeenCalledWith('job_health');
    expect(db.client.acquireConnection).toHaveBeenCalledTimes(2); // one per run
    expect(healthCalls(conn).length).toBe(4); // both runs recorded on conn
  });

  test('a failing run records the error, increments the streak, and still throws', async () => {
    const conn = mockConnection(true);
    db.client.acquireConnection.mockResolvedValue(conn);

    await expect(
      runExclusive('ga4-sync', async () => { throw new Error('quota exceeded'); }),
    ).rejects.toThrow('quota exceeded');

    const fail = healthCalls(conn).find((c) => c.text.includes("last_status = 'failed'"));
    expect(fail.text).toContain('consecutive_failures = consecutive_failures + 1');
    expect(fail.values).toEqual(['ga4-sync', expect.any(Date), expect.any(Number), 'quota exceeded']);
  });

  test('recorded errors mask phone-number-shaped digit runs (Twilio payload echo)', async () => {
    const conn = mockConnection(true);
    db.client.acquireConnection.mockResolvedValue(conn);

    await expect(
      runExclusive('review-followups', async () => {
        throw new Error("Twilio: The 'To' number +1 (941) 555-0134 is not a valid phone number");
      }),
    ).rejects.toThrow();

    const fail = healthCalls(conn).find((c) => c.text.includes("last_status = 'failed'"));
    const recordedError = fail.values[3];
    expect(recordedError).not.toContain('941');
    expect(recordedError).toContain('[redacted-number]');
  });

  test('recordHealth: false records nothing for dynamic per-entity locks', async () => {
    const conn = mockConnection(true);
    db.client.acquireConnection.mockResolvedValue(conn);

    const result = await runExclusive('review-send:cust-123', async () => 'sent', { recordHealth: false });
    expect(result).toBe('sent');
    expect(healthCalls(conn)).toEqual([]);
    expect(db).not.toHaveBeenCalledWith('job_health');
  });

  test('skipped ticks record nothing', async () => {
    const conn = mockConnection(false);
    db.client.acquireConnection.mockResolvedValue(conn);

    await runExclusive('test-job', jest.fn());
    expect(healthCalls(conn)).toEqual([]);
    expect(db).not.toHaveBeenCalledWith('job_health');
  });

  test('recorder failure never breaks the job (pre-migration safety)', async () => {
    const conn = mockConnection(true);
    db.client.acquireConnection.mockResolvedValue(conn);
    conn.query.mockImplementation(async ({ text }) => {
      if (text.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (text.includes('job_health')) {
        // A real pg schema error carries its SQLSTATE — that is what marks
        // it as a ledger problem rather than a dead session.
        const err = new Error('relation "job_health" does not exist');
        err.code = '42P01';
        throw err;
      }
      return { rows: [] };
    });

    const body = jest.fn().mockResolvedValue({ sent: 2 });
    const result = await runExclusive('test-job', body);

    expect(body).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ sent: 2 });
  });

  test('standalone recorders (no held connection) still write through the pool', async () => {
    // scheduler.js records skipped-tick failures OUTSIDE runExclusive — no
    // pinned connection exists there, so the pool path is correct.
    await recordJobStart('promised-estimate-watcher');
    expect(db).toHaveBeenCalledWith('job_health');
    expect(db.__builder.insert).toHaveBeenCalledWith(expect.objectContaining({
      job_name: 'promised-estimate-watcher', last_status: 'running',
    }));

    await recordJobEnd('promised-estimate-watcher', Date.now(), new Error('tick skipped: no_connection'));
    expect(db.__builder.update).toHaveBeenCalledWith(expect.objectContaining({
      last_status: 'failed',
      last_error: 'tick skipped: no_connection',
    }));
  });
});
