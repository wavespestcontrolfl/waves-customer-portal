// cron-lock.lockHeldByAnySession against real PostgreSQL: the pg_locks read
// must see a session advisory lock another connection holds on the job's
// hashtext key (including a NEGATIVE hash, whose int8 form sets the high
// 32 bits), and must not take the lock itself — a concurrent
// pg_try_advisory_lock still succeeds during the probe.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

postgres('cron-lock against PostgreSQL', () => {
  let db; let holder; let lockHeldByAnySession; let runWithHealth;
  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local database');
    db = require('../models/db');
    ({ lockHeldByAnySession, runWithHealth } = require('../utils/cron-lock'));
    holder = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 1, max: 1 } });
  });
  afterAll(async () => { await holder?.destroy(); await db?.destroy(); });

  test.each(['settle-probe-a', 'settle-probe-b', 'settle-probe-negative-hash-42'])('%s: held while another session holds it, free after release', async (job) => {
    const key = `cron:${job}`;
    expect(await lockHeldByAnySession(job)).toBe(false);
    await holder.raw('SELECT pg_advisory_lock(hashtext(?))', [key]);
    try {
      expect(await lockHeldByAnySession(job)).toBe(true);
    } finally {
      await holder.raw('SELECT pg_advisory_unlock(hashtext(?))', [key]);
    }
    expect(await lockHeldByAnySession(job)).toBe(false);
  });

  test('the probe leaves nothing behind: no advisory lock on the key afterwards, and a real try-lock wins', async () => {
    const key = 'cron:settle-probe-leftover';
    expect(await lockHeldByAnySession('settle-probe-leftover')).toBe(false);
    const locks = await holder.raw(
      "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND ((classid::bigint << 32) | objid::bigint) = hashtext(?)::bigint",
      [key],
    );
    expect(locks.rows[0].n).toBe(0);
    const tryLock = await holder.raw('SELECT pg_try_advisory_lock(hashtext(?)) AS locked', [key]);
    expect(tryLock.rows[0].locked).toBe(true);
    await holder.raw('SELECT pg_advisory_unlock(hashtext(?))', [key]);
  });

  test('runWithHealth records a failure and still throws it, then a good run clears it', async () => {
    const job = 'run-with-health-probe';
    const row = () => db('job_health').where({ job_name: job }).first();
    try {
      await expect(runWithHealth(job, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
      expect(await row()).toMatchObject({ last_status: 'failed', last_error: 'boom', consecutive_failures: 1 });
      // A success in the failure's own minute never hides it, so move the failure back.
      await db('job_health').where({ job_name: job }).update({
        last_started_at: new Date(Date.now() - 120000), last_finished_at: new Date(Date.now() - 119000),
      });
      await expect(runWithHealth(job, async () => 'done')).resolves.toBe('done');
      expect(await row()).toMatchObject({ last_status: 'success', last_error: null, consecutive_failures: 0 });
    } finally {
      await db('job_health').where({ job_name: job }).del();
    }
  });
});
