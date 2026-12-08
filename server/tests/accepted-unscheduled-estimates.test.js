'use strict';

// Tests for accepted-not-scheduled standing detection, schedule-overlap &
// accepted-estimate auto-closers, quiet-72h retention exemptions, and
// nightly auto-dispatch Bell alert delivery (owner ruling 2026-12-07).

const { findAcceptedUnscheduledIds, visitMatchesAcceptedEstimate } = require('../services/accepted-unscheduled-estimates');
const {
  isAcceptedVisitBookedBell,
  isCallBookingOverlapBell,
  acceptedVisitBookedSettled,
  callBookingOverlapSettled,
  windowsOverlap,
} = require('../services/admin-alert-schedule-relevance');
const retention = require('../services/admin-alert-retention');

function makeVisitConn(rows) {
  const q = {};
  const chain = () => q;
  ['leftJoin', 'where', 'whereNull', 'orWhereNotIn', 'whereIn', 'orWhereIn', 'whereNot', 'orWhereNotNull', 'whereRaw', 'andWhere']
    .forEach((m) => { q[m] = jest.fn(chain); });
  q.select = jest.fn(() => Promise.resolve(rows));
  const conn = jest.fn(() => q);
  conn.raw = jest.fn((sql) => ({ __raw: sql }));
  return conn;
}

describe('findAcceptedUnscheduledIds', () => {
  test('flags accepted unarchived estimates with zero live/completed non-assessment visits', async () => {
    const estimates = [
      { id: 'est-unbooked', status: 'accepted', archived_at: null, customer_id: 'c-1', accepted_at: '2026-12-05T15:00:00Z' },
      { id: 'est-source-linked', status: 'accepted', archived_at: null, customer_id: 'c-2', accepted_at: '2026-12-05T15:00:00Z' },
      { id: 'est-data-linked', status: 'accepted', archived_at: null, customer_id: 'c-3', accepted_at: '2026-12-05T15:00:00Z', estimate_data: { scheduled_service_id: 'svc-3' } },
      { id: 'est-cust-future', status: 'accepted', archived_at: null, customer_id: 'c-4', accepted_at: '2026-12-05T15:00:00Z' },
      { id: 'est-old-visit-only', status: 'accepted', archived_at: null, customer_id: 'c-5', accepted_at: '2026-12-05T15:00:00Z' },
      { id: 'est-archived', status: 'accepted', archived_at: '2026-12-06T00:00:00Z', customer_id: 'c-6', accepted_at: '2026-12-05T15:00:00Z' },
      { id: 'est-sent', status: 'sent', archived_at: null, customer_id: 'c-7' },
    ];
    const visits = [
      { id: 'svc-2', customer_id: 'c-2', source_estimate_id: 'est-source-linked', created_at: '2026-12-05T16:00:00Z', scheduled_date_et: '2026-12-08' },
      { id: 'svc-3', customer_id: 'c-3', source_estimate_id: null, created_at: '2026-12-04T12:00:00Z', scheduled_date_et: '2026-12-04' },
      { id: 'svc-4', customer_id: 'c-4', source_estimate_id: null, created_at: '2026-12-01T12:00:00Z', scheduled_date_et: '2026-12-10' },
      { id: 'svc-5-old', customer_id: 'c-5', source_estimate_id: null, created_at: '2026-11-15T12:00:00Z', scheduled_date_et: '2026-11-20' },
    ];
    const conn = makeVisitConn(visits);
    const ids = await findAcceptedUnscheduledIds(conn, estimates);
    expect([...ids].sort()).toEqual(['est-old-visit-only', 'est-unbooked']);
  });

  test('visitMatchesAcceptedEstimate matches visit created within 1h before accept', () => {
    const est = { id: 'e-1', customer_id: 'c-1', accepted_at: '2026-12-07T15:00:00Z' };
    const createdJustBefore = [{ id: 'v-1', customer_id: 'c-1', created_at: '2026-12-07T14:30:00Z', scheduled_date_et: '2026-12-06' }];
    expect(visitMatchesAcceptedEstimate(est, null, createdJustBefore)).toBe(true);
  });
});

