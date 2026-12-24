const { serviceRecordSuppressesCustomerArtifacts } = require('../services/visit-history/history-filter');

describe('customer-visible visit history', () => {
  test('a record whose report was held back is not history the customer sees', () => {
    expect(serviceRecordSuppressesCustomerArtifacts({
      structured_notes: JSON.stringify({ typedReportDelivery: 'disabled' }),
    })).toBe(true);
    expect(serviceRecordSuppressesCustomerArtifacts({
      structured_notes: { typedReportDelivery: 'internal_only' },
    })).toBe(true);
    expect(serviceRecordSuppressesCustomerArtifacts({
      structured_notes: { typedReportDelivery: 'auto_send' },
    })).toBe(false);
    expect(serviceRecordSuppressesCustomerArtifacts({ structured_notes: '{}' })).toBe(false);
  });
});
