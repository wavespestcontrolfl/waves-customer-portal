// Tech Scorecard v2 PR 6: pure scheduling, span, ownership, and gate-off tests for monthly score bonus,
// busy-season top prize, flat anniversary stay bonus, and retired v1 kinds (december_gift, season_bonus).
// Real PostgreSQL tests live in tech-rewards-pay-lines-postgres.test.js.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/audit-log', () => ({ recordAuditEvent: jest.fn(async () => 'audit-1') }));
const { recordAuditEvent } = require('../services/audit-log');

const {
  SOURCE_TYPE,
  RETIRED_KINDS,
  FIRST_MONTHLY_BONUS_MONTH,
  monthlyDueInRun,
  monthlyLastPayDate,
  monthlySpanOf,
  FIRST_SEASON_YEAR,
  seasonTopPrizeDueInRun,
  seasonTopPrizeLastPayDate,
  seasonSpanOf,
  FIRST_STAY_DATE,
  stayDueInRun,
  staySpanOf,
  sourceIdOf,
  syncTechRewardLines,
} = require('../services/tech-rewards-pay-lines');
const { weeksOfLine } = require('../services/payroll-regular-rate');
const { techRewardsOwnKey, techRewardsOwnedSql } = require('../services/payroll-pay-lines');
const { defaultPayDate } = require('../services/payroll-runs');
const { staffWeekStartForWorkDate } = require('../utils/staff-time-work-date');

describe('monthlyDueInRun: first Friday strictly after month end through +60 days', () => {
  const keys = (payDate) => monthlyDueInRun(payDate).map((d) => `${d.kind}:${d.key}`);

  test('due from first Friday after month end up to 60 days later, never before 2027-01', () => {
    expect(FIRST_MONTHLY_BONUS_MONTH).toBe('2027-01');
    // Dec 2026 is before FIRST_MONTHLY_BONUS_MONTH
    expect(keys('2027-01-08')).toEqual([]);
    expect(keys('2027-02-04')).toEqual([]); // Thursday before first Friday of Feb 2027
    // Jan 2027 ends Sun Jan 31 -> first Friday after is Fri Feb 5, 2027; +60 days is Apr 6, 2027
    expect(keys('2027-02-05')).toEqual(['monthly_score_bonus:2027-01']);
    expect(monthlyLastPayDate('2027-01')).toBe('2027-04-06');
    // Fri Mar 5, 2027: both Jan 2027 (still within 60d lookback) and Feb 2027 (first Friday after Feb 28) are due
    expect(keys('2027-03-05')).toEqual(['monthly_score_bonus:2027-01', 'monthly_score_bonus:2027-02']);
    expect(keys('2027-04-06')).toEqual([
      'monthly_score_bonus:2027-01',
      'monthly_score_bonus:2027-02',
      'monthly_score_bonus:2027-03',
    ]);
    expect(keys('2027-04-07')).toEqual(['monthly_score_bonus:2027-02', 'monthly_score_bonus:2027-03']);
  });

  test('handles month ending on Friday (strictly after month end) and year boundary Dec -> Jan', () => {
    // Apr 30, 2027 is Friday -> strictly after is May 7, 2027
    expect(keys('2027-04-30')).not.toContain('monthly_score_bonus:2027-04');
    expect(keys('2027-05-07')).toContain('monthly_score_bonus:2027-04');
    expect(monthlyLastPayDate('2027-04')).toBe('2027-07-06');
    expect(keys('2027-07-06')).toContain('monthly_score_bonus:2027-04');
    expect(keys('2027-07-07')).not.toContain('monthly_score_bonus:2027-04');
    // Dec 31, 2027 is Friday -> strictly after is Jan 7, 2028
    expect(keys('2027-12-31')).not.toContain('monthly_score_bonus:2027-12');
    expect(keys('2028-01-07')).toContain('monthly_score_bonus:2027-12');
    expect(monthlyLastPayDate('2027-12')).toBe('2028-03-07');
    expect(keys('2028-03-07')).toContain('monthly_score_bonus:2027-12');
    expect(keys('2028-03-08')).not.toContain('monthly_score_bonus:2027-12');
  });
});

