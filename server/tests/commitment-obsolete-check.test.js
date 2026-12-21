'use strict';

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const {
  TERMINAL_VISIT_STATUSES,
  evaluateObsoleteCommitment,
  matchesWholeReplyEstimateDecline,
} = require('../services/commitment-obsolete-check');

describe('commitment obsolete guard', () => {
  test('never dismisses bare affirmations ("Yes", "Ok", "Sounds good") without offer context', async () => {
    const conn = jest.fn(() => ({
      where: jest.fn().mockReturnThis(),
      first: jest.fn(async () => null),
      limit: jest.fn().mockReturnThis(),
      select: jest.fn(async () => [{ id: 'prop-1' }]),
    }));

    for (const text of ['Yes', 'Ok', 'Sounds good', 'Sure']) {
      const result = await evaluateObsoleteCommitment(conn, {
        row: {
          status: 'open',
          party: 'waves',
          human_state: null,
          kind: 'other',
          description: text,
          evidence: [{ quote: text }],
          sms_context: { source_at: '2026-12-16T15:00:00Z', basis: 'request' },
        },
        customer: { id: 'c-1', active: true, churned_at: null },
        sourceText: text,
        channel: 'sms',
        direction: 'inbound',
      });
      expect(result).toBeNull();
    }
  });

  test('enforces strict inactive-churn, full-property-history scope, handoff delivery, and mixed-message guards', async () => {
    expect(TERMINAL_VISIT_STATUSES).not.toContain('rescheduled');

    const makeConn = ({
      upcomingVisits = false,
      nonTerminalEstimate = false,
      settledEstimate = true,
      allProperties = [{ id: 'prop-1' }],
      customer = { id: 'c-1', active: false, churned_at: '2026-11-17' },
    } = {}) => {
      const calls = [];
      const chain = (table) => {
        const state = { table, isNonTerminalEst: false, cols: [], notNullCols: [], orWhereArgs: [], rawSql: [], whereNullCols: [] };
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
            state.whereNullCols.push(col);
            if (table === 'estimates' && col === 'archived_at') state.isNonTerminalEst = true;
            return q;
          }),
          whereNotIn: jest.fn((col, vals) => { state.cols.push(['notIn', col, vals]); return q; }),
          whereNotNull: jest.fn((col) => { state.notNullCols.push(col); return q; }),
          whereRaw: jest.fn((sql, bindings) => { state.rawSql.push({ sql, bindings }); return q; }),
          orWhereRaw: jest.fn((sql, bindings) => { state.rawSql.push({ sql, bindings }); return q; }),
          orWhereNull: jest.fn((col) => { state.whereNullCols.push(col); return q; }),
          orWhereNotIn: jest.fn(() => q),
          orWhereNotNull: jest.fn(() => q),
          limit: jest.fn(() => q),
          select: jest.fn(async () => {
            calls.push(state);
            if (table === 'customer_properties') return allProperties;
            return [];
          }),
          modify: jest.fn((fn) => { fn(q); return q; }),
          first: jest.fn(async () => {
            calls.push(state);
            if (table === 'customers') return customer;
            if (table === 'scheduled_services') return upcomingVisits ? { id: 'ss-1' } : null;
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

    // Pre-churn inbound scheduling ask: active=false AND churned_at DATE > ET source date.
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
    // Upcoming-visit guard includes past-dated rescheduled rows regardless of scheduled_date.
    expect(inactiveConn.calls.some((c) => c.table === 'scheduled_services' && c.orWhereArgs.some((a) => a.status === 'rescheduled'))).toBe(true);

    // Reactivated customer (active=true with historical churned_at) is never dismissed.
    expect(await evaluateObsoleteCommitment(makeConn({ upcomingVisits: false }), {
      row: {
        status: 'open',
        party: 'waves',
        human_state: null,
        kind: 'schedule_visit',
        description: 'reschedule me for 11/24 at noon',
        sms_context: { source_at: '2026-11-07T15:00:00Z', basis: 'request' },
      },
      customer: { id: 'c-1', active: true, churned_at: '2026-11-17' },
    })).toBeNull();

    // Same-day/post-churn asks, technician follow-ups (e.g. spill cleanup), win-back quotes, and staff promises are never dismissed.
    for (const row of [
      { kind: 'schedule_visit', description: 'start back up today', sms_context: { source_at: '2026-11-17T22:00:00Z', basis: 'request' } },
      { kind: 'technician_follow_up', description: 'tech left spray on patio please clean up', sms_context: { source_at: '2026-11-07T15:00:00Z', basis: 'request' } },
      { kind: 'send_estimate', description: 'please send me a new quote', sms_context: { source_at: '2026-12-01T15:00:00Z', basis: 'request' } },
      { kind: 'schedule_visit', description: 'can we start back up next week', sms_context: { source_at: '2026-12-01T15:00:00Z', basis: 'request' } },
      { kind: 'schedule_visit', description: 'we will reschedule you', sms_context: { source_at: '2026-11-07T15:00:00Z', basis: 'promise' } },
    ]) {
      expect(await evaluateObsoleteCommitment(makeConn({ upcomingVisits: false }), {
        row: { status: 'open', party: 'waves', human_state: null, ...row },
        customer: { id: 'c-1', active: false, churned_at: '2026-11-17' },
      })).toBeNull();
    }

    // Whole-reply competitor decline with unambiguous property + live-lead ownership + handoff delivery.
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
    expect(declinedConn.calls.some((c) => c.table === 'estimates' && c.rawSql.some((r) => String(r.sql).includes('FROM leads')))).toBe(true);
    expect(declinedConn.calls.some((c) => c.table === 'estimates' && c.rawSql.some((r) => String(r.sql).includes('deliveryState')))).toBe(true);
    expect(declinedConn.calls.some((c) => c.table === 'estimates' && c.cols.some((entry) => Array.isArray(entry) && entry[0] === 'declined_at'))).toBe(true);
    expect(declinedConn.calls.some((c) => c.table === 'estimates' && c.cols.some((entry) => entry && entry.property_id === 'prop-1'))).toBe(true);
    // Recurring-visit check for estimate decline must NOT restrict to scheduled_date >= today (past-dated overdue recurring visits also block).
    const recurringCall = declinedConn.calls.find((c) => c.table === 'scheduled_services');
    expect(recurringCall.cols.some((entry) => Array.isArray(entry) && entry[0] === 'scheduled_date')).toBe(false);

    // Even when intake assigned a property_id, full property history (including deactivated) is checked.
    expect(await evaluateObsoleteCommitment(makeConn({ allProperties: [{ id: 'prop-1' }, { id: 'prop-old-inactive' }] }), {
      row: {
        status: 'open',
        party: 'waves',
        human_state: null,
        kind: 'other',
        description: 'We decided to go with another company.',
        sms_context: { source_at: '2026-12-09T15:00:00Z', basis: 'request', property_id: 'prop-1' },
      },
      customer: { id: 'c-2', active: true, churned_at: null },
      sourceText: 'We decided to go with another company.',
      channel: 'email',
    })).toBeNull();

    // Unscoped decline checks ALL properties (including deactivated) so another property's estimate cannot close it.
    const unscopedConn = makeConn({ allProperties: [{ id: 'prop-1' }, { id: 'prop-old-inactive' }] });
    expect(await evaluateObsoleteCommitment(unscopedConn, {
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
    })).toBeNull();
    // Property query must NOT filter by active=true (so deactivated properties remain visible).
    expect(unscopedConn.calls.some((c) => c.table === 'customer_properties' && c.cols.some((entry) => entry && entry.active === true))).toBe(false);

    // Adopted email property (property_adopted=true) still rechecks full property history (including deactivated).
    expect(await evaluateObsoleteCommitment(makeConn({ allProperties: [{ id: 'prop-1' }, { id: 'prop-old-inactive' }] }), {
      row: {
        status: 'open',
        party: 'waves',
        human_state: null,
        kind: 'other',
        description: 'We decided to go with another company.',
        sms_context: { source_at: '2026-12-09T15:00:00Z', basis: 'request', property_id: 'prop-1', property_adopted: true },
      },
      customer: { id: 'c-2', active: true, churned_at: null },
      sourceText: 'We decided to go with another company.',
      channel: 'email',
    })).toBeNull();

    // Intake multi-property flags always fail closed even if only one property row remains.
    for (const extraCtx of [{ properties_at_intake: 2 }, { property_ambiguous: true }]) {
      expect(await evaluateObsoleteCommitment(makeConn({ allProperties: [{ id: 'prop-1' }] }), {
        row: {
          status: 'open',
          party: 'waves',
          human_state: null,
          kind: 'other',
          description: 'We decided to go with another company.',
          sms_context: { source_at: '2026-12-09T15:00:00Z', basis: 'request', ...extraCtx },
        },
        customer: { id: 'c-2', active: true, churned_at: null },
        sourceText: 'We decided to go with another company.',
        channel: 'email',
      })).toBeNull();
    }

    // Open estimate or actionable subject blocks dismissal.
    expect(await evaluateObsoleteCommitment(makeConn({ nonTerminalEstimate: true }), {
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
    })).toBeNull();

    expect(await evaluateObsoleteCommitment(makeConn(), {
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
    })).toBeNull();

    // Mixed SMS/email with device footer ("Sent from iPhone", "Sent from an iPhone"), dividers, opt-outs, or raw stripped "--" tail fail closed.
    const blockedReplies = [
      { sourceText: 'We went with another company.\nSent from iPhone\nPlease change my address.', channel: 'sms' },
      { sourceText: 'We went with another company.\nSent from an iPhone\nPlease send my receipt.', channel: 'sms' },
      { sourceText: 'We went with another company.', rawSourceText: 'We went with another company.\n--\nPlease refund my invoice.', channel: 'email' },
      { sourceText: 'We went with another company.', rawSourceText: 'We went with another company.\n&#45;&#45;\nPlease refund my invoice.', channel: 'email' },
      { sourceText: 'We went with another company.', rawSourceText: 'We went with another company.\nOn Tue, Dec 8 Waves wrote:\n> Quote\nPlease refund my invoice.', channel: 'email' },
      { sourceText: 'We went with another company.', rawSourceText: 'We went with another company. On Tue, Dec 8 Waves wrote: Quote\nPlease refund my invoice.', channel: 'email' },
      { sourceText: 'We went with another company.', rawSourceText: 'We went with another company.\n> Quoted line\nPlease refund my invoice.', channel: 'email' },
      { sourceText: 'We went with another company.\n--\nPlease send a new quote.', channel: 'sms' },
      { sourceText: 'We went with another company. STOP texting me.', channel: 'sms' },
      { sourceText: 'We went with another company. STOPALL', channel: 'sms' },
      { sourceText: 'We went with another company. CANCEL', channel: 'sms' },
      { sourceText: 'Please cancel my pest service, we went with another company', channel: 'email' },
      { sourceText: 'Please close it.', channel: 'email' },
      { sourceText: 'Not interested.', channel: 'email' },
    ];
    for (const opts of blockedReplies) {
      expect(matchesWholeReplyEstimateDecline(
        { kind: 'other', description: opts.sourceText, sms_context: { basis: 'request' } },
        opts,
      )).toBe(false);
    }

    expect(matchesWholeReplyEstimateDecline(
      { kind: 'other', description: 'Please close my estimate.', sms_context: { basis: 'request' } },
      { sourceText: 'Please close my estimate. Thank you.', channel: 'email' },
    )).toBe(true);
  });
});
