const mockRunSweep = jest.fn();
const mockLoadContactBundles = jest.fn();
const mockFollowUpDueAt = jest.fn();
const mockBellEventAt = jest.fn();
const mockBookedVisitsByCustomer = jest.fn();

const mockDb = jest.fn();
jest.mock('../models/db', () => (...args) => mockDb(...args));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/lead-reminder-sweep', () => ({
  TRIGGER_KEY: 'lead_call_reminder',
  runSweep: (...args) => mockRunSweep(...args),
  __private: { candidateQuery: jest.fn() },
}));
jest.mock('../services/admin-alert-contact-witnesses', () => ({
  loadContactBundles: (...args) => mockLoadContactBundles(...args),
}));
jest.mock('../services/followup-sla-watcher', () => ({
  followUpDueAt: (...args) => mockFollowUpDueAt(...args),
}));
jest.mock('../services/admin-alert-relevance', () => ({
  bellEventAt: (...args) => mockBellEventAt(...args),
  bookedVisitsByCustomer: (...args) => mockBookedVisitsByCustomer(...args),
  parseMeta: (m) => (typeof m === 'string' ? JSON.parse(m || '{}') : (m || {})),
}));

const reminder = require('../services/voicemail-callback-reminder');
const { TRIGGER_REGISTRY } = require('../services/notification-triggers');

