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
  callExtractionBlocksSend,
  evaluateCallQuotePromise,
  acquireEstimateSendScopeLocks,
  recoverStaleCallEstimateAutoSendClaims,
  processCallEstimateAutoSendBatch,
} = require('../services/estimator-engine/call-estimate-auto-send');
const { callEstimateAutoSendLive } = require('../config/feature-gates');

const GROUNDED_EVIDENCE = [{ quote: 'I will email your written estimate over shortly.', speaker: 'agent' }];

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

  test('gate defaults dark with strict "true" and config locks email-only and clamps delay >= 30 min', () => {
    expect(callEstimateAutoSendLive()).toBe(false);
    process.env.GATE_CALL_ESTIMATE_AUTO_SEND = '1';
    expect(callEstimateAutoSendLive()).toBe(false);
    process.env.GATE_CALL_ESTIMATE_AUTO_SEND = 'true';
    expect(callEstimateAutoSendLive()).toBe(true);

    const cfg = callEstimateAutoSendConfigFromEnv({
      CALL_ESTIMATE_AUTO_SEND_METHOD: 'sms',
      CALL_ESTIMATE_AUTO_SEND_DELAY_MINUTES: '1',
    });
    expect(cfg.delayMinutes).toBe(DEFAULT_DELAY_MINUTES);
    expect(cfg.delayMinutes).toBe(30);
    expect(cfg.sendMethod).toBe(DEFAULT_SEND_METHOD);
    expect(cfg.createdAfter).toBeNull();
  });

  test('eligibility enforces green lane, no fallback measurements, ungrouped, no unresolved manualSendAttempts, shadow verdict, SERVER pricing, email-only, cutoff, and 30m floor', () => {
    const now = new Date('2026-12-01T15:00:00Z');
    const baseCfg = { createdAfter: new Date('2026-12-01T09:00:00Z'), delayMinutes: 240, sendMethod: 'email', now };
    const thirtyMinCfg = { createdAfter: new Date('2026-12-01T09:00:00Z'), delayMinutes: 30, sendMethod: 'email', now };

    expect(callEstimateAutoSendEligibility(makeCallDraft({ updated_at: '2026-12-01T14:29:00Z' }), thirtyMinCfg)).toEqual({ eligible: true, reason: null });
    expect(callEstimateAutoSendEligibility(makeCallDraft({ updated_at: '2026-12-01T14:31:00Z' }), thirtyMinCfg)).toEqual({ eligible: false, reason: 'delay_not_elapsed' });

    expect(callEstimateAutoSendEligibility(makeCallDraft(), baseCfg)).toEqual({ eligible: true, reason: null });
    expect(callEstimateAutoSendEligibility(makeCallDraft(), { ...baseCfg, createdAfter: null }))
      .toEqual({ eligible: false, reason: 'created_after_cutoff_unset' });
    expect(callEstimateAutoSendEligibility(makeCallDraft({ created_at: '2026-12-01T08:00:00Z' }), baseCfg))
      .toEqual({ eligible: false, reason: 'created_before_cutoff' });
    expect(callEstimateAutoSendEligibility(makeCallDraft({ updated_at: '2026-12-01T13:30:00Z' }), baseCfg))
      .toEqual({ eligible: false, reason: 'delay_not_elapsed' });
    expect(callEstimateAutoSendEligibility(makeCallDraft({ estimate_group_id: 'grp-1' }), baseCfg))
      .toEqual({ eligible: false, reason: 'grouped_estimate_requires_review' });
    expect(callEstimateAutoSendEligibility(makeCallDraft({
      estimate_data: {
        ...makeCallDraft().estimate_data,
        manualSendAttempts: [{ startedAt: '2026-12-01T10:30:00Z', result: null }],
      },
    }), baseCfg)).toEqual({ eligible: false, reason: 'unresolved_manual_send_attempt' });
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
    expect(callEstimateAutoSendEligibility(makeCallDraft({ service_interest: 'Termite WDO inspection' }), baseCfg))
      .toEqual({ eligible: false, reason: 'termite_or_commercial_hold' });
    expect(callEstimateAutoSendEligibility(makeCallDraft({ customer_email: null }), baseCfg))
      .toEqual({ eligible: false, reason: 'missing_delivery_contact' });
  });

  test('evaluateCallQuotePromise requires grounded open evidence, no human_state override, email-compatible channel, and elapsed floor', () => {
    const now = new Date('2026-12-01T15:00:00Z');
    expect(evaluateCallQuotePromise([], now)).toEqual({ ok: false, reason: 'no_grounded_quote_promise' });
    expect(evaluateCallQuotePromise([{ status: 'kept', channel: 'email', evidence: GROUNDED_EVIDENCE }], now))
      .toEqual({ ok: false, reason: 'quote_promise_already_closed' });
    // Staff-created office reminder with empty evidence does not authorize auto-send
    expect(evaluateCallQuotePromise([{ status: 'open', channel: 'email', evidence: [], human_state: null }], now))
      .toEqual({ ok: false, reason: 'quote_promise_missing_grounded_evidence' });
    expect(evaluateCallQuotePromise([{ status: 'open', channel: 'email', evidence: GROUNDED_EVIDENCE, human_state: 'snoozed' }], now))
      .toEqual({ ok: false, reason: 'quote_promise_missing_grounded_evidence' });
    expect(evaluateCallQuotePromise([{ status: 'open', channel: 'sms', evidence: GROUNDED_EVIDENCE }], now))
      .toEqual({ ok: false, reason: 'promised_channel_not_email' });
    expect(evaluateCallQuotePromise([{ status: 'open', channel: 'email', due_type: 'floor', due_at: '2026-12-02T14:00:00Z', evidence: GROUNDED_EVIDENCE }], now))
      .toEqual({ ok: false, reason: 'promised_earliest_time_not_reached' });
    expect(evaluateCallQuotePromise([{ status: 'open', channel: 'email', due_type: 'floor', due_at: '2026-12-01T14:00:00Z', evidence: GROUNDED_EVIDENCE }], now).ok).toBe(true);
  });

  test('recoverStaleCallEstimateAutoSendClaims blocks uncertain stale claims atomically instead of auto-resending', async () => {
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
    expect(rec).toEqual({ recovered: 0, blocked: 1 });
    expect(rawCalls.some((sql) => String(sql).includes('jsonb_set'))).toBe(true);
  });

  test('processCallEstimateAutoSendBatch requires positive recipient match, defers reprocessing, skips competing in-progress sends, and paginates past deferred drafts', async () => {
    const now = new Date('2026-12-01T15:00:00Z');
    const draft = makeCallDraft();
    const makeFakeDb = ({
      competingRows = [],
      commitments = [{ id: 'c-1', status: 'open', channel: 'email', due_type: null, due_at: null, human_state: null, evidence: GROUNDED_EVIDENCE }],
      callRow = { id: 'call-1', created_at: '2026-12-01T09:50:00Z', direction: 'inbound', from_phone: '+19415550199', customer_id: 'cust-1', disposition: 'estimate_send' },
      customerRow = { id: 'cust-1', email: 'homeowner@example.com' },
      pages = [[draft]],
      throwOnPostSendMeta = false,
    } = {}) => {
      const updates = [];
      let pageIdx = 0;
      let staleDone = false;
      let estimateUpdates = 0;
      const dbi = Object.assign(
        jest.fn((table) => {
          let isCompetingQuery = false;
          const chain = {
            where: jest.fn((arg) => { if (typeof arg === 'function') arg(chain); return chain; }),
            whereNot: jest.fn(() => { isCompetingQuery = true; return chain; }),
            whereNull: jest.fn(() => chain),
            whereNotNull: jest.fn(() => chain),
            whereIn: jest.fn(() => chain),
            whereRaw: jest.fn(() => chain),
            orWhere: jest.fn((arg) => { if (typeof arg === 'function') arg(chain); return chain; }),
            orWhereRaw: jest.fn(() => chain),
            forShare: jest.fn(() => chain),
            orderBy: jest.fn(() => chain),
            limit: jest.fn(() => chain),
            select: jest.fn(async () => {
              if (table === 'estimates') {
                if (isCompetingQuery) return competingRows;
                if (!staleDone) { staleDone = true; return []; }
                const out = pages[pageIdx] || [];
                pageIdx += 1;
                return out;
              }
              if (table === 'call_commitments' || table === 'call_commitments as cc') return commitments;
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
        { raw: jest.fn((s) => s), fn: { now: () => now }, transaction: jest.fn(async (fn) => fn(dbi)) },
      );
      return { dbi, updates };
    };

    const sendEstimateNow = jest.fn(async () => ({ sent: true, sentChannels: ['email'], failedChannels: [] }));

    // Cleared customer email (null) fails closed — never sends to stale draft address
    const clearedEmail = makeFakeDb({ customerRow: { id: 'cust-1', email: null } });
    const clearedRes = await processCallEstimateAutoSendBatch({
      database: clearedEmail.dbi, now,
      config: { createdAfter: new Date('2026-12-01T09:00:00Z'), delayMinutes: 240, staleClaimMinutes: 30, limit: 10, sendMethod: 'email' },
      sendEstimateNow,
    });
    expect(clearedRes).toMatchObject({ scanned: 1, sent: 0, blocked: 1 });
    expect(sendEstimateNow).not.toHaveBeenCalled();

    // Unlinked call with no customer and no lead fails closed (positive recipient match required)
    const unlinkedNoLead = makeFakeDb({
      pages: [[makeCallDraft({ customer_id: null })]],
      callRow: { id: 'call-1', created_at: '2026-12-01T09:50:00Z', customer_id: null, metadata: {}, disposition: 'estimate_send' },
    });
    const unlinkedRes = await processCallEstimateAutoSendBatch({
      database: unlinkedNoLead.dbi, now,
      config: { createdAfter: new Date('2026-12-01T09:00:00Z'), delayMinutes: 240, staleClaimMinutes: 30, limit: 10, sendMethod: 'email' },
      sendEstimateNow,
    });
    expect(unlinkedRes).toMatchObject({ scanned: 1, sent: 0, blocked: 1 });

    // call_reprocessing_before_delivery defers (skipped, NOT permanently blocked) so next batch retries
    mockStaleCallLinkageReason.mockResolvedValueOnce('call_reprocessing_before_delivery');
    const reprocDb = makeFakeDb();
    const reprocRes = await processCallEstimateAutoSendBatch({
      database: reprocDb.dbi, now,
      config: { createdAfter: new Date('2026-12-01T09:00:00Z'), delayMinutes: 240, staleClaimMinutes: 30, limit: 10, sendMethod: 'email' },
      sendEstimateNow,
    });
    expect(reprocRes).toMatchObject({ scanned: 1, sent: 0, blocked: 0, skipped: 1 });

    // Schema-failed V2 extraction with recorded do_not_contact_request still vetoes delivery
    const dncSchemaFail = makeFakeDb({
      callRow: {
        id: 'call-1',
        created_at: '2026-12-01T09:50:00Z',
        customer_id: 'cust-1',
        disposition: 'estimate_send',
        v2_extraction_status: 'schema_failed',
        ai_extraction_enriched: { consent: { do_not_contact_request: true } },
      },
    });
    const dncRes = await processCallEstimateAutoSendBatch({
      database: dncSchemaFail.dbi, now,
      config: { createdAfter: new Date('2026-12-01T09:00:00Z'), delayMinutes: 240, staleClaimMinutes: 30, limit: 10, sendMethod: 'email' },
      sendEstimateNow,
    });
    expect(dncRes).toMatchObject({ scanned: 1, sent: 0, blocked: 1 });

    // Clean pass succeeds and protects sent status on metadata DB failure
    const metaErrDb = makeFakeDb({ throwOnPostSendMeta: true });
    const metaRes = await processCallEstimateAutoSendBatch({
      database: metaErrDb.dbi, now,
      config: { createdAfter: new Date('2026-12-01T09:00:00Z'), delayMinutes: 240, staleClaimMinutes: 30, limit: 10, sendMethod: 'email' },
      sendEstimateNow,
    });
    expect(metaRes).toMatchObject({ scanned: 1, sent: 1, failed: 0 });
    expect(metaErrDb.updates.some((u) => u.patch.status === 'draft')).toBe(false);
  });

  test('acquireEstimateSendScopeLocks acquires shared advisory locks in sorted canonical key order', async () => {
    const acquired = [];
    const trx = {
      raw: jest.fn(async (_sql, bindings) => { acquired.push(bindings); }),
    };
    const keys = await acquireEstimateSendScopeLocks(trx, {
      customer_id: 'cust-9',
      estimate_data: { lead_id: 'lead-7', estimatorEngine: { callLogId: 'call-3' } },
    });
    expect(keys).toEqual(['call:call-3', 'cust:cust-9', 'lead:lead-7']);
    expect(acquired).toEqual([
      ['estimate_send_scope', 'call:call-3'],
      ['estimate_send_scope', 'cust:cust-9'],
      ['estimate_send_scope', 'lead:lead-7'],
    ]);
  });

  test('callExtractionBlocksSend blocks voicemail-origin drafts so spoken addresses never auto-email (owner 2026-12-06)', () => {
    const cleanCall = {
      answered_by: 'human',
      call_outcome: 'completed',
      disposition: 'estimate_send',
      ai_extraction: { is_voicemail: false },
      ai_extraction_enriched: { meta: { is_voicemail: false } },
    };
    expect(callExtractionBlocksSend(cleanCall)).toBeNull();
    expect(callExtractionBlocksSend({ ...cleanCall, answered_by: 'voicemail' })).toBe('voicemail_spoken_address_manual_review');
    expect(callExtractionBlocksSend({ ...cleanCall, call_outcome: 'voicemail' })).toBe('voicemail_spoken_address_manual_review');
    expect(callExtractionBlocksSend({ ...cleanCall, ai_extraction: { is_voicemail: true } })).toBe('voicemail_spoken_address_manual_review');
    expect(callExtractionBlocksSend({ ...cleanCall, ai_extraction_enriched: { meta: { is_voicemail: true } } })).toBe('voicemail_spoken_address_manual_review');
    // Answered conference call that timed out to hold-voicemail is NOT a pure voicemail
    expect(callExtractionBlocksSend({
      ...cleanCall,
      answered_by: 'voicemail',
      call_outcome: 'voicemail',
      metadata: { conference_path: { hold: { voicemail_at: '2026-12-06T15:00:00Z' } } },
    })).toBeNull();
  });
});