describe('monthlySpanOf: calendar month clipped at hireDate', () => {
  test('full calendar month when hired before or on the 1st, clipped when hired mid-month', () => {
    expect(monthlySpanOf('2027-01', '2027-01-25', '2026-01-10')).toEqual({
      earnedWeekStart: '2027-01-25', coversFrom: '2027-01-01', coversTo: '2027-01-31',
    });
    expect(monthlySpanOf('2027-01', '2027-01-25', '2027-01-15')).toEqual({
      earnedWeekStart: '2027-01-25', coversFrom: '2027-01-15', coversTo: '2027-01-31',
    });
    expect(monthlySpanOf('2028-02', '2028-02-28', null)).toEqual({
      earnedWeekStart: '2028-02-28', coversFrom: '2028-02-01', coversTo: '2028-02-29',
    });
  });

  test('spreads cleanly over whole workweeks for overtime regular-rate allocation', () => {
    const span = monthlySpanOf('2027-01', '2027-01-25', '2026-01-10');
    // Jan 1, 2027 is Friday (week of Dec 28, 2026) through Jan 31, 2027 Sunday (week of Jan 25, 2027): 5 weeks
    expect(weeksOfLine({ coversFrom: span.coversFrom, coversTo: span.coversTo, weekStart: span.earnedWeekStart })).toHaveLength(5);
    expect(staffWeekStartForWorkDate(span.coversTo)).toBe('2027-01-25');
  });
});

describe('seasonTopPrizeDueInRun: last Friday of September through +60 days', () => {
  const keys = (payDate) => seasonTopPrizeDueInRun(payDate).map((d) => `${d.kind}:${d.key}`);

  test('due from last Friday of September to 60 days after, from 2027 onward', () => {
    expect(FIRST_SEASON_YEAR).toBe(2027);
    expect(keys('2026-09-25')).toEqual([]);
    expect(keys('2026-10-09')).toEqual([]);
    expect(keys('2027-09-23')).toEqual([]);
    expect(keys('2027-09-24')).toEqual(['season_top_prize:2027']);
    expect(seasonTopPrizeLastPayDate(2027)).toBe('2027-11-23');
    expect(keys('2027-11-23')).toEqual(['season_top_prize:2027']);
    expect(keys('2027-11-24')).toEqual([]);
    expect(keys('2028-09-29')).toEqual(['season_top_prize:2028']);
  });
});

describe('seasonSpanOf: Mar 1 to Aug 31 clipped at hireDate', () => {
  test('covers full busy season or starts at hire date', () => {
    expect(seasonSpanOf(2027, '2027-09-13', '2027-01-04')).toEqual({
      earnedWeekStart: '2027-09-13', coversFrom: '2027-03-01', coversTo: '2027-08-31',
    });
    expect(seasonSpanOf(2027, '2027-09-13', '2027-04-10')).toEqual({
      earnedWeekStart: '2027-09-13', coversFrom: '2027-04-10', coversTo: '2027-08-31',
    });
    const payDate = '2027-09-24';
    const weekStart = ['2027-09-06', '2027-09-13', '2027-09-20'].find((w) => defaultPayDate(w) === payDate);
    const span = seasonSpanOf(2027, weekStart, '2027-01-04');
    expect(weeksOfLine({ coversFrom: span.coversFrom, coversTo: span.coversTo, weekStart: span.earnedWeekStart })).toHaveLength(27);
    expect(staffWeekStartForWorkDate(span.coversTo) < span.earnedWeekStart).toBe(true);
  });
});

describe('stayDueInRun & staySpanOf: flat 1/3/5 year anniversary stay bonus', () => {
  const keys = (payDate, hireDate) => stayDueInRun(payDate, hireDate).map((d) => `${d.kind}:${d.key}`);

  test('due from anniversary through +60 days for 1, 3, and 5 years (never before FIRST_STAY_DATE)', () => {
    expect(FIRST_STAY_DATE).toBe('2026-11-20');
    expect(keys('2026-11-27', '2025-11-19')).toEqual([]);
    expect(keys('2026-11-27', '2025-11-20')).toEqual(['stay_bonus:1']);
    expect(keys('2028-01-11', '2027-01-12')).toEqual([]);
    expect(keys('2028-01-12', '2027-01-12')).toEqual(['stay_bonus:1']);
    expect(keys('2028-03-12', '2027-01-12')).toEqual(['stay_bonus:1']);
    expect(keys('2028-03-13', '2027-01-12')).toEqual([]);
    expect(keys('2030-01-18', '2027-01-12')).toEqual(['stay_bonus:3']);
    expect(keys('2032-02-01', '2027-01-12')).toEqual(['stay_bonus:5']);
    expect(keys('2029-01-12', '2027-01-12')).toEqual([]);
    expect(keys('2029-02-28', '2028-02-29')).toEqual([]);
    expect(keys('2029-03-01', '2028-02-29')).toEqual(['stay_bonus:1']);
    expect(stayDueInRun('2028-01-12', null)).toEqual([]);
  });

  test('covers prior 12 months before anniversary date', () => {
    expect(staySpanOf('2028-01-12', '2028-01-17')).toEqual({
      earnedWeekStart: '2028-01-17', coversFrom: '2027-01-12', coversTo: '2028-01-11',
    });
    expect(staySpanOf('2029-03-01', '2029-03-05')).toEqual({
      earnedWeekStart: '2029-03-05', coversFrom: '2028-03-01', coversTo: '2029-02-28',
    });
    const span = staySpanOf('2028-01-12', '2028-01-17');
    expect(weeksOfLine({ coversFrom: span.coversFrom, coversTo: span.coversTo, weekStart: span.earnedWeekStart })).toHaveLength(53);
  });
});

