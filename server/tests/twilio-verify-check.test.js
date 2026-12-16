/**
 * Twilio Verify send/check error semantics (Sentry NODE-EXPRESS-11, NODE-EXPRESS-3X).
 *
 * Twilio Verify throws 20404 when a verification is expired (10-min TTL),
 * already consumed, or never sent, 60202 when max check attempts are reached,
 * and 60203 when max send attempts are reached on a single number. These are
 * caller/rate-limit outcomes and must return { success: false } instead of
 * throwing as infrastructure failures. Genuine infrastructure failures must
 * still throw.
 */

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../routes/admin-sms-templates', () => ({}));
jest.mock('../services/short-url', () => ({ shortenOrPassthrough: jest.fn(async (u) => u) }));

const mockVerifications = { create: jest.fn() };
const mockVerificationChecks = { create: jest.fn() };
jest.mock('twilio', () => jest.fn(() => ({
  verify: {
    v2: {
      services: jest.fn(() => ({
        verifications: mockVerifications,
        verificationChecks: mockVerificationChecks,
      })),
    },
  },
})));

jest.mock('../config', () => ({
  twilio: {
    accountSid: 'AC_test',
    authToken: 'auth_test',
    verifyServiceSid: 'VA_test',
    phoneNumber: '+15550000000',
  },
}));

const TwilioService = require('../services/twilio');

function twilioError(props) {
  return Object.assign(new Error(props.message || 'twilio error'), props);
}

describe('checkVerificationCode', () => {
  beforeEach(() => {
    mockVerificationChecks.create.mockReset();
  });

  test('approved check returns success', async () => {
    mockVerificationChecks.create.mockResolvedValueOnce({ status: 'approved' });
    const result = await TwilioService.checkVerificationCode('+19415551234', '123456');
    expect(result).toEqual({ success: true, status: 'approved' });
  });

  test('wrong code (pending status) returns success:false without throwing', async () => {
    mockVerificationChecks.create.mockResolvedValueOnce({ status: 'pending' });
    const result = await TwilioService.checkVerificationCode('+19415551234', '000000');
    expect(result).toEqual({ success: false, status: 'pending' });
  });

  test('expired/consumed verification (20404) returns success:false, not a throw', async () => {
    mockVerificationChecks.create.mockRejectedValueOnce(
      twilioError({ code: 20404, status: 404, message: 'The requested resource was not found' }),
    );
    const result = await TwilioService.checkVerificationCode('+19415551234', '123456');
    expect(result).toEqual({ success: false, status: 'expired_or_not_found' });
  });

  test('HTTP 404 without a Twilio error code is NOT suppressed — still throws', async () => {
    // Only Twilio's coded 20404 is a wrong-code outcome; a bare 404 is not a
    // RestException and must reach the error handler as an infra failure.
    mockVerificationChecks.create.mockRejectedValueOnce(twilioError({ status: 404 }));
    await expect(TwilioService.checkVerificationCode('+19415551234', '123456'))
      .rejects.toThrow('Verification check failed');
  });

  test('max check attempts (60202) returns success:false, not a throw', async () => {
    mockVerificationChecks.create.mockRejectedValueOnce(
      twilioError({ code: 60202, status: 429, message: 'Max check attempts reached' }),
    );
    const result = await TwilioService.checkVerificationCode('+19415551234', '123456');
    expect(result).toEqual({ success: false, status: 'max_attempts_reached' });
  });

  test('genuine infrastructure failures still throw the generic error', async () => {
    mockVerificationChecks.create.mockRejectedValueOnce(
      twilioError({ code: 20003, status: 401, message: 'Authentication error' }),
    );
    await expect(TwilioService.checkVerificationCode('+19415551234', '123456'))
      .rejects.toThrow('Verification check failed');
  });
});

describe('sendVerificationCode', () => {
  beforeEach(() => {
    mockVerifications.create.mockReset();
  });

  test('sent verification returns success and status', async () => {
    mockVerifications.create.mockResolvedValueOnce({ status: 'pending' });
    const result = await TwilioService.sendVerificationCode('+19415551234');
    expect(result).toEqual({ success: true, status: 'pending' });
  });

  test('max send attempts (60203) returns success:false instead of throwing to Sentry', async () => {
    mockVerifications.create.mockRejectedValueOnce(
      twilioError({ code: 60203, status: 429, message: 'Max send attempts reached' }),
    );
    const result = await TwilioService.sendVerificationCode('+19415551234');
    expect(result).toEqual({ success: false, status: 'max_send_attempts_reached' });
  });

  test('bare HTTP 429 without Twilio error code 60203 still throws', async () => {
    mockVerifications.create.mockRejectedValueOnce(twilioError({ status: 429 }));
    await expect(TwilioService.sendVerificationCode('+19415551234'))
      .rejects.toThrow('Failed to send verification code');
  });

  test('genuine Verify infrastructure failures still throw', async () => {
    mockVerifications.create.mockRejectedValueOnce(
      twilioError({ code: 20003, status: 401, message: 'Authentication error' }),
    );
    await expect(TwilioService.sendVerificationCode('+19415551234'))
      .rejects.toThrow('Failed to send verification code');
  });
});
