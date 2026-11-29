'use strict';

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const mockStaleCallLinkageReason = jest.fn(async () => null);
jest.mock('../services/admin-estimate-persistence', () => ({
  staleCallLinkageReason: (...args) => mockStaleCallLinkageReason(...args),
}));

const {
  DEFAULT_DELAY_MINUTES,
  DEFAULT_SEND_METHOD,
  callEstimateAutoSendConfigFromEnv,
  callEstimateAutoSendEligibility,
  evaluateCallQuotePromise,
  recoverStaleCallEstimateAutoSendClaims,
  processCallEstimateAutoSendBatch,
} = require('../services/estimator-engine/call-estimate-auto-send');
const { callEstimateAutoSendLive } = require('../config/feature-gates');

function makeCallDraft(overrides = {}) {
  return {
    id: 'est-call-1',
    source: 'estimator_engine',
    status: 'draft',
    estimate_group_id: null,
    customer_id: 'cust-1',
    address: '123 Oak St, Bradenton, FL 34202',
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
    jest.clearAllMocks();
    mockStaleCallLinkageReason.mockResolvedValue(null);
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
    expect(cfg.sendMethod).toBe(DEFAULT_SEND_METHOD);
    expect(cfg.sendMethod).toBe('email');
    expect(cfg.createdAfter).toBeNull();
  });

  test('eligibility enforces green lane, no fallback measurements, ungrouped, no unresolved manualSendAttempts, shadow verdict, SERVER pricing, email-only, cutoff, and 4h grace', () => {
    const now = new Date('2026-12-01T15:00:00Z');
    const baseCfg = { createdAfter: new Date('2026-12-01T09:00:00Z'), delayMinutes: 240, sendMethod: 'email', now };

    expect(callEstimateAutoSendEligibility(makeCallDraft(), baseCfg)).toEqual({ eligible: true, reason: null });
    expect(callEstimateAutoSendEligibility(makeCallDraft(), { ...baseCfg, createdAfter: null }))
      .toEqual({ eligible: false, reason: 'created_after_cutoff_unset' });
    expect(callEstimateAutoSendEligibility(makeCallDraft({ created_at: '2026-12-01T08:00:00Z' }), baseCfg))
      .toEqual({ eligible: false, reason: 'created_before_cutoff' });
    expect(callEstimateAutoSendEligibility(makeCallDraft({ updated_at: '2026-12-01T13:30:00Z' }), baseCfg))
      .toEqual({ eligible: false, reason: 'delay_not_elapsed' });
    expect(callEstimateAutoSendEligibility(makeCallDraft({ estimate_group_id: 'grp-1' }), baseCfg))
      .toEqual({ eligible: false, reason: 'grouped_estimate_requires_review' });
    // Unresolved manualSendAttempts receipt held
    expect(callEstimateAutoSendEligibility(makeCallDraft({
      estimate_data: {
        ...makeCallDraft().estimate_data,
        manualSendAttempts: [{ startedAt: '2026-12-01T10:30:00Z', result: null }],
      },
    }), baseCfg)).toEqual({ eligible: false, reason: 'unresolved_manual_send_attempt' });
    // Yellow lane / fallback measurement held
    expect(callEstimateAutoSendEligibility(makeCallDraft({
      estimate_data: {
        services: { pest: { monthly: 39 } },
        estimatorEngine: { callLogId: 'call-1', lane: 'yellow', laneReasons: ['fallback_sqft'], autoSendShadow: { version: 2, verdict: 'would_send', reasons: [], fixes: [] } },
      },
    }), baseCfg)).toEqual({ eligible: false, reason: 'pricing_lane_not_green' });
    expect(callEstimateAutoSendEligibility(makeCallDraft({
      estimate_data: {
        services: { pest: { monthly: 39 } },
        estimatorEngine: { callLogId: 'call-1', lane: 'green', laneReasons: [], propertyFacts: { home: { source: 'fallback_default' } }, autoSendShadow: { version: 2, verdict: 'would_send', reasons: [], fixes: [] } },
      },
    }), baseCfg)).toEqual({ eligible: false, reason: 'fallback_property_measurement_requires_review' });
    // Termite / commercial / non-SERVER / authored proposal / missing email held
    expect(callEstimateAutoSendEligibility(makeCallDraft({ pricing_authority: 'CLIENT_FALLBACK' }), baseCfg))
      .toEqual({ eligible: false, reason: 'pricing_authority_not_server' });
    expect(callEstimateAutoSendEligibility(makeCallDraft({ service_interest: 'Termite WDO inspection' }), baseCfg))
      .toEqual({ eligible: false, reason: 'termite_or_commercial_hold' });
    expect(callEstimateAutoSendEligibility(makeCallDraft({ customer_email: null }), baseCfg))
      .toEqual({ eligible: false, reason: 'missing_delivery_contact' });
  });

  test('evaluateCallQuotePromise requires grounded open commitment, honors channel and floor due_at', () => {
    const now = new Date('2026-12-01T15:00:00Z');
    expect(evaluateCallQuotePromise([], now)).toEqual({ ok: false, reason: 'no_grounded_quote_promise' });
    expect(evaluateCallQuotePromise([{ status: 'kept', channel: 'email' }], now))
      .toEqual({ ok: false, reason: 'quote_promise_already_closed' });
    expect(evaluateCallQuotePromise([{ status: 'open', channel: 'sms' }], now))
      .toEqual({ ok: false, reason: 'promised_channel_not_email' });
    expect(evaluateCallQuotePromise([{ status: 'open', channel: 'email', due_type: 'floor', due_at: '2026-12-02T14:00:00Z' }], now))
      .toEqual({ ok: false, reason: 'promised_earliest_time_not_reached' });
    expect(evaluateCallQuotePromise([{ status: 'open', channel: 'email', due_type: 'floor', due_at: '2026-12-01T14:00:00Z' }], now).ok).toBe(true);
    expect(evaluateCallQuotePromise([{ status: 'open', channel: 'unknown', due_type: null, due_at: null }], now).ok).toBe(true);
  });

  test('recoverStaleCallEstimateAutoSendClaims uses atomic jsonb_set patch instead of replacing whole estimate_data', async () => {
    const now = new Date('2026-12-01T16:00:00Z');
    const staleRow = makeCallDraft({
      status: 'sending',
      estimate_data: {
        ...makeCallDraft().estimate_data,
        automation: { autoSend: { claimedAt: '2026-12-01T15:00:00Z', sendMethod: 'email' } },
      },
    });
    const rawCalls = [];
    const mockDb = Object.assign(
      jest.fn(() => {
        const chain = {
          where: jest.fn(() => chain),
          whereNull: jest.fn(() => chain),
          whereRaw: jest.fn(() => chain),
          orderBy: jest.fn(() => chain),
          limit: jest.fn(() => chain),
          select: jest.fn(async () => [staleRow]),
          update: jest.fn(() => ({ returning: jest.fn(async () => [{ ...staleRow, status: 'draft' }]) })),
        };
        return chain;
      }),
      { raw: jest.fn((sql) => { rawCalls.push(sql); return sql; }), fn: { now: () => now } },
    );

    const rec = await recoverStaleCallEstimateAutoSendClaims({ database: mockDb, now });
    expect(rec).toEqual({ recovered: 1, blocked: 0 });
    expect(rawCalls.some((sql) => String(sql).includes('jsonb_set'))).toBe(true);
  });

  test('processCallEstimateAutoSendBatch verifies current call owner, scoped competing quotes, floor defer, and post-send status safety', async () => {
    const now = new Date('2026-12-01T15:00:00Z');
    const draft = makeCallDraft();
    const makeFakeDb = ({
      laterSent = [],
      commitments = [{ id: 'c-1', status: 'open', channel: 'email', due_type: null, due_at: null }],
      callRow = { id: 'call-1', created_at: '2026-12-01T09:50:00Z', direction: 'inbound', from_phone: '+19415550199', customer_id: 'cust-1', disposition: 'estimate_send' },
      customerRow = { id: 'cust-1', email: 'homeowner@example.com' },
      throwOnPostSendMeta = false,
    } = {}) => {
      const updates = [];
      const rawWheres = [];
      let estimateSelects = 0;
      let estimateUpdates = 0;
      const dbi = Object.assign(
        jest.fn((table) => {
          const chain = {
            where: jest.fn((arg) => { if (typeof arg === 'function') arg(chain); return chain; }),
            whereNot: jest.fn(() => chain),
            whereNull: jest.fn(() => chain),
            whereNotNull: jest.fn(() => chain),
            whereRaw: jest.fn((sql, bindings) => { rawWheres.push({ table, sql, bindings }); return chain; }),
            orWhere: jest.fn(() => chain),
            orWhereRaw: jest.fn(() => chain),
            forShare: jest.fn(() => chain),
            orderBy: jest.fn(() => chain),
            limit: jest.fn(() => chain),
            select: jest.fn(async () => {
              if (table === 'estimates') {
                estimateSelects += 1;
                if (estimateSelects === 1) return []; // stale recovery
                if (estimateSelects === 2) return [draft]; // candidate scan
                return laterSent; // competing quotes check in claim tx
              }
              if (table === 'call_commitments') return commitments;
              return [];
            }),
            first: jest.fn(async () => {
              if (table === 'call_log') return callRow;
              if (table === 'customers') return customerRow;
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
        {
          raw: jest.fn((s) => s),
          fn: { now: () => now },
          transaction: jest.fn(async (fn) => fn(dbi)),
        },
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

    // Relinked call owner (call now belongs to cust-2) → blocked, never emails former owner
    sendEstimateNow.mockClear();
    const relinked = makeFakeDb({
      callRow: { id: 'call-1', created_at: '2026-12-01T09:50:00Z', customer_id: 'cust-2', disposition: 'estimate_send' },
    });
    const relinkedRes = await processCallEstimateAutoSendBatch({
      database: relinked.dbi, now,
      config: { createdAfter: new Date('2026-12-01T09:00:00Z'), delayMinutes: 240, staleClaimMinutes: 30, limit: 10, sendMethod: 'email' },
      sendEstimateNow,
    });
    expect(relinkedRes).toMatchObject({ scanned: 1, sent: 0, blocked: 1 });
    expect(sendEstimateNow).not.toHaveBeenCalled();

    // Later sent quote for a DIFFERENT property does NOT block this property's quote
    sendEstimateNow.mockClear();
    const otherProperty = makeFakeDb({
      laterSent: [{ id: 'est-other-prop', address: '999 Palm Ave, Sarasota, FL', estimate_data: { services: { pest: { monthly: 39 } }, estimatorEngine: { callLogId: 'call-99' } } }],
    });
    const otherPropRes = await processCallEstimateAutoSendBatch({
      database: otherProperty.dbi, now,
      config: { createdAfter: new Date('2026-12-01T09:00:00Z'), delayMinutes: 240, staleClaimMinutes: 30, limit: 10, sendMethod: 'email' },
      sendEstimateNow,
    });
    expect(otherPropRes).toMatchObject({ scanned: 1, sent: 1, blocked: 0 });

    // Future floor due_at defers (skipped, NOT permanently blocked)
    sendEstimateNow.mockClear();
    const deferred = makeFakeDb({
      commitments: [{ id: 'c-1', status: 'open', channel: 'email', due_type: 'floor', due_at: '2026-12-02T14:00:00Z' }],
    });
    const deferRes = await processCallEstimateAutoSendBatch({
      database: deferred.dbi, now,
      config: { createdAfter: new Date('2026-12-01T09:00:00Z'), delayMinutes: 240, staleClaimMinutes: 30, limit: 10, sendMethod: 'email' },
      sendEstimateNow,
    });
    expect(deferRes).toMatchObject({ scanned: 1, sent: 0, blocked: 0, skipped: 1 });
    expect(sendEstimateNow).not.toHaveBeenCalled();

    // Post-send metadata error NEVER rolls sent estimate back to 'draft'
    const metaErrDb = makeFakeDb({ throwOnPostSendMeta: true });
    const metaRes = await processCallEstimateAutoSendBatch({
      database: metaErrDb.dbi, now,
      config: { createdAfter: new Date('2026-12-01T09:00:00Z'), delayMinutes: 240, staleClaimMinutes: 30, limit: 10, sendMethod: 'email' },
      sendEstimateNow,
    });
    expect(metaRes).toMatchObject({ scanned: 1, sent: 1, failed: 0 });
    expect(metaErrDb.updates.some((u) => u.patch.status === 'draft')).toBe(false);
  });
});