describe('ownership: source keys and SQL matcher for active + retired tech_rewards kinds', () => {
  const TECH = '3f2b1c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
  const OTHER = '9a8b7c6d-5e4f-4d3c-2b1a-0f9e8d7c6b5a';
  const row = (kind, key, patch = {}) => ({
    technician_id: TECH,
    kind,
    source_type: SOURCE_TYPE,
    source_id: sourceIdOf(kind, TECH, key),
    ...patch,
  });

  test('recognizes monthly_score_bonus (YYYY-MM >= 2027-01), season_top_prize (>= 2027), stay_bonus (1/3/5), and retired kinds', () => {
    expect(RETIRED_KINDS).toEqual(['december_gift', 'season_bonus']);
    expect(techRewardsOwnKey(row('monthly_score_bonus', '2027-01'))).toEqual({ kind: 'monthly_score_bonus', key: '2027-01' });
    expect(techRewardsOwnKey(row('monthly_score_bonus', '2035-12'))).toEqual({ kind: 'monthly_score_bonus', key: '2035-12' });
    expect(techRewardsOwnKey(row('season_top_prize', '2027'))).toEqual({ kind: 'season_top_prize', key: '2027' });
    expect(techRewardsOwnKey(row('season_top_prize', '2031'))).toEqual({ kind: 'season_top_prize', key: '2031' });
    for (const k of ['1', '3', '5']) {
      expect(techRewardsOwnKey(row('stay_bonus', k))).toEqual({ kind: 'stay_bonus', key: k });
    }
    // Retired kinds remain recognized so sync/void can drop leftover open sync rows
    expect(techRewardsOwnKey(row('december_gift', '2026'))).toEqual({ kind: 'december_gift', key: '2026' });
    expect(techRewardsOwnKey(row('season_bonus', '2027'))).toEqual({ kind: 'season_bonus', key: '2027' });
  });

  test.each([
    ['monthly before 2027', row('monthly_score_bonus', '2026-12')],
    ['monthly invalid month 00', row('monthly_score_bonus', '2027-00')],
    ['monthly invalid month 13', row('monthly_score_bonus', '2027-13')],
    ['monthly wrong technician', row('monthly_score_bonus', '2027-01', { source_id: `monthly_score_bonus:${OTHER}:2027-01` })],
    ['monthly uppercase UUID', row('monthly_score_bonus', '2027-01', { source_id: `monthly_score_bonus:${TECH.toUpperCase()}:2027-01` })],
    ['top prize before 2027', row('season_top_prize', '2026')],
    ['top prize 2 digits', row('season_top_prize', '27')],
    ['stay invalid milestone 2', row('stay_bonus', '2')],
    ['stay invalid milestone 4', row('stay_bonus', '4')],
    ['retired season before 2027', row('season_bonus', '2026')],
    ['null source_type', row('monthly_score_bonus', '2027-01', { source_type: null, source_id: null })],
    ['wrong source_type', row('monthly_score_bonus', '2027-01', { source_type: 'commission_payment' })],
    ['mismatched kind in source_id', row('monthly_score_bonus', '2027-01', { source_id: `season_top_prize:${TECH}:2027-01` })],
    ['non-rewards kind', row('commission', '2027-01')],
  ])('rejects non-owned row: %s', (_, line) => {
    expect(techRewardsOwnKey(line)).toBeNull();
  });

  test('techRewardsOwnedSql covers all five keys with exact length & regex bounds and zero parameters', () => {
    const sql = techRewardsOwnedSql();
    expect(sql).toContain("kind = 'monthly_score_bonus' AND right(source_id, 7) ~ '^(202[7-9]|20[3-9][0-9]|2[1-9][0-9]{2}|[3-9][0-9]{3})-(0[1-9]|1[0-2])$'");
    expect(sql).toContain("kind = 'season_top_prize' AND right(source_id, 4) ~ '^(202[7-9]|20[3-9][0-9]|2[1-9][0-9]{2}|[3-9][0-9]{3})$'");
    expect(sql).toContain("kind = 'stay_bonus' AND right(source_id, 1) ~ '^[135]$'");
    expect(sql).toContain("kind = 'december_gift' AND right(source_id, 4) ~ '^[0-9]{4}$'");
    expect(sql).toContain("kind = 'season_bonus' AND right(source_id, 4) ~ '^(202[7-9]|20[3-9][0-9]|2[1-9][0-9]{2}|[3-9][0-9]{3})$'");
    expect(techRewardsOwnedSql('l')).toContain("l.source_id = l.kind || ':' || l.technician_id::text || ':' || right(l.source_id, 7)");
    expect(sql).not.toContain('?');
  });
});

