'use strict';

// Exercises sendPartnerHeadsUp through the REAL sendCustomerMessage pipeline
// (with only the Twilio provider and leaf validators mocked) to prove
// admin_referral_partner_headsup is permitted for locked SMS handoff and
// never returns UNSUPPORTED_SMS_HANDOFF.

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/street-level-hold', () => ({
  ...jest.requireActual('../services/street-level-hold'),
  isStreetLevelHoldVisit: jest.fn(async () => false),
}));
jest.mock('../services/collections/collection-hold', () => ({
  ...jest.requireActual('../services/collections/collection-hold'),
  messagingHeldByCollectionHold: jest.fn(async () => ({ held: false })),
}));
jest.mock('../services/messaging/validators/consent', () => ({
  loadContactState: jest.fn(async () => ({})),
  checkConsentForPurpose: jest.fn(() => ({ ok: true })),
}));
jest.mock('../services/messaging/validators/suppression', () => ({
  loadSuppressionState: jest.fn(async (_input, state) => ({ ...state, suppressionLoaded: true })),
  checkSuppression: jest.fn(() => ({ ok: true })),
}));
jest.mock('../services/messaging/validators/line-type', () => ({
  checkLineType: jest.fn(() => ({ ok: true })),
}));
jest.mock('../services/messaging/validators/send-window', () => ({
  checkSendWindow: jest.fn(() => ({ ok: true })),
}));
jest.mock('../services/messaging/validators/identity', () => ({
  validateRequiredIds: jest.fn(() => ({ ok: true })),
  validateIdentityTrust: jest.fn(() => ({ ok: true })),
  resolveTrustLevel: jest.fn(() => 'phone_provided_unverified'),
}));
jest.mock('../services/messaging/validators/voice', () => ({
  validateNoCustomerEmoji: jest.fn(() => ({ ok: true })),
}));
jest.mock('../services/messaging/compliance-contact-checks', () => ({
  checkContactCompliance: jest.fn(() => ({ ok: true })),
}));
jest.mock('../services/messaging/audit', () => ({
  persistAudit: jest.fn(async () => ({ id: 'audit-1' })),
}));
jest.mock('../services/messaging/providers/twilio-sms', () => ({
  sendViaTwilio: jest.fn(async (input, opts) => {
    if (opts?.withSmsHandoff) {
      const verdict = await opts.withSmsHandoff(async () => ({ ok: true }));
      if (verdict && verdict.ok === false) {
        return { sent: false, blocked: true, deliveryOutcome: 'not_sent', code: verdict.code, error: verdict.reason };
      }
    }
    return { sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM-partner-real-1' };
  }),
  mapPurposeToMessageType: jest.fn(() => 'partner_referral_notice'),
}));
jest.mock('../services/disclaimed-number-holds', () => ({
  disclaimedNumberBlocksSend: jest.fn(async () => false),
}));
jest.mock('../services/estimate-annual-guard', () => ({
  ...jest.requireActual('../services/estimate-annual-guard'),
  annualHandoffGuard: jest.fn(() => async () => ({ blocked: false, reason: null, estimateId: null })),
}));

const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { sendViaTwilio } = require('../services/messaging/providers/twilio-sms');
const { sendPartnerHeadsUp } = require('../services/referral-partners');

describe('sendPartnerHeadsUp through real sendCustomerMessage', () => {
  const prevGate = process.env.GATE_PARTNER_REFERRAL_TEXTS;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GATE_PARTNER_REFERRAL_TEXTS = 'true';
  });

  afterEach(() => {
    if (prevGate === undefined) delete process.env.GATE_PARTNER_REFERRAL_TEXTS;
    else process.env.GATE_PARTNER_REFERRAL_TEXTS = prevGate;
  });

  test('passes sendCustomerMessage locked SMS handoff allowlist and reaches provider with zero customer PII', async () => {
    const partnerRow = {
      id: 17,
      business_name: 'Suncoast Mowing Test',
      contact_name: 'Alex',
      trade: 'Lawn Mowing',
      phone: '(941) 555-0142',
      phone_e164: '+19415550142',
      active: true,
      notify_sms_enabled: true,
    };
    let lockedForUpdate = false;
    const notifications = [];
    const fakeDb = (table) => {
      if (table === 'referral_partner_notifications') {
        return {
          where: () => ({
            forUpdate: () => ({ first: async () => notifications[0] || null }),
            update: async (patch) => { if (notifications[0]) Object.assign(notifications[0], patch); return 1; },
          }),
          insert: (row) => {
            const stored = { id: 99, ...row };
            notifications.push(stored);
            return { returning: async () => [stored] };
          },
        };
      }
      return {
        where: () => ({
          forUpdate: () => {
            lockedForUpdate = true;
            return { first: async () => partnerRow };
          },
          first: async () => partnerRow,
        }),
      };
    };
    fakeDb.transaction = async (fn) => fn(fakeDb);
    const lockSmsPhone = jest.fn(async () => {});

    const res = await sendPartnerHeadsUp(
      { partnerId: 17, idempotencyKey: 'ref-real-handoff-1', adminUserId: 'admin-1' },
      { db: fakeDb, sendCustomerMessage, lockSmsPhone },
    );

    expect(res).toEqual({
      ok: true,
      sent: true,
      partnerId: 17,
      body: expect.any(String),
      providerMessageId: 'SM-partner-real-1',
    });
    expect(notifications[0]).toMatchObject({ status: 'sent', provider_message_id: 'SM-partner-real-1' });
    expect(lockedForUpdate).toBe(true);
    expect(lockSmsPhone).toHaveBeenCalledWith(fakeDb, '+19415550142');
    expect(sendViaTwilio).toHaveBeenCalledTimes(1);
    const sentInput = sendViaTwilio.mock.calls[0][0];
    expect(sentInput.metadata).toMatchObject({ adminUserId: 'admin-1', original_message_type: 'partner_referral_notice' });
    const sentBody = sentInput.body;
    expect(sentBody).toContain('Waves just shared your lawn mowing contact info');
    expect(sentBody.length).toBeLessThanOrEqual(160);
  });
});
