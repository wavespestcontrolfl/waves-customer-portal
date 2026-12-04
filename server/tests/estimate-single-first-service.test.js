/**
 * Guard tests for single-service first-visit choice on multi-service estimates
 * (owner ruling 2026-12-04: no double appointments; let customer pick which service goes first).
 */
const {
  resolveEstimateSlotProfile,
  _internals,
} = require('../services/estimate-slot-availability');

describe('multi-service single-first-visit choice (no double appointments)', () => {
  const prevCombined = process.env.GATE_VISIT_COMBINED_CAPACITY;

  beforeEach(() => {
    process.env.GATE_VISIT_COMBINED_CAPACITY = 'false';
  });

  afterAll(() => {
    if (prevCombined === undefined) delete process.env.GATE_VISIT_COMBINED_CAPACITY;
    else process.env.GATE_VISIT_COMBINED_CAPACITY = prevCombined;
  });

  const bundledEstimate = {
    id: 'est-sean-1',
    service_interest: 'Lawn Care + Pest Control',
    estimate_data: {
      engineResult: {
        lineItems: [
          { service: 'lawn_care', name: 'Lawn Care', annual: 744, visitsPerYear: 9 },
          { service: 'pest_control', name: 'Pest Control', annual: 516, visitsPerYear: 4 },
        ],
      },
    },
  };

  it('exposes firstVisitChoices, defaults to pest_control, and keeps a 60m single-service slot instead of 120m', () => {
    const profile = resolveEstimateSlotProfile(bundledEstimate, { serviceMode: 'recurring' });
    expect(profile.reservationServiceMix).toBeUndefined();
    expect(profile.durationMinutes).toBe(60);
    expect(profile.selectedFirstService).toBe('pest_control');
    expect(profile.firstVisitChoices).toEqual([
      { service: 'lawn_care', label: 'Lawn Care' },
      { service: 'pest_control', label: 'Pest Control' },
    ]);
    if (_internals?.appointmentServicesFor) {
      const booked = _internals.appointmentServicesFor(profile);
      expect(booked).toHaveLength(1);
      expect(booked[0].service).toBe('pest_control');
    }
  });

  it('switches to lawn_care when firstVisitService=lawn_care is requested', () => {
    const profile = resolveEstimateSlotProfile(bundledEstimate, {
      serviceMode: 'recurring',
      firstVisitService: 'lawn_care',
    });
    expect(profile.durationMinutes).toBe(60);
    expect(profile.selectedFirstService).toBe('lawn_care');
    expect(profile.serviceLabel).toBe('Lawn Care');
    if (_internals?.appointmentServicesFor) {
      const booked = _internals.appointmentServicesFor(profile);
      expect(booked).toHaveLength(1);
      expect(booked[0].service).toBe('lawn_care');
    }
  });

  it('falls back to default when an unknown firstVisitService is passed', () => {
    const profile = resolveEstimateSlotProfile(bundledEstimate, {
      serviceMode: 'recurring',
      firstVisitService: 'nonexistent_service',
    });
    expect(profile.selectedFirstService).toBe('pest_control');
    expect(profile.durationMinutes).toBe(60);
  });
});

