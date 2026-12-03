/**
 * Path 1 Claude-to-OpenAI overflow rebalance guards:
 *  - MODEL_CATALOG registers gpt-6.2-sol as non-voice text/vision OpenAI model
 *  - All 7 moved overflow policies dispatch OpenAI primary -> Anthropic fallback
 *  - Locked customer-facing / high-stakes Claude policies stay Anthropic primary
 *  - intent-composer dispatches TEXT_POLICIES.intentComposer, falls back to Claude
 *    DEEP on OpenAI failure, honors live ESTIMATOR_ENGINE_MODEL overrides without
 *    same-provider fallback, enforces 2-attempt schema repair (incl. scope-guards),
 *    and throws on total provider outage
 *  - event-normalizer dispatches TEXT_POLICIES.eventsEditorial
 */

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const VALID_DRAFT_INTENT = {
  decision: 'draft',
  skip_reason: null,
  customer_name: 'Alex Sample',
  customer_phone: '9415550101',
  customer_email: null,
  address: '100 Palm Ave, Sarasota, FL 34236',
  category: 'RESIDENTIAL',
  is_commercial: false,
  commercial_risk_type: null,
  commercial_subtype: null,
  services: { pest: { frequency: 'quarterly', roachType: 'none' } },
  service_interest_label: 'Quarterly Pest Control',
  evidence: [
    { decision: 'pest', quote: 'looking for quarterly pest control for my house', speaker: 'caller' },
  ],
  constraint_flags: [],
  uncertainties: [],
  confidence: 'high',
};

const VALID_SKIP_INTENT = {
  decision: 'skip',
  skip_reason: 'Caller asked for pressure washing, which Waves does not offer.',
  skip_category: 'out_of_scope',
  customer_name: 'Alex Sample',
  customer_phone: '9415550101',
  customer_email: null,
  address: null,
  category: 'RESIDENTIAL',
  is_commercial: false,
  commercial_risk_type: null,
  commercial_subtype: null,
  services: {},
  service_interest_label: null,
  evidence: [
    { decision: 'skip', quote: 'do you guys offer driveway pressure washing service', speaker: 'caller' },
  ],
  constraint_flags: [],
  uncertainties: [],
  confidence: 'high',
};

const SAMPLE_CONTEXT = {
  transcript: 'Caller: Hi, looking for quarterly pest control for my house at 100 Palm Ave.',
  phone: '9415550101',
  extraction: null,
  customer: null,
  lead: null,
  smsThread: [],
  priorEstimates: [],
};

const SAMPLE_FACTS = {
  home: { value: 2100, source: 'county_parcel' },
  lot: { value: 8500, source: 'county_parcel' },
  newConstruction: false,
  tenant: false,
  countyParcel: null,
};

describe('models.js Path 1 overflow rebalance policies', () => {
  const MODELS = require('../config/models');

  test('MODEL_CATALOG registers gpt-6.2-sol as text/vision OpenAI without voice eligibility', () => {
    expect(MODELS.MODEL_CATALOG['gpt-6.2-sol']).toEqual({
      label: 'GPT-6.2 Sol',
      provider: 'openai',
      caps: ['text', 'vision'],
      status: 'current',
    });
    expect(MODELS.MODEL_CATALOG['gpt-6.2-sol'].voice).toBeUndefined();
  });

  test('all 7 rebalanced overflow policies use OpenAI primary with Anthropic fallback', () => {
    const moved = [
      'eventsIngest',
      'eventsEditorial',
      'csrCoach',
      'smsVerifier',
      'intentComposer',
      'alertClear',
      'leadSynopsis',
    ];
    for (const key of moved) {
      const policy = MODELS.TEXT_POLICIES[key];
      expect(policy).toBeDefined();
      expect(policy.primary.provider).toBe(MODELS.PROVIDER.OPENAI);
      expect(policy.fallback.provider).toBe(MODELS.PROVIDER.ANTHROPIC);
    }
    expect(MODELS.TEXT_POLICIES.smsVerifier.fallback).toEqual({
      provider: MODELS.PROVIDER.ANTHROPIC,
      model: MODELS.DEEP,
      effort: 'medium',
      deep: true,
    });
    expect(MODELS.TEXT_POLICIES.intentComposer.fallback).toEqual({
      provider: MODELS.PROVIDER.ANTHROPIC,
      model: MODELS.DEEP,
      deep: true,
    });
  });

  test('locked customer-facing and editorial Claude routes/policies stay Anthropic primary', () => {
    for (const key of ['smsDraftDefault', 'smsDraftSaveSale', 'smsToneRewrite']) {
      expect(MODELS.ROUTES[key].provider).toBe(MODELS.PROVIDER.ANTHROPIC);
    }
    const lockedPolicies = [
      'reportAsk',
      'reviewAskComms',
      'newsletterWriter',
      'contentDraft',
      'highStakes',
      'deepAnalysis',
    ];
    for (const key of lockedPolicies) {
      expect(MODELS.TEXT_POLICIES[key].primary.provider).toBe(MODELS.PROVIDER.ANTHROPIC);
    }
  });
});

