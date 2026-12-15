'use strict';
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const logger = require('../services/logger');
const {
  BUDGETS,
  DELEGATED_LLM_LANES,
  resolveBudgetSpec,
  sourceAgeDaysFrom,
  recordShadowUsage,
  observeLlmDispatch,
  observeEmailExpense,
  createRunBudget,
  withRunBudget,
  withDelegatedBudget,
  observeActiveRunBudget,
  findRecentSpendWriteBreaches,
  _test: { isTelemetryOptedOut, resetWarnCooldownForTest },
} = require('../services/spend-write-guard');
const agentContext = require('../services/agent-control/context');
const MODELS = require('../config/models');

beforeEach(() => {
  jest.clearAllMocks();
  resetWarnCooldownForTest();
});

describe('spend-write-guard (shadow-only budget tracker)', () => {
  test('resolves explicit writer/lane budgets and falls back to llm:default for unmapped llm lanes', () => {
    expect(resolveBudgetSpec('writer:email_expense')).toEqual({ maxPerDay: 40, maxPerRun: 25, maxSourceAgeDays: 14 });
    expect(resolveBudgetSpec('writer:monthly_billing')).toEqual({ maxPerDay: 75, maxPerRun: 60, maxSourceAgeDays: null });
    expect(resolveBudgetSpec('writer:payment_retry')).toEqual({ maxPerDay: 60, maxPerRun: 40, maxSourceAgeDays: null });
    expect(resolveBudgetSpec('llm:sealed_eval')).toEqual({ maxPerDay: 1500, maxPerRun: null, maxSourceAgeDays: null });
    expect(resolveBudgetSpec('llm:some_new_lane')).toEqual(BUDGETS['llm:default']);
    expect(resolveBudgetSpec('writer:unknown')).toBeNull();
  });

  test('computes source age in Eastern calendar days (DST-safe)', () => {
    expect(sourceAgeDaysFrom('2026-12-01', '2026-12-15')).toBe(14);
    expect(sourceAgeDaysFrom('2026-11-30', '2026-12-15')).toBe(15);
    expect(sourceAgeDaysFrom(new Date('2026-12-15T03:30:00Z'), '2026-12-15')).toBe(1); // 2026-12-14 22:30 ET
    expect(sourceAgeDaysFrom(null, '2026-12-15')).toBeNull();
    expect(sourceAgeDaysFrom('not-a-date', '2026-12-15')).toBeNull();
  });

  test('detects run cap, daily cap, and >14d source-age breaches in shadow mode without blocking', async () => {
    const fakeConn = {
      raw: jest.fn().mockResolvedValue({
        rows: [{ value: JSON.stringify({ day: '2026-12-15', count: 41, cap: 40, runExceeded: 1, ageExceeded: 1 }) }],
      }),
    };
    const now = new Date('2026-12-15T15:00:00Z');
    const res = await recordShadowUsage('writer:email_expense', {
      runCount: 26,
      sourceDate: '2026-03-18T12:00:00Z',
      now,
      conn: fakeConn,
    });

    expect(fakeConn.raw).toHaveBeenCalledTimes(1);
    expect(res).toMatchObject({
      allowed: true,
      shadowed: true,
      day: '2026-12-15',
      count: 41,
      cap: 40,
      dayExceeded: true,
      runExceeded: true,
      ageExceeded: true,
      breached: true,
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('[spend-write-guard] shadow_breach budget=writer:email_expense'));
  });

  test('delegates email_classify only inside reserved withDelegatedBudget scope; direct uncapped calls stay tracked', async () => {
    expect(DELEGATED_LLM_LANES.has('email_classify')).toBe(true);
    const fakeConn = { raw: jest.fn().mockResolvedValue({ rows: [{ value: JSON.stringify({ day: '2026-12-15', count: 1 }) }] }) };
    withDelegatedBudget('email_classify', () => {
      observeLlmDispatch('email_classify', null, { conn: fakeConn, now: new Date('2026-12-15T15:00:00Z') });
    });
    await new Promise((r) => setImmediate(r));
    expect(fakeConn.raw).not.toHaveBeenCalled();

    // Direct call outside reserved hourly cap (e.g. admin reclassify) IS tracked
    observeLlmDispatch('email_classify', null, { conn: fakeConn, now: new Date('2026-12-15T15:00:00Z') });
    await new Promise((r) => setImmediate(r));
    expect(fakeConn.raw).toHaveBeenCalledTimes(1);
  });

  test('respects database-free and unset LLM telemetry gate modes without writing DB', async () => {
    const prevLedger = process.env.GATE_LLM_CALL_LEDGER;
    const prevMetrics = process.env.GATE_LLM_DISPATCH_METRICS;
    const prevDb = process.env.DATABASE_URL;
    try {
      delete process.env.GATE_LLM_CALL_LEDGER;
      delete process.env.GATE_LLM_DISPATCH_METRICS;
      process.env.DATABASE_URL = 'postgres://localhost/ignored_read_only_eval';
      expect(isTelemetryOptedOut('llm:editorial_review')).toBe(true);
      const res = await recordShadowUsage('llm:editorial_review', { forceInTest: true });
      expect(res).toMatchObject({ allowed: true, shadowed: true, count: null });
      process.env.GATE_LLM_DISPATCH_METRICS = '1';
      expect(isTelemetryOptedOut('llm:editorial_review')).toBe(false);
      process.env.GATE_LLM_DISPATCH_METRICS = 'ON';
      expect(isTelemetryOptedOut('llm:editorial_review')).toBe(false);
      agentContext.withWorkload('sealed', () => {
        expect(isTelemetryOptedOut('llm:sealed_eval')).toBe(true);
      });
      agentContext.withWorkload('replay', () => {
        expect(isTelemetryOptedOut('llm:shadow_judge')).toBe(true);
      });
      agentContext.withWorkload('max_runner', () => {
        expect(isTelemetryOptedOut('llm:shadow_judge')).toBe(true);
        expect(isTelemetryOptedOut('writer:monthly_billing')).toBe(false);
      });
    } finally {
      if (prevLedger !== undefined) process.env.GATE_LLM_CALL_LEDGER = prevLedger; else delete process.env.GATE_LLM_CALL_LEDGER;
      if (prevMetrics !== undefined) process.env.GATE_LLM_DISPATCH_METRICS = prevMetrics; else delete process.env.GATE_LLM_DISPATCH_METRICS;
      if (prevDb !== undefined) process.env.DATABASE_URL = prevDb; else delete process.env.DATABASE_URL;
    }
  });

  test('isolates per-invocation run budgets (never module-level state)', async () => {
    const fakeConn = { raw: jest.fn().mockResolvedValue({ rows: [{ value: JSON.stringify({ day: '2026-12-15', count: 1 }) }] }) };
    const runA = createRunBudget('writer:payment_retry', { conn: fakeConn, now: new Date('2026-12-15T15:00:00Z') });
    const runB = createRunBudget('writer:payment_retry', { conn: fakeConn, now: new Date('2026-12-15T15:00:00Z') });
    await runA.observe();
    await runA.observe();
    await runB.observe();
    expect(runA.currentCount()).toBe(2);
    expect(runB.currentCount()).toBe(1);
  });

  test('fails open on DB error in shadow mode with 60s rate-limited warning', async () => {
    const fakeConn = { raw: jest.fn().mockRejectedValue(new Error('connection_lost')) };
    const t0 = new Date('2026-12-15T15:00:00Z');
    const r1 = await recordShadowUsage('writer:monthly_billing', { runCount: 1, now: t0, conn: fakeConn });
    const r2 = await recordShadowUsage('writer:monthly_billing', { runCount: 2, now: new Date(t0.getTime() + 10000), conn: fakeConn });
    const r3 = await recordShadowUsage('writer:monthly_billing', { runCount: 3, now: new Date(t0.getTime() + 65000), conn: fakeConn });

    expect(r1).toMatchObject({ allowed: true, shadowed: true, error: true });
    expect(r2).toMatchObject({ allowed: true, shadowed: true, error: true });
    expect(r3).toMatchObject({ allowed: true, shadowed: true, error: true });
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  test('findRecentSpendWriteBreaches reports only breached rows within today/yesterday ET window and ignores malformed/stale rows', async () => {
    const rows = [
      { key: 'spend_write_guard:writer:email_expense', value: JSON.stringify({ day: '2026-12-15', count: 45, cap: 40, runExceeded: 2, ageExceeded: 1 }) },
      { key: 'spend_write_guard:llm:shadow_judge', value: JSON.stringify({ day: '2026-12-14', count: 751, cap: 750, runExceeded: 0, ageExceeded: 0 }) },
      { key: 'spend_write_guard:writer:monthly_billing', value: JSON.stringify({ day: '2026-12-15', count: 12, cap: 75, runExceeded: 0, ageExceeded: 0 }) },
      { key: 'spend_write_guard:llm:old_lane', value: JSON.stringify({ day: '2026-12-10', count: 999, cap: 500, runExceeded: 0, ageExceeded: 0 }) },
      { key: 'spend_write_guard:llm:corrupt', value: 'not-json' },
    ];
    const chain = { where: jest.fn(() => chain), select: jest.fn().mockResolvedValue(rows) };
    const fakeDb = jest.fn(() => chain);

    const out = await findRecentSpendWriteBreaches(fakeDb, { now: new Date('2026-12-15T15:00:00Z') });
    expect(out.count).toBe(4);
    expect(out.ids).toHaveLength(4);
    expect(out.itemKeys).toEqual([
      '2026-12-15:writer:email_expense:day',
      '2026-12-15:writer:email_expense:run',
      '2026-12-15:writer:email_expense:age',
      '2026-12-14:llm:shadow_judge:day',
    ]);
    expect(out.ids[0]).toContain('day=45/40');
    expect(out.ids[1]).toContain('run_over=2');
    expect(out.ids[2]).toContain('age_over=1');
  });

  test('findRecentSpendWriteBreaches preserves yesterday breach stored in prev after midnight rollover', async () => {
    const rows = [
      {
        key: 'spend_write_guard:llm:sms-operational-actions',
        value: JSON.stringify({
          day: '2026-12-15',
          count: 3,
          cap: 750,
          runExceeded: 0,
          ageExceeded: 0,
          prev: { day: '2026-12-14', count: 801, cap: 750, runExceeded: 0, ageExceeded: 0 },
        }),
      },
    ];
    const chain = { where: jest.fn(() => chain), select: jest.fn().mockResolvedValue(rows) };
    const fakeDb = jest.fn(() => chain);

    const out = await findRecentSpendWriteBreaches(fakeDb, { now: new Date('2026-12-15T11:55:00Z') });
    expect(out.count).toBe(1);
    expect(out.itemKeys).toEqual(['2026-12-14:llm:sms-operational-actions:day']);
    expect(out.ids[0]).toContain('day=801/750');
  });

  test('withRunBudget scopes writer:email_expense per batch and triggers runExceeded past 25 writes', async () => {
    const seenBindings = [];
    const fakeConn = {
      raw: jest.fn((_sql, bindings) => {
        seenBindings.push(bindings);
        return Promise.resolve({ rows: [{ value: JSON.stringify({ day: '2026-12-15', count: seenBindings.length }) }] });
      }),
    };
    const now = new Date('2026-12-15T15:00:00Z');
    await withRunBudget('writer:email_expense', async (budget) => {
      for (let i = 0; i < 26; i += 1) {
        observeEmailExpense({ received_at: '2026-12-15T14:00:00Z' }, { conn: fakeConn, now });
      }
      await new Promise((r) => setImmediate(r));
      expect(budget.currentCount()).toBe(26);
    }, { conn: fakeConn, now });

    expect(seenBindings).toHaveLength(26);
    // Binding index 7 is runDelta (0 for writes 1..25, 1 for write 26)
    expect(seenBindings[24][7]).toBe(0);
    expect(seenBindings[25][7]).toBe(1);
  });

  test('llm/call dispatch does not record spend when rejected locally before provider request', async () => {
    const llmCall = require('../services/llm/call');
    const guard = require('../services/spend-write-guard');
    const spy = jest.spyOn(guard, 'observeLlmDispatch');
    const prevKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      const noKey = await llmCall.dispatch({ provider: 'openai', model: 'gpt-5-mini' }, { text: 'hi', laneId: 'test_lane' });
      const badPdf = await llmCall.dispatch({ provider: 'gemini', model: 'gemini-2.5-flash' }, { text: 'hi', documents: [{ data: 'x' }], laneId: 'test_lane' });
      expect(noKey).toMatchObject({ ok: false, reason: 'no_key' });
      expect(badPdf).toMatchObject({ ok: false, reason: 'unsupported_pdf_provider' });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      if (prevKey !== undefined) process.env.OPENAI_API_KEY = prevKey;
      spy.mockRestore();
    }
  });

  test('direct createDeepMessage calls observe shadow_judge via ledgerCall and resolve ambient laneId', async () => {
    const { createDeepMessage } = require('../services/llm/deep');
    const guard = require('../services/spend-write-guard');
    const spy = jest.spyOn(guard, 'observeLlmDispatch');
    const mockClient = {
      messages: {
        create: jest.fn().mockResolvedValue({
          id: 'msg_test',
          model: MODELS.DEEP,
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'ok' }],
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
      },
    };
    try {
      await createDeepMessage(mockClient, {
        laneId: 'shadow_judge',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
      }, { noFallback: true });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'anthropic', policy: 'shadow_judge' }),
        expect.objectContaining({ laneId: null }),
      );
    } finally {
      spy.mockRestore();
    }
  });

  test('voice streaming observes provider invocation at start and honors evalHarness exemption', () => {
    const { RelayConversation } = require('../services/voice-agent/relay-conversation');
    const guard = require('../services/spend-write-guard');
    const spy = jest.spyOn(guard, 'observeLlmDispatch');
    try {
      RelayConversation.prototype._observeStreamAttempt.call({ _evalHarness: false, _provider: 'anthropic', model: MODELS.VOICE });
      RelayConversation.prototype._observeStreamAttempt.call({ _evalHarness: true, _provider: 'anthropic', model: MODELS.VOICE });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'anthropic', policy: 'voice_relay' }),
        { laneId: 'voice_relay' },
      );
    } finally {
      spy.mockRestore();
    }
  });

  test('observeActiveRunBudget increments only inside active billing run scopes (no-op outside or when refused before Stripe)', async () => {
    const fakeConn = { raw: jest.fn().mockResolvedValue({ rows: [{ value: JSON.stringify({ day: '2026-12-15', count: 1 }) }] }) };
    const now = new Date('2026-12-15T15:00:00Z');
    // Outside any billing cron scope (e.g. standalone admin charge or pre-Stripe refusal never calling observe) -> false, 0 writes
    expect(observeActiveRunBudget(['writer:monthly_billing', 'writer:payment_retry'], { conn: fakeConn, now })).toBe(false);
    expect(fakeConn.raw).not.toHaveBeenCalled();

    // Inside monthly_billing scope -> increments active run budget once per actual PaymentIntent creation
    await withRunBudget('writer:monthly_billing', async (budget) => {
      expect(observeActiveRunBudget(['writer:monthly_billing', 'writer:payment_retry'], { conn: fakeConn, now })).toBe(true);
      await new Promise((r) => setImmediate(r));
      expect(budget.currentCount()).toBe(1);
    }, { conn: fakeConn, now });
    expect(fakeConn.raw).toHaveBeenCalledTimes(1);
  });

  test('sweepQuarantine wraps stale-reclass replay in a fresh writer:email_expense run budget (26 bookings breach run cap)', async () => {
    const seenBindings = [];
    const fakeConn = {
      raw: jest.fn((sql, bindings) => {
        seenBindings.push(bindings);
        return Promise.resolve({ rows: [{ value: JSON.stringify({ day: '2026-12-15', count: seenBindings.length }) }] });
      }),
    };
    const now = new Date('2026-12-15T15:00:00Z');
    const staleRows = Array.from({ length: 26 }, (_, i) => ({
      id: i + 1,
      gmail_id: `g-${i + 1}`,
      from_address: `vendor${i + 1}@example.com`,
      quarantined_at: new Date('2026-12-15T10:00:00Z'),
      classification: 'vendor_invoice',
    }));

    let executeMock;
    await jest.isolateModulesAsync(async () => {
      const makeBuilder = (table) => {
        const filters = {};
        const builder = {
          where: jest.fn((a, b) => {
            if (typeof a === 'object') Object.assign(filters, a);
            else if (typeof a === 'string') filters[a] = b;
            return builder;
          }),
          whereRaw: jest.fn(() => builder),
          whereNotNull: jest.fn(() => builder),
          whereNotIn: jest.fn(() => builder),
          andWhere: jest.fn(() => builder),
          orderBy: jest.fn(() => builder),
          limit: jest.fn(() => builder),
          select: jest.fn(async () => {
            if (table === 'emails' && filters.auto_action === 'spam_reclassifying') return staleRows;
            return [];
          }),
          first: jest.fn(async () => {
            if (table === 'blocked_email_senders') return null;
            if (table === 'emails' && filters.id) return staleRows[filters.id - 1] || null;
            return null;
          }),
          update: jest.fn(async () => 1),
        };
        return builder;
      };
      jest.doMock('../models/db', () => jest.fn((table) => makeBuilder(table)));
      jest.doMock('../services/email/gmail-client', () => ({
        ensureLabel: jest.fn(async () => 'lbl-q'),
        modifyLabels: jest.fn(async () => {}),
        getMessageLabels: jest.fn(async () => []),
      }));
      const isolatedGuard = require('../services/spend-write-guard');
      executeMock = jest.fn(async (email) => {
        isolatedGuard.observeEmailExpense(email, { conn: fakeConn, now });
        return { ok: true };
      });
      jest.doMock('../services/email/email-actions', () => ({
        executeAutoAction: executeMock,
      }));
      const { sweepQuarantine } = require('../services/email/inbox-hygiene');
      await sweepQuarantine(now);
    });

    await new Promise((r) => setImmediate(r));
    expect(executeMock).toHaveBeenCalledTimes(26);
    expect(seenBindings).toHaveLength(26);
    expect(seenBindings[24][7]).toBe(0);
    expect(seenBindings[25][7]).toBe(1);
  });
});
