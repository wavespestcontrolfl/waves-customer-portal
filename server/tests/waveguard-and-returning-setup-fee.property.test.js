'use strict';

// Property-based tests (fast-check) for Pack A money & WaveGuard rules:
//   1. WaveGuard tier determination, service eligibility, non-stacking of tier %
//      and recurring-customer one-time perk, excluded services, and discount floor
//      enforcement (services/pricing-engine/discount-engine.js)
//   2. Returning-customer $99 setup-fee gap window (<= cycle + 30d waives,
//      > cycle + 30d charges), family isolation, and waiver storage round-trip
//      without clobbering staff/move waivers (services/returning-setup-fee-waiver.js)

jest.mock('../models/db', () => {
  const db = jest.fn(() => { throw new Error('db access in a property test'); });
  db.raw = jest.fn();
  db.transaction = jest.fn();
  db.fn = { now: jest.fn() };
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const fc = require('fast-check');
const { fastCheckParams } = require('./helpers/fast-check-params');
const { WAVEGUARD, PALM } = require('../services/pricing-engine/constants');
const {
  serviceCountsTowardWaveGuardTier,
  serviceExcludedFromPercentDiscount,
  determineWaveGuardTier,
  getEffectiveDiscount,
  applyDiscount,
} = require('../services/pricing-engine/discount-engine');
const waiver = require('../services/returning-setup-fee-waiver');

const QUALIFYING = [...WAVEGUARD.qualifyingServices];
const QUALIFYING_SET = new Set(QUALIFYING);
const EXCLUDED = Object.keys(WAVEGUARD.excludedFromPercentDiscount);
const NON_TIER_EXCLUDED = EXCLUDED.filter((k) => !QUALIFYING_SET.has(k));
const LAWN_VARIANTS = ['lawn_care', 'lawn_care_enhanced', 'lawn_care_premium'];

const pad2 = (n) => String(n).padStart(2, '0');
const dayKeyFromIndex = (idx) => {
  const d = new Date(Date.UTC(2020, 0, 1) + idx * 86400000);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
};

describe('WaveGuard bundle tier & discount engine properties', () => {
  test('distinct qualifying service mixes map strictly to Bronze/Silver/Gold/Platinum and ignore non-tier excluded services', () => {
    const arbQualSubset = fc.subarray(QUALIFYING);
    const arbExclList = fc.array(fc.constantFrom(...NON_TIER_EXCLUDED), { maxLength: 8 });
    fc.assert(
      fc.property(arbQualSubset, arbExclList, fc.boolean(), (qual, excl, lawnAsVariant) => {
        const mappedQual = qual.map((k) => (k === 'lawn_care' && lawnAsVariant ? 'lawn_care_premium' : k));
        const tier = determineWaveGuardTier([...mappedQual, ...excl]);
        expect(tier.qualifyingCount).toBe(qual.length);
        if (qual.length >= 4) {
          expect(tier.tier).toBe('platinum');
          expect(tier.discount).toBe(WAVEGUARD.tiers.platinum.discount);
        } else if (qual.length === 3) {
          expect(tier.tier).toBe('gold');
          expect(tier.discount).toBe(WAVEGUARD.tiers.gold.discount);
        } else if (qual.length === 2) {
          expect(tier.tier).toBe('silver');
          expect(tier.discount).toBe(WAVEGUARD.tiers.silver.discount);
        } else {
          expect(tier.tier).toBe('bronze');
          expect(tier.discount).toBe(WAVEGUARD.tiers.bronze.discount);
        }
      }),
      fastCheckParams(),
    );
  });

  test('adding a qualifying service never decreases WaveGuard tier count or discount', () => {
    const arbBase = fc.subarray(QUALIFYING);
    const arbExcl = fc.array(fc.constantFrom(...EXCLUDED), { maxLength: 6 });
    const arbAdded = fc.constantFrom(...QUALIFYING);
    fc.assert(
      fc.property(arbBase, arbExcl, arbAdded, (base, excl, added) => {
        const before = determineWaveGuardTier([...base, ...excl]);
        const afterList = base.includes(added) ? [...base, ...excl] : [...base, added, ...excl];
        const after = determineWaveGuardTier(afterList);
        expect(after.qualifyingCount).toBeGreaterThanOrEqual(before.qualifyingCount);
        expect(after.discount).toBeGreaterThanOrEqual(before.discount);
      }),
      fastCheckParams(),
    );
  });

  test('excluded services always get 0% discount at every tier and only tier-qualifying ones count toward tier', () => {
    const arbExcluded = fc.constantFrom(...EXCLUDED);
    const arbTierCount = fc.integer({ min: 0, max: 6 });
    fc.assert(
      fc.property(arbExcluded, arbTierCount, fc.boolean(), fc.boolean(), (key, count, isOneTime, isRecurringCust) => {
        expect(serviceExcludedFromPercentDiscount(key)).toBe(true);
        expect(serviceCountsTowardWaveGuardTier(key)).toBe(QUALIFYING_SET.has(key));
        const tier = determineWaveGuardTier(QUALIFYING.slice(0, count));
        const res = getEffectiveDiscount(key, tier, {
          isOneTimeService: isOneTime,
          isRecurringCustomer: isRecurringCust,
          palmCount: 0,
        });
        expect(res.effectiveDiscount).toBe(0);
        expect(res.totalDiscount).toBe(0);
      }),
      fastCheckParams(),
    );
  });

  test('one-time perk and WaveGuard tier discount never cross-apply or stack', () => {
    const arbQual = fc.constantFrom(...QUALIFYING, ...LAWN_VARIANTS);
    const arbOneTime = fc.constantFrom('ant_one_time', 'spider_one_time', 'flea_one_time', 'stinging_one_time');
    const arbTierCount = fc.integer({ min: 1, max: 5 });
    fc.assert(
      fc.property(arbQual, arbOneTime, arbTierCount, fc.boolean(), (qualKey, oneTimeKey, count, isRecurringCust) => {
        const tier = determineWaveGuardTier(QUALIFYING.slice(0, count));
        const recurringRes = getEffectiveDiscount(qualKey, tier, {
          isOneTimeService: false,
          isRecurringCustomer: isRecurringCust,
        });
        const expectedRecurring = serviceExcludedFromPercentDiscount(qualKey) ? 0 : tier.discount;
        expect(recurringRes.effectiveDiscount).toBe(expectedRecurring);

        const oneTimeRes = getEffectiveDiscount(oneTimeKey, tier, {
          isOneTimeService: true,
          isRecurringCustomer: isRecurringCust,
        });
        const expectedOneTime = isRecurringCust ? WAVEGUARD.recurringCustomerOneTimePerk : 0;
        expect(oneTimeRes.effectiveDiscount).toBe(expectedOneTime);
      }),
      fastCheckParams(),
    );
  });

  test('applyDiscount respects priceFloor and never exceeds rounded basePrice for valid discounts', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 100, max: 2500000 }).map((c) => c / 100),
        fc.constantFrom(0, 0.1, 0.15, 0.2),
        fc.integer({ min: 0, max: 20000 }).map((c) => c / 100),
        fc.integer({ min: 0, max: 15000 }).map((c) => c / 100),
        (basePrice, pct, flatCredit, rawFloor) => {
          const priceFloor = Math.min(rawFloor, basePrice);
          const out = applyDiscount(basePrice, { effectiveDiscount: pct, flatCreditAnnual: flatCredit }, priceFloor);
          expect(out).toBeGreaterThanOrEqual(Math.round(priceFloor * 100) / 100);
          expect(out).toBeLessThanOrEqual(Math.round(basePrice * 100) / 100);
        },
      ),
      fastCheckParams(),
    );
  });

  test('Gold+ palm flat credit never drops annual total below palm per-visit minimum', () => {
    const goldOrPlat = fc.constantFrom(
      determineWaveGuardTier(QUALIFYING.slice(0, 3)),
      determineWaveGuardTier(QUALIFYING.slice(0, 4)),
    );
    fc.assert(
      fc.property(
        goldOrPlat,
        fc.integer({ min: 1, max: 40 }),
        fc.integer({ min: 1, max: 6 }),
        fc.integer({ min: 75, max: 3000 }),
        (tier, palmCount, appsPerYear, annualBefore) => {
          const minPerVisit = PALM.minPerVisit || 75;
          const minAnnual = minPerVisit * appsPerYear;
          const annualBeforeCredits = Math.max(annualBefore, minAnnual);
          const res = getEffectiveDiscount('palm_injection', tier, {
            palmCount,
            palmAppsPerYear: appsPerYear,
            palmMinPerVisit: minPerVisit,
            annualBeforeCredits,
          });
          expect(res.effectiveDiscount).toBe(0);
          expect(res.annualAfterCredits).toBeGreaterThanOrEqual(minAnnual);
          expect(res.flatCreditAnnual).toBeLessThanOrEqual(palmCount * PALM.flatCreditPerPalm);
        },
      ),
      fastCheckParams(),
    );
  });
});

