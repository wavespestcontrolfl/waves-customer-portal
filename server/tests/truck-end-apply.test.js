const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/time-tracking', () => ({
  TRUCK_END_LATE_COMPLETE_REASON: 'truck_gps_late_complete',
  lockTruckStartDay: jest.fn(),
  closeShiftFromTruck: jest.fn(),
}));
jest.mock('../services/staff-onboarding', () => ({
  VEHICLE_AGREEMENT_KEY: 'staff.vehicle-use-commuting-agreement',
  hasCompletedIssuedRecord: jest.fn(),
}));
jest.mock('../services/audit-log', () => ({ recordAuditEvent: jest.fn(async () => ({ id: 'audit-1' })) }));
jest.mock('../services/admin-alert-compose', () => {
  const actual = jest.requireActual('../services/admin-alert-compose');
  return { ...actual, raiseAdminAlert: jest.fn(async () => ({ id: 'bell-1' })) };
});
jest.mock('../services/push-notifications', () => ({ sendToAdminUser: jest.fn(async () => {}) }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.technicianId = 'tech-fixture';
    req.techRole = 'technician';
    next();
  },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
}));

const db = require('../models/db');
const RouteOptimizer = require('../services/route-optimizer');
const { truckClockOutMode } = require('../config/feature-gates');
const { recordAuditEvent } = require('../services/audit-log');
const { composeAdminAlert, raiseAdminAlert } = require('../services/admin-alert-compose');
const {
  applyTruckClockOuts,
  OPEN_VISIT_STATUSES,
  cutoffAt,
  isBeforeCutoff,
  isVerificationEnforced,
  latestRealActivityAt,
  resolveVisitDestination,
  dayBeforeMapping,
  buildClockOutAlertSpec,
  findDepartureFromCompletedStops,
  decideTruckClockOut,
  sendTechCardOnlyNotice,
} = require('../services/truck-end-apply');
const techTimetrackingRouter = require('../routes/tech-timetracking');

const MIN = 60 * 1000;
const WORK_DATE = '2026-12-16';
const NOW = new Date('2026-12-16T23:00:00.000Z'); // 6:00 PM EST
const SHIFT_START = new Date('2026-12-16T13:00:00.000Z'); // 8:00 AM EST
const STOP_A = { id: 'stop-a', lat: 27.4558, lng: -82.4151 };
const STOP_B = { id: 'stop-b', lat: 27.6062, lng: -82.5176 };
const FAR_HOME = { lat: 27.3900, lng: -82.4500 };

const endedMeta = (entries) => new Map(entries.map(([id, endMs, point = null]) => [id, { endMs, point }]));

describe('GATE_TRUCK_CLOCK_OUT mode parser', () => {
  const prior = process.env.GATE_TRUCK_CLOCK_OUT;
  afterEach(() => {
    if (prior === undefined) delete process.env.GATE_TRUCK_CLOCK_OUT;
    else process.env.GATE_TRUCK_CLOCK_OUT = prior;
  });

  test.each([
    [undefined, 'off'], ['', 'off'], ['true', 'off'], ['start', 'off'], ['auto', 'off'],
    ['shadow', 'shadow'], [' SHADOW ', 'shadow'], ['live', 'live'], [' LIVE ', 'live'],
  ])('env %p reads as %p', (raw, expected) => {
    if (raw === undefined) delete process.env.GATE_TRUCK_CLOCK_OUT;
    else process.env.GATE_TRUCK_CLOCK_OUT = raw;
    expect(truckClockOutMode()).toBe(expected);
  });
});

