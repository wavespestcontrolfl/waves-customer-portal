/**
 * Estimated LLM spend (services/llm-cost.js, GATE_LLM_COST_TRACKING).
 * Invariants: feed and ledger model ids meet on one key; each provider's
 * token semantics are priced without double counting; a model with no
 * price, or a call with no usage, is counted as unpriced, never guessed; a
 * short or failed feed never overwrites stored prices; the spend check is
 * inert while the gate is off, raises one item on a spike and closes it
 * when spend is back to normal. The SQL and the migration run for real in
 * a disposable schema (skipped without APP_TEST_DATABASE_URL).
 */

const { randomUUID } = require('node:crypto');

const mockRaise = jest.fn();
jest.mock('../services/admin-alert-compose', () => ({ raiseAdminAlert: (...a) => mockRaise(...a) }));
const mockOpenKeys = jest.fn();
const mockCloseKeys = jest.fn();
const mockOpenMeta = jest.fn();
jest.mock('../services/admin-alert-episodes', () => ({
  openAdminAlertKeys: (...a) => mockOpenKeys(...a),
  openAdminAlertMetadata: (...a) => mockOpenMeta(...a),
  closeAdminAlertKeys: (...a) => mockCloseKeys(...a),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const llmCost = require('../services/llm-cost');

const saved = {};
const ENV = ['GATE_LLM_COST_TRACKING', 'GATE_LLM_CALL_LEDGER', 'LLM_COST_ALERT_MIN_USD', 'LLM_COST_ALERT_MULTIPLIER'];
beforeAll(() => { for (const k of ENV) saved[k] = process.env[k]; });
afterAll(() => { for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
beforeEach(() => {
  for (const k of ENV) delete process.env[k];
  mockRaise.mockReset();
  mockOpenKeys.mockReset().mockResolvedValue([]);
  mockCloseKeys.mockReset().mockResolvedValue(0);
  mockOpenMeta.mockReset().mockResolvedValue([]);
});

// A feed body with `extra` filler models so it clears MIN_FEED_ROWS.
function feed(models, extra = llmCost.MIN_FEED_ROWS) {
  const filler = Array.from({ length: extra }, (_, i) => ({ id: `openai/filler-${i}`, pricing: { prompt: '0.000001', completion: '0.000002' } }));
  return { data: [...models, ...filler] };
}
const okFetch = (body) => jest.fn(async () => ({ ok: true, status: 200, json: async () => body }));

describe('model ids', () => {
  test('a feed id and the ledger served model normalise the same way; a date stamp is kept', () => {
    expect(llmCost.normalizeModelId('anthropic/claude-haiku-4.5')).toBe('claude-haiku-4-5');
    expect(llmCost.normalizeModelId('claude-haiku-4-5-20251001')).toBe('claude-haiku-4-5-20251001');
    expect(llmCost.normalizeModelId('openai/gpt-5.6-sol')).toBe(llmCost.normalizeModelId('gpt-5.6-sol'));
    expect(llmCost.normalizeModelId('openai/gpt-4o-2024-08-06')).toBe('gpt-4o-2024-08-06');
    expect(llmCost.normalizeModelId('anthropic/claude-sonnet-4.5:thinking')).toBe('claude-sonnet-4-5');
    expect(llmCost.normalizeModelId('')).toBeNull();
    expect(llmCost.normalizeModelId(null)).toBeNull();
  });

  test('a listed snapshot is priced as itself, never as its alias', () => {
    const prices = new Map([
      ['gpt-4o', { input: 2.5, output: 10 }],
      ['gpt-4o-2024-05-13', { input: 5, output: 15 }],
    ]);
    expect(llmCost.priceFor(prices, 'gpt-4o-2024-05-13')).toEqual({ input: 5, output: 15 });
    expect(llmCost.priceFor(prices, 'gpt-4o')).toEqual({ input: 2.5, output: 10 });
  });

  test('an unlisted snapshot takes its alias price only when no listed snapshot of that alias costs differently', () => {
    const aliasOnly = new Map([['claude-haiku-4-5', { input: 1, output: 5 }]]);
    expect(llmCost.priceFor(aliasOnly, 'claude-haiku-4-5-20251001')).toEqual({ input: 1, output: 5 });
    const agreeing = new Map([['gpt-4o', { input: 2.5, output: 10 }], ['gpt-4o-2024-11-20', { input: 2.5, output: 10 }]]);
    expect(llmCost.priceFor(agreeing, 'gpt-4o-2024-08-06')).toEqual({ input: 2.5, output: 10 });
    const disagreeing = new Map([['gpt-4o', { input: 2.5, output: 10 }], ['gpt-4o-2024-05-13', { input: 5, output: 15 }]]);
    expect(llmCost.priceFor(disagreeing, 'gpt-4o-2024-08-06')).toBeNull();
    // the audio input rate is part of the price: a snapshot that differs only there disagrees too
    const audioDiffers = new Map([['gemini-3-8-flash', { input: 0.3, output: 2.5, audioInput: 1 }], ['gemini-3-8-flash-2026-09-01', { input: 0.3, output: 2.5, audioInput: 0.3 }]]);
    expect(llmCost.priceFor(audioDiffers, 'gemini-3-8-flash-2026-10-01')).toBeNull();
  });

  test('a preview build or other lookalike the feed does not list is unpriced', () => {
    const prices = new Map([['gemini-3-8-flash', { input: 0.3, output: 2.5 }]]);
    expect(llmCost.priceFor(prices, 'gemini-3.8-flash-preview-09-2026')).toBeNull();
    expect(llmCost.priceFor(prices, 'gemini-3.8-pro')).toBeNull();
    expect(llmCost.priceFor(prices, 'gemini-3.8-flash')).toEqual({ input: 0.3, output: 2.5 });
  });
});

describe('parseFeed', () => {
  test('keeps priced anthropic / openai / google models per million tokens; drops variants, other vendors and unpriced rows', () => {
    const at = new Date('2026-10-01T11:40:00Z');
    const rows = llmCost.parseFeed({
      data: [
        { id: 'anthropic/claude-opus-5.5', pricing: { prompt: '0.000005', completion: '0.000025', input_cache_read: '0.0000005', input_cache_write: '0.00000625' } },
        { id: 'google/gemini-3.8-flash', pricing: { prompt: '0.0000003', completion: '0.0000025', internal_reasoning: '0.0000025', audio: '0.000001' } },
        { id: 'openai/gpt-5.6-sol:free', pricing: { prompt: '0', completion: '0' } },
        { id: 'meta-llama/llama-4', pricing: { prompt: '0.0000001', completion: '0.0000001' } },
        { id: 'openai/gpt-router', pricing: { prompt: '-1', completion: '-1' } },
        { id: 'openai/gpt-5.6-sol-2026-08-01', pricing: { prompt: '0.000002', completion: '0.000008' } },
        { id: 'openai/gpt-5.6-sol', pricing: { prompt: '0.0000015', completion: '0.000006' } },
      ],
    }, at);
    const byKey = Object.fromEntries(rows.map((r) => [r.model_key, r]));
    expect(Object.keys(byKey).sort()).toEqual(['claude-opus-5-5', 'gemini-3-8-flash', 'gpt-5-6-sol', 'gpt-5-6-sol-2026-08-01']);
    expect(byKey['claude-opus-5-5']).toMatchObject({ provider: 'anthropic', input_per_mtok: 5, output_per_mtok: 25, cache_read_per_mtok: 0.5, cache_write_per_mtok: 6.25, audio_input_per_mtok: null, fetched_at: at });
    // audio input has its own rate, here above the text rate
    expect(byKey['gemini-3-8-flash']).toMatchObject({ provider: 'gemini', input_per_mtok: 0.3, cache_read_per_mtok: null, reasoning_per_mtok: 2.5, audio_input_per_mtok: 1 });
    // a dated snapshot keeps its own row and price beside the alias
    expect(byKey['gpt-5-6-sol']).toMatchObject({ source_model_id: 'openai/gpt-5.6-sol', input_per_mtok: 1.5 });
    expect(byKey['gpt-5-6-sol-2026-08-01']).toMatchObject({ source_model_id: 'openai/gpt-5.6-sol-2026-08-01', input_per_mtok: 2 });
  });
});

describe('long-prompt tiers', () => {
  const M = 1_000_000;

  test('the feed\'s overrides are kept as tiers per million tokens; an unreadable tier leaves the model out', () => {
    const at = new Date('2026-10-01T11:40:00Z');
    const rows = llmCost.parseFeed({
      data: [
        { id: 'openai/gpt-6-sol', pricing: { prompt: '0.000002', completion: '0.000008', overrides: [{ min_prompt_tokens: 272000, prompt: '0.000004', completion: '0.000015', input_cache_read: '0.0000004', audio: '0.000006' }] } },
        { id: 'openai/gpt-6-luna', pricing: { prompt: '0.0000001', completion: '0.0000004', overrides: [{ prompt: '0.0000002', completion: '0.00000075' }] } },
        { id: 'openai/gpt-6-astra', pricing: { prompt: '0.00001', completion: '0.00004' } },
      ],
    }, at);
    const byKey = Object.fromEntries(rows.map((r) => [r.model_key, r]));
    expect(Object.keys(byKey).sort()).toEqual(['gpt-6-astra', 'gpt-6-sol']);
    expect(JSON.parse(byKey['gpt-6-sol'].pricing_tiers)).toEqual([
      { min_prompt_tokens: 272000, input_per_mtok: 4, output_per_mtok: 15, cache_read_per_mtok: 0.4, cache_write_per_mtok: null, reasoning_per_mtok: null, audio_input_per_mtok: 6 },
    ]);
    expect(byKey['gpt-6-astra'].pricing_tiers).toBeNull();
  });

  test('a cache write bills at the higher of the five-minute and one-hour rates: the ledger does not say which', () => {
    const [row] = llmCost.parseFeed({ data: [{ id: 'anthropic/claude-opus-5.5', pricing: { prompt: '0.000004', completion: '0.00002', input_cache_write: '0.000005', input_cache_write_1h: '0.000008' } }] }, new Date());
    expect(row.cache_write_per_mtok).toBe(8);
    const [only5m] = llmCost.parseFeed({ data: [{ id: 'anthropic/claude-opus-5.5', pricing: { prompt: '0.000004', completion: '0.00002', input_cache_write: '0.000005' } }] }, new Date());
    expect(only5m.cache_write_per_mtok).toBe(5);
  });

  test('a call bills at the highest tier its whole prompt reaches', () => {
    const p = { input: 2, output: 8, tiers: [{ minPromptTokens: 272000, input: 4, output: 15 }] };
    expect(llmCost.ratesForCall(p, 271999)).toBe(p);
    expect(llmCost.ratesForCall(p, 272000)).toBe(p.tiers[0]);
    // anthropic counts cache reads and writes into the prompt; the others report them inside input
    expect(llmCost.promptTokens('anthropic', { input_tokens: 100, cached_input_tokens: 200, cache_write_tokens: 300 })).toBe(600);
    expect(llmCost.promptTokens('openai', { input_tokens: 600, cached_input_tokens: 200 })).toBe(600);
  });

  test('per-call rows are priced at their tier, summed rows at the base rate, and a tier with no rate is unpriced', () => {
    const prices = new Map([
      ['gpt-6-sol', { input: 2, output: 8, tiers: [{ minPromptTokens: 272000, input: 4, output: 15 }] }],
      ['gpt-6-luna', { input: 0.1, output: 0.4, tiers: [{ minPromptTokens: 272000, input: null, output: null }] }],
    ]);
    const rows = [
      { lane_id: 'report', provider: 'openai', model: 'gpt-6-sol', calls: 3, usage_unknown: 0, input_tokens: M, output_tokens: 0 },
      { lane_id: 'report', provider: 'openai', model: 'gpt-6-sol', calls: 1, usage_unknown: 0, per_call: true, input_tokens: M, output_tokens: 0 },
      { lane_id: 'report', provider: 'openai', model: 'gpt-6-luna', calls: 1, usage_unknown: 0, per_call: true, input_tokens: 300000, output_tokens: 0 },
    ];
    const out = llmCost.foldLaneCosts(rows, prices).get('report');
    expect(out.usd).toBeCloseTo(2 + 4, 9);
    expect(out.unpricedCalls).toBe(1);
  });

  test('a session turn reaching a tier may be several short calls: unpriced; one below every tier stays base-rate', () => {
    const prices = new Map([['claude-opus-5-5', { input: 5, output: 25, tiers: [{ minPromptTokens: 200000, input: 10, output: 37.5 }] }]]);
    const turn = (input) => ({ lane_id: 'lead_agent', row_kind: 'session_turn', provider: 'anthropic', model: 'claude-opus-5-5', calls: 1, usage_unknown: 0, per_call: true, input_tokens: input, output_tokens: 0 });
    // three 90k-token calls in one turn: 270k in total, no single call past 200k
    const out = llmCost.foldLaneCosts([turn(270000), { ...turn(100000), per_call: undefined }], prices).get('lead_agent');
    expect(out.usd).toBeCloseTo(0.5, 9);
    expect(out.unpricedCalls).toBe(1);
  });
});

describe('costUsd', () => {
  const p = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, reasoning: null };
  const M = 1_000_000;

  test('anthropic: input excludes cache reads and writes, each billed at its own rate', () => {
    expect(llmCost.costUsd('anthropic', { input_tokens: M, cached_input_tokens: M, cache_write_tokens: M, output_tokens: M }, p))
      .toBeCloseTo(3 + 0.3 + 3.75 + 15, 9);
  });

  test('openai: cached tokens are inside input, reasoning inside output — neither double counted', () => {
    expect(llmCost.costUsd('openai', { input_tokens: M, cached_input_tokens: M / 2, output_tokens: M, reasoning_tokens: M / 2 }, p))
      .toBeCloseTo(1.5 + 0.15 + 15, 9);
  });

  test('gemini: cached tokens inside input, thoughts billed beside output', () => {
    expect(llmCost.costUsd('gemini', { input_tokens: M, cached_input_tokens: 0, output_tokens: M, reasoning_tokens: M }, p))
      .toBeCloseTo(3 + 15 + 15, 9);
  });

  test('a missing cache rate bills at the input rate; no price or an unknown provider is null', () => {
    expect(llmCost.costUsd('anthropic', { cached_input_tokens: M }, { input: 3, output: 15 })).toBeCloseTo(3, 9);
    // a cache write can cost more than input: no listed write rate = unpriced, never the input rate
    expect(llmCost.costUsd('anthropic', { input_tokens: M, cache_write_tokens: 1 }, { input: 3, output: 15 })).toBeNull();
    expect(llmCost.costUsd('anthropic', { input_tokens: M, cache_write_tokens: 0 }, { input: 3, output: 15 })).toBeCloseTo(3, 9);
    expect(llmCost.costUsd('anthropic', { input_tokens: M }, null)).toBeNull();
    expect(llmCost.costUsd('perplexity', { input_tokens: M }, p)).toBeNull();
  });
});

describe('foldLaneCosts', () => {
  test('sums priced models per lane; an unlisted model and calls with no usage are unpriced', () => {
    const prices = new Map([['claude-sonnet-5', { input: 3, output: 15 }]]);
    const rows = [
      { lane_id: 'sms_draft', provider: 'anthropic', model: 'claude-sonnet-5', calls: 4, usage_unknown: 1, input_tokens: 1_000_000, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 0, reasoning_tokens: 0 },
      { lane_id: 'sms_draft', provider: 'openai', model: 'gpt-unlisted', calls: 2, usage_unknown: 0, input_tokens: 5, output_tokens: 5 },
      { lane_id: 'call_extraction', provider: 'anthropic', model: null, calls: 3, usage_unknown: 3, input_tokens: 0, output_tokens: 0 },
    ];
    const out = llmCost.foldLaneCosts(rows, prices);
    expect(out.get('sms_draft').usd).toBeCloseTo(3, 9);
    expect(out.get('sms_draft').unpricedCalls).toBe(3);
    expect(out.get('call_extraction')).toEqual({ usd: 0, unpricedCalls: 3, calls: 3 });
  });

  test('a lane that sends audio prices every input token at the dearer audio rate; other lanes keep the text rate', () => {
    const prices = new Map([['gemini-3-5-flash', { input: 1.5, output: 10, cacheRead: 0.15, audioInput: 3 }]]);
    const row = (laneId) => ({ lane_id: laneId, provider: 'gemini', model: 'gemini-3.5-flash', calls: 1, usage_unknown: 0, input_tokens: 1_000_000, cached_input_tokens: 500_000, output_tokens: 0, reasoning_tokens: 0 });
    const out = llmCost.foldLaneCosts([row('call_sound_check'), row('report')], prices);
    expect(llmCost.AUDIO_INPUT_LANES.has('call_sound_check')).toBe(true);
    expect(out.get('call_sound_check').usd).toBeCloseTo(3, 9);
    expect(out.get('report').usd).toBeCloseTo(0.75 + 0.075, 9);
  });

  test('a listening model is priced as audio on any lane; picture output is counted but never priced as text', () => {
    const rate = { input: 1.5, output: 10, cacheRead: null, audioInput: 3 };
    const prices = new Map([['gemini-transcribe-1', rate], ['gemini-3-5-flash', rate]]);
    const row = (laneId, model) => ({ lane_id: laneId, provider: 'gemini', model, calls: 1, usage_unknown: 0, input_tokens: 1_000_000, output_tokens: 1_000_000, reasoning_tokens: 0 });
    const out = llmCost.foldLaneCosts([row('visit_capture', 'gemini-transcribe-1'), row('image_gen', 'gemini-3.5-flash')], prices);
    expect(out.get('visit_capture').usd).toBeCloseTo(13, 9);
    expect(out.get('image_gen')).toEqual({ usd: 0, unpricedCalls: 1, calls: 1 });
  });

  test('a pinned decision model is priced as the release the feed lists; another release is not', () => {
    const feed = { data: [
      { id: 'typesafe/jev-1.13', pricing: { prompt: '0.000000042', completion: '0' } },
      { id: 'cloudflare/clef-flash', pricing: { prompt: '0.000000038', completion: '0' } },
    ] };
    const [listed, clef] = llmCost.parseFeed(feed, new Date());
    expect(clef).toMatchObject({ model_key: 'clef-flash', provider: 'cloudflare', input_per_mtok: 0.038 });
    expect(llmCost.costUsd('cloudflare', { input_tokens: 1_000_000, output_tokens: 5 }, { input: 0.038, output: 0 })).toBeCloseTo(0.038, 9);
    expect(listed).toMatchObject({ model_key: 'jev-1-13', provider: 'typesafe', input_per_mtok: 0.042, output_per_mtok: 0 });
    const prices = new Map([[listed.model_key, { input: 0.042, output: 0, cacheRead: null }]]);
    const row = (laneId, model) => ({ lane_id: laneId, provider: 'typesafe', model, calls: 1, usage_unknown: 0, input_tokens: 1_000_000, output_tokens: 1_000_000, reasoning_tokens: 0 });
    const out = llmCost.foldLaneCosts([row('pinned', 'jev-1.13.0'), row('newer', 'jev-1.14.0')], prices);
    expect(out.get('pinned').usd).toBeCloseTo(0.042, 9);
    expect(out.get('newer')).toEqual({ usd: 0, unpricedCalls: 1, calls: 1 });
  });

  test('a batch API lane is priced at half the listed rates', () => {
    const prices = new Map([['gemini-4-hydrogen', { input: 1.5, output: 7.5, cacheRead: null, reasoning: 10 }]]);
    const row = (laneId) => ({ lane_id: laneId, provider: 'gemini', model: 'gemini-4-hydrogen', calls: 1, usage_unknown: 0, input_tokens: 1_000_000, output_tokens: 1_000_000, reasoning_tokens: 1_000_000 });
    const out = llmCost.foldLaneCosts([row('station_placement'), row('report')], prices);
    expect(out.get('report').usd).toBeCloseTo(19, 9);
    expect(out.get('station_placement').usd).toBeCloseTo(9.5, 9);
  });
});

describe('failed calls and unknown usage', () => {
  const prices = new Map([['claude-sonnet-5', { input: 3, output: 15 }]]);
  const M = 1_000_000;
  // usage_unknown comes from the ledger query, which does not count failed calls the
  // provider refused before processing (the PostgreSQL tests below prove that SQL)
  const laneRow = (over) => ({ lane_id: 'sms_draft', provider: 'anthropic', model: 'claude-sonnet-5', calls: 1, usage_unknown: 0, input_tokens: M, output_tokens: 0, ...over });
  const day = new Map([['sms_draft', { usd: 12, unpricedCalls: 0 }]]);
  const spikeLanes = (baselineRows) => llmCost.findSpikes(day, llmCost.foldLaneCosts(baselineRows, prices), { minUsd: 5, multiplier: 3, baselineDays: 7 }).map((s) => s.laneId);

  test('a refused call with no usage leaves the lane priced, so its spike check still runs', () => {
    // 7 priced calls ($21 over 7 days = $3 a day) + 2 refused calls with null counters (summed to 0, none unknown)
    const rows = [laneRow({ calls: 7, input_tokens: 7 * M }), laneRow({ calls: 2, usage_unknown: 0, input_tokens: 0 })];
    expect(llmCost.foldLaneCosts(rows, prices).get('sms_draft').unpricedCalls).toBe(0);
    expect(spikeLanes(rows)).toEqual(['sms_draft']); // $12 is 4 x the $3 average: the baseline is judged, so the spike is found
  });

  test('a successful call with no usage still counts as unpriced and still turns the lane check off', () => {
    const rows = [laneRow({ calls: 7, input_tokens: 7 * M }), laneRow({ calls: 1, usage_unknown: 1, input_tokens: 0 })];
    expect(llmCost.foldLaneCosts(rows, prices).get('sms_draft').unpricedCalls).toBe(1);
    expect(spikeLanes(rows)).toEqual([]);
  });

  test('a provider with no rate (typesafe, cloudflare) stays unpriced: its calls are never priced as $0', () => {
    for (const provider of ['typesafe', 'cloudflare']) {
      const out = llmCost.foldLaneCosts([laneRow({ lane_id: 'decide', provider, model: 'jev', calls: 2, usage_unknown: 2, input_tokens: 0 })], prices);
      expect(out.get('decide')).toEqual({ usd: 0, unpricedCalls: 2, calls: 2 });
    }
  });
});

describe('findSpikes', () => {
  test('a spike clears both the minimum and the multiple of the lane average; a lane new this week needs only the minimum', () => {
    const day = new Map([['a', { usd: 12 }], ['b', { usd: 12 }], ['c', { usd: 4 }], ['d', { usd: 6 }]]);
    const baseline = new Map([['a', { usd: 14 }], ['b', { usd: 35 }], ['c', { usd: 0 }]]);
    const spikes = llmCost.findSpikes(day, baseline, { minUsd: 5, multiplier: 3, baselineDays: 7 });
    expect(spikes.map((s) => s.laneId)).toEqual(['a', 'd']);
    expect(spikes[0]).toEqual({ laneId: 'a', usd: 12, avgUsd: 2 });
  });

  test('a lane whose baseline has unpriced calls is not checked: its average would read low', () => {
    const day = new Map([['a', { usd: 12, unpricedCalls: 0 }], ['b', { usd: 12, unpricedCalls: 3 }]]);
    const baseline = new Map([['a', { usd: 0, unpricedCalls: 40 }], ['b', { usd: 7, unpricedCalls: 0 }]]);
    expect(llmCost.findSpikes(day, baseline, { minUsd: 5, multiplier: 3, baselineDays: 7 }).map((s) => s.laneId)).toEqual(['b']);
  });

  test('findSkippedUnpriced surfaces lanes clearing minUsd that were skipped due to unpriced baseline calls', () => {
    const day = new Map([['a', { usd: 12 }], ['b', { usd: 3 }], ['c', { usd: 20 }]]);
    const baseline = new Map([['a', { usd: 0, unpricedCalls: 2 }], ['b', { usd: 0, unpricedCalls: 5 }], ['c', { usd: 7, unpricedCalls: 0 }]]);
    expect(llmCost.findSkippedUnpriced(day, baseline, { minUsd: 5 })).toEqual([{ laneId: 'a', usd: 12, unpricedCalls: 2 }]);
  });
});

describe('findIntradaySpikes', () => {
  test('requires minCalls, minUsd, and multiplier over baseline daily average, skipping unpriced baselines', () => {
    const today = new Map([
      ['big_loop', { usd: 7.5, calls: 80, unpricedCalls: 0 }],
      ['second_loop', { usd: 9.0, calls: 30, unpricedCalls: 0 }],
      ['few_calls', { usd: 10.0, calls: 10, unpricedCalls: 0 }], // below minCalls=25
      ['under_usd', { usd: 2.5, calls: 50, unpricedCalls: 0 }], // below minUsd=3
      ['normal_busy', { usd: 5.0, calls: 40, unpricedCalls: 0 }], // 5 < 4 * 2/day
      ['unpriced_base', { usd: 12.0, calls: 60, unpricedCalls: 0 }],
    ]);
    const baseline = new Map([
      ['big_loop', { usd: 7.0, unpricedCalls: 0 }], // $1/day avg
      ['second_loop', { usd: 0, unpricedCalls: 0 }], // new lane: clears minCalls + minUsd
      ['normal_busy', { usd: 14.0, unpricedCalls: 0 }], // $2/day avg
      ['unpriced_base', { usd: 0, unpricedCalls: 2 }], // fail-closed skip
    ]);
    const spikes = llmCost.findIntradaySpikes(today, baseline, { minUsd: 3, multiplier: 4, minCalls: 25, baselineDays: 7 });
    expect(spikes).toEqual([
      { laneId: 'second_loop', usd: 9.0, avgUsd: 0, calls: 30 },
      { laneId: 'big_loop', usd: 7.5, avgUsd: 1, calls: 80 },
    ]);
  });
});

describe('pullPrices', () => {
  function fakeConn() {
    const calls = [];
    const conn = jest.fn(() => {
      const q = {
        insert: jest.fn((rows) => { calls.push(rows); return q; }),
        onConflict: jest.fn(() => q),
        merge: jest.fn(async () => undefined),
        whereNotIn: jest.fn(() => q),
        del: jest.fn(async () => 0),
      };
      return q;
    });
    conn.transaction = jest.fn((work) => work(conn));
    return { conn, calls };
  }

  test('a healthy feed upserts every usable model', async () => {
    const { conn, calls } = fakeConn();
    const res = await llmCost.pullPrices({ conn, fetchImpl: okFetch(feed([{ id: 'anthropic/claude-opus-5.5', pricing: { prompt: '0.000005', completion: '0.000025' } }])) });
    expect(res.models).toBe(llmCost.MIN_FEED_ROWS + 1);
    expect(calls[0].some((r) => r.model_key === 'claude-opus-5-5')).toBe(true);
    expect(conn).toHaveBeenCalledWith('llm_model_prices');
  });

  test('a short feed or an error answer writes nothing', async () => {
    const { conn, calls } = fakeConn();
    await expect(llmCost.pullPrices({ conn, fetchImpl: okFetch(feed([], 3)) })).rejects.toThrow(/only 3 usable models/);
    await expect(llmCost.pullPrices({ conn, fetchImpl: jest.fn(async () => ({ ok: false, status: 503 })) })).rejects.toThrow(/503/);
    expect(calls).toHaveLength(0);
  });
});

test('the spend check does nothing while the call ledger is off: no data is not a recovery', async () => {
  process.env.GATE_LLM_COST_TRACKING = 'true';
  const fetchImpl = jest.fn();
  await expect(llmCost.runLlmCostCheck({ conn: jest.fn(), fetchImpl })).resolves.toEqual({ ran: false, reason: 'ledger_off' });
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(mockRaise).not.toHaveBeenCalled();
  expect(mockCloseKeys).not.toHaveBeenCalled();
});

test('the spend check does nothing while the gate is off', async () => {
  const fetchImpl = jest.fn();
  await expect(llmCost.runLlmCostCheck({ conn: jest.fn(), fetchImpl })).resolves.toEqual({ ran: false, reason: 'gate_off' });
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(mockRaise).not.toHaveBeenCalled();
});

test('the intraday runaway check respects gates, handles empty prices/rows, and raises a valid alert spec', async () => {
  await expect(llmCost.runIntradayLlmCostCheck({ conn: jest.fn() })).resolves.toEqual({ ran: false, reason: 'gate_off' });
  process.env.GATE_LLM_COST_TRACKING = 'true';
  await expect(llmCost.runIntradayLlmCostCheck({ conn: jest.fn() })).resolves.toEqual({ ran: false, reason: 'ledger_off' });

  process.env.GATE_LLM_CALL_LEDGER = 'true';
  mockRaise.mockResolvedValue({ id: 42 });

  const makeMockConn = ({ priceRows, todayRows, baselineRows }) => {
    let ledgerCalls = 0;
    const conn = jest.fn((table) => {
      if (table === 'llm_model_prices') {
        return { select: jest.fn(async () => priceRows) };
      }
      ledgerCalls += 1;
      const rows = ledgerCalls === 1 ? todayRows : baselineRows;
      const q = {
        whereIn: () => q,
        whereNotNull: () => q,
        whereRaw: () => q,
        where: () => q,
        andWhere: () => q,
        groupByRaw: () => q,
        select: () => q,
        then: (res, rej) => Promise.resolve(rows).then(res, rej),
      };
      return q;
    });
    conn.raw = (sql) => sql;
    return conn;
  };

  const emptyPricesConn = makeMockConn({ priceRows: [], todayRows: [], baselineRows: [] });
  await expect(llmCost.runIntradayLlmCostCheck({ now: new Date('2026-12-02T15:15:00Z'), conn: emptyPricesConn }))
    .resolves.toEqual({ ran: true, raised: false, reason: 'no_prices' });

  const spikeConn = makeMockConn({
    priceRows: [{ model_key: 'claude-opus-5-5', input_per_mtok: '4', output_per_mtok: '20', cache_read_per_mtok: '0.2', cache_write_per_mtok: '8', pricing_tiers: null, fetched_at: new Date('2026-12-01T00:00:00Z') }],
    todayRows: [{ lane_id: 'sms_draft', provider: 'anthropic', model: 'claude-opus-5-5', calls: 60, usage_unknown: 0, input_tokens: 1_500_000, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 50_000, reasoning_tokens: 0 }],
    baselineRows: [{ lane_id: 'sms_draft', provider: 'anthropic', model: 'claude-opus-5-5', calls: 14, usage_unknown: 0, input_tokens: 350_000, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 10_000, reasoning_tokens: 0 }],
  });
  const res = await llmCost.runIntradayLlmCostCheck({ now: new Date('2026-12-02T15:15:00Z'), conn: spikeConn });
  expect(res).toEqual({ ran: true, raised: true, spikes: 1, dedupeKey: 'llm-cost-intraday:2026-12-02' });
  expect(mockRaise).toHaveBeenCalledTimes(1);
  const [category, spec, opts] = mockRaise.mock.calls[0];
  expect(category).toBe('llm_cost');
  expect(spec).toMatchObject({ area: 'System', severity: 'needs-you', link: '/admin/agents', doneWhen: 'spend_reviewed', who: 'person' });
  expect(opts.refreshOnDedupe).toBe(true);
  expect(opts.dedupeOpenOnly).toBeUndefined();
  expect(opts.ringOnRefresh({}, { spikes: [{ laneId: 'sms_draft' }] })).toBe(false);
  expect(opts.ringOnRefresh({}, { spikes: [{ laneId: 'other_lane' }] })).toBe(true);
  expect(opts.metadata).toMatchObject({ lane: 'llm_cost', kind: 'intraday', day: '2026-12-02' });
  const { composeAdminAlert } = jest.requireActual('../services/admin-alert-compose');
  expect(() => composeAdminAlert(spec)).not.toThrow();

  // At 00:15 ET, a late-night spike between 23:15 and 23:59 on the previous day is caught too.
  mockRaise.mockClear();
  let midnightCall = 0;
  const midnightConn = jest.fn((table) => {
    if (table === 'llm_model_prices') {
      return { select: jest.fn(async () => [{ model_key: 'claude-opus-5-5', input_per_mtok: '4', output_per_mtok: '20', cache_read_per_mtok: '0.2', cache_write_per_mtok: '8', pricing_tiers: null, fetched_at: new Date('2026-12-01T00:00:00Z') }]) };
    }
    midnightCall += 1;
    // Calls 1-2: today (empty); call 3: yesterday window (spiked); call 4: yesterday baseline (low)
    const rows = midnightCall === 3
      ? [{ lane_id: 'sms_draft', provider: 'anthropic', model: 'claude-opus-5-5', calls: 40, usage_unknown: 0, input_tokens: 1_000_000, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 0, reasoning_tokens: 0 }]
      : [];
    const q = {
      whereIn: () => q,
      whereNotNull: () => q,
      whereRaw: () => q,
      where: () => q,
      andWhere: () => q,
      groupByRaw: () => q,
      select: () => q,
      then: (r, j) => Promise.resolve(rows).then(r, j),
    };
    return q;
  });
  midnightConn.raw = (sql) => sql;
  const midnightRes = await llmCost.runIntradayLlmCostCheck({ now: new Date('2026-12-02T05:15:00Z'), conn: midnightConn });
  expect(midnightRes).toEqual({ ran: true, raised: true, spikes: 1, dedupeKey: 'llm-cost-intraday:2026-12-01' });
  expect(() => composeAdminAlert(mockRaise.mock.calls[0][1])).not.toThrow();

  // If today's alert fails to persist at 00:15 ET while yesterday's succeeds, preserve today's failure.
  mockRaise.mockReset().mockResolvedValueOnce({ id: null }).mockResolvedValueOnce({ id: 55 });
  let bothSpikeCall = 0;
  const bothSpikeConn = jest.fn((table) => {
    if (table === 'llm_model_prices') {
      return { select: jest.fn(async () => [{ model_key: 'claude-opus-5-5', input_per_mtok: '4', output_per_mtok: '20', cache_read_per_mtok: '0.2', cache_write_per_mtok: '8', pricing_tiers: null, fetched_at: new Date('2026-12-01T00:00:00Z') }]) };
    }
    bothSpikeCall += 1;
    const rows = bothSpikeCall === 1 || bothSpikeCall === 3
      ? [{ lane_id: 'sms_draft', provider: 'anthropic', model: 'claude-opus-5-5', calls: 40, usage_unknown: 0, input_tokens: 1_000_000, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 0, reasoning_tokens: 0 }]
      : [];
    const q = {
      whereIn: () => q,
      whereNotNull: () => q,
      whereRaw: () => q,
      where: () => q,
      andWhere: () => q,
      groupByRaw: () => q,
      select: () => q,
      then: (r, j) => Promise.resolve(rows).then(r, j),
    };
    return q;
  });
  bothSpikeConn.raw = (sql) => sql;
  const bothRes = await llmCost.runIntradayLlmCostCheck({ now: new Date('2026-12-02T05:15:00Z'), conn: bothSpikeConn });
  expect(bothRes).toEqual({ ran: true, raised: false, reason: 'alert_not_persisted', spikes: 1 });
});

// ── Real PostgreSQL ───────────────────────────────────────────────────

const connection = process.env.APP_TEST_DATABASE_URL;
const postgres = connection ? describe : describe.skip;
const schema = `llm_cost_${randomUUID().replaceAll('-', '')}`;

postgres('llm cost (PostgreSQL)', () => {
  const knex = require('knex');
  const migration = require('../models/migrations/20261001190000_llm_model_prices');
  const audioMigration = require('../models/migrations/20261126130000_llm_model_prices_audio_input');
  const billedKeyMigration = require('../models/migrations/20261230030000_llm_dispatch_log_billed_key');
  let admin;
  let app;

  // 2026-10-01 07:40 ET (EDT) — the cron's own time.
  const NOW = new Date('2026-10-01T11:40:00Z');
  const atET = (day, hh = '12') => new Date(`${day}T${hh}:00:00-04:00`);

  beforeAll(async () => {
    const target = new URL(connection);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(target.pathname);
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(target.hostname) && target.pathname === '/waves_test';
    if (!privateQa && !ci) throw new Error('Use a private QA or isolated CI database');
    admin = knex({ client: 'pg', connection, pool: { min: 0, max: 1 } });
    await admin.schema.createSchema(schema);
    app = knex({ client: 'pg', connection, searchPath: [schema], pool: { min: 0, max: 2 } });
    // the ledger columns this module reads (migrations 20260731500000 + 20260904000010)
    await app.schema.createTable('llm_dispatch_log', (t) => {
      t.bigIncrements('id');
      t.string('row_kind', 20).notNullable().defaultTo('chain');
      t.boolean('ok');
      t.string('error_code', 80);
      t.string('provider', 40);
      t.string('lane_id', 80);
      t.string('workload', 40);
      t.string('requested_model', 120);
      t.string('served_model', 120);
      for (const c of ['input_tokens', 'cached_input_tokens', 'cache_write_tokens', 'output_tokens', 'reasoning_tokens']) t.integer(c);
      t.timestamp('created_at', { useTz: true }).notNullable();
    });
    await migration.up(app);
    await audioMigration.up(app);
    await billedKeyMigration.up(app);
  });

  afterAll(async () => {
    if (admin) await admin.raw(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    if (app) await app.destroy();
    if (admin) await admin.destroy();
  });

  beforeEach(async () => {
    await app('llm_dispatch_log').del();
    await app('llm_model_prices').del();
  });

  const row = (over) => ({
    row_kind: 'call', ok: true, provider: 'anthropic', lane_id: 'sms_draft', workload: null,
    requested_model: 'claude-sonnet-5', served_model: 'claude-sonnet-5',
    input_tokens: 1_000_000, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 0, reasoning_tokens: 0,
    ...over,
  });

  test('the migration is idempotent both ways', async () => {
    await migration.up(app);
    await migration.down(app);
    expect(await app.schema.hasTable('llm_model_prices')).toBe(false);
    await migration.down(app);
    await migration.up(app);
    expect(await app.schema.hasTable('llm_model_prices')).toBe(true);
    // the audio column: added once, dropped once, and a no-op while the table is gone
    await audioMigration.up(app);
    await audioMigration.up(app);
    expect(await app.schema.hasColumn('llm_model_prices', 'audio_input_per_mtok')).toBe(true);
    await audioMigration.down(app);
    await audioMigration.down(app);
    expect(await app.schema.hasColumn('llm_model_prices', 'audio_input_per_mtok')).toBe(false);
    await migration.down(app);
    await audioMigration.up(app);
    await audioMigration.down(app);
    expect(await app.schema.hasTable('llm_model_prices')).toBe(false);
    await migration.up(app);
    await audioMigration.up(app);
  });

  test('a pull upserts prices, and a second pull updates them in place', async () => {
    const model = (prompt) => ({ id: 'anthropic/claude-sonnet-5', pricing: { prompt, completion: '0.000015' } });
    await llmCost.pullPrices({ conn: app, fetchImpl: okFetch(feed([model('0.000003')])), now: NOW });
    await llmCost.pullPrices({ conn: app, fetchImpl: okFetch(feed([model('0.000004')])), now: NOW });
    const rows = await app('llm_model_prices').where({ model_key: 'claude-sonnet-5' });
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].input_per_mtok)).toBe(4);
    const { map } = await llmCost.loadPrices(app);
    expect(map.get('claude-sonnet-5')).toMatchObject({ input: 4, output: 15, cacheRead: null, audioInput: null });
  });

  test('a pull stores a model\'s audio input rate, and each long-prompt tier\'s own', async () => {
    const listener = { id: 'google/gemini-3.8-flash', pricing: { prompt: '0.0000003', completion: '0.0000025', audio: '0.000001', overrides: [{ min_prompt_tokens: 200000, prompt: '0.0000006', completion: '0.000005', audio: '0.000002' }, { min_prompt_tokens: 400000, prompt: '0.0000009', completion: '0.000006' }] } };
    await llmCost.pullPrices({ conn: app, fetchImpl: okFetch(feed([listener])), now: NOW });
    const { map } = await llmCost.loadPrices(app);
    const price = map.get('gemini-3-8-flash');
    expect(price).toMatchObject({ input: 0.3, audioInput: 1 });
    expect(price.tiers).toMatchObject([{ minPromptTokens: 200000, input: 0.6, audioInput: 2 }, { minPromptTokens: 400000, input: 0.9, audioInput: null }]);
    // a filler model the feed lists no audio price for
    expect(map.get('filler-0')).toMatchObject({ input: 1, audioInput: null });
  });

  test('a pull is a snapshot: a model the feed no longer lists loses its stored price', async () => {
    const sonnet = { id: 'anthropic/claude-sonnet-5', pricing: { prompt: '0.000003', completion: '0.000015' } };
    const opus = { id: 'anthropic/claude-opus-5.5', pricing: { prompt: '0.000005', completion: '0.000025' } };
    await llmCost.pullPrices({ conn: app, fetchImpl: okFetch(feed([sonnet, opus])), now: NOW });
    const res = await llmCost.pullPrices({ conn: app, fetchImpl: okFetch(feed([sonnet])), now: NOW });
    expect(res.retired).toBe(1);
    const { map } = await llmCost.loadPrices(app);
    expect(map.has('claude-opus-5-5')).toBe(false);
    expect(map.has('claude-sonnet-5')).toBe(true);
  });

  test('laneCosts reads only live call / session_turn rows inside the window', async () => {
    await llmCost.pullPrices({ conn: app, fetchImpl: okFetch(feed([{ id: 'anthropic/claude-sonnet-5', pricing: { prompt: '0.000003', completion: '0.000015' } }])), now: NOW });
    const at = atET('2026-09-30');
    await app('llm_dispatch_log').insert([
      row({ created_at: at }),
      row({ created_at: at, served_model: null }), // falls back to the requested model
      row({ created_at: at, row_kind: 'session_turn', workload: 'live' }),
      row({ created_at: at, row_kind: 'session' }), // cumulative row: never summed
      row({ created_at: at, workload: 'replay' }), // evaluator traffic: never summed
      row({ created_at: atET('2026-09-29') }), // outside the window
      row({ created_at: at, input_tokens: null }), // usage never captured
      row({ created_at: at, served_model: 'claude-unlisted' }),
    ]);
    const res = await llmCost.laneCosts(atET('2026-09-30', '00'), atET('2026-10-01', '00'), { conn: app });
    expect(res.priced).toBe(true);
    const lane = res.byLane.get('sms_draft');
    expect(lane.usd).toBeCloseTo(9, 9); // three priced rows × 1M input × $3
    expect(lane.unpricedCalls).toBe(2);
  });

  test('laneCosts prices a call that reaches a long-prompt tier at that tier, and the calls below it at the base rate', async () => {
    const sol = { id: 'openai/gpt-6-sol', pricing: { prompt: '0.000002', completion: '0.000008', overrides: [{ min_prompt_tokens: 272000, prompt: '0.000004', completion: '0.000015' }] } };
    await llmCost.pullPrices({ conn: app, fetchImpl: okFetch(feed([sol])), now: NOW });
    const at = atET('2026-09-30');
    const openai = { provider: 'openai', requested_model: 'gpt-6-sol', served_model: 'gpt-6-sol', created_at: at };
    await app('llm_dispatch_log').insert([
      row({ ...openai, input_tokens: 200_000 }),
      row({ ...openai, input_tokens: 200_000 }), // together past the threshold, each below it: base rate
      row({ ...openai, input_tokens: 300_000 }), // one long call: the tier rate
    ]);
    const res = await llmCost.laneCosts(atET('2026-09-30', '00'), atET('2026-10-01', '00'), { conn: app });
    expect(res.byLane.get('sms_draft').usd).toBeCloseTo(0.4 * 2 + 0.3 * 4, 9);
    expect(res.byLane.get('sms_draft').unpricedCalls).toBe(0);
  });

  test('a call refused with a non-retryable status is not unknown usage; a timeout, retryable status, session turn or successful null row still is (grouped and per-call rows)', async () => {
    const sol = { id: 'openai/gpt-6-sol', pricing: { prompt: '0.000002', completion: '0.000008', overrides: [{ min_prompt_tokens: 272000, prompt: '0.000004', completion: '0.000015' }] } };
    await llmCost.pullPrices({ conn: app, fetchImpl: okFetch(feed([{ id: 'anthropic/claude-sonnet-5', pricing: { prompt: '0.000003', completion: '0.000015' } }, sol])), now: NOW });
    const at = atET('2026-09-30');
    const window = [atET('2026-09-30', '00'), atET('2026-10-01', '00')];
    // sms_draft: one priced call and two calls the provider refused with a status the SDKs never retry
    await app('llm_dispatch_log').insert([row({ created_at: at }), row({ created_at: at, ok: false, error_code: 'anthropic_400', input_tokens: null }), row({ created_at: at, ok: false, error_code: 'anthropic_403', input_tokens: null })]);
    let res = await llmCost.laneCosts(...window, { conn: app });
    expect(res.byLane.get('sms_draft').usd).toBeCloseTo(3, 9);
    expect(res.byLane.get('sms_draft').unpricedCalls).toBe(0);
    // the same lane's baseline is therefore judged: a $12 day against it is a spike
    expect(llmCost.findSpikes(new Map([['sms_draft', { usd: 12 }]]), res.byLane, { minUsd: 5, multiplier: 3, baselineDays: 1 }).map((x) => x.laneId)).toEqual(['sms_draft']);

    // a timed-out call may have been processed and billed: its usage stays unknown and blocks the check
    await app('llm_dispatch_log').insert(row({ created_at: at, ok: false, error_code: 'anthropic_timeout', input_tokens: null }));
    res = await llmCost.laneCosts(...window, { conn: app });
    expect(res.byLane.get('sms_draft').unpricedCalls).toBe(1);
    expect(llmCost.findSpikes(new Map([['sms_draft', { usd: 12 }]]), res.byLane, { minUsd: 5, multiplier: 3, baselineDays: 1 })).toEqual([]);

    // so do an unclassified failure, a successful call with null usage, and statuses that do not prove
    // the request was refused before processing (504 gateway timeout, 500, 502)
    await app('llm_dispatch_log').insert([
      row({ created_at: at, ok: false, error_code: 'error', input_tokens: null }),
      row({ created_at: at, input_tokens: null }),
      row({ created_at: at, ok: false, error_code: 'anthropic_504', input_tokens: null }),
      row({ created_at: at, ok: false, error_code: 'openai_500', input_tokens: null }),
      row({ created_at: at, ok: false, error_code: 'gemini_502', input_tokens: null }),
    ]);
    res = await llmCost.laneCosts(...window, { conn: app });
    expect(res.byLane.get('sms_draft').unpricedCalls).toBe(6);
    // a retryable status (429, 503, 529) can end several SDK attempts, an earlier one of which may have
    // billed: it stays unknown
    await app('llm_dispatch_log').insert(['anthropic_429', 'anthropic_503', 'anthropic_529']
      .map((code) => row({ created_at: at, ok: false, error_code: code, input_tokens: null })));
    res = await llmCost.laneCosts(...window, { conn: app });
    expect(res.byLane.get('sms_draft').unpricedCalls).toBe(9);
    // a session turn with even a non-retryable refusal may still have billed agent work: it stays unknown
    await app('llm_dispatch_log').insert(row({ created_at: at, row_kind: 'session_turn', ok: false, error_code: 'anthropic_400', input_tokens: null }));
    res = await llmCost.laneCosts(...window, { conn: app });
    expect(res.byLane.get('sms_draft').unpricedCalls).toBe(10);

    // per-call rows (prompt at or above the tier floor): a refused one is not unknown
    const openai = { provider: 'openai', requested_model: 'gpt-6-sol', served_model: 'gpt-6-sol', created_at: at, lane_id: 'report' };
    await app('llm_dispatch_log').insert([row({ ...openai, input_tokens: 300_000 }), row({ ...openai, ok: false, error_code: 'openai_401', input_tokens: null }), row({ ...openai, ok: false, error_code: 'openai_422', input_tokens: null })]);
    res = await llmCost.laneCosts(...window, { conn: app });
    expect(res.byLane.get('report').unpricedCalls).toBe(0);
    await app('llm_dispatch_log').insert(row({ ...openai, ok: false, error_code: 'openai_timeout', input_tokens: null }));
    res = await llmCost.laneCosts(...window, { conn: app });
    expect(res.byLane.get('report').unpricedCalls).toBe(1);
  });

  test('a successful call on a provider with no rate stays unpriced', async () => {
    await llmCost.pullPrices({ conn: app, fetchImpl: okFetch(feed([{ id: 'anthropic/claude-sonnet-5', pricing: { prompt: '0.000003', completion: '0.000015' } }])), now: NOW });
    const at = atET('2026-09-30');
    const jev = { provider: 'typesafe', lane_id: 'decide', requested_model: 'jev', served_model: 'jev', created_at: at, input_tokens: null };
    await app('llm_dispatch_log').insert([row(jev), row(jev)]);
    const res = await llmCost.laneCosts(atET('2026-09-30', '00'), atET('2026-10-01', '00'), { conn: app });
    expect(res.byLane.get('decide')).toEqual({ usd: 0, unpricedCalls: 2, calls: 2 });
  });

  test('a cache-writing call on a model with no listed write rate leaves only that call unpriced', async () => {
    await llmCost.pullPrices({ conn: app, fetchImpl: okFetch(feed([{ id: 'anthropic/claude-sonnet-5', pricing: { prompt: '0.000003', completion: '0.000015' } }])), now: NOW });
    const at = atET('2026-09-30');
    await app('llm_dispatch_log').insert([row({ created_at: at }), row({ created_at: at }), row({ created_at: at, cache_write_tokens: 10_000 })]);
    const res = await llmCost.laneCosts(atET('2026-09-30', '00'), atET('2026-10-01', '00'), { conn: app });
    expect(res.byLane.get('sms_draft').usd).toBeCloseTo(6, 9);
    expect(res.byLane.get('sms_draft').unpricedCalls).toBe(1);
  });

  test('a session turn whose total prompt reaches a tier is unpriced, not billed at the tier', async () => {
    const sol = { id: 'openai/gpt-6-sol', pricing: { prompt: '0.000002', completion: '0.000008', overrides: [{ min_prompt_tokens: 272000, prompt: '0.000004', completion: '0.000015' }] } };
    await llmCost.pullPrices({ conn: app, fetchImpl: okFetch(feed([sol])), now: NOW });
    const at = atET('2026-09-30');
    const openai = { provider: 'openai', requested_model: 'gpt-6-sol', served_model: 'gpt-6-sol', created_at: at, row_kind: 'session_turn' };
    await app('llm_dispatch_log').insert([row({ ...openai, input_tokens: 300_000 }), row({ ...openai, input_tokens: 100_000 })]);
    const res = await llmCost.laneCosts(atET('2026-09-30', '00'), atET('2026-10-01', '00'), { conn: app });
    expect(res.byLane.get('sms_draft').usd).toBeCloseTo(0.1 * 2, 9);
    expect(res.byLane.get('sms_draft').unpricedCalls).toBe(1);
  });

  // A model the feed lists an audio input price for: a table that holds one is not pulled again inside its week.
  const LISTENER = { id: 'google/gemini-3.8-flash', pricing: { prompt: '0.0000003', completion: '0.0000025', audio: '0.000001' } };

  test('a table with no audio rate was pulled before that rate was stored: the next check pulls it again, once', async () => {
    process.env.GATE_LLM_COST_TRACKING = 'true';
    process.env.GATE_LLM_CALL_LEDGER = 'true';
    await llmCost.pullPrices({ conn: app, fetchImpl: okFetch(feed([])), now: NOW });
    const fetchImpl = okFetch(feed([LISTENER]));
    await llmCost.runLlmCostCheck({ now: NOW, conn: app, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect((await llmCost.loadPrices(app)).map.get('gemini-3-8-flash')).toMatchObject({ input: 0.3, audioInput: 1 });
    await llmCost.runLlmCostCheck({ now: NOW, conn: app, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('the spend check pulls missing prices, raises one item for a spike, then closes it once spend is normal', async () => {
    process.env.GATE_LLM_COST_TRACKING = 'true';
    process.env.GATE_LLM_CALL_LEDGER = 'true';
    mockRaise.mockResolvedValue({ id: 1 });
    const fetchImpl = okFetch(feed([{ id: 'anthropic/claude-sonnet-5', pricing: { prompt: '0.000003', completion: '0.000015' } }, LISTENER]));
    // yesterday (09-30 ET): 4M input = $12; the 7 days before: $3 in total
    await app('llm_dispatch_log').insert([
      row({ created_at: atET('2026-09-30'), input_tokens: 4_000_000 }),
      row({ created_at: atET('2026-09-25'), input_tokens: 1_000_000 }),
    ]);

    const res = await llmCost.runLlmCostCheck({ now: NOW, conn: app, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(res).toMatchObject({ ran: true, raised: true, spikes: 1, dedupeKey: 'llm-cost-spike:2026-09-30' });
    expect(mockRaise).toHaveBeenCalledTimes(1);
    const [category, spec, opts] = mockRaise.mock.calls[0];
    expect(category).toBe('llm_cost');
    expect(spec).toMatchObject({ area: 'System', severity: 'needs-you', link: '/admin/agents', doneWhen: 'spend_reviewed', who: 'person' });
    expect(spec.why).toMatch(/cost \$12\.00 yesterday vs \$0\.43 on an average day$/);
    expect(opts.metadata.spikes).toEqual([{ laneId: 'sms_draft', usd: 12, avgUsd: 0.4286 }]);
    // the composed copy obeys the notification rules
    const { composeAdminAlert } = jest.requireActual('../services/admin-alert-compose');
    expect(() => composeAdminAlert(spec)).not.toThrow();

    // the next morning with no ledger rows for 10-01 at all: no data, so the standing item stays
    mockOpenKeys.mockResolvedValue(['llm-cost-spike:2026-09-30']);
    const silent = await llmCost.runLlmCostCheck({ now: new Date('2026-10-02T11:40:00Z'), conn: app, fetchImpl });
    expect(silent).toMatchObject({ ran: true, raised: false, reason: 'no_ledger_rows' });
    expect(mockCloseKeys).not.toHaveBeenCalled();

    // with 10-01's ordinary spend recorded: prices are fresh (no fetch) and spend is normal → the item closes
    await app('llm_dispatch_log').insert(row({ created_at: atET('2026-10-01'), input_tokens: 100_000 }));
    const next = await llmCost.runLlmCostCheck({ now: new Date('2026-10-02T11:40:00Z'), conn: app, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(next).toMatchObject({ ran: true, raised: false, spikes: 0 });
    expect(mockCloseKeys).toHaveBeenCalledWith(app, ['llm-cost-spike:2026-09-30'], 'spend_normal', expect.any(Object));
  });

  test('a standing spike item stays open while its lane has unpriced calls: $0 priced is neither a recovery nor superseded', async () => {
    process.env.GATE_LLM_COST_TRACKING = 'true';
    process.env.GATE_LLM_CALL_LEDGER = 'true';
    mockRaise.mockResolvedValue({ id: 2 });
    const fetchImpl = okFetch(feed([{ id: 'anthropic/claude-sonnet-5', pricing: { prompt: '0.000003', completion: '0.000015' } }]));
    const NEXT = new Date('2026-10-02T11:40:00Z');
    const standing = [
      { dedupeKey: 'llm-cost-spike:2026-09-29', spikes: [{ laneId: 'sms_draft', usd: 12, avgUsd: 0.43 }] },
      { dedupeKey: 'llm-cost-spike:2026-09-30', spikes: [{ laneId: 'call_extraction', usd: 9, avgUsd: 0.5 }] },
    ];
    mockOpenKeys.mockResolvedValue(standing.map((m) => m.dedupeKey));
    mockOpenMeta.mockResolvedValue(standing);
    // 10-01: sms_draft ran only on a model the feed no longer lists
    await app('llm_dispatch_log').insert(row({ created_at: atET('2026-10-01'), served_model: 'claude-unlisted', input_tokens: 9_000_000 }));

    // no new spike: only the item naming a judgeable lane closes
    await llmCost.runLlmCostCheck({ now: NEXT, conn: app, fetchImpl });
    expect(mockCloseKeys).toHaveBeenCalledWith(app, ['llm-cost-spike:2026-09-30'], 'spend_normal', expect.any(Object));

    // a new spike on another lane supersedes the judgeable item, never the held one
    mockCloseKeys.mockClear();
    await app('llm_dispatch_log').insert(row({ created_at: atET('2026-10-01'), lane_id: 'call_extraction', input_tokens: 4_000_000 }));
    const res = await llmCost.runLlmCostCheck({ now: NEXT, conn: app, fetchImpl });
    expect(res).toMatchObject({ raised: true, dedupeKey: 'llm-cost-spike:2026-10-01' });
    expect(mockCloseKeys).toHaveBeenCalledWith(app, ['llm-cost-spike:2026-09-30'], 'superseded', expect.any(Object));

    // call_extraction's baseline week holds an unpriced call: its spike check is skipped, so its item cannot close either
    mockCloseKeys.mockClear();
    await app('llm_dispatch_log').insert(row({ created_at: atET('2026-09-28'), lane_id: 'call_extraction', served_model: 'claude-unlisted' }));
    await expect(llmCost.runLlmCostCheck({ now: NEXT, conn: app, fetchImpl })).resolves.toMatchObject({ raised: false, spikes: 0 });
    expect(mockCloseKeys).not.toHaveBeenCalled();
    await app('llm_dispatch_log').where({ served_model: 'claude-unlisted', lane_id: 'call_extraction' }).del();

    // the category silenced: the raise is suppressed, so nothing is superseded
    mockCloseKeys.mockClear();
    mockRaise.mockResolvedValueOnce({ id: null, suppressed: true, reason: 'preference_disabled' });
    await expect(llmCost.runLlmCostCheck({ now: NEXT, conn: app, fetchImpl })).resolves.toMatchObject({ raised: false, reason: 'suppressed' });
    expect(mockCloseKeys).not.toHaveBeenCalled();

    // the items cannot be read: nothing closes
    mockCloseKeys.mockClear();
    mockOpenMeta.mockRejectedValue(new Error('db down'));
    await llmCost.runLlmCostCheck({ now: NEXT, conn: app, fetchImpl });
    expect(mockCloseKeys).not.toHaveBeenCalled();
  });

  test('intraday runaway check raises on real PG rows and daily check retires prior-day intraday items', async () => {
    process.env.GATE_LLM_COST_TRACKING = 'true';
    process.env.GATE_LLM_CALL_LEDGER = 'true';
    mockRaise.mockResolvedValue({ id: 99 });
    const fetchImpl = okFetch(feed([{ id: 'anthropic/claude-sonnet-5', pricing: { prompt: '0.000003', completion: '0.000015' } }]));
    await llmCost.pullPrices({ conn: app, fetchImpl, now: NOW });

    // Baseline day 09-30: $1 total; today 10-01 at 11:40 ET: 30 calls totaling $6 (2M input tokens)
    const todayRows = Array.from({ length: 30 }, () => row({ created_at: new Date('2026-10-01T14:00:00Z'), input_tokens: 66_667 }));
    await app('llm_dispatch_log').insert([
      row({ created_at: atET('2026-09-30'), input_tokens: 333_333 }),
      ...todayRows,
    ]);

    const intra = await llmCost.runIntradayLlmCostCheck({ now: new Date('2026-10-01T15:15:00Z'), conn: app });
    expect(intra).toEqual({ ran: true, raised: true, spikes: 1, dedupeKey: 'llm-cost-intraday:2026-10-01' });

    // Next morning 10-02 07:40 ET: daily check retires prior-day intraday item while leaving daily items alone
    mockOpenKeys.mockImplementation(async (_conn, prefix) => (
      prefix === llmCost.INTRADAY_KEY_PREFIX ? ['llm-cost-intraday:2026-10-01', 'llm-cost-intraday:2026-10-02'] : []
    ));
    await llmCost.runLlmCostCheck({ now: new Date('2026-10-02T11:40:00Z'), conn: app, fetchImpl });
    expect(mockCloseKeys).toHaveBeenCalledWith(app, ['llm-cost-intraday:2026-10-01'], 'superseded', expect.any(Object));
  });

  test('with no stored prices and a failing feed, the check fails loudly', async () => {
    process.env.GATE_LLM_COST_TRACKING = 'true';
    process.env.GATE_LLM_CALL_LEDGER = 'true';
    await expect(llmCost.runLlmCostCheck({ now: NOW, conn: app, fetchImpl: jest.fn(async () => ({ ok: false, status: 500 })) })).rejects.toThrow(/500/);
    expect(mockRaise).not.toHaveBeenCalled();
  });
  describe('fast-speed Anthropic models', () => {
    const base = {
      input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5, reasoning: null,
      tiers: [{ minPromptTokens: 200000, input: 8, output: 30, cacheRead: 0.8, cacheWrite: 10, reasoning: null }],
    };
    const prices = new Map([['claude-opus-5-5', base], ['claude-opus-5', { ...base, input: 5, output: 25, tiers: [] }], ['claude-opus-4-8', base]]);

    test('<model>-fast prices at 2x the base model, rates and tiers', () => {
      expect(llmCost.priceFor(prices, 'claude-opus-5-5-fast')).toEqual({
        input: 8, output: 40, cacheRead: 0.8, cacheWrite: 10, reasoning: null,
        tiers: [{ minPromptTokens: 200000, input: 16, output: 60, cacheRead: 1.6, cacheWrite: 20, reasoning: null }],
      });
      expect(llmCost.priceFor(prices, 'claude-opus-5-fast')).toMatchObject({ input: 10, output: 50, tiers: [] });
      expect(llmCost.priceFor(prices, 'claude-opus-5-5')).toBe(base);
    });

    test('a fast key whose base has no multiplier or no price is unpriced', () => {
      expect(llmCost.priceFor(prices, 'claude-opus-4-8-fast')).toBeNull();
      expect(llmCost.priceFor(new Map(), 'claude-opus-5-5-fast')).toBeNull();
      expect(llmCost.priceFor(prices, 'claude-sonnet-5-5-fast')).toBeNull();
    });
  });
});
