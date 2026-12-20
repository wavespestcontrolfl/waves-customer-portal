'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/notification-service', () => ({
  notifyAdmin: jest.fn(async () => ({ id: 'notif-1', read_at: null })),
}));
jest.mock('../services/push-notifications', () => ({
  sendToAdminUsers: jest.fn(async () => ({ sent: 1, failed: 0 })),
}));
jest.mock('../services/admin-unread', () => ({
  getUnreadCountForAdmin: jest.fn(async () => ({ count: 1, at: '2026-12-01T23:00:00Z' })),
}));
jest.mock('../services/notification-bell-policy', () => ({
  isBellPolicyEnabled: jest.fn(() => true),
  bellAllowed: jest.fn(async () => true),
  ringsAsCustomerAlert: jest.fn(() => false),
  OVERRIDABLE_CATEGORY_SET: new Set(['alert']),
  DEFAULT_ON_CATEGORIES: new Set(),
  clearOverrideCache: jest.fn(),
  _private: { TRIGGER_BELL_DENYLIST: new Set() },
}));
jest.mock('../services/email/gmail-client', () => ({
  modifyLabels: jest.fn(),
  archiveMessage: jest.fn(),
  trashMessage: jest.fn(),
  sendMessage: jest.fn(),
}));
jest.mock('../services/email/email-sync', () => ({ syncEmails: jest.fn() }));
jest.mock('../services/email/email-classifier', () => ({ classifyEmail: jest.fn() }));
jest.mock('../services/email/spam-blocker', () => ({
  ...jest.requireActual('../services/email/spam-blocker'),
  unblockSender: jest.fn(),
  manualBlockSender: jest.fn(),
}));
jest.mock('../services/staff-oauth-state', () => ({}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
  staffTokenVersionMatches: jest.fn(),
}));

const db = require('../models/db');
const NotificationService = require('../services/notification-service');
const PushService = require('../services/push-notifications');
const notificationTriggers = require('../services/notification-triggers');
const { triggerNotification, TRIGGER_REGISTRY } = notificationTriggers;
const { executeAutoAction, sweepPendingRegulatoryAlerts } = require('../services/email/email-actions');
const pushRouter = require('../routes/admin-push');
const emailRouter = require('../routes/admin-email');

const getPrefsHandler = pushRouter.stack
  .find((l) => l.route?.path === '/preferences' && l.route.methods.get)
  .route.stack[0].handle;
const putPrefsHandler = pushRouter.stack
  .find((l) => l.route?.path === '/preferences' && l.route.methods.put)
  .route.stack[0].handle;
const getInboxHandler = emailRouter.stack
  .find((l) => l.route?.path === '/inbox' && l.route.methods.get)
  .route.stack[0].handle;
const getStatsHandler = emailRouter.stack
  .find((l) => l.route?.path === '/stats' && l.route.methods.get)
  .route.stack[0].handle;

