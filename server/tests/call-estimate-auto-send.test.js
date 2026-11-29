'use strict';

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const {
  DEFAULT_DELAY_MINUTES,
  DEFAULT_SEND_METHOD,
  callEstimateAutoSendConfigFromEnv,
  callEstimateAutoSendEligibility,
  evaluateCallQuotePromise,
  processCallEstimateAutoSendBatch,
} = require('../services/estimator-engine/call-estimate-auto-send');
const { callEstimateAutoSendLive } = require('../config/feature-gates');

function makeCallDraft(overrides = {}) {
  return {
    id: 'est-call-1',
    source: 'estimator_engine',
    status: 'draft',
    estimate_group_id: null,
    pricing_authority: 'SERVER',
    archived_at: null,
    sent_at: null,
    scheduled_at: null,
    expires_at: '2026-12-15T12:00:00Z',
    customer_email: 'homeowner@example.com',
    customer_phone: '+19415550199',
    service_interest: 'General pest control',
    created_at: '2026-12-01T10:00:00Z',
    updated_at: '2026-12-01T10:00:00Z',
    updated_at_exact: '2026-12-01 10:00:00.123456+00',
    estimate_data: {
      services: { pest: { monthly: 39 } },
      estimatorEngine: {
        callLogId: 'call-1',
        lane: 'green',
        laneReasons: [],
        propertyFacts: { home: { source: 'county_assessor' }, lot: { source: 'county_assessor' } },
        autoSendShadow: { version: 2, verdict: 'would_send', reasons: [], fixes: [] },
      },
    },
    ...overrides,
  };
}

