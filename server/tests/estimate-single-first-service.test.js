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
    expect(profile.serviceLabel).toBe('Pest Control');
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
