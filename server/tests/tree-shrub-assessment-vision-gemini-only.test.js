// Owner ruling 2026-12-18 ("go neon"): Tree & Shrub photo scoring runs on
// Lawn's proven guarded cross-provider chain (TEXT_POLICIES.treeShrubAssessment):
// Gemini 4 Neon primary (30s hard deadline -> Gemini 3.8 Flash retry) ->
// GPT-6.2 Sol cross-provider backup through shared dispatchWithFallback
// (preserving circuit-breaker admission, call ledger, and schema-validation
// retry semantics). Only the network is faked; real dispatcher runs end-to-end.

process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || 'test-gemini-key';
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'test-openai-key';
delete process.env.MODEL_GEMINI_REPORT_PHOTOS;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/llm-dispatch-metrics', () => {
  const actual = jest.requireActual('../services/llm-dispatch-metrics');
  return {
    ...actual,
    recordDispatch: jest.fn(),
    recordCall: jest.fn(() => 'ledger-ts-1'),
    failCall: jest.fn(),
    ledgerCallRejected: jest.fn(),
  };
});

const mockBeforeAttempt = jest.fn();
const mockAfterAttempt = jest.fn();
const mockReleaseReservation = jest.fn();
jest.mock('../services/llm/circuit-breaker', () => ({
  beforeAttempt: (...args) => mockBeforeAttempt(...args),
  afterAttempt: (...args) => mockAfterAttempt(...args),
  releaseReservation: (...args) => mockReleaseReservation(...args),
  providerCredential: (provider) => (provider === 'gemini' ? 'test-gemini-key' : provider === 'openai' ? 'test-openai-key' : null),
}));

const { analyzePhoto, isCompleteVisionResult } = require('../services/tree-shrub-assessment');

const GEMINI_SCORES = {
  foliage_fullness: 88, leaf_color_vigor: 82,
  pest_signals: 'none', disease_signals: 'none', water_heat_stress: 'none', pruning_mechanical: 'none',
  observations: 'Full, vibrant hedges with no visible pest or disease signals.',
};

const OPENAI_SCORES = {
  foliage_fullness: 55, leaf_color_vigor: 48,
  pest_signals: 'moderate', disease_signals: 'minor', water_heat_stress: 'minor', pruning_mechanical: 'none',
  observations: 'Sparse foliage consistent with scale-like pest pressure.',
};

function geminiResponse(body) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(body) }] } }],
      usageMetadata: { promptTokenCount: 1500, candidatesTokenCount: 180, thoughtsTokenCount: 400 },
    }),
  };
}

function openaiResponse(body) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      id: 'resp_ts_1',
      model: 'gpt-6.2-sol',
      status: 'completed',
      output_text: JSON.stringify(body),
      usage: { input_tokens: 1400, output_tokens: 160 },
    }),
  };
}

const origFetch = global.fetch;

beforeEach(() => {
  jest.clearAllMocks();
  mockBeforeAttempt.mockReset().mockReturnValue({ allow: true, disabled: false });
  mockAfterAttempt.mockReset();
  mockReleaseReservation.mockReset();
});

afterAll(() => {
  global.fetch = origFetch;
});

