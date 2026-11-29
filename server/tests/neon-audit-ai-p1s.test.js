/**
 * Regression tests for the 2026-11-28 Neon forensic audit AI P1 fixes:
 *   1. Thinking-budget floor (anthropicMaxTokens) on all 8 direct Anthropic SDK call sites,
 *      prompt caching on estimate-assistant + backlink-outreach-drafter, and ledgerCall
 *      wrapping on ai-property-lookup's lookupStoriesEvidenceFromAI.
 *   2. Atomic Postgres-backed daily per-estimate + per-IP + global spend cap on public
 *      estimate Q&A (POST /api/public/estimates/:token/ask), applied only before paid model calls.
 */

const mockCreate = jest.fn();
jest.mock('@anthropic-ai/sdk', () => jest.fn().mockImplementation(() => ({
  messages: { create: mockCreate },
})));

jest.mock('../services/llm/call', () => ({
  dispatch: jest.fn().mockResolvedValue({ ok: false, reason: 'openai_down' }),
  rejectCall: jest.fn(),
  callAnthropic: jest.fn(),
}));

jest.mock('../services/llm-dispatch-metrics', () => {
  const actual = jest.requireActual('../services/llm-dispatch-metrics');
  return {
    ...actual,
    ledgerCall: jest.fn((provider, model, fn, opts) => actual.ledgerCall(provider, model, fn, opts)),
    ledgerCallRejected: jest.fn(),
  };
});

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const MODELS = require('../config/models');
const { anthropicMaxTokens, THINKING_FLOOR_TOKENS } = require('../services/llm/anthropic-wire');
const { ledgerCall, ledgerCallRejected } = require('../services/llm-dispatch-metrics');

