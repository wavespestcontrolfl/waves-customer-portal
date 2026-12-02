'use strict';

const fs = require('fs');
const path = require('path');

jest.mock('../models/db', () => jest.fn());

const {
  timeOfDayBounds,
  hasWeekendInRange,
  hasAgentCommitmentToBook,
  isFlexTimeCallEligible,
  selectAutoDispatchSlotForFlexCall,
  buildFlexTimeNote,
} = require('../services/call-flex-time-booking');
const { callFlexTimeAutoBookLive } = require('../config/feature-gates');

function makeMouseCallExtraction(overrides = {}) {
  return {
    confidence: { overall: 0.9 },
    consent: { do_not_contact_request: false },
    service_request: {
      specific_service_name: 'Waves Assessment',
      primary_service_category: 'rodent',
      ...overrides.service_request,
    },
    scheduling: {
      status: 'requested',
      preferred_time_of_day: 'any',
      requested_date_range_start: '2026-12-01',
      requested_date_range_end: '2026-12-02',
      agent_committed_booking: null,
      scheduling_notes_raw:
        'Caller said any time today or tomorrow was good. Agent said he would find a time for a technician either today or tomorrow and send an SMS confirmation within 30 minutes; no specific time was offered or agreed.',
      ...overrides.scheduling,
    },
    property: overrides.property ?? null,
    meta: {
      call_summary: 'Customer wants mouse service today or tomorrow; agent agreed to schedule and text confirmation.',
      ...overrides.meta,
    },
    ...overrides.top,
  };
}

describe('GATE_CALL_FLEX_TIME_AUTO_BOOK gate', () => {
  const prevEnv = process.env.GATE_CALL_FLEX_TIME_AUTO_BOOK;
  afterEach(() => {
    if (prevEnv === undefined) delete process.env.GATE_CALL_FLEX_TIME_AUTO_BOOK;
    else process.env.GATE_CALL_FLEX_TIME_AUTO_BOOK = prevEnv;
  });

  test('is strict === "true" and defaults dark', () => {
    delete process.env.GATE_CALL_FLEX_TIME_AUTO_BOOK;
    expect(callFlexTimeAutoBookLive()).toBe(false);
    process.env.GATE_CALL_FLEX_TIME_AUTO_BOOK = 'shadow';
    expect(callFlexTimeAutoBookLive()).toBe(false);
    process.env.GATE_CALL_FLEX_TIME_AUTO_BOOK = 'false';
    expect(callFlexTimeAutoBookLive()).toBe(false);
    process.env.GATE_CALL_FLEX_TIME_AUTO_BOOK = 'true';
    expect(callFlexTimeAutoBookLive()).toBe(true);
  });
});

describe('timeOfDayBounds & hasWeekendInRange', () => {
  test('maps morning, afternoon, any/flexible cleanly and fails closed on unknown values', () => {
    expect(timeOfDayBounds('morning')).toEqual({ dayStartHour: 8, dayEndHour: 12, label: 'morning' });
    expect(timeOfDayBounds('afternoon')).toEqual({ dayStartHour: 12, dayEndHour: 17, label: 'afternoon' });
    expect(timeOfDayBounds('any')).toEqual({ dayStartHour: 8, dayEndHour: 17, label: 'any' });
    expect(timeOfDayBounds('flexible')).toEqual({ dayStartHour: 8, dayEndHour: 17, label: 'any' });
    expect(timeOfDayBounds(null)).toEqual({ dayStartHour: 8, dayEndHour: 17, label: 'any' });
    expect(timeOfDayBounds('')).toEqual({ dayStartHour: 8, dayEndHour: 17, label: 'any' });
    expect(timeOfDayBounds('late_evening')).toBeNull();
  });

  test('detects weekend inclusion across range', () => {
    // 2026-12-01 is Tuesday, 2026-12-02 is Wednesday; 2026-12-05 is Saturday
    expect(hasWeekendInRange('2026-12-01', '2026-12-02')).toBe(false);
    expect(hasWeekendInRange('2026-12-04', '2026-12-07')).toBe(true);
  });
});