describe('intent-composer Path 1 dispatch and fallback', () => {
  const origEnv = {};

  beforeEach(() => {
    jest.resetModules();
    for (const k of ['ESTIMATOR_ENGINE_MODEL', 'GATE_ESTIMATOR_SCOPE_GUARDS', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY']) {
      origEnv[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    jest.restoreAllMocks();
  });

  test('uses OpenAI primary by default and falls back to Anthropic DEEP on OpenAI outage', async () => {
    const prevFetch = global.fetch;
    process.env.OPENAI_API_KEY = 'test-openai';
    process.env.ANTHROPIC_API_KEY = 'test-anthropic';
    const mockAnthropicCreate = jest.fn().mockResolvedValueOnce({
      id: 'msg_deep_1',
      model: 'claude-opus-5-5',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: JSON.stringify(VALID_DRAFT_INTENT) }],
      usage: { input_tokens: 100, output_tokens: 80 },
    });
    const fetchMock = jest.fn().mockResolvedValueOnce({ ok: false, status: 503 });
    global.fetch = fetchMock;
    jest.doMock('@anthropic-ai/sdk', () => jest.fn().mockImplementation(() => ({
      messages: { create: mockAnthropicCreate },
    })));
    jest.doMock('../services/llm-dispatch-metrics', () => ({
      recordCall: jest.fn(() => 'row-1'),
      failCall: jest.fn(),
      recordDispatch: jest.fn(),
      recordedPolicyLabel: jest.fn((p) => p?.name || null),
      ledgerCall: jest.fn((_p, _m, fn) => fn()),
      ledgerCallRejected: jest.fn(),
    }));

    try {
      const MODELS = require('../config/models');
      const deepMod = require('../services/llm/deep');
      const deepSpy = jest.spyOn(deepMod, 'createDeepMessage');
      const { composeIntent } = require('../services/estimator-engine/intent-composer');
      const out = await composeIntent(SAMPLE_CONTEXT, SAMPLE_FACTS);

      expect(out.model).toBe(MODELS.DEEP);
      expect(out.intent.decision).toBe('draft');
      expect(out.intent.services).toEqual({ pest: { frequency: 'quarterly', roachType: 'none' } });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const openaiBody = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(openaiBody.model).toBe(MODELS.OPENAI_INTENT_COMPOSER);
      expect(openaiBody.max_output_tokens).toBe(8192);
      expect(deepSpy).toHaveBeenCalledTimes(1);
      expect(deepSpy.mock.calls[0][2]).toMatchObject({ noFallback: true });
      expect(mockAnthropicCreate).toHaveBeenCalledTimes(1);
      expect(mockAnthropicCreate.mock.calls[0][0].model).toBe(MODELS.DEEP);
    } finally {
      global.fetch = prevFetch;
    }
  });

  test('honors live ESTIMATOR_ENGINE_MODEL override for Claude rollback and OpenAI pins with opposite-provider fallback', () => {
    const MODELS = require('../config/models');
    const { _private: { resolveIntentPolicy } } = require('../services/estimator-engine/intent-composer');

    expect(resolveIntentPolicy()).toBe(MODELS.TEXT_POLICIES.intentComposer);

    process.env.ESTIMATOR_ENGINE_MODEL = ' claude-opus-5-5 ';
    const claudeRollback = resolveIntentPolicy();
    expect(claudeRollback.primary).toEqual({ provider: MODELS.PROVIDER.ANTHROPIC, model: 'claude-opus-5-5', deep: true });
    expect(claudeRollback.fallback.provider).toBe(MODELS.PROVIDER.OPENAI);
    expect(claudeRollback.fallback.provider).not.toBe(claudeRollback.primary.provider);

    process.env.ESTIMATOR_ENGINE_MODEL = 'gpt-6-astra';
    const openaiPin = resolveIntentPolicy();
    expect(openaiPin.primary).toEqual({ provider: MODELS.PROVIDER.OPENAI, model: 'gpt-6-astra' });
    expect(openaiPin.fallback).toEqual(MODELS.TEXT_POLICIES.intentComposer.fallback);
    expect(openaiPin.fallback.provider).toBe(MODELS.PROVIDER.ANTHROPIC);
  });

  test('enforces scope-guards skip_category via 2-attempt schema repair and throws on total provider outage', async () => {
    process.env.GATE_ESTIMATOR_SCOPE_GUARDS = 'true';
    const MODELS = require('../config/models');
    const dispatchMock = jest.fn()
      // Attempt 1: schema-invalid skip (missing skip_category while scope guards ON)
      .mockImplementationOnce(async (_policy, _payload, opts) => {
        const bad = { ...VALID_SKIP_INTENT };
        delete bad.skip_category;
        const reason = opts.validate({ text: JSON.stringify(bad) });
        expect(reason).toBe('schema_invalid');
        return { ok: false, reason, model: MODELS.OPENAI_INTENT_COMPOSER };
      })
      // Attempt 2: repaired valid skip
      .mockImplementationOnce(async (_policy, payload, opts) => {
        expect(payload.text).toContain('PREVIOUS RESPONSE FAILED SCHEMA VALIDATION');
        expect(payload.text).toContain('skip_category is required');
        const reason = opts.validate({ text: JSON.stringify(VALID_SKIP_INTENT) });
        expect(reason).toBeNull();
        return { ok: true, model: MODELS.OPENAI_INTENT_COMPOSER };
      });

    jest.doMock('../services/llm/call', () => ({ dispatchWithFallback: dispatchMock }));
    const { composeIntent } = require('../services/estimator-engine/intent-composer');

    const repaired = await composeIntent(SAMPLE_CONTEXT, SAMPLE_FACTS);
    expect(repaired.intent.decision).toBe('skip');
    expect(repaired.intent.skip_category).toBe('out_of_scope');
    expect(dispatchMock).toHaveBeenCalledTimes(2);
    expect(dispatchMock.mock.calls[0][0]).toBe(MODELS.TEXT_POLICIES.intentComposer);

    // Total outage (validate never invoked) throws instead of returning null intent
    dispatchMock.mockResolvedValueOnce({ ok: false, reason: 'all_providers_failed' });
    await expect(composeIntent(SAMPLE_CONTEXT, SAMPLE_FACTS))
      .rejects.toThrow(/intent composer LLM unavailable/);
  });
});

describe('event-normalizer Path 1 policy dispatch', () => {
  beforeEach(() => {
    jest.resetModules();
  });

  test('dispatches TEXT_POLICIES.eventsEditorial with laneId events_editorial and strict schema', async () => {
    const MODELS = require('../config/models');
    const dispatchMock = jest.fn().mockResolvedValue({
      ok: true,
      model: MODELS.OPENAI_EVENTS_EDITORIAL,
      json: {
        venueName: 'Bayfront Park',
        venueAddress: '5 Bayfront Dr, Sarasota, FL 34236',
        eventType: 'one_time',
        recurrenceType: 'none',
        familyFriendly: true,
        isFree: true,
      },
    });
    const updateMock = jest.fn().mockResolvedValue(1);
    const dbMock = jest.fn(() => ({
      where: () => ({ update: updateMock }),
    }));
    dbMock.fn = { now: () => 'NOW()' };

    jest.doMock('../models/db', () => dbMock);
    jest.doMock('../services/geocoder', () => ({
      geocodeAddress: jest.fn().mockResolvedValue({ lat: 27.3364, lng: -82.5307 }),
    }));
    jest.doMock('../services/llm/call', () => ({ dispatchWithFallback: dispatchMock }));

    const { normalizeRow } = require('../services/event-normalizer');
    const result = await normalizeRow({
      id: 42,
      title: 'Bayfront Sunset Concert',
      description: 'Free family concert at Bayfront Park in Sarasota.',
      city: 'Sarasota',
      venue_name: null,
      venue_address: null,
      event_type: 'unknown',
      recurrence_type: 'unknown',
      start_at: '2026-12-20T22:00:00Z',
      end_at: null,
      geo_lat: null,
      geo_lng: null,
    });

    expect(result.claudeCalled).toBe(true);
    expect(dispatchMock).toHaveBeenCalledTimes(1);
    const [policy, payload] = dispatchMock.mock.calls[0];
    expect(policy).toBe(MODELS.TEXT_POLICIES.eventsEditorial);
    expect(payload).toMatchObject({
      laneId: 'events_editorial',
      jsonMode: true,
      maxTokens: 500,
    });
    expect(payload.jsonSchema.required).toEqual(
      expect.arrayContaining(['venueName', 'venueAddress', 'eventType', 'recurrenceType', 'familyFriendly', 'isFree']),
    );
    expect(updateMock).toHaveBeenCalledWith(expect.objectContaining({
      venue_name: 'Bayfront Park',
      event_type: 'one_time',
    }));
  });
});
