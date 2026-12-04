// Guards append-only admin push delivery receipts in audit_log and per-device
// subscriptionId/platform tagging in PushService.sendToAdminUsers.
const mockAuditInserts = [];
const mockDbState = {
  admins: [],
  prefs: [],
  subs: [],
};

function mockMakeChain(rows) {
  const chain = {
    where() { return chain; },
    whereIn() { return chain; },
    whereRaw() { return chain; },
    join() { return chain; },
    select() { return Promise.resolve(rows); },
    first() { return Promise.resolve(rows[0] || null); },
    update() { return Promise.resolve(1); },
    then(resolve, reject) { return Promise.resolve(rows).then(resolve, reject); },
  };
  return chain;
}

jest.mock('../models/db', () => {
  const db = jest.fn((table) => {
    if (table === 'audit_log') {
      return {
        insert: jest.fn(async (row) => {
          mockAuditInserts.push(row);
          return [{ id: 'audit-1' }];
        }),
      };
    }
    if (table === 'technicians') return mockMakeChain(mockDbState.admins);
    if (table === 'notification_preferences') return mockMakeChain(mockDbState.prefs);
    if (table === 'push_subscriptions as ps' || table === 'push_subscriptions') return mockMakeChain(mockDbState.subs);
    return mockMakeChain([]);
  });
  db.raw = jest.fn((sql) => sql);
  return db;
});

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/admin-unread', () => ({
  getUnreadCountForAdmin: jest.fn(async () => ({ count: 2, at: Date.now() })),
}));
jest.mock('../services/alert-call-button', () => ({
  ...jest.requireActual('../services/alert-call-button'),
  pushCallAction: jest.fn(async () => null),
}));

const mockNotifyAdmin = jest.fn();
jest.mock('../services/notification-service', () => ({
  notifyAdmin: (...args) => mockNotifyAdmin(...args),
  create: jest.fn(async () => ({ id: '00000000-0000-4000-8000-000000000001' })),
}));

const mockApnsSend = jest.fn();
jest.mock('../services/apns', () => ({
  STAFF_APP_BUNDLE_ID: 'com.wavespestcontrol.wavespay',
  send: (...args) => mockApnsSend(...args),
  status: () => ({ configured: true }),
}));
jest.mock('../services/fcm', () => ({
  send: jest.fn(async () => ({ ok: true })),
  channelIdForNotification: () => 'default',
  status: () => ({ configured: false }),
}));

const { triggerNotification } = require('../services/notification-triggers');
const PushService = require('../services/push-notifications');
const { auditAdminPushDelivery, ADMIN_PUSH_DELIVERY_ACTION } = require('../services/audit-log');

const ADMIN_ID = '36ec9727-d81c-4649-8dde-8b9583258191';
const BELL_UUID = '543f8916-3daa-45cc-b90f-47b0bc557063';
const SUB_OK = '8f1a2487-fb7b-4dbe-a000-db1344c9ff95';
const SUB_EXPIRED = '6ffa8cd9-b8dd-4278-81a4-f23321558a0d';

beforeEach(() => {
  jest.clearAllMocks();
  mockAuditInserts.length = 0;
  mockDbState.admins = [{ id: ADMIN_ID, role: 'admin', active: true, email: 'contact@wavespestcontrol.com' }];
  mockDbState.prefs = [];
  mockDbState.subs = [
    {
      id: SUB_OK,
      admin_user_id: ADMIN_ID,
      platform: 'ios',
      device_token: 'a'.repeat(64),
      subscription_data: JSON.stringify({ topic: 'com.wavespestcontrol.wavespay', environment: 'sandbox' }),
    },
    {
      id: SUB_EXPIRED,
      admin_user_id: ADMIN_ID,
      platform: 'ios',
      device_token: 'b'.repeat(64),
      subscription_data: JSON.stringify({ topic: 'com.wavespestcontrol.wavespay', environment: 'sandbox' }),
    },
  ];
  mockNotifyAdmin.mockResolvedValue({ notification: { id: BELL_UUID }, deduped: false });
  mockApnsSend
    .mockResolvedValueOnce({ ok: true })
    .mockResolvedValueOnce({ ok: false, expired: true, reason: 'BadDeviceToken' });
});

