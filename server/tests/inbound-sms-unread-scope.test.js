// Query compilation only; no database connection or provider credentials.
const mockQueries = [];
let mockCountRows = [];
let mockPluck = () => [];
jest.mock('../models/db', () => {
  const knex = require('knex')({ client: 'pg' });
  const db = (table) => {
    const query = knex(table);
    query.then = (resolve, reject) => {
      const compiled = query.toSQL();
      mockQueries.push(compiled);
      const result = compiled.method === 'update' ? 0
        : compiled.method === 'pluck' ? mockPluck(compiled)
          : (compiled.sql.startsWith('select distinct') ? [] : { conversations: 2, messages: 5 });
      return Promise.resolve(result).then(resolve, reject);
    };
    return query;
  };
  db.raw = (sql, bindings) => {
    if (typeof sql === 'string' && sql.includes('WITH canonical_inbound_raw AS MATERIALIZED')) {
      mockQueries.push({ sql, bindings, method: 'raw' });
      return Promise.resolve({ rows: mockCountRows });
    }
    return knex.raw(sql, bindings);
  };
  return db;
});
jest.mock('../services/logger', () => ({ warn: jest.fn() }));
const { countUnreadInboundSms, markInboundSmsRead, markAllInboundSmsRead } = require('../services/inbound-sms-read');
beforeEach(() => { mockQueries.length = 0; mockCountRows = []; mockPluck = () => []; });
test('global count dedupes actionable endpoint threads by peer and ignores read state', async () => {
  mockCountRows = [
    { peer: '9415550100', endpoint: '9415550190', message_body: 'Can you call me?' },
    { peer: '9415550100', endpoint: '9415550191', message_body: 'The gate is locked' },
    { peer: '9415550101', endpoint: '9415550190', message_body: 'Thanks!', prior_outbound_body: 'The work is complete.' },
  ];
  expect(await countUnreadInboundSms({ role: 'admin' })).toEqual({ conversations: 1, messages: 2 });
  expect(mockQueries[0].sql).not.toContain('is_read');
  expect(mockQueries[0].sql).toContain('DISTINCT ON');
  expect(mockQueries[0].sql).toContain("os.delivery_status IN ('queued', 'sent', 'delivered')");
  expect(mockQueries[0].bindings.customerId).toBeNull();
});
test('a blocked (marked-spam) sender never counts toward the badge', async () => {
  await countUnreadInboundSms({ role: 'admin' });
  expect(mockQueries[0].sql).toContain('FROM blocked_numbers b');
});
test('customer counts bind account/internal scope and preserve response policy types', async () => {
  const customerId = '00000000-0000-4000-8000-000000000001';
  const internalPhone = '+19415550199';
  await countUnreadInboundSms({ customerId, excludePhones: [internalPhone], role: 'admin' });
  expect(mockQueries[0].sql).toContain('c.customer_id = CAST(:customerId AS uuid)');
  expect(mockQueries[0].bindings).toMatchObject({
    customerId,
    excludePhones: [internalPhone],
    humanReplyTypes: ['manual', 'ai_approved', 'ai_revised', 'ai_assistant', 'ai_assistant_reply'],
    staffActionConfirmationTypes: [
      'appointment_rescheduled',
      'reschedule_series_confirmation',
      'appointment_recurring_placement_confirmed',
      'service_cancellation_confirmation',
      'service_cancellation_scoped_confirmation',
      'service_cancellation_end_of_term_confirmation',
      'estimate_sent',
      'estimate_updated',
      'estimate_sent_move',
      'estimate_sent_yard_finding',
      'estimate_sent_yard_finding_photo',
    ],
    ignoredInboundTypes: ['opt_out', 'opt_in', 'sms_reaction', 'help_request', 'reschedule_reply', 'mail_home_text_to_book', 'call_wide_net_slot_reply'],
  });
});