describe('safety guards: cutoff, verification, noon backfill, IMEI mapping, destination, zero-SMS', () => {
  const priorGate = process.env.GATE_TRUCK_CLOCK_OUT;
  afterEach(() => {
    if (priorGate === undefined) delete process.env.GATE_TRUCK_CLOCK_OUT; else process.env.GATE_TRUCK_CLOCK_OUT = priorGate;
    jest.clearAllMocks();
  });

  test('cutoffAt is 10:45 PM Eastern in EST and EDT', () => {
    expect(cutoffAt('2026-12-16').toISOString()).toBe('2026-12-17T03:45:00.000Z');
    expect(cutoffAt('2026-07-15').toISOString()).toBe('2026-07-16T02:45:00.000Z');
    expect(isBeforeCutoff('2026-12-16', new Date('2026-12-17T03:44:59.000Z'))).toBe(true);
    expect(isBeforeCutoff('2026-12-16', new Date('2026-12-17T03:45:00.000Z'))).toBe(false);
  });

  test('fails closed unless BOUNCIE_WEBHOOK_VERIFICATION is enforce AND secret is set', async () => {
    expect(isVerificationEnforced({ BOUNCIE_WEBHOOK_VERIFICATION: 'enforce', BOUNCIE_WEBHOOK_SECRET: 's' })).toBe(true);
    expect(isVerificationEnforced({ BOUNCIE_WEBHOOK_VERIFICATION: 'log', BOUNCIE_WEBHOOK_SECRET: 's' })).toBe(false);
    expect(isVerificationEnforced({ BOUNCIE_WEBHOOK_VERIFICATION: 'enforce', BOUNCIE_WEBHOOK_SECRET: '' })).toBe(false);

    process.env.GATE_TRUCK_CLOCK_OUT = 'live';
    const res = await applyTruckClockOuts({
      now: NOW,
      env: { BOUNCIE_WEBHOOK_VERIFICATION: 'log', BOUNCIE_WEBHOOK_SECRET: 's' },
    });
    expect(res.unverifiedMode).toBe(true);
    expect(db).not.toHaveBeenCalled();
  });

  test('P0 regression: dayBeforeMapping refuses work days on or before a tracker reassignment', () => {
    expect(dayBeforeMapping('2026-12-16', null)).toBe(false);
    expect(dayBeforeMapping('2026-12-16', '2026-12-15T20:00:00Z')).toBe(false);
    expect(dayBeforeMapping('2026-12-16', '2026-12-16T15:00:00Z')).toBe(true);
  });

  test('P0 regression: resolveVisitDestination prefers service coords and refuses secondary properties or divergent addresses', () => {
    expect(resolveVisitDestination({
      property_id: 'prop-2', primary_property_id: 'prop-1',
      customer_latitude: 27.5, customer_longitude: -82.5,
    })).toBeNull();
    expect(resolveVisitDestination({
      service_address_line1: '999 Rental Ave', service_address_city: 'Sarasota', service_address_zip: '34231',
      customer_address_line1: '100 Home St', customer_city: 'Bradenton', customer_zip: '34211',
      customer_latitude: 27.5, customer_longitude: -82.5,
    })).toBeNull();
    expect(resolveVisitDestination({
      service_lat: 27.61, service_lng: -82.52,
      customer_latitude: 27.45, customer_longitude: -82.41,
    })).toEqual({ lat: 27.61, lng: -82.52 });
  });

  test('treats rescheduled as an open visit status alongside pending/confirmed/en_route/on_site', () => {
    expect(OPEN_VISIT_STATUSES).toEqual(expect.arrayContaining(['pending', 'confirmed', 'rescheduled', 'en_route', 'on_site']));
  });

  test('collects latest in-shift completed visit or finished entry activity', () => {
    const activity = latestRealActivityAt({
      completedVisits: [
        { completed_at: '2026-12-16T21:40:00.000Z' },
        { completed_at: '2026-12-16T21:45:00.000Z' },
      ],
      entries: [], workDate: WORK_DATE, shiftClockInMs: SHIFT_START.getTime(), nowMs: NOW.getTime(),
    });
    expect(activity.toISOString()).toBe('2026-12-16T21:45:00.000Z');
  });

  test('structural zero-SMS guard: truck-end-apply never imports Twilio and notice writes Today card only', async () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../services/truck-end-apply.js'), 'utf8');
    expect(src).not.toMatch(/require\([^)]*twilio|\bsendSMS\s*\(/i);

    db.mockReturnValue({
      insert: jest.fn().mockReturnThis(),
      onConflict: jest.fn().mockReturnThis(),
      ignore: jest.fn().mockReturnThis(),
      returning: jest.fn().mockResolvedValue([{ id: 'notif-1' }]),
    });
    expect(await sendTechCardOnlyNotice('tech-1', {
      dedupeKey: 'tech_auto_clock_out:shift-1', headline: 'Clocked out', message: 'Ended at 5:10 PM.',
    })).toBe(true);
    expect(db).toHaveBeenCalledWith('tech_notifications');
  });
});