describe('hasAgentCommitmentToBook & isFlexTimeCallEligible', () => {
  const knownCustomer = {
    id: 'cust-1',
    hasAddress: true,
    addressLine1: '12537 Ryegrass Loop',
    addressCity: 'Parrish',
    addressState: 'FL',
    addressZip: '34219',
  };

  test('admits Rodolpho mouse-call shape with known-customer on-file address', () => {
    const extraction = makeMouseCallExtraction();
    const res = isFlexTimeCallEligible({
      extraction,
      routingResult: {
        allowed: false,
        reason: 'not_confirmed',
        schedulingStatus: 'requested',
        appointmentBlockingFlags: ['address_unverifiable'],
      },
      transcription: 'Agent: We will find a time today or tomorrow and text you confirmation.',
      isMarin: false,
      callDateET: '2026-12-01',
      knownCustomer,
      failOpen: true,
      contactPhone: '+18352102833',
    });
    expect(res).toMatchObject({
      eligible: true,
      dateFrom: '2026-12-01',
      dateTo: '2026-12-02',
      bounds: { dayStartHour: 8, dayEndHour: 17, label: 'any' },
      originalReason: 'not_confirmed',
      usesOnFileAddress: true,
    });
  });

  test('rejects Eric Ramon conditional callback phrase', () => {
    const extraction = makeMouseCallExtraction({
      scheduling: {
        status: 'requested',
        preferred_time_of_day: 'any',
        requested_date_range_start: '2026-12-01',
        requested_date_range_end: '2026-12-01',
        scheduling_notes_raw: 'Agent said tech will call caller back if he feels like he has a solution.',
      },
    });
    expect(hasAgentCommitmentToBook(
      extraction,
      'Agent: He will call you if he feels like he got a solution.',
    )).toBe(false);
    const res = isFlexTimeCallEligible({
      extraction,
      routingResult: { allowed: false, reason: 'not_confirmed', schedulingStatus: 'requested' },
      transcription: "He'll call you if he feels like he's got a solution.",
      callDateET: '2026-12-01',
      addressValidation: { status: 'validated_accept', inServiceArea: true },
    });
    expect(res).toEqual({ eligible: false, reason: 'no_agent_booking_commitment' });
  });

  test('rejects low-confidence extraction even when rescued from triage_flags without known customer', () => {
    const extraction = makeMouseCallExtraction({
      top: { confidence: { overall: 0.45 } },
    });
    const res = isFlexTimeCallEligible({
      extraction,
      routingResult: { allowed: false, reason: 'triage_flags', appointmentBlockingFlags: [] },
      callDateET: '2026-12-01',
      addressValidation: { status: 'validated_accept', inServiceArea: true },
    });
    expect(res).toEqual({ eligible: false, reason: 'low_confidence' });
  });

  test('rejects calendar rollover dates, >7 day range, past dates, and Marin calls', () => {
    const av = { status: 'validated_accept', inServiceArea: true };
    const routing = { allowed: false, reason: 'confirmed_without_start_time' };

    expect(isFlexTimeCallEligible({
      extraction: makeMouseCallExtraction(),
      routingResult: routing,
      isMarin: true,
      callDateET: '2026-12-01',
      addressValidation: av,
    })).toEqual({ eligible: false, reason: 'marin_call' });

    expect(isFlexTimeCallEligible({
      extraction: makeMouseCallExtraction({
        scheduling: { requested_date_range_start: '2026-02-31', requested_date_range_end: '2026-03-02' },
      }),
      routingResult: routing,
      callDateET: '2026-02-28',
      addressValidation: av,
    })).toEqual({ eligible: false, reason: 'invalid_or_wide_date_range' });

    expect(isFlexTimeCallEligible({
      extraction: makeMouseCallExtraction({
        scheduling: { requested_date_range_start: '2026-12-01', requested_date_range_end: '2026-12-15' },
      }),
      routingResult: routing,
      callDateET: '2026-12-01',
      addressValidation: av,
    })).toEqual({ eligible: false, reason: 'invalid_or_wide_date_range' });

    expect(isFlexTimeCallEligible({
      extraction: makeMouseCallExtraction({
        scheduling: { requested_date_range_start: '2026-11-30', requested_date_range_end: '2026-12-01' },
      }),
      routingResult: routing,
      callDateET: '2026-12-01',
      addressValidation: av,
    })).toEqual({ eligible: false, reason: 'past_date_range' });
  });
});