test('ADMIN_PUSH_DELIVERY_ACTION fits audit_log.action varchar(96)', () => {
  expect(ADMIN_PUSH_DELIVERY_ACTION.length).toBeLessThanOrEqual(96);
});

test('sendToAdminUsers tags every device result with subscriptionId and platform, and triggerNotification logs an append-only receipt', async () => {
  const beforeIso = new Date().toISOString();
  const stats = await triggerNotification('sms_reply', {
    fromName: 'Jordan Sample',
    fromPhone: '+19415550199',
    message: 'Fire ants near front door',
    threadId: 'fbb9794b-30ef-42ce-af7b-da9291a9915e',
    twilioSid: 'SM-test-1',
  });
  const afterIso = new Date().toISOString();

  expect(stats.bellWritten).toBe(true);
  expect(stats.push.sent).toBe(1);
  expect(stats.push.expired).toBe(1);
  expect(stats.push.results).toEqual([
    expect.objectContaining({ sent: true, subscriptionId: SUB_OK, platform: 'ios' }),
    expect.objectContaining({ sent: false, expired: true, reason: 'BadDeviceToken', subscriptionId: SUB_EXPIRED, platform: 'ios' }),
  ]);

  expect(mockAuditInserts).toHaveLength(1);
  const row = mockAuditInserts[0];
  expect(row.action).toBe(ADMIN_PUSH_DELIVERY_ACTION);
  expect(row.actor_type).toBe('system');
  expect(row.resource_type).toBe('notification');
  expect(row.resource_id).toBe(BELL_UUID);
  expect(row.metadata).toMatchObject({
    trigger_key: 'sms_reply',
    status: 'sent',
    push_only: false,
    subscriptions: 2,
    sent: 1,
    failed: 0,
    expired: 1,
    skipped: 0,
    devices: [
      { sub: '8f1a2487', platform: 'ios', outcome: 'sent' },
      { sub: '6ffa8cd9', platform: 'ios', outcome: 'expired', reason: 'BadDeviceToken' },
    ],
  });
  expect(row.metadata.dispatched_at >= beforeIso && row.metadata.dispatched_at <= afterIso).toBe(true);
  expect(row.metadata.message_sid_hash).toMatch(/^[0-9a-f]{16}$/);
  expect(JSON.stringify(row.metadata)).not.toContain('SM-test-1');
});

test('pushOnly reminder push (null bellRowId) still writes a delivery receipt', async () => {
  mockApnsSend.mockReset();
  mockApnsSend.mockResolvedValue({ ok: true });
  mockDbState.subs = [mockDbState.subs[0]];

  const stats = await triggerNotification('new_lead', {
    name: 'Jordan Sample',
    source: 'GBP Lakewood Ranch',
    service: 'Pest Control',
  }, { pushOnly: true });

  expect(stats.bellWritten).toBe(false);
  expect(stats.push.sent).toBe(1);
  expect(mockAuditInserts).toHaveLength(1);
  expect(mockAuditInserts[0].resource_id).toBeNull();
  expect(mockAuditInserts[0].metadata).toMatchObject({
    trigger_key: 'new_lead',
    status: 'sent',
    push_only: true,
    subscriptions: 1,
    sent: 1,
  });
});

test('push_disabled admin preference records status push_disabled without calling APNs', async () => {
  mockDbState.prefs = [{ admin_user_id: ADMIN_ID, trigger_key: 'sms_reply', bell_enabled: true, push_enabled: false, sound_enabled: false }];

  const stats = await triggerNotification('sms_reply', {
    fromName: 'Jordan Sample',
    fromPhone: '+19415550199',
    message: 'Hello',
    twilioSid: 'SM-test-2',
  });

  expect(stats.push).toBeNull();
  expect(mockApnsSend).not.toHaveBeenCalled();
  expect(mockAuditInserts).toHaveLength(1);
  expect(mockAuditInserts[0].metadata).toMatchObject({
    trigger_key: 'sms_reply',
    status: 'push_disabled',
    subscriptions: 0,
    sent: 0,
  });
});

