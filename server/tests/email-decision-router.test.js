'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/llm-dispatch-metrics', () => {
  const actual = jest.requireActual('../services/llm-dispatch-metrics');
  return {
    ...actual,
    recordCall: jest.fn(() => 1),
    recordDispatch: jest.fn(),
    failCall: jest.fn(),
  };
});

const db = require('../models/db');
const logger = require('../services/logger');
const MODELS = require('../config/models');
const { knownGateCatalog } = require('../config/feature-gates');
const { policyFor } = require('../services/agent-control/lane-policies');
const { parseMessage } = require('../services/email/gmail-client');
const { withReplyHeaderMeta } = require('../services/email/email-sync');
const { mergePreservedDigestMeta } = require('../services/email/regulatory-email-rules');
const metrics = require('../services/llm-dispatch-metrics');
const spendWriteGuard = require('../services/spend-write-guard');
const llmCall = require('../services/llm/call');
const { extractUsage } = require('../services/llm-dispatch-metrics');
const {
  parseDomain,
  preEscalationReason,
  evaluateDecisionRouterAnswer,
  routeEmailWithDecision2,
  _resetRouterBreaker,
  EMAIL_DECISION_CRITERIA,
} = require('../services/email/email-decision-router');
const { classifyEmailContent } = require('../services/email/email-classifier');

function makeProbs(overrides = {}) {
  const base = Object.fromEntries(Object.keys(EMAIL_DECISION_CRITERIA).map((k) => [k, 0]));
  return { ...base, ...overrides };
}

describe('Gemini Decision 2 adapter & dispatch guards', () => {
  const origKey = process.env.GEMINI_API_KEY;
  const origGoogleKey = process.env.GOOGLE_API_KEY;
  const origFetch = global.fetch;

  beforeEach(() => {
    process.env.GEMINI_API_KEY = 'test-gemini-key';
    delete process.env.GOOGLE_API_KEY;
    global.fetch = jest.fn();
  });

  afterEach(() => {
    global.fetch = origFetch;
    if (origKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = origKey;
    if (origGoogleKey === undefined) delete process.env.GOOGLE_API_KEY; else process.env.GOOGLE_API_KEY = origGoogleKey;
  });

  test('extractUsage handles Gemini Decisions API usage shape (total_input_tokens, 0 output)', () => {
    const u = extractUsage('gemini', {
      usage: { total_input_tokens: 1842, total_output_tokens: 0, total_tokens: 1842 },
    });
    expect(u.input_tokens).toBe(1842);
    expect(u.output_tokens).toBe(0);
    expect(u.cached_input_tokens).toBeNull();
  });

  test('dispatch routes MODELS.ROUTES.geminiDecision to v1beta/decisions and returns calibrated answers', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        answers: {
          category: { type: 'choice', choice: 'spam', confidence: 0.96, probabilities: makeProbs({ spam: 0.96, other: 0.04 }) },
        },
        usage: { total_input_tokens: 512, total_output_tokens: 0 },
      }),
    });

    const res = await llmCall.dispatch(MODELS.ROUTES.geminiDecision, {
      laneId: 'email_classify_router',
      input: 'Buy 500 backlinks today!',
      questions: { category: { type: 'choice', instructions: 'Classify', criteria: { spam: 'spam', other: 'other' } } },
    });

    expect(res.ok).toBe(true);
    expect(res.json.category.choice).toBe('spam');
    expect(res.usage.input_tokens).toBe(512);
    expect(res.usage.output_tokens).toBe(0);
    expect(global.fetch).toHaveBeenCalledWith(
      llmCall.GEMINI_DECISIONS_API,
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'x-goog-api-key': 'test-gemini-key' }),
      }),
    );
  });

  test('dispatch refuses non-questions payload on decision model and questions payload on chat model', async () => {
    const r1 = await llmCall.dispatch(MODELS.ROUTES.geminiDecision, { text: 'hello' });
    expect(r1).toEqual({ ok: false, reason: 'gemini_decision_requires_questions' });

    const r2 = await llmCall.dispatch({ provider: MODELS.PROVIDER.GEMINI, model: 'gemini-3.8-flash' }, {
      input: 'hello',
      questions: { q: { type: 'noul', instructions: 'yes?' } },
    });
    expect(r2).toEqual({ ok: false, reason: 'gemini_text_no_questions' });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('callGeminiDecision fails closed on missing key or HTTP 429', async () => {
    delete process.env.GEMINI_API_KEY;
    const noKey = await llmCall.callGeminiDecision({
      model: 'gemini-decision-2',
      input: 'hi',
      questions: { q: { type: 'noul', instructions: 'yes?' } },
    });
    expect(noKey).toEqual({ ok: false, reason: 'no_key' });

    process.env.GEMINI_API_KEY = 'test-key';
    global.fetch.mockResolvedValue({ ok: false, status: 429, json: async () => ({}) });
    const throttled = await llmCall.callGeminiDecision({
      model: 'gemini-decision-2',
      input: 'hi',
      questions: { q: { type: 'noul', instructions: 'yes?' } },
    });
    expect(throttled).toEqual({ ok: false, reason: 'gemini_429' });
  });
});

