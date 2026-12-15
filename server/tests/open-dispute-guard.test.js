'use strict';

jest.mock('../services/collections/collection-hold', () => ({
  customerHasActiveCollectionHold: jest.fn(),
}));

const { customerHasActiveCollectionHold } = require('../services/collections/collection-hold');
const { hasOpenCustomerDispute } = require('../services/open-dispute-guard');

function makeMockDb({ disputedPayment = null, prepaySuspended = null, throwErr = null } = {}) {
  return jest.fn((table) => {
    const chain = {
      where: () => chain,
      whereNotNull: () => chain,
      first: async () => {
        if (throwErr) throw throwErr;
        if (table === 'payments') return disputedPayment;
        if (table === 'annual_prepay_terms') return prepaySuspended;
        return null;
      },
    };
    return chain;
  });
}

describe('open-dispute-guard (AI kill-switch)', () => {
  beforeEach(() => jest.clearAllMocks());

  test('returns open: false when no disputed payment, dispute hold, or prepay dispute suspension exists', async () => {
    customerHasActiveCollectionHold.mockResolvedValue(false);
    const res = await hasOpenCustomerDispute('cust-clean', makeMockDb());
    expect(res).toEqual({ open: false, reasons: [] });
  });

  test('blocks when payments.status = disputed, collection dispute hold, or annual_prepay_terms.dispute_suspended_at is set', async () => {
    customerHasActiveCollectionHold.mockResolvedValue(false);
    const fromPayment = await hasOpenCustomerDispute('cust-1', makeMockDb({ disputedPayment: { id: 'p-1' } }));
    expect(fromPayment).toEqual({ open: true, reasons: ['disputed_payment'] });

    customerHasActiveCollectionHold.mockResolvedValue(true);
    const fromHold = await hasOpenCustomerDispute('cust-2', makeMockDb());
    expect(fromHold).toEqual({ open: true, reasons: ['collection_dispute_hold'] });

    customerHasActiveCollectionHold.mockResolvedValue(false);
    const fromPrepay = await hasOpenCustomerDispute('cust-3', makeMockDb({ prepaySuspended: { id: 't-1' } }));
    expect(fromPrepay).toEqual({ open: true, reasons: ['annual_prepay_dispute_suspended'] });
  });

  test('fails closed on missing customerId or DB lookup failure', async () => {
    expect(await hasOpenCustomerDispute(null, makeMockDb())).toEqual({ open: true, reasons: ['missing_customer_id'] });
    customerHasActiveCollectionHold.mockResolvedValue(false);
    expect(await hasOpenCustomerDispute('cust-err', makeMockDb({ throwErr: new Error('db timeout') }))).toEqual({
      open: true,
      reasons: ['lookup_failed'],
    });
  });
});
