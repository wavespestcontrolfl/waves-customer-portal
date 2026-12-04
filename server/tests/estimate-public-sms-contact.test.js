'use strict';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const TWILIO_NUMBERS = require('../config/twilio-numbers');
const {
  resolveEstimateContactPhone,
  estimateReferenceCode,
} = require('../services/estimate-contact-phone');

function mockDb({ byEstimate = null, byCustomer = null, customer = null } = {}) {
  let smsCall = 0;
  return jest.fn((table) => {
    const q = {
      where: () => q,
      whereNot: () => q,
      whereIn: () => q,
      whereRaw: () => q,
      orderBy: () => q,
      first: async () => {
        if (table === 'sms_log') {
          smsCall += 1;
          return smsCall === 1 ? byEstimate : byCustomer;
        }
        if (table === 'customers') return customer;
        return null;
      },
    };
    return q;
  });
}

describe('estimateReferenceCode', () => {
  test('builds a short non-secret EST- code from estimate.id and never echoes the token', () => {
    const code = estimateReferenceCode('a1b2c3d4-e5f6-4789-abcd-ef0123456789');
    expect(code).toBe('EST-A1B2C3D4');
    expect(estimateReferenceCode('')).toBe('');
  });
});

describe('resolveEstimateContactPhone', () => {
  test('returns the exact office line that sent the estimate SMS', async () => {
    const sarasota = TWILIO_NUMBERS.locations.sarasota.number;
    const out = await resolveEstimateContactPhone(
      { id: 'est-1', customer_id: 'cust-1' },
      { database: mockDb({ byEstimate: { from_phone: sarasota } }) },
    );
    expect(out).toEqual({ smsPhone: sarasota, smsPhoneDisplay: '(941) 297-2606' });
  });

  test('ignores non-office/spoke/website-only lines and falls back cleanly to main line', async () => {
    const out = await resolveEstimateContactPhone(
      { id: 'est-2', customer_id: null },
      { database: mockDb({ byEstimate: { from_phone: '+19412542617' } }) },
    );
    expect(out).toEqual({
      smsPhone: TWILIO_NUMBERS.mainLine.number,
      smsPhoneDisplay: '(941) 297-5749',
    });
  });

  test('falls back to customer recent estimate SMS line when metadata lookup misses', async () => {
    const venice = TWILIO_NUMBERS.locations.venice.number;
    const out = await resolveEstimateContactPhone(
      { id: 'est-3', customer_id: 'cust-3' },
      { database: mockDb({ byEstimate: null, byCustomer: { from_phone: venice } }) },
    );
    expect(out).toEqual({ smsPhone: venice, smsPhoneDisplay: '(941) 297-3337' });
  });
});