describe('Control Tower ownerOnly push & bell isolation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete db.transaction;
  });

  test('ownerOnly triggers stamp metadata.ownerOnly=true and push ONLY to owner logins, never office staff', async () => {
    const technicians = [
      { id: 'owner-1', role: 'admin', email: 'contact@wavespestcontrol.com' },
      { id: 'office-1', role: 'admin', email: 'office@wavespestcontrol.com' },
    ];
    db.mockImplementation((table) => {
      if (table === 'notification_preferences') {
        return { where: jest.fn(async () => []) };
      }
      if (table === 'technicians') {
        const q = {
          where: jest.fn(() => q),
          select: jest.fn(async () => technicians),
        };
        return q;
      }
      return { where: jest.fn(async () => []) };
    });

    await triggerNotification('card_spend_alert', {
      title: 'Billing — $405 business charge on ••6646',
      body: 'SUPPLY CO charged $405 on ••6646.',
    }, { dedupeKey: 'card-spend-large:tx-1' });

    expect(NotificationService.notifyAdmin).toHaveBeenCalledWith(
      'billing',
      expect.stringContaining('$405'),
      expect.any(String),
      expect.objectContaining({
        link: '/admin/tax?tab=bankimport',
        dedupeKey: 'card-spend-large:tx-1',
        metadata: expect.objectContaining({ ownerOnly: true, triggerKey: 'card_spend_alert' }),
      }),
    );
    expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(1);
    const pushedUserIds = PushService.sendToAdminUsers.mock.calls[0][0];
    expect(pushedUserIds).toEqual(['owner-1']);
    expect(pushedUserIds).not.toContain('office-1');
  });

  test('distinct owner alerts receive distinct push tags while same-event replays keep identical tags', async () => {
    const technicians = [{ id: 'owner-1', role: 'admin', email: 'contact@wavespestcontrol.com' }];
    db.mockImplementation((table) => {
      if (table === 'notification_preferences') return { where: jest.fn(async () => []) };
      if (table === 'technicians') {
        const q = { where: jest.fn(() => q), select: jest.fn(async () => technicians) };
        return q;
      }
      return { where: jest.fn(async () => []) };
    });

    await triggerNotification('regulatory_email_alert', { emailId: 'em-1', title: 'Reg 1', body: 'One' }, { dedupeKey: 'email-regulatory:em-1' });
    await triggerNotification('regulatory_email_alert', { emailId: 'em-2', title: 'Reg 2', body: 'Two' }, { dedupeKey: 'email-regulatory:em-2' });
    await triggerNotification('card_spend_alert', { alertKey: 'card-spend-large:plaid:p1', title: 'Spend 1', body: 'One' }, { dedupeKey: 'card-spend-large:plaid:p1' });
    await triggerNotification('card_spend_alert', { alertKey: 'card-spend-large:plaid:p2', title: 'Spend 2', body: 'Two' }, { dedupeKey: 'card-spend-large:plaid:p2' });
    await triggerNotification('card_spend_daily_digest', { day: '2026-12-01', title: 'Day 1', body: 'One' }, { dedupeKey: 'card-spend-digest:2026-12-01' });
    await triggerNotification('card_spend_daily_digest', { day: '2026-12-02', title: 'Day 2', body: 'Two' }, { dedupeKey: 'card-spend-digest:2026-12-02' });

    const tags = PushService.sendToAdminUsers.mock.calls.map((call) => {
      const payloadArg = call[1];
      return typeof payloadArg === 'function' ? payloadArg('owner-1').tag : payloadArg.tag;
    });
    expect(tags).toEqual([
      'waves-regulatory_email_alert-em-1',
      'waves-regulatory_email_alert-em-2',
      'waves-card_spend_alert-card-spend-large:plaid:p1',
      'waves-card_spend_alert-card-spend-large:plaid:p2',
      'waves-card_spend_daily_digest-2026-12-01',
      'waves-card_spend_daily_digest-2026-12-02',
    ]);
    expect(new Set(tags).size).toBe(6);
    // Replay of same regulatory email keeps identical tag for clean collapse
    expect(notificationTriggers.__private.pushTagFor('regulatory_email_alert', { emailId: 'em-1' }))
      .toBe('waves-regulatory_email_alert-em-1');
  });

  test('ownerOnly triggers fail closed (no bell, no push) when only non-owner admins exist', async () => {
    const technicians = [
      { id: 'office-1', role: 'admin', email: 'office@wavespestcontrol.com' },
    ];
    db.mockImplementation((table) => {
      if (table === 'notification_preferences') return { where: jest.fn(async () => []) };
      if (table === 'technicians') {
        const q = { where: jest.fn(() => q), select: jest.fn(async () => technicians) };
        return q;
      }
      return { where: jest.fn(async () => []) };
    });

    const res = await triggerNotification('regulatory_email_alert', {
      emailId: 'email-reg-1',
      title: 'Regulatory email from FDACS',
      body: 'License renewal due.',
    }, { dedupeKey: 'email-regulatory:email-reg-1' });

    expect(res.bellWritten).toBe(false);
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    expect(PushService.sendToAdminUsers).not.toHaveBeenCalled();
  });

  test('GET /api/admin/push/preferences hides ownerOnly triggers from non-owner admin staff', async () => {
    db.mockImplementation(() => ({ where: jest.fn(async () => []) }));

    const officeRes = { json: jest.fn() };
    await getPrefsHandler(
      { technicianId: 'office-1', techRole: 'admin', technician: { email: 'office@wavespestcontrol.com' } },
      officeRes,
      jest.fn(),
    );
    const officeKeys = officeRes.json.mock.calls[0][0].preferences.map((p) => p.key);
    expect(officeKeys).not.toContain('card_spend_alert');
    expect(officeKeys).not.toContain('card_spend_daily_digest');
    expect(officeKeys).not.toContain('regulatory_email_alert');

    const ownerRes = { json: jest.fn() };
    await getPrefsHandler(
      { technicianId: 'owner-1', techRole: 'admin', technician: { email: 'contact@wavespestcontrol.com' } },
      ownerRes,
      jest.fn(),
    );
    const ownerKeys = ownerRes.json.mock.calls[0][0].preferences.map((p) => p.key);
    expect(ownerKeys).toContain('card_spend_alert');
    expect(ownerKeys).toContain('card_spend_daily_digest');
    expect(ownerKeys).toContain('regulatory_email_alert');
    expect(TRIGGER_REGISTRY.regulatory_email_alert.ownerOnly).toBe(true);
  });

  test('PUT /api/admin/push/preferences ignores ownerOnly keys for non-owner staff and saves them for owner', async () => {
    const inserted = [];
    const trx = jest.fn(() => ({
      where: jest.fn(async () => []),
      insert: jest.fn((row) => {
        inserted.push(row);
        return { onConflict: () => ({ merge: jest.fn(async () => 1) }) };
      }),
    }));
    db.transaction = jest.fn(async (cb) => cb(trx));

    const officeRes = { status: jest.fn(() => officeRes), json: jest.fn() };
    await putPrefsHandler({
      technicianId: 'office-1',
      techRole: 'admin',
      technician: { email: 'office@wavespestcontrol.com' },
      body: {
        preferences: [
          { key: 'card_spend_alert', push_enabled: false, bell_enabled: false, sound_enabled: false },
          { key: 'payment_succeeded', push_enabled: false, bell_enabled: true, sound_enabled: false },
        ],
      },
    }, officeRes, jest.fn());
    expect(inserted.map((r) => r.trigger_key)).toEqual(['payment_succeeded']);

    inserted.length = 0;
    const ownerRes = { status: jest.fn(() => ownerRes), json: jest.fn() };
    await putPrefsHandler({
      technicianId: 'owner-1',
      techRole: 'admin',
      technician: { email: 'contact@wavespestcontrol.com' },
      body: {
        preferences: [
          { key: 'card_spend_alert', push_enabled: true, bell_enabled: true, sound_enabled: true },
        ],
      },
    }, ownerRes, jest.fn());
    expect(inserted.map((r) => r.trigger_key)).toEqual(['card_spend_alert']);
  });
});