describe('gates: dark-by-default and open-line cleanup on off/retired kinds', () => {
  const NAMES = ['GATE_PAYROLL_PAY_LINES', 'GATE_TECH_REWARDS_MONTHLY_BONUS', 'GATE_TECH_REWARDS_STAY_BONUS'];
  const OLD = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
  beforeEach(() => {
    recordAuditEvent.mockClear();
    for (const name of NAMES) delete process.env[name];
  });
  afterEach(() => {
    for (const name of NAMES) {
      if (OLD[name] === undefined) delete process.env[name]; else process.env[name] = OLD[name];
    }
  });
  const run = { id: 'run-1', week_start: '2027-01-25', pay_date: '2027-02-05' };
  const recorder = () => {
    const calls = [];
    const trx = jest.fn((table) => {
      const chain = {
        where: jest.fn((where) => { calls.push(['where', table, where]); return chain; }),
        whereNotNull: jest.fn((column) => { calls.push(['whereNotNull', table, column]); return chain; }),
        whereRaw: jest.fn((sql) => { calls.push(['whereRaw', table, sql]); return chain; }),
        whereIn: jest.fn((column, ids) => { calls.push(['whereIn', table, ids]); return chain; }),
        select: jest.fn(async () => { calls.push(['select', table]); return [{ id: 'line-1' }]; }),
        update: jest.fn(async (patch) => { calls.push(['update', table, patch]); return 0; }),
        del: jest.fn(async () => { calls.push(['del', table]); return 1; }),
        forUpdate: jest.fn(() => chain),
      };
      return chain;
    });
    trx.fn = { now: jest.fn() };
    return { trx, calls };
  };
  const CLEAR_WAITS = [
    ['where', 'payroll_runs', { id: 'run-1', status: 'draft' }],
    ['whereNotNull', 'payroll_runs', 'tech_rewards_waits'],
    ['update', 'payroll_runs', { tech_rewards_waits: null }],
  ];

  test('GATE_PAYROLL_PAY_LINES off: clears waits, touches no pay lines, writes no audit', async () => {
    process.env.GATE_TECH_REWARDS_MONTHLY_BONUS = 'true';
    const { trx, calls } = recorder();
    await expect(syncTechRewardLines(run, trx)).resolves.toEqual({ added: 0, updated: 0, removed: 0, skipped: [], waits: [] });
    expect(calls).toEqual(CLEAR_WAITS);
    expect(recordAuditEvent).not.toHaveBeenCalled();
  });

  test('active rewards gates off: clears waits and drops open sync-owned lines across active + retired kinds only', async () => {
    process.env.GATE_PAYROLL_PAY_LINES = 'true';
    const { trx, calls } = recorder();
    const result = await syncTechRewardLines(run, trx, { lock: false });
    expect(result.removed).toBe(1);
    expect(calls.slice(0, 3)).toEqual(CLEAR_WAITS);
    expect(calls).toContainEqual(['where', 'payroll_pay_lines', { source_type: 'tech_rewards', status: 'open' }]);
    expect(calls).toContainEqual([
      'whereIn',
      'payroll_pay_lines',
      ['monthly_score_bonus', 'season_top_prize', 'stay_bonus', 'december_gift', 'season_bonus'],
    ]);
    expect(calls).toContainEqual(['whereRaw', 'payroll_pay_lines', techRewardsOwnedSql()]);
    expect(calls).toContainEqual(['del', 'payroll_pay_lines']);
    expect(recordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'payroll.tech_rewards_lines_synced',
      metadata: expect.objectContaining({ gate: 'off', removed_line_ids: ['line-1'] }),
    }));
  });
});
