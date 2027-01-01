'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { buildCustomerRecord } = require('../services/auto-dispatch/proofreader/record');
const nightlyAuditEmail = require('../services/auto-dispatch/nightly-audit-email');
const { loadRepackNeighborMoves } = require('../services/auto-dispatch/protected-move-audit');

const NOW = new Date('2026-12-15T09:10:00Z');

describe('1. Proofreader visibility of signup confirmation emails (record.js)', () => {
  function fakeRecordConn(tables) {
    const fn = (table) => {
      const name = String(table).split(' ')[0];
      const chain = new Proxy({}, {
        get: (_t, prop) => {
          if (prop === 'then') return (res) => Promise.resolve(tables[name] || []).then(res);
          if (prop === 'first') return async () => (tables[name] || [])[0] || null;
          return () => chain;
        },
      });
      return chain;
    };
    fn.raw = (sql) => sql;
    return fn;
  }

  test('buildCustomerRecord includes delivered, delivered_at-only, and bounce-recovered signup appointment_line as system email entries', async () => {
    const conn = fakeRecordConn({
      customers: [{ email: 'alex@example.test', crm_notes: null, internal_notes: null, follow_up_notes: null, access_notes: null }],
      scheduled_services: [{ id: 's1', recurring_parent_id: null, notes: null, internal_notes: null }],
      email_messages: [
        {
          subject_snapshot: "You're booked with Waves Pest Control",
          payload_snapshot: { appointment_line: 'Your first visit is scheduled for Wednesday, December 16 with a 4:00 PM–6:00 PM arrival window.' },
          status: 'delivered',
          sent_at: '2026-12-14T17:21:00.000Z',
        },
        {
          subject_snapshot: 'Recovered booking email',
          payload_snapshot: { appointment_line: 'Your first visit is scheduled for Thursday, December 17 with a 9:00 AM–11:00 AM arrival window.' },
          status: 'bounced',
          sent_at: '2026-12-14T17:21:00.000Z',
          recovery_status: 'delivered',
          recovery_sent_at: '2026-12-14T18:05:00.000Z',
        },
        {
          subject_snapshot: 'Webhook delivered without sent_at',
          payload_snapshot: { appointment_line: 'Your first visit is scheduled for Friday, December 18 with a 1:00 PM–3:00 PM arrival window.' },
          status: 'delivered',
          sent_at: null,
          delivered_at: '2026-12-14T19:00:00.000Z',
        },
        {
          subject_snapshot: 'No slot email',
          payload_snapshot: { appointment_line: '' },
          status: 'delivered',
          sent_at: '2026-12-14T17:22:00.000Z',
        },
      ],
    });
    const rec = await buildCustomerRecord(conn, { customerId: 'cust-1', serviceId: 's1', asOf: NOW });
    const emailEntries = rec.entries.filter((e) => e.channel === 'email' && e.from === 'system');
    expect(emailEntries).toHaveLength(3);
    expect(emailEntries[0].text).toContain('Wednesday, December 16');
    expect(emailEntries[0].text).toContain('4:00 PM');
    expect(emailEntries[1].text).toContain('Thursday, December 17');
    expect(emailEntries[2].text).toContain('Friday, December 18');
  });
});