describe('Control Tower regulatory email alerts', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('executeAutoAction raises owner-only regulatory_email_alert, stamps regulatory_alerted, and skips on replay', async () => {
    const updates = [];
    db.mockImplementation((table) => {
      if (table === 'emails') {
        return {
          where: jest.fn(() => ({
            update: jest.fn(async (patch) => {
              updates.push(patch);
              return 1;
            }),
          })),
        };
      }
      if (table === 'notification_preferences') return { where: jest.fn(async () => []) };
      if (table === 'technicians') {
        const q = {
          where: jest.fn(() => q),
          select: jest.fn(async () => [{ id: 'owner-1', role: 'admin', email: 'contact@wavespestcontrol.com' }]),
        };
        return q;
      }
      return { where: jest.fn(async () => []) };
    });

    const email = {
      id: 'em-reg-42',
      from_name: 'FDACS Licensing',
      from_address: 'licensing@fdacs.gov',
      subject: 'Annual PCO license renewal notice',
      auto_action: null,
    };
    const res = await executeAutoAction(email, { category: 'regulatory', summary: 'License renewal notice.' });
    expect(res).toEqual({ ok: true });
    expect(NotificationService.notifyAdmin).toHaveBeenCalledWith(
      'email_alert',
      'Regulatory email from FDACS Licensing',
      'License renewal notice.',
      expect.objectContaining({
        link: '/admin/email?id=em-reg-42',
        dedupeKey: 'email-regulatory:em-reg-42',
        metadata: expect.objectContaining({ ownerOnly: true, triggerKey: 'regulatory_email_alert' }),
      }),
    );
    expect(updates).toHaveLength(1);
    expect(updates[0].auto_action).toBe('regulatory_alerted');

    // Replay after auto_action already stamped does not re-fire
    jest.clearAllMocks();
    const replay = await executeAutoAction(
      { ...email, auto_action: 'regulatory_alerted' },
      { category: 'regulatory', summary: 'License renewal notice.' },
    );
    expect(replay).toEqual({ ok: true });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('executeAutoAction persists regulatory_alert_pending on retryable failure, respects spam_* claims, and settles suppressed', async () => {
    const updates = [];
    db.mockImplementation((table) => {
      if (table === 'emails') {
        const q = {
          where: jest.fn(() => q),
          whereRaw: jest.fn(() => q),
          update: jest.fn(async (patch) => {
            updates.push(patch);
            return 1;
          }),
        };
        return q;
      }
      return { where: jest.fn(async () => []) };
    });
    const trigSpy = jest.spyOn(notificationTriggers, 'triggerNotification')
      .mockResolvedValueOnce({ bellWritten: false, push: null, retryable: true })
      .mockResolvedValueOnce({ bellWritten: false, push: null, retryable: true })
      .mockResolvedValueOnce({ bellWritten: false, push: null, suppressed: true });
    try {
      const res = await executeAutoAction(
        { id: 'em-reg-retry', from_address: 'notice@irs.gov', subject: 'Notice', auto_action: null },
        { category: 'regulatory', summary: 'Tax notice.' },
      );
      expect(res.ok).toBe(false);
      expect(updates).toHaveLength(1);
      expect(updates[0].auto_action).toBe('regulatory_alert_pending');

      // Active spam_* reclassify claim is never overwritten by regulatory_alert_pending
      updates.length = 0;
      const spamRes = await executeAutoAction(
        { id: 'em-reg-spam', from_address: 'notice@irs.gov', subject: 'Notice', auto_action: 'spam_reclassifying' },
        { category: 'regulatory', summary: 'Tax notice.' },
      );
      expect(spamRes.ok).toBe(false);
      expect(updates).toHaveLength(0);

      // Deliberate preference/policy suppression settles terminally so sweep won't loop
      const supRes = await executeAutoAction(
        { id: 'em-reg-muted', from_address: 'notice@irs.gov', subject: 'Notice', auto_action: 'regulatory_alert_pending' },
        { category: 'regulatory', summary: 'Tax notice.' },
      );
      expect(supRes).toEqual({ ok: true });
      expect(updates).toHaveLength(1);
      expect(updates[0].auto_action).toBe('regulatory_alert_suppressed');
    } finally {
      trigSpy.mockRestore();
    }
  });

  test('sweepPendingRegulatoryAlerts replays pending rows and settles delivered ones without bumping failed rows', async () => {
    const pendingRows = [
      {
        id: 'em-sweep-1',
        from_name: 'FDACS',
        from_address: 'notices@fdacs.gov',
        subject: 'Inspection notice',
        auto_action: 'regulatory_alert_pending',
        extracted_data: JSON.stringify({ category: 'regulatory', summary: 'Inspection scheduled.' }),
      },
      {
        id: 'em-sweep-2',
        from_name: 'IRS',
        from_address: 'notices@irs.gov',
        subject: 'Filing reminder',
        auto_action: 'regulatory_alert_pending',
        extracted_data: { category: 'regulatory', summary: 'Quarterly filing.' },
      },
    ];
    const updatedById = [];
    const fakeDb = jest.fn(() => {
      let targetId = null;
      const q = {
        where(a) {
          if (a && typeof a === 'object' && a.id) targetId = a.id;
          return q;
        },
        whereRaw: jest.fn(() => q),
        orderBy: jest.fn(() => q),
        limit: jest.fn(() => q),
        select: jest.fn(async () => pendingRows),
        update: jest.fn(async (patch) => {
          updatedById.push({ id: targetId, auto_action: patch.auto_action });
          return 1;
        }),
      };
      return q;
    });

    const trigSpy = jest.spyOn(notificationTriggers, 'triggerNotification')
      .mockResolvedValueOnce({ bellWritten: true, push: { sent: 1 } })
      .mockResolvedValueOnce({ bellWritten: false, push: null, retryable: true });
    try {
      const stats = await sweepPendingRegulatoryAlerts({
        database: fakeDb,
        now: new Date('2026-12-02T03:00:00Z'),
      });
      expect(stats).toEqual({ scanned: 2, succeeded: 1, failed: 1 });
      // Row 1 settled to regulatory_alerted; row 2 stayed untouched (preserving its updated_at window)
      expect(updatedById).toEqual([{ id: 'em-sweep-1', auto_action: 'regulatory_alerted' }]);
    } finally {
      trigSpy.mockRestore();
    }
  });
});

describe('Control Tower Business & Billing email filter', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  function makeEmailDb(rows) {
    const rawClauses = [];
    const chain = (preds = []) => {
      const filterRows = () => rows.filter((r) => preds.every((p) => p(r)));
      const q = {
        where(a, b, c) {
          if (typeof a === 'object') {
            return chain([...preds, (r) => Object.entries(a).every(([k, v]) => r[k] === v)]);
          }
          if (c !== undefined && b === '>=') {
            return chain([...preds, (r) => r[a] >= c]);
          }
          return chain([...preds, (r) => r[a] === b]);
        },
        whereIn(col, vals) {
          return chain([...preds, (r) => vals.includes(r[col])]);
        },
        whereRaw(sql) {
          rawClauses.push(sql);
          return chain([
            ...preds,
            (r) => !/@github\.com([>\s]|$)/i.test(String(r.from_address || '')),
          ]);
        },
        clone() {
          return chain([...preds]);
        },
        count() {
          return Promise.resolve([{ count: String(filterRows().length) }]);
        },
        orderBy() { return q; },
        offset() { return q; },
        limit() { return q; },
        // The inbox list asks for its columns and the whole count on each row.
        select(columns) {
          const found = filterRows();
          return Promise.resolve(found.map((r) => ({ ...r, ...(Array.isArray(columns) && { total: found.length }) })));
        },
      };
      return q;
    };
    db.mockImplementation(() => chain());
    db.raw = (sql) => sql;
    return { rawClauses };
  }

  test('GET /inbox?category=business and GET /stats return vendor/invoice/regulatory mail excluding GitHub and spam', async () => {
    const now = new Date();
    const rows = [
      { id: 'e1', is_archived: false, is_read: false, is_starred: false, received_at: now, classification: 'vendor_invoice', from_address: 'billing@vendor.com', auto_action: null },
      { id: 'e2', is_archived: false, is_read: false, is_starred: false, received_at: now, classification: 'regulatory', from_address: 'licensing@fdacs.gov', auto_action: 'regulatory_alerted' },
      { id: 'e3', is_archived: false, is_read: true, is_starred: false, received_at: now, classification: 'vendor_communication', from_address: 'notifications@github.com', auto_action: null },
      { id: 'e4', is_archived: false, is_read: true, is_starred: false, received_at: now, classification: 'vendor', from_address: 'GitHub <noreply@github.com>', auto_action: null },
      { id: 'e5', is_archived: false, is_read: true, is_starred: false, received_at: now, classification: 'marketing_newsletter', from_address: 'news@promo.com', auto_action: null },
      { id: 'e6', is_archived: false, is_read: true, is_starred: false, received_at: now, classification: 'vendor', from_address: 'support@ads.example.com', auto_action: null },
    ];
    const { rawClauses } = makeEmailDb(rows);

    const inboxRes = { status: jest.fn(() => inboxRes), json: jest.fn() };
    await getInboxHandler({ query: { category: 'business' } }, inboxRes);
    const returnedIds = inboxRes.json.mock.calls[0][0].emails.map((e) => e.id);
    expect(returnedIds).toEqual(['e1', 'e2', 'e6']);
    expect(inboxRes.json.mock.calls[0][0].total).toBe(3);
    expect(rawClauses.some((s) => s.includes('@github'))).toBe(true);

    const statsRes = { status: jest.fn(() => statsRes), json: jest.fn() };
    await getStatsHandler({}, statsRes);
    expect(statsRes.json.mock.calls[0][0].business).toBe(3);
  });
});
