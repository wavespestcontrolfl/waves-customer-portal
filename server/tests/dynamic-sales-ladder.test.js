'use strict';

jest.mock('../models/db', () => jest.fn());

const {
  STARTER_FLOOR_BPS,
  dynamicLadderLive,
  computeEffectivePlanCount,
  resolveCommissionRateBps,
  resolveEffectiveCommissionRateForSale,
  computeRecurringMilestoneSchedule,
  day180From,
  computeAnnualPrepaySchedule,
  readTechnicianLadderSnapshot,
  recordRouteCancelAudit,
  recordRouteCancelAuditForCase,
} = require('../services/dynamic-sales-ladder');

describe('Dynamic Sales Commission Ladder & 4-Layer Cancellation Guards (PR 2)', () => {
  const prevGate = process.env.GATE_DYNAMIC_SALES_LADDER;
  afterEach(() => {
    if (prevGate === undefined) delete process.env.GATE_DYNAMIC_SALES_LADDER;
    else process.env.GATE_DYNAMIC_SALES_LADDER = prevGate;
  });

  test('GUARD 1 (Dark gate): GATE_DYNAMIC_SALES_LADDER defaults OFF and requires strict true', () => {
    delete process.env.GATE_DYNAMIC_SALES_LADDER;
    expect(dynamicLadderLive()).toBe(false);
    process.env.GATE_DYNAMIC_SALES_LADDER = '1';
    expect(dynamicLadderLive()).toBe(false);
    process.env.GATE_DYNAMIC_SALES_LADDER = 'true';
    expect(dynamicLadderLive()).toBe(true);
  });

  test('GUARD 2 (Offer v11 5/7.5/10/12.5/15 ladder & 5% quality floor): pays 5-tier ladder on Pest/Mosquito/Termite/Rodent and flat 5% on Lawn/T&S/Commercial/1x', () => {
    expect(STARTER_FLOOR_BPS).toBe(500);
    // 1-2: 5%, 3-5: 7.5%, 6-11: 10%, 12-23: 12.5%, 24+: 15% on Pest, Mosquito, Termite, Rodent
    expect(resolveCommissionRateBps({ effectivePlans90d: 1, serviceCategory: 'pest', isRecurring: true, priorMonthQualityScore: 85, asOfDate: '2027-02-01' })).toMatchObject({ rateBps: 500, tier: 'starter' });
    expect(resolveCommissionRateBps({ effectivePlans90d: 3, serviceCategory: 'termite', isRecurring: true, priorMonthQualityScore: 85, asOfDate: '2027-02-01' })).toMatchObject({ rateBps: 750, tier: 'builder' });
    expect(resolveCommissionRateBps({ effectivePlans90d: 6, serviceCategory: 'rodent', isRecurring: true, priorMonthQualityScore: 85, asOfDate: '2027-02-01' })).toMatchObject({ rateBps: 1000, tier: 'pro' });
    expect(resolveCommissionRateBps({ effectivePlans90d: 12, serviceCategory: 'mosquito', isRecurring: true, priorMonthQualityScore: 90, asOfDate: '2027-02-01' })).toMatchObject({ rateBps: 1250, tier: 'closer' });
    expect(resolveCommissionRateBps({ effectivePlans90d: 24, serviceCategory: 'pest', isRecurring: true, priorMonthQualityScore: 92, asOfDate: '2027-06-01' })).toMatchObject({ rateBps: 1500, tier: 'top_producer' });

    // Flat 5% cap on Lawn, Tree & Shrub, Commercial, One-Time even at 24+ plans
    for (const category of ['lawn', 'tree_shrub', 'commercial', 'one_time']) {
      expect(resolveCommissionRateBps({ effectivePlans90d: 30, serviceCategory: category, isRecurring: true, priorMonthQualityScore: 90, asOfDate: '2027-02-01' }))
        .toMatchObject({ rateBps: 500, cappedBy: 'service_flat_5' });
    }
    expect(resolveCommissionRateBps({ effectivePlans90d: 30, serviceCategory: 'pest', isRecurring: false, priorMonthQualityScore: 90, asOfDate: '2027-02-01' }))
      .toMatchObject({ rateBps: 500, cappedBy: 'service_flat_5' });
    expect(resolveCommissionRateBps({ effectivePlans90d: 30, serviceCategory: 'pest', isRecurring: 'false', priorMonthQualityScore: 90, asOfDate: '2027-02-01' }))
      .toMatchObject({ rateBps: 500, cappedBy: 'service_flat_5' });

    // Zero $0 cliff: sub-80, missing, or malformed quality scores drop to 5% Starter floor (never 10%!)
    expect(resolveCommissionRateBps({ effectivePlans90d: 24, serviceCategory: 'pest', isRecurring: true, priorMonthQualityScore: 79, asOfDate: '2027-02-01' }))
      .toMatchObject({ rateBps: 500, qualityFloorApplied: true, cappedBy: 'quality_floor_5' });
    expect(resolveCommissionRateBps({ effectivePlans90d: 24, serviceCategory: 'pest', isRecurring: true, priorMonthQualityScore: null, asOfDate: '2027-02-01' }))
      .toMatchObject({ rateBps: 500, qualityFloorApplied: true, cappedBy: 'quality_floor_5' });
    expect(resolveCommissionRateBps({ effectivePlans90d: 24, serviceCategory: 'pest', isRecurring: true, priorMonthQualityScore: 'bad', asOfDate: '2027-02-01' }))
      .toMatchObject({ rateBps: 500, qualityFloorApplied: true, cappedBy: 'quality_floor_5' });
    expect(resolveCommissionRateBps({ effectivePlans90d: 24, serviceCategory: 'pest', isRecurring: true, priorMonthQualityScore: null, isNewHireGrace: true, asOfDate: '2027-02-01' }))
      .toMatchObject({ rateBps: 1500, qualityFloorApplied: false });
    expect(resolveCommissionRateBps({ effectivePlans90d: 24, serviceCategory: 'pest', isRecurring: true, priorMonthQualityScore: 80, asOfDate: '2027-02-01' }))
      .toMatchObject({ rateBps: 1500, qualityFloorApplied: false });

    // Impossible calendar dates fail closed to 5% floor; May+ 2027 stays active (no Apr 30 pilot drop)
    expect(resolveCommissionRateBps({ effectivePlans90d: 24, serviceCategory: 'pest', isRecurring: true, priorMonthQualityScore: 90, asOfDate: '2027-02-30' }))
      .toMatchObject({ rateBps: 500, cappedBy: 'invalid_date' });
    expect(resolveCommissionRateBps({ effectivePlans90d: 24, serviceCategory: 'pest', isRecurring: true, priorMonthQualityScore: 90, asOfDate: '2027-05-01' }))
      .toMatchObject({ rateBps: 1500, cappedBy: null });

    // Gate enforcement: while GATE_DYNAMIC_SALES_LADDER is dark, sale rate stays flat 5% (never 10%!)
    delete process.env.GATE_DYNAMIC_SALES_LADDER;
    expect(resolveEffectiveCommissionRateForSale({ effectivePlans90d: 24, serviceCategory: 'pest', isRecurring: true, priorMonthQualityScore: 90, asOfDate: '2027-02-01' }))
      .toMatchObject({ rateBps: 500, cappedBy: 'gate_dark' });
    process.env.GATE_DYNAMIC_SALES_LADDER = 'true';
    expect(resolveEffectiveCommissionRateForSale({ effectivePlans90d: 24, serviceCategory: 'pest', isRecurring: true, priorMonthQualityScore: 90, asOfDate: '2027-02-01' }))
      .toMatchObject({ rateBps: 1500, cappedBy: null });
  });

  test('GUARD 3 (Single early-cancel exclusion): cancel before Visit #2 drops out of active count ONCE (no double subtraction)', () => {
    const asOf = '2027-03-15';
    const plans = [
      // 6 active verified recurring plans in rolling 90d
      ...Array.from({ length: 6 }, () => ({ is_recurring: true, accepted_on: '2027-02-01', visit_2_paid_on: null, cancelled_on: null })),
      // 1 plan cancelled AFTER Visit #2 -> stops counting from its cancel day, and is no early cancel
      { is_recurring: true, accepted_on: '2027-01-10', visit_2_paid_on: '2027-02-20', cancelled_on: '2027-03-01', cancel_reason_code: 'price' },
      // 1 non-exempt cancel BEFORE Visit #2 -> drops out of active count ONCE (stays 6, NOT 5!)
      { is_recurring: true, accepted_on: '2027-01-15', visit_2_paid_on: null, cancelled_on: '2027-02-25', cancel_reason_code: 'results_pest' },
      // 2 exempt cancels BEFORE Visit #2 -> drop out without extra penalty
      { is_recurring: true, accepted_on: '2027-01-20', visit_2_paid_on: null, cancelled_on: '2027-03-05', cancel_reason_code: 'moving_or_property_change' },
      { is_recurring: true, accepted_on: '2027-01-22', visit_2_paid_on: null, cancelled_on: '2027-03-06', cancel_reason_code: 'customer_deceased' },
      // 1 one-time + 1 commercial -> ignored by residential recurring ladder count
      { is_recurring: false, service_category: 'one_time', accepted_on: '2027-02-10', visit_2_paid_on: null, cancelled_on: null },
      { is_recurring: true, service_category: 'one_time', accepted_on: '2027-02-11', visit_2_paid_on: null, cancelled_on: null },
      { is_recurring: true, service_category: 'commercial', accepted_on: '2027-02-12', visit_2_paid_on: null, cancelled_on: null },
      { service_category: 'pest', accepted_on: '2027-02-13', visit_2_paid_on: null, cancelled_on: null },
      // 1 plan older than 90 days -> outside rolling window
      { is_recurring: true, accepted_on: '2026-10-01', visit_2_paid_on: null, cancelled_on: null },
    ];
    const res = computeEffectivePlanCount(plans, asOf);
    expect(res).toMatchObject({
      activePlans90d: 6,
      earlyCancels90d: 1,
      exemptCancels90d: 2,
      effectivePlans90d: 6,
      tier: 'pro',
      tierRateBps: 1000,
      nextTier: 'closer',
      plansToNextTier: 6,
    });
    // The day before it cancelled, it counted.
    expect(computeEffectivePlanCount([plans[6]], '2027-02-28').activePlans90d).toBe(1);
    expect(computeEffectivePlanCount([plans[6]], '2027-03-01')).toMatchObject({ activePlans90d: 0, earlyCancels90d: 0 });
  });

  test('GUARD 3B (Offer v11 2-half recurring milestone payout): 50% after Visit #2 paid + 50% after Day 180 active, proportional refund offset, employment check', () => {
    // $558 recurring plan at 15% = $83.70 total ($41.85 Half 1 after Visit #2, $41.85 Half 2 after Day 180)
    const beforeV2 = computeRecurringMilestoneSchedule({
      firstYearValueCents: 55800, rateBps: 1500, day180On: '2027-07-09', visit2PaidOn: null, asOfDate: '2027-02-20',
    });
    expect(beforeV2).toMatchObject({ half1EarnedCents: 0, half2EarnedCents: 0, half1Date: null, half2Date: null });

    const afterV2 = computeRecurringMilestoneSchedule({
      firstYearValueCents: 55800, rateBps: 1500, day180On: '2027-07-09', visit2PaidOn: '2027-02-15', asOfDate: '2027-02-21',
    });
    expect(afterV2).toMatchObject({
      half1EarnedCents: 4185, half2EarnedCents: 0, half1Date: '2027-02-15', half2Date: null, awaitingHalf2Cents: 4185, wageClawbackCents: 0,
    });

    // Past Day 180 WITHOUT explicit active verification -> Half 2 MUST NOT auto-pay!
    const unverifiedDay180 = computeRecurringMilestoneSchedule({
      firstYearValueCents: 55800, rateBps: 1500, day180On: '2027-07-09', visit2PaidOn: '2027-02-15', asOfDate: '2027-07-11',
    });
    expect(unverifiedDay180).toMatchObject({
      half1EarnedCents: 4185, half2EarnedCents: 0, half1Date: '2027-02-15', half2Date: null, awaitingHalf2Cents: 4185,
    });

    // Verified active on Day 180 (visit 1 on 2027-01-10 + 180d = 2027-07-09) -> releases second half ($41.85)
    const afterDay180 = computeRecurringMilestoneSchedule({
      firstYearValueCents: 55800, rateBps: 1500, day180On: '2027-07-09', visit2PaidOn: '2027-02-15',
      day180ActiveVerifiedOn: '2027-07-09', asOfDate: '2027-07-11',
    });
    expect(afterDay180).toMatchObject({
      half1EarnedCents: 4185, half2EarnedCents: 4185, half1Date: '2027-02-15', half2Date: '2027-07-09', awaitingHalf2Cents: 0,
    });

    // Cancelled between Visit #2 and Day 180 (no refund) -> Half 1 kept, Half 2 closes at $0
    const cancelMidTerm = computeRecurringMilestoneSchedule({
      firstYearValueCents: 55800, rateBps: 1500, day180On: '2027-07-09', visit2PaidOn: '2027-02-15', cancelledOn: '2027-05-01', asOfDate: '2027-07-11',
    });
    expect(cancelMidTerm).toMatchObject({ half1EarnedCents: 4185, half2EarnedCents: 0, awaitingHalf2Cents: 0, wageClawbackCents: 0 });

    // Early cancel before Visit #2 -> $0 both halves
    const cancelEarly = computeRecurringMilestoneSchedule({
      firstYearValueCents: 55800, rateBps: 1500, day180On: '2027-07-09', visit2PaidOn: null, cancelledOn: '2027-02-01', asOfDate: '2027-07-11',
    });
    expect(cancelEarly).toMatchObject({ half1EarnedCents: 0, half2EarnedCents: 0 });

    // $400 refund after Visit #2 ($158 kept -> $23.70 earned vs $41.85 paid Half 1) -> reduces Half 1 earned to 2370 ($0 wage clawback)
    const refunded = computeRecurringMilestoneSchedule({
      firstYearValueCents: 55800, refundedCashCents: 40000, rateBps: 1500,
      day180On: '2027-07-09', visit2PaidOn: '2027-02-15', cancelledOn: '2027-04-01', asOfDate: '2027-07-11',
    });
    expect(refunded).toMatchObject({ keptCashCents: 15800, fullCommissionOnKeptCents: 2370, half1EarnedCents: 2370, half2EarnedCents: 0, wageClawbackCents: 0 });

    // Tech left before Day 180 even with active verification -> Half 1 stays 4185, Half 2 pays 0
    const departed = computeRecurringMilestoneSchedule({
      firstYearValueCents: 55800, rateBps: 1500, day180On: '2027-07-09', visit2PaidOn: '2027-02-15',
      day180ActiveVerifiedOn: '2027-07-09', asOfDate: '2027-07-11', employedOnVisit2: true, employedOnDay180: false,
    });
    expect(departed).toMatchObject({ half1EarnedCents: 4185, half2EarnedCents: 0 });

    // Rehired tech (not employed on Visit #2, rehired by Day 180) on a half-refunded plan -> refund ate Half 2 first -> $0 both halves!
    const rehiredHalfRefunded = computeRecurringMilestoneSchedule({
      firstYearValueCents: 55800, refundedCashCents: 27900, rateBps: 1500, day180On: '2027-07-09', visit2PaidOn: '2027-02-15',
      day180ActiveVerifiedOn: '2027-07-09', asOfDate: '2027-07-11', employedOnVisit2: false, employedOnDay180: true,
    });
    expect(rehiredHalfRefunded).toMatchObject({ half1EarnedCents: 0, half2EarnedCents: 0 });
  });

  test('Day 180 counts from visit 1, and a plan with no visit 1 has none', () => {
    expect(day180From('2027-01-12')).toBe('2027-07-11');
    // Accepted long ago and confirmed active, but no visit 1 on record: nothing for the second half.
    expect(computeRecurringMilestoneSchedule({
      firstYearValueCents: 55800, rateBps: 1500, acceptedOn: '2027-01-10', visit2PaidOn: '2027-02-15',
      day180ActiveVerifiedOn: '2027-07-09', asOfDate: '2027-12-31',
    })).toMatchObject({ half1EarnedCents: 4185, half2EarnedCents: 0, half2Date: null });
  });

  test('a mixed quote pays each part at its own rate, and a refund takes the same share off both', () => {
    const plan = {
      firstYearValueCents: 100000, flatValueCents: 40000, rateBps: 1000, day180On: '2027-07-09', visit2PaidOn: '2027-02-15',
      day180ActiveVerifiedOn: '2027-07-09', asOfDate: '2027-07-11',
    };
    // $600 at 10% + $400 at 5% = $80, never $100.
    expect(computeRecurringMilestoneSchedule(plan)).toMatchObject({ fullOriginalCommissionCents: 8000, half1EarnedCents: 4000, half2EarnedCents: 4000 });
    // A quarter of the cash back takes a quarter of the $80.
    expect(computeRecurringMilestoneSchedule({ ...plan, refundedCashCents: 25000 })).toMatchObject({ half1EarnedCents: 4000, half2EarnedCents: 2000 });
  });

  test('GUARD 4 (Annual prepay 50/50 split & proportional refund offset): paid stays paid on Visit #1, unpaid half closes on early cancel, refunds offset future commissions only', () => {
    // $600 annual prepay at 20% = $120 total ($60 at Visit #1, $60 after Visit #2)
    const afterV1 = computeAnnualPrepaySchedule({
      totalCashCents: 60000, rateBps: 2000, visit1Completed: true, visit2CompletedAndActive: false,
      cancelledBeforeVisit2: false, refundedCashCents: 0, alreadyPaidCommissionCents: 0,
    });
    expect(afterV1).toEqual({
      keptCashCents: 60000, fullCommissionOnKeptCents: 12000, unlockedCommissionCents: 6000,
      payableNowCents: 6000, awaitingVisit2Cents: 6000, futureCommissionOffsetCents: 0, wageClawbackCents: 0,
    });

    // Customer cancels before Visit #2 with NO refund: Visit #1 $60 stays paid, unpaid $60 closes ($0 offset, $0 wage clawback)
    const earlyCancelNoRefund = computeAnnualPrepaySchedule({
      totalCashCents: 60000, rateBps: 2000, visit1Completed: true, visit2CompletedAndActive: false,
      cancelledBeforeVisit2: true, refundedCashCents: 0, alreadyPaidCommissionCents: 6000,
    });
    expect(earlyCancelNoRefund).toMatchObject({
      payableNowCents: 0, awaitingVisit2Cents: 0, futureCommissionOffsetCents: 0, wageClawbackCents: 0,
    });

    // Customer cancels before Visit #2 with $450 refund ($150 kept -> $30 earned vs $60 paid): wipes unpaid half + $30 future commission offset ONLY ($0 wage clawback)
    const refundAfterV1 = computeAnnualPrepaySchedule({
      totalCashCents: 60000, rateBps: 2000, visit1Completed: true, visit2CompletedAndActive: false,
      cancelledBeforeVisit2: true, refundedCashCents: 45000, alreadyPaidCommissionCents: 6000,
    });
    expect(refundAfterV1).toEqual({
      keptCashCents: 15000, fullCommissionOnKeptCents: 3000, unlockedCommissionCents: 3000,
      payableNowCents: 0, awaitingVisit2Cents: 0, futureCommissionOffsetCents: 3000, wageClawbackCents: 0,
    });

    // Customer stays active through Visit #2 -> releases remaining $60
    const afterV2 = computeAnnualPrepaySchedule({
      totalCashCents: 60000, rateBps: 2000, visit1Completed: true, visit2CompletedAndActive: true,
      cancelledBeforeVisit2: false, refundedCashCents: 0, alreadyPaidCommissionCents: 6000,
    });
    expect(afterV2).toMatchObject({
      unlockedCommissionCents: 12000, payableNowCents: 6000, awaitingVisit2Cents: 0, futureCommissionOffsetCents: 0,
    });
  });

  test('GUARD 5 (Historical asOfDate, post-Visit#2 cancel & signed shadow delta): future cancels never alter prior snapshots and post-V2 cancel keeps earned second half', async () => {
    // A January sale cancelled in March must STILL count as active on a February 15 snapshot
    const febSnap = computeEffectivePlanCount([
      { is_recurring: true, accepted_on: '2027-01-10', visit_2_paid_on: null, cancelled_on: '2027-03-01', cancel_reason_code: 'results_pest' },
      { is_recurring: true, accepted_on: '2027-03-05', visit_2_paid_on: null, cancelled_on: null },
    ], '2027-02-15');
    expect(febSnap).toMatchObject({ activePlans90d: 1, earlyCancels90d: 0, effectivePlans90d: 1 });

    // Mock DB returning: (1) $600 prepay at 20% paid in full after Visit #2, later cancelled with $0 refund -> $0 offset!
    // (2) $600 prepay at 13% after Visit #1 only -> $39 unlocked vs $60 flat 10% = -$21 signed shadow delta!
    // (3) $600 prepay accepted AFTER asOfDate -> excluded!
    const rows = [
      {
        id: 'a', service_category: 'pest', is_recurring: true, is_annual_prepay: true, locked_rate_bps: 2000,
        accepted_on: '2027-01-05', visit_1_completed_on: '2027-01-06', visit_2_paid_on: '2027-02-10',
        cancelled_on: '2027-02-20', cancel_reason_code: 'price', cancel_exempt: false,
        prepay_total_cash_cents: 60000, prepay_paid_commission_cents: 12000, prepay_refunded_cash_cents: 0,
      },
      {
        id: 'b', service_category: 'mosquito', is_recurring: true, is_annual_prepay: true, locked_rate_bps: 1300,
        accepted_on: '2027-02-15', visit_1_completed_on: '2027-02-16', visit_2_paid_on: null,
        cancelled_on: null, cancel_reason_code: null, cancel_exempt: false,
        prepay_total_cash_cents: 60000, prepay_paid_commission_cents: 3900, prepay_refunded_cash_cents: 0,
      },
      {
        id: 'c', service_category: 'pest', is_recurring: true, is_annual_prepay: true, locked_rate_bps: 2000,
        accepted_on: '2027-03-10', visit_1_completed_on: '2027-03-11', visit_2_paid_on: null,
        cancelled_on: null, cancel_reason_code: null, cancel_exempt: false,
        prepay_total_cash_cents: 60000, prepay_paid_commission_cents: 6000, prepay_refunded_cash_cents: 0,
      },
    ];
    const mockConn = jest.fn(() => {
      const chain = { select: jest.fn(async () => rows) };
      const proxy = new Proxy(chain, { get: (t, p) => (p in t ? t[p] : () => proxy) });
      return proxy;
    });
    mockConn.raw = jest.fn((s) => s);
    const snap = await readTechnicianLadderSnapshot('11111111-1111-4111-8111-111111111111', { asOfDate: '2027-03-01', todayDate: '2027-03-01' }, mockConn);
    // Plan a: unlocked $120 vs flat 5% ($30) = +$90 (+9000); Plan b: unlocked $39 vs flat 5% ($30) = +$9 (+900); net = +$99 (+9900); $0 false offset!
    expect(snap).toMatchObject({
      pendingRefundOffsetCents: 0,
      prepayAwaitingVisit2Cents: 3900,
      shadowDeltaVsFlat10Cents: 9900,
      prepaySummaryLiveOnly: false,
    });

    // Historical snapshot (asOfDate < todayDate) masks live-only cumulative prepay cash totals to prevent future payment/refund leakage
    const historical = await readTechnicianLadderSnapshot('11111111-1111-4111-8111-111111111111', { asOfDate: '2027-02-01', todayDate: '2027-03-01' }, mockConn);
    expect(historical).toMatchObject({
      prepaySummaryLiveOnly: true,
      prepayAwaitingVisit2Cents: null,
      pendingRefundOffsetCents: null,
      shadowDeltaVsFlat10Cents: null,
    });
  });

  test('GUARD 6 (Layer 3 route cancels): dark gate blocks all DB writes, open/uncommitted cases are ignored, accepted offers skipped, and audit rows carry $0 pay impact', async () => {
    const mockDb = jest.fn();
    delete process.env.GATE_DYNAMIC_SALES_LADDER;
    const dark = await recordRouteCancelAudit({
      customerId: '11111111-1111-4111-8111-111111111111',
      resolutionOutcome: 'declined',
      reasonCode: 'price',
      cancelledOn: '2027-02-15',
    }, mockDb);
    expect(dark).toEqual({ logged: false, reason: 'gate_dark', payImpactCents: 0 });
    expect(mockDb).not.toHaveBeenCalled();

    process.env.GATE_DYNAMIC_SALES_LADDER = 'true';
    const uncommitted = await recordRouteCancelAuditForCase(mockDb, {
      id: '22222222-2222-4222-8222-222222222222',
      status: 'open',
      resolution_outcome: 'declined',
    }, { customerId: '11111111-1111-4111-8111-111111111111', families: ['pest'] });
    expect(uncommitted).toBeNull();
    expect(mockDb).not.toHaveBeenCalled();

    const skipped = await recordRouteCancelAudit({
      customerId: '11111111-1111-4111-8111-111111111111',
      resolutionOutcome: 'accepted',
      reasonCode: 'price',
      cancelledOn: '2027-02-15',
    }, mockDb);
    expect(skipped).toEqual({ logged: false, reason: 'retention_offer_accepted', payImpactCents: 0 });
    expect(mockDb).not.toHaveBeenCalled();
  });
});

it('caps recurring tree and shrub plans at 5% flat (Offer v11)', () => {
  const { resolveCommissionRateBps } = require('../services/dynamic-sales-ladder');
  expect(resolveCommissionRateBps({
    effectivePlans90d: 24, serviceCategory: 'tree_shrub', isRecurring: true,
    priorMonthQualityScore: 90, asOfDate: '2027-02-01',
  }).rateBps).toBe(500);
});
