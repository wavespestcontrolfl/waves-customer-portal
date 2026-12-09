'use strict';

// Guard tests for >2h multi-hour office-scheduled estimate acceptance SMS
// (owner ruling 2026-12-07 "ok do your picks").
// Guarantees held multi-hour jobs send the owner-approved office-call SMS and
// NEVER fall through to appointment_confirmation ("booked for your selected date").

const AppointmentReminders = require('../services/appointment-reminders');
const {
  shouldSendMultiHourHoldSms,
  hasOneTimeAcceptNoticeChannel,
  buildMultiHourHoldSmsBody,
  sendMultiHourHoldSms,
} = require('../services/estimate-multihour-sms');

describe('buildMultiHourHoldSmsBody', () => {
  test('renders exact owner-approved copy with customer first name and Waves brand', () => {
    const body = buildMultiHourHoldSmsBody({ firstName: 'Jordan', serviceLabel: 'Termite Treatment' });
    expect(body).toBe(
      'Hi Jordan, Waves got your approval for Termite Treatment. Because this job needs a dedicated block of time, our office will call you to lock in your date and time.',
    );
    expect(body).not.toMatch(/booked for your selected date/i);
    expect(body).not.toMatch(/Waves Pest Control/i);
  });

  test('falls back cleanly when firstName or serviceLabel is blank', () => {
    const body = buildMultiHourHoldSmsBody({ firstName: '', serviceLabel: '' });
    expect(body).toBe(
      'Hi, Waves got your approval for your service. Because this job needs a dedicated block of time, our office will call you to lock in your date and time.',
    );
  });
});