describe('2. waves-lesson nightly protected-move audit (protected-move-audit.js + nightly-audit-email.js)', () => {
  test('detectProtectedMoves flags recurring Visit 1 and signup-emailed root moves for both auto-dispatch and day-replan', async () => {
    const conn = (table) => {
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNull', 'whereNotNull', 'whereRaw']) chain[m] = () => chain;
      chain.select = async () => (table === 'scheduled_services as sv'
        ? [{ visit_id: 'svc-onetime-emailed', status: 'delivered', sent_at: '2026-12-14T17:00:00Z' }]
        : []);
      return chain;
    };
    conn.raw = (sql) => sql;

    const autoFlagged = await nightlyAuditEmail._private.detectProtectedMoves(conn, [
      {
        scheduled_service_id: 'svc-v1',
        is_recurring: true,
        recurring_parent_id: null,
        source_estimate_id: 'est-v1',
        first_name: 'Jordan',
        last_name: 'Test',
        city: 'Parrish',
        old_scheduled_date: '2026-12-16',
        new_scheduled_date: '2026-12-22',
      },
      {
        scheduled_service_id: 'svc-onetime-emailed',
        is_recurring: false,
        recurring_parent_id: null,
        source_estimate_id: 'est-ot',
        first_name: 'Casey',
        last_name: 'Test',
        city: 'Venice',
        old_scheduled_date: '2026-12-18',
        new_scheduled_date: '2026-12-21',
      },
      {
        scheduled_service_id: 'svc-child',
        is_recurring: true,
        recurring_parent_id: 'svc-v1',
        source_estimate_id: 'est-v1',
        first_name: 'Jordan',
        last_name: 'Test',
        city: 'Parrish',
        old_scheduled_date: '2027-03-16',
        new_scheduled_date: '2027-03-17',
      },
    ], 'Auto-dispatch', NOW);

    expect(autoFlagged).toHaveLength(2);
    expect(autoFlagged[0]).toMatchObject({ source: 'Auto-dispatch', reason: 'recurring first visit', fromDate: '2026-12-16', toDate: '2026-12-22' });
    expect(autoFlagged[1]).toMatchObject({ source: 'Auto-dispatch', reason: 'visit with a delivered signup confirmation email' });

    const issues = nightlyAuditEmail._private.buildIssuesList({
      todayEt: '2026-12-15',
      run: { status: 'completed', total_failed: 0 },
      dayReplan: { status: 'ran', mode: 'apply' },
      protectedMoves: [
        ...autoFlagged,
        { source: 'Overnight route re-plan', customer: 'Taylor Test (Bradenton)', fromDate: '2026-12-19', toDate: '2026-12-19', reason: 'recurring first visit' },
      ],
      failures: [],
      unexpectedSms: [],
      overlaps: [],
      splitVisits: [],
      rainBlocks: [],
      proofreaderHolds: [],
    });
    expect(issues).toHaveLength(3);
    expect(issues.every((i) => i.severity === 'high')).toBe(true);
    expect(issues[0].text).toContain('Auto-dispatch moved a protected recurring first visit');
    expect(issues[1].text).toContain('delivered signup confirmation email');
    expect(issues[2].text).toContain('Overnight route re-plan moved a protected recurring first visit');
  });

  test('detectProtectedMoves uses per-move transaction cutoff, excludes own reschedule_log, isolates per-move verdicts, and supports bounce-recovery + delivered_at + repack neighbors', async () => {
    const quotedLine = 'Your first visit is scheduled for Saturday, December 19 with a 3:00 PM–5:00 PM arrival window.';
    const conn = (table) => {
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNull', 'whereNotNull', 'whereRaw']) chain[m] = () => chain;
      chain.select = async () => {
        if (table === 'scheduled_services as sv') {
          return [
            {
              visit_id: 'svc-catchup',
              status: 'bounced',
              sent_at: '2026-12-15T09:15:00Z',
              recovery_status: 'delivered',
              recovery_sent_at: null,
              recovery_delivered_at: '2026-12-15T09:30:00Z',
              date_exception_at: null,
              appointment_line: quotedLine,
            },
            { visit_id: 'svc-earlier-moved', status: 'delivered', sent_at: '2026-12-14T17:00:00Z', date_exception_at: null, appointment_line: quotedLine },
          ];
        }
        if (table === 'reschedule_log as rl') {
          return [
            {
              id: 'rl-own-1',
              visit_id: 'svc-catchup',
              created_at: '2026-12-15T09:59:59Z',
              original_date: '2026-12-19',
              new_date: '2026-12-22',
              original_window: '15:00-16:00',
              reason_code: 'auto_dispatch',
            },
            {
              id: 'rl-prior-2',
              visit_id: 'svc-earlier-moved',
              created_at: '2026-12-15T09:20:00Z',
              original_date: '2026-12-19',
              new_date: '2026-12-19',
              original_window: '15:00-16:00',
              reason_code: 'admin_reschedule',
            },
          ];
        }
        return [];
      };
      return chain;
    };
    conn.raw = (sql) => sql;

    const flagged = await nightlyAuditEmail._private.detectProtectedMoves(conn, [
      {
        scheduled_service_id: 'svc-catchup',
        is_recurring: false,
        recurring_parent_id: null,
        source_estimate_id: 'est-2',
        first_name: 'Morgan',
        last_name: 'Test',
        city: 'Parrish',
        old_scheduled_date: '2026-12-19',
        old_window_start: '15:00:00',
        new_scheduled_date: '2026-12-22',
        pre_move_at: '2026-12-15T10:00:00Z',
        move_source: 'auto_dispatch',
      },
      // Second move of the SAME svc-catchup from Dec 22 -> must NOT also flag.
      {
        scheduled_service_id: 'svc-catchup',
        is_recurring: false,
        recurring_parent_id: null,
        source_estimate_id: 'est-2',
        first_name: 'Morgan',
        last_name: 'Test',
        city: 'Parrish',
        old_scheduled_date: '2026-12-22',
        old_window_start: '09:00:00',
        new_scheduled_date: '2026-12-23',
        pre_move_at: '2026-12-15T10:05:00Z',
        move_source: 'auto_dispatch',
      },
      // Superseded at 09:20Z BEFORE 10:00Z -> must NOT false-alert.
      {
        scheduled_service_id: 'svc-earlier-moved',
        is_recurring: false,
        recurring_parent_id: null,
        source_estimate_id: 'est-3',
        first_name: 'Riley',
        last_name: 'Test',
        city: 'Venice',
        old_scheduled_date: '2026-12-19',
        old_window_start: '15:00:00',
        new_scheduled_date: '2026-12-23',
        pre_move_at: '2026-12-15T10:00:00Z',
        move_source: 'auto_dispatch',
      },
      {
        reschedule_log_id: 'rl-repack-9',
        scheduled_service_id: 'svc-repack-v1',
        is_recurring: true,
        recurring_parent_id: null,
        source_estimate_id: 'est-9',
        first_name: 'Taylor',
        last_name: 'Test',
        city: 'Bradenton',
        old_scheduled_date: '2026-12-19',
        old_window_start: '11:00',
        new_scheduled_date: '2026-12-20',
        pre_move_at: '2026-12-15T09:15:00Z',
        move_source: 'auto_dispatch_repack',
        source_label: 'Auto-dispatch repack',
      },
      // A first visit that only changed its hour inside its day is allowed (owner 2027-01-01).
      {
        scheduled_service_id: 'svc-first-same-day',
        is_recurring: true,
        recurring_parent_id: null,
        old_scheduled_date: '2026-12-19',
        new_scheduled_date: '2026-12-19',
      },
    ], 'Auto-dispatch', '2026-12-15T09:10:00Z');

    expect(flagged).toHaveLength(2);
    expect(flagged[0]).toMatchObject({ source: 'Auto-dispatch', fromDate: '2026-12-19', toDate: '2026-12-22' });
    expect(flagged[0].customer).toContain('Morgan Test');
    expect(flagged[1]).toMatchObject({ source: 'Auto-dispatch repack', reason: 'recurring first visit' });
  });

  test('loadRepackNeighborMoves normalizes original_window start time and tags Auto-dispatch repack', async () => {
    const conn = () => {
      const chain = {};
      for (const m of ['leftJoin', 'where']) chain[m] = () => chain;
      chain.select = async () => [{
        reschedule_log_id: 'rl-1',
        scheduled_service_id: 'svc-1',
        old_scheduled_date: '2026-12-19',
        new_scheduled_date: '2026-12-19',
        original_window: '10:00-11:00',
        pre_move_at: '2026-12-15T09:15:00Z',
        is_recurring: true,
        recurring_parent_id: null,
        source_estimate_id: 'est-1',
        first_name: 'Alex',
        last_name: 'Test',
        city: 'Venice',
      }];
      return chain;
    };
    const rows = await loadRepackNeighborMoves(conn, new Date('2026-12-15T09:00:00Z'), new Date('2026-12-16T05:00:00Z'));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ old_window_start: '10:00', move_source: 'auto_dispatch_repack', source_label: 'Auto-dispatch repack' });
  });
});
