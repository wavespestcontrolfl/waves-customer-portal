// The customer record says how a customer pays. That answer must be
// billing-lane.js's own, because that module decides what gets charged.
const { buildCustomer360Payload } = require('../services/customers/serialize-customer-360');

const deps = {
  etDateString: () => '2026-12-19',
  invoiceAmountDue: () => 0,
  dateOnlyForApi: (value) => value,
  AwayWatch: { awayWatchOpenFor: () => false, awayWatchFieldsFor: (_customer, prefs) => prefs },
  scheduleLinesFromEstimate: () => [],
  indexServicesForSchedule: () => ({}),
  documentRequiresSignature: () => false,
  mapAnnualPrepayTerm: (term) => term,
  cancelFlowV2Enabled: () => false,
};
const sources = {
  accountProperties: [], addressNeighborRows: [], tags: [], estimates: [], nutrientLedgerRows: [],
  balanceSummary: {}, visitStatsRow: {}, nutrientLedgerSummary: {},
};
const billingLane = (c) => buildCustomer360Payload({ c, currentYear: 2026, sources, deps }).customer.billingLane;

describe('how a customer pays, on the customer record', () => {
  test('a plan with a monthly rate is a monthly membership', () => {
    expect(billingLane({ waveguard_tier: 'Gold', monthly_rate: '50.00' })).toBe('monthly_membership');
  });

  test('a One-Time customer pays per visit, even with a monthly rate on file', () => {
    expect(billingLane({ waveguard_tier: 'One-Time', monthly_rate: '50.00' })).toBe('per_visit');
  });

  test('a saved choice wins over the plan', () => {
    expect(billingLane({ billing_mode: 'one_time', waveguard_tier: 'Gold', monthly_rate: '50.00' })).toBe('one_time');
  });
});
