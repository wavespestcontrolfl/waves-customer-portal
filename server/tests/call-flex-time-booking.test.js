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
  prepareFlexBookingForCall,
  buildFlexTimeNote,
} = require('../services/call-flex-time-booking');
const { callFlexTimeAutoBookLive } = require('../config/feature-gates');

function makeFlexExtraction(overrides = {}) {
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
        'Caller said any time today or tomorrow works. Agent said he would find a time for a technician either today or tomorrow and send an SMS confirmation within 30 minutes; no specific time was offered or agreed.',
      ...overrides.scheduling,
    },
    property: overrides.property ?? null,
    meta: {
      call_summary: 'Caller requested mouse assessment today or tomorrow; agent agreed to schedule and text confirmation.',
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
  test('maps explicit preferences and fails closed on missing, blank, or unknown values', () => {
    expect(timeOfDayBounds('morning')).toEqual({ dayStartHour: 8, dayEndHour: 12, label: 'morning' });
    expect(timeOfDayBounds('afternoon')).toEqual({ dayStartHour: 12, dayEndHour: 17, label: 'afternoon' });
    expect(timeOfDayBounds('any')).toEqual({ dayStartHour: 8, dayEndHour: 17, label: 'any' });
    expect(timeOfDayBounds('flexible')).toEqual({ dayStartHour: 8, dayEndHour: 17, label: 'any' });
    expect(timeOfDayBounds(null)).toBeNull();
    expect(timeOfDayBounds('')).toBeNull();
    expect(timeOfDayBounds('late_evening')).toBeNull();
  });

  test('detects weekend inclusion across range', () => {
    expect(hasWeekendInRange('2026-12-01', '2026-12-02')).toBe(false);
    expect(hasWeekendInRange('2026-12-04', '2026-12-07')).toBe(true);
  });
});

