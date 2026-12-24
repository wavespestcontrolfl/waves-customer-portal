// Locks the LLM dispatch observability contract: recording is a no-op while
// the gate is off, never throws into the dispatcher's hot path even when the
// DB insert fails, labels policies by their registry `name` (twin policies
// with identical resolved routes must NOT merge), and the exception detector
// only fires on all-providers-failed, fallback-rate spikes, and gone-silent
// policies. The daily digest FAILS the cron job when its exception email
// cannot be delivered (a swallowed send error would silently lose the alert).

const mockInsert = jest.fn();
const mockDb = jest.fn(() => ({ insert: mockInsert }));
// db.raw serves two roles: a synchronous SQL-fragment token inside
// loadStats' aggregations, and the awaited `SELECT 1` reachability confirm in
// alertRecorderUnreachable. Routing it through a jest fn lets tests reject
// the confirm to simulate a genuine outage.
const mockDbRaw = jest.fn((sql) => sql);
jest.mock('../models/db', () => {
  const db = (...args) => mockDb(...args);
  db.raw = (...args) => mockDbRaw(...args);
  return db;
});
const mockEmailSend = jest.fn();
jest.mock('../services/email', () => ({ send: (...args) => mockEmailSend(...args) }));
// The reachability confirm uses a DEDICATED pg.Client (never the shared knex
// pool — pool saturation must not read as a database outage).
const mockPgConnect = jest.fn();
const mockPgQuery = jest.fn();
jest.mock('pg', () => ({
  Client: jest.fn(() => ({
    connect: (...a) => mockPgConnect(...a),
    query: (...a) => mockPgQuery(...a),
    end: jest.fn(() => Promise.resolve()),
  })),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const MODELS = require('../config/models');

const ORIGINAL_ENV = { ...process.env };

function load() {
  let mod;
  jest.isolateModules(() => { mod = require('../services/llm-dispatch-metrics'); });
  return mod;
}

// Thenable knex-chain stub: every builder method returns the chain, awaiting
// it resolves `rows`, and .del() resolves `delCount` for the prune call.
function makeChain(rows, delCount = 0, { insertError = null, first = null, selectError = null } = {}) {
  const chain = {};
  for (const m of ['where', 'andWhere', 'whereNot', 'whereRaw', 'groupBy', 'select', 'count', 'sum', 'max', 'countDistinct']) {
    chain[m] = jest.fn(() => chain);
  }
  chain.del = jest.fn(() => Promise.resolve(delCount));
  chain.insert = jest.fn(() => (insertError ? Promise.reject(new Error(insertError)) : Promise.resolve([1])));
  chain.first = jest.fn(() => (selectError ? Promise.reject(new Error(selectError)) : Promise.resolve(first)));
  chain.then = (onResolve, onReject) => (selectError
    ? Promise.reject(new Error(selectError)).then(onResolve, onReject)
    : Promise.resolve(rows).then(onResolve, onReject));
  return chain;
}

describe('llm-dispatch-metrics', () => {
  beforeEach(() => {
    // The service lazy-requires feature-gates at call time (not load time), so
    // the registry must reset per test or the first test's gate value caches.
    jest.resetModules();
    jest.clearAllMocks();
    // clearAllMocks does NOT drain a mockReturnValueOnce queue. A test whose
    // digest short-circuits (gate off, or a probe insert that throws before
    // its cleanup delete) leaves queued chains behind, and they would shift
    // every db() call in the NEXT test by one. mockReset drains the queue.
    mockDb.mockReset();
    mockDb.mockImplementation(() => ({ insert: mockInsert }));
    mockDbRaw.mockReset();
    mockDbRaw.mockImplementation((sql) => sql);
    mockPgConnect.mockReset();
    mockPgConnect.mockResolvedValue(undefined);
    mockPgQuery.mockReset();
    mockPgQuery.mockResolvedValue({ rows: [{ '?column?': 1 }] });
    mockInsert.mockReturnValue(Promise.resolve());
    process.env = { ...ORIGINAL_ENV };
    delete process.env.GATE_LLM_DISPATCH_METRICS;
  });
  afterAll(() => { process.env = ORIGINAL_ENV; });

  it('keeps unchanged exception lists stable across observation dates', async () => {
    const mockDeliver = jest.fn(async () => ({ ok: true }));
    jest.doMock('../services/ops-digest', () => ({ deliverOpsDigest: mockDeliver }));
    try {
      const { _private: { emailExceptions } } = load();
      const exceptions = [{ policy: 'report', detail: 'all providers failed' }];
      await emailExceptions('2026-09-11', exceptions);
      await emailExceptions('2026-09-12', exceptions);
      const [first, second] = mockDeliver.mock.calls.map(([arg]) => arg);
      expect(first.subject).toBe(second.subject);
      expect(first.html).toBe(second.html);
      expect(first.subject).not.toContain('2026-09-11');
      expect(first.html).not.toContain('2026-09-11');
      expect(first.sendEmail).toBeInstanceOf(Function);
      expect(first).toMatchObject({ fallOff: true, dedupeKey: 'ops-digest:llm-dispatch-exceptions', refreshOnDedupe: true });
      // No rolling window: it is measured from created_at, which the refresh
      // never advances, so a standing list older than the window would mint
      // a second row. retireIfClean drops the key on the clean run instead.
      expect(first).not.toHaveProperty('dedupeWindowMs');
    } finally {
      jest.dontMock('../services/ops-digest');
    }
  });

  describe('policyLabel', () => {
    it('names TEXT_POLICIES entries by their registry key', () => {
      const { policyLabel } = load();
      expect(policyLabel(MODELS.TEXT_POLICIES.report)).toBe('report');
      expect(policyLabel(MODELS.TEXT_POLICIES.fastStructured)).toBe('fastStructured');
    });

    it('keeps twin policies with identical resolved routes distinct', () => {
      // With current defaults customerCopy/visionAnalysis (and highStakes/
      // deepAnalysis) resolve to the SAME provider+model pairs — labeling must
      // come from the registry name, never from the route signature, or their
      // stats merge and a gone-silent twin hides behind the other's traffic.
      const { policyLabel } = load();
      expect(policyLabel(MODELS.TEXT_POLICIES.customerCopy)).toBe('customerCopy');
      expect(policyLabel(MODELS.TEXT_POLICIES.visionAnalysis)).toBe('visionAnalysis');
      expect(policyLabel(MODELS.TEXT_POLICIES.highStakes)).toBe('highStakes');
      expect(policyLabel(MODELS.TEXT_POLICIES.deepAnalysis)).toBe('deepAnalysis');
    });

    it('prefers an explicit name on ad-hoc policies (distinct lanes can share routes)', () => {
      const { policyLabel } = load();
      const named = { name: 'callExtraction', primary: { provider: 'openai', model: 'model-a' }, fallback: { provider: 'anthropic', model: 'model-b' } };
      expect(policyLabel(named)).toBe('callExtraction');
    });

    it('labels anonymous policies by the FULL route pair, never primary alone', () => {
      // Two lanes sharing a primary but differing in fallback must not merge.
      const { policyLabel } = load();
      const a = { primary: { provider: 'openai', model: 'model-a' }, fallback: { provider: 'anthropic', model: 'model-b' } };
      const b = { primary: { provider: 'openai', model: 'model-a' }, fallback: { provider: 'anthropic', model: 'model-c' } };
      expect(policyLabel(a)).toBe('openai/model-a→anthropic/model-b');
      expect(policyLabel(b)).toBe('openai/model-a→anthropic/model-c');
      expect(policyLabel(a)).not.toBe(policyLabel(b));
      expect(policyLabel({ primary: { provider: 'openai', model: 'model-a' } })).toBe('openai/model-a');
      expect(policyLabel(null)).toBe('unknown');
    });
  });

  describe('recordDispatch', () => {
    it('is a no-op while the gate is off', () => {
      const { recordDispatch } = load();
      recordDispatch(MODELS.TEXT_POLICIES.report, { ok: true, provider: 'openai', model: 'model-x' });
      expect(mockDb).not.toHaveBeenCalled();
    });

    it('inserts one row per chain when the gate is on', () => {
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      const { recordDispatch } = load();
      recordDispatch(MODELS.TEXT_POLICIES.report, {
        ok: true,
        provider: 'anthropic',
        model: 'model-x',
        fallbackUsed: true,
        failures: [{ provider: 'openai', model: 'model-y', reason: 'openai_429' }],
      });
      expect(mockDb).toHaveBeenCalledWith('llm_dispatch_log');
      const row = mockInsert.mock.calls[0][0];
      expect(row).toMatchObject({
        policy: 'report',
        ok: true,
        provider: 'anthropic',
        model: 'model-x',
        fallback_used: true,
      });
      expect(JSON.parse(row.failure_reasons)).toEqual([
        { provider: 'openai', model: 'model-y', reason: 'openai_429' },
      ]);
    });

    it('tags dispatches inside runAsReplay with a replay lane', async () => {
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      const { recordDispatch, runAsReplay } = load();
      await runAsReplay(async () => {
        recordDispatch(MODELS.TEXT_POLICIES.report, { ok: true, provider: 'openai', model: 'model-x' });
      });
      expect(mockInsert.mock.calls[0][0].policy).toBe('report:replay');
    });

    it('keeps an explicit workload lane instead of double-tagging', async () => {
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      const { recordDispatch, runAsReplay } = load();
      const sealed = { name: 'smsShadow:openai:sealed', primary: { provider: 'openai', model: 'model-x' } };
      await runAsReplay(async () => {
        recordDispatch(sealed, { ok: true, provider: 'openai', model: 'model-x' });
      });
      expect(mockInsert.mock.calls[0][0].policy).toBe('smsShadow:openai:sealed');
    });

    it('never leaks the replay lane onto concurrent live traffic', async () => {
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      const { recordDispatch, runAsReplay } = load();
      const live = { name: 'liveLane', primary: { provider: 'openai', model: 'model-x' } };
      const replayed = { name: 'replayedLane', primary: { provider: 'openai', model: 'model-x' } };
      await Promise.all([
        runAsReplay(async () => {
          await new Promise((r) => setTimeout(r, 5)); // interleave with the live call
          recordDispatch(replayed, { ok: true, provider: 'openai', model: 'model-x' });
        }),
        (async () => {
          recordDispatch(live, { ok: true, provider: 'openai', model: 'model-x' });
        })(),
      ]);
      const labels = mockInsert.mock.calls.map((c) => c[0].policy).sort();
      expect(labels).toEqual(['liveLane', 'replayedLane:replay']);
    });

    it('stamps chain rows with row_kind=chain, the ambient chain id, and an error_class on failure', async () => {
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      // Same isolated registry as the service, or the context instances differ.
      let recordDispatch;
      let context;
      jest.isolateModules(() => {
        ({ recordDispatch } = require('../services/llm-dispatch-metrics'));
        context = require('../services/agent-control/context');
      });
      await context.withChain(async () => {
        recordDispatch(MODELS.TEXT_POLICIES.report, { ok: true, provider: 'openai', model: 'model-x' });
        recordDispatch(MODELS.TEXT_POLICIES.report, {
          ok: false,
          reason: 'all_providers_failed',
          failures: [{ provider: 'openai', model: 'model-y', reason: 'openai_429' }, { provider: 'anthropic', model: 'model-z', reason: 'error' }],
        });
      });
      const [okRow, failRow] = mockInsert.mock.calls.map((c) => c[0]);
      expect(okRow).toMatchObject({ row_kind: 'chain', error_class: null });
      expect(okRow.chain_id).toMatch(/^[0-9a-f-]{36}$/);
      expect(failRow).toMatchObject({ row_kind: 'chain', error_class: 'provider', chain_id: okRow.chain_id });
    });

    it('files the failure of the provider that was asked, not a call that was refused before it went out', () => {
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      load().recordDispatch(MODELS.TEXT_POLICIES.report, {
        ok: false, reason: 'all_providers_failed',
        failures: [{ provider: 'openai', model: 'model-y', reason: 'not_sent' }, { provider: 'gemini', model: 'model-z', reason: 'gemini_timeout' }],
      });
      expect(mockInsert.mock.calls[0][0]).toMatchObject({ error_class: 'timeout' });
    });

    it('records failed chains without a provider and never throws on DB errors', () => {
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      mockInsert.mockReturnValue(Promise.reject(new Error('db down')));
      const { recordDispatch } = load();
      expect(() => recordDispatch(MODELS.TEXT_POLICIES.report, {
        ok: false,
        reason: 'all_providers_failed',
        failures: [{ provider: 'openai', model: 'model-y', reason: 'openai_500' }],
      })).not.toThrow();
      const row = mockInsert.mock.calls[0][0];
      expect(row.ok).toBe(false);
      expect(row.provider).toBeNull();
    });

    it('records intentional all_dropped grounding discards as ok=true (non-outage) while keeping mixed real provider failures ok=false', () => {
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      const { recordDispatch } = load();
      recordDispatch(MODELS.TEXT_POLICIES.report, {
        ok: false,
        reason: 'all_providers_failed',
        failures: [
          { provider: 'anthropic', model: 'm1', reason: 'all_dropped', validator: true },
          { provider: 'openai', model: 'm2', reason: 'all_dropped', validator: true },
        ],
      });
      const discardRow = mockInsert.mock.calls[0][0];
      expect(discardRow).toMatchObject({
        ok: true,
        error_class: null,
        provider: 'anthropic',
        model: 'm1',
        fallback_used: false,
      });
      expect(discardRow.failure_reasons).toContain('all_dropped');

      // If EITHER leg hit a real provider/parse/schema failure, keep ok=false so real outages stay loud!
      recordDispatch(MODELS.TEXT_POLICIES.report, {
        ok: false,
        reason: 'all_providers_failed',
        failures: [
          { provider: 'anthropic', model: 'm1', reason: 'all_dropped', validator: true },
          { provider: 'openai', model: 'm2', reason: 'openai_500' },
        ],
      });
      const outageRow = mockInsert.mock.calls[1][0];
      expect(outageRow.ok).toBe(false);
      expect(outageRow.provider).toBeNull();
    });
  });

  describe('max_runner workload (Max-plan runner jobs)', () => {
    const ORIGINAL_WORKLOAD = process.env.AGENT_CONTEXT_WORKLOAD;
    afterEach(() => {
      if (ORIGINAL_WORKLOAD === undefined) delete process.env.AGENT_CONTEXT_WORKLOAD; else process.env.AGENT_CONTEXT_WORKLOAD = ORIGINAL_WORKLOAD;
    });

    async function recordedWorkloads() {
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      process.env.GATE_LLM_CALL_LEDGER = 'true';
      // metrics and context must come from the SAME module registry (ALS store)
      let metrics; let ctx;
      jest.isolateModules(() => {
        metrics = require('../services/llm-dispatch-metrics');
        ctx = require('../services/agent-control/context');
      });
      const { recordDispatch, recordCall } = metrics;
      const out = {};
      const record = async (label) => {
        mockInsert.mockClear();
        recordDispatch(MODELS.TEXT_POLICIES.report, { ok: false, reason: 'no_key', failures: [{ provider: 'openai', model: 'm', reason: 'no_key' }] });
        await recordCall({ provider: 'openai', requestedModel: 'm', ok: false, errorCode: 'no_key' });
        const rows = mockInsert.mock.calls.map((c) => c[0]);
        out[label] = rows.map((r) => ({ kind: r.row_kind, workload: r.workload, policy: r.policy }));
      };
      process.env.AGENT_CONTEXT_WORKLOAD = 'max_runner';
      await record('env');
      await ctx.withWorkload('replay', () => record('replay'));
      await ctx.runInLane('pest_id', () => record('lane'));
      process.env.AGENT_CONTEXT_WORKLOAD = 'bogus';
      await record('unknown');
      return out;
    }

    it('stamps chain and call rows with the process default, lets a scope win, ignores unknown values', async () => {
      const out = await recordedWorkloads();
      expect(out.env.length).toBeGreaterThan(0);
      expect(out.env.filter((r) => r.kind === 'chain')).toHaveLength(1);
      expect(out.env.every((r) => r.workload === 'max_runner')).toBe(true);
      // max_runner is not replay: no :replay suffix on the policy label
      expect(out.env.find((r) => r.kind === 'chain').policy).toBe('report');
      expect(out.replay.every((r) => r.workload === 'replay')).toBe(true);
      expect(out.lane.every((r) => r.workload === 'max_runner')).toBe(true);
      expect(out.unknown.every((r) => r.workload === null)).toBe(true);
    });

    it('loadStats leaves max_runner chains out of the digest and keeps NULL-workload rows in', async () => {
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      mockEmailSend.mockResolvedValue({ ok: true });
      const stats = makeChain([{ policy: 'fastStructured', total: '58', fallbacks: '8', failed: '0' }]);
      mockDb
        .mockReturnValueOnce(makeChain([], 0))
        .mockReturnValueOnce(stats)
        .mockReturnValueOnce(makeChain([]))
        .mockReturnValueOnce(makeChain([]))
        .mockReturnValueOnce(makeChain([], 0, { first: { n: '24' } }))
        .mockReturnValueOnce(makeChain([], 0, { first: { n: '168' } }));
      const { runLlmDispatchDigest } = load();
      const out = await runLlmDispatchDigest();
      expect(stats.whereRaw).toHaveBeenCalledWith('workload IS DISTINCT FROM ?', ['max_runner']);
      expect(out.exceptions.map((e) => e.kind)).not.toContain('fallback_rate');
    });

    it('reports a real production fallback rate once the runner chains are out of the counts', () => {
      const { detectExceptions } = load();
      // 11-09: 168 runner fallbacks + 58 production chains, 8 of them fallbacks.
      const quiet = detectExceptions([{ policy: 'fastStructured', total: 58, fallbacks: 8, failed: 0 }], []);
      expect(quiet.filter((e) => e.kind === 'fallback_rate')).toHaveLength(0);
      const real = detectExceptions([{ policy: 'fastStructured', total: 58, fallbacks: 15, failed: 0 }], []);
      expect(real.find((e) => e.kind === 'fallback_rate').detail).toMatch(/answered 15 of 58 calls/);
    });
  });

  describe('detectExceptions', () => {
    it('flags all-providers-failed chains at any volume', () => {
      const { detectExceptions } = load();
      const out = detectExceptions([{ policy: 'report', total: 2, fallbacks: 0, failed: 1 }], []);
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ policy: 'report', kind: 'all_providers_failed' });
      expect(out[0].detail).toMatch(/BOTH providers/);
    });

    it('describes single-leg policy failures honestly — pinned sealed lanes have no fallback by design', () => {
      const { detectExceptions } = load();
      const out = detectExceptions(
        [{ policy: 'smsShadow:anthropic:sealed', total: 25, fallbacks: 0, failed: 4, singleLeg: true }],
        []
      );
      expect(out).toHaveLength(1);
      expect(out[0].kind).toBe('all_providers_failed');
      expect(out[0].detail).toMatch(/single-leg policy, no fallback configured/);
      expect(out[0].detail).not.toMatch(/BOTH providers/);
    });

    it('flags fallback-rate spikes only above threshold AND volume', () => {
      const { detectExceptions, FALLBACK_MIN_VOLUME } = load();
      const spike = detectExceptions([{ policy: 'customerCopy', total: 10, fallbacks: 4, failed: 0 }], []);
      expect(spike).toHaveLength(1);
      expect(spike[0].kind).toBe('fallback_rate');
      // Below minimum volume: same rate, no exception.
      const lowVolume = detectExceptions(
        [{ policy: 'customerCopy', total: FALLBACK_MIN_VOLUME - 1, fallbacks: FALLBACK_MIN_VOLUME - 1, failed: 0 }],
        []
      );
      expect(lowVolume).toHaveLength(0);
      // Below rate threshold: no exception.
      const lowRate = detectExceptions([{ policy: 'customerCopy', total: 100, fallbacks: 5, failed: 0 }], []);
      expect(lowRate).toHaveLength(0);
    });

    it('does not flag a single fallback on a low-volume policy, but flags two', () => {
      const { detectExceptions, FALLBACK_MIN_COUNT } = load();
      expect(FALLBACK_MIN_COUNT).toBe(2);
      // 1 of 5 = 20%: one slow primary answer the fallback covered.
      const one = detectExceptions([{ policy: 'estimateVision', total: 5, fallbacks: 1, failed: 0 }], []);
      expect(one).toHaveLength(0);
      const two = detectExceptions([{ policy: 'estimateVision', total: 7, fallbacks: 2, failed: 0 }], []);
      expect(two).toHaveLength(1);
      expect(two[0].kind).toBe('fallback_rate');
      expect(two[0].detail).toMatch(/answered 2 of 7 calls/);
      // The floor never hides a failure: a both-providers miss still reports.
      const failed = detectExceptions([{ policy: 'estimateVision', total: 5, fallbacks: 1, failed: 1 }], []);
      expect(failed.map((e) => e.kind)).toEqual(['all_providers_failed']);
    });

    it('flags a previously busy policy that went silent, but not quiet ones', () => {
      const { detectExceptions, SILENT_MIN_WEEKLY } = load();
      // Yesterday must show SOME traffic: one policy going quiet is only
      // meaningful if the recorder itself is provably alive. A wholly empty
      // day is the not_recording case instead.
      const out = detectExceptions([{ policy: 'report', total: 30, fallbacks: 0, failed: 0 }], [
        { policy: 'eventsEditorial', total: SILENT_MIN_WEEKLY },
        { policy: 'rarePolicy', total: SILENT_MIN_WEEKLY - 1 },
        { policy: 'report', total: 200 },
      ]);
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ policy: 'eventsEditorial', kind: 'gone_silent' });
    });

    it('gives bursty policies a quiet-days grace: no alarm while the recent window shows activity', () => {
      // visionAnalysis pattern (2026-08-17 false alarm): 10 calls in ONE day,
      // then legitimately nothing. One zero day is not news for a lane that
      // only ran 1 of 7 days — it must be silent for the whole recent window.
      const { detectExceptions, SILENT_MIN_WEEKLY, DAILY_CADENCE_MIN_DAYS } = load();
      const priorWeek = [
        { policy: 'visionAnalysis', total: SILENT_MIN_WEEKLY, activeDays: 1 },
        { policy: 'report', total: 200, activeDays: 7 },
      ];
      const live = [{ policy: 'report', total: 30, fallbacks: 0, failed: 0 }];
      // Active within the recent window -> grace period, no alarm.
      expect(detectExceptions(live, priorWeek, null, true, new Set(['visionAnalysis', 'report'])))
        .toHaveLength(0);
      // Silent for the whole recent window -> the alarm finally fires.
      const out = detectExceptions(live, priorWeek, null, true, new Set(['report']));
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ policy: 'visionAnalysis', kind: 'gone_silent' });
      expect(out[0].detail).toMatch(/silent for \d\+ days/);
      // Near-daily cadence keeps the immediate one-day alarm even when the
      // recent window still shows earlier-in-window activity.
      const daily = [{ policy: 'customerCopy', total: 700, activeDays: DAILY_CADENCE_MIN_DAYS }];
      const outDaily = detectExceptions(live, daily, null, true, new Set(['customerCopy']));
      expect(outDaily).toHaveLength(1);
      expect(outDaily[0]).toMatchObject({ policy: 'customerCopy', kind: 'gone_silent' });
      expect(outDaily[0].detail).toMatch(/ZERO calls yesterday/);
    });

    it('gives event-driven policies the quiet-days grace even after a near-daily week', () => {
      // 2026-11-06: no blog hero image was made, so imageScreen (6 of 7 days,
      // ~59 calls) and visionAnalysis read "ZERO calls yesterday"; both ran
      // again on 11-07. A busy week must not turn them into near-daily lanes.
      const { detectExceptions, EVENT_DRIVEN_POLICIES, DAILY_CADENCE_MIN_DAYS } = load();
      expect([...EVENT_DRIVEN_POLICIES]).toEqual(expect.arrayContaining(['imageScreen', 'visionAnalysis']));
      const live = [{ policy: 'report', total: 30, fallbacks: 0, failed: 0 }];
      const priorWeek = [
        { policy: 'imageScreen', total: 59, activeDays: DAILY_CADENCE_MIN_DAYS + 1 },
        { policy: 'visionAnalysis', total: 43, activeDays: DAILY_CADENCE_MIN_DAYS + 1 },
        { policy: 'report', total: 200, activeDays: 7 },
      ];
      // One zero day inside an active recent window: no alarm.
      expect(detectExceptions(live, priorWeek, null, true, new Set(['imageScreen', 'visionAnalysis', 'report']))).toEqual([]);
      // Silent for the whole recent window: both alarm, as bursty lanes.
      const out = detectExceptions(live, priorWeek, null, true, new Set(['report']));
      expect(out.map((e) => e.policy).sort()).toEqual(['imageScreen', 'visionAnalysis']);
      for (const e of out) expect(e.detail).toMatch(/silent for \d\+ days/);
    });

    it('gives callExtraction the quiet-days grace: a day with no recorded call is not an outage', () => {
      // Sun 2026-11-22: Twilio had 0 inbound calls, so callExtraction (~9 a
      // day) read "ZERO calls yesterday". It runs once per recorded call.
      const { detectExceptions, EVENT_DRIVEN_POLICIES, DAILY_CADENCE_MIN_DAYS } = load();
      expect(EVENT_DRIVEN_POLICIES.has('callExtraction')).toBe(true);
      const live = [{ policy: 'report', total: 30, fallbacks: 0, failed: 0 }];
      const priorWeek = [
        { policy: 'callExtraction', total: 66, activeDays: DAILY_CADENCE_MIN_DAYS + 1 },
        { policy: 'report', total: 200, activeDays: 7 },
      ];
      expect(detectExceptions(live, priorWeek, null, true, new Set(['callExtraction', 'report']))).toEqual([]);
      const out = detectExceptions(live, priorWeek, null, true, new Set(['report']));
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ policy: 'callExtraction', kind: 'gone_silent' });
      expect(out[0].detail).toMatch(/silent for \d\+ days/);
    });

    it('gives callResearch the quiet-days grace: a night with no new call to mine is not an outage', () => {
      // 11-23 ET: the 03:05 miner ran OK but 11-22 had 0 inbound calls, so
      // callResearch (~5 a day) read "ZERO calls yesterday".
      const { detectExceptions, EVENT_DRIVEN_POLICIES, DAILY_CADENCE_MIN_DAYS } = load();
      expect(EVENT_DRIVEN_POLICIES.has('callResearch')).toBe(true);
      const live = [{ policy: 'report', total: 30, fallbacks: 0, failed: 0 }];
      const priorWeek = [
        { policy: 'callResearch', total: 37, activeDays: DAILY_CADENCE_MIN_DAYS + 1 },
        { policy: 'report', total: 200, activeDays: 7 },
      ];
      expect(detectExceptions(live, priorWeek, null, true, new Set(['callResearch', 'report']))).toEqual([]);
      const out = detectExceptions(live, priorWeek, null, true, new Set(['report']));
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ policy: 'callResearch', kind: 'gone_silent' });
      expect(out[0].detail).toMatch(/silent for \d\+ days/);
    });

    it('gives estimateVision and fastStructuredInteractive the quiet-days grace on days with no triggers', () => {
      // Sat 2026-12-12 ET had 0 property lookups/quotes, 0 completed visits, and 0 unknown-sender SMS,
      // so both event-driven policies made zero calls after a busy prior week.
      const { detectExceptions, EVENT_DRIVEN_POLICIES, DAILY_CADENCE_MIN_DAYS } = load();
      expect(EVENT_DRIVEN_POLICIES.has('estimateVision')).toBe(true);
      expect(EVENT_DRIVEN_POLICIES.has('fastStructuredInteractive')).toBe(true);
      const live = [{ policy: 'report', total: 30, fallbacks: 0, failed: 0 }];
      const priorWeek = [
        { policy: 'estimateVision', total: 49, activeDays: DAILY_CADENCE_MIN_DAYS + 1 },
        { policy: 'fastStructuredInteractive', total: 43, activeDays: DAILY_CADENCE_MIN_DAYS + 1 },
        { policy: 'report', total: 200, activeDays: 7 },
      ];
      expect(detectExceptions(live, priorWeek, null, true, new Set(['estimateVision', 'fastStructuredInteractive', 'report']))).toEqual([]);
      const out = detectExceptions(live, priorWeek, null, true, new Set(['report']));
      expect(out.map((e) => e.policy).sort()).toEqual(['estimateVision', 'fastStructuredInteractive']);
      for (const e of out) {
        expect(e.kind).toBe('gone_silent');
        expect(e.detail).toMatch(/silent for \d\+ days/);
      }
    });

    it('never flags a retired policy as gone silent — its provider call was removed on purpose', () => {
      const { detectExceptions, RETIRED_POLICIES, DAILY_CADENCE_MIN_DAYS } = load();
      expect([...RETIRED_POLICIES]).toEqual(expect.arrayContaining(['visitBrief', 'jobCardParagraph']));
      const live = [{ policy: 'report', total: 30, fallbacks: 0, failed: 0 }];
      // Near-daily cadence (one zero day alarms) and bursty cadence (silent
      // for the whole recent window) are both excluded.
      const priorWeek = [
        { policy: 'visitBrief', total: 700, activeDays: DAILY_CADENCE_MIN_DAYS },
        { policy: 'jobCardParagraph', total: 13, activeDays: 2 },
        { policy: 'report', total: 200, activeDays: 7 },
      ];
      expect(detectExceptions(live, priorWeek, null, true, new Set(['report']))).toEqual([]);
      // A retired policy's failures on rows that DO exist still report.
      const failing = [...live, { policy: 'visitBrief', total: 4, fallbacks: 0, failed: 4 }];
      expect(detectExceptions(failing, priorWeek, null, true, new Set(['report', 'visitBrief'])))
        .toEqual([expect.objectContaining({ policy: 'visitBrief', kind: 'all_providers_failed' })]);
    });

    it('never flags a backup-only route as gone silent — a quiet day means its primary answered', () => {
      const { detectExceptions, BACKUP_ONLY_POLICIES, DAILY_CADENCE_MIN_DAYS } = load();
      expect([...BACKUP_ONLY_POLICIES]).toContain('callExtractionV1Backup');
      const live = [{ policy: 'report', total: 30, fallbacks: 0, failed: 0 }];
      // 2026-11-04 shape: busy every day of a Gemini outage, then nothing once
      // Gemini answered again. Neither cadence may alarm.
      const priorWeek = [
        { policy: 'callExtractionV1Backup', total: 60, activeDays: DAILY_CADENCE_MIN_DAYS },
        { policy: 'report', total: 200, activeDays: 7 },
      ];
      expect(detectExceptions(live, priorWeek, null, true, new Set(['report']))).toEqual([]);
      // A failed backup chain is a real incident and still reports.
      const failing = [...live, { policy: 'callExtractionV1Backup', total: 3, fallbacks: 0, failed: 1 }];
      expect(detectExceptions(failing, priorWeek, null, true, new Set(['report', 'callExtractionV1Backup'])))
        .toEqual([expect.objectContaining({ policy: 'callExtractionV1Backup', kind: 'all_providers_failed' })]);
    });

    it('never flags extraSilenceExpected policies as gone silent, while still reporting failures and fallback spikes', () => {
      const { detectExceptions, DAILY_CADENCE_MIN_DAYS } = load();
      const live = [{ policy: 'report', total: 30, fallbacks: 0, failed: 0 }];
      const priorWeek = [
        { policy: 'deepAnalysis', total: 40, activeDays: DAILY_CADENCE_MIN_DAYS },
        { policy: 'eventsEditorial', total: 40, activeDays: DAILY_CADENCE_MIN_DAYS },
        { policy: 'report', total: 200, activeDays: 7 },
      ];
      const out = detectExceptions(live, priorWeek, null, true, new Set(['report']), new Set(['deepAnalysis']));
      expect(out).toEqual([expect.objectContaining({ policy: 'eventsEditorial', kind: 'gone_silent' })]);

      const failing = [...live, { policy: 'deepAnalysis', total: 6, fallbacks: 2, failed: 1 }];
      const failOut = detectExceptions(failing, [{ policy: 'deepAnalysis', total: 40, activeDays: DAILY_CADENCE_MIN_DAYS }], null, true, new Set(['report', 'deepAnalysis']), new Set(['deepAnalysis']));
      expect(failOut.map((e) => `${e.policy}:${e.kind}`)).toEqual([
        'deepAnalysis:all_providers_failed',
        'deepAnalysis:fallback_rate',
      ]);
    });

    it('never flags on-demand policies (contentDraft) as gone silent, while still reporting failures and fallback spikes', () => {
      const { detectExceptions, ON_DEMAND_POLICIES, DAILY_CADENCE_MIN_DAYS } = load();
      expect([...ON_DEMAND_POLICIES]).toContain('contentDraft');
      const live = [{ policy: 'report', total: 30, fallbacks: 0, failed: 0 }];
      const priorWeek = [
        { policy: 'contentDraft', total: 40, activeDays: DAILY_CADENCE_MIN_DAYS },
        { policy: 'report', total: 200, activeDays: 7 },
      ];
      // Near-daily silence and 3-day silence both produce zero gone_silent alarms.
      expect(detectExceptions(live, priorWeek, null, true, new Set(['contentDraft', 'report']))).toEqual([]);
      expect(detectExceptions(live, priorWeek, null, true, new Set(['report']))).toEqual([]);
      // Failures and fallback spikes on rows that exist still report.
      const failing = [...live, { policy: 'contentDraft', total: 6, fallbacks: 2, failed: 1 }];
      const failOut = detectExceptions(failing, priorWeek, null, true, new Set(['report', 'contentDraft']));
      expect(failOut.map((e) => `${e.policy}:${e.kind}`)).toEqual([
        'contentDraft:all_providers_failed',
        'contentDraft:fallback_rate',
      ]);
    });

    it('gives a low-volume policy the quiet-days grace even when it ran on most days', () => {
      // Ask Waves pattern (2026-11-04 false alarm): 18 calls over 5 of 7 days,
      // 11 of them one morning, then one empty day. Below
      // DAILY_CADENCE_MIN_CALLS_PER_DAY an empty day is ordinary, so the whole
      // recent window must be silent, as for a bursty policy.
      const { detectExceptions, DAILY_CADENCE_MIN_DAYS, DAILY_CADENCE_MIN_CALLS_PER_DAY } = load();
      const live = [{ policy: 'report', total: 30, fallbacks: 0, failed: 0 }];
      const floor = DAILY_CADENCE_MIN_CALLS_PER_DAY * 7;
      const priorWeek = [
        { policy: 'askWaves', total: floor - 1, activeDays: DAILY_CADENCE_MIN_DAYS },
        { policy: 'report', total: 200, activeDays: 7 },
      ];
      expect(detectExceptions(live, priorWeek, null, true, new Set(['askWaves', 'report']))).toEqual([]);
      const silent = detectExceptions(live, priorWeek, null, true, new Set(['report']));
      expect(silent).toEqual([expect.objectContaining({ policy: 'askWaves', kind: 'gone_silent' })]);
      expect(silent[0].detail).toMatch(/silent for \d\+ days/);
      // At the floor, one zero day still alarms at once.
      const atFloor = [{ policy: 'askWaves', total: floor, activeDays: DAILY_CADENCE_MIN_DAYS }];
      const out = detectExceptions(live, atFloor, null, true, new Set(['askWaves']));
      expect(out).toEqual([expect.objectContaining({ policy: 'askWaves', kind: 'gone_silent' })]);
      expect(out[0].detail).toMatch(/ZERO calls yesterday/);
    });

    it('never flags episodic lanes (:sealed/:backfill/:replay) as gone silent — they burst then quiet by design', () => {
      const { detectExceptions, SILENT_MIN_WEEKLY } = load();
      // Live traffic present, so the recorder is provably alive and the
      // per-policy silence checks apply.
      const out = detectExceptions([{ policy: 'report', total: 30, fallbacks: 0, failed: 0 }], [
        { policy: 'smsShadow:openai:sealed', total: SILENT_MIN_WEEKLY * 2 },
        { policy: 'smsShadow:anthropic:backfill', total: SILENT_MIN_WEEKLY * 2 },
        { policy: 'callExtraction:replay', total: SILENT_MIN_WEEKLY * 2 },
        { policy: 'smsShadow:openai', total: SILENT_MIN_WEEKLY * 2 },
        { policy: 'report', total: 200 },
      ]);
      // Only the LIVE lane fires; episodic twins with identical volume do not.
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ policy: 'smsShadow:openai', kind: 'gone_silent' });
    });

    it('episodic lanes still report failures and fallback spikes', () => {
      const { detectExceptions } = load();
      const out = detectExceptions(
        [{ policy: 'smsShadow:anthropic:backfill', total: 10, fallbacks: 4, failed: 1 }],
        []
      );
      expect(out.map((e) => e.kind).sort()).toEqual(['all_providers_failed', 'fallback_rate']);
    });

    it('reports a FAILED WRITE PROBE as not_recording — silence must not read as healthy', () => {
      const { detectExceptions } = load();
      const out = detectExceptions([], [{ policy: 'report', total: 200 }], 'permission denied for table');
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ kind: 'not_recording' });
      expect(out[0].detail).toMatch(/permission denied for table/);
    });

    it('does NOT alarm on a genuinely quiet day when the probe succeeded', () => {
      // The SMS canary uses bare dispatch (writes no row) and every other
      // instrumented job is candidate-driven, so an empty day is a legitimate
      // quiet-day state — not evidence the recorder broke. Inferring breakage
      // from volume would email a false alarm every quiet weekend.
      const { detectExceptions } = load();
      expect(detectExceptions([], [], null)).toHaveLength(0);
    });

    it('suppresses gone-silent (an absence signal) when the probe failed, but nothing else', () => {
      const { detectExceptions, SILENT_MIN_WEEKLY } = load();
      const out = detectExceptions([], [
        { policy: 'report', total: SILENT_MIN_WEEKLY * 3 },
        { policy: 'customerCopy', total: SILENT_MIN_WEEKLY * 3 },
        { policy: 'eventsEditorial', total: SILENT_MIN_WEEKLY * 3 },
      ], 'connection refused');
      // A dead recorder fully explains three absent policies — reporting all
      // three would be duplicate symptoms of one root cause.
      expect(out).toHaveLength(1);
      expect(out[0].kind).toBe('not_recording');
    });

    it('still reports REAL provider incidents recorded yesterday when the probe fails', () => {
      // A transient probe blip must never hide an all-providers-failed or
      // fallback spike that is sitting in yesterday's rows — those come from
      // rows that exist, so they are true regardless of recorder health.
      const { detectExceptions } = load();
      const out = detectExceptions(
        [{ policy: 'report', total: 10, fallbacks: 5, failed: 2 }],
        [],
        'connection refused'
      );
      expect(out.map((e) => e.kind).sort()).toEqual(['all_providers_failed', 'fallback_rate', 'not_recording']);
    });

    it('returns nothing on a green day', () => {
      const { detectExceptions } = load();
      const out = detectExceptions(
        [{ policy: 'report', total: 40, fallbacks: 1, failed: 0 }],
        [{ policy: 'report', total: 200 }]
      );
      expect(out).toHaveLength(0);
    });
  });

  describe('recordHeartbeat', () => {
    it('is a no-op while the gate is off', async () => {
      const { recordHeartbeat } = load();
      await expect(recordHeartbeat()).resolves.toEqual({ skipped: 'gate_off' });
      expect(mockDb).not.toHaveBeenCalled();
    });

    it('writes one heartbeat row through the real insert path', async () => {
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      const chain = makeChain([]);
      mockDb.mockReturnValueOnce(chain);
      const { recordHeartbeat, HEARTBEAT_POLICY } = load();
      await expect(recordHeartbeat()).resolves.toEqual({ ok: true });
      expect(chain.insert).toHaveBeenCalledWith(expect.objectContaining({ policy: HEARTBEAT_POLICY, ok: true }));
    });

    it('stamps row_kind=heartbeat so the digest counts it by kind, not by policy label', async () => {
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      const chain = makeChain([]);
      mockDb.mockReturnValueOnce(chain);
      const { recordHeartbeat } = load();
      await recordHeartbeat();
      expect(chain.insert).toHaveBeenCalledWith(expect.objectContaining({ row_kind: 'heartbeat' }));
    });

    it('throws on failure so the cron logs it (not the hot path)', async () => {
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      mockDb.mockReturnValueOnce(makeChain([], 0, { insertError: 'disk full' }));
      const { recordHeartbeat } = load();
      await expect(recordHeartbeat()).rejects.toThrow(/disk full/);
    });
  });

  describe('alertRecorderUnreachable', () => {
    it('emails when the INDEPENDENT connection probe fails (a genuine outage)', async () => {
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      process.env.GATE_OPS_DIGESTS_IN_APP = 'true';
      process.env.GATE_AGENT_ACTIVITY = 'true';
      const deliver = jest.fn(() => { throw new Error('DB-dependent bell must not be attempted'); });
      jest.doMock('../services/ops-digest', () => ({ deliverOpsDigest: deliver }));
      mockEmailSend.mockResolvedValue({ ok: true });
      mockPgConnect.mockRejectedValue(new Error('connection refused'));
      try {
        const { alertRecorderUnreachable } = load();
        await expect(alertRecorderUnreachable('no_connection')).resolves.toEqual({ ok: true });
        expect(mockEmailSend.mock.calls[0][0].body).toMatch(/database was unreachable/);
        expect(deliver).not.toHaveBeenCalled();
        expect(mockDb).not.toHaveBeenCalled();
      } finally { jest.dontMock('../services/ops-digest'); }
    });

    it('stands down when a FRESH connection succeeds — pool saturation is not an outage', async () => {
      // The confirm must bypass the shared knex pool: a saturated pool would
      // queue (and time out) a pooled SELECT 1 even though PostgreSQL itself
      // is healthy. The dedicated pg.Client answers the real question.
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      const { alertRecorderUnreachable } = load();
      await expect(alertRecorderUnreachable('no_connection')).resolves.toEqual({ skipped: 'db_reachable' });
      expect(mockPgConnect).toHaveBeenCalled();
      // And it never touched the shared pool's raw().
      expect(mockDbRaw).not.toHaveBeenCalledWith('SELECT 1');
      expect(mockEmailSend).not.toHaveBeenCalled();
    });

    it('honors the kill switch', async () => {
      const { alertRecorderUnreachable } = load();
      await expect(alertRecorderUnreachable('no_connection')).resolves.toEqual({ skipped: 'gate_off' });
      expect(mockEmailSend).not.toHaveBeenCalled();
    });
  });

  describe('runLlmDispatchDigest', () => {
    // db() call order in runLlmDispatchDigest: retention prune FIRST (it runs
    // even when the gate is off), then yesterday stats, prior-week stats, and the
    // heartbeat count for the day being summarized. `heartbeats` defaults
    // to a healthy day; 0 means the recorder was dead during that day.
    function armDb({
      yesterdayRows, priorRows, recentRows = null, delCount = 3,
      heartbeats = 24, priorHeartbeats = 168, pruneError = null, statsError = null,
    }) {
      const prune = makeChain([], delCount);
      if (pruneError) prune.del = jest.fn(() => Promise.reject(new Error(pruneError)));
      mockDb
        .mockReturnValueOnce(prune)
        .mockReturnValueOnce(makeChain(yesterdayRows, 0, { selectError: statsError }))
        .mockReturnValueOnce(makeChain(priorRows))
        // Recent-window stats for the bursty gone-silent check; defaults to
        // yesterday's rows (a policy active yesterday is active recently).
        .mockReturnValueOnce(makeChain(recentRows || yesterdayRows))
        .mockReturnValueOnce(makeChain([], 0, { first: { n: String(heartbeats) } }))
        .mockReturnValueOnce(makeChain([], 0, { first: { n: String(priorHeartbeats) } }));
      return { prune };
    }

    it('skips stats and email while the gate is off, but STILL prunes retention', async () => {
      const prune = makeChain([], 7);
      mockDb.mockReturnValueOnce(prune);
      const { runLlmDispatchDigest } = load();
      await expect(runLlmDispatchDigest()).resolves.toEqual({ skipped: 'gate_off', pruned: 7 });
      // Exactly one db call (the ledger prune) — no stats queries, no email.
      expect(mockDb).toHaveBeenCalledTimes(1);
      expect(prune.del).toHaveBeenCalled();
      expect(mockEmailSend).not.toHaveBeenCalled();
    });

    it('sends the exception email and prunes on a degraded day', async () => {
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      mockEmailSend.mockResolvedValue({ ok: true });
      const { prune } = armDb({ yesterdayRows: [{ policy: 'report', total: '3', fallbacks: '0', failed: '1' }], priorRows: [] });
      const { runLlmDispatchDigest } = load();
      const out = await runLlmDispatchDigest();
      expect(out).toMatchObject({ emailed: true, pruned: 3 });
      expect(mockEmailSend).toHaveBeenCalledTimes(1);
      expect(mockEmailSend.mock.calls[0][0].to).toBe('contact@wavespestcontrol.com');
      expect(prune.del).toHaveBeenCalled();
    });

    it('emails not_recording when the day had NO heartbeats, even with zero rows', async () => {
      // The gap this lane closes: a day the recorder was dead must produce an
      // email, where before it produced silence.
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      mockEmailSend.mockResolvedValue({ ok: true });
      armDb({ yesterdayRows: [], priorRows: [], heartbeats: 0 });
      const { runLlmDispatchDigest } = load();
      const out = await runLlmDispatchDigest();
      expect(out.emailed).toBe(true);
      expect(out.exceptions[0].kind).toBe('not_recording');
      expect(mockEmailSend.mock.calls[0][0].body).toMatch(/no heartbeat rows were recorded/);
    });

    it('an overnight recovery cannot hide a lost day', async () => {
      // Recorder broken all day, healthy again by 06:25. A digest-time probe
      // would pass and report the lost day clean; heartbeats from the day
      // itself are what make this detectable.
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      mockEmailSend.mockResolvedValue({ ok: true });
      armDb({ yesterdayRows: [], priorRows: [{ policy: 'report', total: 300 }], heartbeats: 0 });
      const { runLlmDispatchDigest } = load();
      const out = await runLlmDispatchDigest();
      expect(out.emailed).toBe(true);
      expect(out.exceptions.map((e) => e.kind)).toContain('not_recording');
    });

    it('sends a SELF-QUALIFYING notice when no coverage has ever existed — never indefinite silence', async () => {
      // A recorder broken from first deploy (or an outage older than the
      // 7-day lookback) must not be silent forever. The stateless answer is a
      // notice that explains itself: expected once on enablement day, and its
      // daily repetition IS the outage signal.
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      mockEmailSend.mockResolvedValue({ ok: true });
      armDb({ yesterdayRows: [], priorRows: [], heartbeats: 0, priorHeartbeats: 0 });
      const { runLlmDispatchDigest } = load();
      const out = await runLlmDispatchDigest();
      expect(out.emailed).toBe(true);
      expect(mockEmailSend.mock.calls[0][0].body).toMatch(/expected if GATE_LLM_DISPATCH_METRICS was enabled/);
      expect(mockEmailSend.mock.calls[0][0].body).toMatch(/repeats tomorrow/);
    });

    it('counts DISTINCT HOURS, so replica duplicates cannot inflate coverage', async () => {
      // Two replicas covering only the morning would produce ~20 heartbeat
      // ROWS but only ~10 distinct hours — a half-dead day must not read as
      // fully covered. The query is what enforces this; assert its shape.
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      mockEmailSend.mockResolvedValue({ ok: true });
      const hb = makeChain([], 0, { first: { n: '10' } });
      mockDb
        .mockReturnValueOnce(makeChain([], 1))
        .mockReturnValueOnce(makeChain([]))
        .mockReturnValueOnce(makeChain([{ policy: 'report', total: '300', fallbacks: '0', failed: '0' }]))
        .mockReturnValueOnce(makeChain([])) // recent-window stats
        .mockReturnValueOnce(hb)
        .mockReturnValueOnce(makeChain([], 0, { first: { n: '168' } }));
      const { runLlmDispatchDigest } = load();
      const out = await runLlmDispatchDigest();
      expect(hb.count).toHaveBeenCalledWith({ n: expect.stringMatching(/DISTINCT date_trunc\('hour', created_at\)/) });
      // 10 distinct hours is below MIN_DAY_COVERAGE → absence not judged
      // (no gone_silent), and the partial coverage is itself surfaced.
      expect(out.exceptions.map((e) => e.kind)).toEqual(['not_recording']);
      expect(out.exceptions[0].detail).toMatch(/only 10 of ~24 hours/);
    });

    it('surfaces a PARTIALLY covered day and still skips gone-silent', async () => {
      // Most of a day's metrics can be lost while a few late heartbeats
      // exist; that must email (codex r7) — but "policy X recorded nothing"
      // on an incomplete window still proves nothing, so gone_silent stays
      // off and only the coverage exception is reported.
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      mockEmailSend.mockResolvedValue({ ok: true });
      armDb({
        yesterdayRows: [],
        priorRows: [{ policy: 'report', total: '300', fallbacks: '0', failed: '0' }],
        heartbeats: 3,
        priorHeartbeats: 168,
      });
      const { runLlmDispatchDigest } = load();
      const out = await runLlmDispatchDigest();
      expect(out.exceptions.map((e) => e.kind)).toEqual(['not_recording']);
      expect(out.exceptions[0].detail).toMatch(/only 3 of ~24 hours/);
      expect(mockEmailSend).toHaveBeenCalledTimes(1);
    });

    it('states UNKNOWN rather than asserting breakage on a zero-heartbeat day', async () => {
      // The gate may simply have been off for that day; claiming the recorder
      // failed would be a guess. Reporting "cannot be read as healthy" is true
      // either way.
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      mockEmailSend.mockResolvedValue({ ok: true });
      armDb({ yesterdayRows: [], priorRows: [], heartbeats: 0, priorHeartbeats: 168 });
      const { runLlmDispatchDigest } = load();
      const out = await runLlmDispatchDigest();
      expect(out.emailed).toBe(true);
      expect(mockEmailSend.mock.calls[0][0].body).toMatch(/UNKNOWN/);
      expect(mockEmailSend.mock.calls[0][0].body).toMatch(/failed or the feature was disabled/);
      // The wrapper must not re-assert breakage around the UNKNOWN wording.
      expect(mockEmailSend.mock.calls[0][0].body).not.toMatch(/could not write/);
    });

    it('does not run gone-silent on an unjudgeable day (only the coverage notice fires)', async () => {
      // No coverage means absence proves nothing — prior-week policies must
      // not each fire gone_silent just because the day recorded nothing.
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      mockEmailSend.mockResolvedValue({ ok: true });
      armDb({
        yesterdayRows: [],
        priorRows: [{ policy: 'report', total: '300', fallbacks: '0', failed: '0' }],
        heartbeats: 0,
        priorHeartbeats: 0,
      });
      const { runLlmDispatchDigest } = load();
      const out = await runLlmDispatchDigest();
      expect(out.exceptions.map((e) => e.kind)).toEqual(['not_recording']);
      expect(out.exceptions.some((e) => e.kind === 'gone_silent')).toBe(false);
    });

    it('a prune failure is maintenance-only: logged, digest continues, no outage email', async () => {
      // DELETE deadlocking or losing its grant says nothing about recorder
      // health while INSERT/SELECT still work (codex r7) — the digest must
      // keep reading and reporting provider incidents.
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      mockEmailSend.mockResolvedValue({ ok: true });
      armDb({
        yesterdayRows: [{ policy: 'report', total: '3', fallbacks: '0', failed: '1' }],
        priorRows: [],
        pruneError: 'deadlock detected',
      });
      const { runLlmDispatchDigest } = load();
      const out = await runLlmDispatchDigest();
      expect(out.pruneError).toMatch(/deadlock/);
      // The REAL provider incident was still evaluated and emailed; no
      // not_recording exception came from the prune.
      expect(out.exceptions.map((e) => e.kind)).toEqual(['all_providers_failed']);
    });

    it('respects the kill switch even when the prune throws (gate off = fully dark)', async () => {
      armDb({ yesterdayRows: [], priorRows: [], pruneError: 'connection terminated' });
      const { runLlmDispatchDigest } = load();
      await expect(runLlmDispatchDigest()).resolves.toMatchObject({ skipped: 'gate_off', pruneError: expect.stringMatching(/connection terminated/) });
      expect(mockEmailSend).not.toHaveBeenCalled();
    });

    it('logs when the DB-failure alert itself cannot be delivered', async () => {
      // email.send resolves { ok: false } rather than throwing, so an
      // unchecked result would silently lose the alert.
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      mockEmailSend.mockResolvedValue({ ok: false, error: 'smtp unconfigured' });
      const logger = require('../services/logger');
      armDb({ yesterdayRows: [], priorRows: [], statsError: 'relation does not exist' });
      const { runLlmDispatchDigest } = load();
      await expect(runLlmDispatchDigest()).rejects.toThrow(/relation does not exist/);
      expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/ALERT UNDELIVERED.*smtp unconfigured/));
    });

    it('EMAILS when the table itself is unreadable, then fails the job', async () => {
      // The worst case must not be silent: if the retention DELETE throws
      // (missing table / dead DB) the alert has to go out over SMTP, which
      // does not depend on the database being reported on.
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      process.env.GATE_OPS_DIGESTS_IN_APP = 'true';
      process.env.GATE_AGENT_ACTIVITY = 'true';
      const deliver = jest.fn(() => { throw new Error('DB-dependent bell must not be attempted'); });
      jest.doMock('../services/ops-digest', () => ({ deliverOpsDigest: deliver }));
      mockEmailSend.mockResolvedValue({ ok: true });
      // A truly missing table fails the READS, not just the delete — this is
      // how the real failure presents (codex r3 caught the earlier version
      // simulating it via an impossible prune-only failure).
      armDb({ yesterdayRows: [], priorRows: [], statsError: 'relation "llm_dispatch_log" does not exist' });
      try {
        const { runLlmDispatchDigest } = load();
        await expect(runLlmDispatchDigest()).rejects.toThrow(/does not exist/);
        expect(mockEmailSend).toHaveBeenCalledTimes(1);
        expect(mockEmailSend.mock.calls[0][0].body).toMatch(/could not read llm_dispatch_log/);
        expect(deliver).not.toHaveBeenCalled();
        expect(mockDb).toHaveBeenCalledTimes(6);
      } finally { jest.dontMock('../services/ops-digest'); }
    });

    it('retires the standing exception bell on a proven clean day under its delivery lock', async () => {
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      armDb({ yesterdayRows: [{ policy: 'report', total: '3', fallbacks: '0', failed: '0' }], priorRows: [] });
      const retire = jest.fn(async () => 1);
      jest.doMock('../services/ops-digest-fall-off', () => ({ retireIfClean: retire }));
      try {
        const { runLlmDispatchDigest } = load();
        expect((await runLlmDispatchDigest()).exceptions).toEqual([]);
        expect(retire).toHaveBeenCalledWith('llm-dispatch-exceptions', { lockKey: 'ops-digest:llm-dispatch-exceptions' });
        expect(mockEmailSend).not.toHaveBeenCalled();
      } finally { jest.dontMock('../services/ops-digest-fall-off'); }
    });

    it('marks its own already-alerted failures so the scheduler cannot double-email', async () => {
      // The scheduler catch fires alertRecorderUnreachable for throws that
      // never produced an alert (advisory-lock query death); failures the
      // digest ALREADY emailed for must carry err.alerted = true.
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      mockEmailSend.mockResolvedValue({ ok: true });
      armDb({ yesterdayRows: [], priorRows: [], statsError: 'relation gone' });
      const { runLlmDispatchDigest } = load();
      const err = await runLlmDispatchDigest().catch((e) => e);
      expect(err.message).toMatch(/relation gone/);
      expect(err.alerted).toBe(true);
    });

    it('does NOT claim alerted when the alert email failed to send — the scheduler retry must stay live', async () => {
      // DB outage + transient SMTP failure: err.alerted=true here would
      // suppress the scheduler's alertRecorderUnreachable fallback, losing
      // the only retry that could still reach the operator (codex #3130 r1).
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      mockEmailSend.mockResolvedValue({ ok: false, error: 'smtp 421' });
      armDb({ yesterdayRows: [], priorRows: [], statsError: 'relation gone' });
      const { runLlmDispatchDigest } = load();
      const err = await runLlmDispatchDigest().catch((e) => e);
      expect(err.message).toMatch(/relation gone/);
      expect(err.alerted).toBe(false);
    });

    it('builds the probe from the LIVE knex connection config, not a URL heuristic', async () => {
      // 127.0.0.1-style local URLs must not be forced onto SSL by a
      // "localhost" substring check (codex #3130 r1). With the db mock
      // exposing no client config, the probe falls back to DATABASE_URL —
      // and must never inject an ssl option of its own.
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      const { Client } = require('pg');
      const { alertRecorderUnreachable } = load();
      await alertRecorderUnreachable('no_connection');
      const cfg = Client.mock.calls[Client.mock.calls.length - 1][0];
      expect(cfg).not.toHaveProperty('ssl');
      expect(cfg.connectionTimeoutMillis).toBe(4000);
    });

    it('stays silent on a quiet day when heartbeats prove the recorder was alive', async () => {
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      armDb({ yesterdayRows: [], priorRows: [], heartbeats: 24 });
      const { runLlmDispatchDigest } = load();
      const out = await runLlmDispatchDigest();
      expect(out).toMatchObject({ emailed: false });
      expect(mockEmailSend).not.toHaveBeenCalled();
    });

    it('reads chain rows only and counts heartbeats by row_kind — call/session ledger rows never reach the stats', async () => {
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      const yesterday = makeChain([]);
      const prior = makeChain([]);
      const hb = makeChain([], 0, { first: { n: '24' } });
      mockDb
        .mockReturnValueOnce(makeChain([], 0))
        .mockReturnValueOnce(yesterday)
        .mockReturnValueOnce(prior)
        .mockReturnValueOnce(makeChain([]))
        .mockReturnValueOnce(hb)
        .mockReturnValueOnce(makeChain([], 0, { first: { n: '168' } }));
      const { runLlmDispatchDigest } = load();
      await runLlmDispatchDigest();
      expect(yesterday.where).toHaveBeenCalledWith('row_kind', 'chain');
      expect(prior.where).toHaveBeenCalledWith('row_kind', 'chain');
      expect(hb.andWhere).toHaveBeenCalledWith('row_kind', 'heartbeat');
    });

    it('stays silent on a green day', async () => {
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      armDb({ yesterdayRows: [{ policy: 'report', total: '40', fallbacks: '1', failed: '0' }], priorRows: [] });
      const { runLlmDispatchDigest } = load();
      const out = await runLlmDispatchDigest();
      expect(out).toMatchObject({ emailed: false });
      expect(mockEmailSend).not.toHaveBeenCalled();
    });

    it('FAILS the job when the exception email cannot be sent (after pruning)', async () => {
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      mockEmailSend.mockResolvedValue({ ok: false, error: 'smtp down' });
      const { prune } = armDb({ yesterdayRows: [{ policy: 'report', total: '3', fallbacks: '0', failed: '1' }], priorRows: [] });
      const { runLlmDispatchDigest } = load();
      await expect(runLlmDispatchDigest()).rejects.toThrow(/digest email failed.*smtp down/);
      // Retention pruning is independent of delivery and must still have run.
      expect(prune.del).toHaveBeenCalled();
    });

    it('skips gone_silent for deepAnalysis when GATE_AUTONOMOUS_CONTENT is off, and flags it when enabled', async () => {
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      process.env.GATE_AUTONOMOUS_CONTENT = 'false';
      const retire = jest.fn(async () => 1);
      jest.doMock('../services/ops-digest-fall-off', () => ({ retireIfClean: retire }));
      try {
        armDb({
          yesterdayRows: [{ policy: 'report', total: '30', fallbacks: '0', failed: '0' }],
          priorRows: [
            { policy: 'deepAnalysis', total: '17', activeDays: '4' },
            { policy: 'report', total: '200', activeDays: '7' },
          ],
          recentRows: [{ policy: 'report', total: '30', fallbacks: '0', failed: '0' }],
        });
        const { runLlmDispatchDigest } = load();
        const pausedOut = await runLlmDispatchDigest();
        expect(pausedOut.exceptions).toEqual([]);
        expect(retire).toHaveBeenCalledWith('llm-dispatch-exceptions', { lockKey: 'ops-digest:llm-dispatch-exceptions' });

        process.env.GATE_AUTONOMOUS_CONTENT = 'true';
        mockEmailSend.mockResolvedValue({ ok: true });
        armDb({
          yesterdayRows: [{ policy: 'report', total: '30', fallbacks: '0', failed: '0' }],
          priorRows: [
            { policy: 'deepAnalysis', total: '17', activeDays: '4' },
            { policy: 'report', total: '200', activeDays: '7' },
          ],
          recentRows: [{ policy: 'report', total: '30', fallbacks: '0', failed: '0' }],
        });
        const { runLlmDispatchDigest: runEnabled } = load();
        const liveOut = await runEnabled();
        expect(liveOut.exceptions).toEqual([expect.objectContaining({ policy: 'deepAnalysis', kind: 'gone_silent' })]);
      } finally { jest.dontMock('../services/ops-digest-fall-off'); }
    });
  });
  describe('served model for fast-speed Anthropic calls', () => {
    const message = (usage) => ({ model: 'claude-opus-5-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 5, ...usage } });

    it('anthropicServedModel adds -fast only when usage.speed is "fast"', () => {
      process.env.GATE_LLM_DISPATCH_METRICS = 'true';
      const { anthropicServedModel } = load();
      expect(anthropicServedModel(message({ speed: 'fast' }))).toBe('claude-opus-5-5-fast');
      expect(anthropicServedModel(message({ speed: 'standard' }))).toBe('claude-opus-5-5');
      expect(anthropicServedModel(message({}))).toBe('claude-opus-5-5');
      expect(anthropicServedModel({ usage: { speed: 'fast' } })).toBeUndefined();
      expect(anthropicServedModel(null)).toBeUndefined();
    });

    it.each([
      [{ speed: 'fast' }, 'claude-opus-5-5-fast'],
      [{ speed: 'standard' }, 'claude-opus-5-5'],
      [{}, 'claude-opus-5-5'],
    ])('ledgerCall files usage %j as served_model %s', async (usage, served) => {
      process.env.GATE_LLM_CALL_LEDGER = 'true';
      const { ledgerCall } = load();
      await ledgerCall('anthropic', 'claude-opus-5-5', async () => message(usage));
      expect(mockInsert.mock.calls[0][0]).toMatchObject({ served_model: served, requested_model: 'claude-opus-5-5' });
    });

    it('a non-Anthropic provider keeps its own model field', async () => {
      process.env.GATE_LLM_CALL_LEDGER = 'true';
      const { ledgerCall } = load();
      await ledgerCall('openai', 'gpt-x', async () => ({ model: 'gpt-x', usage: { speed: 'fast' } }));
      expect(mockInsert.mock.calls[0][0].served_model).toBe('gpt-x');
    });
  });

  describe('circuit-breaker failure reporting in detectExceptions', () => {
    it('distinguishes backup failures from circuit-skipped chains where no backup ran', () => {
      const { detectExceptions } = load();
      const ex = detectExceptions([
        { policy: 'a', total: 10, fallbacks: 0, failed: 2, singleLeg: false, circuitSkippedFailed: 2, circuitSkippedUnattempted: 0 },
        { policy: 'b', total: 10, fallbacks: 0, failed: 1, singleLeg: false, circuitSkippedFailed: 0, circuitSkippedUnattempted: 1 },
        { policy: 'c', total: 10, fallbacks: 0, failed: 3, singleLeg: false, circuitSkippedFailed: 1, circuitSkippedUnattempted: 2 },
      ], []);
      expect(ex.find((e) => e.policy === 'a').detail).toMatch(/2 skipped primary via open circuit and failed on backup/);
      expect(ex.find((e) => e.policy === 'a').detail).not.toMatch(/before backup ran|BOTH providers/);
      expect(ex.find((e) => e.policy === 'b').detail).toMatch(/1 skipped primary via open circuit before backup ran/);
      expect(ex.find((e) => e.policy === 'b').detail).not.toMatch(/failed on backup|BOTH providers/);
      expect(ex.find((e) => e.policy === 'c').detail).toMatch(/1 skipped primary via open circuit and failed on backup; 2 skipped primary via open circuit before backup ran/);
    });
  });
});
