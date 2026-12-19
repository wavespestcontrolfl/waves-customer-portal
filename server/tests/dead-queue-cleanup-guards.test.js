'use strict';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { classifyTriageItem, loadEvidence } = require('../services/triage-auto-resolve');
const { buildTriageItem } = require('../services/call-routing-gates');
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
  properties = [],
  visits = [],
  transitions = [],
  claimants = [],
  commercialSiblings = [],
  services = [],
} = {}) {
  const conn = (table) => {
    if (table === 'customer_properties') return makeChain(properties);
    if (table === 'scheduled_services') return makeChain(visits);
    if (table === 'job_status_history as h') return makeChain(transitions);
    if (table === 'triage_items as t') return makeChain(claimants);
    if (table === 'triage_items') return makeChain(commercialSiblings);
    if (table === 'services') return makeChain(services);
    return makeChain([]);
  };
  conn.raw = (sql) => sql;
  return conn;
}

const ON_FILE_ADDR = {
  customer_address_line1: '100 Main St',
  customer_address_line2: null,
  customer_city: 'Bradenton',
  customer_zip: '34211',
};

const SOLE_PROP = {
  id: 'prop-1',
  customer_id: 'cust-1',
  address_line1: '100 Main St',
  address_line2: null,
  city: 'Bradenton',
  zip: '34211',
};

function quoteCard(overrides = {}) {
  const extraction = overrides.call_extraction || {
    property: {
      property_type: 'residential',
      service_address: { street_line_1: '100 Main St', city: 'Bradenton', postal_code: '34211' },
    },
    service_request: {
      primary_service_category: 'pest_general',
      service_intent: 'recurring_membership_inquiry',
    },
    triage_flags: ['quote_promised'],
  };
  const built = buildTriageItem({
    callLogId: overrides.call_log_id || 'call-1',
    customerId: overrides.call_customer_id || 'cust-1',
    flag: 'quote_promised',
    extraction,
    onFileAddress: {
      address_line1: '100 Main St',
      address_line2: null,
      city: 'Bradenton',
      zip: '34211',
    },
  });
  return {
    id: 't-1',
    call_log_id: 'call-1',
    status: 'open',
    reason_code: 'quote_promised',
    call_customer_id: 'cust-1',
    created_at: CARD_TIME,
    call_created_at: CARD_TIME,
    customer_deleted_at: null,
    ...ON_FILE_ADDR,
    call_extraction: extraction,
    payload: built.payload,
    ...overrides,
  };
}

