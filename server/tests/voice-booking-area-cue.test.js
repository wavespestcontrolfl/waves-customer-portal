'use strict';

/**
 * End-to-end check: booking.buildBookingAvailability computes tech_already_in_area
 * from confirmed occupancy assigned to the offered technician (never unassigned stops,
 * never holds, fail closed when occupancy is unavailable), and voice relay-tools.formatSlots
 * renders "[tech already in your area]" strictly from that flag.
 */

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/scheduling/find-time', () => ({
  findAvailableSlots: jest.fn(),
}));
jest.mock('../services/scheduling/packing-geometry', () => ({
  loadPackingAnchors: jest.fn(),
}));
jest.mock('../services/scheduling/customer-rain-rank', () => ({
  startCustomerRainRank: () => ({ stamp: async (c) => c, applyMakeRoom: async (c) => c, attachDeferred: (a) => a }),
  withDisplayTier: (slot) => slot,
  rainTierDiff: () => null,
}));

const { findAvailableSlots } = require('../services/scheduling/find-time');
const { loadPackingAnchors } = require('../services/scheduling/packing-geometry');
const { buildBookingAvailability } = require('../routes/booking')._internals;
const { formatSlots } = require('../services/voice-agent/relay-tools');

const CONFIG = {
  advance_days_min: 1,
  advance_days_max: 14,
  slot_duration_minutes: 60,
  day_start: '08:00',
  day_end: '17:00',
};

describe('booking availability -> voice formatSlots area cue', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    findAvailableSlots.mockResolvedValue({
      slots: [
        {
          date: '2026-07-01',
          start_time: '09:00',
          end_time: '10:00',
          detour_minutes: 6,
          stops_that_day: 2,
          rank: 1,
          score: 10,
          technician: { id: 'tech-1', name: 'Tech One' },
          insertion: { after_stop_id: 'stop-1' },
        },
        {
          date: '2026-07-02',
          start_time: '10:00',
          end_time: '11:00',
          detour_minutes: 5,
          stops_that_day: 1,
          rank: 2,
          score: 20,
          technician: { id: 'tech-1', name: 'Tech One' },
          insertion: {},
        },
        {
          date: '2026-07-03',
          start_time: '11:00',
          end_time: '12:00',
          detour_minutes: 25,
          stops_that_day: 3,
          rank: 3,
          score: 30,
          technician: { id: 'tech-1', name: 'Tech One' },
          insertion: { after_stop_id: 'stop-2' },
        },
      ],
      total_feasible: 3,
    });
    // Real committed anchors:
    // - July 1: committed stop assigned to tech-1 at 13:00-14:00 (doesn't overlap 09:00-10:00)
    // - July 2: ONLY an unassigned stop (technician_id: null) + a live hold for tech-1 -> MUST NOT claim tech nearby
    // - July 3: committed stop for tech-1, but detour_minutes is 25 (> 15) -> MUST NOT claim tech nearby
    loadPackingAnchors.mockResolvedValue([
      {
        date: '2026-07-01',
        technician_id: 'tech-1',
        customer_id: 'c-existing',
        rawStartMin: 13 * 60,
        rawEndMin: 14 * 60,
        expectedEndMin: 14 * 60,
        lat: 27.5,
        lng: -82.57,
        hold: false,
      },
      {
        date: '2026-07-02',
        technician_id: null,
        customer_id: 'c-unassigned',
        rawStartMin: 14 * 60,
        rawEndMin: 15 * 60,
        expectedEndMin: 15 * 60,
        lat: 27.5,
        lng: -82.57,
        hold: false,
      },
      {
        date: '2026-07-02',
        technician_id: 'tech-1',
        customer_id: null,
        rawStartMin: 15 * 60,
        rawEndMin: 16 * 60,
        expectedEndMin: 16 * 60,
        lat: 27.5,
        lng: -82.57,
        hold: true,
      },
      {
        date: '2026-07-03',
        technician_id: 'tech-1',
        customer_id: 'c-far',
        rawStartMin: 14 * 60,
        rawEndMin: 15 * 60,
        expectedEndMin: 15 * 60,
        lat: 27.3,
        lng: -82.4,
        hold: false,
      },
    ]);
  });

  test('includeVoiceAreaCue: true marks only slots with a confirmed stop assigned to that technician and detour <= 15m', async () => {
    const availability = await buildBookingAvailability({
      lat: 27.4989,
      lng: -82.5748,
      duration: 60,
      rangeFrom: '2026-07-01',
      rangeTo: '2026-07-04',
      config: CONFIG,
      today: new Date('2026-06-30T15:00:00Z'),
      paidLookups: false,
      noCustomerReads: true,
      mintSignedOffers: false,
      includeVoiceAreaCue: true,
    });

    expect(loadPackingAnchors).toHaveBeenCalledTimes(1);
    expect(availability.slots.length).toBeGreaterThanOrEqual(3);
    expect(availability.slots.every((s) => !Object.prototype.hasOwnProperty.call(s, 'stops_that_day'))).toBe(true);

    const spoken = formatSlots(availability.slots, 4);
    expect(spoken).toContain('Wednesday July 1 at 9 AM [tech already in your area]');
    expect(spoken).not.toContain('July 2 at 10 AM [tech already in your area]');
    expect(spoken).not.toContain('July 3 at 11 AM [tech already in your area]');
  });

  test('fails closed (no nearby tag) when occupancy anchors cannot be loaded', async () => {
    loadPackingAnchors.mockRejectedValueOnce(new Error('db unavailable'));
    const availability = await buildBookingAvailability({
      lat: 27.4989,
      lng: -82.5748,
      duration: 60,
      rangeFrom: '2026-07-01',
      rangeTo: '2026-07-04',
      config: CONFIG,
      today: new Date('2026-06-30T15:00:00Z'),
      paidLookups: false,
      noCustomerReads: true,
      mintSignedOffers: false,
      includeVoiceAreaCue: true,
    });

    const spoken = formatSlots(availability.slots, 4);
    expect(spoken).toContain('Wednesday July 1 at 9 AM');
    expect(spoken).not.toContain('[tech already in your area]');
  });

  test('non-voice callers omit tech_already_in_area completely', async () => {
    const availability = await buildBookingAvailability({
      lat: 27.4989,
      lng: -82.5748,
      duration: 60,
      rangeFrom: '2026-07-01',
      rangeTo: '2026-07-04',
      config: CONFIG,
      today: new Date('2026-06-30T15:00:00Z'),
      paidLookups: false,
      noCustomerReads: true,
      mintSignedOffers: false,
    });

    expect(availability.slots.every((s) => !Object.prototype.hasOwnProperty.call(s, 'tech_already_in_area'))).toBe(true);
  });
});
