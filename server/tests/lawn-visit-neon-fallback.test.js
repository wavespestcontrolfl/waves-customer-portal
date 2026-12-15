'use strict';

jest.mock('../services/logger', () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/llm-dispatch-metrics', () => {
  const actual = jest.requireActual('../services/llm-dispatch-metrics');
  return {
    ...actual,
    recordedPolicyLabel: (p) => p?.name || 'lawnVisitAssessment',
    recordDispatch: jest.fn(),
    recordCall: jest.fn(() => 'ledger-1'),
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
  providerCredential: (provider) => (provider === 'gemini' ? 'gem-key' : provider === 'openai' ? 'oa-key' : null),
}));

const mockRefereeVisit = jest.fn();
jest.mock('../services/lawn-visit-referee', () => ({
  refereeVisit: (...args) => mockRefereeVisit(...args),
  skippedReferee: (reason) => ({ triggered: false, outcome: 'skipped', reason }),
}));

const { photo, answer } = require('./helpers/lawn-visit-fixtures');

const PHOTOS = [photo('YQ==', 'Front'), photo('Yg==', 'close_up')];
const VALID_JSON = answer({
  scores: {
    turf_density: { determinable: true, value: 82 },
    weed_coverage: { determinable: true, value: 12 },
    color_health: { determinable: true, value: 8 },
  },
});

function geminiHttpOk(json) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      candidates: [{ content: { parts: [{ text: JSON.stringify(json) }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 3400, candidatesTokenCount: 220, thoughtsTokenCount: 900 },
    }),
  };
}

function openaiHttpOk(json) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      status: 'completed',
      output_text: JSON.stringify(json),
      usage: { input_tokens: 3200, output_tokens: 210 },
    }),
  };
}

function loadWithPrimary(model) {
  let mod;
  let models;
  let input;
  const prev = process.env.MODEL_GEMINI_LAWN_ASSESSMENT;
  process.env.MODEL_GEMINI_LAWN_ASSESSMENT = model;
  jest.isolateModules(() => {
    models = require('../config/models');
    input = require('../services/lawn-visit-input');
    mod = require('../services/lawn-visit-assessment');
  });
  if (prev === undefined) delete process.env.MODEL_GEMINI_LAWN_ASSESSMENT;
  else process.env.MODEL_GEMINI_LAWN_ASSESSMENT = prev;
  return { mod, models, input };
}

const origFetch = global.fetch;
const origGemKey = process.env.GEMINI_API_KEY;
const origOpenAiKey = process.env.OPENAI_API_KEY;

beforeEach(() => {
  process.env.GEMINI_API_KEY = 'gem-key';
  process.env.OPENAI_API_KEY = 'oa-key';
  delete process.env.GATE_LAWN_ASSESSMENT_REFEREE;
  mockBeforeAttempt.mockReset().mockReturnValue({ allow: true, disabled: false });
  mockAfterAttempt.mockReset();
  mockReleaseReservation.mockReset();
  mockRefereeVisit.mockReset().mockImplementation(async ({ geminiJson }) => ({
    json: geminiJson,
    referee: { triggered: true, outcome: 'agreed', secondOpinion: { called: true, ok: true }, disputes: [] },
  }));
  global.fetch = jest.fn();
});