function mockEmptyLeadChain(firstResult = null) {
  const q = {
    whereNull: () => q,
    whereIn: () => q,
    where: (arg) => {
      if (typeof arg === 'function') arg({ whereRaw: () => q, orWhereRaw: () => q });
      return q;
    },
    first: async () => firstResult,
  };
  return q;
}

describe('email-decision-router safety guards', () => {
  test('preEscalationReason catches customers, replies/forwards, attachments, known vendors, anchored .gov/FL domains, and lead relays', () => {
    const vendors = new Set(['siteone.com', 'gemplers.com']);
    expect(preEscalationReason({ customer_id: 'c-1', from_address: 'x@example.com' }, vendors)).toBe('known_customer');
    expect(preEscalationReason({ lead_id: 'l-1', from_address: 'x@example.com' }, vendors)).toBe('known_lead');
    expect(preEscalationReason({ has_attachments: true, from_address: 'x@example.com' }, vendors)).toBe('has_attachments');
    expect(preEscalationReason({ attachments: '[{"filename":"inv.pdf"}]', from_address: 'x@example.com' }, vendors)).toBe('has_attachments');
    expect(preEscalationReason({ attachments: '[]', from_address: 'digest@gurufocus.com', subject: 'Weekly' }, vendors)).toBeNull();
    expect(preEscalationReason({ in_reply_to: '<msg-1>', from_address: 'x@example.com' }, vendors)).toBe('reply_or_forward');
    expect(preEscalationReason({ subject: 'Re: Your watering schedule', from_address: 'x@example.com' }, vendors)).toBe('reply_or_forward');
    expect(preEscalationReason({ subject: 'Fwd: Quote', from_address: 'x@example.com' }, vendors)).toBe('reply_or_forward');
    expect(preEscalationReason({ from_address: 'billing@mail.siteone.com' }, vendors)).toBe('known_vendor');
    expect(preEscalationReason({ from_address: 'alerts@ssa.gov' }, vendors)).toBe('regulatory_or_dispute_domain');
    expect(preEscalationReason({ from_address: 'licensing@freshfromflorida.com' }, vendors)).toBe('regulatory_or_dispute_domain');
    expect(preEscalationReason({ from_address: 'notice@myfloridacfo.com' }, vendors)).toBe('regulatory_or_dispute_domain');
    expect(preEscalationReason({ from_address: 'alerts@floridajobs.org' }, vendors)).toBe('regulatory_or_dispute_domain');
    expect(preEscalationReason({ from_address: 'billing@taxcollector.com' }, vendors)).toBe('regulatory_or_dispute_domain');
    expect(preEscalationReason({ from_address: 'bids@myvendorlink.com' }, vendors)).toBe('regulatory_or_dispute_domain');
    expect(preEscalationReason({ from_address: 'notice@floridarevenue.com' }, vendors)).toBe('regulatory_or_dispute_domain');
    expect(preEscalationReason({ from_address: 'filing@sunbiz.org' }, vendors)).toBe('regulatory_or_dispute_domain');
    expect(preEscalationReason({ from_address: 'disputes@stripe.com' }, vendors)).toBe('regulatory_or_dispute_domain');
    expect(preEscalationReason({ extracted_data: JSON.stringify({ has_reply_header: true }), from_address: 'a@b.com', subject: 'New subject' }, vendors)).toBe('reply_or_forward');
    expect(preEscalationReason({ from_address: 'hello@nextdoor.com' }, vendors)).toBe('lead_relay_or_internal');
    expect(preEscalationReason({ from_address: 'adam@wavespestcontrol.com' }, vendors)).toBe('lead_relay_or_internal');
    expect(preEscalationReason({ from_address: 'noreply@google.com', subject: 'New customer review on Google Business Profile' }, vendors)).toBe('google_lead_or_review');

    // Anchored domain check must NOT falsely match "irs" in "repairs.com" or "stairs.net"
    expect(parseDomain('promo@home-repairs.com')).toBe('home-repairs.com');
    expect(preEscalationReason({ from_address: 'promo@home-repairs.com', subject: 'Cold SEO pitch' }, vendors)).toBeNull();
    expect(preEscalationReason({ from_address: 'sales@stairs.net', subject: 'Newsletter' }, vendors)).toBeNull();
  });

  test('evaluateDecisionRouterAnswer enforces fail-closed probability sum, 3-category skip set, spam 0.90 floor, and transactional spam guard', () => {
    const coldMail = { subject: 'Rank #1 on Google today!' };
    const verifyMail = { subject: 'Verify your email address' };

    // Valid high-confidence newsletter skips Opus
    const okNews = evaluateDecisionRouterAnswer({
      type: 'choice',
      choice: 'marketing_newsletter',
      confidence: 0.92,
      probabilities: makeProbs({ marketing_newsletter: 0.92, other: 0.05, spam: 0.01, vendor_communication: 0.02 }),
    }, coldMail, () => false);
    expect(okNews.skipOpus).toBe(true);
    expect(okNews.choice).toBe('marketing_newsletter');

    // internal and review_notification NEVER skip Opus even at 0.99
    const internal = evaluateDecisionRouterAnswer({
      type: 'choice',
      choice: 'internal',
      confidence: 0.99,
      probabilities: makeProbs({ internal: 0.99, other: 0.01 }),
    }, coldMail, () => false);
    expect(internal.skipOpus).toBe(false);
    expect(internal.reason).toBe('actionable_category');

    const review = evaluateDecisionRouterAnswer({
      type: 'choice',
      choice: 'review_notification',
      confidence: 0.99,
      probabilities: makeProbs({ review_notification: 0.99, other: 0.01 }),
    }, coldMail, () => false);
    expect(review.skipOpus).toBe(false);

    // Inverted non-action prob guard: missing key or sum != 1 or nonAction < 0.90 escalates
    const missingKey = evaluateDecisionRouterAnswer({
      type: 'choice',
      choice: 'other',
      confidence: 0.95,
      probabilities: { other: 0.95, spam: 0.05 },
    }, coldMail, () => false);
    expect(missingKey.skipOpus).toBe(false);
    expect(missingKey.reason).toMatch(/^invalid_prob_/);

    const leakedActionProb = evaluateDecisionRouterAnswer({
      type: 'choice',
      choice: 'other',
      confidence: 0.86,
      probabilities: makeProbs({ other: 0.86, lead_inquiry: 0.14 }),
    }, coldMail, () => false);
    expect(leakedActionProb.skipOpus).toBe(false);
    expect(leakedActionProb.reason).toBe('low_non_action_prob');

    // Spam requires >= 0.90 AND non-transactional
    const lowSpam = evaluateDecisionRouterAnswer({
      type: 'choice',
      choice: 'spam',
      confidence: 0.88,
      probabilities: makeProbs({ spam: 0.88, other: 0.12 }),
    }, coldMail, () => false);
    expect(lowSpam.skipOpus).toBe(false);
    expect(lowSpam.reason).toBe('low_spam_confidence');

    const txSpam = evaluateDecisionRouterAnswer({
      type: 'choice',
      choice: 'spam',
      confidence: 0.96,
      probabilities: makeProbs({ spam: 0.96, other: 0.04 }),
    }, verifyMail, () => true);
    expect(txSpam.skipOpus).toBe(false);
    expect(txSpam.reason).toBe('transactional_spam_guard');

    const okSpam = evaluateDecisionRouterAnswer({
      type: 'choice',
      choice: 'spam',
      confidence: 0.95,
      probabilities: makeProbs({ spam: 0.95, other: 0.05 }),
    }, coldMail, () => false);
    expect(okSpam.skipOpus).toBe(true);
  });

  test('isolated router breaker opens for 60s after 3 consecutive 429/5xx/timeout failures', async () => {
    _resetRouterBreaker();
    db.mockImplementation((table) => {
      if (table === 'customers') {
        return { whereNull: () => ({ where: () => ({ first: async () => null }) }) };
      }
      if (table === 'leads') return mockEmptyLeadChain(null);
      throw new Error(`unexpected table ${table}`);
    });
    const origKey = process.env.GEMINI_API_KEY;
    const origFetch = global.fetch;
    process.env.GEMINI_API_KEY = 'test-key';
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 429, json: async () => ({}) });

    try {
      const email = { from_address: 'pitch@cold-agency.com', subject: 'SEO pitch', body_text: 'Buy links' };
      const t0 = 100000;
      const r1 = await routeEmailWithDecision2(email, [], { nowMs: t0 });
      const r2 = await routeEmailWithDecision2(email, [], { nowMs: t0 + 1000 });
      const r3 = await routeEmailWithDecision2(email, [], { nowMs: t0 + 2000 });
      const r4 = await routeEmailWithDecision2(email, [], { nowMs: t0 + 3000 });
      expect(r1.reason).toBe('gemini_429');
      expect(r2.reason).toBe('gemini_429');
      expect(r3.reason).toBe('gemini_429');
      expect(r4.reason).toBe('router_breaker_open');
      expect(global.fetch).toHaveBeenCalledTimes(3);
    } finally {
      global.fetch = origFetch;
      if (origKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = origKey;
      _resetRouterBreaker();
    }
  });
});