describe('admin-alert-schedule-relevance', () => {
  test('isAcceptedVisitBookedBell excludes estimate_first_visit_request bells', () => {
    expect(isAcceptedVisitBookedBell({ doneWhen: 'visit_booked' })).toBe(true);
    expect(isAcceptedVisitBookedBell({ doneWhen: 'visit_booked', source: 'estimate_first_visit_request' })).toBe(false);
    expect(isAcceptedVisitBookedBell({ doneWhen: 'visit_booked', dedupeKey: 'estimate-first-visit-request:abc' })).toBe(false);
    expect(isAcceptedVisitBookedBell({ doneWhen: 'already_done' })).toBe(false);
  });

  test('acceptedVisitBookedSettled closes on booked visit or terminal estimate and stays open when unscheduled', () => {
    const estId = '11111111-1111-4111-8111-111111111111';
    const base = { refs: { estimateId: estId } };

    expect(acceptedVisitBookedSettled({
      ...base,
      acceptedVisitBooked: { loaded: true, byId: new Map([[estId, { id: estId, status: 'accepted', archived_at: null }]]), unscheduledIds: new Set([estId]) },
    })).toBeNull();

    expect(acceptedVisitBookedSettled({
      ...base,
      acceptedVisitBooked: { loaded: true, byId: new Map([[estId, { id: estId, status: 'accepted', archived_at: null }]]), unscheduledIds: new Set() },
    })).toBe('A visit was booked');

    expect(acceptedVisitBookedSettled({
      ...base,
      acceptedVisitBooked: { loaded: true, byId: new Map([[estId, { id: estId, status: 'accepted', archived_at: '2026-12-07T00:00:00Z' }]]), unscheduledIds: new Set([estId]) },
    })).toBe('Estimate was archived');

    expect(acceptedVisitBookedSettled({
      ...base,
      acceptedVisitBooked: { loaded: false, byId: new Map(), unscheduledIds: new Set() },
    })).toBeNull();
  });

  test('callBookingOverlapSettled keeps active overlaps open and closes moved/completed/past overlaps', () => {
    const primaryId = '22222222-2222-4222-8222-222222222222';
    const otherId = '33333333-3333-4333-8333-333333333333';
    expect(isCallBookingOverlapBell({ conflicting_visit_ids: [otherId] })).toBe(true);
    expect(isCallBookingOverlapBell({ conflicting_visit_ids: [] })).toBe(false);
    expect(windowsOverlap(
      { window_start: '09:00', window_end: '11:00' },
      { window_start: '10:00', window_end: '12:00' },
    )).toBe(true);
    expect(windowsOverlap(
      { window_start: '09:00', window_end: '10:00' },
      { window_start: '10:00', window_end: '11:00' },
    )).toBe(false);

    const makeSubj = (primary, other, todayET = '2026-12-07') => ({
      refs: { visitId: primaryId },
      meta: { conflicting_visit_ids: [otherId] },
      todayET,
      overlapLoaded: true,
      overlapVisits: new Map([
        ...(primary ? [[primaryId, primary]] : []),
        ...(other ? [[otherId, other]] : []),
      ]),
    });

    // Still overlapping on same tech & date -> stays open
    expect(callBookingOverlapSettled(makeSubj(
      { id: primaryId, status: 'confirmed', technician_id: 't1', service_date: '2026-12-08', window_start: '09:00', window_end: '11:00' },
      { id: otherId, status: 'confirmed', technician_id: 't1', service_date: '2026-12-08', window_start: '10:00', window_end: '11:30' },
    ))).toBeNull();

    // Reassigned to a different technician: settles only when GATE_MULTI_TECH_CONFIRM is on
    const prevGate = process.env.GATE_MULTI_TECH_CONFIRM;
    process.env.GATE_MULTI_TECH_CONFIRM = 'false';
    expect(callBookingOverlapSettled(makeSubj(
      { id: primaryId, status: 'confirmed', technician_id: 't2', service_date: '2026-12-08', window_start: '09:00', window_end: '11:00' },
      { id: otherId, status: 'confirmed', technician_id: 't1', service_date: '2026-12-08', window_start: '10:00', window_end: '11:30' },
    ))).toBeNull();
    process.env.GATE_MULTI_TECH_CONFIRM = 'true';
    expect(callBookingOverlapSettled(makeSubj(
      { id: primaryId, status: 'confirmed', technician_id: 't2', service_date: '2026-12-08', window_start: '09:00', window_end: '11:00' },
      { id: otherId, status: 'confirmed', technician_id: 't1', service_date: '2026-12-08', window_start: '10:00', window_end: '11:30' },
    ))).toBe('The overlapping visit moved or ended');
    if (prevGate === undefined) delete process.env.GATE_MULTI_TECH_CONFIRM;
    else process.env.GATE_MULTI_TECH_CONFIRM = prevGate;

    // Moved to a non-overlapping window -> settled
    expect(callBookingOverlapSettled(makeSubj(
      { id: primaryId, status: 'confirmed', technician_id: 't1', service_date: '2026-12-08', window_start: '13:00', window_end: '14:00' },
      { id: otherId, status: 'confirmed', technician_id: 't1', service_date: '2026-12-08', window_start: '10:00', window_end: '11:30' },
    ))).toBe('The overlapping visit moved or ended');

    // Conflicting visit cancelled -> settled
    expect(callBookingOverlapSettled(makeSubj(
      { id: primaryId, status: 'confirmed', technician_id: 't1', service_date: '2026-12-08', window_start: '09:00', window_end: '11:00' },
      { id: otherId, status: 'cancelled', technician_id: 't1', service_date: '2026-12-08', window_start: '10:00', window_end: '11:30' },
    ))).toBe('The overlapping visit moved or ended');

    // Past service date -> settled
    expect(callBookingOverlapSettled(makeSubj(
      { id: primaryId, status: 'confirmed', technician_id: 't1', service_date: '2026-12-05', window_start: '09:00', window_end: '11:00' },
      { id: otherId, status: 'confirmed', technician_id: 't1', service_date: '2026-12-05', window_start: '10:00', window_end: '11:30' },
      '2026-12-07',
    ))).toBe('The overlapping visit moved or ended');

    // Follow-up-only overlap stays open while follow-up conflicts and closes once follow-up moves
    const followUpId = '44444444-4444-4444-8444-444444444444';
    expect(callBookingOverlapSettled({
      refs: { visitId: primaryId },
      meta: { followUpScheduledServiceId: followUpId, conflicting_visit_ids: [otherId] },
      todayET: '2026-12-07',
      overlapLoaded: true,
      overlapVisits: new Map([
        [primaryId, { id: primaryId, status: 'confirmed', technician_id: 't1', service_date: '2026-12-08', window_start: '09:00', window_end: '10:00' }],
        [followUpId, { id: followUpId, status: 'confirmed', technician_id: 't1', service_date: '2026-12-22', window_start: '10:00', window_end: '11:00' }],
        [otherId, { id: otherId, status: 'confirmed', technician_id: 't1', service_date: '2026-12-22', window_start: '10:30', window_end: '11:30' }],
      ]),
    })).toBeNull();
    expect(callBookingOverlapSettled({
      refs: { visitId: primaryId },
      meta: { followUpScheduledServiceId: followUpId, conflicting_visit_ids: [otherId] },
      todayET: '2026-12-07',
      overlapLoaded: true,
      overlapVisits: new Map([
        [primaryId, { id: primaryId, status: 'confirmed', technician_id: 't1', service_date: '2026-12-08', window_start: '09:00', window_end: '10:00' }],
        [followUpId, { id: followUpId, status: 'confirmed', technician_id: 't1', service_date: '2026-12-22', window_start: '14:00', window_end: '15:00' }],
        [otherId, { id: otherId, status: 'confirmed', technician_id: 't1', service_date: '2026-12-22', window_start: '10:30', window_end: '11:30' }],
      ]),
    })).toBe('The overlapping visit moved or ended');
  });
});

