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
    service_address_line1: `${id} Main St`,
    service_address_line2: null,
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
    const existing = stop('s1', '10:00', { customer_id: 'cust-1', property_id: 'prop-1', service_address_line1: '100 Main St' });
    const coVisit = stop('cand', '10:00', { customer_id: 'cust-1', property_id: 'prop-1', service_address_line1: '100 Main St', service_type: 'Recurring Lawn Care Service' });
    expect(evaluateBadPairWarning({ stops: [existing], candidate: coVisit, hour: 10, techId: 'tech-1' })).toBeNull();
  });

  test('flags combined co-visit exceeding 60 min alongside another customer as exclusive_stop_overlap', () => {
    const existingCo = stop('co1', '10:00', { customer_id: 'cust-1', property_id: 'prop-1', service_address_line1: '100 Main St', estimated_duration_minutes: 40, lat: 27.390, lng: -82.450 });
    const otherCust = stop('other', '10:00', { customer_id: 'cust-2', property_id: 'prop-2', service_address_line1: '200 Oak Ave', estimated_duration_minutes: 30, lat: 27.395, lng: -82.455 });
    const candCo = stop('cand', '10:00', { customer_id: 'cust-1', property_id: 'prop-1', service_address_line1: '100 Main St', estimated_duration_minutes: 40, lat: 27.390, lng: -82.450, service_type: 'Recurring Lawn Care Service' });
    const warn = evaluateBadPairWarning({ stops: [existingCo, otherCust], candidate: candCo, hour: 10, techId: 'tech-1' });
    expect(warn).toMatchObject({ reason: 'exclusive_stop_overlap', hour: 10, stopCount: 2 });
  });

  test('distinguishes separate apartment units (line2) at the same building street address', () => {
    const unitA = stop('u1', '10:00', { customer_id: 'cust-1', property_id: 'prop-a', service_address_line1: '500 Bay Blvd', service_address_line2: 'Unit 101', estimated_duration_minutes: 25, lat: 27.390, lng: -82.450 });
    const unitB = stop('u2', '10:00', { customer_id: 'cust-1', property_id: 'prop-b', service_address_line1: '500 Bay Blvd', service_address_line2: 'Unit 202', estimated_duration_minutes: 25, lat: 27.390, lng: -82.450 });
    const cand = stop('cand', '10:00', { customer_id: 'cust-2', property_id: 'prop-2', service_address_line1: '600 Oak Ave', estimated_duration_minutes: 25, lat: 27.395, lng: -82.455 });
    const warn = evaluateBadPairWarning({ stops: [unitA, unitB], candidate: cand, hour: 10, techId: 'tech-1' });
    expect(warn).toMatchObject({ reason: 'shared_hour_cap_exceeded', hour: 10, stopCount: 3 });
  });

  test('flags overlapping a booked recruiting interview as exclusive_stop_overlap via checkBadPairWarning', async () => {
    const { checkBadPairWarning } = require('../services/scheduling/bad-pair-warning');
    const makeDayQuery = () => {
      const q = {
        leftJoin: jest.fn(() => q),
        whereRaw: jest.fn(() => q),
        where: jest.fn(() => q),
        whereNotIn: jest.fn(() => q),
        select: jest.fn(() => q),
        then: (resolve) => resolve([]),
      };
      return q;
    };
    const conn = jest.fn((table) => {
      if (table === 'customer_properties') {
        return { where: () => ({ first: async () => ({ latitude: 27.395, longitude: -82.455, address_line1: '100 Main St', address_line2: null }) }) };
      }
      return makeDayQuery();
    });
    conn.raw = jest.fn(async (sql) => {
      if (String(sql).includes('job_applications')) {
        return { rows: [{ id: 'app-1', interview_at: '2026-12-22T15:00:00Z', interview_end_at: '2026-12-22T15:45:00Z' }] };
      }
      return { rows: [] };
    });
    const warn = await checkBadPairWarning(conn, {
      date: '2026-12-22',
      windowStart: '10:00',
      windowEnd: '11:00',
      durationMinutes: 45,
      technicianId: 'tech-1',
      customerId: 'cust-1',
      propertyId: 'prop-1',
    });
    expect(warn).toMatchObject({ reason: 'exclusive_stop_overlap', hour: 10, stopCount: 2 });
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

  test('preserves stored work duration when durationEdit is false, preserves explicit technicianId: null, and applies tech ramp buffers', async () => {
    const { checkBadPairWarning } = require('../services/scheduling/bad-pair-warning');
    const makeDayQuery = (rows) => {
      const q = {
        leftJoin: jest.fn(() => q),
        whereRaw: jest.fn(() => q),
        where: jest.fn(() => q),
        whereNotIn: jest.fn(() => q),
        select: jest.fn(() => q),
        then: (resolve) => resolve(rows),
      };
      return q;
    };
    const storedLongConn = jest.fn((table) => {
      if (table === 'technicians') return { whereIn: () => ({ select: async () => [] }) };
      if (table === 'scheduled_services') {
        const q = makeDayQuery([stop('other', '10:00', { technician_id: 'tech-1', lat: 27.395, lng: -82.455 })]);
        q.first = async () => ({
          technician_id: 'tech-1', customer_id: 'cust-a', property_id: 'prop-a', visit_id: null,
          service_type: 'Rodent Exclusion', estimated_duration_minutes: 90,
          lat: 27.390, lng: -82.450, service_address_line1: '100 Main St', service_address_line2: null,
        });
        return q;
      }
      return makeDayQuery([]);
    });
    storedLongConn.raw = jest.fn(async () => ({ rows: [] }));
    const warnLong = await checkBadPairWarning(storedLongConn, {
      date: '2026-12-22', windowStart: '10:00', windowEnd: '11:00',
      serviceId: 'svc-long', technicianId: 'tech-1', durationMinutes: 60, durationEdit: false,
    });
    expect(warnLong).toMatchObject({ reason: 'exclusive_stop_overlap', hour: 10 });

    const rampConn = jest.fn((table) => {
      if (table === 'technicians') {
        return { whereIn: () => ({ select: async () => [{ id: 'tech-2', ramp_extra_minutes: 20 }] }) };
      }
      if (table === 'scheduled_services') {
        const q = makeDayQuery([stop('other-tech', '10:00', { technician_id: 'tech-2', estimated_duration_minutes: 50, lat: 27.395, lng: -82.455 })]);
        q.first = async () => ({
          technician_id: 'tech-1', customer_id: 'cust-a', property_id: 'prop-a', visit_id: null,
          service_type: 'Quarterly Pest Control Service', estimated_duration_minutes: 30,
          lat: 27.390, lng: -82.450, service_address_line1: '100 Main St', service_address_line2: null,
        });
        return q;
      }
      return makeDayQuery([]);
    });
    rampConn.raw = jest.fn(async () => ({ rows: [] }));
    const warnUnassign = await checkBadPairWarning(rampConn, {
      date: '2026-12-22', windowStart: '10:00', windowEnd: '11:00',
      serviceId: 'svc-unassign', technicianId: null, durationMinutes: 30,
    });
    expect(warnUnassign).toMatchObject({ reason: 'exclusive_stop_overlap', hour: 10 });
  });

  test('expands grouped visit candidate span across sibling hours when checking Bad Pair overlaps', async () => {
    const { checkBadPairWarning } = require('../services/scheduling/bad-pair-warning');
    const makeDayQuery = (rows) => {
      const q = {
        leftJoin: jest.fn(() => q),
        whereRaw: jest.fn(() => q),
        where: jest.fn(() => q),
        whereNotIn: jest.fn(() => q),
        select: jest.fn((arg) => (arg === 'id' ? Promise.resolve([
          { id: 'grp-1', estimated_duration_minutes: 60 },
          { id: 'grp-2', estimated_duration_minutes: 60 },
        ]) : q)),
        first: async () => ({
          technician_id: 'tech-1', customer_id: 'cust-a', property_id: 'prop-a', visit_id: 'visit-99',
          service_type: 'Pest Control', estimated_duration_minutes: 60,
          lat: 27.390, lng: -82.450, service_address_line1: '100 Main St', service_address_line2: null,
        }),
        then: (resolve) => resolve(rows),
      };
      return q;
    };
    const conn = jest.fn((table) => {
      if (table === 'technicians') return { whereIn: () => ({ select: async () => [] }) };
      return makeDayQuery([
        stop('other-11', '11:00', { technician_id: 'tech-1', lat: 27.395, lng: -82.455 }),
      ]);
    });
    conn.raw = jest.fn(async () => ({ rows: [] }));
    const warn = await checkBadPairWarning(conn, {
      date: '2026-12-22', windowStart: '10:00', windowEnd: '11:00',
      serviceId: 'grp-1', technicianId: 'tech-1', durationMinutes: 60,
    });
    expect(warn).toMatchObject({ reason: 'exclusive_stop_overlap', hour: 11 });
  });
});
