'use strict';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const {
  classifyTriageItem,
  loadEvidence,
} = require('../services/triage-auto-resolve');
const { expireStaleCandidates } = require('../services/call-field-candidates');

const NOW = new Date('2026-12-19T12:00:00Z');
const CARD_TIME = '2026-12-10T15:00:00Z';

function makeChain(rows = []) {
  const calls = { whereRaw: [], where: [], whereIn: [] };
  const chain = {
    _calls: calls,
    where(...args) { calls.where.push(args); return chain; },
    whereIn(...args) { calls.whereIn.push(args); return chain; },
    whereNot(...args) { return chain; },
    whereNull(...args) { return chain; },
    whereNotNull(...args) { return chain; },
    whereRaw(...args) { calls.whereRaw.push(args); return chain; },
    leftJoin() { return chain; },
    orderBy() { return chain; },
    select() { return Promise.resolve(rows); },
    then(resolve, reject) { return Promise.resolve(rows).then(resolve, reject); },
  };
  return chain;
}

function makeFakeConn({
  visits = [],
  sms = [],
  claimants = [],
  services = [],
} = {}) {
  const smsChains = [];
  const conn = (table) => {
    if (table === 'scheduled_services') return makeChain(visits);
    if (table === 'sms_log') {
      const ch = makeChain(sms);
      smsChains.push(ch);
      return ch;
    }
    if (table === 'triage_items as t') return makeChain(claimants);
    if (table === 'services') return makeChain(services);
    return makeChain([]);
  };
  conn.raw = (sql) => sql;
  conn._smsChains = smsChains;
  return conn;
}

function card(overrides = {}) {
  return {
    id: 't-1',
    call_log_id: 'call-1',
    status: 'open',
    reason_code: 'quote_promised',
    call_customer_id: 'cust-1',
    created_at: CARD_TIME,
    call_created_at: CARD_TIME,
    customer_deleted_at: null,
    payload: {},
    ...overrides,
  };
}

