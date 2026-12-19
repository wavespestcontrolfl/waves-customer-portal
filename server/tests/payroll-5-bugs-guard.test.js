'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/production-share-refund-alerts', () => ({
  raiseRefundFlagAlerts: jest.fn(async () => 0),
}));

const {
  shareForWeek,
  previewWeek,
  readWeekShareSummary,
  MAX_PER_SHIFT_BAR_SHIFTS,
  WATERFALL_DEFAULTS,
  WATERFALL_LEVELS,
} = require('../services/production-share');
const { raiseRefundFlagAlerts } = require('../services/production-share-refund-alerts');
const {
  MonthlyScorecardError,
  SAFETY_CAP_REASONS,
  setMonthlySafetyCap,
} = require('../services/tech-scorecard-v2-monthly');

const TECH_ID = '11111111-1111-4111-8111-111111111111';

describe('PR 1A Payroll & Scorecard Guard Suite', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('GUARD 1 (5th-day Friday penalty): 4-day bar cap protects Mon-Thu share when a 5th shift day is added', () => {
    expect(MAX_PER_SHIFT_BAR_SHIFTS).toBe(4);
    const settings = { barType: 'per_shift', ...WATERFALL_LEVELS.tech_1, ...WATERFALL_DEFAULTS };
    const credits = Array.from({ length: 24 }, () => 25000); // $6,000 Mon-Thu
    const fourDays = shareForWeek({ credits, shifts: 4, settings });
    const fiveDaysWithZeroCallback = shareForWeek({ credits: [...credits, 0], shifts: 5, settings });
    expect(fiveDaysWithZeroCallback.barCents).toBe(fourDays.barCents);
    expect(fiveDaysWithZeroCallback.shareCents).toBe(fourDays.shareCents);
    expect(fiveDaysWithZeroCallback.shifts).toBe(5);
    expect(fiveDaysWithZeroCallback.barShifts).toBe(4);
    expect(fourDays.barShifts).toBe(4);
  });

  test('GUARD 2 (Side effect on read): previewWeek defaults read-only (zero refund alerts) and readWeekShareSummary strips stop/PII details', async () => {
    const fakeConn = jest.fn((table) => {
      const base = {
        pluck: jest.fn(async () => []),
        then: (res, rej) => Promise.resolve([]).then(res, rej),
        first: jest.fn(async () => {
          if (table === 'technicians') return { id: TECH_ID, name: 'Sample Tech' };
          return null;
        }),
      };
      const proxy = new Proxy(base, {
        get(target, prop) {
          if (prop in target) return target[prop];
          return () => proxy;
        },
      });
      return proxy;
    });
    fakeConn.raw = jest.fn((sql) => Object.assign(Promise.resolve({ rows: [] }), { sql }));
    fakeConn.transaction = jest.fn(async (fn) => fn(fakeConn));

    await previewWeek(TECH_ID, '2027-01-04', fakeConn);
    expect(raiseRefundFlagAlerts).not.toHaveBeenCalled();

    await previewWeek(TECH_ID, '2027-01-04', fakeConn, { raiseAlerts: true });
    expect(raiseRefundFlagAlerts).toHaveBeenCalledTimes(1);

    raiseRefundFlagAlerts.mockClear();
    const summary = await readWeekShareSummary(TECH_ID, '2027-01-04', fakeConn);
    expect(raiseRefundFlagAlerts).not.toHaveBeenCalled();
    expect(summary).not.toHaveProperty('stops');
    expect(summary).not.toHaveProperty('needsReview');
    expect(summary).not.toHaveProperty('takeBackToSet');
    expect(summary).toMatchObject({
      weekStart: '2027-01-04',
      shifts: 0,
      shareCents: 0,
    });
  });

  test('GUARD 3 (Safety cap validation): setMonthlySafetyCap rejects invalid reasons and malformed months as MonthlyScorecardError', async () => {
    expect(SAFETY_CAP_REASONS).toEqual(['at_fault_accident', 'wrong_product_application']);
    await expect(setMonthlySafetyCap({
      technicianId: TECH_ID,
      yearMonth: '2027-05',
      reason: 'late_once',
    })).rejects.toThrow(MonthlyScorecardError);
    await expect(setMonthlySafetyCap({
      technicianId: TECH_ID,
      yearMonth: 'bad-month',
      reason: 'at_fault_accident',
    })).rejects.toMatchObject({ name: 'MonthlyScorecardError', code: 'INVALID_MONTH' });
  });

  test('GUARD 4 (Retroactive safety-cap streak protection): blocks clearing or editing March when April monthly bonus or busy-season top prize is already paid, while allowing unrelated later paid months', async () => {
    const makeConn = (paidMonthlyRows, paidSeasonRow = null) => {
      const fn = jest.fn((table) => {
        let kindFilter = null;
        let sourceFilter = null;
        const chain = {
          where(arg) {
            if (arg && typeof arg === 'object' && arg.kind) kindFilter = arg.kind;
            return proxy;
          },
          whereIn(col, vals) {
            if (col === 'source_id') sourceFilter = new Set(vals);
            return proxy;
          },
          first: jest.fn(async () => {
            if (table === 'technicians') return { id: TECH_ID };
            if (table === 'payroll_pay_lines' && kindFilter === 'season_top_prize') return paidSeasonRow;
            return null;
          }),
          select: jest.fn(async () => {
            if (table === 'payroll_pay_lines' && kindFilter === 'monthly_score_bonus') {
              return sourceFilter ? paidMonthlyRows.filter((r) => sourceFilter.has(r.source_id)) : paidMonthlyRows;
            }
            return [];
          }),
        };
        const proxy = new Proxy(chain, { get: (t, p) => (p in t ? t[p] : () => proxy) });
        return proxy;
      });
      fn.raw = jest.fn(async () => ({ rows: [] }));
      fn.transaction = jest.fn(async (cb) => cb(fn));
      return fn;
    };

    // April monthly score bonus already paid -> clearing March must fail closed (within 2-month Gold streak window)
    const laterPaidConn = makeConn([{ source_id: `monthly_score_bonus:${TECH_ID}:2027-04` }]);
    await expect(setMonthlySafetyCap({
      technicianId: TECH_ID,
      yearMonth: '2027-03',
      clear: true,
    }, laterPaidConn)).rejects.toMatchObject({ name: 'MonthlyScorecardError', code: 'MONTHLY_BONUS_ALREADY_PAID' });

    // Unrelated paid bonus 4 months later (July) must NOT block clearing March (outside 2-month streak window)
    const unrelatedPaidConn = makeConn([{ source_id: `monthly_score_bonus:${TECH_ID}:2027-07` }]);
    await expect(setMonthlySafetyCap({
      technicianId: TECH_ID,
      yearMonth: '2027-03',
      clear: true,
    }, unrelatedPaidConn)).resolves.toEqual({ active: false, safetyCap: null });

    // Busy-season top prize (Mar-Aug) already paid -> modifying May must fail closed
    const seasonPaidConn = makeConn([], { id: 'paid-season-line' });
    await expect(setMonthlySafetyCap({
      technicianId: TECH_ID,
      yearMonth: '2027-05',
      reason: 'at_fault_accident',
    }, seasonPaidConn)).rejects.toMatchObject({ name: 'MonthlyScorecardError', code: 'MONTHLY_BONUS_ALREADY_PAID' });
  });
});