describe('quiet-72h retention protects accepted-unbooked and active schedule overlaps', () => {
  test('planQuietPage keeps visit_booked estimate, schedule_conflict, call overlap, and same-start-visits while expiring unrelated schedule/estimate rows', () => {
    const now = new Date('2026-12-07T15:00:00Z');
    const old = new Date(now.getTime() - 100 * 3600 * 1000);
    const summary = { kept: { refreshed: 0 }, held: { periodic: 0 }, expire: { byCategory: {} } };
    const due = retention.planQuietPage([
      { id: 'est-unbooked', category: 'estimate', created_at: old, metadata: { doneWhen: 'visit_booked' } },
      { id: 'est-other', category: 'estimate', created_at: old, metadata: { doneWhen: 'already_done' } },
      { id: 'sched-conflict', category: 'schedule_conflict', created_at: old, metadata: {} },
      { id: 'call-overlap', category: 'schedule', created_at: old, metadata: { conflicting_visit_ids: ['v-1'] } },
      { id: 'same-start', category: 'schedule', created_at: old, metadata: { dedupeKey: 'same-start-visits:c-1' } },
      { id: 'plain-sched', category: 'schedule', created_at: old, metadata: {} },
    ], now, summary);
    expect(due.map((r) => r.id)).toEqual(['est-other', 'plain-sched']);
    // 30-day age30 safety ceiling still applies to all of them
    const veryOld = new Date(now.getTime() - 35 * 24 * 3600 * 1000);
    expect(retention.judgeRow({ id: 'est-35d', category: 'estimate', created_at: veryOld, metadata: { doneWhen: 'visit_booked' } }, now)).toEqual({ expire: true, rule: 'age30' });
    expect(retention.judgeRow({ id: 'ov-35d', category: 'schedule', created_at: veryOld, metadata: { conflicting_visit_ids: ['v-1'] } }, now)).toEqual({ expire: true, rule: 'age30' });
    expect(retention.KEEP_OPEN_ACTIVE_OVERLAP_SQL).toContain('ELSE FALSE END');
    expect(retention.KEEP_OPEN_ACTIVE_OVERLAP_SQL).toContain('COALESCE(');
  });
});
