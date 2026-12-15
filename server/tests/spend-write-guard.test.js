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
  createRunBudget,
  findRecentSpendWriteBreaches,
  _test: { resetWarnCooldownForTest },
} = require('../services/spend-write-guard');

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

  test('delegates email_classify to PR #9461 hourly cap instead of double counting', () => {
    expect(DELEGATED_LLM_LANES.has('email_classify')).toBe(true);
    const fakeConn = { raw: jest.fn() };
    observeLlmDispatch('email_classify', { conn: fakeConn });
    expect(fakeConn.raw).not.toHaveBeenCalled();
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
    expect(out.count).toBe(2);
    expect(out.itemKeys).toEqual(['2026-12-15:writer:email_expense', '2026-12-14:llm:shadow_judge']);
    expect(out.ids[0]).toContain('day=45/40');
    expect(out.ids[0]).toContain('run_over=2');
    expect(out.ids[0]).toContain('age_over=1');
  });
});