describe('Strict proof-only triage closers (owner 2026-12-19)', () => {
  test('quote_booked_after_card resolves quote_promised when a matching live parent visit is booked after the call', async () => {
    const item = card({
      reason_code: 'quote_promised',
      payload: { quote_scope: { requested_service_categories: ['pest_general'] } },
    });
    const conn = makeFakeConn({
      claimants: [{ id: 't-1', call_customer_id: 'cust-1' }],
      visits: [{
        id: 'v-1',
        customer_id: 'cust-1',
        status: 'confirmed',
        service_type: 'Quarterly Pest Control',
        service_category_snapshot: 'pest_general',
        created_at: '2026-12-11T16:00:00Z',
        updated_at: '2026-12-11T16:00:00Z',
      }],
    });

    const ev = await loadEvidence(conn, [item], { ignoreGate: true, now: NOW });
    expect(ev.get('t-1')?.quote_booked_after_card).toBe(true);
    expect(classifyTriageItem(item, { evidence: ev }, { now: NOW }))
      .toEqual({ action: 'resolve', rule: 'quote_booked_after_card' });
  });

  test('quote_booked_after_card NEVER closes on automated SMS, unsent drafts, recurring child visits, commercial quotes, or mismatched services', async () => {
    const commercial = card({ payload: { is_commercial: true } });
    const termiteAsk = card({
      id: 't-termite',
      payload: { quote_scope: { requested_service_categories: ['termite'] } },
    });
    const recurringChildOnly = card({ id: 't-child' });
    const noBooking = card({ id: 't-none' });

    const conn = makeFakeConn({
      claimants: [
        { id: 't-1', call_customer_id: 'cust-1' },
        { id: 't-termite', call_customer_id: 'cust-2' },
        { id: 't-child', call_customer_id: 'cust-3' },
        { id: 't-none', call_customer_id: 'cust-4' },
      ],
      visits: [
        { id: 'v-comm', customer_id: 'cust-1', status: 'confirmed', service_type: 'Commercial Pest', created_at: '2026-12-11T16:00:00Z' },
        { id: 'v-pest', customer_id: 'cust-2', status: 'confirmed', service_type: 'Quarterly Pest Control', service_category_snapshot: 'pest_general', created_at: '2026-12-11T16:00:00Z' },
        { id: 'v-rec', customer_id: 'cust-3', status: 'confirmed', recurring_parent_id: 'parent-1', service_type: 'Quarterly Pest Control', created_at: '2026-12-11T16:00:00Z' },
      ],
      sms: [{ customer_id: 'cust-4', created_at: '2026-12-11T16:00:00Z' }],
    });

    const items = [
      commercial,
      { ...termiteAsk, call_customer_id: 'cust-2' },
      { ...recurringChildOnly, call_customer_id: 'cust-3' },
      { ...noBooking, call_customer_id: 'cust-4' },
    ];
    const ev = await loadEvidence(conn, items, { ignoreGate: true, now: NOW });
    for (const it of items) {
      expect(ev.get(it.id)?.quote_booked_after_card).toBeUndefined();
      expect(classifyTriageItem(it, { evidence: ev }, { now: NOW })).toBeNull();
    }
  });

  test('cancellation_handled_after_card stays OPEN if any active future visit remains, and closes only when 0 future visits + proof exist', async () => {
    const stillActive = card({ id: 't-open', reason_code: 'cancellation_request', call_customer_id: 'cust-a' });
    const cancelledClean = card({ id: 't-done', reason_code: 'cancellation_request', call_customer_id: 'cust-b' });
    const conn = makeFakeConn({
      claimants: [
        { id: 't-open', call_customer_id: 'cust-a' },
        { id: 't-done', call_customer_id: 'cust-b' },
      ],
      visits: [
        // Customer A had one visit cancelled, but STILL has an active future visit -> MUST stay open!
        { id: 'v-a1', customer_id: 'cust-a', status: 'cancelled', scheduled_date: '2026-12-12', updated_at: '2026-12-10T15:30:00Z' },
        { id: 'v-a2', customer_id: 'cust-a', status: 'confirmed', scheduled_date: '2026-12-25', updated_at: '2026-12-10T10:00:00Z' },
        // Customer B has 0 active future visits and a visit cancelled after the call -> closes!
        { id: 'v-b1', customer_id: 'cust-b', status: 'cancelled', scheduled_date: '2026-12-15', updated_at: '2026-12-10T15:10:00Z' },
      ],
    });

    const ev = await loadEvidence(conn, [stillActive, cancelledClean], { ignoreGate: true, now: NOW });
    expect(ev.get('t-open')?.cancellation_handled_after_card).toBeUndefined();
    expect(classifyTriageItem(stillActive, { evidence: ev }, { now: NOW })).toBeNull();
    expect(ev.get('t-done')?.cancellation_handled_after_card).toBe(true);
    expect(classifyTriageItem(cancelledClean, { evidence: ev }, { now: NOW }))
      .toEqual({ action: 'resolve', rule: 'cancellation_handled_after_card' });
  });

  test('reschedule_handled_after_card ignores raw updated_at bumps and enforces canonical staff-contact SMS SQL filters', async () => {
    const bumpedOnly = card({ id: 't-bump', reason_code: 'reschedule_or_cancel', call_customer_id: 'cust-x' });
    const staffReplied = card({ id: 't-sms', reason_code: 'reschedule_or_cancel', call_customer_id: 'cust-y' });
    const conn = makeFakeConn({
      claimants: [
        { id: 't-bump', call_customer_id: 'cust-x' },
        { id: 't-sms', call_customer_id: 'cust-y' },
      ],
      visits: [
        // Background job bumped updated_at on an existing confirmed visit -> NOT proof!
        { id: 'v-x1', customer_id: 'cust-x', status: 'confirmed', scheduled_date: '2026-12-22', created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-11T09:00:00Z' },
      ],
      sms: [
        { customer_id: 'cust-y', created_at: '2026-12-10T16:00:00Z' },
      ],
    });

    const ev = await loadEvidence(conn, [bumpedOnly, staffReplied], { ignoreGate: true, now: NOW });
    expect(ev.get('t-bump')?.reschedule_handled_after_card).toBeUndefined();
    expect(classifyTriageItem(bumpedOnly, { evidence: ev }, { now: NOW })).toBeNull();
    expect(ev.get('t-sms')?.reschedule_handled_after_card).toBe(true);
    expect(classifyTriageItem(staffReplied, { evidence: ev }, { now: NOW }))
      .toEqual({ action: 'resolve', rule: 'reschedule_handled_after_card' });

    // Confirm canonical staff-contact operatorReplySql + smsDeliveredSql were applied on sms_log.
    expect(conn._smsChains.length).toBeGreaterThan(0);
    const rawSqls = conn._smsChains[0]._calls.whereRaw.map(([s]) => String(s)).join('\n');
    expect(rawSqls).toMatch(/human_authored/);
    expect(rawSqls).toMatch(/status = 'delivered'/);
  });

  test('multi-card ambiguity fails closed when a customer has two open cards of the same reason_code', async () => {
    const c1 = card({ id: 't-1', call_log_id: 'call-1', reason_code: 'quote_promised', call_customer_id: 'cust-1' });
    const c2 = card({ id: 't-2', call_log_id: 'call-2', reason_code: 'quote_promised', call_customer_id: 'cust-1' });
    const conn = makeFakeConn({
      claimants: [
        { id: 't-1', call_customer_id: 'cust-1' },
        { id: 't-2', call_customer_id: 'cust-1' },
      ],
      visits: [{ id: 'v-1', customer_id: 'cust-1', status: 'confirmed', created_at: '2026-12-11T16:00:00Z' }],
    });

    const ev = await loadEvidence(conn, [c1, c2], { ignoreGate: true, now: NOW });
    expect(ev.get('t-1')?.quote_booked_after_card).toBeUndefined();
    expect(ev.get('t-2')?.quote_booked_after_card).toBeUndefined();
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
