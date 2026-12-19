'use strict';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { classifyTriageItem, loadEvidence } = require('../services/triage-auto-resolve');
const { expireStaleCandidates } = require('../services/call-field-candidates');

const NOW = new Date('2026-12-19T12:00:00Z');
const CARD_TIME = '2026-12-10T15:00:00Z';

function makeChain(rows = []) {
  const chain = {
    where() { return chain; },
    whereIn() { return chain; },
    whereNot() { return chain; },
    whereNull() { return chain; },
    whereNotNull() { return chain; },
    whereRaw() { return chain; },
    join() { return chain; },
    leftJoin() { return chain; },
    orderBy() { return chain; },
    select() { return Promise.resolve(rows); },
    then(resolve, reject) { return Promise.resolve(rows).then(resolve, reject); },
  };
  return chain;
}

function makeFakeConn({
  activeFuture = [],
  boundVisits = [],
  transitions = [],
  reschedules = [],
  claimants = [],
} = {}) {
  let scheduledCalls = 0;
  const conn = (table) => {
    if (table === 'scheduled_services') {
      scheduledCalls += 1;
      // 1st query is activeFuture (customer_id + status), 2nd is boundVisits (by id)
      return makeChain(scheduledCalls % 2 === 1 ? activeFuture : boundVisits);
    }
    if (table === 'job_status_history as h') return makeChain(transitions);
    if (table === 'reschedule_log') return makeChain(reschedules);
    if (table === 'triage_items as t') return makeChain(claimants);
    return makeChain([]);
  };
  conn.raw = (sql) => sql;
  return conn;
}

function card(overrides = {}) {
  return {
    id: 't-1',
    call_log_id: 'call-1',
    status: 'open',
    reason_code: 'cancellation_request',
    call_customer_id: 'cust-1',
    related_scheduled_service_id: 'v-1',
    created_at: CARD_TIME,
    call_created_at: CARD_TIME,
    customer_deleted_at: null,
    payload: {},
    ...overrides,
  };
}