describe('final-stop GPS departure & clock-out decisions (Round 1 & Round 2 Codex regressions)', () => {
  const trip = (over = {}) => ({
    tripId: 'trip-1',
    startMs: NOW.getTime() - 25 * MIN,
    endMs: NOW.getTime() - 12 * MIN,
    startLat: STOP_B.lat,
    startLng: STOP_B.lng,
    endLat: FAR_HOME.lat,
    endLng: FAR_HOME.lng,
    ...over,
  });
  const shift = { id: 'shift-1', clock_in: SHIFT_START.toISOString() };

  test('P0 regression: trip from Stop 1 to Stop 2 never clocks tech out while still at Stop 2', () => {
    const stop1 = { ...STOP_A, arrived_at: '2026-12-16T19:30:00.000Z', completed_at: '2026-12-16T20:00:00.000Z' };
    const stop2 = { ...STOP_B, arrived_at: '2026-12-16T20:20:00.000Z', completed_at: '2026-12-16T21:00:00.000Z' };
    const t1 = trip({
      tripId: 't-1-to-2', startMs: new Date('2026-12-16T20:05:00.000Z').getTime(), endMs: new Date('2026-12-16T20:20:00.000Z').getTime(),
      startLat: STOP_A.lat, startLng: STOP_A.lng, endLat: STOP_B.lat, endLng: STOP_B.lng,
    });
    const dep = findDepartureFromCompletedStops({
      trips: [t1], endedTripsMeta: endedMeta([['t-1-to-2', t1.endMs]]),
      completedStops: [stop1, stop2], workDate: WORK_DATE, shiftClockInMs: SHIFT_START.getTime(), nowMs: NOW.getTime(),
    });
    expect(dep).toMatchObject({ status: 'no_departure', reason: 'no_final_stop_departure' });
  });

  test('P0 regression: earlier shift completion (10 AM) never closes a later shift (4 PM), even with new GPS visit nearby', () => {
    const lateShiftStart = new Date('2026-12-16T21:00:00.000Z').getTime(); // 4 PM EST
    const morningStop = { ...STOP_B, arrived_at: '2026-12-16T14:30:00.000Z', completed_at: '2026-12-16T15:00:00.000Z' };
    const arriveNearMorning = trip({
      tripId: 't-passby', startMs: new Date('2026-12-16T21:30:00.000Z').getTime(), endMs: new Date('2026-12-16T21:45:00.000Z').getTime(),
      startLat: FAR_HOME.lat, startLng: FAR_HOME.lng, endLat: STOP_B.lat, endLng: STOP_B.lng,
    });
    const lateTrip = trip({ tripId: 't-late', startMs: new Date('2026-12-16T22:05:00.000Z').getTime(), endMs: new Date('2026-12-16T22:20:00.000Z').getTime() });
    const dep = findDepartureFromCompletedStops({
      trips: [arriveNearMorning, lateTrip], endedTripsMeta: endedMeta([['t-passby', arriveNearMorning.endMs], ['t-late', lateTrip.endMs]]),
      completedStops: [morningStop], workDate: WORK_DATE, shiftClockInMs: lateShiftStart, nowMs: NOW.getTime(),
    });
    expect(dep).toMatchObject({ status: 'no_departure', reason: 'no_completed_stop_in_shift' });
  });

  test('P0 regression: later verified trip-end at HQ or unresolved without trip-data prevents false clock-out', () => {
    const stop = { ...STOP_B, arrived_at: '2026-12-16T20:00:00.000Z', completed_at: '2026-12-16T22:00:00.000Z' };
    const t1 = trip({ tripId: 't-1', startMs: NOW.getTime() - 45 * MIN, endMs: NOW.getTime() - 30 * MIN });
    const depHq = findDepartureFromCompletedStops({
      trips: [t1],
      endedTripsMeta: endedMeta([
        ['t-1', t1.endMs],
        ['t-2-hq-no-data', NOW.getTime() - 5 * MIN, { lat: RouteOptimizer.HQ.lat, lng: RouteOptimizer.HQ.lng }],
      ]),
      completedStops: [stop], workDate: WORK_DATE, shiftClockInMs: SHIFT_START.getTime(), nowMs: NOW.getTime(),
    });
    expect(depHq.status).toBe('headed_to_office');

    const depUnresolved = findDepartureFromCompletedStops({
      trips: [t1],
      endedTripsMeta: endedMeta([['t-1', t1.endMs], ['t-2-no-coords', NOW.getTime() - 5 * MIN, null]]),
      completedStops: [stop], workDate: WORK_DATE, shiftClockInMs: SHIFT_START.getTime(), nowMs: NOW.getTime(),
    });
    expect(depUnresolved).toMatchObject({ status: 'no_departure', reason: 'unresolved_later_trip_end' });
  });

  test('P1 regression: explicit parking coordinates with future or pre-departure trip-end timestamp are rejected', () => {
    const stop = { ...STOP_B, arrived_at: '2026-12-16T20:00:00.000Z', completed_at: '2026-12-16T22:00:00.000Z' };
    const t = trip({ tripId: 't-future-end', startMs: NOW.getTime() - 25 * MIN, endMs: NOW.getTime() - 10 * MIN });
    const depFuture = findDepartureFromCompletedStops({
      trips: [t], endedTripsMeta: endedMeta([['t-future-end', NOW.getTime() + 5 * MIN, FAR_HOME]]),
      completedStops: [stop], workDate: WORK_DATE, shiftClockInMs: SHIFT_START.getTime(), nowMs: NOW.getTime(),
    });
    expect(depFuture.status).toBe('no_departure');
  });

  test('P1 regression: unnamed verified trip-start after departure blocks clock-out', () => {
    const stop = { ...STOP_B, arrived_at: '2026-12-16T20:00:00.000Z', completed_at: '2026-12-16T22:00:00.000Z' };
    const t1 = trip({ tripId: 't-1', startMs: NOW.getTime() - 35 * MIN, endMs: NOW.getTime() - 20 * MIN });
    const dep = findDepartureFromCompletedStops({
      trips: [t1], endedTripsMeta: endedMeta([['t-1', t1.endMs]]),
      unnamedStartMs: [NOW.getTime() - 5 * MIN],
      completedStops: [stop], workDate: WORK_DATE, shiftClockInMs: SHIFT_START.getTime(), nowMs: NOW.getTime(),
    });
    expect(dep).toMatchObject({ status: 'no_departure', reason: 'trip_in_progress' });
  });

  test('P0 regression: standalone trip-end return to final stop blocks closing on earlier departure', () => {
    const stop = { ...STOP_B, arrived_at: '2026-12-16T20:00:00.000Z', completed_at: '2026-12-16T21:00:00.000Z' };
    const t1 = trip({ tripId: 't-1', startMs: new Date('2026-12-16T22:05:00.000Z').getTime(), endMs: new Date('2026-12-16T22:20:00.000Z').getTime() });
    const dep = findDepartureFromCompletedStops({
      trips: [t1],
      endedTripsMeta: endedMeta([
        ['t-1', t1.endMs],
        ['t-return', new Date('2026-12-16T22:39:00.000Z').getTime(), { lat: STOP_B.lat, lng: STOP_B.lng }],
      ]),
      completedStops: [stop], workDate: WORK_DATE, shiftClockInMs: SHIFT_START.getTime(), nowMs: NOW.getTime(),
    });
    expect(dep).toMatchObject({ status: 'no_departure', reason: 'no_final_stop_departure' });
  });

  test('P0 regression: unmatched/undated trip-end at HQ skips and unresolved unmatched trip-end waits', () => {
    const stop = { ...STOP_B, arrived_at: '2026-12-16T20:00:00.000Z', completed_at: '2026-12-16T22:00:00.000Z' };
    const t1 = trip({ tripId: 't-1', startMs: NOW.getTime() - 45 * MIN, endMs: NOW.getTime() - 30 * MIN });
    expect(findDepartureFromCompletedStops({
      trips: [t1], endedTripsMeta: endedMeta([['t-1', t1.endMs]]),
      unmatchedTripEnds: [{ endMs: NOW.getTime() - 5 * MIN, dated: true, point: { lat: RouteOptimizer.HQ.lat, lng: RouteOptimizer.HQ.lng } }],
      completedStops: [stop], workDate: WORK_DATE, shiftClockInMs: SHIFT_START.getTime(), nowMs: NOW.getTime(),
    }).status).toBe('headed_to_office');

    expect(findDepartureFromCompletedStops({
      trips: [t1], endedTripsMeta: endedMeta([['t-1', t1.endMs]]),
      unmatchedTripEnds: [{ endMs: NaN, dated: false, point: null }],
      completedStops: [stop], workDate: WORK_DATE, shiftClockInMs: SHIFT_START.getTime(), nowMs: NOW.getTime(),
    })).toMatchObject({ status: 'no_departure', reason: 'unresolved_later_trip_end' });
  });

  test('P0 regression: contradictory verified trip-start predating shift or undated completion blocks closure', () => {
    const stop = { ...STOP_B, arrived_at: '2026-12-16T20:00:00.000Z', completed_at: '2026-12-16T22:00:00.000Z' };
    const tPreShift = trip({ tripId: 't-pre', startMs: SHIFT_START.getTime() + 10 * MIN, endMs: SHIFT_START.getTime() + 30 * MIN });
    expect(findDepartureFromCompletedStops({
      trips: [tPreShift],
      endedTripsMeta: endedMeta([['t-pre', tPreShift.endMs]]),
      startedTrips: new Map([['t-pre', SHIFT_START.getTime() - 10 * MIN]]),
      completedStops: [stop], workDate: WORK_DATE, shiftClockInMs: SHIFT_START.getTime(), nowMs: NOW.getTime(),
    }).status).toBe('no_departure');

    const undatedStop = { ...STOP_B, arrived_at: null, completed_at: null };
    const tNormal = trip({ tripId: 't-norm', startMs: NOW.getTime() - 30 * MIN, endMs: NOW.getTime() - 15 * MIN });
    expect(findDepartureFromCompletedStops({
      trips: [tNormal], endedTripsMeta: endedMeta([['t-norm', tNormal.endMs]]),
      completedStops: [undatedStop], workDate: WORK_DATE, shiftClockInMs: SHIFT_START.getTime(), nowMs: NOW.getTime(),
    })).toMatchObject({ status: 'no_departure', reason: 'no_completed_stop_in_shift' });
  });

  test('P1 regression: all truck-end admin alerts satisfy real composeAdminAlert rules', () => {
    const specs = [
      buildClockOutAlertSpec({
        techName: 'Alex Rivera', dedupeKey: 'truck-end-active-timer:s1',
        action: 'check {first}\'s open work timer',
        why: 'Truck left at 5:05 PM, but a work timer is still running so auto clock-out waited.',
      }),
      buildClockOutAlertSpec({
        techName: 'Alex Rivera', dedupeKey: 'truck-end-review:s1',
        action: 'check {first}\'s auto clock-out',
        why: 'Closed at 5:05 PM (truck left); last stop finished 45 min later — review extra time.',
      }),
      buildClockOutAlertSpec({
        techName: 'Alex Rivera', dedupeKey: 'truck-end-new-visit:t1:2026-12-16',
        action: 'check {first}\'s added stop after clock-out',
        why: 'An open stop appeared after auto clock-out — confirm the extra time is paid.',
      }),
    ];
    for (const spec of specs) {
      expect(() => composeAdminAlert(spec)).not.toThrow();
    }
  });

  test('P0 regression: stale GPS sample (30 min before engine-off without trip-end coords) refuses clock-out', () => {
    const stop = { ...STOP_B, arrived_at: '2026-12-16T20:00:00.000Z', completed_at: '2026-12-16T20:30:00.000Z' };
    const staleTrip = trip({ tripId: 't-stale', startMs: NOW.getTime() - 60 * MIN, endMs: NOW.getTime() - 45 * MIN });
    const dep = findDepartureFromCompletedStops({
      trips: [staleTrip], endedTripsMeta: endedMeta([['t-stale', NOW.getTime() - 15 * MIN, null]]),
      completedStops: [stop], workDate: WORK_DATE, shiftClockInMs: SHIFT_START.getTime(), nowMs: NOW.getTime(),
    });
    expect(dep.status).toBe('no_departure');
  });

  test('P0 regression: uses authoritative trip-end HQ coordinates even when last trip-data point was away from HQ', () => {
    const stop = { ...STOP_B, arrived_at: '2026-12-16T20:00:00.000Z', completed_at: '2026-12-16T22:30:00.000Z' };
    const t = trip({ tripId: 't-hq-end', endLat: FAR_HOME.lat, endLng: FAR_HOME.lng });
    const dep = findDepartureFromCompletedStops({
      trips: [t], endedTripsMeta: endedMeta([['t-hq-end', t.endMs, { lat: RouteOptimizer.HQ.lat, lng: RouteOptimizer.HQ.lng }]]),
      completedStops: [stop], workDate: WORK_DATE, shiftClockInMs: SHIFT_START.getTime(), nowMs: NOW.getTime(),
    });
    expect(dep.status).toBe('headed_to_office');
  });

  test('P1 regression: a newer verified trip-start without trip-end blocks clock-out', () => {
    const stop = { ...STOP_B, arrived_at: '2026-12-16T20:00:00.000Z', completed_at: '2026-12-16T22:20:00.000Z' };
    const t1 = trip({ tripId: 't-dep', startMs: NOW.getTime() - 35 * MIN, endMs: NOW.getTime() - 20 * MIN });
    const dep = findDepartureFromCompletedStops({
      trips: [t1], endedTripsMeta: endedMeta([['t-dep', t1.endMs]]),
      startedTrips: new Map([['t-new-moving', NOW.getTime() - 5 * MIN]]),
      completedStops: [stop], workDate: WORK_DATE, shiftClockInMs: SHIFT_START.getTime(), nowMs: NOW.getTime(),
    });
    expect(dep).toMatchObject({ status: 'no_departure', reason: 'trip_in_progress' });
  });

  test('picks departure from final physical stop after its arrival on a two-stop route', () => {
    const stop1 = { ...STOP_A, arrived_at: '2026-12-16T19:30:00.000Z', completed_at: '2026-12-16T20:00:00.000Z' };
    const stop2 = { ...STOP_B, arrived_at: '2026-12-16T20:20:00.000Z', completed_at: '2026-12-16T21:00:00.000Z' };
    const t1 = trip({ tripId: 't-1', startMs: new Date('2026-12-16T20:05:00.000Z').getTime(), endMs: new Date('2026-12-16T20:20:00.000Z').getTime(), startLat: STOP_A.lat, startLng: STOP_A.lng, endLat: STOP_B.lat, endLng: STOP_B.lng });
    const t2 = trip({ tripId: 't-2', startMs: new Date('2026-12-16T21:05:00.000Z').getTime(), endMs: new Date('2026-12-16T21:25:00.000Z').getTime(), startLat: STOP_B.lat, startLng: STOP_B.lng, endLat: FAR_HOME.lat, endLng: FAR_HOME.lng });
    const dep = findDepartureFromCompletedStops({
      trips: [t1, t2], endedTripsMeta: endedMeta([['t-1', t1.endMs], ['t-2', t2.endMs]]),
      completedStops: [stop1, stop2], workDate: WORK_DATE, shiftClockInMs: SHIFT_START.getTime(), nowMs: NOW.getTime(),
    });
    expect(dep.status).toBe('departed');
    expect(dep.depTrip.tripId).toBe('t-2');
    expect(dep.matchedStop.id).toBe('stop-b');
  });

  test('Cases A, B, and C (with P0 review-gate refusal when off)', () => {
    const depTrip = trip({ startMs: NOW.getTime() - 90 * MIN, endMs: NOW.getTime() - 70 * MIN });
    const dep = { status: 'departed', depTrip, matchedStop: STOP_B };

    const a = decideTruckClockOut({ shift, depResult: dep, realActivityAt: new Date(depTrip.startMs - 5 * MIN), now: NOW, reviewGateLive: true });
    expect(a).toMatchObject({ action: 'clocked_out', markReview: false });
    expect(a.clockOutAt.getTime()).toBe(depTrip.startMs);

    const compB = new Date(depTrip.startMs + 4 * MIN);
    const b = decideTruckClockOut({ shift, depResult: dep, realActivityAt: compB, now: NOW, reviewGateLive: true });
    expect(b).toMatchObject({ action: 'clocked_out', markReview: false });
    expect(b.clockOutAt.getTime()).toBe(compB.getTime());

    const compC = new Date(depTrip.startMs + 45 * MIN);
    expect(decideTruckClockOut({ shift, depResult: dep, realActivityAt: compC, now: NOW, reviewGateLive: false }))
      .toMatchObject({ action: 'waiting', detail: expect.objectContaining({ reason: 'review_gate_off' }) });
    const c = decideTruckClockOut({ shift, depResult: dep, realActivityAt: compC, now: NOW, reviewGateLive: true });
    expect(c).toMatchObject({ action: 'clocked_out_review', markReview: true, autoCloseReason: 'truck_gps_late_complete' });
    expect(c.clockOutAt.getTime()).toBe(depTrip.startMs);
  });
});