test('no active devices records status no_devices', async () => {
  mockDbState.subs = [];

  const stats = await triggerNotification('sms_reply', {
    fromName: 'Jordan Sample',
    fromPhone: '+19415550199',
    message: 'Hello',
    twilioSid: 'SM-test-3',
  });

  expect(stats.push.subscriptions).toBe(0);
  expect(mockAuditInserts).toHaveLength(1);
  expect(mockAuditInserts[0].metadata).toMatchObject({
    trigger_key: 'sms_reply',
    status: 'no_devices',
    subscriptions: 0,
    sent: 0,
  });
});

test('superseded beforePush records status superseded and skips provider send', async () => {
  const stats = await triggerNotification('sms_reply', {
    fromName: 'Jordan Sample',
    fromPhone: '+19415550199',
    message: 'Hello',
    twilioSid: 'SM-test-4',
  }, { beforePush: async () => false });

  expect(stats.push).toEqual({ sent: 0, skipped: 'superseded_before_push' });
  expect(mockApnsSend).not.toHaveBeenCalled();
  expect(mockAuditInserts).toHaveLength(1);
  expect(mockAuditInserts[0].metadata).toMatchObject({
    trigger_key: 'sms_reply',
    status: 'superseded',
  });
});

test('dispatch throw records status error with error_tag and does not fail triggerNotification', async () => {
  const spy = jest.spyOn(PushService, 'sendToAdminUsers').mockRejectedValueOnce(new Error('boom'));

  const stats = await triggerNotification('sms_reply', {
    fromName: 'Jordan Sample',
    fromPhone: '+19415550199',
    message: 'Hello',
    twilioSid: 'SM-test-5',
  });
  spy.mockRestore();

  expect(stats.pushFailed).toBe('before_handoff');
  expect(mockAuditInserts).toHaveLength(1);
  expect(mockAuditInserts[0].metadata).toMatchObject({
    trigger_key: 'sms_reply',
    status: 'error',
    error_tag: 'before_handoff',
  });
});

test('dedupedNoPush bell hit does not write a misleading duplicate receipt', async () => {
  mockNotifyAdmin.mockResolvedValueOnce({ notification: { id: BELL_UUID }, deduped: true });

  const stats = await triggerNotification('new_lead', {
    name: 'Jordan Sample',
    source: 'GBP Lakewood Ranch',
    service: 'Pest Control',
  }, { dedupeKey: 'sms-tracking-thread:abc123' });

  expect(stats.deduped).toBe(true);
  expect(mockAuditInserts).toHaveLength(0);
});

test('auditAdminPushDelivery hashes dedupeKey (never storing email/phone), caps devices at 16, and coerces non-UUID resource_id to null', async () => {
  const twentyDevices = Array.from({ length: 20 }, (_, i) => ({
    subscriptionId: `sub${String(i).padStart(5, '0')}-extra`,
    platform: 'ios',
    sent: false,
    failed: true,
    reason: `http://secret.token/bad?x=${i}`,
  }));

  await auditAdminPushDelivery({
    triggerKey: 'estimate_deposit_reconcile_needed',
    notificationId: 'not-a-uuid',
    dedupeKey: '9417052360:jordan@example.com:(941) 705-2360',
    dispatchedAt: '2026-12-04T12:00:00.000Z',
    status: 'failed',
    stats: { subscriptions: 20, sent: 0, failed: 20, expired: 0, skipped: 0, results: twentyDevices },
  });

  expect(mockAuditInserts).toHaveLength(1);
  const row = mockAuditInserts[0];
  expect(row.resource_id).toBeNull();
  expect(row.metadata.trigger_key).toBe('estimate_deposit_reconcile_needed');
  expect(row.metadata.dedupe_key).toBeUndefined();
  expect(row.metadata.dedupe_key_kind).toBeUndefined();
  expect(row.metadata.dedupe_key_hash).toMatch(/^[0-9a-f]{16}$/);
  expect(JSON.stringify(row.metadata)).not.toMatch(/jordan@example\.com|941|705-2360/);
  expect(row.metadata.devices).toHaveLength(16);
  expect(row.metadata.devices[0].sub).toBe('sub00000');
  // Arbitrary provider exception text must never be stored verbatim in audit_log.
  expect(row.metadata.devices[0].reason).toBe('provider_error');
});