describe('sendMultiHourHoldSms', () => {
  const makeLogger = () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() });
  const makeEmailLedgerDb = (rows = new Map()) => {
    const conn = jest.fn(() => {
      let filter = {};
      const q = {
        where: (cond) => { filter = { ...filter, ...cond }; return q; },
        first: async () => {
          if (filter.idempotency_key) return rows.get(filter.idempotency_key) || null;
          return [...rows.values()].find((r) => (!filter.id || r.id === filter.id)) || null;
        },
        insert: (payload) => ({
          returning: async () => {
            if (rows.has(payload.idempotency_key)) throw Object.assign(new Error('dup'), { code: '23505' });
            const row = { id: `em-${rows.size + 1}`, ...payload };
            rows.set(payload.idempotency_key, row);
            return [row];
          },
        }),
        update: (patch) => {
          const apply = () => {
            const matched = [...rows.values()].filter((r) => (!filter.id || r.id === filter.id)
              && (!filter.status || r.status === filter.status)
              && (!filter.send_attempt_token || r.send_attempt_token === filter.send_attempt_token));
            matched.forEach((r) => Object.assign(r, patch));
            return matched;
          };
          const promise = Promise.resolve(apply());
          promise.returning = async () => promise;
          return promise;
        },
      };
      return q;
    });
    conn.rows = rows;
    return conn;
  };
  const makePrefsDeps = (channel = 'sms', {
    confirmationOn = true,
    emailEnabled = true,
    recipients = ['taylor@example.test'],
    suppressed = null,
    suppressionErr = null,
    sendOne = jest.fn(async () => ({ messageId: 'sg-msg-1' })),
    raiseAdminAlert = jest.fn(async () => ({})),
    db = makeEmailLedgerDb(),
  } = {}) => ({
    reminders: {
      getReminderPrefs: jest.fn(async () => ({ appointmentConfirmation: confirmationOn, emailEnabled, unavailable: false })),
      resolveConfirmationChannel: jest.fn(async () => channel),
    },
    appointmentEmail: {
      _private: {
        loadCustomer: jest.fn(async (id) => ({ id, email: recipients[0] || null })),
        resolveRecipients: jest.fn(async () => recipients),
      },
    },
    emailLib: {
      activeSuppressionFor: jest.fn(async () => {
        if (suppressionErr) throw suppressionErr;
        return suppressed;
      }),
    },
    contactPrefs: { contactAddressStillAllowed: jest.fn(async () => true) },
    sendgrid: { isConfigured: () => true, sendOne },
    db,
    raiseAdminAlert,
  });

  test('AppointmentReminders exports resolveConfirmationChannel as a production function', () => {
    expect(typeof AppointmentReminders.resolveConfirmationChannel).toBe('function');
    const pushRouting = require('../services/messaging/push-channel-routing');
    expect(pushRouting.APP_FIRST_TYPES.has('estimate_accepted_multihour_hold')).toBe(true);
    expect(pushRouting._test.PREF_CHANNEL_COLUMN.estimate_accepted_multihour_hold).toBe('appointment_confirmation_channel');
  });

  test('sends approved hold SMS via sendCustomerMessage with estimate_accept_onetime_booking entryPoint', async () => {
    const sendCustomerMessage = jest.fn(async () => ({ sent: true, blocked: false, deliveryOutcome: 'accepted' }));
    const contactPhoneSmsTrust = jest.fn(async () => 'customer_verified');
    const logger = makeLogger();

    const res = await sendMultiHourHoldSms({
      estimate: { id: 'est-fixture-1', customer_email: 'taylor@example.test' },
      customerId: 'cust-fixture-1',
      firstName: 'Taylor',
      serviceLabel: 'Bora-Care Treatment',
      acceptSmsPhone: '+19415550199',
      contactDeclinesText: jest.fn(async () => false),
      sendCustomerMessage,
      contactPhoneSmsTrust,
      logger,
      deps: makePrefsDeps('sms'),
    });

    expect(res.sent).toBe(true);
    expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
    const call = sendCustomerMessage.mock.calls[0][0];
    expect(call).toMatchObject({
      to: '+19415550199',
      channel: 'sms',
      audience: 'customer',
      purpose: 'appointment_confirmation',
      customerId: 'cust-fixture-1',
      estimateId: 'est-fixture-1',
      identityTrustLevel: 'customer_verified',
      entryPoint: 'estimate_accept_onetime_booking',
      metadata: { original_message_type: 'estimate_accepted_multihour_hold' },
    });
    expect(call.body).toContain('Waves got your approval for Bora-Care Treatment.');
    expect(call.body).toContain('our office will call you to lock in your date and time.');
    expect(call.body).not.toContain('booked for your selected date');
  });

  test('skips cleanly when phone is missing (and no email) or contact declines texts', async () => {
    const sendCustomerMessage = jest.fn();
    const logger = makeLogger();

    const noPhone = await sendMultiHourHoldSms({
      estimate: { id: 'est-fixture-2' },
      customerId: 'cust-fixture-2',
      firstName: 'Casey',
      serviceLabel: 'Termite Treatment',
      acceptSmsPhone: '',
      contactDeclinesText: jest.fn(async () => false),
      sendCustomerMessage,
      contactPhoneSmsTrust: jest.fn(),
      logger,
      deps: makePrefsDeps('sms', { recipients: [] }),
    });
    expect(noPhone).toMatchObject({ sent: false, skipped: 'no_phone' });

    const declined = await sendMultiHourHoldSms({
      estimate: { id: 'est-fixture-3' },
      customerId: 'cust-fixture-3',
      firstName: 'Casey',
      serviceLabel: 'Termite Treatment',
      acceptSmsPhone: '+19415550198',
      contactDeclinesText: jest.fn(async (col) => col === 'appointment_confirmation'),
      sendCustomerMessage,
      contactPhoneSmsTrust: jest.fn(),
      logger,
      deps: makePrefsDeps('sms'),
    });
    expect(declined).toMatchObject({ sent: false, skipped: 'contact_declined' });

    const optedOut = await sendMultiHourHoldSms({
      estimate: { id: 'est-fixture-optout' },
      customerId: 'cust-fixture-optout',
      firstName: 'Casey',
      serviceLabel: 'Termite Treatment',
      acceptSmsPhone: '+19415550198',
      contactDeclinesText: jest.fn(async () => false),
      sendCustomerMessage,
      contactPhoneSmsTrust: jest.fn(),
      logger,
      deps: makePrefsDeps('sms', { confirmationOn: false }),
    });
    expect(optedOut).toMatchObject({ sent: false, skipped: 'opted_out' });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('honors email-only preference, phoneless fallback, and delivers email independently when channel is both and SMS fails', async () => {
    const sendCustomerMessage = jest.fn();
    const sendOne = jest.fn(async () => ({}));
    const logger = makeLogger();

    const emailOnly = await sendMultiHourHoldSms({
      estimate: { id: 'est-email-only', customer_email: 'emailonly@example.test' },
      customerId: 'cust-email-only',
      firstName: 'Jordan',
      serviceLabel: 'Termite Treatment',
      acceptSmsPhone: '+19415550155',
      contactDeclinesText: jest.fn(async () => false),
      sendCustomerMessage,
      contactPhoneSmsTrust: jest.fn(),
      logger,
      deps: makePrefsDeps('email', { recipients: ['emailonly@example.test'], sendOne }),
    });
    expect(emailOnly.sent).toBe(true);
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(sendOne).toHaveBeenCalledTimes(1);
    expect(sendOne.mock.calls[0][0].to).toBe('emailonly@example.test');
    expect(sendOne.mock.calls[0][0].text).toContain('our office will call you to lock in your date and time.');
    expect(sendOne.mock.calls[0][0].text).not.toContain('booked for your selected date');

    sendOne.mockClear();
    const phonelessFallback = await sendMultiHourHoldSms({
      estimate: { id: 'est-phoneless', customer_email: 'nophone@example.test' },
      customerId: 'cust-phoneless',
      firstName: 'Sam',
      serviceLabel: 'Bora-Care Treatment',
      acceptSmsPhone: '',
      contactDeclinesText: jest.fn(async () => false),
      sendCustomerMessage,
      contactPhoneSmsTrust: jest.fn(),
      logger,
      deps: makePrefsDeps('sms', { recipients: ['nophone@example.test'], sendOne }),
    });
    expect(phonelessFallback.sent).toBe(true);
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(sendOne).toHaveBeenCalledTimes(1);
    expect(sendOne.mock.calls[0][0].to).toBe('nophone@example.test');

    sendOne.mockClear();
    const bothSmsFails = await sendMultiHourHoldSms({
      estimate: { id: 'est-both', customer_email: 'both@example.test' },
      customerId: 'cust-both',
      firstName: 'Riley',
      serviceLabel: 'Termite Treatment',
      acceptSmsPhone: '+19415550177',
      contactDeclinesText: jest.fn(async () => false),
      sendCustomerMessage: jest.fn(async () => ({ sent: false, blocked: true, code: 'CARRIER_ERR' })),
      contactPhoneSmsTrust: jest.fn(async () => 'customer_verified'),
      logger,
      deps: makePrefsDeps('both', { recipients: ['both@example.test'], sendOne }),
    });
    expect(bothSmsFails.sent).toBe(true);
    expect(bothSmsFails.email.sent).toBe(true);
    expect(sendOne).toHaveBeenCalledTimes(1);
    expect(sendOne.mock.calls[0][0].suppressErrorLog).toBe(true);

    // Email-preferring customer with suppressed mailbox falls back to authorized SMS
    const fallbackSms = jest.fn(async () => ({ sent: true, blocked: false, deliveryOutcome: 'accepted' }));
    sendOne.mockClear();
    const emailSuppressedFallback = await sendMultiHourHoldSms({
      estimate: { id: 'est-supp', customer_email: 'suppressed@example.test' },
      customerId: 'cust-supp',
      firstName: 'Dana',
      serviceLabel: 'Termite Treatment',
      acceptSmsPhone: '+19415550166',
      contactDeclinesText: jest.fn(async () => false),
      sendCustomerMessage: fallbackSms,
      contactPhoneSmsTrust: jest.fn(async () => 'customer_verified'),
      logger,
      deps: makePrefsDeps('email', { recipients: ['suppressed@example.test'], suppressed: { suppression_type: 'bounce' }, sendOne }),
    });
    expect(sendOne).not.toHaveBeenCalled();
    expect(fallbackSms).toHaveBeenCalledTimes(1);
    expect(emailSuppressedFallback.sent).toBe(true);
  });

  test('uses estimate_token_verified trust, estimate_followup purpose, and transactional consent for customerless leads', async () => {
    const { PURPOSE_POLICY } = require('../services/messaging/policy');
    const { validateRequiredIds, validateIdentityTrust } = require('../services/messaging/validators/identity');
    const sendCustomerMessage = jest.fn(async () => ({ sent: true, blocked: false, deliveryOutcome: 'accepted' }));
    const logger = makeLogger();
    await sendMultiHourHoldSms({
      estimate: { id: 'est-fixture-4' },
      customerId: null,
      firstName: 'Alex',
      serviceLabel: 'Rodent Exclusion',
      acceptSmsPhone: '+19415550197',
      contactDeclinesText: jest.fn(async () => false),
      sendCustomerMessage,
      contactPhoneSmsTrust: jest.fn(),
      logger,
    });
    const call = sendCustomerMessage.mock.calls[0][0];
    expect(call.audience).toBe('lead');
    expect(call.purpose).toBe('estimate_followup');
    expect(call.identityTrustLevel).toBe('estimate_token_verified');
    expect(call.consentBasis).toMatchObject({ status: 'transactional_allowed', source: 'estimate_token_acceptance' });
    const policy = PURPOSE_POLICY[call.purpose];
    expect(validateRequiredIds(call, policy)).toEqual({ ok: true });
    expect(validateIdentityTrust(call, policy, null).ok).toBe(true);
  });

  test('raises promised office alert before throwing when sole-channel SMS fails', async () => {
    const raiseAdminAlert = jest.fn(async () => ({}));
    await expect(sendMultiHourHoldSms({
      estimate: { id: 'est-fixture-5' },
      customerId: 'cust-fixture-5',
      firstName: 'Morgan',
      serviceLabel: 'Termite Treatment',
      acceptSmsPhone: '+19415550196',
      contactDeclinesText: jest.fn(async () => false),
      sendCustomerMessage: jest.fn(async () => ({ sent: false, blocked: true, code: 'OPTED_OUT' })),
      contactPhoneSmsTrust: jest.fn(async () => 'customer_verified'),
      logger: makeLogger(),
      deps: makePrefsDeps('sms', { raiseAdminAlert }),
    })).rejects.toThrow(/customer SMS blocked: OPTED_OUT/);
    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
    expect(raiseAdminAlert.mock.calls[0][1]).toMatchObject({ promise: true, area: 'Estimates', doneWhen: 'multihour_visit_booked' });
    const { composeAdminAlert } = require('../services/admin-alert-compose');
    expect(() => composeAdminAlert(raiseAdminAlert.mock.calls[0][1])).not.toThrow();
    const { isAcceptedVisitBookedBell } = require('../services/admin-alert-schedule-relevance');
    expect(isAcceptedVisitBookedBell(raiseAdminAlert.mock.calls[0][1])).toBe(false);
  });

  test('rechecks authorization at providerBoundaryCheck and preserves queued status on uncertain timeout', async () => {
    const logger = makeLogger();
    const ledgerDb = makeEmailLedgerDb();
    let allowCall = 0;
    const sendOne = jest.fn(async ({ providerBoundaryCheck }) => {
      if (providerBoundaryCheck) await providerBoundaryCheck({ database: ledgerDb });
      return { messageId: 'sg-ok' };
    });
    const deps = makePrefsDeps('email', { recipients: ['revoked@example.test'], sendOne, db: ledgerDb });
    deps.emailLib.activeSuppressionFor = jest.fn(async () => {
      allowCall += 1;
      return allowCall >= 2 ? { suppression_type: 'unsubscribe' } : null;
    });
    const revoked = await sendMultiHourHoldSms({
      estimate: { id: 'est-revoke', customer_email: 'revoked@example.test' },
      customerId: 'cust-revoke',
      firstName: 'Pat',
      serviceLabel: 'Termite Treatment',
      acceptSmsPhone: '',
      contactDeclinesText: jest.fn(async () => false),
      sendCustomerMessage: jest.fn(),
      contactPhoneSmsTrust: jest.fn(),
      logger,
      deps,
    });
    expect(revoked.sent).toBe(false);
    expect([...ledgerDb.rows.values()][0].status).toBe('blocked');

    // Uncertain timeout keeps ledger status='queued' so retries never double-send.
    const timeoutDb = makeEmailLedgerDb();
    const timeoutSendOne = jest.fn(async () => {
      throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
    });
    const timedOut = await sendMultiHourHoldSms({
      estimate: { id: 'est-timeout', customer_email: 'timeout@example.test' },
      customerId: 'cust-timeout',
      firstName: 'Sam',
      serviceLabel: 'Termite Treatment',
      acceptSmsPhone: '',
      contactDeclinesText: jest.fn(async () => false),
      sendCustomerMessage: jest.fn(),
      contactPhoneSmsTrust: jest.fn(),
      logger,
      deps: makePrefsDeps('email', { recipients: ['timeout@example.test'], sendOne: timeoutSendOne, db: timeoutDb }),
    });
    expect(timedOut.sent).toBe(false);
    expect([...timeoutDb.rows.values()][0].status).toBe('queued');
  });

  test('honors emailEnabled=false on phoneless customer, claims email_messages once, contains suppression errors PII-free, and uses raiseAdminAlert', async () => {
    const sendOne = jest.fn(async () => ({ messageId: 'sg-123' }));
    const raiseAdminAlert = jest.fn(async () => ({}));
    const logger = makeLogger();

    // 1. Phoneless customer with emailEnabled=false must NOT receive fallback email.
    const disabledEmail = await sendMultiHourHoldSms({
      estimate: { id: 'est-noemail', customer_email: 'optedout@example.test' },
      customerId: 'cust-noemail',
      firstName: 'Alex',
      serviceLabel: 'Termite Treatment',
      acceptSmsPhone: '',
      contactDeclinesText: jest.fn(async () => false),
      sendCustomerMessage: jest.fn(),
      contactPhoneSmsTrust: jest.fn(),
      logger,
      deps: makePrefsDeps('sms', { emailEnabled: false, recipients: ['optedout@example.test'], sendOne, raiseAdminAlert }),
    });
    expect(disabledEmail.sent).toBe(false);
    expect(sendOne).not.toHaveBeenCalled();
    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);

    // 2. email_messages claim records transactional sender and deduplicates repeat calls.
    const ledgerDb = makeEmailLedgerDb();
    const firstSend = await sendMultiHourHoldSms({
      estimate: { id: 'est-dedupe', customer_email: 'repeat@example.test' },
      customerId: 'cust-dedupe',
      firstName: 'Jordan',
      serviceLabel: 'Bora-Care Treatment',
      acceptSmsPhone: '',
      contactDeclinesText: jest.fn(async () => false),
      sendCustomerMessage: jest.fn(),
      contactPhoneSmsTrust: jest.fn(),
      logger,
      deps: makePrefsDeps('email', { recipients: ['repeat@example.test'], sendOne, db: ledgerDb }),
    });
    expect(firstSend.sent).toBe(true);
    expect(sendOne).toHaveBeenCalledTimes(1);
    expect(sendOne.mock.calls[0][0].fromEmail).toContain('@wavespestcontrol.com');
    expect(sendOne.mock.calls[0][0].fromEmail).not.toMatch(/newsletter@/i);
    expect(ledgerDb.rows.size).toBe(1);
    expect([...ledgerDb.rows.values()][0].status).toBe('sent');

    const secondSend = await sendMultiHourHoldSms({
      estimate: { id: 'est-dedupe', customer_email: 'repeat@example.test' },
      customerId: 'cust-dedupe',
      firstName: 'Jordan',
      serviceLabel: 'Bora-Care Treatment',
      acceptSmsPhone: '',
      contactDeclinesText: jest.fn(async () => false),
      sendCustomerMessage: jest.fn(),
      contactPhoneSmsTrust: jest.fn(),
      logger,
      deps: makePrefsDeps('email', { recipients: ['repeat@example.test'], sendOne, db: ledgerDb }),
    });
    expect(secondSend.sent).toBe(true);
    expect(sendOne).toHaveBeenCalledTimes(1);

    // 3. Suppression lookup error is caught locally, withholds email, and never logs recipient PII.
    sendOne.mockClear();
    logger.warn.mockClear();
    const suppErr = Object.assign(new Error('query failed for secret@example.test'), { code: '57014' });
    const suppFail = await sendMultiHourHoldSms({
      estimate: { id: 'est-supperr', customer_email: 'secret@example.test' },
      customerId: 'cust-supperr',
      firstName: 'Sam',
      serviceLabel: 'Termite Treatment',
      acceptSmsPhone: '',
      contactDeclinesText: jest.fn(async () => false),
      sendCustomerMessage: jest.fn(),
      contactPhoneSmsTrust: jest.fn(),
      logger,
      deps: makePrefsDeps('email', { recipients: ['secret@example.test'], suppressionErr: suppErr, sendOne, raiseAdminAlert }),
    });
    expect(suppFail.sent).toBe(false);
    expect(sendOne).not.toHaveBeenCalled();
    const warnText = logger.warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(warnText).toContain('est-supperr');
    expect(warnText).toContain('57014');
    expect(warnText).not.toContain('secret@example.test');

    // 4. Default production wiring uses raiseAdminAlert -> notificationService.writeAdmin.
    const notificationService = require('../services/notification-service');
    const writeAdminSpy = jest.spyOn(notificationService, 'writeAdmin').mockResolvedValue({ id: 'notif-1' });
    try {
      const prodDeps = makePrefsDeps('email', { recipients: [], sendOne });
      delete prodDeps.raiseAdminAlert;
      await sendMultiHourHoldSms({
        estimate: { id: 'est-bound' },
        customerId: 'cust-bound',
        firstName: 'Taylor',
        serviceLabel: 'Termite Treatment',
        acceptSmsPhone: '',
        contactDeclinesText: jest.fn(async () => false),
        sendCustomerMessage: jest.fn(),
        contactPhoneSmsTrust: jest.fn(),
        logger,
        deps: prodDeps,
      });
      expect(writeAdminSpy).toHaveBeenCalledTimes(1);
    } finally {
      writeAdminSpy.mockRestore();
    }
  });
});

