/**
 * DB-backed schema checks for the call-ledger migrations
 * (20260904000010_llm_dispatch_log_call_ledger):
 * the per-call columns on llm_dispatch_log, its new indexes and the heartbeat
 * row_kind backfill semantics.
 *
 * Self-skips without DATABASE_URL (run after `knex migrate:latest`) — the
 * same convention as auto-dispatch-schema.test.js.
 */
const path = require('path');
const SKIP = !process.env.DATABASE_URL;
const describeOrSkip = SKIP ? describe.skip : describe;

const CALL_COLUMNS = [
  'row_kind', 'chain_id', 'lane_id', 'workflow_id', 'agent_version_id', 'workload', 'requested_model', 'served_model',
  'input_tokens', 'cached_input_tokens', 'cache_write_tokens', 'output_tokens', 'reasoning_tokens', 'latency_ms',
  'error_class', 'error_code', 'prompt_version', 'provider_ref', 'work_item_id', 'run_id', 'attempt_id', 'step_id',
  'trace_id', 'span_id', 'parent_span_id', 'billed_key',
];
const INDEXES = ['llm_dispatch_log_lane_created_idx', 'llm_dispatch_log_run_idx', 'llm_dispatch_log_chain_idx', 'llm_dispatch_log_row_kind_created_idx', 'llm_dispatch_log_session_ref_uidx'];

describeOrSkip('llm call ledger schema', () => {
  let knex;

  beforeAll(() => {
    const config = require(path.join(__dirname, '..', 'knexfile.js'));
    knex = require('knex')(config.development || config);
  });

  afterAll(async () => {
    if (knex) await knex.destroy();
    // the recorder under test opened the app's own pool
    try { await require('../models/db').destroy(); } catch { /* never opened */ }
  });

  test('llm_dispatch_log gains the per-call ledger columns; row_kind defaults to chain', async () => {
    const cols = await knex('llm_dispatch_log').columnInfo();
    CALL_COLUMNS.forEach((c) => expect(cols).toHaveProperty(c));
    expect(cols.row_kind.nullable).toBe(false);
    expect(cols.row_kind.defaultValue).toMatch(/chain/);
    expect(cols.chain_id.type).toBe('uuid');
    expect(cols.trace_id.type).toMatch(/char/);
    // the chain-era columns are untouched
    ['policy', 'ok', 'provider', 'model', 'fallback_used', 'failure_reasons', 'created_at'].forEach((c) => expect(cols).toHaveProperty(c));
    // 20260905000060: the session recorder persists the runner's captured start
    expect(cols.started_at).toMatchObject({ nullable: true, type: expect.stringMatching(/timestamp/) });
  });

  test('the ledger indexes exist', async () => {
    const { rows } = await knex.raw("SELECT indexname FROM pg_indexes WHERE tablename = 'llm_dispatch_log'");
    const names = rows.map((r) => r.indexname);
    INDEXES.forEach((i) => expect(names).toContain(i));
  });

  test('session rows are unique per session id and the recorder upserts them atomically — monotone counters, sticky terminal status', async () => {
    // The mocked ledger test can only assert the statement's SHAPE; this proves
    // the raw partial-index conflict target and the GREATEST merge on Postgres.
    const originalFetch = global.fetch;
    const originalGate = process.env.GATE_LLM_CALL_LEDGER;
    process.env.GATE_LLM_CALL_LEDGER = 'true';
    const session = (input, output, status = 'idle') => jest.fn(async () => ({
      ok: true, status: 200, json: async () => ({ id: 'schema_sess', status, model: 'served-m', usage: { input_tokens: input, output_tokens: output } }),
    }));
    const { recordSessionUsage } = require('../services/llm-dispatch-metrics');
    try {
      global.fetch = session(100, 10);
      const first = await recordSessionUsage({ laneId: 'schema_test', sessionId: 'schema_sess', model: 'm' });
      expect(typeof first).toBe('number');
      global.fetch = session(250, 40);
      await expect(recordSessionUsage({ laneId: 'schema_test', sessionId: 'schema_sess', model: 'm' })).resolves.toBe(first);
      // a stale, smaller snapshot landing late must not lower the counters; termination is terminal
      global.fetch = session(120, 12, 'terminated');
      await expect(recordSessionUsage({ laneId: 'schema_test', sessionId: 'schema_sess', model: 'm' })).resolves.toBe(first);
      // …and a delayed PRE-termination snapshot (status idle) cannot resurrect it
      global.fetch = session(200, 30, 'idle');
      await expect(recordSessionUsage({ laneId: 'schema_test', sessionId: 'schema_sess', model: 'm' })).resolves.toBe(first);
      const rows = await knex('llm_dispatch_log').where({ row_kind: 'session', provider_ref: 'schema_sess' });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: first, input_tokens: 250, output_tokens: 40, ok: false, error_code: 'session_terminated', error_class: 'infrastructure', served_model: 'served-m' });
      await expect(knex('llm_dispatch_log').insert({ policy: 'x', ok: true, row_kind: 'session', provider_ref: 'schema_sess' })).rejects.toThrow(/duplicate key|unique/i);
      // call rows are NOT unique on provider_ref
      await knex('llm_dispatch_log').insert([{ policy: 'x', ok: true, row_kind: 'call', provider_ref: 'schema_sess' }, { policy: 'x', ok: true, row_kind: 'call', provider_ref: 'schema_sess' }]);
    } finally {
      global.fetch = originalFetch;
      if (originalGate === undefined) delete process.env.GATE_LLM_CALL_LEDGER; else process.env.GATE_LLM_CALL_LEDGER = originalGate;
      await knex('llm_dispatch_log').where({ provider_ref: 'schema_sess' }).del();
    }
  });

  test('the daily digest stats leave max_runner chains out (NULL workload stays in)', async () => {
    // 2026-11-09: 168 Max-plan runner chains (OpenAI leg stops at no_key by design) beside
    // 58 production chains read as "fallback provider answered 176 of 226 calls".
    const POLICY = '__schema_max_runner__';
    const day = '2001-01-02T15:00:00Z';
    const chain = (n, fallback, workload) => Array.from({ length: n }, (_, i) => ({
      policy: POLICY, ok: true, row_kind: 'chain', fallback_used: i < fallback, workload, created_at: day,
    }));
    const { _private, detectExceptions } = require('../services/llm-dispatch-metrics');
    try {
      await knex('llm_dispatch_log').insert([...chain(168, 168, 'max_runner'), ...chain(50, 8, null), ...chain(8, 0, 'live')]);
      const rows = await _private.loadStats(knex, new Date('2001-01-02T00:00:00Z'), new Date('2001-01-03T00:00:00Z'));
      const mine = rows.find((r) => r.policy === POLICY);
      expect(mine).toMatchObject({ total: 58, fallbacks: 8, failed: 0 });
      expect(detectExceptions([mine], []).filter((e) => e.kind === 'fallback_rate')).toHaveLength(0);
    } finally {
      await knex('llm_dispatch_log').where({ policy: POLICY }).del();
    }
  });

  test('a chain-era insert (no row_kind) still lands as a chain row', async () => {
    const [row] = await knex('llm_dispatch_log')
      .insert({ policy: '__schema_test__', ok: false, failure_reasons: JSON.stringify([]) })
      .returning(['id', 'row_kind']);
    expect(row.row_kind).toBe('chain');
    await knex('llm_dispatch_log').where({ id: row.id }).del();
  });
});
