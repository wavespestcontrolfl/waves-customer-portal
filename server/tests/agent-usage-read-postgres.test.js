/**
 * The Agents usage rows (services/agent-control/usage-read.js) against real
 * PostgreSQL, in a disposable schema (skipped without APP_TEST_DATABASE_URL).
 * Invariants: rows split by lane, serving model and ET day; only live calls and
 * per-turn session rows count; the rows add up to what llm-cost.laneCosts says
 * for the same window; no price means a null cost, never a zero.
 */
const { randomUUID } = require('node:crypto');

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const connection = process.env.APP_TEST_DATABASE_URL;
const postgres = connection ? describe : describe.skip;
const schema = `agent_usage_${randomUUID().replaceAll('-', '')}`;

postgres('usage rows (PostgreSQL)', () => {
  const knex = require('knex');
  const llmCost = require('../services/llm-cost');
  const { resolveWindow } = require('../services/agent-control/hub-read');
  const { readUsage } = require('../services/agent-control/usage-read');
  const NOW = new Date('2026-12-24T15:00:00Z'); // 10 AM ET
  const savedGate = process.env.GATE_LLM_COST_TRACKING;
  let admin;
  let app;

  beforeAll(async () => {
    const target = new URL(connection);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(target.pathname);
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(target.hostname) && target.pathname === '/waves_test';
    if (!privateQa && !ci) throw new Error('Use a private QA or isolated CI database');
    admin = knex({ client: 'pg', connection, pool: { min: 0, max: 1 } });
    await admin.schema.createSchema(schema);
    app = knex({ client: 'pg', connection, searchPath: [schema], pool: { min: 0, max: 2 } });
    await app.schema.createTable('llm_dispatch_log', (t) => {
      t.bigIncrements('id');
      t.string('row_kind', 20).notNullable();
      t.boolean('ok');
      for (const c of ['error_code', 'provider', 'lane_id', 'workload', 'requested_model', 'served_model']) t.string(c, 120);
      for (const c of ['input_tokens', 'cached_input_tokens', 'cache_write_tokens', 'output_tokens', 'reasoning_tokens']) t.integer(c);
      t.timestamp('created_at', { useTz: true }).notNullable();
    });
    await require('../models/migrations/20261230030000_llm_dispatch_log_billed_key').up(app);
    await require('../models/migrations/20261001190000_llm_model_prices').up(app);
    await require('../models/migrations/20261126130000_llm_model_prices_audio_input').up(app);
  });
  beforeEach(async () => {
    process.env.GATE_LLM_COST_TRACKING = 'true';
    await app('llm_dispatch_log').del();
    await app('llm_model_prices').del();
  });
  afterAll(async () => {
    if (savedGate === undefined) delete process.env.GATE_LLM_COST_TRACKING; else process.env.GATE_LLM_COST_TRACKING = savedGate;
    if (admin) await admin.raw(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    if (app) await app.destroy();
    if (admin) await admin.destroy();
  });

  const call = (at, over) => ({
    row_kind: 'call', ok: true, provider: 'gemini', lane_id: 'sms_draft', workload: null, requested_model: 'gemini-3.8-flash', served_model: null,
    input_tokens: 1000, cached_input_tokens: 400, cache_write_tokens: 0, output_tokens: 100, reasoning_tokens: 50, created_at: new Date(at), ...over,
  });
  const price = (key, provider, tiers = null) => ({
    model_key: key, provider, source: 'test', source_model_id: key, input_per_mtok: 1, output_per_mtok: 10, cache_read_per_mtok: 0.5, cache_write_per_mtok: 2, pricing_tiers: tiers, fetched_at: NOW,
  });
  const seed = async () => {
    await app('llm_model_prices').insert([
      price('gemini-3-8-flash', 'gemini', JSON.stringify([{ min_prompt_tokens: 5000, input_per_mtok: 3, output_per_mtok: 30 }])),
      price('gpt-6', 'openai'),
    ]);
    await app('llm_dispatch_log').insert([
      call('2026-12-24T14:00:00Z'),
      call('2026-12-24T14:30:00Z', { ok: false }),
      call('2026-12-24T14:40:00Z', { input_tokens: 6000 }), // long prompt: its own tier, same chart row
      call('2026-12-24T04:59:00Z', { workload: 'live' }), // 11:59 PM ET on the 23rd
      call('2026-12-24T14:00:00Z', { provider: 'openai', requested_model: 'gpt-6', served_model: 'gpt-6', lane_id: 'report' }),
      call('2026-12-24T14:00:00Z', { row_kind: 'session_turn', provider: 'other', requested_model: 'unlisted-model', lane_id: 'report' }),
      call('2026-12-24T14:00:00Z', { workload: 'replay' }),
      call('2026-12-24T14:00:00Z', { row_kind: 'chain' }),
      call('2026-12-24T14:00:00Z', { row_kind: 'session' }),
      call('2026-12-17T14:00:00Z'), // before the 7 days
    ]);
  };

  test('one row per lane, model and ET day, counting live calls only', async () => {
    await seed();
    const out = await readUsage({ window: '7d', now: NOW, conn: app });
    expect(out.window.buckets).toHaveLength(7);
    expect(out.costed).toBe(true);
    const row = (lane, model, t) => out.rows.find((r) => r.lane === lane && r.model === model && r.t === t);
    expect(out.rows).toHaveLength(4);
    // Google reports cached tokens inside input and thoughts beside output; OpenAI reports both inside.
    expect(row('sms_draft', 'gemini-3.8-flash', '2026-12-24')).toMatchObject({ calls: 3, errors: 1, tokens: 1150 + 1150 + 6150, unpricedCalls: 0 });
    expect(row('sms_draft', 'gemini-3.8-flash', '2026-12-23')).toMatchObject({ calls: 1, errors: 0, tokens: 1150 });
    expect(row('report', 'gpt-6', '2026-12-24')).toMatchObject({ calls: 1, tokens: 1100, provider: 'openai' });
    expect(row('report', 'unlisted-model', '2026-12-24')).toMatchObject({ calls: 1, usd: 0, unpricedCalls: 1 });
  });

  test('the rows add up to the per-lane cost the spend check uses', async () => {
    await seed();
    const { from, to } = resolveWindow('7d', NOW);
    const { byLane } = await llmCost.laneCosts(from, to, { conn: app });
    const { rows } = await readUsage({ window: '7d', now: NOW, conn: app });
    for (const lane of ['sms_draft', 'report']) {
      const mine = rows.filter((r) => r.lane === lane);
      expect(mine.reduce((n, r) => n + r.usd, 0)).toBeCloseTo(byLane.get(lane).usd, 5);
      expect(mine.reduce((n, r) => n + r.unpricedCalls, 0)).toBe(byLane.get(lane).unpricedCalls);
      expect(mine.reduce((n, r) => n + r.calls, 0)).toBe(byLane.get(lane).calls);
    }
    expect(byLane.get('sms_draft').usd).toBeGreaterThan(0);
  });

  test('the cost is split by the key that paid, and unmarked calls stay out of both', async () => {
    await app('llm_model_prices').insert([price('gemini-3-8-flash', 'gemini', JSON.stringify([{ min_prompt_tokens: 5000, input_per_mtok: 3, output_per_mtok: 30 }]))]);
    const at = '2026-12-24T14:00:00Z';
    await app('llm_dispatch_log').insert([
      call(at, { billed_key: 'credit' }),
      call(at, { billed_key: 'credit', input_tokens: 6000 }), // read one by one: its own tier
      call(at, { billed_key: 'main' }),
      call(at),
    ]);
    const { rows } = await readUsage({ window: '7d', now: NOW, conn: app });
    expect(rows).toHaveLength(1);
    const one = (600 + 400 * 0.5 + 150 * 10) / 1e6;
    const long = (6000 - 400) * 3 / 1e6 + (400 * 3 + 150 * 30) / 1e6;
    expect(rows[0].mainUsd).toBeCloseTo(one, 6);
    expect(rows[0].creditUsd).toBeCloseTo(one + long, 6);
    expect(rows[0].usd).toBeCloseTo(3 * one + long, 6);
  });

  test('today is split by ET hour; with no prices or the gate off the cost is null', async () => {
    await seed();
    process.env.GATE_LLM_COST_TRACKING = 'false';
    const off = await readUsage({ window: 'today', now: NOW, conn: app });
    expect(off.costed).toBe(false);
    expect(off.rows.map((r) => r.t).every((t) => t === '2026-12-24T09')).toBe(true);
    expect(off.window.buckets.at(-1)).toBe('2026-12-24T10');
    expect(off.rows.every((r) => r.usd === null)).toBe(true);
    process.env.GATE_LLM_COST_TRACKING = 'true';
    await app('llm_model_prices').del();
    expect((await readUsage({ window: 'today', now: NOW, conn: app })).costed).toBe(false);
  });

  test('an unknown window is a 400', async () => {
    await expect(readUsage({ window: 'constructor', now: NOW, conn: app })).rejects.toMatchObject({ status: 400 });
  });
});