describe('selectAutoDispatchSlotForFlexCall', () => {
  test('selects first eligible slot honoring morning/afternoon bounds, 60m same-day buffer, and active capabilities', async () => {
    // 2026-12-01 at 12:50 PM ET -> 17:50 UTC
    const now = new Date('2026-12-01T17:50:00.000Z');
    const findCalls = [];
    const capMap = new Map([
      ['tech-deactivated:rodent', { level: 'qualified', active: false }],
      ['tech-adam:rodent', { level: 'qualified', active: true }],
    ]);
    const res = await selectAutoDispatchSlotForFlexCall({
      lat: 27.5532416,
      lng: -82.4166095,
      durationMinutes: 60,
      serviceType: 'Waves Assessment',
      dateFrom: '2026-12-01',
      dateTo: '2026-12-02',
      preferredTimeOfDay: 'any',
      now,
      capabilityCategoryFn: () => 'rodent',
      loadCapabilityMapFn: async () => capMap,
      makeCapabilityFnImpl: (m) => (t, cat) => {
        const row = m.get(`${t}:${cat}`);
        if (!row) return 'missing';
        return row.active === false ? 'deactivated' : row.level;
      },
      findAvailableSlotsFn: async (opts) => {
        findCalls.push(opts);
        return {
          slots: [
            // Too soon (< 60 min from 12:50 PM ET -> 13:00 is only 10 min away)
            { rank: 1, date: '2026-12-01', start_time: '13:00', end_time: '14:00', technician: { id: 'tech-adam' }, score: 1 },
            // Off-hour window (must skip)
            { rank: 2, date: '2026-12-01', start_time: '14:30', end_time: '15:30', technician: { id: 'tech-adam' }, score: 2 },
            // Deactivated tech for rodent (must skip)
            { rank: 3, date: '2026-12-01', start_time: '15:00', end_time: '16:00', technician: { id: 'tech-deactivated' }, score: 3 },
            // Valid afternoon opening on Dec 2 for qualified tech
            { rank: 4, date: '2026-12-02', start_time: '16:00', end_time: '17:00', technician: { id: 'tech-adam' }, score: 4.5 },
          ],
        };
      },
    });

    expect(findCalls[0]).toMatchObject({
      dateFrom: '2026-12-01',
      dateTo: '2026-12-02',
      dayStartHour: 8,
      dayEndHour: 17,
      includeWeekends: false,
    });
    expect(res).toEqual({
      reason: 'selected',
      slot: {
        date: '2026-12-02',
        windowStart: '16:00',
        windowEnd: '17:00',
        technicianId: 'tech-adam',
        rank: 4,
        score: 4.5,
        dateFrom: '2026-12-01',
        dateTo: '2026-12-02',
        preferredTimeOfDay: 'any',
      },
    });
  });

  test('fails closed when capability map fails to load or no slots fit bounds', async () => {
    const failedCap = await selectAutoDispatchSlotForFlexCall({
      lat: 27.55,
      lng: -82.41,
      dateFrom: '2026-12-02',
      dateTo: '2026-12-02',
      preferredTimeOfDay: 'morning',
      loadCapabilityMapFn: async () => { throw new Error('db down'); },
      makeCapabilityFnImpl: () => () => 'qualified',
    });
    expect(failedCap).toEqual({ slot: null, reason: 'capability_load_failed' });

    const outOfWindow = await selectAutoDispatchSlotForFlexCall({
      lat: 27.55,
      lng: -82.41,
      dateFrom: '2026-12-02',
      dateTo: '2026-12-02',
      preferredTimeOfDay: 'morning',
      now: new Date('2026-12-01T17:00:00.000Z'),
      capabilityCategoryFn: () => 'pest',
      loadCapabilityMapFn: async () => new Map(),
      makeCapabilityFnImpl: () => () => 'qualified',
      findAvailableSlotsFn: async () => ({
        slots: [{ rank: 1, date: '2026-12-02', start_time: '13:00', end_time: '14:00', technician: { id: 't1' } }],
      }),
    });
    expect(outOfWindow).toEqual({ slot: null, reason: 'no_eligible_slot' });
  });

  test('formats buildFlexTimeNote cleanly', () => {
    expect(buildFlexTimeNote({
      date: '2026-12-02',
      windowStart: '16:00',
      dateFrom: '2026-12-01',
      dateTo: '2026-12-02',
      preferredTimeOfDay: 'any',
    })).toBe('[AI auto-booked flex window: agreed 2026-12-01..2026-12-02 (any); auto-dispatch picked 2026-12-02 16:00.]');
    expect(buildFlexTimeNote(null)).toBeNull();
  });
});

describe('call-recording-processor wiring contracts', () => {
  test('wires GATE_CALL_FLEX_TIME_AUTO_BOOK and preserves customer_asked_time assessment distinction', () => {
    const src = fs.readFileSync(path.join(__dirname, '../services/call-recording-processor.js'), 'utf8');
    expect(src).toContain('callFlexTimeAutoBookLive');
    expect(src).toContain('prepareFlexBookingForCall');
    expect(src).toContain('customer_asked_time: isAssessmentServiceRow(callBookingCatalogRow)');
    // Verify call-makeup-move contract anchor remains intact
    expect(src).toContain('} else if (extracted.appointment_confirmed && extracted.preferred_date_time && customerId && hasSpecificTime && canCreateAppointmentFromCall) {\n      // Declared OUTSIDE the try');
  });
});
