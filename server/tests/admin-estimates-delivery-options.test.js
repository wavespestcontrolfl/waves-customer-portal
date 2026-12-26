const {
  estimateDataHasQuoteRequirement,
  estimateDataHasUnresolvedManagerApproval,
  normalizeEstimateDethatchingManagerApproval,
  validateEstimateDeliveryOptions,
} = require('../services/estimate-delivery-options');
const { generateEstimate } = require('../services/pricing-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');

describe('admin estimate delivery option validation', () => {
  test('rejects one-time option when estimate has no one-time total', () => {
    expect(validateEstimateDeliveryOptions({
      showOneTimeOption: true,
      billByInvoice: false,
      onetimeTotal: 0,
      monthlyTotal: 89,
      annualTotal: 1068,
    })).toMatch(/one-time total/i);
  });

  test('allows one-time option when estimate has a one-time total', () => {
    expect(validateEstimateDeliveryOptions({
      showOneTimeOption: true,
      billByInvoice: false,
      onetimeTotal: 250,
      monthlyTotal: 89,
      annualTotal: 1068,
    })).toBeNull();
  });

  test('rejects one-time option for mixed recurring service estimates', () => {
    expect(validateEstimateDeliveryOptions({
      showOneTimeOption: true,
      billByInvoice: false,
      onetimeTotal: 250,
      monthlyTotal: 169,
      annualTotal: 2028,
      estimateData: {
        result: {
          recurring: {
            services: [
              { name: 'Pest Control', mo: 89 },
              { name: 'Lawn Care', mo: 80 },
            ],
          },
        },
      },
    })).toMatch(/pest-only/i);
  });

  test('allows one-time option for pest-only recurring estimates', () => {
    expect(validateEstimateDeliveryOptions({
      showOneTimeOption: true,
      billByInvoice: false,
      onetimeTotal: 250,
      monthlyTotal: 89,
      annualTotal: 1068,
      estimateData: {
        result: {
          recurring: {
            services: [{ name: 'Quarterly Pest Control', mo: 89 }],
          },
          oneTime: {
            total: 250,
            items: [{ service: 'one_time_pest', name: 'One-Time Pest', price: 250 }],
          },
        },
      },
    })).toBeNull();
  });

  test('allows one-time option from recurring pest pricing without a saved one-time total', () => {
    expect(validateEstimateDeliveryOptions({
      showOneTimeOption: true,
      billByInvoice: false,
      onetimeTotal: 0,
      monthlyTotal: 30.67,
      annualTotal: 368.04,
      estimateData: {
        result: {
          results: {
            pestTiers: [{ label: 'Quarterly', mo: 30.67, ann: 368.04, pa: 92, apps: 4 }],
          },
          recurring: {
            services: [{ name: 'Quarterly Pest Control', mo: 30.67 }],
          },
          oneTime: {
            total: 99,
            membershipFee: 99,
            items: [],
          },
        },
      },
    })).toBeNull();
  });

  test('allows one-time option for agent draft engineResult recurring pest pricing', () => {
    expect(validateEstimateDeliveryOptions({
      showOneTimeOption: true,
      billByInvoice: false,
      onetimeTotal: 0,
      monthlyTotal: 30.67,
      annualTotal: 368.04,
      estimateData: {
        engineInputs: {
          services: { pest: { frequency: 'quarterly' } },
        },
        engineResult: {
          monthlyTotal: 30.67,
          annualTotal: 368.04,
          lineItems: [{
            service: 'pest_control',
            name: 'Pest Control',
            monthly: 30.67,
            annual: 368.04,
            basePrice: 92,
            perApp: 92,
            visitsPerYear: 4,
          }],
        },
        agentDraft: true,
      },
    })).toBeNull();
  });

  test('rejects one-time option when pest recurring row lacks derivable choice pricing and no fallback total exists', () => {
    expect(validateEstimateDeliveryOptions({
      showOneTimeOption: true,
      billByInvoice: false,
      onetimeTotal: 0,
      monthlyTotal: 89,
      annualTotal: 1068,
      estimateData: {
        result: {
          recurring: {
            services: [{ name: 'Quarterly Pest Control', mo: 89 }],
          },
          oneTime: {
            total: 0,
            items: [],
          },
        },
      },
    })).toMatch(/per-application pricing/i);
  });

  test('rejects one-time option when only setup fee supplies the one-time total', () => {
    expect(validateEstimateDeliveryOptions({
      showOneTimeOption: true,
      billByInvoice: false,
      onetimeTotal: 99,
      monthlyTotal: 89,
      annualTotal: 1068,
      estimateData: {
        result: {
          recurring: {
            services: [{ name: 'Quarterly Pest Control', mo: 89 }],
          },
          oneTime: {
            total: 99,
            membershipFee: 99,
            items: [],
          },
        },
      },
    })).toMatch(/per-application pricing|priced one-time pest row/i);
  });

  test('rejects one-time option when estimate data has no recurring pest pricing', () => {
    expect(validateEstimateDeliveryOptions({
      showOneTimeOption: true,
      billByInvoice: false,
      onetimeTotal: 250,
      monthlyTotal: 0,
      annualTotal: 0,
      estimateData: {
        result: {
          recurring: { services: [] },
          oneTime: {
            total: 250,
            items: [{ service: 'one_time_pest', name: 'One-Time Pest', price: 250 }],
          },
        },
      },
    })).toMatch(/recurring pest pricing/i);
  });

  test('rejects invoice mode when estimate has no billable total', () => {
    expect(validateEstimateDeliveryOptions({
      showOneTimeOption: false,
      billByInvoice: true,
      onetimeTotal: 0,
      monthlyTotal: 0,
      annualTotal: 0,
    })).toMatch(/billable/i);
  });

  test('allows invoice mode for recurring or one-time totals', () => {
    expect(validateEstimateDeliveryOptions({
      showOneTimeOption: false,
      billByInvoice: true,
      onetimeTotal: 0,
      monthlyTotal: 89,
      annualTotal: 1068,
    })).toBeNull();

    expect(validateEstimateDeliveryOptions({
      showOneTimeOption: false,
      billByInvoice: true,
      onetimeTotal: 250,
      monthlyTotal: 0,
      annualTotal: 0,
    })).toBeNull();
  });

  test('allows invoice mode for a commercial proposal with billable lines (#1917)', () => {
    // A proposal carries its pricing in estimate_data.proposal — top-level
    // totals stay 0 — so the proposal lines are the billable basis.
    expect(validateEstimateDeliveryOptions({
      showOneTimeOption: false,
      billByInvoice: true,
      onetimeTotal: 0,
      monthlyTotal: 0,
      annualTotal: 0,
      estimateData: {
        proposal: {
          enabled: true,
          buildings: [{ name: 'Tower A', lineItems: [{ description: 'Pest', quantity: 1, unitPrice: 260 }] }],
        },
      },
    })).toBeNull();
  });

  test('allows invoice mode for a quote-required manual-quote draft (commercial handoff)', () => {
    // The estimator's commercial handoff saves a quote-required draft whose
    // totals are zero by design — pricing arrives when the proposal lines are
    // authored on the builder page it navigates to.
    expect(validateEstimateDeliveryOptions({
      showOneTimeOption: false,
      billByInvoice: true,
      onetimeTotal: 0,
      monthlyTotal: 0,
      annualTotal: 0,
      estimateData: {
        result: { quoteRequired: true },
      },
    })).toBeNull();
  });

  test('still rejects invoice mode for a proposal with no priced lines', () => {
    expect(validateEstimateDeliveryOptions({
      showOneTimeOption: false,
      billByInvoice: true,
      onetimeTotal: 0,
      monthlyTotal: 0,
      annualTotal: 0,
      estimateData: {
        proposal: { enabled: true, buildings: [{ name: 'Tower A', lineItems: [{ description: 'TBD', quantity: 1, unitPrice: 0 }] }] },
      },
    })).toMatch(/billable/i);
  });

  test('a saved line that needs a manager approval stays blocked (two expired dethatching quotes)', () => {
    expect(estimateDataHasUnresolvedManagerApproval({
      result: {
        oneTime: {
          items: [
            {
              service: 'dethatching',
              requiresManagerApproval: true,
              managerApprovalReason: 'st_augustine_dethatching',
              managerApprovalSatisfied: false,
            },
          ],
        },
      },
    })).toBe(true);
  });

  test('does not trust engine input approval markers', () => {
    const item = {
      service: 'dethatching',
      requiresManagerApproval: true,
      managerApprovalReason: 'st_augustine_dethatching',
    };
    const engineInputs = {
      dethatchingManagerApproved: true,
      dethatchingManagerApprovalReason: 'verified_thatch_probe',
      dethatchingManagerApprovalTrusted: true,
    };

    expect(estimateDataHasUnresolvedManagerApproval({
      engineInputs,
      result: {
        oneTime: { items: [item] },
      },
    })).toBe(true);

    expect(estimateDataHasUnresolvedManagerApproval({
      result: {
        engineInputs,
        oneTime: { items: [item] },
      },
    })).toBe(true);
  });

  test('does not trust item-level approval without a server-trusted approval marker', () => {
    expect(estimateDataHasUnresolvedManagerApproval({
      result: {
        oneTime: {
          items: [
            {
              service: 'dethatching',
              requiresManagerApproval: true,
              managerApprovalReason: 'st_augustine_dethatching',
              managerApprovalSatisfied: true,
            },
          ],
        },
      },
    })).toBe(true);
  });

});
