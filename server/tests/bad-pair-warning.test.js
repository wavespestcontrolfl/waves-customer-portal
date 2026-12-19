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
});