describe('Strict proof-only triage closers (owner 2026-12-19)', () => {
  test('quote_booked_after_card resolves quote_promised when a matching live parent booking covers service, cadence, and property', async () => {
    const item = quoteCard();
    const conn = makeFakeConn({
      properties: [SOLE_PROP],
      claimants: [{ id: 't-1', call_customer_id: 'cust-1' }],
      visits: [{
        id: 'v-1',
        customer_id: 'cust-1',
        property_id: 'prop-1',
        status: 'confirmed',
        is_recurring: true,
        service_type: 'Quarterly Pest Control',
        service_category_snapshot: 'pest_general',
        scheduled_date: '2026-12-20',
        created_at: '2026-12-11T16:00:00Z',
      }],
    });

    const ev = await loadEvidence(conn, [item], { ignoreGate: true, now: NOW });
    expect(ev.get('t-1')?.quote_booked_after_card).toBe(true);
    expect(classifyTriageItem(item, { evidence: ev }, { now: NOW }))
      .toEqual({ action: 'resolve', rule: 'quote_booked_after_card' });
  });

  test('quote_booked_after_card fails closed on missing scope, cadence mismatch, wrong property, recurring children, or real buildTriageItem commercial calls', async () => {
    const commercialExtraction = {
      property: { property_type: 'commercial', service_address: { street_line_1: '100 Main St', city: 'Bradenton', postal_code: '34211' } },
      service_request: { primary_service_category: 'pest_general', service_intent: 'recurring_membership_inquiry' },
      triage_flags: ['commercial_requires_quote', 'quote_promised'],
    };
    const builtCommercial = buildTriageItem({
      callLogId: 'call-comm',
      customerId: 'cust-comm',
      flag: 'quote_promised',
      extraction: commercialExtraction,
    });
    const commercialCard = quoteCard({
      id: 't-comm',
      call_log_id: 'call-comm',
      call_customer_id: 'cust-comm',
      call_extraction: commercialExtraction,
      payload: builtCommercial.payload,
    });
    const missingScope = quoteCard({ id: 't-noscope', call_log_id: 'call-ns', call_customer_id: 'cust-ns', payload: {} });
    const cadenceMismatch = quoteCard({ id: 't-cad', call_log_id: 'call-cad', call_customer_id: 'cust-cad' });
    const wrongProp = quoteCard({ id: 't-prop', call_log_id: 'call-prop', call_customer_id: 'cust-prop' });

    const conn = makeFakeConn({
      properties: [
        { ...SOLE_PROP, id: 'p-comm', customer_id: 'cust-comm' },
        { ...SOLE_PROP, id: 'p-ns', customer_id: 'cust-ns' },
        { ...SOLE_PROP, id: 'p-cad', customer_id: 'cust-cad' },
        { ...SOLE_PROP, id: 'p-prop', customer_id: 'cust-prop' },
        { id: 'p-other', customer_id: 'cust-prop', address_line1: '999 Rental Way', city: 'Sarasota', zip: '34232' },
      ],
      commercialSiblings: [{ call_log_id: 'call-comm' }],
      claimants: [
        { id: 't-comm', call_customer_id: 'cust-comm' },
        { id: 't-noscope', call_customer_id: 'cust-ns' },
        { id: 't-cad', call_customer_id: 'cust-cad' },
        { id: 't-prop', call_customer_id: 'cust-prop' },
      ],
      visits: [
        // Matching booking for commercial call -> blocked by commercial check
        { id: 'v-comm', customer_id: 'cust-comm', property_id: 'p-comm', status: 'confirmed', is_recurring: true, service_type: 'Quarterly Pest Control', service_category_snapshot: 'pest_general', scheduled_date: '2026-12-20', created_at: '2026-12-11T16:00:00Z' },
        // Booking for missing-scope card -> blocked because scope is empty
        { id: 'v-ns', customer_id: 'cust-ns', property_id: 'p-ns', status: 'confirmed', is_recurring: true, service_type: 'Quarterly Pest Control', service_category_snapshot: 'pest_general', scheduled_date: '2026-12-20', created_at: '2026-12-11T16:00:00Z' },
        // One-time booking against recurring_plan ask -> blocked by cadenceMatches
        { id: 'v-cad', customer_id: 'cust-cad', property_id: 'p-cad', status: 'confirmed', is_recurring: false, service_type: 'One-Time Pest Treatment', service_category_snapshot: 'pest_general', scheduled_date: '2026-12-20', created_at: '2026-12-11T16:00:00Z' },
        // Booking at a second rental property -> blocked by property mismatch
        { id: 'v-prop', customer_id: 'cust-prop', property_id: 'p-other', status: 'confirmed', is_recurring: true, service_type: 'Quarterly Pest Control', service_category_snapshot: 'pest_general', scheduled_date: '2026-12-20', created_at: '2026-12-11T16:00:00Z' },
      ],
    });

    const items = [commercialCard, missingScope, cadenceMismatch, wrongProp];
    const ev = await loadEvidence(conn, items, { ignoreGate: true, now: NOW });
    for (const it of items) {
      expect(ev.get(it.id)?.quote_booked_after_card).toBeUndefined();
      expect(classifyTriageItem(it, { evidence: ev }, { now: NOW })).toBeNull();
    }
  });

  test('cancellation_handled_after_card requires 0 active future visits AND a strictly post-card job_status_history cancel transition', async () => {
    const stillActive = quoteCard({ id: 't-open', reason_code: 'cancellation_request', call_customer_id: 'cust-a', payload: {} });
    const preCallOnly = quoteCard({ id: 't-pre', reason_code: 'cancellation_request', call_customer_id: 'cust-b', payload: {} });
    const cancelledClean = quoteCard({ id: 't-done', reason_code: 'cancellation_request', call_customer_id: 'cust-c', payload: {} });

    const conn = makeFakeConn({
      claimants: [
        { id: 't-open', call_customer_id: 'cust-a' },
        { id: 't-pre', call_customer_id: 'cust-b' },
        { id: 't-done', call_customer_id: 'cust-c' },
      ],
      visits: [
        // Customer A still has an active future visit -> MUST stay open!
        { id: 'v-a2', customer_id: 'cust-a', status: 'confirmed', scheduled_date: '2026-12-25' },
      ],
      transitions: [
        { job_id: 'v-a1', customer_id: 'cust-a', from_status: 'confirmed', to_status: 'cancelled', transitioned_at: '2026-12-10T15:30:00Z' },
        // Customer B only has a PRE-CALL cancel (30 min before card) -> MUST stay open!
        { job_id: 'v-b1', customer_id: 'cust-b', from_status: 'confirmed', to_status: 'cancelled', transitioned_at: '2026-12-10T14:30:00Z' },
        // Customer C has 0 active future visits + strictly post-card cancel transition -> closes!
        { job_id: 'v-c1', customer_id: 'cust-c', from_status: 'confirmed', to_status: 'cancelled', transitioned_at: '2026-12-10T15:10:00Z' },
      ],
    });

    const ev = await loadEvidence(conn, [stillActive, preCallOnly, cancelledClean], { ignoreGate: true, now: NOW });
    expect(ev.get('t-open')?.cancellation_handled_after_card).toBeUndefined();
    expect(ev.get('t-pre')?.cancellation_handled_after_card).toBeUndefined();
    expect(ev.get('t-done')?.cancellation_handled_after_card).toBe(true);
    expect(classifyTriageItem(cancelledClean, { evidence: ev }, { now: NOW }))
      .toEqual({ action: 'resolve', rule: 'cancellation_handled_after_card' });
  });

  test('reschedule_handled_after_card requires a bound visit and strictly post-card transition on THAT visit (ignores unbound cards & other visits)', async () => {
    const unbound = quoteCard({ id: 't-unbound', reason_code: 'reschedule_or_cancel', call_customer_id: 'cust-x', related_scheduled_service_id: null, payload: {} });
    const otherVisitMoved = quoteCard({ id: 't-other', reason_code: 'reschedule_or_cancel', call_customer_id: 'cust-y', related_scheduled_service_id: 'v-target', payload: {} });
    const boundMoved = quoteCard({ id: 't-ok', reason_code: 'reschedule_or_cancel', call_customer_id: 'cust-z', related_scheduled_service_id: 'v-z1', payload: {} });

    const conn = makeFakeConn({
      claimants: [
        { id: 't-unbound', call_customer_id: 'cust-x' },
        { id: 't-other', call_customer_id: 'cust-y' },
        { id: 't-ok', call_customer_id: 'cust-z' },
      ],
      transitions: [
        { job_id: 'v-x1', customer_id: 'cust-x', from_status: 'confirmed', to_status: 'rescheduled', transitioned_at: '2026-12-10T16:00:00Z' },
        { job_id: 'v-different', customer_id: 'cust-y', from_status: 'confirmed', to_status: 'rescheduled', transitioned_at: '2026-12-10T16:00:00Z' },
        { job_id: 'v-z1', customer_id: 'cust-z', from_status: 'confirmed', to_status: 'rescheduled', transitioned_at: '2026-12-10T16:00:00Z' },
      ],
    });

    const ev = await loadEvidence(conn, [unbound, otherVisitMoved, boundMoved], { ignoreGate: true, now: NOW });
    expect(ev.get('t-unbound')?.reschedule_handled_after_card).toBeUndefined();
    expect(ev.get('t-other')?.reschedule_handled_after_card).toBeUndefined();
    expect(ev.get('t-ok')?.reschedule_handled_after_card).toBe(true);
    expect(classifyTriageItem(boundMoved, { evidence: ev }, { now: NOW }))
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