describe('shouldSendMultiHourHoldSms routing predicate', () => {
  test('selects hold SMS only when multiHourOfficeSchedule is true and no booking link or visit exists', () => {
    expect(shouldSendMultiHourHoldSms({
      bookingUrl: null,
      multiHourOfficeSchedule: true,
      confirmedAppointmentRow: null,
    })).toBe(true);
    expect(shouldSendMultiHourHoldSms({
      bookingUrl: 'https://portal.wavespestcontrol.com/b/fixture',
      multiHourOfficeSchedule: true,
      confirmedAppointmentRow: null,
    })).toBe(false);
    expect(shouldSendMultiHourHoldSms({
      bookingUrl: null,
      multiHourOfficeSchedule: true,
      confirmedAppointmentRow: { id: 'svc-1' },
    })).toBe(false);
    expect(shouldSendMultiHourHoldSms({
      bookingUrl: null,
      multiHourOfficeSchedule: false,
      confirmedAppointmentRow: null,
    })).toBe(false);
  });

  test('hasOneTimeAcceptNoticeChannel admits email-only customerless multi-hour accepts without opening non-multi-hour leads', () => {
    expect(hasOneTimeAcceptNoticeChannel({
      acceptSmsPhone: '',
      customerId: null,
      bookingUrl: null,
      multiHourOfficeSchedule: true,
      confirmedAppointmentRow: null,
    })).toBe(true);
    expect(hasOneTimeAcceptNoticeChannel({
      acceptSmsPhone: '',
      customerId: null,
      bookingUrl: null,
      multiHourOfficeSchedule: false,
      confirmedAppointmentRow: null,
    })).toBe(false);
    expect(hasOneTimeAcceptNoticeChannel({
      acceptSmsPhone: '+19415550199',
      customerId: null,
      bookingUrl: null,
      multiHourOfficeSchedule: false,
      confirmedAppointmentRow: null,
    })).toBe(true);
  });
});

