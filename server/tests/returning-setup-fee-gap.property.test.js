'use strict';

// Property-based stress tests (fast-check) for the returning-customer $99 setup
// fee gap rule (owner ruling 2026-11-24: waive on a returning solo pest or solo
// mosquito plan iff the gap since the last completed visit in THAT SAME family
// is <= one plan cycle + 30 days; charge again past cycle + 30 days).

jest.mock('../models/db', () => {
  const db = jest.fn(() => { throw new Error('unexpected global db access in property test'); });
  db.raw = jest.fn();
  db.transaction = jest.fn();
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const fc = require('fast-check');
const { fastCheckParams } = require('./helpers/fast-check-params');
const {
  GRACE_DAYS,
  cycleDaysForVisitsPerYear,
  windowDaysForVisitsPerYear,
  oldSeriesCycleDays,
  decideReturningSetupFeeWaiver,
  decideReturningSetupFeeWaiverForPlan,
  mapWithReturningWaiver,
} = require('../services/returning-setup-fee-waiver');

const DAY_MS = 24 * 60 * 60 * 1000;

function pad2(n) {
  return String(n).padStart(2, '0');
}

function addDaysKey(baseMs, deltaDays) {
  const dt = new Date(baseMs + deltaDays * DAY_MS);
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

// Base dates spanning 2024-2032, including leap days (2024-02-29, 2028-02-29, 2032-02-29).
const baseDayMsArb = fc.oneof(
  fc.integer({ min: 0, max: 3286 }).map((d) => Date.UTC(2024, 0, 1) + d * DAY_MS),
  fc.constantFrom(
    Date.UTC(2024, 1, 29),
    Date.UTC(2026, 11, 31),
    Date.UTC(2027, 0, 1),
    Date.UTC(2028, 1, 29),
    Date.UTC(2032, 1, 29),
  ),
);

describe('Returning customer $99 setup-fee gap rule properties', () => {
  test('exact boundary law: waives iff 0 <= gapDays <= round(cycleDays) + 30', () => {
    const arb = fc.record({
      baseMs: baseDayMsArb,
      cycleDays: fc.integer({ min: 7, max: 365 }),
      offsetAroundCutoff: fc.integer({ min: -400, max: 400 }),
      family: fc.constantFrom('pest_control', 'mosquito'),
    });

    fc.assert(fc.property(arb, ({ baseMs, cycleDays, offsetAroundCutoff, family }) => {
      const windowDays = cycleDays + GRACE_DAYS;
      const gapDays = windowDays + offsetAroundCutoff;
      const lastVisitKey = addDaysKey(baseMs, 0);
      const todayKey = addDaysKey(baseMs, gapDays);
      const res = decideReturningSetupFeeWaiver({
        lastVisitKey,
        todayKey,
        cycleDays,
        visitsPerYear: 4,
        family,
      });

      if (gapDays >= 0 && gapDays <= windowDays) {
        expect(res).toEqual({
          rule: 'returning_customer_gap',
          family,
          lastCompletedVisitDate: lastVisitKey,
          decidedOn: todayKey,
          gapDays,
          windowDays,
        });
      } else {
        expect(res).toBeNull();
      }
    }), fastCheckParams());
  });

  test('cutoff step: day windowDays always waives and day windowDays + 1 always charges', () => {
    const arb = fc.record({
      baseMs: baseDayMsArb,
      visitsPerYear: fc.constantFrom(1, 2, 4, 6, 9, 12, 26),
      family: fc.constantFrom('pest_control', 'mosquito'),
    });

    fc.assert(fc.property(arb, ({ baseMs, visitsPerYear, family }) => {
      const windowDays = windowDaysForVisitsPerYear(visitsPerYear);
      expect(windowDays).toBe(cycleDaysForVisitsPerYear(visitsPerYear) + 30);

      const lastVisitKey = addDaysKey(baseMs, 0);
      const onCutoff = addDaysKey(baseMs, windowDays);
      const pastCutoff = addDaysKey(baseMs, windowDays + 1);
      const beforeVisit = addDaysKey(baseMs, -1);

      expect(decideReturningSetupFeeWaiver({ lastVisitKey, todayKey: onCutoff, visitsPerYear, family })).not.toBeNull();
      expect(decideReturningSetupFeeWaiver({ lastVisitKey, todayKey: pastCutoff, visitsPerYear, family })).toBeNull();
      expect(decideReturningSetupFeeWaiver({ lastVisitKey, todayKey: beforeVisit, visitsPerYear, family })).toBeNull();
    }), fastCheckParams());
  });

  test('monotonicity: once a returning gap expires, no later date re-qualifies', () => {
    const arb = fc.record({
      baseMs: baseDayMsArb,
      cycleDays: fc.integer({ min: 14, max: 180 }),
      d1: fc.integer({ min: 0, max: 300 }),
      delta: fc.integer({ min: 0, max: 120 }),
    });

    fc.assert(fc.property(arb, ({ baseMs, cycleDays, d1, delta }) => {
      const lastVisitKey = addDaysKey(baseMs, 0);
      const r1 = decideReturningSetupFeeWaiver({ lastVisitKey, todayKey: addDaysKey(baseMs, d1), cycleDays, family: 'pest' });
      const r2 = decideReturningSetupFeeWaiver({ lastVisitKey, todayKey: addDaysKey(baseMs, d1 + delta), cycleDays, family: 'pest' });
      if (r2 !== null) {
        expect(r1).not.toBeNull();
      }
      if (r1 === null) {
        expect(r2).toBeNull();
      }
    }), fastCheckParams());
  });

  test('fixed month-walk owner cadences stay exact across spellings (30/61/91d cycles -> 60/91/121d windows)', () => {
    const cases = [
      { patterns: ['monthly', 'Monthly', 'monthly_nth_weekday'], expectedCycle: 30 },
      { patterns: ['bi_monthly', 'bi-monthly', 'bimonthly', '6x'], expectedCycle: 61 },
      { patterns: ['quarterly', 'Quarterly', '4x'], expectedCycle: 91 },
    ];

    for (const { patterns, expectedCycle } of cases) {
      fc.assert(fc.property(fc.constantFrom(...patterns), baseDayMsArb, (pattern, baseMs) => {
        const scheduledDate = addDaysKey(baseMs, 0);
        const cycle = oldSeriesCycleDays({ recurring_pattern: pattern, scheduled_date: scheduledDate });
        expect(cycle).toBe(expectedCycle);
        expect(cycle + GRACE_DAYS).toBe(expectedCycle + 30);
      }), fastCheckParams({ numRuns: 30 }));
    }

    // One-time / empty patterns never invent a cycle.
    fc.assert(fc.property(fc.constantFrom('', 'one_time', null, undefined), (pattern) => {
      expect(oldSeriesCycleDays({ recurring_pattern: pattern, scheduled_date: '2026-10-01' })).toBeNull();
    }), fastCheckParams({ numRuns: 20 }));
  });

  test('family isolation & multi-service bundles: prior lawn or opposite-family history never waives solo pest/mosquito fee', () => {
    const arb = fc.record({
      baseMs: baseDayMsArb,
      gapDays: fc.integer({ min: 0, max: 90 }),
      quotedFamily: fc.constantFrom('pest_control', 'mosquito'),
      historyFamily: fc.constantFrom('pest_control', 'mosquito', 'lawn_care', 'termite_bait'),
      bundleWithLawn: fc.boolean(),
    });

    fc.assert(fc.property(arb, ({ baseMs, gapDays, quotedFamily, historyFamily, bundleWithLawn }) => {
      const lastVisitKey = addDaysKey(baseMs, 0);
      const todayKey = addDaysKey(baseMs, gapDays);
      const quotedLines = [
        quotedFamily === 'pest_control'
          ? { service: 'pest_control', name: 'Quarterly Pest Control', frequency: 'quarterly' }
          : { service: 'mosquito', name: 'Monthly Mosquito Control', frequency: 'monthly' },
      ];
      if (bundleWithLawn) {
        quotedLines.push({ service: 'lawn_care', name: '9-Visit Lawn Care', frequency: '9x' });
      }
      const history = {
        todayKey,
        lastByFamily: {
          [historyFamily]: { lastVisitKey, cycleDays: 91 },
        },
      };

      if (bundleWithLawn) {
        // Multi-service bundle already waives setup fee at tier level -> no solo waiver needed.
        expect(decideReturningSetupFeeWaiverForPlan(quotedLines, history)).toBeNull();
      } else {
        const waiver = decideReturningSetupFeeWaiverForPlan(quotedLines, history);
        if (historyFamily === quotedFamily) {
          expect(waiver).not.toBeNull();
          expect(waiver.family).toBe(quotedFamily);
        } else {
          expect(waiver).toBeNull();
        }
      }
    }), fastCheckParams());
  });

  test('mapWithReturningWaiver never leaks a stored waiver across families and zeroes membershipFee iff waived', () => {
    const arb = fc.record({
      baseMs: baseDayMsArb,
      feeAmount: fc.integer({ min: 49, max: 199 }),
      storedFamily: fc.constantFrom('pest_control', 'mosquito'),
      planFamily: fc.constantFrom('pest_control', 'mosquito'),
    });

    fc.assert(fc.property(arb, ({ baseMs, feeAmount, storedFamily, planFamily }) => {
      const v1 = {
        lineItems: [{ service: planFamily, initialFee: feeAmount, perVisit: 110 }],
        membershipSetupFeeWaived: false,
      };
      const mapResult = (raw) => {
        const fee = raw.membershipSetupFeeWaived ? 0 : feeAmount;
        return {
          recurring: {
            services: [
              planFamily === 'pest_control'
                ? { service: 'pest_control', name: 'Quarterly Pest Control', frequency: 'quarterly' }
                : { service: 'mosquito', name: 'Monthly Mosquito Control', frequency: 'monthly' },
            ],
          },
          oneTime: { membershipFee: fee },
        };
      };
      const stored = {
        rule: 'returning_customer_gap',
        family: storedFamily,
        lastCompletedVisitDate: addDaysKey(baseMs, 0),
        decidedOn: addDaysKey(baseMs, 20),
        gapDays: 20,
        windowDays: 121,
      };

      const { mapped, waiver } = mapWithReturningWaiver(v1, mapResult, { stored });
      if (storedFamily === planFamily) {
        expect(waiver).toEqual(stored);
        expect(mapped.oneTime.membershipFee).toBe(0);
        expect(v1.membershipSetupFeeWaived).toBe(true);
      } else {
        expect(waiver).toBeNull();
        expect(mapped.oneTime.membershipFee).toBe(feeAmount);
        expect(v1.membershipSetupFeeWaived).toBe(false);
      }
    }), fastCheckParams());
  });
});
