/** The $25 a month limit for glasses builds (services/intelligence-bar/voice-spend.js) against real Postgres.
 * Run with IB_TEST_DATABASE_URL naming an isolated waves_ib_platform_* database (CI: waves_test). */
const databaseUrl = process.env.IB_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
const MODEL = 'claude-voice-spend-test';

suite('voice command spend', () => {
  let db, Spend, previousUrl;
  const NOW = new Date('2026-12-21T15:00:00Z');
  const claim = (over = {}) => Spend.reserve({ lane: 'ib_voice_fast', model: MODEL, maxInputTokens: 1e6, maxOutputTokens: 0, now: NOW, ...over }); // $1
  const spent = (usd, over = {}) => db('voice_command_log').insert({ lane: 'another_glasses_lane', model: 'x', month: '2026-12', reserved_usd: usd, spent_usd: usd, ...over });

  beforeAll(async () => {
    const parsed = new URL(databaseUrl);
    const ci = process.env.CI === 'true' && parsed.hostname === 'localhost' && parsed.pathname === '/waves_test';
    if (!ci && !/^\/waves_ib_platform_[a-z0-9_]+$/.test(parsed.pathname)) throw new Error('An isolated IB development database is required');
    previousUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = databaseUrl;
    db = require('../models/db');
    Spend = require('../services/intelligence-bar/voice-spend');
    await db('llm_model_prices').insert({ model_key: MODEL, provider: 'anthropic', source: 'test', source_model_id: MODEL, input_per_mtok: 1, output_per_mtok: 5, fetched_at: db.fn.now(),
      pricing_tiers: JSON.stringify([{ min_prompt_tokens: 2e6, input_per_mtok: 3, output_per_mtok: 15 }]) }).onConflict('model_key').merge();
  }, 30000);
  beforeEach(() => db('voice_command_log').del());
  afterAll(async () => {
    try {
      await db('voice_command_log').del();
      await db('llm_model_prices').where({ model_key: MODEL }).del();
    } finally {
      await db.destroy(); // whatever the cleanup does: an open pool keeps jest, and its test slot, forever
    }
    if (previousUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previousUrl;
  });

  test('every lane counts, and a call that would pass the limit is refused', async () => {
    await spent(24);
    expect(await claim()).toMatchObject({ reserved: 1 });
    expect(await claim()).toEqual({ refused: 'limit' });
  });
  test('three calls at once cannot share the last dollar', async () => {
    await spent(24);
    // Saving is held until all three calls are under way, so they truly overlap: without the month's lock all three pass.
    const hold = await db.transaction();
    await hold.raw('LOCK TABLE voice_command_log IN SHARE MODE');
    const calls = Promise.all([claim(), claim(), claim()]);
    try {
      const until = Date.now() + 10000;
      for (let waiting = 0; waiting < 3;) {
        if (Date.now() > until) throw new Error('The three calls never overlapped');
        const { rows } = await hold.raw("SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND locktype IN ('relation', 'advisory') AND database = (SELECT oid FROM pg_database WHERE datname = current_database())");
        waiting = rows[0].n;
      }
    } finally { await hold.rollback(); }
    expect((await calls).filter((r) => r.id)).toHaveLength(1);
  }, 30000);
  test('the real cost replaces the reserve; without usage the reserve stays', async () => {
    const [one, two] = [await claim(), await claim()];
    await Spend.settle(one, { input_tokens: 1000, output_tokens: 100 });
    await Spend.settle(two, null);
    const cost = async (id) => Number((await db('voice_command_log').where({ id }).first()).spent_usd);
    expect(await cost(one.id)).toBeCloseTo(0.0015, 6);
    expect(await cost(two.id)).toBe(1);
  });
  test('a long prompt is reserved and settled at the higher rate it bills at', async () => {
    const long = await claim({ maxInputTokens: 2e6 });
    expect(long.reserved).toBe(6);
    await Spend.settle(long, { input_tokens: 2e6, output_tokens: 0 });
    expect(Number((await db('voice_command_log').where({ id: long.id }).first()).spent_usd)).toBe(6);
  });
  test('a call that never settled counts at its reserve', async () => {
    await spent(24.5, { spent_usd: null });
    expect(await claim()).toEqual({ refused: 'limit' });
  });
  test('a new Eastern month starts at zero', async () => {
    await spent(25);
    expect(await claim({ now: new Date('2027-01-01T04:59:00Z') })).toEqual({ refused: 'limit' }); // 11:59 PM on Dec 31
    expect(await claim({ now: new Date('2027-01-01T05:01:00Z') })).toMatchObject({ reserved: 1 });
  });
  test('a model with no price is refused', async () => {
    expect(await claim({ model: 'no-such-model' })).toEqual({ refused: 'unpriced' });
  });
});