describe('Fix 1: anthropicMaxTokens floor on 8 direct Anthropic SDK call sites', () => {
  const origKey = process.env.ANTHROPIC_API_KEY;
  const origEstModel = process.env.ESTIMATE_ASSISTANT_MODEL;
  const origFast = MODELS.FAST;
  const origWorkhorse = MODELS.WORKHORSE;

  beforeEach(() => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    delete process.env.ESTIMATE_ASSISTANT_MODEL;
    // Pin thinking-capable Sonnet 5 so assertions do not depend on host env overrides.
    MODELS.FAST = 'claude-sonnet-5';
    MODELS.WORKHORSE = 'claude-sonnet-5';
    mockCreate.mockReset();
    ledgerCall.mockClear();
    ledgerCallRejected.mockClear();
  });

  afterAll(() => {
    MODELS.FAST = origFast;
    MODELS.WORKHORSE = origWorkhorse;
    if (origKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = origKey;
    if (origEstModel === undefined) delete process.env.ESTIMATE_ASSISTANT_MODEL;
    else process.env.ESTIMATE_ASSISTANT_MODEL = origEstModel;
  });

  test('anthropicMaxTokens raises cap on thinking models and preserves cap on non-thinking models', () => {
    expect(anthropicMaxTokens('claude-sonnet-5', 8)).toBe(THINKING_FLOOR_TOKENS);
    expect(anthropicMaxTokens('claude-opus-5-5', 300)).toBe(THINKING_FLOOR_TOKENS);
    expect(anthropicMaxTokens('claude-haiku-4-5-20251001', 8)).toBe(8);
    expect(anthropicMaxTokens('claude-opus-4-8', 420)).toBe(420);
  });

  test('llm-mention-prober.classifySentiment applies thinking floor', async () => {
    mockCreate.mockResolvedValueOnce({ content: [{ type: 'text', text: 'positive' }] });
    const prober = require('../services/seo/llm-mention-prober');
    const label = await prober.classifySentiment('Waves Pest Control is great');
    expect(label).toBe('positive');
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockCreate.mock.calls[0][0].max_tokens).toBe(THINKING_FLOOR_TOKENS);

    MODELS.FAST = 'claude-haiku-4-5-20251001';
    mockCreate.mockResolvedValueOnce({ content: [{ type: 'text', text: 'neutral' }] });
    await prober.classifySentiment('Waves Pest Control');
    expect(mockCreate.mock.calls[1][0].max_tokens).toBe(8);
  });

  test('seo-diagnosis-tools.classifyQueryIntent applies thinking floor', async () => {
    mockCreate.mockResolvedValueOnce({
      content: [{ type: 'text', text: 'pest control sarasota\ttransactional\t0.9' }],
    });
    const { _classifyQueryIntent } = require('../services/seo/seo-diagnosis-tools');
    const res = await _classifyQueryIntent({ queries: ['pest control sarasota'] });
    expect(res.classifications).toHaveLength(1);
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockCreate.mock.calls[0][0].max_tokens).toBe(THINKING_FLOOR_TOKENS);
  });

  test('lead-triage.aiTriageLead fallback applies thinking floor', async () => {
    mockCreate.mockResolvedValueOnce({
      content: [{
        type: 'text',
        text: JSON.stringify({
          serviceInterest: 'General Pest Control',
          urgency: 'normal',
          extractedData: { pestType: 'ants', location: 'Sarasota', propertyType: 'residential' },
          suggestedReply: 'We can help with those ants right away. When works best for you?',
        }),
      }],
    });
    const { aiTriageLead } = require('../services/lead-triage');
    const res = await aiTriageLead({ firstName: 'Jane', message: 'Ants in kitchen' });
    expect(res).not.toBeNull();
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockCreate.mock.calls[0][0].max_tokens).toBe(THINKING_FLOOR_TOKENS);
  });

  test('signup-classifier.llmClassify applies thinking floor', async () => {
    const fakeAnthropic = {
      messages: {
        create: jest.fn().mockResolvedValueOnce({
          content: [{
            type: 'text',
            text: JSON.stringify({
              directory_category: 'local_business',
              requires_account: false,
              requires_email_verification: false,
              requires_captcha: false,
              requires_payment: false,
              detected_price_usd: null,
              recurring: false,
              offered_link_rel: 'nofollow',
            }),
          }],
        }),
      },
    };
    const { _internals: { llmClassify } } = require('../services/seo/signup-classifier');
    const res = await llmClassify('example.com', { title: 'Add Business', snippet: 'Free listing' }, fakeAnthropic);
    expect(res._source).toBe('llm');
    expect(fakeAnthropic.messages.create).toHaveBeenCalledTimes(1);
    const req = fakeAnthropic.messages.create.mock.calls[0][0];
    expect(req.max_tokens).toBe(anthropicMaxTokens(req.model, 400));
  });

  test('estimate-assistant.answerEstimateQuestion applies thinking floor and ephemeral cache_control', async () => {
    mockCreate.mockResolvedValueOnce({
      content: [{ type: 'text', text: 'Your recurring plan covers general household pests.' }],
    });
    const { answerEstimateQuestion } = require('../services/estimate-assistant');
    const res = await answerEstimateQuestion({
      question: 'What does this cover?',
      estimate: { id: 1, customer_name: 'Jane Doe' },
      estData: { services: [] },
      pricingBundle: {},
      selectedFrequency: 'bimonthly',
      serviceMode: 'recurring',
      database: null,
    });
    expect(res.source).toBe('anthropic');
    expect(mockCreate).toHaveBeenCalledTimes(1);
    const req = mockCreate.mock.calls[0][0];
    expect(req.max_tokens).toBe(THINKING_FLOOR_TOKENS);
    expect(Array.isArray(req.system)).toBe(true);
    expect(req.system[0].cache_control).toEqual({ type: 'ephemeral' });
  });

  test('ai-property-lookup.lookupStoriesEvidenceFromAI applies thinking floor and wraps in ledgerCall', async () => {
    mockCreate.mockResolvedValueOnce({
      content: [{
        type: 'text',
        text: JSON.stringify({ stories: 2, confidence: 'high', source: 'zillow', reasoning: '2-story home' }),
      }],
    });
    const { lookupStoriesEvidenceFromAI } = require('../services/property-lookup/ai-property-lookup');
    const res = await lookupStoriesEvidenceFromAI('123 Main St, Sarasota, FL 34236');
    expect(res).toMatchObject({ value: 2, confidence: 'high' });
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockCreate.mock.calls[0][0].max_tokens).toBe(THINKING_FLOOR_TOKENS);
    expect(ledgerCall).toHaveBeenCalledWith(
      'anthropic',
      expect.any(String),
      expect.any(Function),
      { laneId: 'property_trio' },
    );

    mockCreate.mockResolvedValueOnce({ content: [] });
    const empty = await lookupStoriesEvidenceFromAI('123 Main St, Sarasota, FL 34236');
    expect(empty).toBeNull();
    expect(ledgerCallRejected).toHaveBeenCalledWith(expect.anything(), 'empty_text');
  });

  test('backlink-outreach-drafter.draftOne applies thinking floor and ephemeral cache_control', async () => {
    const fakeAnthropic = {
      messages: {
        create: jest.fn().mockResolvedValueOnce({
          content: [{
            type: 'text',
            text: JSON.stringify({
              subject: 'Local pest resource for Sarasota readers',
              body: 'Hi team, sharing a local guide.\n\n— The Waves Pest Control Team\nWaves Pest Control · Sarasota, FL · (941) 297-5749',
            }),
          }],
        }),
      },
    };
    const { _internals: { draftOne } } = require('../services/seo/backlink-outreach-drafter');
    const draft = await draftOne(
      { target_domain: 'localblog.example', target_url: 'https://localblog.example/home', prospect_type: 'resource_page' },
      {
        profile: { brand: 'Waves Pest Control', phone: '(941) 297-5749', locations: [{ city: 'Sarasota' }] },
        anthropic: fakeAnthropic,
        fetchPageFn: jest.fn().mockResolvedValue({ title: 'Home Guide', text: 'Tips for Sarasota homeowners' }),
      },
    );
    expect(draft).toMatchObject({ subject: 'Local pest resource for Sarasota readers' });
    expect(fakeAnthropic.messages.create).toHaveBeenCalledTimes(1);
    const req = fakeAnthropic.messages.create.mock.calls[0][0];
    expect(req.max_tokens).toBe(anthropicMaxTokens(req.model, 1200));
    expect(Array.isArray(req.system)).toBe(true);
    expect(req.system[0].cache_control).toEqual({ type: 'ephemeral' });
  });

  test('wdo-history-lookup.lookupWdoHistory applies thinking floor', async () => {
    mockCreate.mockResolvedValueOnce({
      content: [{
        type: 'text',
        text: JSON.stringify({
          previousTreatment: 'unknown',
          confidence: 'medium',
          permits: [],
          sources: [],
        }),
      }],
    });
    const { lookupWdoHistory } = require('../services/property-lookup/wdo-history-lookup');
    const res = await lookupWdoHistory('123 Main St, Sarasota, FL 34236');
    expect(res).toMatchObject({ previousTreatment: 'unknown' });
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockCreate.mock.calls[0][0].max_tokens).toBe(THINKING_FLOOR_TOKENS);
  });
});