describe('resolveSingleFirstVisitBilling (bill when done for pay-per-visit bundles)', () => {
  const { resolveSingleFirstVisitBilling } = require('../routes/estimate-public');
  const rows = [
    { service: 'lawn_care', name: 'Lawn Care', amount: 82.67 },
    { service: 'pest_control', name: 'Pest Control', amount: 129.00 },
  ];
  const planCreditSlice = { label: 'Bundle Credit', firstVisitSlice: 25, rowSlices: [10, 15] };

  it('bills ONLY the held first service (trusting the hold over conflicting body) and preserves $0 credited rows', () => {
    const lawnFirst = resolveSingleFirstVisitBilling({
      combinedCapacityLive: false,
      treatAsOneTime: false,
      tierBillsMonthly: false,
      billingTerm: 'per_application',
      firstApplicationRowAmounts: rows,
      acceptPlanCreditSlice: planCreditSlice,
      firstVisitService: 'pest_control',
      reservationRow: { service_key_snapshot: 'lawn_care_9', service_type: 'Lawn Care' },
    });
    expect(lawnFirst).toMatchObject({
      serviceKey: 'lawn_care',
      amount: 82.67,
      rowSlice: 10,
    });

    const pestFromHold = resolveSingleFirstVisitBilling({
      combinedCapacityLive: false,
      treatAsOneTime: false,
      tierBillsMonthly: false,
      billingTerm: 'per_application',
      firstApplicationRowAmounts: rows,
      acceptPlanCreditSlice: planCreditSlice,
      firstVisitService: '',
      reservationRow: { service_key_snapshot: 'pest_quarterly', service_type: 'Pest Control' },
    });
    expect(pestFromHold).toMatchObject({
      serviceKey: 'pest_control',
      amount: 129.00,
      rowSlice: 15,
    });

    const zeroCredited = resolveSingleFirstVisitBilling({
      combinedCapacityLive: false,
      treatAsOneTime: false,
      tierBillsMonthly: false,
      billingTerm: 'per_application',
      firstApplicationRowAmounts: [
        { service: 'lawn_care', name: 'Lawn Care', amount: 0 },
        { service: 'pest_control', name: 'Pest Control', amount: 129.00 },
      ],
      acceptPlanCreditSlice: planCreditSlice,
      firstVisitService: 'lawn_care',
      reservationRow: { service_key_snapshot: 'lawn_care_9', service_type: 'Lawn Care' },
    });
    expect(zeroCredited).toMatchObject({ serviceKey: 'lawn_care', amount: 0 });

    const termiteWithRental = resolveSingleFirstVisitBilling({
      combinedCapacityLive: false,
      treatAsOneTime: false,
      tierBillsMonthly: false,
      billingTerm: 'per_application',
      firstApplicationRowAmounts: [
        { service: 'pest_control', name: 'Pest Control', amount: 129.00 },
        { service: 'termite_bait', name: 'Termite Bait', amount: 120.00 },
        { service: 'termite_bait', name: 'Termite Station Rental', amount: 15.00 },
      ],
      acceptPlanCreditSlice: { label: 'Bundle Credit', firstVisitSlice: 25, rowSlices: [10, 12, 3] },
      firstVisitService: 'termite_bait',
      reservationRow: { service_key_snapshot: 'termite_bait', service_type: 'Termite Bait' },
    });
    expect(termiteWithRental).toMatchObject({
      serviceKey: 'termite_bait',
      amount: 135.00,
      rowSlice: 15.00,
    });
  });

  it('returns null when combined capacity is live, when no reservationRow exists, or for one-time/monthly/prepay', () => {
    expect(resolveSingleFirstVisitBilling({
      combinedCapacityLive: false,
      treatAsOneTime: false,
      tierBillsMonthly: false,
      billingTerm: 'per_application',
      firstApplicationRowAmounts: rows,
      acceptPlanCreditSlice: planCreditSlice,
      firstVisitService: 'lawn_care',
      reservationRow: null,
    })).toBeNull();
    expect(resolveSingleFirstVisitBilling({
      combinedCapacityLive: true,
      treatAsOneTime: false,
      tierBillsMonthly: false,
      billingTerm: 'per_application',
      firstApplicationRowAmounts: rows,
      acceptPlanCreditSlice: planCreditSlice,
      firstVisitService: 'lawn_care',
      reservationRow: { service_key_snapshot: 'lawn_care_9', service_type: 'Lawn Care' },
    })).toBeNull();
    expect(resolveSingleFirstVisitBilling({
      combinedCapacityLive: false,
      treatAsOneTime: false,
      tierBillsMonthly: true,
      billingTerm: 'monthly',
      firstApplicationRowAmounts: rows,
      acceptPlanCreditSlice: planCreditSlice,
      firstVisitService: 'lawn_care',
      reservationRow: { service_key_snapshot: 'lawn_care_9', service_type: 'Lawn Care' },
    })).toBeNull();
  });
});
