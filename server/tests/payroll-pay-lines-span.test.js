// Pure span validation checks for payroll-pay-lines (multi-year stay_bonus vs 366-day standard cap).
jest.mock('../models/db', () => jest.fn());

const { checkSpan, MAX_SPAN_DAYS, MAX_STAY_BONUS_SPAN_DAYS } = require('../services/payroll-pay-lines');

describe('payroll-pay-lines checkSpan', () => {
  test('standard pay lines still cap at 366 days', () => {
    expect(MAX_SPAN_DAYS).toBe(366);
    expect(checkSpan({
      kind: 'commission', coversFrom: '2026-01-01', coversTo: '2026-12-31', earnedWeekStart: '2026-12-28',
    })).toEqual({ coversFrom: '2026-01-01', coversTo: '2026-12-31' });
    expect(() => checkSpan({
      kind: 'commission', coversFrom: '2025-01-01', coversTo: '2026-09-13', earnedWeekStart: '2026-09-14',
    })).toThrow(/at most 366 days/);
  });

  test('stay_bonus permits 3-year and 5-year anniversary spans and rejects spans past 5 years', () => {
    expect(MAX_STAY_BONUS_SPAN_DAYS).toBe(1830);
    // 3-year anniversary span
    expect(checkSpan({
      kind: 'stay_bonus', coversFrom: '2027-01-04', coversTo: '2030-01-03', earnedWeekStart: '2030-01-07',
    })).toEqual({ coversFrom: '2027-01-04', coversTo: '2030-01-03' });
    // 5-year anniversary span (1826 days incl. 2028 leap day)
    expect(checkSpan({
      kind: 'stay_bonus', coversFrom: '2027-01-04', coversTo: '2032-01-03', earnedWeekStart: '2032-01-05',
    })).toEqual({ coversFrom: '2027-01-04', coversTo: '2032-01-03' });
    // > 5 years still refused
    expect(() => checkSpan({
      kind: 'stay_bonus', coversFrom: '2027-01-04', coversTo: '2033-01-03', earnedWeekStart: '2033-01-03',
    })).toThrow(/at most 1830 days/);
  });
});