describe('hasAgentCommitmentToBook & isFlexTimeCallEligible', () => {
  const syntheticCustomer = {
    id: 'cust-synth-1',
    hasAddress: true,
    addressLine1: '100 Palm Test Blvd',
    addressCity: 'Bradenton',
    addressState: 'FL',
    addressZip: '34205',
  };

  test('admits requested flex range call with known-customer on-file address and affirmative agent commitment', () => {
    const extraction = makeFlexExtraction();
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
      knownCustomer: syntheticCustomer,
      failOpen: true,
      contactPhone: '+19415550101',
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

  test('rejects caller-only question and missing time preference', () => {
    const callerOnlyQuestion = makeFlexExtraction({
      scheduling: {
        status: 'requested',
        preferred_time_of_day: 'any',
        requested_date_range_start: '2026-12-01',
        requested_date_range_end: '2026-12-02',
        agent_committed_booking: false,
        scheduling_notes_raw: 'Caller asked if tech could come today or tomorrow.',
      },
      meta: { call_summary: 'Caller asked for a window; agent took message.' },
    });
    expect(hasAgentCommitmentToBook(
      callerOnlyQuestion,
      'Caller: Can you find a time tomorrow?\nAgent: I will pass the message along.',
    )).toBe(false);

    const callerAskedSummary = makeFlexExtraction({
      scheduling: {
        status: 'requested',
        preferred_time_of_day: 'any',
        requested_date_range_start: '2026-12-01',
        requested_date_range_end: '2026-12-02',
        agent_committed_booking: null,
        scheduling_notes_raw: 'Caller asked Waves to find a time.',
      },
      meta: { call_summary: 'Caller asked Waves to find a time.' },
    });
    expect(hasAgentCommitmentToBook(callerAskedSummary, 'Caller: Can you find a time?')).toBe(false);

    const definiteFalse = makeFlexExtraction({
      scheduling: {
        status: 'requested',
        preferred_time_of_day: 'any',
        requested_date_range_start: '2026-12-01',
        requested_date_range_end: '2026-12-02',
        definite_commitment: false,
        scheduling_notes_raw: 'Agent said he would find a time.',
      },
    });
    expect(hasAgentCommitmentToBook(definiteFalse, 'Agent: We will find a time.')).toBe(false);

    const afternoonSubPhrase = makeFlexExtraction({
      scheduling: {
        status: 'requested',
        preferred_time_of_day: null,
        requested_date_range_start: '2026-12-02',
        requested_date_range_end: '2026-12-02',
        scheduling_notes_raw: 'Caller available any time in the afternoon; agent agreed to book.',
      },
    });
    expect(isFlexTimeCallEligible({
      extraction: afternoonSubPhrase,
      routingResult: { allowed: false, reason: 'not_confirmed', schedulingStatus: 'requested' },
      transcription: 'Agent: We will book you for the afternoon.',
      callDateET: '2026-12-01',
      addressValidation: { status: 'validated_accept', inServiceArea: true },
    })).toMatchObject({ eligible: true, bounds: { dayStartHour: 12, dayEndHour: 17, label: 'afternoon' } });

    const negatedMorning = makeFlexExtraction({
      scheduling: {
        status: 'requested',
        preferred_time_of_day: null,
        requested_date_range_start: '2026-12-02',
        requested_date_range_end: '2026-12-02',
        scheduling_notes_raw: 'Morning does not work; agent will book another day.',
      },
    });
    expect(isFlexTimeCallEligible({
      extraction: negatedMorning,
      routingResult: { allowed: false, reason: 'not_confirmed', schedulingStatus: 'requested' },
      transcription: 'Agent: We will book you.',
      callDateET: '2026-12-01',
      addressValidation: { status: 'validated_accept', inServiceArea: true },
    })).toEqual({ eligible: false, reason: 'unsupported_time_of_day' });

    const noTimeWindow = makeFlexExtraction({
      scheduling: {
        status: 'requested',
        preferred_time_of_day: null,
        requested_date_range_start: '2026-12-02',
        requested_date_range_end: '2026-12-02',
        scheduling_notes_raw: 'Caller asked about service on Wednesday.',
      },
    });
    expect(isFlexTimeCallEligible({
      extraction: noTimeWindow,
      routingResult: { allowed: false, reason: 'not_confirmed', schedulingStatus: 'requested' },
      transcription: 'Agent: Let us look at Wednesday.',
      callDateET: '2026-12-01',
      addressValidation: { status: 'validated_accept', inServiceArea: true },
    })).toEqual({ eligible: false, reason: 'unsupported_time_of_day' });
  });

  test('rejects conditional tech callback without booking agreement', () => {
    const extraction = makeFlexExtraction({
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
      transcription: "Agent: He'll call you if he feels like he's got a solution.",
      callDateET: '2026-12-01',
      addressValidation: { status: 'validated_accept', inServiceArea: true },
    });
    expect(res).toEqual({ eligible: false, reason: 'no_agent_booking_commitment' });
  });

  test('rejects low-confidence extraction even for known customer rescued from triage_flags', () => {
    const extraction = makeFlexExtraction({
      top: { confidence: { overall: 0.45 } },
    });
    expect(isFlexTimeCallEligible({
      extraction,
      routingResult: { allowed: false, reason: 'triage_flags', appointmentBlockingFlags: [] },
      callDateET: '2026-12-01',
      addressValidation: { status: 'validated_accept', inServiceArea: true },
    })).toEqual({ eligible: false, reason: 'low_confidence' });

    expect(isFlexTimeCallEligible({
      extraction,
      routingResult: { allowed: false, reason: 'triage_flags', appointmentBlockingFlags: ['address_unverifiable'] },
      callDateET: '2026-12-01',
      knownCustomer: syntheticCustomer,
      failOpen: true,
    })).toEqual({ eligible: false, reason: 'low_confidence' });
  });

  test('rejects cross-sentence false staff attribution, negated commitments, and split day-windows', () => {
    const splitSentences = makeFlexExtraction({
      scheduling: {
        status: 'requested',
        preferred_time_of_day: 'any',
        requested_date_range_start: '2026-12-01',
        requested_date_range_end: '2026-12-02',
        scheduling_notes_raw: 'Caller asked us to book it. Agent said someone would call back.',
      },
      meta: { call_summary: 'Caller asked us to book it. Agent said someone would call back.' },
    });
    expect(hasAgentCommitmentToBook(
      splitSentences,
      'Caller: Can you book it?\nAgent: Someone will follow up.',
    )).toBe(false);

    const negatedAgent = makeFlexExtraction({
      scheduling: {
        status: 'requested',
        preferred_time_of_day: 'any',
        requested_date_range_start: '2026-12-01',
        requested_date_range_end: '2026-12-02',
        scheduling_notes_raw: "Agent said I can't book you right now, let me find a time later.",
      },
    });
    expect(hasAgentCommitmentToBook(
      negatedAgent,
      "Agent: I can't book you right now.",
    )).toBe(false);

    const mixedDayWindows = makeFlexExtraction({
      scheduling: {
        status: 'requested',
        preferred_time_of_day: null,
        requested_date_range_start: '2026-12-01',
        requested_date_range_end: '2026-12-02',
        scheduling_notes_raw: 'Monday morning or Tuesday afternoon works best; agent agreed to book.',
      },
    });
    expect(isFlexTimeCallEligible({
      extraction: mixedDayWindows,
      routingResult: { allowed: false, reason: 'not_confirmed', schedulingStatus: 'requested' },
      transcription: 'Agent: We will book you.',
      callDateET: '2026-12-01',
      addressValidation: { status: 'validated_accept', inServiceArea: true },
    })).toEqual({ eligible: false, reason: 'unsupported_time_of_day' });
  });

  test('rejects calendar rollover dates, >7 day range, past dates, and Marin calls', () => {
    const av = { status: 'validated_accept', inServiceArea: true };
    const routing = { allowed: false, reason: 'confirmed_without_start_time' };

    expect(isFlexTimeCallEligible({
      extraction: makeFlexExtraction(),
      routingResult: routing,
      isMarin: true,
      callDateET: '2026-12-01',
      addressValidation: av,
    })).toEqual({ eligible: false, reason: 'marin_call' });

    expect(isFlexTimeCallEligible({
      extraction: makeFlexExtraction({
        scheduling: { requested_date_range_start: '2026-02-31', requested_date_range_end: '2026-03-02' },
      }),
      routingResult: routing,
      callDateET: '2026-02-28',
      addressValidation: av,
    })).toEqual({ eligible: false, reason: 'invalid_or_wide_date_range' });

    expect(isFlexTimeCallEligible({
      extraction: makeFlexExtraction({
        scheduling: { requested_date_range_start: '2026-12-01', requested_date_range_end: '2026-12-15' },
      }),
      routingResult: routing,
      callDateET: '2026-12-01',
      addressValidation: av,
    })).toEqual({ eligible: false, reason: 'invalid_or_wide_date_range' });

    expect(isFlexTimeCallEligible({
      extraction: makeFlexExtraction({
        scheduling: { requested_date_range_start: '2026-11-30', requested_date_range_end: '2026-12-01' },
      }),
      routingResult: routing,
      callDateET: '2026-12-01',
      addressValidation: av,
    })).toEqual({ eligible: false, reason: 'past_date_range' });
  });
});

describe('selectAutoDispatchSlotForFlexCall', () => {
  test('selects eligible slot beyond rank 10, preserves 90-min end, enforces buffer & active capabilities', async () => {
    const now = new Date('2026-12-01T17:50:00.000Z'); // 12:50 PM ET
    const findCalls = [];
    const capMap = new Map([
      ['tech-deactivated:rodent', { level: 'qualified', active: false }],
      ['tech-active:rodent', { level: 'qualified', active: true }],
    ]);
    const blockedTen = Array.from({ length: 10 }, (_, idx) => ({
      rank: idx + 1,
      date: '2026-12-01',
      start_time: '15:00',
      end_time: '16:30',
      technician: { id: 'tech-deactivated' },
      score: idx + 1,
    }));

    const res = await selectAutoDispatchSlotForFlexCall({
      lat: 27.49,
      lng: -82.55,
      durationMinutes: 90,
      serviceType: 'Rodent Assessment',
      dateFrom: '2026-11-30', // delayed retry spanning yesterday -> must clamp to 2026-12-01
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
            // Past date (must reject)
            { rank: 0, date: '2026-11-30', start_time: '10:00', end_time: '11:30', technician: { id: 'tech-active' } },
            // Too soon (< 60m from 12:50 PM ET)
            { rank: 0, date: '2026-12-01', start_time: '13:00', end_time: '14:30', technician: { id: 'tech-active' } },
            // Off-hour start (must skip)
            { rank: 0, date: '2026-12-01', start_time: '14:30', end_time: '16:00', technician: { id: 'tech-active' } },
            // 10 deactivated-tech slots
            ...blockedTen,
            // 11th+ valid slot preserving 90-min end_time
            { rank: 14, date: '2026-12-02', start_time: '15:00', end_time: '16:30', technician: { id: 'tech-active' }, score: 4.5 },
          ],
        };
      },
    });

    expect(findCalls[0]).toMatchObject({
      dateFrom: '2026-12-01',
      dateTo: '2026-12-02',
      dayStartHour: 8,
      dayEndHour: 17,
      slotStepMinutes: 60,
      everyStepStart: true,
      topN: 500,
    });
    expect(res).toEqual({
      reason: 'selected',
      slot: {
        date: '2026-12-02',
        windowStart: '15:00',
        windowEnd: '16:30',
        technicianId: 'tech-active',
        rank: 14,
        score: 4.5,
        dateFrom: '2026-11-30',
        dateTo: '2026-12-02',
        preferredTimeOfDay: 'any',
      },
    });
  });

  test('rejects null/blank coordinates, missing time preference, capability failures, or out-of-window slots', async () => {
    expect(await selectAutoDispatchSlotForFlexCall({
      lat: null, lng: '', dateFrom: '2026-12-02', dateTo: '2026-12-02', preferredTimeOfDay: 'any',
    })).toEqual({ slot: null, reason: 'missing_coordinates' });

    expect(await selectAutoDispatchSlotForFlexCall({
      lat: 27.49, lng: -82.55, dateFrom: '2026-12-02', dateTo: '2026-12-02', preferredTimeOfDay: null,
    })).toEqual({ slot: null, reason: 'unsupported_time_of_day' });

    expect(await selectAutoDispatchSlotForFlexCall({
      lat: 27.49,
      lng: -82.55,
      dateFrom: '2026-12-02',
      dateTo: '2026-12-02',
      preferredTimeOfDay: 'morning',
      now: new Date('2026-12-01T17:00:00.000Z'),
      loadCapabilityMapFn: async () => { throw new Error('db down'); },
      makeCapabilityFnImpl: () => () => 'qualified',
    })).toEqual({ slot: null, reason: 'capability_load_failed' });

    expect(await selectAutoDispatchSlotForFlexCall({
      lat: 27.49,
      lng: -82.55,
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
    })).toEqual({ slot: null, reason: 'no_eligible_slot' });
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

  test('honors service-line map (filters unmapped techs and fails closed on line-map errors)', async () => {
    const baseOpts = {
      lat: 27.49,
      lng: -82.55,
      dateFrom: '2026-12-02',
      dateTo: '2026-12-02',
      preferredTimeOfDay: 'any',
      now: new Date('2026-12-01T17:00:00.000Z'),
      capabilityCategoryFn: () => 'pest',
      loadCapabilityMapFn: async () => new Map(),
      makeCapabilityFnImpl: () => () => 'qualified',
      findAvailableSlotsFn: async () => ({
        slots: [
          { rank: 1, date: '2026-12-02', start_time: '09:00', end_time: '10:00', technician: { id: 'tech-other' } },
          { rank: 2, date: '2026-12-02', start_time: '11:00', end_time: '12:00', technician: { id: 'tech-mapped' } },
        ],
      }),
    };
    const picked = await selectAutoDispatchSlotForFlexCall({
      ...baseOpts,
      lineTechnicianFn: async () => ({ mapped: true, line: 'pest', technicianId: 'tech-mapped' }),
    });
    expect(picked).toMatchObject({
      reason: 'selected',
      slot: { date: '2026-12-02', windowStart: '11:00', technicianId: 'tech-mapped' },
    });

    const noneMapped = await selectAutoDispatchSlotForFlexCall({
      ...baseOpts,
      lineTechnicianFn: async () => ({ mapped: true, line: 'pest', technicianId: null }),
    });
    expect(noneMapped).toEqual({ slot: null, reason: 'no_eligible_slot' });

    const lineErr = await selectAutoDispatchSlotForFlexCall({
      ...baseOpts,
      lineTechnicianFn: async () => { throw new Error('line map down'); },
    });
    expect(lineErr).toEqual({ slot: null, reason: 'line_map_failed' });
  });

  test('restricts primary coordinate fallback when booked address differs from customer primary address', async () => {
    const mockDb = (table) => {
      if (table === 'scheduled_services') {
        return {
          where: () => ({ whereNot: () => ({ orderBy: () => ({ first: async () => null }) }) }),
        };
      }
      if (table === 'customers') {
        return {
          where: () => ({
            first: async () => ({
              latitude: 27.49,
              longitude: -82.55,
              address_line1: '100 Palm Test Blvd',
              address_line2: null,
              city: 'Bradenton',
              zip: '34205',
            }),
          }),
        };
      }
      return { where: () => ({ first: async () => null }) };
    };
    const calls = [];
    const differentPropertyOutcome = await prepareFlexBookingForCall({
      conn: mockDb,
      callId: 'call-diff-prop',
      customerId: 'cust-1',
      candidate: { dateFrom: '2026-12-02', dateTo: '2026-12-02', bounds: { label: 'any' } },
      extraction: makeFlexExtraction(),
      resolveLinkage: async () => ({
        propertyId: null,
        lat: null,
        lng: null,
        address: { line1: '200 Other Sample Ave', city: 'Sarasota', zip: '34232' },
      }),
      selectSlotFn: async (opts) => {
        calls.push(opts);
        return opts.lat == null ? { slot: null, reason: 'missing_coordinates' } : { slot: { date: '2026-12-02', windowStart: '10:00' } };
      },
    });
    expect(differentPropertyOutcome).toEqual({ ok: false, reason: 'missing_coordinates' });
    expect(calls[0].lat).toBeNull();

    const matchingPrimaryOutcome = await prepareFlexBookingForCall({
      conn: mockDb,
      callId: 'call-same-prop',
      customerId: 'cust-1',
      candidate: { dateFrom: '2026-12-02', dateTo: '2026-12-02', bounds: { label: 'any' } },
      extraction: makeFlexExtraction(),
      resolveLinkage: async () => ({
        propertyId: null,
        lat: null,
        lng: null,
        address: { line1: '100 Palm Test Blvd', city: 'Bradenton', zip: '34205' },
      }),
      selectSlotFn: async () => ({ slot: { date: '2026-12-02', windowStart: '10:00', technicianId: null } }),
    });
    expect(matchingPrimaryOutcome).toMatchObject({ ok: true, flexSlot: { date: '2026-12-02', windowStart: '10:00' } });
  });

  test('excludes blackout_dates in eligibility and slot selection', async () => {
    expect(isFlexTimeCallEligible({
      extraction: makeFlexExtraction({
        scheduling: {
          requested_date_range_start: '2026-12-02',
          requested_date_range_end: '2026-12-03',
          blackout_dates: ['2026-12-02', '2026-12-03'],
        },
      }),
      routingResult: { allowed: false, reason: 'not_confirmed', schedulingStatus: 'requested' },
      transcription: 'Agent: We will find a time.',
      callDateET: '2026-12-01',
      addressValidation: { status: 'validated_accept', inServiceArea: true },
    })).toEqual({ eligible: false, reason: 'all_dates_blacked_out' });

    const eligibleWithBlackout = isFlexTimeCallEligible({
      extraction: makeFlexExtraction({
        scheduling: {
          requested_date_range_start: '2026-12-02',
          requested_date_range_end: '2026-12-04',
          blackout_dates: ['2026-12-03'],
        },
      }),
      routingResult: { allowed: false, reason: 'not_confirmed', schedulingStatus: 'requested' },
      transcription: 'Agent: We will find a time.',
      callDateET: '2026-12-01',
      addressValidation: { status: 'validated_accept', inServiceArea: true },
    });
    expect(eligibleWithBlackout).toMatchObject({ eligible: true, blackoutDates: ['2026-12-03'] });

    const slotPick = await selectAutoDispatchSlotForFlexCall({
      lat: 27.49,
      lng: -82.55,
      dateFrom: '2026-12-02',
      dateTo: '2026-12-04',
      blackoutDates: ['2026-12-03'],
      preferredTimeOfDay: 'any',
      now: new Date('2026-12-01T17:00:00.000Z'),
      capabilityCategoryFn: () => 'pest',
      loadCapabilityMapFn: async () => new Map(),
      makeCapabilityFnImpl: () => () => 'qualified',
      findAvailableSlotsFn: async () => ({
        slots: [
          { rank: 1, date: '2026-12-03', start_time: '10:00', end_time: '11:00', technician: { id: 'tech-1' } },
          { rank: 2, date: '2026-12-04', start_time: '11:00', end_time: '12:00', technician: { id: 'tech-1' } },
        ],
      }),
    });
    expect(slotPick).toMatchObject({
      reason: 'selected',
      slot: { date: '2026-12-04', windowStart: '11:00' },
    });
  });

  test('skips flex candidates blocked by commit-time occupancy (including unassigned visits) when respectCommitOccupancy is true', async () => {
    const findConflictingVisitsFn = jest.fn(async ({ date, windowStart }) => (
      date === '2026-12-02' && windowStart === '09:00'
        ? [{ id: 'unassigned-clash-1', technician_id: null }]
        : []
    ));
    const res = await selectAutoDispatchSlotForFlexCall({
      lat: 27.49,
      lng: -82.55,
      dateFrom: '2026-12-02',
      dateTo: '2026-12-03',
      preferredTimeOfDay: 'any',
      respectCommitOccupancy: true,
      findConflictingVisitsFn,
      now: new Date('2026-12-01T17:00:00.000Z'),
      capabilityCategoryFn: () => 'pest',
      loadCapabilityMapFn: async () => new Map(),
      makeCapabilityFnImpl: () => () => 'qualified',
      findAvailableSlotsFn: async () => ({
        slots: [
          { rank: 1, date: '2026-12-02', start_time: '09:00', end_time: '10:00', technician: { id: 'tech-1' } },
          { rank: 2, date: '2026-12-02', start_time: '11:00', end_time: '12:00', technician: { id: 'tech-1' } },
        ],
      }),
    });
    expect(findConflictingVisitsFn).toHaveBeenCalledTimes(2);
    expect(res).toMatchObject({
      reason: 'selected',
      slot: { date: '2026-12-02', windowStart: '11:00', technicianId: 'tech-1' },
    });
  });
});

describe('call-recording-processor wiring contracts', () => {
  test('wires GATE_CALL_FLEX_TIME_AUTO_BOOK, preserves windowEnd duration, passes leadId, handles makeup_move_applied, places fallback outside confirmed block, and sets customer_asked_time', () => {
    const src = fs.readFileSync(path.join(__dirname, '../services/call-recording-processor.js'), 'utf8');
    expect(src).toContain('callFlexTimeAutoBookLive');
    expect(src).toContain('prepareFlexBookingForCall');
    expect(src).toContain('windowEnd = flexBookedSlot.windowEnd');
    expect(src).toContain('customer_asked_time: isAssessmentServiceRow(callBookingCatalogRow)');
    expect(src).toContain('leadId,\n        candidate: v2FlexTimeCandidate');
    expect(src).toContain("appointmentResult?.skippedReason === 'makeup_move_applied' && appointmentResult?.movedVisitId");
    const confirmedIdx = src.indexOf('if (CALL_EXTRACTION_V2_DRIVES_ROUTING && v2ApprovedExtraction && extracted.appointment_confirmed)');
    const fallbackIdx = src.indexOf('if (v2FlexTimeCandidate) {\n      const flexBookingSucceeded =');
    expect(confirmedIdx).toBeGreaterThan(-1);
    expect(fallbackIdx).toBeGreaterThan(confirmedIdx);
    expect(src).toContain('} else if (extracted.appointment_confirmed && extracted.preferred_date_time && customerId && hasSpecificTime && canCreateAppointmentFromCall) {\n      // Declared OUTSIDE the try');
  });
});