describe('Wave 1B call-promised quote auto-send (dark switch, email-only)', () => {
  const savedEnv = {};
  const ENV_KEYS = [
    'GATE_CALL_ESTIMATE_AUTO_SEND',
    'CALL_ESTIMATE_AUTO_SEND_CREATED_AFTER',
    'CALL_ESTIMATE_AUTO_SEND_DELAY_MINUTES',
    'CALL_ESTIMATE_AUTO_SEND_METHOD',
  ];

  beforeEach(() => {
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  test('gate defaults dark with strict "true" and config locks to 4h grace + email-only', () => {
    expect(callEstimateAutoSendLive()).toBe(false);
    process.env.GATE_CALL_ESTIMATE_AUTO_SEND = '1';
    expect(callEstimateAutoSendLive()).toBe(false);
    process.env.GATE_CALL_ESTIMATE_AUTO_SEND = 'true';
    expect(callEstimateAutoSendLive()).toBe(true);

    const cfg = callEstimateAutoSendConfigFromEnv({ CALL_ESTIMATE_AUTO_SEND_METHOD: 'sms' });
    expect(cfg.delayMinutes).toBe(DEFAULT_DELAY_MINUTES);
    expect(cfg.delayMinutes).toBe(240);
    expect(cfg.sendMethod).toBe(DEFAULT_SEND_METHOD);
    expect(cfg.sendMethod).toBe('email');
    expect(cfg.createdAfter).toBeNull();
    expect(cfg.createdAfterProblem).toBe('unset');
  });

  test('eligibility enforces green lane, no fallback measurements, ungrouped, shadow verdict, SERVER pricing, email-only, cutoff, and 4h grace', () => {
    const now = new Date('2026-12-01T15:00:00Z');
    const baseCfg = {
      createdAfter: new Date('2026-12-01T09:00:00Z'),
      delayMinutes: 240,
      sendMethod: 'email',
      now,
    };

    expect(callEstimateAutoSendEligibility(makeCallDraft(), baseCfg)).toEqual({ eligible: true, reason: null });

    // Cutoff unset → fail closed
    expect(callEstimateAutoSendEligibility(makeCallDraft(), { ...baseCfg, createdAfter: null }))
      .toEqual({ eligible: false, reason: 'created_after_cutoff_unset' });
    // Before cutoff → skipped
    expect(callEstimateAutoSendEligibility(makeCallDraft({ created_at: '2026-12-01T08:00:00Z' }), baseCfg))
      .toEqual({ eligible: false, reason: 'created_before_cutoff' });
    // Inside 4-hour staff edit grace window → waiting
    expect(callEstimateAutoSendEligibility(makeCallDraft({ updated_at: '2026-12-01T13:30:00Z' }), baseCfg))
      .toEqual({ eligible: false, reason: 'delay_not_elapsed' });
    // Grouped estimates stay held for human review
    expect(callEstimateAutoSendEligibility(makeCallDraft({ estimate_group_id: 'grp-1' }), baseCfg))
      .toEqual({ eligible: false, reason: 'grouped_estimate_requires_review' });
    // Yellow / non-green pricing lane held even if shadow verdict says would_send
    expect(callEstimateAutoSendEligibility(makeCallDraft({
      estimate_data: {
        services: { pest: { monthly: 39 } },
        estimatorEngine: {
          callLogId: 'call-1',
          lane: 'yellow',
          laneReasons: ['fallback_sqft'],
          autoSendShadow: { version: 2, verdict: 'would_send', reasons: [], fixes: [] },
        },
      },
    }), baseCfg)).toEqual({ eligible: false, reason: 'pricing_lane_not_green' });
    // Fallback property measurement held
    expect(callEstimateAutoSendEligibility(makeCallDraft({
      estimate_data: {
        services: { pest: { monthly: 39 } },
        estimatorEngine: {
          callLogId: 'call-1',
          lane: 'green',
          laneReasons: [],
          propertyFacts: { home: { source: 'fallback_default' } },
          autoSendShadow: { version: 2, verdict: 'would_send', reasons: [], fixes: [] },
        },
      },
    }), baseCfg)).toEqual({ eligible: false, reason: 'fallback_property_measurement_requires_review' });
    // Non-SERVER pricing authority → blocked
    expect(callEstimateAutoSendEligibility(makeCallDraft({ pricing_authority: 'CLIENT_FALLBACK' }), baseCfg))
      .toEqual({ eligible: false, reason: 'pricing_authority_not_server' });
    // Authored commercial proposal → blocked
    expect(callEstimateAutoSendEligibility(makeCallDraft({
      estimate_data: { ...makeCallDraft().estimate_data, proposal: { title: 'HOA Bid' } },
    }), baseCfg)).toEqual({ eligible: false, reason: 'authored_proposal' });
    // Termite / WDO → held
    expect(callEstimateAutoSendEligibility(makeCallDraft({ service_interest: 'Termite WDO inspection' }), baseCfg))
      .toEqual({ eligible: false, reason: 'termite_or_commercial_hold' });
    // Missing email under email-only mode → blocked
    expect(callEstimateAutoSendEligibility(makeCallDraft({ customer_email: null }), baseCfg))
      .toEqual({ eligible: false, reason: 'missing_delivery_contact' });
  });

  test('evaluateCallQuotePromise requires active open commitment or valid V2 quote_promised without closed commitment', () => {
    expect(evaluateCallQuotePromise({ v2_extraction_status: 'invalid' }, [{ status: 'open' }]))
      .toEqual({ ok: true });
    expect(evaluateCallQuotePromise({
      v2_extraction_status: 'valid',
      ai_extraction_enriched: { service_request: { quote_promised: true } },
    }, [])).toEqual({ ok: true });
    // Closed commitment beats V2 quote_promised (never resend a kept/dismissed promise)
    expect(evaluateCallQuotePromise({
      v2_extraction_status: 'valid',
      ai_extraction_enriched: { service_request: { quote_promised: true } },
    }, [{ status: 'kept' }])).toEqual({ ok: false, reason: 'quote_promise_already_closed' });
    // Request-only call without promise is blocked
    expect(evaluateCallQuotePromise({
      v2_extraction_status: 'valid',
      ai_extraction_enriched: { service_request: { quote_promised: false } },
    }, [])).toEqual({ ok: false, reason: 'no_active_quote_promise' });
  });

  test('processCallEstimateAutoSendBatch claims with updated_at::text CAS, requires active promise, protects sent status on metadata error, and blocks competing quotes', async () => {
    const now = new Date('2026-12-01T15:00:00Z');
    const draft = makeCallDraft();
    const makeFakeDb = ({
      competingSent = null,
      commitments = [{ id: 'c-1', status: 'open' }],
      callRow = { id: 'call-1', created_at: '2026-12-01T09:50:00Z', customer_id: 'cust-1', disposition: 'estimate_send' },
      throwOnPostSendMeta = false,
    } = {}) => {
      const updates = [];
      const rawWheres = [];
      let estimateSelects = 0;
      let estimateUpdates = 0;
      const dbi = Object.assign(
        jest.fn((table) => {
          const chain = {
            where: jest.fn((arg) => {
              if (typeof arg === 'function') arg(chain);
              return chain;
            }),
            whereNot: jest.fn(() => chain),
            whereNull: jest.fn(() => chain),
            whereNotNull: jest.fn(() => chain),
            whereRaw: jest.fn((sql, bindings) => {
              rawWheres.push({ table, sql, bindings });
              return chain;
            }),
            orWhere: jest.fn(() => chain),
            orderBy: jest.fn(() => chain),
            limit: jest.fn(() => chain),
            select: jest.fn(async () => {
              if (table === 'estimates') {
                estimateSelects += 1;
                return estimateSelects === 1 ? [] : [draft];
              }
              if (table === 'call_commitments') return commitments;
              return [];
            }),
            first: jest.fn(async () => {
              if (table === 'call_log') return callRow;
              if (table === 'estimates') return competingSent;
              return null;
            }),
            update: jest.fn((patch) => {
              updates.push({ table, patch });
              if (table === 'estimates') {
                estimateUpdates += 1;
                if (throwOnPostSendMeta && estimateUpdates === 2) {
                  return { returning: jest.fn(async () => { throw new Error('post-send db hiccup'); }) };
                }
              }
              return { returning: jest.fn(async () => [{ ...draft, ...patch }]) };
            }),
          };
          return chain;
        }),
        { raw: jest.fn((s) => s), fn: { now: () => now } },
      );
      return { dbi, updates, rawWheres };
    };

    const sendEstimateNow = jest.fn(async () => ({ sent: true, sentChannels: ['email'], failedChannels: [] }));
    const clean = makeFakeDb();
    const res = await processCallEstimateAutoSendBatch({
      database: clean.dbi,
      now,
      config: { createdAfter: new Date('2026-12-01T09:00:00Z'), delayMinutes: 240, staleClaimMinutes: 30, limit: 10, sendMethod: 'email' },
      sendEstimateNow,
    });
    expect(res).toMatchObject({ scanned: 1, sent: 1, blocked: 0, failed: 0 });
    expect(clean.rawWheres.some((w) => w.sql === 'updated_at::text = ?' && w.bindings?.[0] === draft.updated_at_exact)).toBe(true);
    expect(sendEstimateNow).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'est-call-1', status: 'sending' }),
      'email',
      expect.objectContaining({ callerPreClaimed: true, autoSend: true, idempotencyKey: 'call-estimate-auto-send:est-call-1' }),
    );

    // Post-send metadata DB error NEVER rolls a sent estimate back to 'draft'
    const metaErrDb = makeFakeDb({ throwOnPostSendMeta: true });
    const metaRes = await processCallEstimateAutoSendBatch({
      database: metaErrDb.dbi,
      now,
      config: { createdAfter: new Date('2026-12-01T09:00:00Z'), delayMinutes: 240, staleClaimMinutes: 30, limit: 10, sendMethod: 'email' },
      sendEstimateNow,
    });
    expect(metaRes).toMatchObject({ scanned: 1, sent: 1, failed: 0 });
    expect(metaErrDb.updates.some((u) => u.patch.status === 'draft')).toBe(false);

    // Competing sent estimate after the call → blocked, never sends
    sendEstimateNow.mockClear();
    const dup = makeFakeDb({ competingSent: { id: 'est-already-sent' } });
    const dupRes = await processCallEstimateAutoSendBatch({
      database: dup.dbi,
      now,
      config: { createdAfter: new Date('2026-12-01T09:00:00Z'), delayMinutes: 240, staleClaimMinutes: 30, limit: 10, sendMethod: 'email' },
      sendEstimateNow,
    });
    expect(dupRes).toMatchObject({ scanned: 1, sent: 0, blocked: 1 });
    expect(sendEstimateNow).not.toHaveBeenCalled();

    // Request-only call (no open commitment and no V2 quote_promised) → blocked, never sends
    sendEstimateNow.mockClear();
    const noPromise = makeFakeDb({ commitments: [] });
    const noPromiseRes = await processCallEstimateAutoSendBatch({
      database: noPromise.dbi,
      now,
      config: { createdAfter: new Date('2026-12-01T09:00:00Z'), delayMinutes: 240, staleClaimMinutes: 30, limit: 10, sendMethod: 'email' },
      sendEstimateNow,
    });
    expect(noPromiseRes).toMatchObject({ scanned: 1, sent: 0, blocked: 1 });
    expect(sendEstimateNow).not.toHaveBeenCalled();
  });
});
