'use strict';

const {
  MAX_STOPS_PER_HOUR,
  MAX_PAIR_MILES,
  evaluateBadPairWarning,
} = require('../services/scheduling/bad-pair-warning');

function stop(id, start, extra = {}) {
  return {
    id,
    technician_id: 'tech-1',
    customer_id: `cust-${id}`,
    property_id: `prop-${id}`,
    visit_id: null,
    status: 'confirmed',
    service_type: 'Quarterly Pest Control Service',
    window_start: `${start}:00`,
    window_end: `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:00:00`,
    estimated_duration_minutes: 35,
    lat: 27.4989,
    lng: -82.5748,
    ...extra,
  };
}

describe('office Bad Pair advisory warning (owner 2026-12-19, PR 2)', () => {
  test('allows empty hour and nearby 2-stop shared hour (<= 4.0 mi) with zero warning', () => {
    expect(MAX_STOPS_PER_HOUR).toBe(2);
    expect(MAX_PAIR_MILES).toBe(4.0);
    const existing = stop('s1', '10:00', { lat: 27.4989, lng: -82.5748 });
    const nearby = stop('cand', '10:00', { lat: 27.4989 + (2.92 / 69.05), lng: -82.5748 });
    expect(evaluateBadPairWarning({ stops: [], candidate: nearby, hour: 10, techId: 'tech-1' })).toBeNull();
    expect(evaluateBadPairWarning({ stops: [existing], candidate: nearby, hour: 10, techId: 'tech-1' })).toBeNull();
  });

  test('flags a 3rd customer in one arrival hour as shared_hour_cap_exceeded', () => {
    const s1 = stop('s1', '13:00', { lat: 27.4989, lng: -82.5748 });
    const s2 = stop('s2', '13:00', { lat: 27.5000, lng: -82.5740 });
    const cand = stop('s3', '13:00', { lat: 27.5010, lng: -82.5730 });
    const warn = evaluateBadPairWarning({ stops: [s1, s2], candidate: cand, hour: 13, techId: 'tech-1' });
    expect(warn).toMatchObject({
      reason: 'shared_hour_cap_exceeded',
      hour: 13,
      stopCount: 3,
    });
    expect(warn.title).toContain('3 customers in 1:00 PM hour');
  });

  test('flags a 2nd stop > 4.0 miles straight-line apart as shared_pair_too_far with rounded distance', () => {
    const s1 = stop('s1', '09:00', { lat: 27.4989, lng: -82.5748 });
    const far = stop('cand', '09:00', { lat: 27.4989 - (6.4 / 69.05), lng: -82.5748 });
    const warn = evaluateBadPairWarning({ stops: [s1], candidate: far, hour: 9, techId: 'tech-1' });
    expect(warn).toMatchObject({
      reason: 'shared_pair_too_far',
      hour: 9,
      stopCount: 2,
    });
    expect(warn.distanceMiles).toBeGreaterThan(6.0);
    expect(warn.title).toContain('miles apart');
  });

  test('flags overlapping a long/exclusive job (>60m) or grouped visit as exclusive_stop_overlap', () => {
    const longJob = stop('long1', '14:00', {
      window_end: '16:00:00',
      estimated_duration_minutes: 120,
      service_type: 'Wood Treatment Service',
    });
    const cand = stop('cand', '14:00', { lat: 27.5000, lng: -82.5740 });
    const warn = evaluateBadPairWarning({ stops: [longJob], candidate: cand, hour: 14, techId: 'tech-1' });
    expect(warn).toMatchObject({
      reason: 'exclusive_stop_overlap',
      hour: 14,
      stopCount: 2,
    });
  });

  test('does not flag same-customer same-premise co-visit at the same hour', () => {
    const existing = stop('s1', '10:00', { customer_id: 'cust-1', property_id: 'prop-1' });
    const coVisit = stop('cand', '10:00', { customer_id: 'cust-1', property_id: 'prop-1', service_type: 'Recurring Lawn Care Service' });
    expect(evaluateBadPairWarning({ stops: [existing], candidate: coVisit, hour: 10, techId: 'tech-1' })).toBeNull();
  });

  test('collapses non-adjacent same-premise co-visit rows before counting physical stops', () => {
    const existing = [
      stop('co1', '10:00', { customer_id: 'cust-1', property_id: 'prop-1', service_address_line1: '100 Main St', estimated_duration_minutes: 25, lat: 27.390, lng: -82.450 }),
      stop('mid', '14:00', { customer_id: 'cust-9', property_id: 'prop-9', service_address_line1: '900 Pine Rd', lat: 27.391, lng: -82.451 }),
      stop('co2', '10:00', { customer_id: 'cust-1', property_id: 'prop-1', service_address_line1: '100 Main St', estimated_duration_minutes: 25, lat: 27.390, lng: -82.450, service_type: 'Recurring Lawn Care Service' }),
    ];
    const cand = stop('cand', '10:00', { customer_id: 'cust-2', property_id: 'prop-2', service_address_line1: '200 Oak Ave', lat: 27.405, lng: -82.460 });
    expect(evaluateBadPairWarning({ stops: existing, candidate: cand, hour: 10, techId: 'tech-1' })).toBeNull();
  });

  test('invokes bookedVisitOrLiveHold as a Knex query-builder callback and checks every hour spanned by a long candidate', async () => {
    const { checkBadPairWarning } = require('../services/scheduling/bad-pair-warning');
    const whereSubCalls = [];
    const subBuilder = {
      whereNull: jest.fn(function () { whereSubCalls.push('whereNull'); return this; }),
      orWhereRaw: jest.fn(function () { whereSubCalls.push('orWhereRaw'); return this; }),
    };
    const dbStops = [
      stop('later', '11:00', { customer_id: 'cust-2', property_id: 'prop-2', window_end: '12:00:00', lat: 27.39, lng: -82.45 }),
    ];
    const makeDayQuery = () => {
      const q = {
        leftJoin: jest.fn(() => q),
        whereRaw: jest.fn(() => q),
        where: jest.fn((arg) => {
          if (typeof arg === 'function') arg.call(subBuilder, subBuilder);
          return q;
        }),
        whereNotIn: jest.fn(() => q),
        select: jest.fn(() => q),
        then: (resolve) => resolve(dbStops),
      };
      return q;
    };
    const conn = jest.fn((table) => {
      if (table === 'customer_properties') {
        return { where: () => ({ first: async () => ({ latitude: 27.395, longitude: -82.455 }) }) };
      }
      return makeDayQuery();
    });
    conn.raw = jest.fn((sql) => sql);
    const warning = await checkBadPairWarning(conn, {
      date: '2026-12-22',
      windowStart: '10:00',
      windowEnd: '12:00',
      durationMinutes: 120,
      technicianId: 'tech-1',
      customerId: 'cust-1',
      propertyId: 'prop-1',
    });
    expect(whereSubCalls).toEqual(['whereNull', 'orWhereRaw']);
    expect(warning).toMatchObject({ reason: 'exclusive_stop_overlap', hour: 11, stopCount: 2 });
  });
});
