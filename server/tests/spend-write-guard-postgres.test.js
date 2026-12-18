'use strict';
const crypto = require('crypto');
const knex = require('knex');
const { SETTING_PREFIX, recordShadowUsage, findRecentSpendWriteBreaches } = require('../services/spend-write-guard');

const SKIP = !process.env.DATABASE_URL;

function parseSafeLocalTestDb(urlStr) {
  const parsed = new URL(urlStr);
  const hostOk = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  const database = parsed.pathname.replace(/^\//, '');
  const dbOk = database === 'waves_test' || /^waves_qa_[0-9a-f]{32}$/.test(database);
  if (!hostOk || !dbOk) throw new Error(`Refusing non-local test DB: ${parsed.hostname}/${database}`);
  return {
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : 5432,
    user: decodeURIComponent(parsed.username || ''),
    password: decodeURIComponent(parsed.password || ''),
    database,
  };
}

(SKIP ? describe.skip : describe)('spend-write-guard (PostgreSQL single-statement upsert)', () => {
  let db;
  const runSuffix = crypto.randomBytes(6).toString('hex');
  const laneKey = `llm:pg_guard_${runSuffix}`;
  const settingKey = `${SETTING_PREFIX}${laneKey}`;

  beforeAll(async () => {
    const connection = parseSafeLocalTestDb(process.env.DATABASE_URL);
    db = knex({ client: 'pg', connection, pool: { min: 1, max: 4 } });
  });

  afterAll(async () => {
    if (db) {
      await db('system_settings').where({ key: settingKey }).del().catch(() => {});
      await db.destroy();
    }
  });

  test('atomically increments across concurrent calls, rolls over on new ET day, and recovers from malformed JSON', async () => {
    const day1 = new Date('2026-12-15T15:00:00Z');
    const results = await Promise.all(
      Array.from({ length: 10 }, () => recordShadowUsage(laneKey, { now: day1, conn: db })),
    );
    expect(results.every((r) => r.allowed && r.shadowed && r.day === '2026-12-15')).toBe(true);
    const counts = results.map((r) => r.count).sort((a, b) => a - b);
    expect(counts).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    // Rollover to next ET day resets cleanly to 1
    const day2 = new Date('2026-12-16T15:00:00Z');
    const rolled = await recordShadowUsage(laneKey, { now: day2, conn: db });
    expect(rolled).toMatchObject({ day: '2026-12-16', count: 1, breached: false });

    // Corrupted pre-existing value resets cleanly without throwing
    await db('system_settings').where({ key: settingKey }).update({ value: '{broken-json' });
    const recovered = await recordShadowUsage(laneKey, { now: day2, conn: db });
    expect(recovered).toMatchObject({ day: '2026-12-16', count: 1 });

    // Simulate daily cap breach on day2, then roll over to day3 BEFORE morning sweep
    await db('system_settings').where({ key: settingKey }).update({
      value: JSON.stringify({ day: '2026-12-16', count: 500, cap: 500, runExceeded: 0, ageExceeded: 0, prev: null }),
    });
    const breached = await recordShadowUsage(laneKey, { now: day2, conn: db });
    expect(breached).toMatchObject({ day: '2026-12-16', count: 501, dayExceeded: true, breached: true });

    const foundDay2 = await findRecentSpendWriteBreaches(db, { now: day2 });
    expect(foundDay2.itemKeys).toContain(`2026-12-16:${laneKey}:day`);

    // First and second calls on day3 (00:05 ET & 00:10 ET) must preserve day2's breach for the 6:55 AM sweep
    const day3Early = new Date('2026-12-17T05:05:00Z');
    const day3Second = new Date('2026-12-17T05:10:00Z');
    const r3a = await recordShadowUsage(laneKey, { now: day3Early, conn: db });
    const r3b = await recordShadowUsage(laneKey, { now: day3Second, conn: db });
    expect(r3a).toMatchObject({ day: '2026-12-17', count: 1, breached: false });
    expect(r3b).toMatchObject({ day: '2026-12-17', count: 2, breached: false });

    // Out-of-order late write from day2 arriving AFTER day3 rollover must increment prev without wiping day3 or day2
    const lateDay2 = await recordShadowUsage(laneKey, { now: day2, conn: db });
    expect(lateDay2).toMatchObject({ day: '2026-12-16', count: 502, dayExceeded: true, breached: true });
    const rowAfterLate = await db('system_settings').where({ key: settingKey }).first('value');
    const parsedAfterLate = JSON.parse(rowAfterLate.value);
    expect(parsedAfterLate).toMatchObject({ day: '2026-12-17', count: 2 });
    expect(parsedAfterLate.prev).toMatchObject({ day: '2026-12-16', count: 502 });

    // Even older stale write (day1 arriving during day3) must not overwrite day3 or day2
    await recordShadowUsage(laneKey, { now: day1, conn: db });
    const rowAfterStale = await db('system_settings').where({ key: settingKey }).first('value');
    const parsedAfterStale = JSON.parse(rowAfterStale.value);
    expect(parsedAfterStale).toMatchObject({ day: '2026-12-17', count: 2 });
    expect(parsedAfterStale.prev).toMatchObject({ day: '2026-12-16', count: 502 });

    const foundDay3Morning = await findRecentSpendWriteBreaches(db, { now: new Date('2026-12-17T11:55:00Z') });
    expect(foundDay3Morning.itemKeys).toContain(`2026-12-16:${laneKey}:day`);
    expect(foundDay3Morning.itemKeys).not.toContain(`2026-12-17:${laneKey}:day`);

    // By day4, day2 ages out cleanly when day4 rolls over
    const day4 = new Date('2026-12-18T15:00:00Z');
    await recordShadowUsage(laneKey, { now: day4, conn: db });
    const foundDay4 = await findRecentSpendWriteBreaches(db, { now: day4 });
    expect(foundDay4.itemKeys).not.toContain(`2026-12-16:${laneKey}:day`);
  });
});