describe('voicemail-callback-reminder', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('skips outside 8 AM – 8 PM ET quiet hours', async () => {
    // 10:41 PM EST (2026-12-08T03:41:00Z)
    const night = new Date('2026-12-08T03:41:00Z');
    expect(reminder.__private.inSendHours(night)).toBe(false);
    const out = await reminder.runVoicemailCallbackReminder({ now: night });
    expect(out).toEqual({ skipped: true, reason: 'quiet_hours' });
    expect(mockRunSweep).not.toHaveBeenCalled();

    expect(reminder.__private.inSendHours(new Date('2026-12-08T12:59:00Z'))).toBe(false);
    expect(reminder.__private.inSendHours(new Date('2026-12-08T13:00:00Z'))).toBe(true);
    expect(reminder.__private.inSendHours(new Date('2026-12-09T00:59:00Z'))).toBe(true);
    expect(reminder.__private.inSendHours(new Date('2026-12-09T01:00:00Z'))).toBe(false);
  });

  test('dueItems reads real voicemail metadata.payload refs and filters by 24h window + 1h SLA', () => {
    const now = new Date('2026-12-08T16:00:00Z'); // 11:00 AM EST
    const dueRow = {
      id: 'n-due',
      metadata: {
        triggerKey: 'customer_voicemail_callback',
        payload: {
          callLogId: '00000000-0000-4000-8000-000000000001',
          customerId: '00000000-0000-4000-8000-0000000000c1',
          phone: '+15005550006',
        },
      },
    };
    const freshRow = {
      id: 'n-fresh',
      metadata: { payload: { callLogId: '00000000-0000-4000-8000-000000000002', phone: '+15005550007' } },
    };
    const oldRow = {
      id: 'n-old',
      metadata: { payload: { callLogId: '00000000-0000-4000-8000-000000000003', phone: '+15005550008' } },
    };
    const noRefRow = { id: 'n-noref', metadata: { triggerKey: 'customer_voicemail_callback', payload: {} } };

    mockBellEventAt.mockImplementation((row) => {
      if (row.id === 'n-due') return new Date('2026-12-08T14:30:00Z');
      if (row.id === 'n-fresh') return new Date('2026-12-08T15:30:00Z');
      if (row.id === 'n-old') return new Date('2026-12-07T14:00:00Z');
      return new Date('2026-12-08T14:00:00Z');
    });
    mockFollowUpDueAt.mockImplementation((askedAt) => new Date(askedAt.getTime() + 60 * 60 * 1000));

    const due = reminder.__private.dueItems([dueRow, freshRow, oldRow, noRefRow], now);
    expect(due.map((d) => d.row.id)).toEqual(['n-due']);
    expect(due[0].customerId).toBe('00000000-0000-4000-8000-0000000000c1');
    expect(due[0].refs).toEqual({
      callLogId: '00000000-0000-4000-8000-000000000001',
      customerId: '00000000-0000-4000-8000-0000000000c1',
      phone: '+15005550006',
    });
  });

  test('stillWaiting passes bookedVisits and suppresses callers reached by voice, SMS, visit, Gmail reply, or Called back on another voicemail', async () => {
    const anchor = new Date('2026-12-08T14:30:00Z');
    const after = new Date('2026-12-08T14:45:00Z');
    const before = new Date('2026-12-08T14:00:00Z');
    const items = [
      { row: { id: 'n-wait' }, askedAt: anchor, customerId: '00000000-0000-4000-8000-0000000000c1', refs: { customerId: '00000000-0000-4000-8000-0000000000c1', phone: '+15005550006' } },
      { row: { id: 'n-other-cb' }, askedAt: anchor, customerId: null, refs: { phone: '+15005550011' } },
      { row: { id: 'n-email' }, askedAt: anchor, customerId: '00000000-0000-4000-8000-0000000000c2', refs: { customerId: '00000000-0000-4000-8000-0000000000c2', phone: '+15005550007' } },
      { row: { id: 'n-quote' }, askedAt: anchor, customerId: null, refs: { phone: '+15005550010' } },
      { row: { id: 'n-cb' }, askedAt: anchor, customerId: null, refs: { phone: '+15005550008' } },
      { row: { id: 'n-visit' }, askedAt: anchor, customerId: '00000000-0000-4000-8000-0000000000c3', refs: { customerId: '00000000-0000-4000-8000-0000000000c3' } },
      { row: { id: 'n-missing' }, askedAt: anchor, customerId: null, refs: { phone: '+15005550009' } },
    ];
    mockLoadContactBundles
      .mockResolvedValueOnce(new Map([
        ['n-wait', { anchor, backAt: before, textAt: null, inAt: null, replyAt: null, visitRanAt: null }],
        ['n-other-cb', { anchor, backAt: null, textAt: null, inAt: null, replyAt: null, visitRanAt: null }],
        ['n-email', { anchor, backAt: null, textAt: null, inAt: null, replyAt: null, visitRanAt: null }],
        ['n-quote', { anchor, quote: true }],
        ['n-cb', { anchor, backAt: after }],
        ['n-visit', { anchor, visitRanAt: after }],
      ]))
      .mockResolvedValueOnce(new Map([
        ['n-wait', { anchor, replyAt: before }],
        ['n-email', { anchor, replyAt: after }],
      ]));
    const makeCbQuery = (lastAt) => {
      const q = {
        where: jest.fn((fn) => { if (typeof fn === 'function') fn(q); return q; }),
        whereNotNull: jest.fn(() => q),
        whereRaw: jest.fn(() => q),
        orWhere: jest.fn((fn) => { if (typeof fn === 'function') fn(q); return q; }),
        orWhereRaw: jest.fn(() => q),
        max: jest.fn(() => q),
        first: jest.fn(async () => ({ last_at: lastAt })),
      };
      return q;
    };
    // The Voicemail tab check (a later call the AI answered) for the caller still waiting: none.
    const noAiAnswer = { where: jest.fn(() => noAiAnswer), whereRaw: jest.fn(() => noAiAnswer), modify: jest.fn(() => noAiAnswer), first: jest.fn(async () => undefined) };
    mockDb
      .mockReturnValueOnce(makeCbQuery(null))
      .mockReturnValueOnce(noAiAnswer)
      .mockReturnValueOnce(makeCbQuery(after));

    const waiting = await reminder.__private.stillWaiting(items);
    expect(waiting.map((i) => i.row.id)).toEqual(['n-wait']);
    expect(mockLoadContactBundles).toHaveBeenNthCalledWith(
      1,
      expect.arrayContaining([expect.objectContaining({ id: 'n-wait', kind: 'voice' })]),
      expect.objectContaining({ bookedVisits: expect.any(Function) }),
    );
    expect(mockLoadContactBundles).toHaveBeenNthCalledWith(
      2,
      expect.arrayContaining([expect.objectContaining({ id: 'n-email', kind: 'customer' })]),
      expect.objectContaining({ bookedVisits: expect.any(Function) }),
    );
  });

  test('runVoicemailCallbackReminder delegates to shared sweep with voicemail reminder prefix', async () => {
    const now = new Date('2026-12-08T15:30:00Z'); // 10:30 AM EST
    mockRunSweep.mockResolvedValue({ due: 2, sent: 1, sends: [Promise.resolve()] });

    const out = await reminder.runVoicemailCallbackReminder({ now });
    expect(out).toMatchObject({ skipped: false, due: 2, reminded: 1 });
    expect(mockRunSweep).toHaveBeenCalledWith(
      expect.objectContaining({
        stamp: 'voicemailCallbackReminderAt',
        match: [{ categories: ['voicemail_callback'] }],
        reminderPrefix: 'Reminder: nobody has returned this voicemail yet.',
      }),
      expect.objectContaining({ now }),
    );
  });

  test('voiceRefsFromMeta ignores top-level callLogId on hold-voicemail bells and stamp is excluded from version SQL', () => {
    const parseMeta = (m) => (typeof m === 'string' ? JSON.parse(m || '{}') : (m || {}));
    const holdMeta = {
      callLogId: '00000000-0000-4000-8000-000000000099',
      payload: { phone: '+15005550006', customerId: '00000000-0000-4000-8000-0000000000c1' },
    };
    expect(reminder.__private.voiceRefsFromMeta(holdMeta, parseMeta)).toEqual({
      callLogId: null,
      customerId: '00000000-0000-4000-8000-0000000000c1',
      phone: '+15005550006',
    });
    const NotificationService = require('../services/notification-service');
    expect(NotificationService._private.NOTIFICATION_VERSION_SQL).toContain('voicemailCallbackReminderAt');
  });

  test('lead_call_reminder trigger uses custom voicemail reminder prefix without leaking lead wording', () => {
    const built = TRIGGER_REGISTRY.lead_call_reminder.build({
      alertTitle: 'Voicemail — Sam Example',
      alertBody: 'Sam Example - Callback: (500) 555-0006',
      alertLink: '/admin/communications#tab=calls',
      reminderPrefix: reminder.REMINDER_PREFIX,
    });
    expect(built.body).toBe('Reminder: nobody has returned this voicemail yet. Sam Example - Callback: (500) 555-0006');
    expect(built.body).not.toContain('this lead');
  });
});
