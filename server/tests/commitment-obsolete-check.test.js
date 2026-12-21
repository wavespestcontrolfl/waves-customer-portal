'use strict';

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const { groundExtraction, isBareAcknowledgment } = require('../services/sms-operational-extractor');
const {
  evaluateObsoleteCommitment,
  isBareAckCommitment,
  matchesWholeReplyEstimateDecline,
} = require('../services/commitment-obsolete-check');

describe('commitment obsolete guard and bare-acknowledgment filtering', () => {
  test('groundExtraction drops bare "Yes" / "Sounds good" inbound kind=other obligations', () => {
    const grounded = groundExtraction({
      obligations: [{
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
      }],
      facts: [],
      additional_properties: [],
    }, {
      message: { id: 'sms-1', direction: 'inbound', message_body: 'Yes', created_at: '2026-12-16T15:00:00Z' },
      properties: [],
      captureCommitments: true,
    });

    expect(isBareAcknowledgment('Yes')).toBe(true);
    expect(isBareAcknowledgment('Sounds good!')).toBe(true);
    expect(isBareAcknowledgment('Yes please reschedule Tuesday')).toBe(false);
    expect(grounded.obligations).toEqual([]);
  });

  test('evaluateObsoleteCommitment enforces strict post-commitment cancellation and whole-reply estimate settlement proofs', async () => {
    const makeConn = ({
      upcomingVisits = false,
      cancelledAfter = false,
      nonTerminalEstimate = false,
      settledEstimate = true,
      customer = { id: 'c-1', active: false, churned_at: '2026-11-17T12:00:00Z' },
    } = {}) => {
      const chain = (table) => {
        const state = { table, isCancelledQuery: false, isNonTerminalEst: false };
        const q = {
          where: jest.fn((arg) => {
            if (typeof arg === 'function') arg(q);
            return q;
          }),
          whereIn: jest.fn((col, vals) => {
            if (table === 'scheduled_services' && Array.isArray(vals) && vals.includes('cancelled')) state.isCancelledQuery = true;
            return q;
          }),
          whereNull: jest.fn((col) => {
            if (table === 'estimates' && col === 'archived_at') state.isNonTerminalEst = true;
            return q;
          }),
          whereNotIn: jest.fn(() => q),
          whereNotNull: jest.fn(() => q),
          whereRaw: jest.fn(() => q),
          orWhereNotIn: jest.fn(() => q),
          orWhereNotNull: jest.fn(() => q),
          modify: jest.fn((fn) => { fn(q); return q; }),
          first: jest.fn(async () => {
            if (table === 'customers') return customer;
            if (table === 'scheduled_services') {
              if (state.isCancelledQuery) return cancelledAfter ? { id: 'ss-cancel' } : null;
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
      return jest.fn((table) => chain(table));
    };

    const bare = await evaluateObsoleteCommitment(makeConn(), {
      row: { status: 'open', party: 'waves', human_state: null, kind: 'other', description: 'Yes', evidence: [{ quote: 'Yes' }] },
    });
    expect(bare).toMatchObject({ kind: 'obsolete_bare_ack' });
    expect(isBareAckCommitment({ kind: 'other', description: 'Yes', evidence: [{ quote: 'Yes' }] })).toBe(true);

    const inactiveSchedule = await evaluateObsoleteCommitment(makeConn({ upcomingVisits: false }), {
      row: {
        status: 'open',
        party: 'waves',
        human_state: null,
        kind: 'schedule_visit',
        description: 'reschedule me for 11/24 at noon',
        sms_context: { source_at: '2026-11-07T15:00:00Z', basis: 'request' },
      },
      customer: { id: 'c-1', active: false, churned_at: '2026-11-17T12:00:00Z' },
    });
    expect(inactiveSchedule).toMatchObject({ kind: 'obsolete_inactive_customer' });

    const winBackQuote = await evaluateObsoleteCommitment(makeConn({ upcomingVisits: false }), {
      row: {
        status: 'open',
        party: 'waves',
        human_state: null,
        kind: 'send_estimate',
        description: 'please send me a new quote',
        sms_context: { source_at: '2026-12-01T15:00:00Z', basis: 'request' },
      },
      customer: { id: 'c-1', active: false, churned_at: '2026-11-17T12:00:00Z' },
    });
    expect(winBackQuote).toBeNull();

    const postChurnSchedule = await evaluateObsoleteCommitment(makeConn({ upcomingVisits: false, cancelledAfter: false }), {
      row: {
        status: 'open',
        party: 'waves',
        human_state: null,
        kind: 'schedule_visit',
        description: 'can we start back up next week',
        sms_context: { source_at: '2026-12-01T15:00:00Z', basis: 'request' },
      },
      customer: { id: 'c-1', active: false, churned_at: '2026-11-17T12:00:00Z' },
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
      customer: { id: 'c-1', active: false, churned_at: '2026-11-17T12:00:00Z' },
    });
    expect(staffPromise).toBeNull();

    const declined = await evaluateObsoleteCommitment(makeConn({ nonTerminalEstimate: false, settledEstimate: true, upcomingVisits: false }), {
      row: {
        status: 'open',
        party: 'waves',
        human_state: null,
        kind: 'other',
        description: 'We decided to go with another company.',
        sms_context: { source_at: '2026-12-09T15:00:00Z', basis: 'request' },
      },
      customer: { id: 'c-2', active: true, churned_at: null },
      sourceText: 'Thank you for your patience. We decided to go with another company.',
      channel: 'email',
    });
    expect(declined).toMatchObject({ kind: 'obsolete_estimate_declined' });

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
      { kind: 'other', description: 'cancel my pest service, we went with another company' },
      { sourceText: 'Please cancel my pest service, we went with another company', channel: 'email' },
    )).toBe(false);
  });
});
