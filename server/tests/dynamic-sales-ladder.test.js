'use strict';

jest.mock('../models/db', () => jest.fn());

const {
  PILOT_END_DATE,
  STARTER_FLOOR_BPS,
  dynamicLadderLive,
  computeEffectivePlanCount,
  resolveCommissionRateBps,
  resolveEffectiveCommissionRateForSale,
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

  test('GUARD 2 (First-dollar 10/13/16/20 ladder & zero cliff): pays from Plan #1 and applies service caps + 80+ quality floor', () => {
    expect(PILOT_END_DATE).toBe('2027-04-30');
    // Zero cliff: Plan #1 pays 10%, 5 pays 13%, 12 pays 16%, 24 pays 20% on Pest & Mosquito (with 80+ quality score & explicit isRecurring: true)
    expect(resolveCommissionRateBps({ effectivePlans90d: 0, serviceCategory: 'pest', isRecurring: true, priorMonthQualityScore: 85, asOfDate: '2027-02-01' })).toMatchObject({ rateBps: 1000, tier: 'starter' });
    expect(resolveCommissionRateBps({ effectivePlans90d: 5, serviceCategory: 'pest', isRecurring: true, priorMonthQualityScore: 85, asOfDate: '2027-02-01' })).toMatchObject({ rateBps: 1300, tier: 'builder' });
    expect(resolveCommissionRateBps({ effectivePlans90d: 12, serviceCategory: 'mosquito', isRecurring: true, priorMonthQualityScore: 90, asOfDate: '2027-02-01' })).toMatchObject({ rateBps: 1600, tier: 'closer' });
    expect(resolveCommissionRateBps({ effectivePlans90d: 24, serviceCategory: 'pest', isRecurring: true, priorMonthQualityScore: 92, asOfDate: '2027-02-01' })).toMatchObject({ rateBps: 2000, tier: 'top_producer' });

    // Capital lock: Lawn capped at 13% even at Top Producer (24+ plans)
    expect(resolveCommissionRateBps({ effectivePlans90d: 30, serviceCategory: 'lawn', isRecurring: true, priorMonthQualityScore: 90, asOfDate: '2027-02-01' }))
      .toMatchObject({ rateBps: 1300, cappedBy: 'lawn_cap' });

    // Capital lock: Commercial, one-time, omitted, or string isRecurring stay flat 10%
    expect(resolveCommissionRateBps({ effectivePlans90d: 30, serviceCategory: 'commercial', isRecurring: true, priorMonthQualityScore: 90, asOfDate: '2027-02-01' }))
      .toMatchObject({ rateBps: 1000, cappedBy: 'service_flat_10' });
    expect(resolveCommissionRateBps({ effectivePlans90d: 30, serviceCategory: 'pest', isRecurring: false, priorMonthQualityScore: 90, asOfDate: '2027-02-01' }))
      .toMatchObject({ rateBps: 1000, cappedBy: 'service_flat_10' });
    expect(resolveCommissionRateBps({ effectivePlans90d: 30, serviceCategory: 'pest', isRecurring: 'false', priorMonthQualityScore: 90, asOfDate: '2027-02-01' }))
      .toMatchObject({ rateBps: 1000, cappedBy: 'service_flat_10' });

    // Zero $0 cliff: sub-80, missing, or malformed quality scores drop to 10% Starter floor (only explicit isNewHireGrace bypasses missing score)
    expect(resolveCommissionRateBps({ effectivePlans90d: 24, serviceCategory: 'pest', isRecurring: true, priorMonthQualityScore: 79, asOfDate: '2027-02-01' }))
      .toMatchObject({ rateBps: STARTER_FLOOR_BPS, qualityFloorApplied: true, cappedBy: 'quality_floor_10' });
    expect(resolveCommissionRateBps({ effectivePlans90d: 24, serviceCategory: 'pest', isRecurring: true, priorMonthQualityScore: null, asOfDate: '2027-02-01' }))
      .toMatchObject({ rateBps: STARTER_FLOOR_BPS, qualityFloorApplied: true, cappedBy: 'quality_floor_10' });
    expect(resolveCommissionRateBps({ effectivePlans90d: 24, serviceCategory: 'pest', isRecurring: true, priorMonthQualityScore: 'bad', asOfDate: '2027-02-01' }))
      .toMatchObject({ rateBps: STARTER_FLOOR_BPS, qualityFloorApplied: true, cappedBy: 'quality_floor_10' });
    expect(resolveCommissionRateBps({ effectivePlans90d: 24, serviceCategory: 'pest', isRecurring: true, priorMonthQualityScore: null, isNewHireGrace: true, asOfDate: '2027-02-01' }))
      .toMatchObject({ rateBps: 2000, qualityFloorApplied: false });
    expect(resolveCommissionRateBps({ effectivePlans90d: 24, serviceCategory: 'pest', isRecurring: true, priorMonthQualityScore: 80, asOfDate: '2027-02-01' }))
      .toMatchObject({ rateBps: 2000, qualityFloorApplied: false });

    // Pilot cutoff: after April 30, 2027 reverts to 10% unless explicitly extended === true; impossible calendar dates (e.g. Feb 30) fail closed
    expect(resolveCommissionRateBps({ effectivePlans90d: 24, serviceCategory: 'pest', isRecurring: true, priorMonthQualityScore: 90, asOfDate: '2027-05-01' }))
      .toMatchObject({ rateBps: 1000, cappedBy: 'pilot_ended' });
    expect(resolveCommissionRateBps({ effectivePlans90d: 24, serviceCategory: 'pest', isRecurring: true, priorMonthQualityScore: 90, asOfDate: '2027-05-01', pilotExtended: 'yes' }))
      .toMatchObject({ rateBps: 1000, cappedBy: 'pilot_ended' });
    expect(resolveCommissionRateBps({ effectivePlans90d: 24, serviceCategory: 'pest', isRecurring: true, priorMonthQualityScore: 90, asOfDate: '2027-02-30' }))
      .toMatchObject({ rateBps: 1000, cappedBy: 'invalid_date' });
    expect(resolveCommissionRateBps({ effectivePlans90d: 24, serviceCategory: 'pest', isRecurring: true, priorMonthQualityScore: 90, asOfDate: '2027-05-01', pilotExtended: true }))
      .toMatchObject({ rateBps: 2000, cappedBy: null });

    // Gate enforcement: while GATE_DYNAMIC_SALES_LADDER is dark, sale rate stays flat 10%
    delete process.env.GATE_DYNAMIC_SALES_LADDER;
    expect(resolveEffectiveCommissionRateForSale({ effectivePlans90d: 24, serviceCategory: 'pest', isRecurring: true, priorMonthQualityScore: 90, asOfDate: '2027-02-01' }))
      .toMatchObject({ rateBps: 1000, cappedBy: 'gate_dark' });
    process.env.GATE_DYNAMIC_SALES_LADDER = 'true';
    expect(resolveEffectiveCommissionRateForSale({ effectivePlans90d: 24, serviceCategory: 'pest', isRecurring: true, priorMonthQualityScore: 90, asOfDate: '2027-02-01' }))
      .toMatchObject({ rateBps: 2000, cappedBy: null });
  });

  test('GUARD 3 (Visit #2 early-cancel count guard): non-exempt cancel before Visit #2 drops & subtracts 1; moves/home sales/deaths do not subtract', () => {
    const asOf = '2027-03-15';
    const plans = [
      // 6 active verified recurring plans in rolling 90d
      ...Array.from({ length: 6 }, () => ({ is_recurring: true, accepted_on: '2027-02-01', visit_2_paid_on: null, cancelled_on: null })),
      // 1 plan cancelled AFTER Visit #2 -> still counts as an active 90d plan (+1 => 7 active)
      { is_recurring: true, accepted_on: '2027-01-10', visit_2_paid_on: '2027-02-20', cancelled_on: '2027-03-01', cancel_reason_code: 'price' },
      // 1 non-exempt cancel BEFORE Visit #2 -> leaves count AND subtracts 1 for 90 days (7 - 1 = 6)
      { is_recurring: true, accepted_on: '2027-01-15', visit_2_paid_on: null, cancelled_on: '2027-02-25', cancel_reason_code: 'results_pest' },
      // 1 exempt cancel (customer moved) BEFORE Visit #2 -> leaves count WITHOUT subtracting 1
      { is_recurring: true, accepted_on: '2027-01-20', visit_2_paid_on: null, cancelled_on: '2027-03-05', cancel_reason_code: 'moving_or_property_change' },
      // 1 exempt cancel (home sold / deceased) BEFORE Visit #2 -> leaves count WITHOUT subtracting 1
      { is_recurring: true, accepted_on: '2027-01-22', visit_2_paid_on: null, cancelled_on: '2027-03-06', cancel_reason_code: 'customer_deceased' },
      // 1 one-time sale (even if is_recurring accidentally true) + 1 commercial sale -> ignored by residential recurring ladder count
      { is_recurring: false, service_category: 'one_time', accepted_on: '2027-02-10', visit_2_paid_on: null, cancelled_on: null },
      { is_recurring: true, service_category: 'one_time', accepted_on: '2027-02-11', visit_2_paid_on: null, cancelled_on: null },
      { is_recurring: true, service_category: 'commercial', accepted_on: '2027-02-12', visit_2_paid_on: null, cancelled_on: null },
      { service_category: 'pest', accepted_on: '2027-02-13', visit_2_paid_on: null, cancelled_on: null },
      // 1 plan older than 90 days -> falls outside rolling window
      { is_recurring: true, accepted_on: '2026-10-01', visit_2_paid_on: null, cancelled_on: null },
    ];
    const res = computeEffectivePlanCount(plans, asOf);
    expect(res).toMatchObject({
      activePlans90d: 7,
      earlyCancels90d: 1,
      exemptCancels90d: 2,
      effectivePlans90d: 6,
      tier: 'builder',
      tierRateBps: 1300,
      nextTier: 'closer',
      plansToNextTier: 6,
    });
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
    // Plan a: unlocked $120 vs flat10 $60 = +$60 (+6000); Plan b: unlocked $39 vs flat10 $60 = -$21 (-2100); net = +$39 (+3900); $0 false offset!
    expect(snap).toMatchObject({
      pendingRefundOffsetCents: 0,
      prepayAwaitingVisit2Cents: 3900,
      shadowDeltaVsFlat10Cents: 3900,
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

it('caps recurring tree and shrub plans at the lawn rate', () => {
  const { resolveCommissionRateBps } = require('../services/dynamic-sales-ladder');
  expect(resolveCommissionRateBps({
    effectivePlans90d: 24, serviceCategory: 'tree_shrub', isRecurring: true,
    priorMonthQualityScore: 90, asOfDate: '2027-02-01',
  }).rateBps).toBe(1300);
});