describe('POST /api/tech/timetracking/report-missed-time', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/tech/timetracking', techTimetrackingRouter);
  let server;
  let baseUrl;

  beforeAll(async () => {
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  async function postReport(body) {
    const res = await fetch(`${baseUrl}/api/tech/timetracking/report-missed-time`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }

  let existingAudit = null;
  beforeEach(() => {
    jest.clearAllMocks();
    existingAudit = null;
    const makeTrx = () => {
      const fn = jest.fn(() => ({
        where: jest.fn().mockReturnThis(),
        whereRaw: jest.fn().mockReturnThis(),
        first: jest.fn(async () => existingAudit),
      }));
      fn.raw = jest.fn(async () => ({}));
      return fn;
    };
    db.mockReturnValue({
      where: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue({ id: 'tech-fixture', name: 'QA Tech' }),
    });
    db.transaction = jest.fn(async (fn) => fn(makeTrx()));
    raiseAdminAlert.mockResolvedValue({ id: 'bell-1' });
  });

  test('rejects missing/short note and invalid minutes or workDate', async () => {
    expect((await postReport({ note: 'hi' })).status).toBe(400);
    expect((await postReport({ note: 'Fueled truck', minutes: 999 })).status).toBe(400);
    expect((await postReport({ note: 'Fueled truck', workDate: 'not-a-date' })).status).toBe(400);
    expect(recordAuditEvent).not.toHaveBeenCalled();
  });

  test('writes critical audit row + valid composed admin bell with full detail, deduplicates identical retries, and rejects conflicting reuse (409)', async () => {
    const res = await postReport({ workDate: WORK_DATE, minutes: 12, note: 'Fueled truck! Also 2026-12-16.', submissionId: 'sub-12345678' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ ok: true, deduped: false, workDate: WORK_DATE, minutes: 12 });
    const [, alertSpec, alertOpts] = raiseAdminAlert.mock.calls[0];
    expect(() => composeAdminAlert(alertSpec)).not.toThrow();
    expect(alertOpts.detail).toContain('Fueled truck! Also 2026-12-16.');

    existingAudit = { id: 'audit-existing', metadata: { work_date: WORK_DATE, minutes: 12, note: 'Fueled truck! Also 2026-12-16.' } };
    const retry = await postReport({ workDate: WORK_DATE, minutes: 12, note: 'Fueled truck! Also 2026-12-16.', submissionId: 'sub-12345678' });
    expect(retry.status).toBe(200);
    expect(retry.body.deduped).toBe(true);

    const conflict = await postReport({ workDate: WORK_DATE, minutes: 25, note: 'Edited different note', submissionId: 'sub-12345678' });
    expect(conflict.status).toBe(409);
    expect(recordAuditEvent).toHaveBeenCalledTimes(1);
    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
  });

  test('P1 regression: returns 503 instead of fake 201 when office alert fails to persist', async () => {
    raiseAdminAlert.mockResolvedValueOnce(null);
    const res = await postReport({ workDate: WORK_DATE, minutes: 12, note: 'Fueled truck' });
    expect(res.status).toBe(503);
    expect(res.body.error).toMatch(/Could not notify the office/i);
  });
});