test('office Needs reply drops read threads older than 14 days while keeping old unread and recent read threads in parity', async () => {
  const { openInboxRows, NEEDS_REPLY_SINCE, OFFICE_NEEDS_REPLY_READ_MAX_DAYS } = require('../services/sms-pending-conversations');
  const now = new Date('2026-12-19T12:00:00Z');
  mockCountRows = [
    { id: 'old-read', peer: '9415550100', is_read: true, created_at: '2026-12-04T11:59:00Z', message_body: 'Can you move my stop?' },
    { id: 'old-unread', peer: '9415550101', is_read: false, created_at: '2026-11-10T10:00:00Z', message_body: 'Still waiting on callback' },
    { id: 'recent-read', peer: '9415550102', is_read: true, created_at: '2026-12-15T10:00:00Z', message_body: 'Gate code changed to 4321' },
  ];
  const counts = await countUnreadInboundSms({ role: 'admin', unreadOnly: true, since: NEEDS_REPLY_SINCE, now });
  expect(counts).toEqual({
    conversations: 1,
    messages: 1,
    needsReplyConversations: 2,
    unreadNeedsReplyConversations: 1,
  });
  const inboxPeers = openInboxRows(mockCountRows, { now, maxReadAgeDays: OFFICE_NEEDS_REPLY_READ_MAX_DAYS }).map((r) => r.peer);
  expect(inboxPeers).toEqual(['9415550101', '9415550102']);
  expect(mockQueries[0].sql).toContain("os.message_type = ANY(CAST(:staffActionConfirmationTypes AS text[]))");
  expect(mockQueries[0].sql).toContain("os.is_staff_confirmation OR COALESCE(audit.metadata->>'staff_action_confirmation', '') = 'true'");
  expect(mockQueries[0].sql).toContain("os.response_created_at <= os.inbound_created_at + INTERVAL '72 hours'");

  const { outboundIsAnswer } = require('../services/sms-response-policy');
  // Opt-in + explicit staff_action_confirmation: true required (fail closed for other callers & self-service).
  expect(outboundIsAnswer({
    direction: 'outbound', messageType: 'appointment_rescheduled', status: 'delivered',
    allowStaffConfirmations: true, metadata: { staff_action_confirmation: true },
  })).toBe(true);
  expect(outboundIsAnswer({
    direction: 'outbound', messageType: 'appointment_rescheduled', status: 'delivered',
    metadata: { staff_action_confirmation: true },
  })).toBe(false);
  expect(outboundIsAnswer({
    direction: 'outbound', messageType: 'appointment_rescheduled', status: 'delivered',
    allowStaffConfirmations: true, metadata: {},
  })).toBe(false);
  expect(outboundIsAnswer({
    direction: 'outbound', messageType: 'service_cancellation_confirmation', status: 'delivered',
    allowStaffConfirmations: true, metadata: { entry_point: 'customer_service_request', staff_action_confirmation: false },
  })).toBe(false);
  expect(outboundIsAnswer({ direction: 'outbound', messageType: 'appointment_reminder', status: 'delivered', allowStaffConfirmations: true, metadata: { staff_action_confirmation: true } })).toBe(false);
});


test('a read request matching no inbound SIDs cannot update any bell or legacy row', async () => {
  expect(await markInboundSmsRead({ messageIds: ['missing-message'], role: 'technician' }))
    .toEqual({ updated: 0, notificationsCleared: 0 });
  const mirror = mockQueries.find(query => query.method === 'update' && query.sql.startsWith('update "sms_log"'));
  expect(mirror.sql).toContain('and 1 = ?');
  expect(mirror.bindings).toContain(0);
  expect(mockQueries.some(query => query.sql.includes('"notifications"'))).toBe(false);
  expect(mockQueries.some(query => query.sql.includes('"messages" as "m"'))).toBe(false);
});

// Owner 2026-11-19 ("Mark Texts Read" A): the badge counts a needs-a-reply text only while nobody has read it.
test('the badge count drops needs-a-reply texts somebody already read; a thread with one unread text still counts', async () => {
  mockCountRows = [
    { id: 'read-1', peer: '9415550100', is_read: true, message_body: 'Can you call me?' },
    { id: 'unread-1', peer: '9415550101', is_read: false, message_body: 'The gate is locked' },
    { id: 'read-2', peer: '9415550101', is_read: true, message_body: 'Also the side yard' },
  ];
  expect(await countUnreadInboundSms({ role: 'admin', unreadOnly: true })).toEqual({
    conversations: 1, messages: 1, needsReplyConversations: 2, unreadNeedsReplyConversations: 1,
  });
  expect(mockQueries.map((q) => q.method)).toEqual(['raw']);
  expect(mockQueries[0].sql).toContain('im.is_read, ic.inbox_handled_at');
});

test('only the unscoped office count includes the shared Needs reply total', async () => {
  const customerId = '00000000-0000-4000-8000-000000000001';
  for (const scope of [{ role: 'admin', customerId }, { role: 'technician' }, {}]) {
    expect(await countUnreadInboundSms({ ...scope, unreadOnly: true })).toEqual({ conversations: 0, messages: 0 });
  }
});