describe('analyzePhoto — Gemini 4 Neon -> 30s Flash -> GPT-6.2 Sol guarded chain', () => {
  it('Neon primary succeeds on first call: returns Gemini scores unchanged, never calls Flash or OpenAI', async () => {
    global.fetch = jest.fn().mockResolvedValue(geminiResponse(GEMINI_SCORES));

    const result = await analyzePhoto('base64photo', 'image/jpeg');

    expect(result.gemini).toMatchObject({ foliage_fullness: 88, leaf_color_vigor: 82, pest_signals: 'none' });
    expect(result.openai).toBeNull();
    expect(result.claude).toBeNull();
    expect(result.composite).toEqual(result.gemini);
    expect(result.divergenceFlags).toEqual([]);
    expect(isCompleteVisionResult(result)).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(String(global.fetch.mock.calls[0][0])).toContain('/models/gemini-4-neon:generateContent');
  });

  it('Neon timeout/error retries Gemini 3.8 Flash before touching OpenAI', async () => {
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('gemini-4-neon')) {
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        throw err;
      }
      if (String(url).includes('gemini-3.8-flash')) return geminiResponse(GEMINI_SCORES);
      throw new Error(`unexpected url ${url}`);
    });

    const result = await analyzePhoto('base64photo', 'image/jpeg');

    expect(result.gemini).toMatchObject({ foliage_fullness: 88, leaf_color_vigor: 82 });
    expect(result.openai).toBeNull();
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(String(global.fetch.mock.calls[0][0])).toContain('gemini-4-neon');
    expect(String(global.fetch.mock.calls[1][0])).toContain('gemini-3.8-flash');
  });

  it('Neon + Flash miss falls back to GPT-6.2 Sol, whose scores pass through and satisfy isCompleteVisionResult', async () => {
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('openai.com')) return openaiResponse(OPENAI_SCORES);
      return { ok: false, status: 503, statusText: 'Service Unavailable' };
    });

    const result = await analyzePhoto('base64photo', 'image/jpeg');

    expect(result.gemini).toBeNull();
    expect(result.claude).toBeNull();
    expect(result.openai).toMatchObject({ foliage_fullness: 55, leaf_color_vigor: 48, pest_signals: 'moderate' });
    expect(result.composite).toEqual(result.openai);
    expect(result.divergenceFlags).toEqual([]);
    expect(isCompleteVisionResult(result)).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(3);
    expect(String(global.fetch.mock.calls[0][0])).toContain('gemini-4-neon');
    expect(String(global.fetch.mock.calls[1][0])).toContain('gemini-3.8-flash');
    expect(String(global.fetch.mock.calls[2][0])).toContain('openai.com');
  });

  it('open Gemini circuit breaker skips both Neon and Flash and routes straight to GPT-6.2 Sol', async () => {
    mockBeforeAttempt.mockImplementation((provider) => (
      provider === 'gemini' ? { allow: false, reason: 'circuit_open' } : { allow: true, disabled: false }
    ));
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('openai.com')) return openaiResponse(OPENAI_SCORES);
      throw new Error(`gemini should be skipped when circuit is open: ${url}`);
    });

    const result = await analyzePhoto('base64photo', 'image/jpeg');

    expect(result.openai).toMatchObject({ foliage_fullness: 55, leaf_color_vigor: 48 });
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(String(global.fetch.mock.calls[0][0])).toContain('openai.com');
  });

  it('all three legs miss → null (never throws)', async () => {
    global.fetch = jest.fn(async () => ({ ok: false, status: 500, statusText: 'Internal Server Error' }));

    const result = await analyzePhoto('base64photo', 'image/jpeg');
    expect(result).toBeNull();
  });
});

// Codex P1 pattern (2026-09-24, #4730): a syntactically valid but incomplete
// Gemini response is still a truthy object. It must count as a miss so the
// retry + OpenAI fallback run, instead of missing fields becoming false
// "zero health" findings.
describe('analyzePhoto — incomplete Gemini scores are a miss, not a result', () => {
  it.each([
    ['empty object', {}],
    ['missing foliage_fullness', (({ foliage_fullness, ...rest }) => rest)(GEMINI_SCORES)],
    ['foliage_fullness out of range', { ...GEMINI_SCORES, foliage_fullness: 140 }],
    ['unknown severity value', { ...GEMINI_SCORES, pest_signals: 'extreme' }],
    ['missing observations', (({ observations, ...rest }) => rest)(GEMINI_SCORES)],
  ])('%s → retries Flash then falls back to GPT-6.2 Sol', async (_label, body) => {
    global.fetch = jest.fn(async (url) => (
      String(url).includes('openai.com') ? openaiResponse(OPENAI_SCORES) : geminiResponse(body)
    ));

    const result = await analyzePhoto('base64photo', 'image/jpeg');

    expect(result.gemini).toBeNull();
    expect(result.openai).toMatchObject({ foliage_fullness: 55, leaf_color_vigor: 48 });
    expect(result.composite).toMatchObject({ foliage_fullness: 55, leaf_color_vigor: 48 });
    expect(isCompleteVisionResult(result)).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(3);
  });

  it('an incomplete OpenAI fallback is rejected too → null, never zero scores', async () => {
    global.fetch = jest.fn(async (url) => (
      String(url).includes('openai.com') ? openaiResponse({}) : geminiResponse({})
    ));

    expect(await analyzePhoto('base64photo', 'image/jpeg')).toBeNull();
  });

  it('formatting noise (quoted numbers, capitalized severities) is normalized, not rejected', async () => {
    global.fetch = jest.fn().mockResolvedValue(geminiResponse({
      ...GEMINI_SCORES, foliage_fullness: '88', leaf_color_vigor: '82', pest_signals: 'None', disease_signals: 'None',
    }));

    const result = await analyzePhoto('base64photo', 'image/jpeg');

    expect(result.gemini).toMatchObject({ foliage_fullness: 88, leaf_color_vigor: 82, pest_signals: 'none' });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
});
