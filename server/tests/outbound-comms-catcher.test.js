'use strict';

jest.mock('../services/notification-service', () => ({
  notifyAdmin: jest.fn(async () => ({ id: 'notif-1' })),
  _private: {
    openToCloser: jest.fn((query) => query),
    doneColumns: jest.fn((opts) => ({ done_at: opts.at, done_by: opts.by, resolution: opts.resolution })),
  },
}));

const NotificationService = require('../services/notification-service');
const {
  TRIAL_END_ET,
  trialActive,
  isConfusionReply,
  isHumanAnsweredCall,
  withoutQueueParents,
  detectOutboundCommsIssues,
  runOutboundCommsCatcher,
  collectWeeklyCommsCatcherLine,
} = require('../services/outbound-comms-catcher');

function makeMockConn({ sms = [], calls = [], emails = [], reviewed = [], jobHealth = null, onNotifUpdate = null } = {}) {
  const makeChain = (rows, isNotif = false) => {
    let onlyOpen = false;
    const chain = {
      leftJoin: () => chain,
      where: () => chain,
      whereIn: () => chain,
      whereNot: () => chain,
      whereNull: (col) => { if (col === 'done_at') onlyOpen = true; return chain; },
      whereNotNull: () => chain,
      whereRaw: () => chain,
      andWhere: () => chain,
      orderBy: () => chain,
      select: async () => rows,
      first: async () => (Array.isArray(rows) ? rows[0] || null : rows),
      update: async (patch) => {
        if (isNotif && onNotifUpdate) onNotifUpdate({ patch, onlyOpen });
        return 1;
      },
    };
    return chain;
  };
  const conn = (table) => {
    const name = String(table).split(/\s+/)[0];
    if (name === 'sms_log') return makeChain(sms);
    if (name === 'call_log') return makeChain(calls);
    if (name === 'email_messages') return makeChain(emails);
    if (name === 'notifications') return makeChain(reviewed, true);
    if (name === 'job_health') return makeChain(jobHealth);
    return makeChain([]);
  };
  conn.raw = (sql) => sql;
  return conn;
}

