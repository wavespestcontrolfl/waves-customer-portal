'use strict';

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const { groundExtraction, isBareAcknowledgment } = require('../services/sms-operational-extractor');
const {
  TERMINAL_VISIT_STATUSES,
  evaluateObsoleteCommitment,
  isBareAckCommitment,
  matchesWholeReplyEstimateDecline,
} = require('../services/commitment-obsolete-check');

describe('commitment obsolete guard and bare-acknowledgment filtering', () => {
  test('groundExtraction drops bare "Yes" / "Sounds good" ONLY when the whole inbound message is a bare acknowledgment', () => {
    const bareObligation = {
      party: 'waves',
      kind: 'other',
      description: 'Yes',
      quote: 'Yes',
      basis: 'request',
      property_id: null,
      due_text: null,
      due_at: null,
      due_date: null,
      promise_firm: false,
      answered_by_payment: false,
    };

    const dropped = groundExtraction({
      obligations: [bareObligation],
      facts: [],
      additional_properties: [],
    }, {
      message: { id: 'sms-1', direction: 'inbound', message_body: 'Yes', created_at: '2026-12-16T15:00:00Z' },
      properties: [],
      captureCommitments: true,
    });

    const preservedWithActionableContext = groundExtraction({
      obligations: [bareObligation],
      facts: [],
      additional_properties: [],
    }, {
      message: { id: 'sms-2', direction: 'inbound', message_body: 'Yes, please reschedule me to Friday', created_at: '2026-12-16T15:00:00Z' },
      properties: [],
      captureCommitments: true,
    });

    const preservedOutboundPromise = groundExtraction({
      obligations: [{ ...bareObligation, description: 'Sure', quote: 'Sure', basis: 'promise', promise_firm: true }],
      facts: [],
      additional_properties: [],
    }, {
      message: { id: 'sms-3', direction: 'outbound', message_body: 'Sure', created_at: '2026-12-16T15:00:00Z' },
      properties: [],
      captureCommitments: true,
    });

    const preservedQuestionAck = groundExtraction({
      obligations: [{ ...bareObligation, description: 'Confirmed?', quote: 'Confirmed?' }],
      facts: [],
      additional_properties: [],
    }, {
      message: { id: 'sms-4', direction: 'inbound', message_body: 'Confirmed?', created_at: '2026-12-16T15:00:00Z' },
      properties: [],
      captureCommitments: true,
    });

    expect(isBareAcknowledgment('Yes')).toBe(true);
    expect(isBareAcknowledgment('Sounds good!')).toBe(true);
    expect(isBareAcknowledgment('Confirmed?')).toBe(false);
    expect(isBareAcknowledgment('Yes?')).toBe(false);
    expect(isBareAcknowledgment('Yes please reschedule Tuesday')).toBe(false);
    expect(dropped.obligations).toEqual([]);
    expect(preservedWithActionableContext.obligations).toHaveLength(1);
    expect(preservedOutboundPromise.obligations).toHaveLength(1);
    expect(preservedQuestionAck.obligations).toHaveLength(1);
  });

  test('evaluateObsoleteCommitment enforces staff-promise, full-source, DATE churn, cancelled_at, declined_at, and rescheduled guards', async () => {
    expect(TERMINAL_VISIT_STATUSES).not.toContain('rescheduled');

    const makeConn = ({
      upcomingVisits = false,
      nonTerminalEstimate = false,
      settledEstimate = true,
      activeProperties = [{ id: 'prop-1' }],
      customer = { id: 'c-1', active: false, churned_at: '2026-11-17' },
    } = {}) => {
      const calls = [];
      const chain = (table) => {
        const state = { table, isNonTerminalEst: false, cols: [], notNullCols: [], orWhereArgs: [], rawSql: [] };
        const q = {
          where: jest.fn((arg, op, val) => {
            if (typeof arg === 'function') arg.call(q, q);
            else if (typeof arg === 'string') state.cols.push([arg, op, val]);
            else if (arg && typeof arg === 'object') state.cols.push(arg);
            return q;
          }),
          orWhere: jest.fn((arg, op, val) => {
            if (typeof arg === 'function') arg.call(q, q);
            else if (typeof arg === 'string') state.cols.push([arg, op, val]);
            else if (arg && typeof arg === 'object') state.orWhereArgs.push(arg);
            return q;
          }),
          whereIn: jest.fn(() => q),
          whereNull: jest.fn((col) => {
            if (table === 'estimates' && col === 'archived_at') state.isNonTerminalEst = true;
            return q;
          }),
          whereNotIn: jest.fn((col, vals) => { state.cols.push(['notIn', col, vals]); return q; }),
          whereNotNull: jest.fn((col) => { state.notNullCols.push(col); return q; }),
          whereRaw: jest.fn((sql, bindings) => { state.rawSql.push({ sql, bindings }); return q; }),
          orWhereRaw: jest.fn((sql, bindings) => { state.rawSql.push({ sql, bindings }); return q; }),
          orWhereNotIn: jest.fn(() => q),
          orWhereNotNull: jest.fn(() => q),
          limit: jest.fn(() => q),
          select: jest.fn(async () => {
            calls.push(state);
            if (table === 'customer_properties') return activeProperties;
            return [];
          }),
          modify: jest.fn((fn) => { fn(q); return q; }),
          first: jest.fn(async () => {
            calls.push(state);
            if (table === 'customers') return customer;
            if (table === 'scheduled_services') {
              return upcomingVisits ? { id: 'ss-1' } : null;
            }
            if (table === 'estimates') {
              if (state.isNonTerminalEst) return nonTerminalEstimate ? { id: 'est-open' } : null;
              return settledEstimate ? { id: 'est-declined' } : null;
            }
            return null;
          }),
        };
        return q;
      };
      const conn = jest.fn((table) => chain(table));
      conn.calls = calls;
      return conn;
    };

    const bare = await evaluateObsoleteCommitment(makeConn(), {
      row: { status: 'open', party: 'waves', human_state: null, kind: 'other', description: 'Yes', evidence: [{ quote: 'Yes' }], sms_context: { basis: 'request' } },
      sourceText: 'Yes',
      direction: 'inbound',
    });
    expect(bare).toMatchObject({ kind: 'obsolete_bare_ack' });
    expect(isBareAckCommitment({ kind: 'other', description: 'Yes', evidence: [{ quote: 'Yes' }], sms_context: { basis: 'request' } }, { sourceText: 'Yes' })).toBe(true);

    // Never dismiss outbound staff promises or messages with actionable context/subject.
    expect(await evaluateObsoleteCommitment(makeConn(), {
      row: { status: 'open', party: 'waves', human_state: null, kind: 'other', description: 'Sure', evidence: [{ quote: 'Sure' }], sms_context: { basis: 'promise' } },
      sourceText: 'Sure',
      direction: 'outbound',
    })).toBeNull();
    expect(await evaluateObsoleteCommitment(makeConn(), {
      row: { status: 'open', party: 'waves', human_state: null, kind: 'other', description: 'Yes', evidence: [{ quote: 'Yes' }], sms_context: { basis: 'request' } },
      sourceText: 'Yes, please cancel my Friday visit',
      direction: 'inbound',
    })).toBeNull();
    expect(await evaluateObsoleteCommitment(makeConn(), {
      row: { status: 'open', party: 'waves', human_state: null, kind: 'other', description: 'Yes', evidence: [{ quote: 'Yes' }], sms_context: { basis: 'request' } },
      sourceText: 'Yes',
      ownSubject: 'Refund my invoice',
      direction: 'inbound',
    })).toBeNull();

    // Pre-churn inbound scheduling ask: churned_at DATE (2026-11-17) > ET source date (2026-11-07).
    const inactiveConn = makeConn({ upcomingVisits: false });
    const inactiveSchedule = await evaluateObsoleteCommitment(inactiveConn, {
      row: {
        status: 'open',
        party: 'waves',
        human_state: null,
        kind: 'schedule_visit',
        description: 'reschedule me for 11/24 at noon',
        sms_context: { source_at: '2026-11-07T15:00:00Z', basis: 'request' },
      },
      customer: { id: 'c-1', active: false, churned_at: '2026-11-17' },
    });
    expect(inactiveSchedule).toMatchObject({ kind: 'obsolete_inactive_customer' });
    // Upcoming-visit guard must include past-dated rescheduled rows regardless of scheduled_date.
    expect(inactiveConn.calls.some((c) => c.table === 'scheduled_services' && c.orWhereArgs.some((a) => a.status === 'rescheduled'))).toBe(true);

    // Reactivated customer (active=true with historical churned_at) must NEVER be dismissed.
    const reactivatedCustomer = await evaluateObsoleteCommitment(makeConn({ upcomingVisits: false }), {
      row: {
        status: 'open',
        party: 'waves',
        human_state: null,
        kind: 'schedule_visit',
        description: 'reschedule me for 11/24 at noon',
        sms_context: { source_at: '2026-11-07T15:00:00Z', basis: 'request' },
      },
      customer: { id: 'c-1', active: true, churned_at: '2026-11-17' },
    });
    expect(reactivatedCustomer).toBeNull();

    // Same-day or earlier churn DATE fails closed (no loose unrelated-visit cancellation fallback).
    const sameDayChurn = await evaluateObsoleteCommitment(makeConn({ upcomingVisits: false }), {
      row: {
        status: 'open',
        party: 'waves',
        human_state: null,
        kind: 'schedule_visit',
        description: 'can we start back up today',
        sms_context: { source_at: '2026-11-17T22:00:00Z', basis: 'request' },
      },
      customer: { id: 'c-1', active: false, churned_at: '2026-11-17' },
    });
    expect(sameDayChurn).toBeNull();

    const winBackQuote = await evaluateObsoleteCommitment(makeConn({ upcomingVisits: false }), {
      row: {
        status: 'open',
        party: 'waves',
        human_state: null,
        kind: 'send_estimate',
        description: 'please send me a new quote',
        sms_context: { source_at: '2026-12-01T15:00:00Z', basis: 'request' },
      },
      customer: { id: 'c-1', active: false, churned_at: '2026-11-17' },
    });
    expect(winBackQuote).toBeNull();

    const postChurnSchedule = await evaluateObsoleteCommitment(makeConn({ upcomingVisits: false }), {
      row: {
        status: 'open',
        party: 'waves',
        human_state: null,
        kind: 'schedule_visit',
        description: 'can we start back up next week',
        sms_context: { source_at: '2026-12-01T15:00:00Z', basis: 'request' },
      },
      customer: { id: 'c-1', active: false, churned_at: '2026-11-17' },
    });
    expect(postChurnSchedule).toBeNull();

    const staffPromise = await evaluateObsoleteCommitment(makeConn({ upcomingVisits: false }), {
      row: {
        status: 'open',
        party: 'waves',
        human_state: null,
        kind: 'schedule_visit',
        description: 'we will reschedule you',
        sms_context: { source_at: '2026-11-07T15:00:00Z', basis: 'promise' },
      },
      customer: { id: 'c-1', active: false, churned_at: '2026-11-17' },
    });
    expect(staffPromise).toBeNull();

    const declinedConn = makeConn({ nonTerminalEstimate: false, settledEstimate: true, upcomingVisits: false });
    const declined = await evaluateObsoleteCommitment(declinedConn, {
      row: {
        status: 'open',
        party: 'waves',
        human_state: null,
        kind: 'other',
        description: 'We decided to go with another company.',
        sms_context: { source_at: '2026-12-09T15:00:00Z', basis: 'request', property_id: 'prop-1' },
      },
      customer: { id: 'c-2', active: true, churned_at: null },
      sourceText: 'Thank you for your patience. We decided to go with another company.',
      channel: 'email',
    });
    expect(declined).toMatchObject({ kind: 'obsolete_estimate_declined' });
    // Reuses whereEstimateCustomerOwnership (live-lead ownership) + handedOffWithin (real delivery handoff).
    expect(declinedConn.calls.some((c) => c.table === 'estimates' && c.rawSql.some((r) => String(r.sql).includes('FROM leads')))).toBe(true);
    expect(declinedConn.calls.some((c) => c.table === 'estimates' && c.rawSql.some((r) => String(r.sql).includes('deliveryState')))).toBe(true);
    expect(declinedConn.calls.some((c) => c.table === 'estimates' && c.cols.some((entry) => Array.isArray(entry) && entry[0] === 'declined_at'))).toBe(true);
    expect(declinedConn.calls.some((c) => c.table === 'estimates' && c.cols.some((entry) => entry && entry.property_id === 'prop-1'))).toBe(true);

    // Multi-property ambiguity at intake (even after one property is deactivated) must fail closed.
    const multiPropNow = await evaluateObsoleteCommitment(makeConn({
      nonTerminalEstimate: false,
      settledEstimate: true,
      upcomingVisits: false,
      activeProperties: [{ id: 'prop-1' }, { id: 'prop-2' }],
    }), {
      row: {
        status: 'open',
        party: 'waves',
        human_state: null,
        kind: 'other',
        description: 'We decided to go with another company.',
        sms_context: { source_at: '2026-12-09T15:00:00Z', basis: 'request' },
      },
      customer: { id: 'c-2', active: true, churned_at: null },
      sourceText: 'We decided to go with another company.',
      channel: 'email',
    });
    expect(multiPropNow).toBeNull();

    const multiPropAtIntakeAfterDeactivation = await evaluateObsoleteCommitment(makeConn({
      nonTerminalEstimate: false,
      settledEstimate: true,
      upcomingVisits: false,
      activeProperties: [{ id: 'prop-1' }],
    }), {
      row: {
        status: 'open',
        party: 'waves',
        human_state: null,
        kind: 'other',
        description: 'We decided to go with another company.',
        sms_context: { source_at: '2026-12-09T15:00:00Z', basis: 'request', properties_at_intake: 2 },
      },
      customer: { id: 'c-2', active: true, churned_at: null },
      sourceText: 'We decided to go with another company.',
      channel: 'email',
    });
    expect(multiPropAtIntakeAfterDeactivation).toBeNull();

    const ambiguousFlagAfterDeactivation = await evaluateObsoleteCommitment(makeConn({
      nonTerminalEstimate: false,
      settledEstimate: true,
      upcomingVisits: false,
      activeProperties: [{ id: 'prop-1' }],
    }), {
      row: {
        status: 'open',
        party: 'waves',
        human_state: null,
        kind: 'other',
        description: 'We decided to go with another company.',
        sms_context: { source_at: '2026-12-09T15:00:00Z', basis: 'request', property_ambiguous: true },
      },
      customer: { id: 'c-2', active: true, churned_at: null },
      sourceText: 'We decided to go with another company.',
      channel: 'email',
    });
    expect(ambiguousFlagAfterDeactivation).toBeNull();

    // Generic declines that do not name estimate/quote/proposal ("Please close it", "Not interested") must fail closed.
    expect(matchesWholeReplyEstimateDecline(
      { kind: 'other', description: 'Please close it.', sms_context: { basis: 'request' } },
      { sourceText: 'Please close it.', channel: 'email' },
    )).toBe(false);
    expect(matchesWholeReplyEstimateDecline(
      { kind: 'other', description: 'Not interested.', sms_context: { basis: 'request' } },
      { sourceText: 'Not interested.', channel: 'email' },
    )).toBe(false);
    expect(matchesWholeReplyEstimateDecline(
      { kind: 'other', description: 'Please close my estimate.', sms_context: { basis: 'request' } },
      { sourceText: 'Please close my estimate. Thank you.', channel: 'email' },
    )).toBe(true);

    // SMS with divider/extra instruction or any Twilio opt-out keyword must NEVER auto-dismiss.
    expect(matchesWholeReplyEstimateDecline(
      { kind: 'other', description: 'We went with another company.', sms_context: { basis: 'request' } },
      { sourceText: 'We went with another company.\n--\nPlease send a new quote.', channel: 'sms' },
    )).toBe(false);
    expect(matchesWholeReplyEstimateDecline(
      { kind: 'other', description: 'We went with another company.', sms_context: { basis: 'request' } },
      { sourceText: 'We went with another company. STOP texting me.', channel: 'sms' },
    )).toBe(false);
    expect(matchesWholeReplyEstimateDecline(
      { kind: 'other', description: 'We went with another company.', sms_context: { basis: 'request' } },
      { sourceText: 'We went with another company. STOPALL', channel: 'sms' },
    )).toBe(false);
    expect(matchesWholeReplyEstimateDecline(
      { kind: 'other', description: 'We went with another company.', sms_context: { basis: 'request' } },
      { sourceText: 'We went with another company. CANCEL', channel: 'sms' },
    )).toBe(false);

    const partialDecline = await evaluateObsoleteCommitment(makeConn({ nonTerminalEstimate: false, settledEstimate: true, upcomingVisits: false }), {
      row: {
        status: 'open',
        party: 'waves',
        human_state: null,
        kind: 'other',
        description: 'We went with another company last year.',
        sms_context: { source_at: '2026-12-09T15:00:00Z', basis: 'request' },
      },
      customer: { id: 'c-2', active: true, churned_at: null },
      sourceText: 'We went with another company last year. Please send me a new quote.',
      channel: 'email',
    });
    expect(partialDecline).toBeNull();

    const actionableSubjectDecline = await evaluateObsoleteCommitment(makeConn({ nonTerminalEstimate: false, settledEstimate: true, upcomingVisits: false }), {
      row: {
        status: 'open',
        party: 'waves',
        human_state: null,
        kind: 'other',
        description: 'We decided to go with another company.',
        sms_context: { source_at: '2026-12-09T15:00:00Z', basis: 'request' },
      },
      customer: { id: 'c-2', active: true, churned_at: null },
      sourceText: 'We decided to go with another company.',
      ownSubject: 'Please refund my invoice',
      channel: 'email',
    });
    expect(actionableSubjectDecline).toBeNull();

    const stillOpen = await evaluateObsoleteCommitment(makeConn({ nonTerminalEstimate: true, settledEstimate: true, upcomingVisits: false }), {
      row: {
        status: 'open',
        party: 'waves',
        human_state: null,
        kind: 'other',
        description: 'close my estimate',
        sms_context: { source_at: '2026-12-06T15:00:00Z', basis: 'request' },
      },
      customer: { id: 'c-2', active: true, churned_at: null },
      sourceText: 'Please close my estimate. Thank you.',
      channel: 'email',
    });
    expect(stillOpen).toBeNull();

    expect(matchesWholeReplyEstimateDecline(
      { kind: 'other', description: 'cancel my pest service, we went with another company', sms_context: { basis: 'request' } },
      { sourceText: 'Please cancel my pest service, we went with another company', channel: 'email' },
    )).toBe(false);
  });
});
