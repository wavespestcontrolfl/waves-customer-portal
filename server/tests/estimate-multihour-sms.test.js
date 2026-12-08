'use strict';

// Guard tests for >2h multi-hour office-scheduled estimate acceptance SMS
// (owner ruling 2026-12-07 "ok do your picks").
// Guarantees held multi-hour jobs send the owner-approved office-call SMS and
// NEVER fall through to appointment_confirmation ("booked for your selected date").

const AppointmentReminders = require('../services/appointment-reminders');
const {
  shouldSendMultiHourHoldSms,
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
  const makePrefsDeps = (channel = 'sms', { confirmationOn = true, recipients = ['taylor@example.test'], suppressed = null, sendOne = jest.fn(async () => ({})), notifyAdmin = jest.fn(async () => ({})) } = {}) => ({
    reminders: {
      getReminderPrefs: jest.fn(async () => ({ appointmentConfirmation: confirmationOn, unavailable: false })),
      resolveConfirmationChannel: jest.fn(async () => channel),
    },
    appointmentEmail: {
      _private: {
        loadCustomer: jest.fn(async (id) => ({ id, email: recipients[0] || null })),
        resolveRecipients: jest.fn(async () => recipients),
      },
    },
    emailLib: { activeSuppressionFor: jest.fn(async () => suppressed) },
    contactPrefs: { contactAddressStillAllowed: jest.fn(async () => true) },
    sendgrid: { isConfigured: () => true, sendOne },
    notifyAdmin,
  });

  test('AppointmentReminders exports resolveConfirmationChannel as a production function', () => {
    expect(typeof AppointmentReminders.resolveConfirmationChannel).toBe('function');
  });

  test('sends approved hold SMS via sendCustomerMessage with estimate_accept_onetime_booking entryPoint', async () => {
    const sendCustomerMessage = jest.fn(async () => ({ sent: true, blocked: false }));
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
    const emptyDb = () => ({ where: () => ({ first: async () => null }) });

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
    const fallbackSms = jest.fn(async () => ({ sent: true }));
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

  test('uses estimate_token_verified trust and transactional consent for customerless leads', async () => {
    const sendCustomerMessage = jest.fn(async () => ({ sent: true }));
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
    expect(call.identityTrustLevel).toBe('estimate_token_verified');
    expect(call.consentBasis).toMatchObject({ status: 'transactional_allowed', source: 'estimate_token_acceptance' });
  });

  test('throws when sendCustomerMessage blocks or fails', async () => {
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
      deps: makePrefsDeps('sms'),
    })).rejects.toThrow(/customer SMS blocked: OPTED_OUT/);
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
});