test('retry with previously delivered (deduped) device and failing remaining device reports status failed and sent 0', async () => {
  mockApnsSend.mockReset();
  mockApnsSend.mockResolvedValueOnce({ ok: false, failed: true, reason: 'ServiceUnavailable' });

  const stats = await triggerNotification('sms_reply', {
    fromName: 'Jordan Sample',
    fromPhone: '+19415550199',
    message: 'Retry check',
    twilioSid: 'SM-retry-1',
  }, { deliveredSubscriptionIds: [SUB_OK] });

  expect(stats.push.failed).toBe(1);
  expect(mockAuditInserts).toHaveLength(1);
  expect(mockAuditInserts[0].metadata).toMatchObject({
    status: 'failed',
    subscriptions: 2,
    sent: 0,
    deduped: 1,
    failed: 1,
    devices: [
      { sub: '8f1a2487', platform: 'ios', outcome: 'deduped' },
      { sub: '6ffa8cd9', platform: 'ios', outcome: 'failed', reason: 'ServiceUnavailable' },
    ],
  });
});

test('superseded push after subscription lookup preserves matched subscriptions in receipt while returning sentinel to caller', async () => {
  const beforePush = jest.fn(async ({ dispatching }) => !dispatching);

  const stats = await triggerNotification('sms_reply', {
    fromName: 'Jordan Sample',
    fromPhone: '+19415550199',
    message: 'Read mid-flight',
    twilioSid: 'SM-superseded-1',
  }, { beforePush });

  expect(stats.push).toEqual({ sent: 0, skipped: 'superseded_before_push' });
  expect(mockAuditInserts).toHaveLength(1);
  expect(mockAuditInserts[0].metadata).toMatchObject({
    status: 'superseded',
    subscriptions: 2,
    sent: 0,
    skipped: 2,
  });
});

test('lost push lease (inFlight) records status push_in_flight instead of superseded', async () => {
  await auditAdminPushDelivery({
    triggerKey: 'sms_reply',
    notificationId: BELL_UUID,
    dispatchedAt: '2026-12-04T12:00:00.000Z',
    inFlight: true,
    enabledCount: 1,
    activeAdminCount: 1,
    stats: {
      subscriptions: 2,
      sent: 0,
      failed: 0,
      expired: 0,
      skipped: 2,
      superseded: true,
      results: [
        { subscriptionId: SUB_OK, platform: 'ios', sent: false, skipped: true, reason: 'superseded' },
        { subscriptionId: SUB_EXPIRED, platform: 'ios', sent: false, skipped: true, reason: 'superseded' },
      ],
    },
  });

  expect(mockAuditInserts).toHaveLength(1);
  expect(mockAuditInserts[0].metadata).toMatchObject({
    status: 'push_in_flight',
    subscriptions: 2,
    sent: 0,
    skipped: 2,
  });
});

test('active push lease blocking a retry records push_in_flight while an already-delivered lease stays silent', async () => {
  const claims = require('../services/sms-send-claims');
  const spy = jest.spyOn(claims, 'acquirePushDedupeLease');

  spy.mockResolvedValueOnce({ state: 'in_flight', ownerToken: null });
  const inFlightStats = await triggerNotification('sms_reply', {
    fromName: 'Jordan Sample',
    fromPhone: '+19415550199',
    message: 'Concurrent retry',
    twilioSid: 'SM-lease-busy',
  }, { dedupeKey: 'sms-thread:fbb9794b-30ef-42ce-af7b-da9291a9915e' });

  expect(inFlightStats.inFlight).toBe(true);
  expect(mockAuditInserts).toHaveLength(1);
  expect(mockAuditInserts[0].metadata).toMatchObject({
    trigger_key: 'sms_reply',
    status: 'push_in_flight',
  });
  expect(mockAuditInserts[0].metadata.message_sid_hash).toMatch(/^[0-9a-f]{16}$/);

  mockAuditInserts.length = 0;
  spy.mockResolvedValueOnce({ state: 'delivered', ownerToken: null });
  const deliveredStats = await triggerNotification('sms_reply', {
    fromName: 'Jordan Sample',
    fromPhone: '+19415550199',
    message: 'Already delivered',
    twilioSid: 'SM-lease-done',
  }, { dedupeKey: 'sms-thread:fbb9794b-30ef-42ce-af7b-da9291a9915e' });
  spy.mockRestore();

  expect(deliveredStats.deduped).toBe(true);
  expect(mockAuditInserts).toHaveLength(0);
});