describe('Fix 3: atomic daily spend cap on public estimate Q&A (paid-model calls only)', () => {
  const { consumeEstimateAskBudget } = require('../routes/estimate-public');
  const { answerEstimateQuestion } = require('../services/estimate-assistant');

  function makeFakeDb(initialCounts = {}) {
    const counts = new Map(Object.entries(initialCounts));
    const locks = [];
    const inserts = [];
    const trx = (table) => {
      expect(table).toBe('public_llm_daily_usage');
      return {
        whereIn(_col, buckets) {
          return {
            whereRaw() {
              return {
                select: async () => buckets
                  .filter((b) => counts.has(b))
                  .map((b) => ({ bucket: b, count: counts.get(b) })),
              };
            },
          };
        },
      };
    };
    trx.raw = jest.fn(async (sql, bindings) => {
      if (sql.includes('pg_advisory_xact_lock')) {
        locks.push(bindings[0]);
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO public_llm_daily_usage')) {
        const b = bindings[0];
        inserts.push(b);
        counts.set(b, (counts.get(b) || 0) + 1);
        return { rows: [] };
      }
      return { rows: [] };
    });
    return {
      counts,
      locks,
      inserts,
      db: { transaction: async (fn) => fn(trx) },
    };
  }

  test('atomically locks in sorted order and increments all three buckets when under limit', async () => {
    const fake = makeFakeDb();
    const ok = await consumeEstimateAskBudget(
      { id: 42 },
      { ip: '203.0.113.55', headers: {} },
      { db: fake.db },
    );
    expect(ok).toBe(true);
    expect(fake.locks).toHaveLength(3);
    expect([...fake.locks].sort()).toEqual(fake.locks);
    expect(fake.locks.some((b) => b.includes('203.0.113.55'))).toBe(false);
    expect(fake.inserts).toEqual(fake.locks);
    for (const b of fake.locks) expect(fake.counts.get(b)).toBe(1);
  });

  test('does NOT increment ANY bucket when one bucket (e.g. per-IP) is exhausted', async () => {
    // Discover the hashed IP bucket first, then seed it at its 120 limit.
    const probe = makeFakeDb();
    await consumeEstimateAskBudget({ id: 99 }, { ip: '203.0.113.55', headers: {} }, { db: probe.db });
    const ipBucket = probe.locks.find((b) => b.startsWith('estimate-ask:ip:'));

    const fake = makeFakeDb({ [ipBucket]: 120, 'estimate-ask:est:42': 0, 'estimate-ask:global': 5 });
    const ok = await consumeEstimateAskBudget(
      { id: 42 },
      { ip: '203.0.113.55', headers: {} },
      { db: fake.db },
    );
    expect(ok).toBe(false);
    expect(fake.inserts).toEqual([]);
    expect(fake.counts.get('estimate-ask:est:42')).toBe(0);
    expect(fake.counts.get('estimate-ask:global')).toBe(5);
  });

  test('fails closed on DB error or missing estimate id', async () => {
    const brokenDb = { transaction: async () => { throw new Error('db down'); } };
    expect(await consumeEstimateAskBudget({ id: 42 }, { ip: '203.0.113.55', headers: {} }, { db: brokenDb })).toBe(false);
    expect(await consumeEstimateAskBudget({}, { ip: '203.0.113.55', headers: {} }, { db: brokenDb })).toBe(false);
  });

  test('deterministic rule answers bypass takeBudget; paid-model questions honor takeBudget', async () => {
    const takeBudget = jest.fn().mockResolvedValue(false);
    // Pesticide/safety question hits FORCE_FALLBACK_QUESTION_PATTERN (deterministic).
    const freeRes = await answerEstimateQuestion({
      question: 'What pesticide products are used and are they safe for pets?',
      estimate: { id: 1, customer_name: 'Jane Doe' },
      estData: { services: [] },
      pricingBundle: {},
      selectedFrequency: 'bimonthly',
      serviceMode: 'recurring',
      database: null,
      takeBudget,
    });
    expect(freeRes.source).toBe('fallback');
    expect(freeRes.budgetExhausted).toBeUndefined();
    expect(takeBudget).not.toHaveBeenCalled();

    // Open-ended question reaches the paid-model branch and stops when takeBudget returns false.
    mockCreate.mockReset();
    const cappedRes = await answerEstimateQuestion({
      question: 'Can you walk me through what happens on my first appointment?',
      estimate: { id: 1, customer_name: 'Jane Doe' },
      estData: { services: [] },
      pricingBundle: {},
      selectedFrequency: 'bimonthly',
      serviceMode: 'recurring',
      database: null,
      takeBudget,
    });
    expect(cappedRes).toEqual({ answer: null, source: 'budget_exhausted', budgetExhausted: true });
    expect(takeBudget).toHaveBeenCalledTimes(1);
    expect(mockCreate).not.toHaveBeenCalled();
  });
});