describe('classifyEmailContent GATE_EMAIL_DECISION_ROUTER modes (off | shadow | live)', () => {
  const origGate = process.env.GATE_EMAIL_DECISION_ROUTER;
  const origKey = process.env.GEMINI_API_KEY;
  const origFetch = global.fetch;

  beforeEach(() => {
    _resetRouterBreaker();
    db.mockReset();
    db.mockImplementation((table) => {
      if (table === 'vendor_email_domains') return { select: jest.fn(async () => [{ domain: 'siteone.com', vendor_name: 'SiteOne' }]) };
      if (table === 'customers') return { whereNull: () => ({ where: () => ({ first: async () => null }) }) };
      if (table === 'leads') return mockEmptyLeadChain(null);
      throw new Error(`unexpected table ${table}`);
    });
    process.env.GEMINI_API_KEY = 'test-key';
    global.fetch = jest.fn();
  });

  afterEach(() => {
    global.fetch = origFetch;
    if (origGate === undefined) delete process.env.GATE_EMAIL_DECISION_ROUTER; else process.env.GATE_EMAIL_DECISION_ROUTER = origGate;
    if (origKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = origKey;
    jest.restoreAllMocks();
  });

  test('live mode short-circuits high-confidence non-action mail without calling Opus', async () => {
    process.env.GATE_EMAIL_DECISION_ROUTER = 'live';
    const spyOpus = jest.spyOn(llmCall, 'dispatchWithFallback');
    global.fetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        answers: {
          category: {
            type: 'choice',
            choice: 'marketing_newsletter',
            confidence: 0.94,
            probabilities: makeProbs({ marketing_newsletter: 0.94, other: 0.04, spam: 0.02 }),
          },
          is_urgent: { type: 'noul', answer: 'no', confidence: 0.96 },
        },
        usage: { total_input_tokens: 400, total_output_tokens: 0 },
      }),
    });

    const out = await classifyEmailContent({
      id: 'e-live-1',
      from_address: 'digest@gurufocus.com',
      subject: 'Weekly Stock Picks',
      body_text: 'Market recap...',
    });

    expect(out.category).toBe('marketing_newsletter');
    expect(out.confidence).toBe(0.94);
    expect(out.router).toBe('gemini-decision-2');
    expect(spyOpus).not.toHaveBeenCalled();
  });

  test('shadow mode runs both GD2 and Opus and records router_shadow without altering Opus result', async () => {
    process.env.GATE_EMAIL_DECISION_ROUTER = 'shadow';
    const spyOpus = jest.spyOn(llmCall, 'dispatchWithFallback').mockResolvedValue({
      ok: true,
      model: 'claude-opus-5-5',
      provider: 'anthropic',
      fallbackUsed: false,
      json: { category: 'marketing_newsletter', confidence: 0.95, is_urgent: false, summary: 'Digest', extracted: {} },
    });
    global.fetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        answers: {
          category: {
            type: 'choice',
            choice: 'marketing_newsletter',
            confidence: 0.93,
            probabilities: makeProbs({ marketing_newsletter: 0.93, other: 0.05, spam: 0.02 }),
          },
          is_urgent: { type: 'noul', answer: 'no', confidence: 0.95 },
        },
        usage: { total_input_tokens: 410, total_output_tokens: 0 },
      }),
    });

    const out = await classifyEmailContent({
      id: 'e-shadow-1',
      from_address: 'digest@gurufocus.com',
      subject: 'Weekly Stock Picks',
      body_text: 'Market recap...',
    });

    expect(spyOpus).toHaveBeenCalledTimes(1);
    expect(out.category).toBe('marketing_newsletter');
    expect(out.summary).toBe('Digest');
    expect(out.router_shadow).toEqual(expect.objectContaining({
      model: 'gemini-decision-2',
      choice: 'marketing_newsletter',
      would_skip: true,
      opus_category: 'marketing_newsletter',
      baseline_model: 'claude-opus-5-5',
      baseline_provider: 'anthropic',
      baseline_fallback_used: false,
    }));
  });

  test('live mode fails open to Opus on GD2 outage or regulatory domain', async () => {
    process.env.GATE_EMAIL_DECISION_ROUTER = 'live';
    const spyOpus = jest.spyOn(llmCall, 'dispatchWithFallback').mockResolvedValue({
      ok: true,
      json: { category: 'regulatory', confidence: 0.98, is_urgent: true, summary: 'SSA notice', extracted: {} },
    });

    const out = await classifyEmailContent({
      id: 'e-gov-1',
      from_address: 'no-reply@ssa.gov',
      subject: 'Important Information About Your Business Services Online Account',
      body_text: 'Official notice',
    });

    expect(global.fetch).not.toHaveBeenCalled();
    expect(spyOpus).toHaveBeenCalledTimes(1);
    expect(out.category).toBe('regulatory');
  });

  test('off mode makes zero router fetch or customer DB calls and preserves Opus output byte-identically', async () => {
    delete process.env.GATE_EMAIL_DECISION_ROUTER;
    const spyOpus = jest.spyOn(llmCall, 'dispatchWithFallback').mockResolvedValue({
      ok: true,
      json: { category: 'other', confidence: 0.91, is_urgent: false, summary: 'System alert', extracted: {} },
    });

    const out = await classifyEmailContent({
      id: 'e-off-1',
      from_address: 'digest@gurufocus.com',
      subject: 'Weekly Stock Picks',
      body_text: 'Market recap...',
    });

    expect(global.fetch).not.toHaveBeenCalled();
    expect(db.mock.calls.map((c) => c[0])).toEqual(['vendor_email_domains']);
    expect(spyOpus).toHaveBeenCalledTimes(1);
    expect(out).toEqual({ category: 'other', confidence: 0.91, is_urgent: false, summary: 'System alert', extracted: {} });
  });

  test('GATE_EMAIL_DECISION_ROUTER is registered in knownGateCatalog as a non-boolean mode gate', () => {
    const entry = knownGateCatalog().get('GATE_EMAIL_DECISION_ROUTER');
    expect(entry).toBeDefined();
    expect(entry.kind).toBe('mode');
    expect(entry.boolean).toBe(false);
  });

  test('active thread history escalates to Opus without calling GD2', async () => {
    process.env.GATE_EMAIL_DECISION_ROUTER = 'live';
    const spyOpus = jest.spyOn(llmCall, 'dispatchWithFallback').mockResolvedValue({
      ok: true,
      json: { category: 'customer_request', confidence: 0.96, is_urgent: false, summary: 'Reply on thread', extracted: {} },
    });
    db.mockImplementation((table) => {
      if (table === 'vendor_email_domains') return { select: jest.fn(async () => []) };
      if (table === 'customers') return { whereNull: () => ({ where: () => ({ first: async () => null }) }) };
      if (table === 'leads') return mockEmptyLeadChain(null);
      if (table === 'emails') {
        const q = {
          where: () => q,
          whereNot: () => q,
          first: async () => ({ id: 'prior-msg-1' }),
        };
        return q;
      }
      throw new Error(`unexpected table ${table}`);
    });

    const out = await classifyEmailContent({
      id: 'e-thread-2',
      gmail_thread_id: 'thr-123',
      from_address: 'spouse@gmail.com',
      subject: 'Tuesday works for us',
      body_text: 'Please come in the morning.',
    });

    expect(global.fetch).not.toHaveBeenCalled();
    expect(spyOpus).toHaveBeenCalledTimes(1);
    expect(out.category).toBe('customer_request');
  });

  test('rejects non-numeric confidence/probabilities and choice-vs-probability contradictions', () => {
    const mail = { subject: 'Cold pitch' };
    const boolConf = evaluateDecisionRouterAnswer({
      type: 'choice',
      choice: 'spam',
      confidence: true,
      probabilities: makeProbs({ spam: 0.99, other: 0.01 }),
    }, mail, () => false);
    expect(boolConf.skipOpus).toBe(false);
    expect(boolConf.reason).toBe('invalid_choice_or_confidence');

    const nullProb = evaluateDecisionRouterAnswer({
      type: 'choice',
      choice: 'spam',
      confidence: 0.99,
      probabilities: { ...makeProbs({ spam: 0.99, other: 0.01 }), lead_inquiry: null },
    }, mail, () => false);
    expect(nullProb.skipOpus).toBe(false);
    expect(nullProb.reason).toBe('invalid_prob_lead_inquiry');

    const mismatch = evaluateDecisionRouterAnswer({
      type: 'choice',
      choice: 'spam',
      confidence: 0.99,
      probabilities: makeProbs({ spam: 0, other: 1 }),
    }, mail, () => false);
    expect(mismatch.skipOpus).toBe(false);
    expect(mismatch.reason).toBe('inconsistent_choice_probability');
  });

  test('gmail-client parseMessage preserves In-Reply-To/References and triggers reply_or_forward escalation', () => {
    const parsed = parseMessage({
      id: 'g-1',
      threadId: 't-1',
      internalDate: String(Date.now()),
      labelIds: ['INBOX'],
      payload: {
        headers: [
          { name: 'From', value: 'Jane Doe <jane@example.com>' },
          { name: 'Subject', value: 'Changed subject line' },
          { name: 'In-Reply-To', value: '<orig-123@wavespestcontrol.com>' },
        ],
      },
    });
    expect(parsed.in_reply_to).toBe('<orig-123@wavespestcontrol.com>');
    expect(preEscalationReason(parsed, new Set())).toBe('reply_or_forward');
  });

  test('customer lookup queries irrigation_email_contacts and never logs sender email PII on DB errors', async () => {
    const rawClauses = [];
    db.mockImplementation((table) => {
      if (table !== 'customers') throw new Error(`unexpected table ${table}`);
      return {
        whereNull: () => ({
          where: (fn) => {
            fn({
              whereRaw: (sql) => rawClauses.push(sql),
              orWhereRaw: (sql) => rawClauses.push(sql),
            });
            return {
              first: async () => {
                const err = new Error('bind error for secret-customer@example.com');
                err.code = '08006';
                throw err;
              },
            };
          },
        }),
      };
    });
    logger.warn.mockClear();

    const res = await routeEmailWithDecision2({
      id: 'e-pii-1',
      from_address: 'secret-customer@example.com',
      subject: 'Hello',
    });
    expect(res.skipOpus).toBe(false);
    expect(res.preEscalatedReason).toBe('known_customer_email');
    expect(rawClauses.some((s) => s.includes('irrigation_email_contacts'))).toBe(true);
    const logged = logger.warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('e-pii-1');
    expect(logged).toContain('08006');
    expect(logged).not.toContain('secret-customer@example.com');
  });

  test('email_classify_router lane policy matches email_classify irreversible_external M3 risk', () => {
    expect(policyFor('email_classify_router')).toEqual(expect.objectContaining({
      side_effect_class: 'irreversible_external',
      maturity: 'M3',
      ledger: 'call',
    }));
  });

  test('rejects unexpected probability keys and normalizes rounding sum before applying spam 0.90 floor', () => {
    const mail = { subject: 'Cold pitch' };
    const extraKey = evaluateDecisionRouterAnswer({
      type: 'choice',
      choice: 'spam',
      confidence: 0.95,
      probabilities: { ...makeProbs({ spam: 0.95, other: 0.05 }), bogus: 0 },
    }, mail, () => false);
    expect(extraKey.skipOpus).toBe(false);
    expect(extraKey.reason).toBe('unexpected_prob_keys');
    expect(extraKey.malformed).toBe(true);

    // spam 0.901 + lead_inquiry 0.118 = 1.019 -> normalized spam = 0.884 < 0.90
    const unnormalized = evaluateDecisionRouterAnswer({
      type: 'choice',
      choice: 'spam',
      confidence: 0.901,
      probabilities: makeProbs({ spam: 0.901, lead_inquiry: 0.118 }),
    }, mail, () => false);
    expect(unnormalized.skipOpus).toBe(false);
    expect(unnormalized.reason).toBe('low_non_action_prob');
  });

  test('mergePreservedDigestMeta preserves has_reply_header across classification writes', () => {
    const merged = mergePreservedDigestMeta(
      JSON.stringify({ has_reply_header: true }),
      { category: 'other', confidence: 0.92 },
    );
    expect(merged.has_reply_header).toBe(true);
    expect(merged.category).toBe('other');
  });

  test('callGeminiDecision observes shared spend monitor, redacts parse errors, and router rejects malformed answers in call ledger', async () => {
    const observeSpy = jest.spyOn(spendWriteGuard, 'observeLlmDispatch').mockImplementation(() => {});
    logger.warn.mockClear();
    global.fetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => { throw new SyntaxError('Unexpected token in "secret-user@example.com"'); },
    });

    const badJson = await llmCall.callGeminiDecision({
      model: 'gemini-decision-2',
      laneId: 'email_classify_router',
      input: 'FROM: secret-user@example.com',
      questions: { category: { type: 'choice', criteria: { a: 'a', b: 'b' } } },
    });
    expect(badJson).toEqual({ ok: false, reason: 'error' });
    expect(observeSpy).toHaveBeenCalledWith(
      { provider: 'gemini', model: 'gemini-decision-2', policy: undefined },
      { laneId: 'email_classify_router' },
    );
    const logged = logger.warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).not.toContain('secret-user@example.com');

    // Malformed answer flips the call ledger via rejectCall -> metrics.failCall; valid low-confidence does not.
    metrics.failCall.mockClear();
    global.fetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        answers: { category: { type: 'choice', choice: 'spam', confidence: 0.99, probabilities: makeProbs({ spam: 0, other: 1 }) } },
        usage: { total_input_tokens: 100, total_output_tokens: 0 },
      }),
    });
    const badRes = await routeEmailWithDecision2({ id: 'e-bad-1', from_address: 'promo@cold.com', subject: 'Hello' });
    expect(badRes.skipOpus).toBe(false);
    expect(metrics.failCall).toHaveBeenCalledWith(1, 'invalid_output', { validator: true });

    metrics.failCall.mockClear();
    global.fetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        answers: {
          category: { type: 'choice', choice: 'other', confidence: 0.70, probabilities: makeProbs({ other: 0.70, lead_inquiry: 0.30 }) },
          is_urgent: { type: 'noul', answer: 'no', confidence: 0.95 },
        },
        usage: { total_input_tokens: 100, total_output_tokens: 0 },
      }),
    });
    const lowRes = await routeEmailWithDecision2({ id: 'e-low-1', from_address: 'promo@cold.com', subject: 'Hello' });
    expect(lowRes.skipOpus).toBe(false);
    expect(metrics.failCall).not.toHaveBeenCalled();
  });

  test('open lead sender starting a new thread escalates to Opus without calling GD2', async () => {
    process.env.GATE_EMAIL_DECISION_ROUTER = 'live';
    const spyOpus = jest.spyOn(llmCall, 'dispatchWithFallback').mockResolvedValue({
      ok: true,
      json: { category: 'lead_inquiry', confidence: 0.95, is_urgent: true, summary: 'Lead follow-up', extracted: {} },
    });
    db.mockImplementation((table) => {
      if (table === 'vendor_email_domains') return { select: jest.fn(async () => []) };
      if (table === 'customers') return { whereNull: () => ({ where: () => ({ first: async () => null }) }) };
      if (table === 'leads') return mockEmptyLeadChain({ id: 'lead-42' });
      throw new Error(`unexpected table ${table}`);
    });

    const out = await classifyEmailContent({
      id: 'e-lead-1',
      from_address: 'prospect@gmail.com',
      subject: 'Quick question',
      body_text: 'Still interested in termite service.',
    });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(spyOpus).toHaveBeenCalledTimes(1);
    expect(out.category).toBe('lead_inquiry');
  });

  test('urgent other notice escalates to Opus instead of short-circuiting with is_urgent=false', async () => {
    process.env.GATE_EMAIL_DECISION_ROUTER = 'live';
    const spyOpus = jest.spyOn(llmCall, 'dispatchWithFallback').mockResolvedValue({
      ok: true,
      json: { category: 'other', confidence: 0.94, is_urgent: true, summary: 'Account lockout alert', extracted: {} },
    });
    global.fetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        answers: {
          category: { type: 'choice', choice: 'other', confidence: 0.93, probabilities: makeProbs({ other: 0.93, spam: 0.04, marketing_newsletter: 0.03 }) },
          is_urgent: { type: 'noul', answer: 'yes', confidence: 0.91 },
        },
        usage: { total_input_tokens: 200, total_output_tokens: 0 },
      }),
    });

    const out = await classifyEmailContent({
      id: 'e-urgent-other',
      from_address: 'alerts@hosting-provider.com',
      subject: 'Action required on your account',
      body_text: 'Your account will be suspended tomorrow.',
    });
    expect(spyOpus).toHaveBeenCalledTimes(1);
    expect(out.is_urgent).toBe(true);
  });

  test('dispatch and callGeminiDecision reject unsupported images, documents, and audio before fetch', async () => {
    const basePayload = {
      input: 'Check email',
      questions: { q: { type: 'noul', instructions: 'yes?' } },
    };
    const rImg = await llmCall.dispatch(MODELS.ROUTES.geminiDecision, { ...basePayload, images: [{ mimeType: 'image/png', data: 'abc' }] });
    const rPdf = await llmCall.dispatch(MODELS.ROUTES.geminiDecision, { ...basePayload, documents: [{ mimeType: 'application/pdf', data: 'abc' }] });
    const rAud = await llmCall.dispatch(MODELS.ROUTES.geminiDecision, { ...basePayload, audio: [{ mimeType: 'audio/mp3', data: 'abc' }] });
    expect(rImg).toEqual({ ok: false, reason: 'gemini_decision_unsupported_media' });
    expect(rPdf).toEqual({ ok: false, reason: 'gemini_decision_unsupported_media' });
    expect(rAud).toEqual({ ok: false, reason: 'gemini_decision_unsupported_media' });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('email-sync withReplyHeaderMeta merges has_reply_header atomically via JSONB raw expression without overwriting existing classification', () => {
    db.raw = jest.fn((sql) => ({ __raw: sql }));
    expect(withReplyHeaderMeta({ in_reply_to: '', has_references: false })).toEqual({});
    const patch = withReplyHeaderMeta({ in_reply_to: '<msg-1@example.com>', has_references: false });
    expect(db.raw).toHaveBeenCalledTimes(1);
    expect(patch.extracted_data.__raw).toContain("|| '{\"has_reply_header\":true}'::jsonb");
  });
});
