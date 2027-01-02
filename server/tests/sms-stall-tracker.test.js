'use strict';

const {
  isUnresolvedStallText,
  findOverdueStallThreads,
  notifyOverdueStallThreads,
} = require('../services/sms-stall-tracker');
const { OPEN_CALENDAR } = require('../services/followup-sla-watcher');

function makeMockConn({ outbounds = [], calls = [], customers = [] } = {}) {
  const whereRaws = [];
  const updates = [];
  const fn = jest.fn((table) => {
    const chain = {
      where: () => chain,
      whereIn: () => chain,
      whereNull: () => chain,
      whereNotNull: () => chain,
      whereRaw: (sql, params) => { whereRaws.push({ table, sql: String(sql), params }); return chain; },
      modify: () => chain,
      orderBy: () => chain,
      select: async () => ({ sms_log: outbounds, customers })[table] || calls,
      update: async (patch) => { updates.push({ table, patch }); return 1; },
    };
    return chain;
  });
  fn.raw = (sql) => sql;
  fn._whereRaws = whereRaws;
  fn._updates = updates;
  return fn;
}

describe('sms-stall-tracker', () => {
  test('identifies short stall replies and ignores substantive confirmations', () => {
    expect(isUnresolvedStallText('Checking on it now.')).toBe(true);
    expect(isUnresolvedStallText('Still checking with billing.')).toBe(true);
    expect(isUnresolvedStallText('Your appointment is confirmed for Friday. The tech will take a look.')).toBe(false);
    expect(isUnresolvedStallText('Thank you for your payment, all set!')).toBe(false);
  });

  test('detects overdue stalls after 30 open minutes (8 AM-8 PM ET), skips resolved/called/after-hours stalls, and raises deduped admin alert', async () => {
    // 2026-12-15 15:00Z = 10:00 AM EST (open hours). 45 open minutes before now (15:45Z = 10:45 AM EST).
    const now = new Date('2026-12-15T15:45:00.000Z');
    const outbounds = [
      // Overdue stall (10:00 AM EST, no follow-up, no call)
      { id: 'sms-overdue', customer_id: 'c-1', to_phone: '+19415550101', message_body: 'Checking on it now.', created_at: '2026-12-15T15:00:00.000Z' },
      // Too fresh (10:30 AM EST -> only 15 open min elapsed)
      { id: 'sms-fresh', customer_id: 'c-2', to_phone: '+19415550102', message_body: 'Let me check with the tech.', created_at: '2026-12-15T15:30:00.000Z' },
      // Followed up by another outbound text on same phone
      { id: 'sms-resolved-1', customer_id: 'c-3', to_phone: '+19415550103', message_body: 'Checking on it now.', created_at: '2026-12-15T14:00:00.000Z' },
      { id: 'sms-resolved-2', customer_id: 'c-3', to_phone: '+19415550103', message_body: 'Updated your card link.', created_at: '2026-12-15T14:20:00.000Z' },
      // Followed up by a phone call
      { id: 'sms-called', customer_id: 'c-4', to_phone: '+19415550104', message_body: 'Checking on it now.', created_at: '2026-12-15T14:00:00.000Z' },
    ];
    const calls = [{ id: 'call-1', customer_id: 'c-4', created_at: '2026-12-15T14:15:00.000Z' }];
    const conn = makeMockConn({ outbounds, calls });

    const overdue = await findOverdueStallThreads({ conn, now, openMinutes: 30, calendar: OPEN_CALENDAR });
    expect(overdue).toHaveLength(1);
    expect(overdue[0].smsLogId).toBe('sms-overdue');
    // Card-leg callbacks require completed >=60s customer leg + verified non-voicemail extraction
    const callFilter = conn._whereRaws.find((r) => r.table === 'call_log')?.sql || '';
    expect(callFilter).toContain("is_voicemail");
    expect(callFilter).toContain("customer_leg");

    const mockNotif = jest.spyOn(require('../services/notification-service'), 'notifyAdmin').mockResolvedValue({ id: 'n-1' });
    try {
      const notified = await notifyOverdueStallThreads({ conn, now, openMinutes: 30, calendar: OPEN_CALENDAR });
      expect(notified).toEqual({ checked: 1, alerted: 1, retired: 1 });
      // Retires open stall alerts for threads staff subsequently texted or called
      const retireClause = conn._whereRaws.find((r) => r.table === 'notifications' && r.sql.includes("dedupeKey"));
      expect(retireClause?.params).toEqual(expect.arrayContaining(['sms-stall-overdue:sms-resolved-1', 'sms-stall-overdue:sms-called']));
      expect(conn._updates.some((u) => u.table === 'notifications')).toBe(true);
      expect(mockNotif).toHaveBeenCalledWith(
        'sms',
        'Comms — Follow up on waiting text thread',
        expect.stringContaining('thirty open minutes'),
        expect.objectContaining({
          customerId: 'c-1',
          dedupeKey: 'sms-stall-overdue:sms-overdue',
          link: '/admin/communications?thread=c-1',
          metadata: expect.objectContaining({ smsLogId: 'sms-overdue', promise: true }),
        }),
      );
    } finally {
      mockNotif.mockRestore();
    }
  });

  test('names every waiting customer from one read, and a name the alert rule refuses costs no alert', async () => {
    const now = new Date('2026-12-15T15:45:00.000Z');
    const waiting = (id, customer_id, phone) => ({ id, customer_id, to_phone: phone, message_body: 'Checking on it now.', created_at: '2026-12-15T15:00:00.000Z' });
    const conn = makeMockConn({
      outbounds: [waiting('s1', 'c-1', '+15555550101'), waiting('s2', 'c-2', '+15555550102'), waiting('s3', 'c-3', '+15555550103')],
      customers: [{ id: 'c-1', first_name: 'Pat', last_name: 'Example' }, { id: 'c-2', first_name: 'J.', last_name: 'Fixture' }, { id: 'c-3', first_name: 'Moved', last_name: '2026-12-01' }],
    });
    const { composeAdminAlert } = require('../services/admin-alert-compose');
    const raiseAlert = jest.fn(async (_category, spec) => composeAdminAlert(spec));
    expect(await notifyOverdueStallThreads({ conn, now, openMinutes: 30, calendar: OPEN_CALENDAR, raiseAlert })).toMatchObject({ checked: 3, alerted: 3 });
    expect(raiseAlert.mock.calls.map(([, spec]) => spec.action)).toEqual(['text Pat Example back', 'text J Fixture back', 'Follow up on waiting text thread']);
    expect(conn.mock.calls.filter(([table]) => table === 'customers')).toHaveLength(1);
  });

  test('does not count closed after-hours minutes toward the 30-minute open SLA', async () => {
    // Sent 8:10 PM EST (01:10Z next UTC day); checked at 8:15 AM EST (13:15Z) -> only 15 open minutes elapsed (due 8:30 AM EST)
    const conn = makeMockConn({
      outbounds: [{
        id: 'sms-evening', customer_id: 'c-5', to_phone: '+19415550105',
        message_body: 'Checking on it now.', created_at: '2026-12-15T01:10:00.000Z',
      }],
    });
    const at815am = new Date('2026-12-15T13:15:00.000Z');
    const at835am = new Date('2026-12-15T13:35:00.000Z');
    expect(await findOverdueStallThreads({ conn, now: at815am, openMinutes: 30, calendar: OPEN_CALENDAR })).toEqual([]);
    expect(await findOverdueStallThreads({ conn, now: at835am, openMinutes: 30, calendar: OPEN_CALENDAR })).toHaveLength(1);
  });
});
