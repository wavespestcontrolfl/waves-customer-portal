'use strict';

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const {
  INACTIVE_OBSOLETE_KINDS,
  TERMINAL_VISIT_STATUSES,
  evaluateObsoleteCommitment,
  buildObsoleteFulfillment,
} = require('../services/commitment-obsolete-check');

describe('commitment obsolete guard (pre-churn scheduling asks)', () => {
  const makeConn = ({
    upcomingVisits = false,
    openScheduleRequest = false,
    unresolvedConfirmedMiss = false,
    unresolvedManualNoShow = false,
    customer = { id: 'c-1', active: false, churned_at: '2026-11-17' },
  } = {}) => {
    const calls = [];
    const chain = (table) => {
      const state = { table, orWhereArgs: [], orWhereNotNullCols: [] };
      const q = {
        join: jest.fn(() => q),
        leftJoin: jest.fn(() => q),
        where: jest.fn((arg) => {
          if (typeof arg === 'function') arg.call(q, q);
          return q;
        }),
        orWhere: jest.fn((arg) => {
          if (typeof arg === 'function') arg.call(q, q);
          else if (arg && typeof arg === 'object') state.orWhereArgs.push(arg);
          return q;
        }),
        whereNull: jest.fn(() => q),
        whereNotNull: jest.fn(() => q),
        orWhereNotNull: jest.fn((col) => {
          state.orWhereNotNullCols.push(col);
          return q;
        }),
        whereNotExists: jest.fn(() => q),
        whereNotIn: jest.fn(() => q),
        orWhereNotIn: jest.fn(() => q),
        first: jest.fn(async () => {
          calls.push(state);
          if (table === 'customers') return customer;
          if (table === 'scheduled_services') return upcomingVisits ? { id: 'ss-1' } : null;
          if (table === 'scheduled_services as ss') return unresolvedManualNoShow ? { id: 'ss-ns' } : null;
          if (table === 'service_requests') return openScheduleRequest ? { id: 'sr-1' } : null;
          if (table.startsWith('reschedule_log')) return unresolvedConfirmedMiss ? { id: 'rl-1' } : null;
          return null;
        }),
      };
      return q;
    };
    const conn = jest.fn((table) => chain(table));
    conn.calls = calls;
    return conn;
  };

  test('dismisses pre-churn inbound scheduling asks on currently inactive accounts with zero active/rescheduled visits', async () => {
    expect(TERMINAL_VISIT_STATUSES).not.toContain('rescheduled');
    expect([...INACTIVE_OBSOLETE_KINDS]).toEqual(['schedule_visit', 'send_estimate', 'send_appointment_confirmation', 'send_reschedule_link']);

    const conn = makeConn({ upcomingVisits: false });
    const res = await evaluateObsoleteCommitment(conn, {
      row: {
        status: 'open',
        party: 'waves',
        human_state: null,
        kind: 'schedule_visit',
        description: 'reschedule me for 11/24 at noon',
        sms_context: { source_at: '2026-11-07T15:00:00Z', basis: 'request' },
      },
      customer: { id: 'c-1', active: false, churned_at: '2026-11-17' },
      direction: 'inbound',
    });
    expect(res).toMatchObject({ kind: 'obsolete_inactive_customer' });
    // Upcoming-visit guard includes past-dated rescheduled and held rows regardless of scheduled_date.
    expect(conn.calls.some((c) => c.table === 'scheduled_services'
      && c.orWhereArgs.some((a) => a.status === 'rescheduled')
      && c.orWhereNotNullCols.includes('held_at'))).toBe(true);

    const proof = buildObsoleteFulfillment(res, new Date('2026-12-20T15:00:00Z'));
    expect(proof).toEqual({
      kind: 'obsolete_inactive_customer',
      basis: 'customer_inactive_no_upcoming_visits',
      closed_by: 'commitment_obsolete_guard',
      closed_at: '2026-12-20T15:00:00.000Z',
    });
  });

  test('fails closed on active/reactivated customers, upcoming visits, post-churn asks, outbound/staff promises, and non-scheduling kinds', async () => {
    // Reactivated customer (active=true with stale historical churned_at).
    expect(await evaluateObsoleteCommitment(makeConn({ upcomingVisits: false }), {
      row: { status: 'open', party: 'waves', human_state: null, kind: 'schedule_visit', sms_context: { source_at: '2026-11-07T15:00:00Z', basis: 'request' } },
      customer: { id: 'c-1', active: true, churned_at: '2026-11-17' },
      direction: 'inbound',
    })).toBeNull();

    // Upcoming or rescheduled visit present.
    expect(await evaluateObsoleteCommitment(makeConn({ upcomingVisits: true }), {
      row: { status: 'open', party: 'waves', human_state: null, kind: 'schedule_visit', sms_context: { source_at: '2026-11-07T15:00:00Z', basis: 'request' } },
      customer: { id: 'c-1', active: false, churned_at: '2026-11-17' },
      direction: 'inbound',
    })).toBeNull();

    // Open portal schedule_change request blocks dismissal even if original visit date passed.
    expect(await evaluateObsoleteCommitment(makeConn({ upcomingVisits: false, openScheduleRequest: true }), {
      row: { status: 'open', party: 'waves', human_state: null, kind: 'schedule_visit', sms_context: { source_at: '2026-11-07T15:00:00Z', basis: 'request' } },
      customer: { id: 'c-1', active: false, churned_at: '2026-11-17' },
      direction: 'inbound',
    })).toBeNull();

    // Unresolved confirmed miss in reschedule_log blocks dismissal because it still awaits rebooking.
    expect(await evaluateObsoleteCommitment(makeConn({ upcomingVisits: false, unresolvedConfirmedMiss: true }), {
      row: { status: 'open', party: 'waves', human_state: null, kind: 'schedule_visit', sms_context: { source_at: '2026-11-07T15:00:00Z', basis: 'request' } },
      customer: { id: 'c-1', active: false, churned_at: '2026-11-17' },
      direction: 'inbound',
    })).toBeNull();

    // Manually marked no_show without a later resolved reschedule_log entry blocks dismissal during the write gap.
    expect(await evaluateObsoleteCommitment(makeConn({ upcomingVisits: false, unresolvedManualNoShow: true }), {
      row: { status: 'open', party: 'waves', human_state: null, kind: 'schedule_visit', sms_context: { source_at: '2026-11-07T15:00:00Z', basis: 'request' } },
      customer: { id: 'c-1', active: false, churned_at: '2026-11-17' },
      direction: 'inbound',
    })).toBeNull();

    // Same-day/post-churn asks, missing/malformed basis or direction, win-back quotes, technician follow-ups, bare "Yes", and staff promises.
    for (const [row, direction] of [
      [{ kind: 'schedule_visit', sms_context: { source_at: '2026-11-17T22:00:00Z', basis: 'request' } }, 'inbound'],
      [{ kind: 'schedule_visit', sms_context: { source_at: '2026-12-01T15:00:00Z', basis: 'request' } }, 'inbound'],
      [{ kind: 'schedule_visit', sms_context: { source_at: '2026-11-07T15:00:00Z' } }, 'inbound'],
      [{ kind: 'schedule_visit', sms_context: { source_at: '2026-11-07T15:00:00Z', basis: 'unknown' } }, 'inbound'],
      [{ kind: 'schedule_visit', sms_context: { source_at: '2026-11-07T15:00:00Z', basis: 'request' } }, 'unknown'],
      [{ kind: 'schedule_visit', sms_context: { source_at: '2026-11-07T15:00:00Z', basis: 'request' } }, undefined],
      [{ kind: 'send_estimate', sms_context: { source_at: '2026-12-01T15:00:00Z', basis: 'request' } }, 'inbound'],
      [{ kind: 'technician_follow_up', sms_context: { source_at: '2026-11-07T15:00:00Z', basis: 'request' } }, 'inbound'],
      [{ kind: 'other', sms_context: { source_at: '2026-11-07T15:00:00Z', basis: 'request' } }, 'inbound'],
      [{ kind: 'schedule_visit', sms_context: { source_at: '2026-11-07T15:00:00Z', basis: 'promise' } }, 'inbound'],
      [{ kind: 'schedule_visit', sms_context: { source_at: '2026-11-07T15:00:00Z', basis: 'request' } }, 'outbound'],
    ]) {
      expect(await evaluateObsoleteCommitment(makeConn({ upcomingVisits: false }), {
        row: { status: 'open', party: 'waves', human_state: null, ...row },
        customer: { id: 'c-1', active: false, churned_at: '2026-11-17' },
        direction,
      })).toBeNull();
    }
  });
});