describe('sendMultiHourHoldSms Codex P1 boundary guards', () => {
  const makeLogger = () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() });
  const makeEmailLedgerDb = () => {
    const rows = new Map();
    const conn = jest.fn(() => {
      let filter = {};
      const q = {
        where: (cond) => { filter = { ...filter, ...cond }; return q; },
        first: async () => (filter.idempotency_key ? rows.get(filter.idempotency_key) || null : null),
        insert: (payload) => ({
          returning: async () => {
            const row = { id: `em-${rows.size + 1}`, ...payload };
            rows.set(payload.idempotency_key, row);
            return [row];
          },
        }),
        update: (patch) => {
          const matched = [...rows.values()].filter((r) => (!filter.id || r.id === filter.id)
            && (!filter.status || r.status === filter.status)
            && (!filter.send_attempt_token || r.send_attempt_token === filter.send_attempt_token));
          matched.forEach((r) => Object.assign(r, patch));
          const promise = Promise.resolve(matched);
          promise.returning = async () => promise;
          return promise;
        },
      };
      return q;
    });
    conn.rows = rows;
    return conn;
  };

  test('treats success-shaped sentinel suppression (sent:true + deliveryOutcome:not_sent) as undelivered, alerts on sms-only and falls back on both', async () => {
    const raiseAdminAlert = jest.fn(async () => ({}));
    const sendOne = jest.fn(async () => ({ messageId: 'sg-1' }));
    const silentSentinel = jest.fn(async () => ({
      sent: true, blocked: false, deliveryOutcome: 'not_sent', providerMessageId: 'owner-silence',
    }));
    const baseDeps = (channel) => ({
      reminders: {
        getReminderPrefs: jest.fn(async () => ({ appointmentConfirmation: true, emailEnabled: true, unavailable: false })),
        resolveConfirmationChannel: jest.fn(async () => channel),
      },
      appointmentEmail: {
        _private: {
          loadCustomer: jest.fn(async (id) => ({ id, email: 'holder@example.test' })),
          resolveRecipients: jest.fn(async () => [{ email: 'holder@example.test', holder: true }]),
        },
      },
      emailLib: { activeSuppressionFor: jest.fn(async () => null) },
      contactPrefs: { contactAddressStillAllowed: jest.fn(async () => true) },
      sendgrid: { isConfigured: () => true, sendOne },
      db: makeEmailLedgerDb(),
      raiseAdminAlert,
    });

    const smsOnly = await sendMultiHourHoldSms({
      estimate: { id: 'est-sentinel-sms', customer_email: 'holder@example.test' },
      customerId: 'cust-sentinel',
      firstName: 'Jordan',
      serviceLabel: 'Bora-Care Treatment',
      acceptSmsPhone: '+19415550199',
      contactDeclinesText: jest.fn(async () => false),
      sendCustomerMessage: silentSentinel,
      contactPhoneSmsTrust: jest.fn(async () => 'customer_verified'),
      logger: makeLogger(),
      deps: baseDeps('sms'),
    });
    expect(smsOnly.sent).toBe(false);
    expect(smsOnly.sms).toMatchObject({ sent: false, skipped: 'sms_not_sent' });
    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);

    raiseAdminAlert.mockClear();
    const bothFallback = await sendMultiHourHoldSms({
      estimate: { id: 'est-sentinel-both', customer_email: 'holder@example.test' },
      customerId: 'cust-sentinel',
      firstName: 'Jordan',
      serviceLabel: 'Bora-Care Treatment',
      acceptSmsPhone: '+19415550199',
      contactDeclinesText: jest.fn(async () => false),
      sendCustomerMessage: silentSentinel,
      contactPhoneSmsTrust: jest.fn(async () => 'customer_verified'),
      logger: makeLogger(),
      deps: baseDeps('both'),
    });
    expect(bothFallback.sent).toBe(true);
    expect(bothFallback.sms).toMatchObject({ sent: false, skipped: 'sms_not_sent' });
    expect(bothFallback.email).toMatchObject({ sent: true, channel: 'email' });
    expect(sendOne).toHaveBeenCalledTimes(1);
    expect(raiseAdminAlert).not.toHaveBeenCalled();
  });

  test('rechecks live holder email and live reminder prefs at providerBoundaryCheck and aborts when holder revokes email', async () => {
    const ledgerDb = makeEmailLedgerDb();
    let prefCalls = 0;
    const sendOne = jest.fn(async ({ providerBoundaryCheck }) => {
      if (providerBoundaryCheck) await providerBoundaryCheck({ database: ledgerDb });
      return { messageId: 'sg-should-not-send' };
    });
    const deps = {
      reminders: {
        getReminderPrefs: jest.fn(async () => {
          prefCalls += 1;
          // Call 1 (initial) + Call 2 (pre-claim check) allow; Call 3 (providerBoundaryCheck) revokes emailEnabled.
          return { appointmentConfirmation: true, emailEnabled: prefCalls < 3, unavailable: false };
        }),
        resolveConfirmationChannel: jest.fn(async () => 'email'),
      },
      appointmentEmail: {
        _private: {
          loadCustomer: jest.fn(async (id) => ({ id, email: 'holder@example.test' })),
          resolveRecipients: jest.fn(async () => [{ email: 'holder@example.test', holder: true }]),
        },
      },
      emailLib: { activeSuppressionFor: jest.fn(async () => null) },
      contactPrefs: { contactAddressStillAllowed: jest.fn(async () => true) },
      sendgrid: { isConfigured: () => true, sendOne },
      db: ledgerDb,
      raiseAdminAlert: jest.fn(async () => ({})),
    };

    const revoked = await sendMultiHourHoldSms({
      estimate: { id: 'est-holder-revoke', customer_email: 'holder@example.test' },
      customerId: 'cust-holder-revoke',
      firstName: 'Sam',
      serviceLabel: 'Bora-Care Treatment',
      acceptSmsPhone: '',
      contactDeclinesText: jest.fn(async () => false),
      sendCustomerMessage: jest.fn(),
      contactPhoneSmsTrust: jest.fn(),
      logger: makeLogger(),
      deps,
    });
    expect(revoked.sent).toBe(false);
    expect([...ledgerDb.rows.values()][0].status).toBe('blocked');
    expect(deps.raiseAdminAlert).toHaveBeenCalledTimes(1);

    // Also abort if the holder's email address was changed/removed before provider handoff.
    const changedDb = makeEmailLedgerDb();
    let recipientCalls = 0;
    const changedDeps = {
      ...deps,
      reminders: {
        getReminderPrefs: jest.fn(async () => ({ appointmentConfirmation: true, emailEnabled: true, unavailable: false })),
        resolveConfirmationChannel: jest.fn(async () => 'email'),
      },
      appointmentEmail: {
        _private: {
          loadCustomer: jest.fn(async (id) => ({ id, email: 'old-holder@example.test' })),
          resolveRecipients: jest.fn(async () => {
            recipientCalls += 1;
            return recipientCalls < 3
              ? [{ email: 'old-holder@example.test', holder: true }]
              : [{ email: 'new-holder@example.test', holder: true }];
          }),
        },
      },
      db: changedDb,
      raiseAdminAlert: jest.fn(async () => ({})),
    };
    const changedRes = await sendMultiHourHoldSms({
      estimate: { id: 'est-holder-changed', customer_email: 'old-holder@example.test' },
      customerId: 'cust-holder-changed',
      firstName: 'Sam',
      serviceLabel: 'Bora-Care Treatment',
      acceptSmsPhone: '',
      contactDeclinesText: jest.fn(async () => false),
      sendCustomerMessage: jest.fn(),
      contactPhoneSmsTrust: jest.fn(),
      logger: makeLogger(),
      deps: changedDeps,
    });
    expect(changedRes.sent).toBe(false);
    expect([...changedDb.rows.values()][0].status).toBe('blocked');
  });

  test('strips raw SMS error PII on sole-channel throw and links lead hold emails via resolveEmailLinks', async () => {
    const rawErr = Object.assign(new Error('Twilio rejected +19415550199 for secret@example.test'), { code: 'TWILIO_503' });
    const raiseAdminAlert = jest.fn(async () => ({}));
    const thrown = await sendMultiHourHoldSms({
      estimate: { id: 'est-pii-throw' },
      customerId: 'cust-pii-throw',
      firstName: 'Jordan',
      serviceLabel: 'Bora-Care Treatment',
      acceptSmsPhone: '+19415550199',
      contactDeclinesText: jest.fn(async () => false),
      sendCustomerMessage: jest.fn(async () => { throw rawErr; }),
      contactPhoneSmsTrust: jest.fn(async () => 'customer_verified'),
      logger: makeLogger(),
      deps: {
        reminders: {
          getReminderPrefs: jest.fn(async () => ({ appointmentConfirmation: true, emailEnabled: true, unavailable: false })),
          resolveConfirmationChannel: jest.fn(async () => 'sms'),
        },
        raiseAdminAlert,
      },
    }).catch((err) => err);
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown.message).toBe('customer SMS failed: TWILIO_503');
    expect(thrown.message).not.toContain('+19415550199');
    expect(thrown.message).not.toContain('secret@example.test');
    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);

    const ledgerDb = makeEmailLedgerDb();
    const resolveEmailLinks = jest.fn(async () => ({
      estimate_id: '11111111-1111-4111-8111-111111111111',
      lead_id: '22222222-2222-4222-8222-222222222222',
    }));
    const leadRes = await sendMultiHourHoldSms({
      estimate: { id: '11111111-1111-4111-8111-111111111111', customer_email: 'lead@example.test' },
      customerId: null,
      firstName: 'Alex',
      serviceLabel: 'Bora-Care Treatment',
      acceptSmsPhone: '',
      contactDeclinesText: jest.fn(async () => false),
      sendCustomerMessage: jest.fn(),
      contactPhoneSmsTrust: jest.fn(),
      logger: makeLogger(),
      deps: {
        emailLib: { activeSuppressionFor: jest.fn(async () => null) },
        sendgrid: { isConfigured: () => true, sendOne: jest.fn(async () => ({ messageId: 'sg-lead-1' })) },
        loadEstimate: jest.fn(async () => ({ customer_id: null, customer_email: 'lead@example.test' })),
        resolveEmailLinks,
        db: ledgerDb,
        raiseAdminAlert: jest.fn(async () => ({})),
      },
    });
    expect(leadRes.sent).toBe(true);
    expect(resolveEmailLinks).toHaveBeenCalledWith(
      { recipientType: 'lead', recipientId: null, estimateId: '11111111-1111-4111-8111-111111111111' },
      ledgerDb,
    );
    expect([...ledgerDb.rows.values()][0]).toMatchObject({
      estimate_id: '11111111-1111-4111-8111-111111111111',
      lead_id: '22222222-2222-4222-8222-222222222222',
      recipient_type: 'lead',
      recipient_id: null,
    });

    // Uncertain SendGrid timeout (queued) must NOT fall back to SMS for an email-preferring customer.
    const timeoutSms = jest.fn();
    const timeoutAlert = jest.fn(async () => ({}));
    const queuedDb = makeEmailLedgerDb();
    const uncertainEmailDeps = {
      reminders: {
        getReminderPrefs: jest.fn(async () => ({ appointmentConfirmation: true, emailEnabled: true, unavailable: false })),
        resolveConfirmationChannel: jest.fn(async () => 'email'),
      },
      appointmentEmail: {
        _private: {
          loadCustomer: jest.fn(async (id) => ({ id, email: 'emailonly@example.test' })),
          resolveRecipients: jest.fn(async () => [{ email: 'emailonly@example.test', holder: true }]),
        },
      },
      emailLib: { activeSuppressionFor: jest.fn(async () => null) },
      contactPrefs: { contactAddressStillAllowed: jest.fn(async () => true) },
      sendgrid: { isConfigured: () => true, sendOne: jest.fn(async () => { throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }); }) },
      db: queuedDb,
      raiseAdminAlert: timeoutAlert,
    };
    const uncertainEmail = await sendMultiHourHoldSms({
      estimate: { id: 'est-email-uncertain', customer_email: 'emailonly@example.test' },
      customerId: 'cust-email-uncertain',
      firstName: 'Dana',
      serviceLabel: 'Bora-Care Treatment',
      acceptSmsPhone: '+19415550166',
      contactDeclinesText: jest.fn(async () => false),
      sendCustomerMessage: timeoutSms,
      contactPhoneSmsTrust: jest.fn(async () => 'customer_verified'),
      logger: makeLogger(),
      deps: uncertainEmailDeps,
    });
    expect(uncertainEmail.sent).toBe(false);
    expect(uncertainEmail.email).toMatchObject({ sent: false, uncertain: true, skipped: 'email_uncertain' });
    expect(timeoutSms).not.toHaveBeenCalled();
    expect(timeoutAlert).toHaveBeenCalledTimes(1);
    expect(timeoutAlert.mock.calls[0][1].why).toMatch(/could not be confirmed/i);
    expect(timeoutAlert.mock.calls[0][1].action).toMatch(/verify/i);
    expect(timeoutAlert.mock.calls[0][2].metadata.deliveryUncertain).toBe(true);
    const { composeAdminAlert } = require('../services/admin-alert-compose');
    expect(() => composeAdminAlert(timeoutAlert.mock.calls[0][1])).not.toThrow();

    // SMS returning sent=false with deliveryOutcome='uncertain' preserves uncertain alert without throwing.
    const smsUncertainAlert = jest.fn(async () => ({}));
    const smsUncertainRes = await sendMultiHourHoldSms({
      estimate: { id: 'est-sms-uncertain' },
      customerId: 'cust-sms-uncertain',
      firstName: 'Dana',
      serviceLabel: 'Bora-Care Treatment',
      acceptSmsPhone: '+19415550166',
      contactDeclinesText: jest.fn(async () => false),
      sendCustomerMessage: jest.fn(async () => ({ sent: false, blocked: false, deliveryOutcome: 'uncertain' })),
      contactPhoneSmsTrust: jest.fn(async () => 'customer_verified'),
      logger: makeLogger(),
      deps: {
        reminders: {
          getReminderPrefs: jest.fn(async () => ({ appointmentConfirmation: true, emailEnabled: false, unavailable: false })),
          resolveConfirmationChannel: jest.fn(async () => 'sms'),
        },
        raiseAdminAlert: smsUncertainAlert,
      },
    });
    expect(smsUncertainRes.sent).toBe(false);
    expect(smsUncertainRes.sms).toMatchObject({ sent: false, skipped: 'sms_uncertain' });
    expect(smsUncertainAlert).toHaveBeenCalledTimes(1);
    expect(smsUncertainAlert.mock.calls[0][2].metadata.deliveryUncertain).toBe(true);
    expect(() => composeAdminAlert(smsUncertainAlert.mock.calls[0][1])).not.toThrow();

    // Hold email category is excluded from stored-copy bounce/retry replay.
    const { NO_STORED_COPY_REPLAY, staleStoredCopyReason, ESTIMATE_MULTIHOUR_HOLD_CATEGORY } = require('../constants/email-replay-exclusions');
    expect(NO_STORED_COPY_REPLAY.has(ESTIMATE_MULTIHOUR_HOLD_CATEGORY)).toBe(true);
    expect(staleStoredCopyReason([ESTIMATE_MULTIHOUR_HOLD_CATEGORY])).toMatch(/multi-hour/i);

    // Retry while ledger row is still queued stays uncertain and never triggers SMS fallback.
    const retryAfterTimeout = await sendMultiHourHoldSms({
      estimate: { id: 'est-email-uncertain', customer_email: 'emailonly@example.test' },
      customerId: 'cust-email-uncertain',
      firstName: 'Dana',
      serviceLabel: 'Bora-Care Treatment',
      acceptSmsPhone: '+19415550166',
      contactDeclinesText: jest.fn(async () => false),
      sendCustomerMessage: timeoutSms,
      contactPhoneSmsTrust: jest.fn(async () => 'customer_verified'),
      logger: makeLogger(),
      deps: uncertainEmailDeps,
    });
    expect(retryAfterTimeout.email).toMatchObject({ sent: false, uncertain: true, skipped: 'email_uncertain' });
    expect(timeoutSms).not.toHaveBeenCalled();

    // Intervening lead email correction on estimates row aborts customerless send at providerBoundaryCheck.
    let leadChecks = 0;
    const leadChangedDb = makeEmailLedgerDb();
    const leadChangedRes = await sendMultiHourHoldSms({
      estimate: { id: '33333333-3333-4333-8333-333333333333', customer_email: 'old-lead@example.test' },
      customerId: null,
      firstName: 'Alex',
      serviceLabel: 'Bora-Care Treatment',
      acceptSmsPhone: '',
      contactDeclinesText: jest.fn(async () => false),
      sendCustomerMessage: jest.fn(),
      contactPhoneSmsTrust: jest.fn(),
      logger: makeLogger(),
      deps: {
        emailLib: { activeSuppressionFor: jest.fn(async () => null) },
        loadEstimate: jest.fn(async () => {
          leadChecks += 1;
          return { customer_id: null, customer_email: leadChecks < 2 ? 'old-lead@example.test' : 'corrected@example.test' };
        }),
        sendgrid: {
          isConfigured: () => true,
          sendOne: jest.fn(async ({ providerBoundaryCheck }) => {
            if (providerBoundaryCheck) await providerBoundaryCheck();
            return { messageId: 'sg-should-abort' };
          }),
        },
        resolveEmailLinks: jest.fn(async () => ({ estimate_id: '33333333-3333-4333-8333-333333333333', lead_id: null })),
        db: leadChangedDb,
        raiseAdminAlert: jest.fn(async () => ({})),
      },
    });
    expect(leadChangedRes.sent).toBe(false);
    expect([...leadChangedDb.rows.values()][0].status).toBe('blocked');

    // Preference lookup failure raises the unreachable office alert (while explicit opt-out stays quiet).
    const prefsFailAlert = jest.fn(async () => ({}));
    const prefsFailRes = await sendMultiHourHoldSms({
      estimate: { id: 'est-prefs-fail' },
      customerId: 'cust-prefs-fail',
      firstName: 'Dana',
      serviceLabel: 'Bora-Care Treatment',
      acceptSmsPhone: '+19415550166',
      contactDeclinesText: jest.fn(async () => false),
      sendCustomerMessage: jest.fn(),
      contactPhoneSmsTrust: jest.fn(),
      logger: makeLogger(),
      deps: {
        reminders: {
          getReminderPrefs: jest.fn(async () => ({ appointmentConfirmation: true, emailEnabled: true, unavailable: true })),
          resolveConfirmationChannel: jest.fn(async () => 'sms'),
        },
        raiseAdminAlert: prefsFailAlert,
      },
    });
    expect(prefsFailRes).toMatchObject({ sent: false, skipped: 'prefs_unavailable' });
    expect(prefsFailAlert).toHaveBeenCalledTimes(1);

    const optOutAlert = jest.fn(async () => ({}));
    const optOutRes = await sendMultiHourHoldSms({
      estimate: { id: 'est-opt-out' },
      customerId: 'cust-opt-out',
      firstName: 'Dana',
      serviceLabel: 'Bora-Care Treatment',
      acceptSmsPhone: '+19415550166',
      contactDeclinesText: jest.fn(async () => false),
      sendCustomerMessage: jest.fn(),
      contactPhoneSmsTrust: jest.fn(),
      logger: makeLogger(),
      deps: {
        reminders: {
          getReminderPrefs: jest.fn(async () => ({ appointmentConfirmation: false, emailEnabled: true, unavailable: false })),
          resolveConfirmationChannel: jest.fn(async () => 'sms'),
        },
        raiseAdminAlert: optOutAlert,
      },
    });
    expect(optOutRes).toMatchObject({ sent: false, skipped: 'opted_out' });
    expect(optOutAlert).not.toHaveBeenCalled();

    // 72-hour alert retention keeps multihour_visit_booked estimate alerts open.
    const { _test: retentionTest } = require('../services/admin-alert-retention');
    if (retentionTest?.isKeptAcceptedUnbooked) {
      expect(retentionTest.isKeptAcceptedUnbooked({ category: 'estimate' }, { doneWhen: 'multihour_visit_booked' })).toBe(true);
    }

    // Bounced hold SMS recovers via hold email (never generic booking confirmation).
    const { recoverBouncedHoldSms } = require('../services/estimate-multihour-sms');
    const bounceSendOne = jest.fn(async () => ({ messageId: 'sg-bounce-recover' }));
    const bounceEmailDb = makeEmailLedgerDb();
    const bounceDb = jest.fn((table) => {
      if (table === 'estimates') {
        return {
          where: jest.fn(() => ({
            first: jest.fn(async () => ({
              id: '44444444-4444-4444-8444-444444444444', status: 'accepted', customer_id: 'cust-bounce',
              customer_name: 'Jordan Sample', customer_email: 'bounce@example.test', service_interest: 'Bora-Care Treatment', estimate_data: {},
            })),
          })),
        };
      }
      if (table === 'scheduled_services as ss') {
        const q = { leftJoin: () => q, whereNull: () => q, where: () => q, orWhere: () => q, whereRaw: () => q, whereNot: () => q, orWhereNotNull: () => q, whereNotIn: () => q, orWhereNotIn: () => q, first: async () => null };
        return q;
      }
      return bounceEmailDb(table);
    });
    const bouncedRes = await recoverBouncedHoldSms({
      audit: { estimate_id: '44444444-4444-4444-8444-444444444444', metadata: { original_message_type: 'estimate_accepted_multihour_hold' } },
      customerId: 'cust-bounce',
      logger: makeLogger(),
      deps: {
        db: bounceDb,
        reminders: {
          getReminderPrefs: jest.fn(async () => ({ appointmentConfirmation: true, emailEnabled: true, unavailable: false })),
          resolveConfirmationChannel: jest.fn(async () => 'sms'),
        },
        appointmentEmail: {
          _private: {
            loadCustomer: jest.fn(async (id) => ({ id, email: 'bounce@example.test' })),
            resolveRecipients: jest.fn(async () => [{ email: 'bounce@example.test', holder: true }]),
          },
        },
        emailLib: { activeSuppressionFor: jest.fn(async () => null) },
        contactPrefs: { contactAddressStillAllowed: jest.fn(async () => true) },
        resolveEmailLinks: jest.fn(async () => ({ estimate_id: '44444444-4444-4444-8444-444444444444', lead_id: null })),
        sendgrid: { isConfigured: () => true, sendOne: bounceSendOne },
        raiseAdminAlert: jest.fn(async () => ({})),
      },
    });
    expect(bouncedRes.recovered).toBe(true);
    expect(bounceSendOne).toHaveBeenCalledTimes(1);
    expect(bounceSendOne.mock.calls[0][0].text).toContain('our office will call you to lock in your date and time.');
  });

  test('recoverBouncedHoldSms blocks reassigned, archived, or newly booked estimates before and at provider handoff', async () => {
    const { recoverBouncedHoldSms } = require('../services/estimate-multihour-sms');
    const makeRecoveryDb = (getEst, getVisit = () => null) => {
      const emailDb = makeEmailLedgerDb();
      const db = jest.fn((table) => {
        if (table === 'estimates') {
          return { where: jest.fn(() => ({ first: jest.fn(async () => getEst()) })) };
        }
        if (table === 'scheduled_services as ss') {
          const q = { leftJoin: () => q, whereNull: () => q, where: () => q, orWhere: () => q, whereRaw: () => q, whereNot: () => q, orWhereNotNull: () => q, whereNotIn: () => q, orWhereNotIn: () => q, first: async () => getVisit() };
          return q;
        }
        return emailDb(table);
      });
      db.rows = emailDb.rows;
      return db;
    };
    const commonDeps = (db, sendOne, raiseAdminAlert) => ({
      db,
      reminders: {
        getReminderPrefs: jest.fn(async () => ({ appointmentConfirmation: true, emailEnabled: true, unavailable: false })),
        resolveConfirmationChannel: jest.fn(async () => 'sms'),
      },
      appointmentEmail: {
        _private: {
          loadCustomer: jest.fn(async (id) => ({ id, email: 'former@example.test' })),
          resolveRecipients: jest.fn(async () => [{ email: 'former@example.test', holder: true }]),
        },
      },
      emailLib: { activeSuppressionFor: jest.fn(async () => null) },
      contactPrefs: { contactAddressStillAllowed: jest.fn(async () => true) },
      resolveEmailLinks: jest.fn(async () => ({ estimate_id: '55555555-5555-4555-8555-555555555555', lead_id: null })),
      sendgrid: { isConfigured: () => true, sendOne },
      raiseAdminAlert,
    });

    // 1. Estimate reassigned to a different customer before bounce recovery starts.
    const sendMismatch = jest.fn();
    const alertMismatch = jest.fn();
    const resMismatch = await recoverBouncedHoldSms({
      audit: { estimate_id: '55555555-5555-4555-8555-555555555555', customer_id: 'cust-former', metadata: { original_message_type: 'estimate_accepted_multihour_hold' } },
      customerId: 'cust-former',
      logger: makeLogger(),
      deps: commonDeps(makeRecoveryDb(() => ({
        id: '55555555-5555-4555-8555-555555555555', status: 'accepted', archived_at: null, customer_id: 'cust-new-owner',
        customer_name: 'New Owner', customer_email: 'new@example.test', service_interest: 'Bora-Care Treatment', estimate_data: {},
      })), sendMismatch, alertMismatch),
    });
    expect(resMismatch).toEqual({ recovered: false, skipped: 'owner_mismatch' });
    expect(sendMismatch).not.toHaveBeenCalled();
    expect(alertMismatch).not.toHaveBeenCalled();

    // 2. Archived estimate must not send stale scheduling recovery notice.
    const sendArchived = jest.fn();
    const alertArchived = jest.fn();
    const resArchived = await recoverBouncedHoldSms({
      audit: { estimate_id: '55555555-5555-4555-8555-555555555555', customer_id: 'cust-former', metadata: { original_message_type: 'estimate_accepted_multihour_hold' } },
      customerId: 'cust-former',
      logger: makeLogger(),
      deps: commonDeps(makeRecoveryDb(() => ({
        id: '55555555-5555-4555-8555-555555555555', status: 'accepted', archived_at: '2026-12-08T15:00:00Z', customer_id: 'cust-former',
        customer_name: 'Former Owner', customer_email: 'former@example.test', service_interest: 'Bora-Care Treatment', estimate_data: {},
      })), sendArchived, alertArchived),
    });
    expect(resArchived).toEqual({ recovered: false, skipped: 'estimate_not_accepted' });
    expect(sendArchived).not.toHaveBeenCalled();
    expect(alertArchived).not.toHaveBeenCalled();

    // 3. Intervening booking right before SendGrid handoff aborts via providerBoundaryCheck and skips alert.
    let bookedNow = false;
    const raceDb = makeRecoveryDb(() => ({
      id: '55555555-5555-4555-8555-555555555555', status: 'accepted', archived_at: null, customer_id: 'cust-former',
      customer_name: 'Former Owner', customer_email: 'former@example.test', service_interest: 'Bora-Care Treatment', estimate_data: {},
    }), () => (bookedNow ? { id: 'svc-booked-now' } : null));
    const sendRace = jest.fn(async ({ providerBoundaryCheck }) => {
      bookedNow = true;
      await providerBoundaryCheck();
      return { messageId: 'should-not-send' };
    });
    const alertRace = jest.fn();
    const resRace = await recoverBouncedHoldSms({
      audit: { estimate_id: '55555555-5555-4555-8555-555555555555', customer_id: 'cust-former', metadata: { original_message_type: 'estimate_accepted_multihour_hold' } },
      customerId: 'cust-former',
      logger: makeLogger(),
      deps: commonDeps(raceDb, sendRace, alertRace),
    });
    expect(sendRace).toHaveBeenCalledTimes(1);
    expect(resRace.recovered).toBe(false);
    expect(alertRace).not.toHaveBeenCalled();
    expect([...raceDb.rows.values()][0].status).toBe('blocked');
  });

  test('handleUndeliveredSms routes customerless lead hold bounces to recoverBouncedHoldSms', async () => {
    const recoverSpy = jest.fn(async () => ({ recovered: true }));
    await jest.isolateModulesAsync(async () => {
      const fakeAudit = {
        channel: 'sms',
        customer_id: null,
        estimate_id: '66666666-6666-4666-8666-666666666666',
        metadata: { original_message_type: 'estimate_accepted_multihour_hold' },
      };
      jest.doMock('../models/db', () => jest.fn((table) => {
        if (table === 'messaging_audit_log') {
          return { where: () => ({ orderBy: () => ({ first: async () => fakeAudit }) }) };
        }
        throw new Error(`Unexpected DB lookup on ${table}`);
      }));
      jest.doMock('../services/estimate-multihour-sms', () => ({ recoverBouncedHoldSms: recoverSpy }));
      const reminders = require('../services/appointment-reminders');
      await reminders.handleUndeliveredSms({ sid: 'SM-lead-bounce', status: 'undelivered', errorCode: '30006', to: '+19415550199' });
    });
    expect(recoverSpy).toHaveBeenCalledTimes(1);
    expect(recoverSpy.mock.calls[0][0]).toMatchObject({
      customerId: null,
      audit: { estimate_id: '66666666-6666-4666-8666-666666666666' },
    });
  });
});
