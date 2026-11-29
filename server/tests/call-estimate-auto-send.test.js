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
  processCallEstimateAutoSendBatch,
} = require('../services/estimator-engine/call-estimate-auto-send');
const { callEstimateAutoSendLive } = require('../config/feature-gates');

function makeCallDraft(overrides = {}) {
  return {
    id: 'est-call-1',
    source: 'estimator_engine',
    status: 'draft',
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
    estimate_data: {
      services: { pest: { monthly: 39 } },
      estimatorEngine: {
        callLogId: 'call-1',
        autoSendShadow: { version: 1, verdict: 'would_send', reasons: [], fixes: [] },
      },
    },
    ...overrides,
  };
}

describe('Wave 1B call-promised quote auto-send (dark switch)', () => {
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

  test('gate defaults dark and requires strict "true", and config defaults to 4h grace + email-only', () => {
    expect(callEstimateAutoSendLive()).toBe(false);
    process.env.GATE_CALL_ESTIMATE_AUTO_SEND = '1';
    expect(callEstimateAutoSendLive()).toBe(false);
    process.env.GATE_CALL_ESTIMATE_AUTO_SEND = 'true';
    expect(callEstimateAutoSendLive()).toBe(true);

    const cfg = callEstimateAutoSendConfigFromEnv({});
    expect(cfg.delayMinutes).toBe(DEFAULT_DELAY_MINUTES);
    expect(cfg.delayMinutes).toBe(240);
    expect(cfg.sendMethod).toBe(DEFAULT_SEND_METHOD);
    expect(cfg.createdAfter).toBeNull();
    expect(cfg.createdAfterProblem).toBe('unset');
  });

  test('eligibility enforces shadow verdict, SERVER pricing, no proposal/termite/commercial, strict cutoff, and 4h edit grace window', () => {
    const now = new Date('2026-12-01T15:00:00Z'); // 5 hours after created_at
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
    // Shadow hold → blocked
    expect(callEstimateAutoSendEligibility(makeCallDraft({
      estimate_data: {
        estimatorEngine: {
          callLogId: 'call-1',
          autoSendShadow: { version: 1, verdict: 'would_hold', reasons: ['home_size_not_found'], fixes: [] },
        },
      },
    }), baseCfg)).toEqual({ eligible: false, reason: 'shadow_verdict_not_would_send' });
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

  test('processCallEstimateAutoSendBatch claims and sends eligible draft, and blocks when a competing estimate was already sent after the call', async () => {
    const now = new Date('2026-12-01T15:00:00Z');
    const draft = makeCallDraft();
    const makeFakeDb = ({ competingSent = null, callRow = { id: 'call-1', created_at: '2026-12-01T09:50:00Z', customer_id: 'cust-1', disposition: 'estimate_send' } } = {}) => {
      const updates = [];
      let estimateSelects = 0;
      const dbi = Object.assign(
        jest.fn((table) => {
          const chain = {
            where: jest.fn(() => chain),
            whereNot: jest.fn(() => chain),
            whereNull: jest.fn(() => chain),
            whereNotNull: jest.fn(() => chain),
            whereRaw: jest.fn(() => chain),
            orWhere: jest.fn(() => chain),
            orderBy: jest.fn(() => chain),
            limit: jest.fn(() => chain),
            select: jest.fn(async () => {
              if (table === 'estimates') {
                estimateSelects += 1;
                // Call 1 = stale recovery (empty); Call 2 = candidate scan ([draft])
                return estimateSelects === 1 ? [] : [draft];
              }
              return [];
            }),
            first: jest.fn(async () => {
              if (table === 'call_log') return callRow;
              if (table === 'estimates') return competingSent;
              return null;
            }),
            update: jest.fn((patch) => {
              updates.push({ table, patch });
              return { returning: jest.fn(async () => [{ ...draft, ...patch }]) };
            }),
          };
          return chain;
        }),
        { raw: jest.fn((s) => s), fn: { now: () => now } },
      );
      return { dbi, updates };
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
    expect(sendEstimateNow).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'est-call-1', status: 'sending' }),
      'email',
      expect.objectContaining({ callerPreClaimed: true, autoSend: true, idempotencyKey: 'call-estimate-auto-send:est-call-1' }),
    );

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
  });
});
