/**
 * The used-up-credit bell against the migrated database: it rings once, stays
 * while the main key pays, clears when a credit key answers, and rings anew.
 */
const SKIP = !process.env.DATABASE_URL;
const describeOrSkip = SKIP ? describe.skip : describe;

describeOrSkip('AI credit used up', () => {
  const { raiseCreditOut, settleCreditOut } = require('../services/llm/credit-out-alert');
  let db;
  const KEY = 'ai-credit-out:anthropic';
  const MARK = 'credit_out_test';
  const T0 = new Date('2026-12-30T15:00:00Z');
  const later = (minutes) => new Date(T0.getTime() + minutes * 60000);
  const bells = () => db('notifications').whereRaw("metadata->>'dedupeKey' = ?", [KEY]);
  const call = (minutes, over) => db('llm_dispatch_log').insert({
    policy: MARK, row_kind: 'call', ok: true, provider: 'anthropic', billed_key: 'credit', created_at: later(minutes), ...over,
  });
  const clean = async () => {
    await bells().del();
    await db('llm_dispatch_log').where({ policy: MARK }).del();
  };

  beforeAll(() => { db = require('../models/db'); });
  beforeEach(clean);
  afterAll(async () => { await clean(); await db.destroy(); });

  test('rings once, holds while the main key pays, clears on a credit call and rings again', async () => {
    expect(await raiseCreditOut('anthropic', { now: T0 })).toMatchObject({ rang: true });
    expect(await raiseCreditOut('anthropic', { now: later(360) })).toMatchObject({ rang: false });
    const [bell] = await bells();
    expect(bell).toMatchObject({ category: 'llm_cost', link: '/admin/agents' });
    expect(bell.title).toBe('System — check Claude spend, its free credit is used up');

    await call(2); // was already running when the credit ended
    await call(60, { billed_key: 'main' });
    await call(60, { ok: false });
    await call(60, { provider: 'openai' });
    expect(await settleCreditOut(db, later(120))).toBe(0);

    await call(180);
    expect(await settleCreditOut(db, later(200))).toBe(1);
    expect(await settleCreditOut(db, later(260))).toBe(0);
    expect(await raiseCreditOut('anthropic', { now: later(400) })).toMatchObject({ rang: true });
    expect(await settleCreditOut(db, later(420))).toBe(0); // the call at 180 is older than this ring
  });
});
