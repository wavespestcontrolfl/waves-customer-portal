/**
 * POST /admin/referrals/enroll and /submit: a refusal the office can act on
 * answers with its own status and plain words, never a bare 500, and a
 * database failure is never dressed up as a refusal. POST /:id/convert: a
 * box the office left blank is not handed to the engine. The engine itself
 * is mocked: its rules run against Postgres in the referral-engine suites.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

jest.mock('../models/db', () => jest.fn(() => { throw new Error('no query expected'); }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/referral-engine', () => ({ resolvePromoter: jest.fn(), submitReferral: jest.fn(), convertReferral: jest.fn() }));
jest.mock('../middleware/admin-auth', () => {
  const actual = jest.requireActual('../middleware/admin-auth');
  return {
    ...actual,
    adminAuthenticate: (req, _res, next) => {
      req.techRole = 'admin';
      req.technicianId = '11111111-1111-4111-8111-111111111111';
      return next();
    },
  };
});

const express = require('express');
const engine = require('../services/referral-engine');
const { promoterPhoneInUseError } = require('../services/referral-errors');
const router = require('../routes/admin-referrals-v2');

const PROMOTER = '44444444-4444-4444-8444-444444444444';
const FRIEND = { promoterId: PROMOTER, name: 'Pat Friend', phone: '941-555-0142' };

async function post(path, body) {
  const app = express();
  app.use(express.json());
  app.use('/admin/referrals', router);
  // The app's own handler: an error nobody claimed is a 500 with no detail.
  app.use((err, _req, res, _next) => res.status(500).json({ error: 'Internal server error' }));
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/admin/referrals${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise((r) => server.close(r));
  }
}

beforeEach(() => jest.clearAllMocks());

describe('POST /admin/referrals/enroll', () => {
  test("a phone held by another account's enrollment is a 409 in staff words, without the number", async () => {
    const collision = promoterPhoneInUseError();
    collision.detail = 'Key (customer_phone)=(+19415550142) already exists.';
    engine.resolvePromoter.mockRejectedValue(collision);
    const { status, body } = await post('/enroll', { customerId: 'c1' });
    expect(status).toBe(409);
    expect(body.code).toBe('referral_phone_in_use');
    expect(body.error).toMatch(/already enrolled under another account/);
    expect(JSON.stringify(body)).not.toMatch(/5550142|duplicate key/);
  });

  test('an unknown customer is a 404', async () => {
    engine.resolvePromoter.mockRejectedValue(new Error('Customer not found'));
    expect(await post('/enroll', { customerId: 'c1' })).toEqual({ status: 404, body: { error: 'Customer not found' } });
  });

  test('a database failure stays a 500 with no detail', async () => {
    engine.resolvePromoter.mockRejectedValue(new Error('relation "referral_promoters" already exists'));
    expect(await post('/enroll', { customerId: 'c1' })).toEqual({ status: 500, body: { error: 'Internal server error' } });
  });

  test('enrolls through the engine', async () => {
    engine.resolvePromoter.mockResolvedValue({ promoter: { id: PROMOTER }, alreadyEnrolled: true });
    expect(await post('/enroll', { customerId: 'c1' })).toEqual({ status: 200, body: { promoter: { id: PROMOTER }, alreadyEnrolled: true } });
    expect(engine.resolvePromoter).toHaveBeenCalledWith('c1');
  });
});

describe('POST /admin/referrals/submit', () => {
  test.each([
    ['Enter a valid phone number', 400, 'Enter a valid phone number'],
    ['Name is required', 400, 'Name is required'],
    ['Name and phone are required', 400, 'Name and phone are required'],
    ['Monthly referral limit reached (20)', 400, 'Monthly referral limit reached (20)'],
    ['This person is already a Waves customer', 400, 'This person is already a Waves customer'],
    ['You have already referred this phone number', 400, 'This customer already referred this phone number.'],
    ['Cannot refer yourself', 400, "That phone or email is the referring customer's own."],
    ['Promoter not found', 404, 'Promoter not found'],
  ])('the engine refusal "%s" answers %i in staff words', async (thrown, status, words) => {
    engine.submitReferral.mockRejectedValue(new Error(thrown));
    expect(await post('/submit', FRIEND)).toEqual({ status, body: { error: words } });
  });

  test("the referrer's phone held by another account's enrollment is a 409", async () => {
    engine.resolvePromoter.mockRejectedValue(promoterPhoneInUseError());
    const { status, body } = await post('/submit', { customerId: 'c1', name: 'Pat Friend', phone: '941-555-0142' });
    expect(status).toBe(409);
    expect(body.code).toBe('referral_phone_in_use');
    expect(engine.submitReferral).not.toHaveBeenCalled();
  });

  test('a database failure is never shown as a refusal, even when its text holds a refusal word', async () => {
    engine.submitReferral.mockRejectedValue(new Error('prepared statement "limit_check" already exists'));
    expect(await post('/submit', FRIEND)).toEqual({ status: 500, body: { error: 'Internal server error' } });
  });

  test('a saved referral passes through with whether its invite text went out', async () => {
    engine.submitReferral.mockResolvedValue({ id: 'r1', status: 'sms_failed', sms_sent: false });
    expect(await post('/submit', FRIEND)).toEqual({ status: 200, body: { referral: { id: 'r1', status: 'sms_failed', sms_sent: false } } });
    expect(engine.submitReferral).toHaveBeenCalledWith(PROMOTER, expect.objectContaining({ name: 'Pat Friend', phone: '941-555-0142', source: 'admin' }));
  });
});

describe('POST /admin/referrals/:id/convert', () => {
  const REFERRAL = '55555555-5555-4555-8555-555555555555';
  const CONVERTED = { referralId: REFERRAL, rewardCents: 2500, rewardDollars: 25, requiresServiceCompletion: true };

  // The engine writes every value it is handed onto the friend's lead, and writes "" as empty.
  test('a blank box is not handed on, so the values already on the lead stay', async () => {
    engine.convertReferral.mockResolvedValue(CONVERTED);
    expect(await post(`/${REFERRAL}/convert`, { customerId: '', tier: '', monthlyValue: '' })).toEqual({ status: 200, body: CONVERTED });
    const [id, given] = engine.convertReferral.mock.calls[0];
    expect(id).toBe(REFERRAL);
    expect(given).toEqual({ customerId: undefined, tier: undefined, monthlyValue: undefined });
  });

  test('filled boxes are handed on as typed', async () => {
    engine.convertReferral.mockResolvedValue(CONVERTED);
    await post(`/${REFERRAL}/convert`, { customerId: 'c1', tier: 'Gold', monthlyValue: '59' });
    expect(engine.convertReferral).toHaveBeenCalledWith(REFERRAL, { customerId: 'c1', tier: 'Gold', monthlyValue: '59' });
  });
});
