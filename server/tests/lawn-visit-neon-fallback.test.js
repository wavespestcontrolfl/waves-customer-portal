'use strict';

jest.mock('../services/logger', () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn() }));

const mockDispatch = jest.fn();
const mockDispatchWithFallback = jest.fn();
const mockRejectCall = jest.fn();
jest.mock('../services/llm/call', () => ({
  dispatch: (...args) => mockDispatch(...args),
  dispatchWithFallback: (...args) => mockDispatchWithFallback(...args),
  rejectCall: (...args) => mockRejectCall(...args),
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

beforeEach(() => {
  mockDispatch.mockReset();
  mockDispatchWithFallback.mockReset();
  mockRejectCall.mockReset();
  mockRefereeVisit.mockReset();
  delete process.env.GATE_LAWN_ASSESSMENT_REFEREE;
});

describe('lawn-visit-assessment Neon primary + 30s Flash fallback', () => {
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
    expect(input.SYSTEM_PROMPT).toMatch(/daytime sprinklers/i);
    expect(input.SYSTEM_PROMPT).toMatch(/dull mower blades/i);
    expect(input.SYSTEM_PROMPT).toMatch(/1-2 ft blade\/crown close-up/i);
    expect(input.SYSTEM_PROMPT).toMatch(/concrete pre-spray field check/i);
  });

  test('returns gemini-4-neon directly when it succeeds within the 30s cap', async () => {
    const { mod } = loadWithPrimary('gemini-4-neon');
    mockDispatch.mockResolvedValue({
      ok: true,
      json: VALID_JSON,
      model: 'gemini-4-neon',
      usage: { input_tokens: 3400, output_tokens: 220, reasoning_tokens: 1400 },
    });
    const res = await mod.analyzeVisit({ photos: PHOTOS, timeoutMs: 70000 });
    expect(mockDispatch).toHaveBeenCalledTimes(1);
    expect(mockDispatch.mock.calls[0][0]).toEqual({ provider: 'gemini', model: 'gemini-4-neon' });
    expect(mockDispatch.mock.calls[0][1].timeoutMs).toBe(mod.PRIMARY_GEMINI_MAX_MS);
    expect(mockDispatchWithFallback).not.toHaveBeenCalled();
    expect(res).toMatchObject({
      status: 'complete',
      provider: 'gemini',
      model: 'gemini-4-neon',
      fallbackUsed: false,
      failures: [],
    });
  });

  test('falls back to gemini-3.8-flash when gemini-4-neon stalls past 30s', async () => {
    jest.useFakeTimers();
    try {
      const { mod, models } = loadWithPrimary('gemini-4-neon');
      // Never resolves — proves the hard 30s cap fires even if transport hangs.
      mockDispatch.mockImplementation(() => new Promise(() => {}));
      mockDispatchWithFallback.mockResolvedValue({
        ok: true,
        json: VALID_JSON,
        provider: 'gemini',
        model: mod.FAST_GEMINI_FALLBACK_MODEL,
        fallbackUsed: false,
        usage: { input_tokens: 2900, output_tokens: 200, reasoning_tokens: 600 },
        failures: [],
      });
      const pending = mod.analyzeVisit({ photos: PHOTOS, timeoutMs: 70000 });
      await jest.advanceTimersByTimeAsync(mod.PRIMARY_GEMINI_MAX_MS);
      const res = await pending;
      expect(mockDispatchWithFallback).toHaveBeenCalledTimes(1);
      const [fallbackPolicy] = mockDispatchWithFallback.mock.calls[0];
      expect(fallbackPolicy.primary).toEqual({ provider: 'gemini', model: 'gemini-3.8-flash' });
      expect(fallbackPolicy.fallback).toEqual({ provider: 'openai', model: models.OPENAI_LAWN_ASSESSMENT });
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

  test('falls back to gemini-3.8-flash on 503 or invalid JSON and preserves billed Neon usage', async () => {
    const { mod } = loadWithPrimary('gemini-4-neon');
    const badResult = {
      ok: true,
      json: { ...VALID_JSON, photo_quality: [{ photo: 1, quality: 'adequate', issue: '' }] },
      model: 'gemini-4-neon',
      usage: { input_tokens: 3500, output_tokens: 180 },
    };
    mockDispatch.mockResolvedValue(badResult);
    mockDispatchWithFallback.mockResolvedValue({
      ok: true,
      json: VALID_JSON,
      provider: 'gemini',
      model: 'gemini-3.8-flash',
      fallbackUsed: false,
      usage: { input_tokens: 2900, output_tokens: 210 },
      failures: [],
    });
    const res = await mod.analyzeVisit({ photos: PHOTOS, timeoutMs: 70000 });
    expect(mockRejectCall).toHaveBeenCalledWith(badResult, 'incomplete_photo_quality', true);
    expect(res).toMatchObject({
      status: 'complete',
      model: 'gemini-3.8-flash',
      fallbackUsed: true,
      failures: [{
        provider: 'gemini',
        model: 'gemini-4-neon',
        reason: 'incomplete_photo_quality',
        validator: true,
        usage: { input_tokens: 3500, output_tokens: 180 },
      }],
    });
  });

  test('skipReferee skips refereeVisit even when GATE_LAWN_ASSESSMENT_REFEREE is enabled', async () => {
    process.env.GATE_LAWN_ASSESSMENT_REFEREE = 'true';
    const { mod } = loadWithPrimary('gemini-4-neon');
    mockDispatch.mockResolvedValue({ ok: true, json: VALID_JSON, model: 'gemini-4-neon' });
    const res = await mod.analyzeVisit({ photos: PHOTOS, timeoutMs: 70000, skipReferee: true });
    expect(mockRefereeVisit).not.toHaveBeenCalled();
    expect(res.status).toBe('complete');
    expect(res.referee).toBeUndefined();
  });
});