describe('Returning customer $99 setup-fee gap rule properties', () => {
  test('waives if and only if 0 <= gapDays <= cycle + GRACE_DAYS (30) across any calendar date', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 4000 }),
        fc.integer({ min: -30, max: 450 }),
        fc.integer({ min: 7, max: 365 }),
        fc.constantFrom('pest_control', 'mosquito'),
        (lastIdx, gapDays, cycleDays, family) => {
          const lastVisitKey = dayKeyFromIndex(lastIdx);
          const todayKey = dayKeyFromIndex(lastIdx + gapDays);
          const res = waiver.decideReturningSetupFeeWaiver({
            lastVisitKey,
            todayKey,
            cycleDays,
            family,
          });
          const expectedWindow = cycleDays + waiver.GRACE_DAYS;
          if (gapDays >= 0 && gapDays <= expectedWindow) {
            expect(res).toEqual({
              rule: 'returning_customer_gap',
              family,
              lastCompletedVisitDate: lastVisitKey,
              decidedOn: todayKey,
              gapDays,
              windowDays: expectedWindow,
            });
          } else {
            expect(res).toBeNull();
          }
        },
      ),
      fastCheckParams(),
    );
  });

  test('standard cadence windows match owner ruling: monthly 60d, bi-monthly 91d, quarterly 121d', () => {
    fc.assert(
      fc.property(
        fc.constantFrom([12, 60], [6, 91], [4, 121]),
        fc.integer({ min: 0, max: 3500 }),
        ([visitsPerYear, windowDays], lastIdx) => {
          expect(waiver.windowDaysForVisitsPerYear(visitsPerYear)).toBe(windowDays);
          const lastVisitKey = dayKeyFromIndex(lastIdx);
          const onLastDay = dayKeyFromIndex(lastIdx + windowDays);
          const oneDayPast = dayKeyFromIndex(lastIdx + windowDays + 1);
          expect(waiver.decideReturningSetupFeeWaiver({
            lastVisitKey, todayKey: onLastDay, visitsPerYear, family: 'pest_control',
          })).not.toBeNull();
          expect(waiver.decideReturningSetupFeeWaiver({
            lastVisitKey, todayKey: oneDayPast, visitsPerYear, family: 'pest_control',
          })).toBeNull();
        },
      ),
      fastCheckParams(),
    );
  });

  test('solo pest/mosquito plan waives only from matching family; multi-service bundles return null', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('pest_control', 'mosquito'),
        fc.integer({ min: 0, max: 3500 }),
        fc.integer({ min: 0, max: 120 }),
        (planFamily, lastIdx, gapDays) => {
          const otherFamily = planFamily === 'pest_control' ? 'mosquito' : 'pest_control';
          const lastVisitKey = dayKeyFromIndex(lastIdx);
          const todayKey = dayKeyFromIndex(lastIdx + gapDays);
          const soloLine = [{
            key: planFamily === 'pest_control' ? 'pest' : 'mosquito',
            serviceKey: planFamily,
            visitsPerYear: 4,
          }];
          const bundleLines = [
            ...soloLine,
            { key: 'lawn', serviceKey: 'lawn_care', visitsPerYear: 9 },
          ];

          // Opposite family history never waives this solo plan.
          expect(waiver.decideReturningSetupFeeWaiverForPlan(soloLine, {
            todayKey,
            lastByFamily: { [otherFamily]: { lastVisitKey, cycleDays: 91 } },
          })).toBeNull();

          // Matching family inside window waives solo plan.
          const match = waiver.decideReturningSetupFeeWaiverForPlan(soloLine, {
            todayKey,
            lastByFamily: { [planFamily]: { lastVisitKey, cycleDays: 91 } },
          });
          expect(match).toEqual(expect.objectContaining({ family: planFamily, gapDays }));

          // Multi-service bundle carries no setup fee, so returning waiver returns null.
          expect(waiver.decideReturningSetupFeeWaiverForPlan(bundleLines, {
            todayKey,
            lastByFamily: { [planFamily]: { lastVisitKey, cycleDays: 91 } },
          })).toBeNull();
        },
      ),
      fastCheckParams(),
    );
  });

  test('storeReturningSetupWaiver / dropReturningSetupWaiver round-trip preserves non-returning discounts', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('FIXED', 'PERCENT'),
        fc.integer({ min: 0, max: 200 }),
        fc.integer({ min: 0, max: 121 }),
        fc.constantFrom('pest_control', 'mosquito'),
        (discountType, manualDiscount, gapDays, family) => {
          const reason = 'Manual courtesy';
          const baseAdj = manualDiscount > 0
            ? { type: discountType, value: manualDiscount, internalReason: reason }
            : undefined;
          const estimateData = baseAdj ? { operatorPriceAdjustment: { ...baseAdj } } : {};
          const stamp = {
            rule: 'returning_customer_gap',
            family,
            lastCompletedVisitDate: '2026-08-21',
            decidedOn: '2026-11-24',
            gapDays,
            windowDays: 121,
          };
          waiver.storeReturningSetupWaiver(estimateData, stamp);
          expect(waiver.returningSetupFeeWaiverOf(estimateData)).toEqual(stamp);
          expect(waiver.holdsReturningSetupWaiver(estimateData)).toBe(true);

          waiver.dropReturningSetupWaiver(estimateData);
          expect(waiver.returningSetupFeeWaiverOf(estimateData)).toBeNull();
          expect(waiver.holdsReturningSetupWaiver(estimateData)).toBe(false);
          if (manualDiscount > 0) {
            expect(estimateData.operatorPriceAdjustment).toEqual(expect.objectContaining({
              type: discountType,
              value: manualDiscount,
              internalReason: reason,
            }));
          } else {
            expect(estimateData.operatorPriceAdjustment).toBeUndefined();
          }
        },
      ),
      fastCheckParams(),
    );
  });

  test('dropReturningSetupWaiver before repricing preserves existing staff and move setup-fee waivers', () => {
    const { withMoveSetupWaiver } = require('../services/customer-moves');
    fc.assert(
      fc.property(
        fc.constantFrom('staff', 'move'),
        fc.constantFrom('FIXED', 'PERCENT'),
        fc.integer({ min: 0, max: 150 }),
        (kind, discountType, manualDiscount) => {
          const baseDiscount = manualDiscount > 0
            ? { type: discountType, value: manualDiscount, internalReason: 'Courtesy' }
            : {};
          const adj = kind === 'move'
            ? withMoveSetupWaiver(baseDiscount)
            : { ...baseDiscount, waiveSetupFee: true, internalReason: 'Staff waived setup fee' };
          const estimateData = {
            operatorPriceAdjustment: { ...adj },
            setupFeeQuote: { amount: 0, waived: kind },
          };

          expect(waiver.returningSetupFeeWaiverOf(estimateData)).toBeNull();
          expect(waiver.holdsReturningSetupWaiver(estimateData)).toBe(false);

          waiver.dropReturningSetupWaiver(estimateData);
          expect(estimateData.operatorPriceAdjustment.waiveSetupFee).toBe(true);
          expect(estimateData.operatorPriceAdjustment).toEqual(adj);
          expect(estimateData.setupFeeQuote).toEqual({ amount: 0, waived: kind });
        },
      ),
      fastCheckParams(),
    );
  });
});
