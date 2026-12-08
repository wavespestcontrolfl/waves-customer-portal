// Partial appointment-notice fan-out across the 20:00 ET boundary (codex
// #3259 r20): when an EARLIER contact was provider-accepted and a LATER
// contact crossed the cutoff, callers finalize the notice as sent — so
// safeSendAppointment must persist ONLY the held recipients on the
// scheduled rail (entry_point appointment_notice_contact_deferred, frozen
// contact phone, NO refresh_customer_phone). A held 24h reminder is
// SKIPPED, not queued (owner same-day ruling); a fan-out where NOTHING was
// accepted queues nothing — the callers' own defer/skip paths re-fire the
// whole notice.

jest.mock('../models/db', () => {
  const inserts = [];
  const chain = () => {
    const q = {};
    ['where', 'whereRaw', 'whereNotNull', 'whereIn', 'orderBy', 'select'].forEach((m) => { q[m] = jest.fn(() => q); });
    q.then = (resolve) => resolve([]); // the contact-choices read: none stored
    q.first = jest.fn(async () => null);
    q.insert = jest.fn(async (row) => { inserts.push(row); });
    return q;
  };
  const mockDb = jest.fn(() => chain());
  mockDb.raw = jest.fn((sql) => sql);
  mockDb._inserts = inserts;
  return mockDb;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn() }));
jest.mock('../routes/admin-sms-templates', () => ({ getTemplate: jest.fn() }));
jest.mock('../config/twilio-numbers', () => ({ getOutboundNumber: jest.fn(() => '+19413180000') }));
jest.mock('../services/customer-contact', () => ({
  getAppointmentContacts: jest.fn(() => []),
  isServiceContactRole: jest.fn((role) => role !== 'primary'),
  getPrimaryContact: jest.fn(() => ({ phone: null })),
  prefsUnavailable: jest.fn(() => false),
}));
jest.mock('../services/recipient-optin', () => ({
  filterRecipientsByOptin: jest.fn(async (contacts) => contacts),
}));
jest.mock('../services/appointment-email', () => ({
  sendAppointmentConfirmationEmail: jest.fn(async () => ({ ok: true })),
  sendAppointmentReminderEmail: jest.fn(async () => ({ ok: true })),
  sendTechEnRouteEmail: jest.fn(async () => ({ ok: true })),
}));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({})) }));
// safeSendAppointment's callback_number_needed pre-check (PR #4807) reads
// disclaimed_number_holds through its own module — stubbed (never held) so
// this file's generic chain double isn't asked to answer those reads.
jest.mock('../services/disclaimed-number-holds', () => ({
  disclaimedNumberHeldForVisit: jest.fn(async () => false),
}));

const db = require('../models/db');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { getAppointmentContacts } = require('../services/customer-contact');
const AppointmentReminders = require('../services/appointment-reminders');

const CUSTOMER = { id: 'cust-1', phone: '+19415550001' };
const PRIMARY = { phone: '+19415550001', role: 'primary' };
const SPOUSE = { phone: '+19415550002', role: 'spouse' };

const ACCEPTED = { sent: true };
const HELD = {
  sent: false,
  blocked: true,
  code: 'QUIET_HOURS_HOLD',
  retryable: true,
  deferred: true,
  nextAllowedAt: '2026-08-11T12:00:00.000Z',
};