test('Mark all read selects unread inbound texts up to the boundary, never recruiting replies, then reads them through the one writer', async () => {
  mockPluck = (compiled) => (compiled.sql.includes('"messages" as "m"') ? ['m-1', 'm-2'] : []);
  const readBefore = new Date('2026-11-19T12:00:00Z');
  await markAllInboundSmsRead({ readBefore, role: 'admin', adminUserId: 'admin-1', excludePhones: ['+19415550199'] });
  const select = mockQueries.find((q) => q.method === 'pluck' && q.sql.includes('"messages" as "m"'));
  // The client stamp is millisecond-rounded: the cutoff takes the whole millisecond. It compares the time the inbox
  // shows (an opt-out receipt can date a text earlier than its row).
  expect(select.sql).toContain('LEFT JOIN inbound_sms_optout_receipts r');
  expect(select.sql).toMatch(/THEN LEAST\(m\.created_at, r\.applied_at\)\s+ELSE m\.created_at END\) < \?/);
  expect(select.bindings).toContainEqual(new Date(readBefore.getTime() + 1));
  expect(select.sql).toContain('"m"."message_type" not like ?');
  expect(select.sql).not.toContain('"c"."customer_id" in');
  // The inbox log's internal-phone exclusion: either side of the thread, or the customer's phone.
  expect(select.sql).toContain('(not "c"."our_endpoint_id" = ? or "c"."our_endpoint_id" is null)');
  expect(select.sql).toContain('(not "c"."contact_phone" = ? or "c"."contact_phone" is null)');
  expect(select.sql).toContain('(not "cu"."phone" = ? or "cu"."phone" is null)');
  expect(select.bindings).toEqual(expect.arrayContaining(['sms', 'inbound', 'job\\_%', '+19415550199']));
  // A blocked sender's texts stay unread, matched on the badge's peer identity.
  // The sender is the inbox's per-text identity: the linked legacy row's sender first.
  expect(select.sql).toContain(') legacy ON true');
  expect(select.sql).toMatch(/not exists \(select 1 from "blocked_numbers" as "b" where .*b\.number.* = .*COALESCE\(NULLIF\(legacy\.from_phone, ''\)/s);
  // A digitless legacy block normalizes to '' like a contactless text, so it never matches one.
  expect(select.sql).toMatch(/not exists \(select 1 from "blocked_numbers" as "b" where .*b\.number.*<> ''/s);
  // A backlog-reset tagged row joins the scope so the writer strips its rollback tag.
  expect(select.sql).toContain(`or jsonb_exists(COALESCE(m.metadata, '{}'::jsonb), 'backlog_reset')`);
  // A read text with a live bell joins too, so a retry finishes its bell (inbound_sms or SMS-scoped new_lead).
  expect(select.sql).toContain(`or "m"."twilio_sid" in (select n.metadata->'payload'->>'twilioSid' from "notifications" as "n" where "n"."recipient_type" = ? and "n"."category" in (?, ?) and ("n"."category" = ? or "n"."link" like ?) and ${require('../services/bell-inbox').unreadSql('n.')})`);
  const read = mockQueries.find((q) => q.method === 'update' && q.sql.includes('"read_by_admin_user_id" = ?'));
  expect(read.sql).toContain('"id" in (?, ?)');
  expect(read.bindings).toEqual(expect.arrayContaining(['m-1', 'm-2', 'admin-1']));
});

test('Mark all read sends a long backlog to the writer in batches of 500', async () => {
  const ids = Array.from({ length: 1201 }, (_, i) => `m-${i}`);
  mockPluck = (compiled) => (compiled.sql.includes('"messages" as "m"') ? ids : []);
  await markAllInboundSmsRead({ readBefore: new Date('2026-11-19T12:00:00Z'), role: 'admin' });
  const reads = mockQueries.filter((q) => q.method === 'update' && q.sql.includes('"read_by_admin_user_id" = ?'));
  expect(reads.map((q) => q.bindings.filter((b) => typeof b === 'string' && b.startsWith('m-')).length)).toEqual([500, 500, 201]);
});

test('Mark all read never reaches past now; nothing unread means no write', async () => {
  const future = new Date(Date.now() + 86400000);
  await markAllInboundSmsRead({ readBefore: future, role: 'admin' });
  const select = mockQueries.find((q) => q.method === 'pluck' && q.sql.includes('"messages" as "m"'));
  const boundary = select.bindings.find((b) => b instanceof Date);
  expect(boundary.getTime()).toBeLessThanOrEqual(Date.now() + 1);
  expect(mockQueries.some((q) => q.method === 'update')).toBe(false);
  await expect(markAllInboundSmsRead({ readBefore: new Date('nope'), role: 'admin' })).rejects.toThrow('readBefore required');
});

test("a row's Mark read reads one sender's texts by the inbox's sender identity, recruiting replies included", async () => {
  await markAllInboundSmsRead({ readBefore: new Date('2026-11-19T12:00:00Z'), role: 'admin', contactPhone: '(941) 555-0100' });
  const select = mockQueries.find((q) => q.method === 'pluck' && q.sql.includes('"messages" as "m"'));
  expect(select.sql).toMatch(/COALESCE\(NULLIF\(legacy\.from_phone, ''\).* = \?/s);
  expect(select.bindings).toContain('9415550100');
  expect(select.sql).not.toContain('"m"."message_type" not like ?');
  await expect(markAllInboundSmsRead({ readBefore: new Date(), role: 'admin', contactPhone: 'front desk' })).rejects.toThrow('contactPhone');
});

test("a non-admin office role's row read never selects a recruiting reply, even for one sender", async () => {
  await markAllInboundSmsRead({ readBefore: new Date('2026-11-19T12:00:00Z'), role: 'office', contactPhone: '+19415550100' });
  const select = mockQueries.find((q) => q.method === 'pluck' && q.sql.includes('"messages" as "m"'));
  expect(select.sql).toContain('("m"."message_type" is null or "m"."message_type" not like ?)');
});
