'use strict';

// These run without a texts table: the hold for a person (sms-draft-guardrails.test.js covers it) is off here.
process.env.AGENT_REVIEW_LLM_DRAFTS = 'false';

const ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'GATE_SMS_REAL_ANSWERS',
  'SHADOW_DRAFT_VERIFY',
  'SHADOW_FEWSHOT',
  'SHADOW_VOICE_PROFILE',
];

describe('live-webhook gratitude drafter boundary', () => {
  let priorEnv;

  beforeEach(() => {
    priorEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    delete process.env.ANTHROPIC_API_KEY;
    process.env.SHADOW_DRAFT_VERIFY = 'true';
    process.env.SHADOW_FEWSHOT = 'false';
    process.env.SHADOW_VOICE_PROFILE = 'false';
    jest.resetModules();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (priorEnv[key] === undefined) delete process.env[key];
      else process.env[key] = priorEnv[key];
    }
    jest.resetModules();
  });

  async function runDraft(draftPayload, overrides = {}) {
    const { deliveryMode = 'auto_send', contextExtra = {}, ...requestOverrides } = overrides;
    const insertedRows = [];
    const mockDb = jest.fn((table) => {
      if (table !== 'message_drafts') throw new Error(`unexpected table: ${table}`);
      return {
        insert: jest.fn((row) => {
          insertedRows.push(row);
          return { returning: jest.fn(async () => [{ id: 'draft-gratitude-1' }]) };
        }),
      };
    });
    const providerCreate = jest.fn(() => {
      throw new Error('provider client must not be called directly');
    });
    const Anthropic = jest.fn(() => ({ messages: { create: providerCreate } }));
    const dispatchWithFallback = jest.fn(async (policy) => (
      policy?.name === 'smsVerifier'
        ? { ok: true, text: JSON.stringify({ supported: true, violations: [] }), model: policy.primary.model, servedModel: policy.primary.model }
        : { ok: true, text: JSON.stringify(draftPayload), model: 'fixture-model' }
    ));
    const createDeepMessage = jest.fn(async () => ({
      content: [{ type: 'text', text: JSON.stringify({ supported: true, violations: [] }) }],
    }));
    const maybeAutoSend = jest.fn(async () => ({ sent: true }));
    const publishSuggestion = jest.fn(async () => 'decision-should-not-exist');
    const supersedeStaleSuggestions = jest.fn(async () => 1);
    const resolveDeliveryMode = jest.fn(async () => deliveryMode);
    const autoSendActionsSafe = jest.fn((actions) => (
      Array.isArray(actions) && actions.every((action) => action?.type === 'none')
    ));

    jest.doMock('../models/db', () => mockDb);
    jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
    jest.doMock('../services/context-aggregator', () => ({
      getContextForCustomer: jest.fn(async () => ({
        summary: 'Synthetic account context',
        flags: [],
        smsHistory: [],
        customer: { billingLane: null },
        billing: { outstandingBalance: 0, recentPayments: [] },
        ...contextExtra,
      })),
      getFullCustomerContext: jest.fn(() => {
        throw new Error('phone lookup must not run for a matched webhook customer');
      }),
      authorizedDuesCents: jest.fn(() => []),
      // the VISIT STATUS & OPEN LOOPS renderer redacts through this and fails
      // closed (drops the line) without it
      redactAccessCodes: (text) => String(text || ''),
    }));
    jest.doMock('../services/llm/call', () => ({ dispatchWithFallback }));
    jest.doMock('../services/llm/deep', () => ({ createDeepMessage }));
    jest.doMock('@anthropic-ai/sdk', () => Anthropic);
    jest.doMock('../services/sms-auto-send', () => ({
      autoSendActionsSafe,
      maybeAutoSend,
    }));
    jest.doMock('../services/sms-suggest-mode', () => ({
      AUTO_SEND_MODE: 'auto_send',
      SUGGESTED_STATUS: 'suggested',
      resolveDeliveryMode,
      publishSuggestion,
      supersedeStaleSuggestions,
      hasRedactionPlaceholder: jest.fn(() => false),
      hasPriceQuote: jest.fn(() => false),
    }));
    jest.doMock('../services/comms-lint', () => ({
      lintComms: jest.fn(() => ({ pass: true, failures: [] })),
      toFlags: jest.fn(() => []),
    }));

    const { draftShadowReply } = require('../services/sms-shadow-drafter');
    const { GRATITUDE_INTENT, GRATITUDE_POLICY_VERSION } = require('../services/sms-gratitude');
    const id = await draftShadowReply({
      inboundMessage: 'Thanks!',
      fromPhone: '+15550000001',
      customer: { id: 'customer-fixture-1', first_name: 'Casey' },
      smsLogId: 'sms-fixture-1',
      intent: { intent: 'general_customer_sms_needs_review', confidence: 0.4 },
      source: 'live_webhook',
      hasMedia: false,
      ...requestOverrides,
    });

    return {
      id,
      insertedRows,
      GRATITUDE_INTENT,
      GRATITUDE_POLICY_VERSION,
      dispatchWithFallback,
      createDeepMessage,
      providerCreate,
      maybeAutoSend,
      publishSuggestion,
      supersedeStaleSuggestions,
      resolveDeliveryMode,
    };
  }

  function expectNoWebhookDelivery(result) {
    expect(result.maybeAutoSend).not.toHaveBeenCalled();
    expect(result.publishSuggestion).not.toHaveBeenCalled();
    expect(result.supersedeStaleSuggestions).not.toHaveBeenCalled();
    expect(result.providerCreate).not.toHaveBeenCalled();
  }

  test('persists a verified live-webhook gratitude reply as provenance-stamped shadow only', async () => {
    const result = await runDraft({
      reply: 'Our pleasure, Casey!',
      intended_actions: [{ type: 'none' }],
      missing_info: null,
    });

    expect(result.id).toBe('draft-gratitude-1');
    expect(result.resolveDeliveryMode).toHaveBeenCalledWith(expect.objectContaining({
      intent: result.GRATITUDE_INTENT,
      reply: 'Our pleasure, Casey!',
    }));
    expect(result.dispatchWithFallback).toHaveBeenCalledTimes(2);
    expect(result.dispatchWithFallback.mock.calls.filter(([p]) => p?.name === 'smsVerifier')).toHaveLength(1);
    expect(result.createDeepMessage).not.toHaveBeenCalled();
    expect(result.insertedRows).toHaveLength(1);

    const stored = result.insertedRows[0];
    expect(stored).toMatchObject({
      sms_log_id: 'sms-fixture-1',
      customer_id: 'customer-fixture-1',
      inbound_message: 'Thanks!',
      draft_response: 'Our pleasure, Casey!',
      intent: result.GRATITUDE_INTENT,
      intent_confidence: 1,
      status: 'shadow',
      model: 'fixture-model',
      prompt_version: 'house_voice_v11',
    });
    expect(JSON.parse(stored.intended_actions)).toEqual({
      actions: [{ type: 'none' }],
      draft_kind: 'ANSWER',
      missing_info: null,
      verify: { passes: 1, converged: true },
      voice_profile_version: null,
      // Codex P2 (open-times send-time recheck): always stamped, null when
      // this draft never fetched/quoted an OPEN TIMES section — a gratitude
      // reply never does.
      open_times_snapshot: null,
      gratitude: {
        source: 'live_webhook',
        policy_version: result.GRATITUDE_POLICY_VERSION,
        actions_verified_safe: true,
        verifier_enabled: true,
      },
    });
    expectNoWebhookDelivery(result);
  });

  test('records unknown raw actions as unsafe even after sanitizing them away, and never delivers', async () => {
    const result = await runDraft({
      reply: 'Our pleasure, Casey!',
      intended_actions: [{ type: 'cancel_service' }],
      missing_info: null,
    });

    const metadata = JSON.parse(result.insertedRows[0].intended_actions);
    expect(metadata.actions).toEqual([]);
    expect(metadata.verify).toEqual({ passes: 1, converged: true });
    expect(metadata.gratitude).toEqual({
      source: 'live_webhook',
      policy_version: result.GRATITUDE_POLICY_VERSION,
      actions_verified_safe: false,
      verifier_enabled: true,
    });
    expectNoWebhookDelivery(result);
  });

  test('persists a no-reply gratitude draft as shadow without verification or delivery', async () => {
    const result = await runDraft({
      reply: '',
      intended_actions: [{ type: 'none', note: 'no reply warranted' }],
      missing_info: null,
    });

    expect(result.insertedRows[0]).toMatchObject({
      draft_response: '',
      intent: result.GRATITUDE_INTENT,
      status: 'shadow',
    });
    const metadata = JSON.parse(result.insertedRows[0].intended_actions);
    expect(metadata.verify).toEqual({ passes: 1, converged: true });
    expect(metadata.gratitude.actions_verified_safe).toBe(true);
    expect(result.createDeepMessage).not.toHaveBeenCalled();
    expectNoWebhookDelivery(result);
  });

  // PR #5499: gate-on, a "thanks" while something is still owed must be answered,
  // which the fixed gratitude reply cannot do — it leaves the gratitude lane.
  test('gate on + an open loop: the thanks takes the operational path under its classified intent', async () => {
    process.env.GATE_SMS_REAL_ANSWERS = 'true';
    const visitLoops = { lateAlert: null, pastWindow: null, weOwe: [{ id: 'cc-1', kind: 'callback', description: 'Call back about the quote' }], customerWaiting: [] };
    const result = await runDraft({
      reply: 'Glad to help, Casey. We still owe you that callback about the quote.',
      intended_actions: [{ type: 'none' }],
      missing_info: null,
    }, { deliveryMode: 'suggest', contextExtra: { visitLoops } });
    const stored = result.insertedRows[0];
    expect(stored.intent).toBe('general_customer_sms_needs_review');
    expect(JSON.parse(stored.intended_actions)).not.toHaveProperty('gratitude');
    // routed to a person whatever the classified intent's rung, carrying the commitment it was grounded on
    expect(result.resolveDeliveryMode).toHaveBeenCalledWith(expect.objectContaining({ intent: 'general_customer_sms_needs_review', requireReview: true }));
    expect(result.publishSuggestion).toHaveBeenCalledWith(expect.objectContaining({ visitLoopCommitmentIds: ['cc-1'] }));
    // the context is reloaded WITH live ETA, so a status line has its snapshot evidence
    const { getContextForCustomer } = require('../services/context-aggregator');
    expect(getContextForCustomer.mock.calls.map((c) => c[1].includeLiveEta)).toEqual([false, true]);
  });

  test('gate on + an open loop + an empty model reply: an ABSTAIN (a person handles it), recorded as one, never published or sent', async () => {
    process.env.GATE_SMS_REAL_ANSWERS = 'true';
    const visitLoops = { lateAlert: null, pastWindow: null, weOwe: [{ id: 'cc-1', kind: 'callback', description: 'Call back about the quote' }], customerWaiting: [] };
    const result = await runDraft({
      reply: '',
      intended_actions: [{ type: 'none', note: 'no reply warranted' }],
      missing_info: null,
    }, { deliveryMode: 'suggest', contextExtra: { visitLoops } });
    // owner 2026-11-25: an open loop no longer forces a reply; the empty draft is an ABSTAIN and is not revised
    expect(result.dispatchWithFallback.mock.calls.length).toBe(1);
    expect(result.insertedRows[0].draft_response).toBe('');
    expect(JSON.parse(result.insertedRows[0].intended_actions).draft_kind).toBe('ABSTAIN');
    // routing is told there is no deliverable text (the real routing rule turns that into shadow; this harness mocks it)
    expect(result.resolveDeliveryMode).toHaveBeenCalledWith(expect.objectContaining({ reply: '' }));
  });

  test('gate on + nothing that must be answered (a tracking gap only): still a gratitude candidate', async () => {
    process.env.GATE_SMS_REAL_ANSWERS = 'true';
    const visitLoops = { lateAlert: { type: 'tech_late', missingTracking: true }, pastWindow: null, weOwe: [], customerWaiting: [] };
    const result = await runDraft({
      reply: 'Our pleasure, Casey!',
      intended_actions: [{ type: 'none' }],
      missing_info: null,
    }, { contextExtra: { visitLoops } });
    const stored = result.insertedRows[0];
    expect(stored.intent).toBe(result.GRATITUDE_INTENT);
    expect(JSON.parse(stored.intended_actions)).toHaveProperty('gratitude');
    expectNoWebhookDelivery(result);
  });

  test('a late Mac draft of a thanks takes the gratitude path but is stamped mac_late, which the send sweep refuses', async () => {
    const result = await runDraft({
      reply: 'Our pleasure, Casey!',
      intended_actions: [{ type: 'none' }],
      missing_info: null,
    }, { source: 'mac_late' });

    const stored = result.insertedRows[0];
    expect(stored.intent).toBe(result.GRATITUDE_INTENT);
    expect(JSON.parse(stored.intended_actions).gratitude).toEqual({
      source: 'mac_late',
      policy_version: result.GRATITUDE_POLICY_VERSION,
      actions_verified_safe: true,
      verifier_enabled: true,
    });
    expectNoWebhookDelivery(result);
    // The send sweep's provenance rule: only a live-webhook gratitude draft may ever be sent.
    const { validateGratitudeDraftContract } = jest.requireActual('../services/sms-gratitude-context');
    const reason = validateGratitudeDraftContract({ ...stored, intended_actions: stored.intended_actions }, {
      expectedReply: 'Our pleasure, Casey!',
      expectedPromptVersion: stored.prompt_version,
    });
    expect(reason).toBe('invalid_gratitude_provenance');
  });

  test.each([
    ['a non-live source', { source: 'historical_replay' }],
    ['an inbound attachment', { hasMedia: true }],
  ])('%s cannot receive live gratitude provenance', async (_label, boundary) => {
    const result = await runDraft({
      reply: 'A regular draft.',
      intended_actions: [{ type: 'none' }],
      missing_info: null,
    }, { ...boundary, deliveryMode: 'shadow' });

    const stored = result.insertedRows[0];
    expect(stored.intent).toBe('general_customer_sms_needs_review');
    expect(JSON.parse(stored.intended_actions)).not.toHaveProperty('gratitude');
    expectNoWebhookDelivery(result);
  });
});