describe('safeSendAppointment partial fan-out across the send-window boundary', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db._inserts.length = 0;
    getAppointmentContacts.mockReturnValue([PRIMARY, SPOUSE]);
  });

  test('an accepted primary + held secondary queues ONLY the held contact, frozen to its own phone', async () => {
    sendCustomerMessage.mockResolvedValueOnce(ACCEPTED).mockResolvedValueOnce(HELD);
    const outcome = {};
    const sent = await AppointmentReminders.safeSendAppointment(
      CUSTOMER, {}, async (c) => `Hi ${c.role}`, 'confirmation', 'appointment_confirmation',
      { scheduled_service_id: 'ss-1' }, { sendOutcome: outcome },
    );
    expect(sent).toBe(true);
    expect(db._inserts).toHaveLength(1);
    const row = db._inserts[0];
    expect(row.to_phone).toBe(SPOUSE.phone);
    expect(row.status).toBe('scheduled');
    expect(row.scheduled_for).toEqual(new Date(HELD.nextAllowedAt));
    const meta = JSON.parse(row.metadata);
    expect(meta.entry_point).toBe('appointment_notice_contact_deferred');
    expect(meta.scheduled_service_id).toBe('ss-1');
    expect(meta.replay_purpose).toBe('appointment_confirmation');
    expect(meta.refresh_customer_phone).toBeUndefined();
    // The sticky defer-don't-close evidence still reads held for callers.
    expect(outcome.blockedCode).toBe('QUIET_HOURS_HOLD');
  });

  test('a held 24h-reminder contact is skipped, never queued onto the visit day', async () => {
    sendCustomerMessage.mockResolvedValueOnce(ACCEPTED).mockResolvedValueOnce(HELD);
    const sent = await AppointmentReminders.safeSendAppointment(
      CUSTOMER, {}, async () => 'Reminder', 'appointment_reminder', 'appointment_reminder_24h',
      { scheduled_service_id: 'ss-1' }, {},
    );
    expect(sent).toBe(true);
    expect(db._inserts).toHaveLength(0);
  });

  test('a fan-out where nothing was accepted queues nothing — the whole-notice defer path owns it', async () => {
    sendCustomerMessage.mockResolvedValue(HELD);
    const outcome = {};
    const sent = await AppointmentReminders.safeSendAppointment(
      CUSTOMER, {}, async () => 'Confirm', 'confirmation', 'appointment_confirmation',
      { scheduled_service_id: 'ss-1' }, { sendOutcome: outcome },
    );
    expect(sent).toBe(false);
    expect(db._inserts).toHaveLength(0);
    expect(outcome.blockedCode).toBe('QUIET_HOURS_HOLD');
  });

  test('r21: operator provenance rides the fan-out — an authenticated action is exempt from the window', async () => {
    sendCustomerMessage.mockResolvedValue(ACCEPTED);
    await AppointmentReminders.safeSendAppointment(
      CUSTOMER, {}, async () => 'Missed you', 'appointment_no_show', 'appointment_cancellation',
      { scheduled_service_id: 'ss-1' }, { operatorInitiated: true },
    );
    expect(sendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({ operatorInitiated: true }));

    // Default stays FENCED — an automated caller must never inherit it.
    sendCustomerMessage.mockClear();
    await AppointmentReminders.safeSendAppointment(
      CUSTOMER, {}, async () => 'Reminder', 'appointment_reminder', 'appointment_reminder_24h',
      { scheduled_service_id: 'ss-1' }, {},
    );
    expect(sendCustomerMessage).toHaveBeenCalledWith(expect.not.objectContaining({ operatorInitiated: true }));
  });

  // Owner 2026-11-02: a self-booking's confirmation answers the customer's own
  // action, so it goes out at any hour, but only to the account holder who
  // booked. Another appointment contact did not act: their copy keeps the
  // window and rides the partial rail to the 8 AM open.
  test('customer provenance covers the account holder only; another contact is held and queued for the window', async () => {
    sendCustomerMessage.mockResolvedValueOnce(ACCEPTED).mockResolvedValueOnce(HELD);
    const sent = await AppointmentReminders.safeSendAppointment(
      CUSTOMER, {}, async (c) => `Hi ${c.role}`, 'confirmation', 'appointment_confirmation',
      { scheduled_service_id: 'ss-1' }, { customerInitiated: true },
    );
    expect(sent).toBe(true);
    const [holderSend, spouseSend] = sendCustomerMessage.mock.calls.map(([input]) => input);
    expect(holderSend).toEqual(expect.objectContaining({ to: PRIMARY.phone, customerInitiated: true }));
    expect(spouseSend.to).toBe(SPOUSE.phone);
    expect(spouseSend).not.toHaveProperty('customerInitiated');
    expect(db._inserts).toHaveLength(1);
    expect(db._inserts[0].to_phone).toBe(SPOUSE.phone);

    // Default stays fenced: no caller inherits customer provenance.
    sendCustomerMessage.mockClear();
    sendCustomerMessage.mockResolvedValue(ACCEPTED);
    await AppointmentReminders.safeSendAppointment(
      CUSTOMER, {}, async () => 'Confirm', 'confirmation', 'appointment_confirmation',
      { scheduled_service_id: 'ss-1' }, {},
    );
    for (const [input] of sendCustomerMessage.mock.calls) expect(input).not.toHaveProperty('customerInitiated');
  });

  test('r25: a full hold queues NOTHING — the callers own re-fire, and no caller opts into a full-hold queue', async () => {
    // The r21 queueHeldContactsOnFullHold escape hatch was removed in r25:
    // its only prospective caller (no-show) is operator-initiated and
    // window-exempt, so the path was unreachable. A full hold must queue
    // nothing — queueing would double-text when the caller's own
    // defer/skip path re-fires the whole notice.
    sendCustomerMessage.mockResolvedValue(HELD);
    const sent = await AppointmentReminders.safeSendAppointment(
      CUSTOMER, {}, async (c) => `Missed you ${c.role}`, 'appointment_no_show', 'appointment_cancellation',
      { scheduled_service_id: 'ss-1' }, {},
    );
    expect(sent).toBe(false);
    expect(db._inserts).toHaveLength(0);
  });

  test('r22: terminal-visit notices stamp the status their replay must still find', async () => {
    // A cancellation/no-show notice describes a DELIBERATELY terminal visit,
    // so the replay must not be judged by the upcoming-visit predicate.
    sendCustomerMessage.mockResolvedValueOnce(ACCEPTED).mockResolvedValueOnce(HELD);
    await AppointmentReminders.safeSendAppointment(
      CUSTOMER, {}, async () => 'Cancelled', 'appointment_cancelled', 'appointment_cancellation',
      { scheduled_service_id: 'ss-1' }, {},
    );
    expect(JSON.parse(db._inserts[0].metadata).required_visit_statuses).toEqual(['cancelled', 'canceled']);

    // (No no-show entry — its only caller is operator-initiated and
    // window-exempt, so no no-show contact can ever be held; codex r25.)

    // r23: the SERIES cancellation is the same class of notice — without
    // its own entry its held contacts fall to the liveness predicate and
    // are dropped while the series claim finalizes as sent.
    db._inserts.length = 0;
    sendCustomerMessage.mockResolvedValueOnce(ACCEPTED).mockResolvedValueOnce(HELD);
    await AppointmentReminders.safeSendAppointment(
      CUSTOMER, {}, async () => 'Series cancelled', 'appointment_series_cancelled', 'appointment_cancellation',
      { scheduled_service_id: 'ss-1' }, {},
    );
    expect(JSON.parse(db._inserts[0].metadata).required_visit_statuses).toEqual(['cancelled', 'canceled']);

    // An upcoming-visit notice carries NO status pin — the liveness
    // predicate owns it.
    db._inserts.length = 0;
    sendCustomerMessage.mockResolvedValueOnce(ACCEPTED).mockResolvedValueOnce(HELD);
    await AppointmentReminders.safeSendAppointment(
      CUSTOMER, {}, async () => 'Confirmed', 'confirmation', 'appointment_confirmation',
      { scheduled_service_id: 'ss-1' }, {},
    );
    expect(JSON.parse(db._inserts[0].metadata).required_visit_statuses).toBeUndefined();
  });

  test('r25: upcoming-visit rows snapshot the slot their body was rendered against', async () => {
    // Table-aware mock: the slot read must see a real visit row; every
    // other lookup keeps the default null.
    const tableAware = (table) => {
      const q = {};
      ['where', 'whereRaw', 'whereNotNull', 'whereIn', 'orderBy', 'select'].forEach((m) => { q[m] = jest.fn(() => q); });
      q.then = (resolve) => resolve([]); // the contact-choices read: none stored
      q.first = jest.fn(async () => (table === 'scheduled_services'
        ? { scheduled_date: '2026-08-12', window_start: '09:00:00' }
        : null));
      q.insert = jest.fn(async (row) => { db._inserts.push(row); });
      return q;
    };
    db.mockImplementation(tableAware);
    sendCustomerMessage.mockResolvedValueOnce(ACCEPTED).mockResolvedValueOnce(HELD);
    await AppointmentReminders.safeSendAppointment(
      CUSTOMER, {}, async () => 'Confirmed', 'confirmation', 'appointment_confirmation',
      { scheduled_service_id: 'ss-1' }, {},
    );
    const meta = JSON.parse(db._inserts[0].metadata);
    expect(meta.slot_scheduled_date).toBe('2026-08-12');
    expect(meta.slot_window_start).toBe('09:00');

    // Terminal notices carry no future slot — no snapshot stamped.
    db._inserts.length = 0;
    sendCustomerMessage.mockResolvedValueOnce(ACCEPTED).mockResolvedValueOnce(HELD);
    await AppointmentReminders.safeSendAppointment(
      CUSTOMER, {}, async () => 'Cancelled', 'appointment_cancelled', 'appointment_cancellation',
      { scheduled_service_id: 'ss-1' }, {},
    );
    expect(JSON.parse(db._inserts[0].metadata).slot_scheduled_date).toBeUndefined();

    // Restore the suite's default implementation (mockImplementation
    // survives clearAllMocks — a leaked table-aware mock would skew later
    // tests).
    db.mockImplementation(() => {
      const q = {};
      ['where', 'whereRaw', 'whereNotNull', 'whereIn', 'orderBy', 'select'].forEach((m) => { q[m] = jest.fn(() => q); });
      q.then = (resolve) => resolve([]); // the contact-choices read: none stored
      q.first = jest.fn(async () => null);
      q.insert = jest.fn(async (row) => { db._inserts.push(row); });
      return q;
    });
  });

  test('r27: a held contact whose queue insert keeps failing becomes a durable office obligation', async () => {
    const { notifyAdmin } = require('../services/notification-service');
    // Every sms_log insert fails — the queued row was the held contact's
    // ONLY delivery obligation (the notice finalizes off the accepted
    // contact), so exhaustion must hand it to the office lane.
    const failingInsert = jest.fn(async () => { throw new Error('db down'); });
    db.mockImplementation(() => {
      const q = {};
      ['where', 'whereRaw', 'whereNotNull', 'whereIn', 'orderBy', 'select'].forEach((m) => { q[m] = jest.fn(() => q); });
      q.then = (resolve) => resolve([]); // the contact-choices read: none stored
      q.first = jest.fn(async () => null);
      q.insert = failingInsert;
      return q;
    });
    sendCustomerMessage.mockResolvedValueOnce(ACCEPTED).mockResolvedValueOnce(HELD);
    const sent = await AppointmentReminders.safeSendAppointment(
      CUSTOMER, {}, async () => 'Confirmed', 'confirmation', 'appointment_confirmation',
      { scheduled_service_id: 'ss-1' }, {},
    );
    expect(sent).toBe(true);
    expect(failingInsert).toHaveBeenCalledTimes(3);
    expect(notifyAdmin).toHaveBeenCalledWith(
      'comms',
      'Comms — send a held appointment notice manually',
      expect.any(String),
      expect.objectContaining({
        bell: true,
        metadata: expect.objectContaining({ reason: 'held_notice_contact_enqueue_failed' }),
      }),
    );

    // Restore the default implementation for any later tests.
    db.mockImplementation(() => {
      const q = {};
      ['where', 'whereRaw', 'whereNotNull', 'whereIn', 'orderBy', 'select'].forEach((m) => { q[m] = jest.fn(() => q); });
      q.then = (resolve) => resolve([]); // the contact-choices read: none stored
      q.first = jest.fn(async () => null);
      q.insert = jest.fn(async (row) => { db._inserts.push(row); });
      return q;
    });
  }, 15000);

  test('a later NON-hold block (opt-out) is not misread as held — nothing queued for it', async () => {
    sendCustomerMessage
      .mockResolvedValueOnce(ACCEPTED)
      .mockResolvedValueOnce({ sent: false, blocked: true, code: 'RECIPIENT_OPTED_OUT' });
    const sent = await AppointmentReminders.safeSendAppointment(
      CUSTOMER, {}, async () => 'Confirm', 'confirmation', 'appointment_confirmation',
      { scheduled_service_id: 'ss-1' }, {},
    );
    expect(sent).toBe(true);
    expect(db._inserts).toHaveLength(0);
  });
});
