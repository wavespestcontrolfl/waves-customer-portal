'use strict';

const mockInserted = [];
const mockUpdates = [];
let mockExistingRow = null;
jest.mock('../models/db', () => {
  const chain = () => {
    const q = {
      where: jest.fn(() => q),
      whereRaw: jest.fn(() => q),
      orderBy: jest.fn(() => q),
      first: jest.fn(async () => mockExistingRow),
      update: jest.fn(async (patch) => { mockUpdates.push(patch); return 1; }),
      insert: jest.fn(async (row) => { mockInserted.push(row); return [row]; }),
    };
    return q;
  };
  const db = jest.fn(() => chain());
  db.raw = jest.fn((sql) => sql);
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/notification-service', () => ({
  notifyAdmin: jest.fn(async () => ({ id: 'notif-1' })),
  adminBodyColumns: jest.fn((_cat, body) => ({ body })),
}));

const NotificationService = require('../services/notification-service');
const { notify } = require('../services/estimator-engine');
const { auditBellButtonTap, BELL_BUTTON_TAP_ACTION } = require('../services/audit-log');

const CALL_SID = 'CA11111111111111111111111111111111';
const LEAD_ID = '00000000-0000-4000-8000-0000000000e1';
const CUST_ID = '00000000-0000-4000-8000-0000000000e2';
const NOTIF_ID = '00000000-0000-4000-8000-0000000000e3';
const ADMIN_ID = '00000000-0000-4000-8000-0000000000e4';

beforeEach(() => {
  jest.clearAllMocks();
  mockInserted.length = 0;
  mockUpdates.length = 0;
  mockExistingRow = null;
});

describe('estimator-engine notify Call button (fast path)', () => {
  test('attaches Call button from callSid, leadId, or unambiguous customerId', async () => {
    await notify({ call: { twilio_call_sid: CALL_SID }, context: { lead: { id: LEAD_ID } }, title: 'Draft ready', body: 'Ready.', lane: 'GREEN' });
    expect(NotificationService.notifyAdmin.mock.calls[0][3].metadata.buttons).toEqual({
      kind: 'call_back',
      items: [expect.objectContaining({ id: 'call', label: 'Call', args: { callSid: CALL_SID } })],
    });

    NotificationService.notifyAdmin.mockClear();
    await notify({ call: null, context: { lead: { id: LEAD_ID } }, title: 'Draft ready', body: 'Ready.', lane: 'GREEN' });
    expect(NotificationService.notifyAdmin.mock.calls[0][3].metadata.buttons).toEqual({
      kind: 'call_back',
      items: [expect.objectContaining({ id: 'call', label: 'Call', args: { leadId: LEAD_ID } })],
    });

    NotificationService.notifyAdmin.mockClear();
    await notify({ call: null, context: { customer: { id: CUST_ID } }, title: 'Draft ready', body: 'Ready.', lane: 'GREEN' });
    expect(NotificationService.notifyAdmin.mock.calls[0][3].metadata.buttons).toEqual({
      kind: 'call_back',
      items: [expect.objectContaining({ id: 'call', label: 'Call', args: { customerId: CUST_ID } })],
    });
  });

  test('omits Call button when activityOnly, SMS-origin threadKey without callSid, or customer phone is ambiguous', async () => {
    await notify({ call: { twilio_call_sid: CALL_SID }, context: { lead: { id: LEAD_ID } }, title: 'Quiet note', body: 'Quiet.', lane: 'GREEN', activityOnly: true });
    expect(NotificationService.notifyAdmin.mock.calls[0][3].metadata.buttons).toBeUndefined();

    NotificationService.notifyAdmin.mockClear();
    await notify({ call: null, context: { customer: { id: CUST_ID } }, threadKey: 'sms:9415550199', title: 'SMS draft', body: 'Draft.', lane: 'GREEN' });
    expect(NotificationService.notifyAdmin.mock.calls[0][3].metadata.buttons).toBeUndefined();

    NotificationService.notifyAdmin.mockClear();
    await notify({ call: null, context: { customer: { id: CUST_ID }, customerPhoneAmbiguous: true }, title: 'Ambiguous', body: 'Check.', lane: 'RED' });
    expect(NotificationService.notifyAdmin.mock.calls[0][3].metadata.buttons).toBeUndefined();
  });

  test('clears stale Call buttons when upgrading an existing bell onto a context with no valid Call target', async () => {
    mockExistingRow = {
      id: NOTIF_ID,
      done_at: null,
      metadata: {
        estimator_engine: true,
        callSid: CALL_SID,
        buttons: { kind: 'call_back', items: [{ id: 'call', label: 'Call', args: { customerId: CUST_ID } }] },
      },
    };
    await notify({
      call: null,
      context: { customer: { id: CUST_ID } },
      threadKey: 'sms:9415550199',
      title: 'Refreshed SMS draft',
      body: 'Updated.',
      lane: 'GREEN',
      forceUpdate: true,
    });
    expect(mockUpdates).toHaveLength(1);
    expect(JSON.parse(mockUpdates[0].metadata).buttons).toBeUndefined();
  });
});

describe('auditBellButtonTap (zero-PII audit_log helper)', () => {
  test('writes notification.bell_button.tapped with UUID-safe ids and zero PII', async () => {
    await auditBellButtonTap({
      actorId: ADMIN_ID,
      notificationId: NOTIF_ID,
      category: 'inbound_sms',
      buttonKind: 'call_back',
      actionId: 'call',
      outcome: 'started',
    });
    expect(mockInserted).toHaveLength(1);
    expect(mockInserted[0]).toMatchObject({
      actor_type: 'admin',
      actor_id: ADMIN_ID,
      action: BELL_BUTTON_TAP_ACTION,
      resource_type: 'notification',
      resource_id: NOTIF_ID,
      metadata: {
        category: 'inbound_sms',
        buttonKind: 'call_back',
        actionId: 'call',
        outcome: 'started',
      },
    });
  });

  test('stores null for non-UUID actor/resource ids so Postgres uuid columns never reject test or legacy strings', async () => {
    await auditBellButtonTap({ actorId: 'admin-1', notificationId: 'not-a-uuid', actionId: 'reply_open' });
    expect(mockInserted).toHaveLength(1);
    expect(mockInserted[0].actor_id).toBeNull();
    expect(mockInserted[0].resource_id).toBeNull();
  });
});