describe('Strict proof-only triage closers (owner 2026-12-19)', () => {
  test('cancellation_handled_after_card requires bound visit, 0 active future visits, current cancelled status, and post-card transition', async () => {
    const unbound = card({ id: 't-unbound', call_customer_id: 'cust-u', related_scheduled_service_id: null });
    const stillActive = card({ id: 't-active', call_customer_id: 'cust-a', related_scheduled_service_id: 'v-a1' });
    const reversedCancel = card({ id: 't-rev', call_customer_id: 'cust-r', related_scheduled_service_id: 'v-r1' });
    const preCallOnly = card({ id: 't-pre', call_customer_id: 'cust-p', related_scheduled_service_id: 'v-p1' });
    const cleanCancel = card({ id: 't-ok', call_customer_id: 'cust-ok', related_scheduled_service_id: 'v-ok1' });

    const conn = makeFakeConn({
      claimants: [
        { id: 't-unbound', call_customer_id: 'cust-u' },
        { id: 't-active', call_customer_id: 'cust-a' },
        { id: 't-rev', call_customer_id: 'cust-r' },
        { id: 't-pre', call_customer_id: 'cust-p' },
        { id: 't-ok', call_customer_id: 'cust-ok' },
      ],
      activeFuture: [
        { id: 'v-a2', customer_id: 'cust-a', status: 'confirmed', scheduled_date: '2026-12-25' },
      ],
      boundVisits: [
        { id: 'v-a1', customer_id: 'cust-a', status: 'cancelled' },
        // Reversed cancellation: historical cancel exists, but current status is restored to completed/confirmed -> MUST stay open!
        { id: 'v-r1', customer_id: 'cust-r', status: 'completed' },
        { id: 'v-p1', customer_id: 'cust-p', status: 'cancelled' },
        { id: 'v-ok1', customer_id: 'cust-ok', status: 'cancelled' },
      ],
      transitions: [
        { job_id: 'v-a1', from_status: 'confirmed', to_status: 'cancelled', transitioned_at: '2026-12-10T15:30:00Z' },
        { job_id: 'v-r1', from_status: 'confirmed', to_status: 'cancelled', transitioned_at: '2026-12-10T15:30:00Z' },
        { job_id: 'v-p1', from_status: 'confirmed', to_status: 'cancelled', transitioned_at: '2026-12-10T14:30:00Z' },
        { job_id: 'v-ok1', from_status: 'confirmed', to_status: 'cancelled', transitioned_at: '2026-12-10T15:10:00Z' },
      ],
    });

    const ev = await loadEvidence(conn, [unbound, stillActive, reversedCancel, preCallOnly, cleanCancel], { ignoreGate: true, now: NOW });
    expect(ev.get('t-unbound')?.cancellation_handled_after_card).toBeUndefined();
    expect(ev.get('t-active')?.cancellation_handled_after_card).toBeUndefined();
    expect(ev.get('t-rev')?.cancellation_handled_after_card).toBeUndefined();
    expect(ev.get('t-pre')?.cancellation_handled_after_card).toBeUndefined();
    expect(ev.get('t-ok')?.cancellation_handled_after_card).toBe(true);
    expect(classifyTriageItem(cleanCancel, { evidence: ev }, { now: NOW }))
      .toEqual({ action: 'resolve', rule: 'cancellation_handled_after_card' });
  });

  test('reschedule_handled_after_card resolves on real Rebooker reschedule_log slot change while rejecting tech-only moves and reversed cancellations', async () => {
    const slotMoved = card({ id: 't-slot', reason_code: 'reschedule_or_cancel', call_customer_id: 'cust-1', related_scheduled_service_id: 'v-1' });
    const techOnlyMove = card({ id: 't-tech', reason_code: 'reschedule_or_cancel', call_customer_id: 'cust-2', related_scheduled_service_id: 'v-2' });
    const reversedCancel = card({ id: 't-rev', reason_code: 'reschedule_or_cancel', call_customer_id: 'cust-3', related_scheduled_service_id: 'v-3' });
    const cancelledNow = card({ id: 't-can', reason_code: 'reschedule_or_cancel', call_customer_id: 'cust-4', related_scheduled_service_id: 'v-4' });

    const conn = makeFakeConn({
      claimants: [
        { id: 't-slot', call_customer_id: 'cust-1' },
        { id: 't-tech', call_customer_id: 'cust-2' },
        { id: 't-rev', call_customer_id: 'cust-3' },
        { id: 't-can', call_customer_id: 'cust-4' },
      ],
      boundVisits: [
        // Confirmed-to-confirmed Rebooker move (no job_status_history row!) -> closed via reschedule_log
        { id: 'v-1', customer_id: 'cust-1', status: 'confirmed' },
        // Technician-only reassignment (same date & window) -> MUST stay open!
        { id: 'v-2', customer_id: 'cust-2', status: 'confirmed' },
        // Cancelled then restored to confirmed -> MUST stay open!
        { id: 'v-3', customer_id: 'cust-3', status: 'confirmed' },
        // Cancelled and STILL cancelled -> closes!
        { id: 'v-4', customer_id: 'cust-4', status: 'cancelled' },
      ],
      reschedules: [
        { scheduled_service_id: 'v-1', customer_id: 'cust-1', original_date: '2026-12-12', new_date: '2026-12-15', original_window: '09:00-10:00', new_window: '11:00-12:00', created_at: '2026-12-10T16:00:00Z' },
        { scheduled_service_id: 'v-2', customer_id: 'cust-2', original_date: '2026-12-12', new_date: '2026-12-12', original_window: '09:00-10:00', new_window: '09:00-10:00', created_at: '2026-12-10T16:00:00Z' },
      ],
      transitions: [
        { job_id: 'v-3', from_status: 'confirmed', to_status: 'cancelled', transitioned_at: '2026-12-10T16:00:00Z' },
        { job_id: 'v-4', from_status: 'confirmed', to_status: 'cancelled', transitioned_at: '2026-12-10T16:00:00Z' },
      ],
    });

    const ev = await loadEvidence(conn, [slotMoved, techOnlyMove, reversedCancel, cancelledNow], { ignoreGate: true, now: NOW });
    expect(ev.get('t-slot')?.reschedule_handled_after_card).toBe(true);
    expect(ev.get('t-tech')?.reschedule_handled_after_card).toBeUndefined();
    expect(ev.get('t-rev')?.reschedule_handled_after_card).toBeUndefined();
    expect(ev.get('t-can')?.reschedule_handled_after_card).toBe(true);
    expect(classifyTriageItem(slotMoved, { evidence: ev }, { now: NOW }))
      .toEqual({ action: 'resolve', rule: 'reschedule_handled_after_card' });
    expect(classifyTriageItem(cancelledNow, { evidence: ev }, { now: NOW }))
      .toEqual({ action: 'resolve', rule: 'reschedule_handled_after_card' });
  });
});

describe('expireStaleCandidates (spoken call field suggestions)', () => {
  test('expires only pending rows older than 14 days and never touches customers table', async () => {
    const rows = [
      { id: 'old-pending', status: 'pending', created_at: new Date('2026-12-01T00:00:00Z'), reviewed_at: null },
      { id: 'fresh-pending', status: 'pending', created_at: new Date('2026-12-15T00:00:00Z'), reviewed_at: null },
      { id: 'old-accepted', status: 'accepted', created_at: new Date('2026-11-01T00:00:00Z'), reviewed_at: new Date('2026-11-02T00:00:00Z') },
    ];
    const touchedTables = [];
    const fakeDb = (table) => {
      touchedTables.push(table);
      const preds = [];
      const chain = {
        where(a, b, c) {
          if (typeof a === 'object') {
            for (const [k, v] of Object.entries(a)) preds.push((r) => r[k] === v);
          } else if (b === '<') {
            preds.push((r) => r[a] < c);
          }
          return chain;
        },
        update(patch) {
          let count = 0;
          for (const r of rows) {
            if (preds.every((p) => p(r))) {
              Object.assign(r, patch);
              count += 1;
            }
          }
          return Promise.resolve(count);
        },
      };
      return chain;
    };
    fakeDb.schema = { hasTable: async () => true };

    const res = await expireStaleCandidates({ conn: fakeDb, maxAgeDays: 14, now: NOW });
    expect(res).toEqual({ expired: 1 });
    expect(touchedTables).toEqual(['customer_field_candidates']);
    expect(rows.find((r) => r.id === 'old-pending').status).toBe('expired');
    expect(rows.find((r) => r.id === 'fresh-pending').status).toBe('pending');
    expect(rows.find((r) => r.id === 'old-accepted').status).toBe('accepted');
  });
});
