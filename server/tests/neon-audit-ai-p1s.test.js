/**
 * Regression tests for the 2026-11-28 Neon forensic audit AI P1 fixes:
 *   1. Thinking-budget floor (anthropicMaxTokens) on all 8 direct Anthropic SDK call sites,
 *      prompt caching on estimate-assistant + backlink-outreach-drafter, and ledgerCall
 *      wrapping on ai-property-lookup's lookupStoriesEvidenceFromAI.
 *   2. Daily per-estimate + per-IP + global spend cap on public estimate Q&A
 *      (POST /api/public/estimates/:token/ask).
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

const { THINKING_FLOOR_TOKENS } = require('../services/llm/anthropic-wire');
const { ledgerCall, ledgerCallRejected } = require('../services/llm-dispatch-metrics');

describe('Fix 1: anthropicMaxTokens floor on 8 direct Anthropic SDK call sites', () => {
  const origKey = process.env.ANTHROPIC_API_KEY;

  beforeEach(() => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    mockCreate.mockReset();
    ledgerCall.mockClear();
    ledgerCallRejected.mockClear();
  });

  afterAll(() => {
    if (origKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = origKey;
  });

  test('llm-mention-prober.classifySentiment applies thinking floor', async () => {
    mockCreate.mockResolvedValueOnce({ content: [{ type: 'text', text: 'positive' }] });
    const prober = require('../services/seo/llm-mention-prober');
    const label = await prober.classifySentiment('Waves Pest Control is great');
    expect(label).toBe('positive');
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockCreate.mock.calls[0][0].max_tokens).toBeGreaterThanOrEqual(THINKING_FLOOR_TOKENS);
  });

  test('seo-diagnosis-tools.classifyQueryIntent applies thinking floor', async () => {
    mockCreate.mockResolvedValueOnce({
      content: [{ type: 'text', text: 'pest control sarasota\ttransactional\t0.9' }],
    });
    const { _classifyQueryIntent } = require('../services/seo/seo-diagnosis-tools');
    const res = await _classifyQueryIntent({ queries: ['pest control sarasota'] });
    expect(res.classifications).toHaveLength(1);
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockCreate.mock.calls[0][0].max_tokens).toBeGreaterThanOrEqual(THINKING_FLOOR_TOKENS);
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
    expect(mockCreate.mock.calls[0][0].max_tokens).toBeGreaterThanOrEqual(THINKING_FLOOR_TOKENS);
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
    expect(fakeAnthropic.messages.create.mock.calls[0][0].max_tokens).toBeGreaterThanOrEqual(THINKING_FLOOR_TOKENS);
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
    expect(req.max_tokens).toBeGreaterThanOrEqual(THINKING_FLOOR_TOKENS);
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
    expect(mockCreate.mock.calls[0][0].max_tokens).toBeGreaterThanOrEqual(THINKING_FLOOR_TOKENS);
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
    expect(req.max_tokens).toBeGreaterThanOrEqual(THINKING_FLOOR_TOKENS);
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
    expect(mockCreate.mock.calls[0][0].max_tokens).toBeGreaterThanOrEqual(THINKING_FLOOR_TOKENS);
  });
});

describe('Fix 3: daily per-estimate, per-IP, and global spend cap on estimate Q&A', () => {
  const { consumeEstimateAskBudget } = require('../routes/estimate-public');

  test('consumes per-estimate, hashed per-IP, and global fail-closed caps in order', async () => {
    const consumeSharedDailyCap = jest.fn().mockResolvedValue({ allowed: true });
    const ok = await consumeEstimateAskBudget(
      { id: 42 },
      { ip: '203.0.113.55', headers: {} },
      { consumeSharedDailyCap },
    );
    expect(ok).toBe(true);
    expect(consumeSharedDailyCap).toHaveBeenCalledTimes(3);

    const [estArg, ipArg, globalArg] = consumeSharedDailyCap.mock.calls.map((c) => c[0]);
    expect(estArg).toMatchObject({ bucket: 'estimate-ask:est:42', defaultMax: 40, failClosed: true });
    expect(ipArg.bucket).toMatch(/^estimate-ask:ip:[0-9a-f]{32}$/);
    expect(ipArg.bucket).not.toContain('203.0.113.55');
    expect(ipArg).toMatchObject({ defaultMax: 120, failClosed: true });
    expect(globalArg).toMatchObject({ bucket: 'estimate-ask:global', defaultMax: 1000, failClosed: true });
  });

  test('short-circuits on per-estimate cap without burning per-IP or global budget', async () => {
    const consumeSharedDailyCap = jest.fn().mockResolvedValueOnce({ allowed: false });
    const ok = await consumeEstimateAskBudget(
      { id: 42 },
      { ip: '203.0.113.55', headers: {} },
      { consumeSharedDailyCap },
    );
    expect(ok).toBe(false);
    expect(consumeSharedDailyCap).toHaveBeenCalledTimes(1);
  });

  test('short-circuits on per-IP cap without burning global budget', async () => {
    const consumeSharedDailyCap = jest.fn()
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValueOnce({ allowed: false });
    const ok = await consumeEstimateAskBudget(
      { id: 42 },
      { ip: '203.0.113.55', headers: {} },
      { consumeSharedDailyCap },
    );
    expect(ok).toBe(false);
    expect(consumeSharedDailyCap).toHaveBeenCalledTimes(2);
  });

  test('rejects when global cap is exhausted or estimate id is missing', async () => {
    const consumeSharedDailyCap = jest.fn()
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValueOnce({ allowed: false });
    expect(await consumeEstimateAskBudget({ id: 42 }, { ip: '203.0.113.55', headers: {} }, { consumeSharedDailyCap })).toBe(false);
    expect(consumeSharedDailyCap).toHaveBeenCalledTimes(3);

    const noIdCap = jest.fn();
    expect(await consumeEstimateAskBudget({}, { ip: '203.0.113.55', headers: {} }, { consumeSharedDailyCap: noIdCap })).toBe(false);
    expect(noIdCap).not.toHaveBeenCalled();
  });
});