test('preferences lookup failure writes an error receipt and still fails closed', async () => {
  const db = require('../models/db');
  db.mockImplementationOnce(() => ({
    where: () => Promise.reject(new Error('prefs db offline')),
  }));

  const stats = await triggerNotification('sms_reply', {
    fromName: 'Jordan Sample',
    fromPhone: '+19415550199',
    message: 'Prefs down',
    twilioSid: 'SM-prefs-err',
  });

  expect(stats).toEqual({ bellWritten: false, push: null, prefsUnavailable: true });
  expect(mockAuditInserts).toHaveLength(1);
  expect(mockAuditInserts[0].metadata).toMatchObject({
    trigger_key: 'sms_reply',
    status: 'error',
    error_tag: 'preferences_unavailable',
  });
});

test('keyed recipient lookup failure writes an error receipt and preserves retryable result', async () => {
  const db = require('../models/db');
  const originalImpl = db.getMockImplementation();
  db.mockImplementation((table) => {
    if (table === 'technicians') {
      return {
        where() { return this; },
        select: () => Promise.reject(new Error('tech table offline')),
      };
    }
    return originalImpl(table);
  });

  const stats = await triggerNotification('sms_reply', {
    fromName: 'Jordan Sample',
    fromPhone: '+19415550199',
    message: 'Techs down',
    twilioSid: 'SM-techs-err',
  }, { dedupeKey: 'sms-thread:fbb9794b-30ef-42ce-af7b-da9291a9915e' });
  db.mockImplementation(originalImpl);

  expect(stats).toEqual({ bellWritten: false, push: null, retryable: true });
  expect(mockAuditInserts).toHaveLength(1);
  expect(mockAuditInserts[0].metadata).toMatchObject({
    trigger_key: 'sms_reply',
    status: 'error',
    error_tag: 'recipient_lookup',
  });
  expect(mockAuditInserts[0].metadata.dedupe_key_kind).toBeUndefined();
  expect(mockAuditInserts[0].metadata.dedupe_key_hash).toMatch(/^[0-9a-f]{16}$/);
});

test('two-device fan-out where first device fails and second is superseded preserves status failed', async () => {
  mockApnsSend.mockReset();
  mockApnsSend.mockResolvedValueOnce({ ok: false, failed: true, reason: 'ServiceUnavailable' });
  let handoffChecks = 0;
  const beforeHandoff = jest.fn(async () => (++handoffChecks === 1));

  const stats = await triggerNotification('sms_reply', {
    fromName: 'Jordan Sample',
    fromPhone: '+19415550199',
    message: 'Read after first device failed',
    twilioSid: 'SM-fail-then-superseded',
  }, { beforeHandoff });

  expect(stats.push).toEqual({ sent: 0, skipped: 'superseded_before_push' });
  expect(mockAuditInserts).toHaveLength(1);
  expect(mockAuditInserts[0].metadata).toMatchObject({
    status: 'failed',
    subscriptions: 2,
    sent: 0,
    failed: 1,
    skipped: 1,
    devices: [
      { sub: '8f1a2487', platform: 'ios', outcome: 'failed', reason: 'ServiceUnavailable' },
      { sub: '6ffa8cd9', platform: 'ios', outcome: 'skipped', reason: 'superseded' },
    ],
  });
});

test('pushOnly banner with payload.alertRowId links its receipt resource_id to that bell row', async () => {
  mockApnsSend.mockReset();
  mockApnsSend.mockResolvedValue({ ok: true });
  mockDbState.subs = [mockDbState.subs[0]];
  const existingBellId = '11111111-2222-4333-8444-555555555555';

  const stats = await triggerNotification('new_lead', {
    name: 'Jordan Sample',
    source: 'GBP Lakewood Ranch',
    service: 'Pest Control',
    alertRowId: existingBellId,
  }, { pushOnly: true });

  expect(stats.bellWritten).toBe(false);
  expect(stats.push.sent).toBe(1);
  expect(mockAuditInserts).toHaveLength(1);
  expect(mockAuditInserts[0].resource_id).toBe(existingBellId);
  expect(mockAuditInserts[0].metadata).toMatchObject({
    trigger_key: 'new_lead',
    status: 'sent',
    push_only: true,
    sent: 1,
  });
});