describe('outbound-comms-catcher ($0 cross-channel rules)', () => {
  const baseMs = Date.parse('2026-12-18T22:00:00Z'); // Fri Dec 18 5:00 PM ET

  test('catches automated reschedule text sent shortly after a manual SMS', () => {
    const issues = detectOutboundCommsIssues({
      windowStartMs: baseMs,
      smsRows: [
        {
          id: 'manual-1', customer_id: 'cust-1', first_name: 'Alex', last_name: 'Sample',
          direction: 'outbound', to_phone: '+15550100001', message_type: 'manual', operator_sent: true,
          message_body: '1 oclock on Sunday?', created_at: new Date(baseMs + 19 * 60000),
        },
        {
          id: 'auto-1', customer_id: 'cust-1', first_name: 'Alex', last_name: 'Sample',
          direction: 'outbound', to_phone: '+15550100001', message_type: 'reschedule_series_confirmation',
          message_body: "We'll text your arrival window the day before each visit.", created_at: new Date(baseMs + 26 * 60000),
        },
      ],
    });
    expect(issues).toHaveLength(1);
    expect(issues[0].kind).toBe('auto_after_human');
    expect(issues[0].customer).toBe('Alex S.');
  });

  test('catches scheduling email after a human-answered call while ignoring voicemails and unverified outbound legs', () => {
    expect(isHumanAnsweredCall({ direction: 'inbound', duration_seconds: 40, answered_by: 'voicemail', status: 'completed' })).toBe(false);
    expect(isHumanAnsweredCall({ direction: 'inbound', duration_seconds: 95, answered_by: 'human', status: 'completed' })).toBe(true);
    expect(isHumanAnsweredCall({ direction: 'outbound', duration_seconds: 45, status: 'completed', source: 'admin-click' })).toBe(false);
    expect(isHumanAnsweredCall({ direction: 'outbound', source: 'admin-click', v2_extraction_status: 'valid', is_voicemail: 'false', customer_leg_status: 'completed', customer_leg_seconds: 75 })).toBe(true);

    const issues = detectOutboundCommsIssues({
      windowStartMs: baseMs,
      callRows: [
        {
          id: 'call-vm', customer_id: 'cust-vm', first_name: 'Casey', last_name: 'Example',
          direction: 'inbound', from_phone: '+15550100002', status: 'completed', answered_by: 'voicemail',
          duration_seconds: 45, created_at: new Date(baseMs + 5 * 60000),
        },
        {
          id: 'call-human', customer_id: 'cust-2', first_name: 'Jordan', last_name: 'Example',
          direction: 'inbound', from_phone: '+15550100003', status: 'completed', answered_by: 'human',
          duration_seconds: 95, created_at: new Date(baseMs + 5 * 60000),
        },
      ],
      emailRows: [
        {
          id: 'email-vm', recipient_id: 'cust-vm', first_name: 'Casey', last_name: 'Example',
          phone: '+15550100002', template_key: 'appointment.rescheduled_day', created_at: new Date(baseMs + 12 * 60000),
        },
        {
          id: 'email-human', recipient_id: 'cust-2', first_name: 'Jordan', last_name: 'Example',
          phone: '+15550100003', template_key: 'appointment.rescheduled_day', created_at: new Date(baseMs + 15 * 60000),
        },
      ],
    });
    expect(issues).toHaveLength(1);
    expect(issues[0].customer).toBe('Jordan E.');
    expect(issues[0].summary).toContain('phone call');
  });

  test('detects bursts across intervening messages, excludes queue parents, and separates distinct recipient phones', () => {
    const deduped = withoutQueueParents([
      { id: 'parent-1', metadata: {} },
      { id: 'twin-1', metadata: { scheduled_sms_log_id: 'parent-1' } },
    ]);
    expect(deduped.map((r) => r.id)).toEqual(['twin-1']);

    const issues = detectOutboundCommsIssues({
      windowStartMs: baseMs,
      smsRows: [
        // Burst separated by an intervening receipt on the same phone -> MUST catch
        {
          id: 'b1', customer_id: 'cust-3', first_name: 'Taylor', last_name: 'Example',
          direction: 'outbound', to_phone: '+15550100004', message_type: 'confirmation',
          message_body: 'Booked', created_at: new Date(baseMs + 1000),
        },
        {
          id: 'mid', customer_id: 'cust-3', first_name: 'Taylor', last_name: 'Example',
          direction: 'outbound', to_phone: '+15550100004', message_type: 'receipt',
          message_body: 'Receipt', created_at: new Date(baseMs + 2000),
        },
        {
          id: 'b2', customer_id: 'cust-3', first_name: 'Taylor', last_name: 'Example',
          direction: 'outbound', to_phone: '+15550100004', message_type: 'appointment_reminder',
          message_body: 'Reminder', created_at: new Date(baseMs + 60000),
        },
        // Two distinct receipts within 5m must NOT false-alert
        {
          id: 'r1', customer_id: 'cust-6', first_name: 'Riley', last_name: 'Example',
          direction: 'outbound', to_phone: '+15550100008', message_type: 'receipt',
          message_body: 'Receipt for Invoice #1001 ($95)', created_at: new Date(baseMs + 1000),
        },
        {
          id: 'r2', customer_id: 'cust-6', first_name: 'Riley', last_name: 'Example',
          direction: 'outbound', to_phone: '+15550100008', message_type: 'receipt',
          message_body: 'Receipt for Invoice #1002 ($120)', created_at: new Date(baseMs + 2000),
        },
        // Legitimate multi-recipient fan-out to 2 different phone numbers under one customer_id -> MUST NOT flag
        {
          id: 'f1', customer_id: 'cust-4', first_name: 'Morgan', last_name: 'Example',
          direction: 'outbound', to_phone: '+15550100005', message_type: 'confirmation',
          message_body: 'Booked', created_at: new Date(baseMs + 1000),
        },
        {
          id: 'f2', customer_id: 'cust-4', first_name: 'Morgan', last_name: 'Example',
          direction: 'outbound', to_phone: '+15550100006', message_type: 'confirmation',
          message_body: 'Booked', created_at: new Date(baseMs + 2000),
        },
      ],
    });
    expect(issues).toHaveLength(1);
    expect(issues[0].kind).toBe('auto_sms_burst');
    expect(issues[0].customer).toBe('Taylor E.');
  });

  test('catches customer confusion reply on matching phone while ignoring normal Thank you', () => {
    expect(isConfusionReply('Wait, what time are you coming?')).toBe(true);
    expect(isConfusionReply('Thank you!')).toBe(false);

    const issues = detectOutboundCommsIssues({
      windowStartMs: baseMs,
      smsRows: [
        {
          id: 'auto-2', customer_id: 'cust-5', first_name: 'Sam', last_name: 'Example',
          direction: 'outbound', to_phone: '+15550100007', message_type: 'confirmation',
          message_body: "We'll text your arrival window the day before.", created_at: new Date(baseMs + 1000),
        },
        {
          id: 'in-1', customer_id: 'cust-5', first_name: 'Sam', last_name: 'Example',
          direction: 'inbound', from_phone: '+15550100007', message_type: 'inbound',
          message_body: 'Wait I thought you said 1pm?', created_at: new Date(baseMs + 5 * 60000),
        },
      ],
    });
    expect(issues).toHaveLength(1);
    expect(issues[0].kind).toBe('customer_question_after_auto');
  });

  test('uses call end time (start + duration) when checking the 2-hour clash window', () => {
    const issues = detectOutboundCommsIssues({
      windowStartMs: baseMs,
      callRows: [
        {
          id: 'call-long', customer_id: 'cust-long', first_name: 'Pat', last_name: 'Example',
          direction: 'inbound', from_phone: '+15550100009', status: 'completed', answered_by: 'human',
          duration_seconds: 20 * 60, created_at: new Date(baseMs - 130 * 60000),
        },
      ],
      smsRows: [
        {
          id: 'auto-after-long', customer_id: 'cust-long', first_name: 'Pat', last_name: 'Example',
          direction: 'outbound', to_phone: '+15550100009', message_type: 'appointment_rescheduled',
          message_body: "We'll text your arrival window.", created_at: new Date(baseMs + 5 * 60000),
        },
      ],
    });
    expect(issues).toHaveLength(1);
    expect(issues[0].kind).toBe('auto_after_human');
  });

  test('strips queue parents whose provider twin failed/undelivered or was push-only', () => {
    const issues = detectOutboundCommsIssues({
      windowStartMs: baseMs,
      smsRows: [
        {
          id: 'manual-p', customer_id: 'cust-p', first_name: 'Drew', last_name: 'Example',
          direction: 'outbound', to_phone: '+15550100010', status: 'sent', message_type: 'manual', operator_sent: true,
          message_body: 'See you at 1pm', created_at: new Date(baseMs + 1000),
        },
        {
          id: 'q-parent', customer_id: 'cust-p', first_name: 'Drew', last_name: 'Example',
          direction: 'outbound', to_phone: '+15550100010', status: 'sent', message_type: 'confirmation',
          message_body: 'Confirmed', metadata: {}, created_at: new Date(baseMs + 60000),
        },
        {
          id: 'push-twin', customer_id: 'cust-p', first_name: 'Drew', last_name: 'Example',
          direction: 'outbound', from_phone: 'push', to_phone: '+15550100010', status: 'sent', message_type: 'confirmation',
          metadata: { channel: 'push', scheduled_sms_log_id: 'q-parent' },
          message_body: 'Confirmed', created_at: new Date(baseMs + 61000),
        },
        {
          id: 'q-parent-fail', customer_id: 'cust-p', first_name: 'Drew', last_name: 'Example',
          direction: 'outbound', to_phone: '+15550100010', status: 'sent', message_type: 'appointment_rescheduled',
          message_body: 'Rescheduled', metadata: {}, created_at: new Date(baseMs + 120000),
        },
        {
          id: 'failed-twin', customer_id: 'cust-p', first_name: 'Drew', last_name: 'Example',
          direction: 'outbound', to_phone: '+15550100010', status: 'failed', message_type: 'appointment_rescheduled',
          metadata: { scheduled_sms_log_id: 'q-parent-fail' },
          message_body: 'Rescheduled', created_at: new Date(baseMs + 121000),
        },
      ],
    });
    expect(issues).toHaveLength(0);
  });

  test('matches inbound confusion reply to the latest auto SMS on the same Waves line', () => {
    const issues = detectOutboundCommsIssues({
      windowStartMs: baseMs,
      smsRows: [
        {
          id: 'auto-older', customer_id: 'cust-line', first_name: 'Quinn', last_name: 'Example',
          direction: 'outbound', from_phone: '+19412975749', to_phone: '+15550100011',
          message_type: 'confirmation', message_body: 'First', created_at: new Date(baseMs + 1000),
        },
        {
          id: 'auto-latest', customer_id: 'cust-line', first_name: 'Quinn', last_name: 'Example',
          direction: 'outbound', from_phone: '+19412975749', to_phone: '+15550100011',
          message_type: 'appointment_rescheduled', message_body: 'Second', created_at: new Date(baseMs + 10 * 60000),
        },
        {
          id: 'auto-other-line', customer_id: 'cust-line', first_name: 'Quinn', last_name: 'Example',
          direction: 'outbound', from_phone: '+19415550000', to_phone: '+15550100011',
          message_type: 'appointment_reminder', message_body: 'Other line', created_at: new Date(baseMs + 20 * 60000),
        },
        {
          id: 'in-line', customer_id: 'cust-line', first_name: 'Quinn', last_name: 'Example',
          direction: 'inbound', from_phone: '+15550100011', to_phone: '+19412975749',
          message_type: 'inbound', message_body: 'Wait what time?', created_at: new Date(baseMs + 25 * 60000),
        },
      ],
    });
    expect(issues).toHaveLength(1);
    expect(issues[0].summary).toContain('appointment rescheduled');
  });

  test('catches Quick Move rain_out_moved_* and cancellation clashes while ignoring mismatched customer IDs on shared phones', () => {
    const issues = detectOutboundCommsIssues({
      windowStartMs: baseMs,
      smsRows: [
        {
          id: 'm-qm', customer_id: 'cust-a', first_name: 'Alex', last_name: 'One',
          direction: 'outbound', to_phone: '+15550100020', message_type: 'manual', operator_sent: true,
          message_body: 'Moving your visit to Tuesday', created_at: new Date(baseMs + 1000),
        },
        {
          id: 'a-qm', customer_id: 'cust-a', first_name: 'Alex', last_name: 'One',
          direction: 'outbound', to_phone: '+15550100020', message_type: 'rain_out_moved_day_v2',
          operator_sent: true,
          message_body: 'Your visit moved to Tuesday.', created_at: new Date(baseMs + 5 * 60000),
        },
        // Canceled provider twin strips its sent queue parent so canceled sends do not false-alert
        {
          id: 'q-cancel', customer_id: 'cust-a', first_name: 'Alex', last_name: 'One',
          direction: 'outbound', to_phone: '+15550100020', status: 'sent', message_type: 'confirmation',
          message_body: 'Confirmed', metadata: {}, created_at: new Date(baseMs + 7 * 60000),
        },
        {
          id: 't-cancel', customer_id: 'cust-a', first_name: 'Alex', last_name: 'One',
          direction: 'outbound', to_phone: '+15550100020', status: 'canceled', message_type: 'confirmation',
          metadata: { scheduled_sms_log_id: 'q-cancel' }, message_body: 'Confirmed', created_at: new Date(baseMs + 7 * 60000 + 500),
        },
        // Different customer sharing the same phone number must NOT match cust-a's manual text
        {
          id: 'a-other-cust', customer_id: 'cust-b', first_name: 'Blake', last_name: 'Two',
          direction: 'outbound', to_phone: '+15550100020', message_type: 'appointment_cancelled',
          message_body: 'Cancelled', created_at: new Date(baseMs + 12 * 60000),
        },
      ],
    });
    expect(issues).toHaveLength(1);
    expect(issues[0].issueKey).toBe('clash:sms:a-qm');
  });

  test('honors 3-week trial end date (2027-01-09 ET) and kill switch', () => {
    expect(TRIAL_END_ET).toBe('2027-01-09');
    expect(trialActive(new Date('2027-01-09T18:00:00Z'), {})).toBe(true);
    expect(trialActive(new Date('2027-01-10T14:00:00Z'), {})).toBe(false);
    expect(trialActive(new Date('2026-12-20T15:00:00Z'), { OUTBOUND_COMMS_CATCHER: 'off' })).toBe(false);
  });

  test('runOutboundCommsCatcher refreshes alerts, skips reviewed issueKeys, and throws on persistence failure', async () => {
    NotificationService.notifyAdmin.mockReset();
    NotificationService.notifyAdmin.mockResolvedValueOnce({ id: 'notif-1' });
    const now = new Date('2026-12-18T22:30:00Z');
    const sms = [
      {
        id: 'm1', customer_id: 'c1', first_name: 'Alex', last_name: 'Sample',
        direction: 'outbound', to_phone: '+15550100001', message_type: 'manual', operator_sent: true,
        message_body: '1 oclock?', created_at: new Date('2026-12-18T22:19:00Z'),
      },
      {
        id: 'a1', customer_id: 'c1', first_name: 'Alex', last_name: 'Sample',
        direction: 'outbound', to_phone: '+15550100001', message_type: 'reschedule_series_confirmation',
        message_body: "We'll text your arrival window.", created_at: new Date('2026-12-18T22:26:00Z'),
      },
    ];

    const res = await runOutboundCommsCatcher({ conn: makeMockConn({ sms }), now, lookbackHours: 24, env: {} });
    expect(res).toEqual({ outcome: 'alerted', checked: 1, issues: 1 });
    const opts = NotificationService.notifyAdmin.mock.calls[0][3];
    expect(opts.refreshOnDedupe).toBe(true);
    expect(opts.refreshOnlyOpen).toBe(true);
    expect(opts.metadata.itemKeys).toEqual(['clash:sms:a1']);
    expect(opts.ringOnRefresh(null, { itemKeys: ['clash:sms:a1'] })).toBe(false);
    expect(opts.ringOnRefresh(null, { itemKeys: [] })).toBe(true);

    // Once dismissed with itemKeys recorded, clean scan closes ONLY open rows (preserving person dismissal)
    const closedPatches = [];
    const skipped = await runOutboundCommsCatcher({
      conn: makeMockConn({
        sms,
        reviewed: [{ metadata: { itemKeys: ['clash:sms:a1'] } }],
        onNotifUpdate: (info) => closedPatches.push(info),
      }),
      now, lookbackHours: 24, env: {},
    });
    expect(skipped).toEqual({ outcome: 'clean', checked: 1, issues: 0 });
    expect(closedPatches).toHaveLength(1);
    expect(closedPatches[0].onlyOpen).toBe(true);
    expect(closedPatches[0].patch.done_by).toBe('outbound-comms-catcher');

    // Failed persistence (null return) must throw so job_health records failure
    NotificationService.notifyAdmin.mockResolvedValueOnce(null);
    await expect(runOutboundCommsCatcher({ conn: makeMockConn({ sms }), now, lookbackHours: 24, env: {} }))
      .rejects.toThrow(/failed to persist/);
  });

  test('collectWeeklyCommsCatcherLine reports stale daytime checker from job_health', async () => {
    const now = new Date('2026-12-28T12:00:00Z');
    const staleLine = await collectWeeklyCommsCatcherLine({
      conn: makeMockConn({ jobHealth: { last_success_at: new Date('2026-12-25T12:00:00Z') } }),
      now, env: {},
    });
    expect(staleLine).toContain('stale');

    const freshLine = await collectWeeklyCommsCatcherLine({
      conn: makeMockConn({ jobHealth: { last_success_at: new Date('2026-12-28T10:00:00Z') } }),
      now, env: {},
    });
    expect(freshLine).not.toContain('warning');
  });
});