afterAll(() => {
  global.fetch = origFetch;
  if (origGemKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = origGemKey;
  if (origOpenAiKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = origOpenAiKey;
});

describe('lawn-visit-assessment Neon primary + 30s Flash fallback through guarded dispatchWithFallback', () => {
  test('registers gemini-4-neon as a current vision model in MODEL_CATALOG', () => {
    const { models } = loadWithPrimary('gemini-4-neon');
    expect(models.MODEL_CATALOG['gemini-4-neon']).toEqual({
      label: 'Gemini 4 Neon',
      provider: 'gemini',
      caps: ['text', 'vision'],
      status: 'current',
    });
  });

  test('SYSTEM_PROMPT carries verified pre-spray clues (reclaimed lid, daytime sprinklers, dull blades, close-up honesty)', () => {
    const { input } = loadWithPrimary('gemini-4-neon');
    expect(input.SYSTEM_PROMPT).toMatch(/RECLAIMED WATER/i);
    expect(input.SYSTEM_PROMPT).toMatch(/never mere lush growth or reclaimed-water hardware\/signage alone/i);
    expect(input.SYSTEM_PROMPT).toMatch(/daytime sprinklers/i);
    expect(input.SYSTEM_PROMPT).toMatch(/dull mower blades/i);
    expect(input.SYSTEM_PROMPT).toMatch(/1-2 ft blade\/crown close-up/i);
    expect(input.SYSTEM_PROMPT).toMatch(/concrete pre-spray field check/i);
  });

  test('returns gemini-4-neon directly when it succeeds and reports admission to circuit breaker', async () => {
    const { mod } = loadWithPrimary('gemini-4-neon');
    global.fetch.mockResolvedValueOnce(geminiHttpOk(VALID_JSON));
    const res = await mod.analyzeVisit({ photos: PHOTOS, timeoutMs: 70000 });
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch.mock.calls[0][0]).toContain('/models/gemini-4-neon:generateContent');
    expect(mockBeforeAttempt).toHaveBeenCalledWith('gemini', expect.any(Object));
    expect(mockAfterAttempt).toHaveBeenCalledWith('gemini', expect.objectContaining({ ok: true, model: 'gemini-4-neon' }));
    expect(res).toMatchObject({ status: 'complete', provider: 'gemini', model: 'gemini-4-neon', fallbackUsed: false, failures: [] });
  });

  test('falls back to gemini-3.8-flash after 30s Neon hard timeout and still allows referee on Flash read', async () => {
    jest.useFakeTimers();
    try {
      process.env.GATE_LAWN_ASSESSMENT_REFEREE = 'true';
      const { mod } = loadWithPrimary('gemini-4-neon');
      global.fetch
        .mockImplementationOnce(() => new Promise(() => {})) // Neon hangs past 30s
        .mockResolvedValueOnce(geminiHttpOk(VALID_JSON));     // Flash answers cleanly
      const pending = mod.analyzeVisit({ photos: PHOTOS, timeoutMs: 70000 });
      await jest.advanceTimersByTimeAsync(mod.PRIMARY_GEMINI_MAX_MS);
      const res = await pending;
      expect(global.fetch).toHaveBeenCalledTimes(2);
      expect(global.fetch.mock.calls[0][0]).toContain('/models/gemini-4-neon:generateContent');
      expect(global.fetch.mock.calls[1][0]).toContain('/models/gemini-3.8-flash:generateContent');
      expect(mockAfterAttempt).toHaveBeenCalledWith('gemini', expect.objectContaining({ ok: false, reason: 'gemini_timeout', model: 'gemini-4-neon' }));
      expect(mockRefereeVisit).toHaveBeenCalledTimes(1);
      expect(res).toMatchObject({
        status: 'complete',
        provider: 'gemini',
        model: 'gemini-3.8-flash',
        fallbackUsed: true,
        failures: [{ provider: 'gemini', model: 'gemini-4-neon', reason: 'gemini_timeout' }],
      });
    } finally {
      jest.useRealTimers();
    }
  });

  test('when Gemini circuit is open, skips BOTH Neon and Flash without network calls and lands straight on OpenAI backup', async () => {
    process.env.GATE_LAWN_ASSESSMENT_REFEREE = 'true';
    const { mod, models } = loadWithPrimary('gemini-4-neon');
    mockBeforeAttempt.mockImplementation((provider) => {
      if (provider === 'gemini') {
        return { allow: false, reason: 'circuit_open', backupReservation: { provider: 'openai', gate: { allow: true, disabled: false } } };
      }
      return { allow: true, disabled: false };
    });
    global.fetch.mockResolvedValueOnce(openaiHttpOk(VALID_JSON));
    const res = await mod.analyzeVisit({ photos: PHOTOS, timeoutMs: 70000 });
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch.mock.calls[0][0]).toContain('api.openai.com/v1/responses');
    expect(mockBeforeAttempt).toHaveBeenCalledTimes(1); // Only probed gemini once; Flash retry skipped!
    expect(mockRefereeVisit).not.toHaveBeenCalled();
    expect(res).toMatchObject({
      status: 'complete',
      provider: 'openai',
      model: models.OPENAI_LAWN_ASSESSMENT,
      fallbackUsed: true,
      referee: { outcome: 'skipped', reason: 'gemini_fallback' },
      failures: [{ provider: 'gemini', model: 'gemini-4-neon', reason: 'circuit_open' }],
    });
  });

  test('falls back to gemini-3.8-flash on invalid Neon JSON and preserves billed Neon usage', async () => {
    const { mod } = loadWithPrimary('gemini-4-neon');
    const badJson = { ...VALID_JSON, photo_quality: [{ photo: 1, quality: 'adequate', issue: '' }] };
    global.fetch
      .mockResolvedValueOnce(geminiHttpOk(badJson))
      .mockResolvedValueOnce(geminiHttpOk(VALID_JSON));
    const res = await mod.analyzeVisit({ photos: PHOTOS, timeoutMs: 70000 });
    expect(res).toMatchObject({
      status: 'complete',
      provider: 'gemini',
      model: 'gemini-3.8-flash',
      fallbackUsed: true,
      failures: [{
        provider: 'gemini',
        model: 'gemini-4-neon',
        reason: 'incomplete_photo_quality',
        validator: true,
        usage: expect.objectContaining({ input_tokens: 3400 }),
      }],
    });
  });

  test('skipReferee skips refereeVisit even when GATE_LAWN_ASSESSMENT_REFEREE is enabled', async () => {
    process.env.GATE_LAWN_ASSESSMENT_REFEREE = 'true';
    const { mod } = loadWithPrimary('gemini-4-neon');
    global.fetch.mockResolvedValueOnce(geminiHttpOk(VALID_JSON));
    const res = await mod.analyzeVisit({ photos: PHOTOS, timeoutMs: 70000, skipReferee: true });
    expect(mockRefereeVisit).not.toHaveBeenCalled();
    expect(res.status).toBe('complete');
    expect(res.referee).toBeUndefined();
  });
});
