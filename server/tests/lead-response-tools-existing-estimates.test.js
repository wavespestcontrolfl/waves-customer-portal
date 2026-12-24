/**
 * check_existing_estimates hands the lead agent ONLY rows the customer can
 * open (#3750, uncapped codex P1 r33): expired / send-failed / unpublished /
 * invalidated rows are refused by the public page, so their price, bearer
 * token, and URL never reach the agent. Viewability is applied BEFORE the
 * five-row limit by paging the candidates, so newer hidden rows cannot mask
 * an older estimate the customer still holds.
 */

const mockGate = { applies: false, deliverable: true };
jest.mock('../services/pricing-authority-gate', () => ({
  gatedSendAuthorityPredicateApplies: () => mockGate.applies,
  estimateDeliverableUnderGate: jest.fn(async () => mockGate.deliverable),
}));
jest.mock('../services/short-url', () => ({ shortenOrPassthrough: async (url) => url }));
const mockCallSide = { block: null, throws: false };
jest.mock('../utils/estimate-claim-sql', () => ({
  callSideBlockForEstimateData: jest.fn(async () => {
    if (mockCallSide.throws) throw new Error('call_log unavailable');
    return mockCallSide.block;
  }),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/estimate-automation-duplicates', () => ({
  blockIfAutomatedEstimateDuplicate: jest.fn(),
  withAutomatedEstimatePhoneLock: jest.fn(),
}));
jest.mock('../routes/estimate-public', () => ({
  isEstimateCustomerViewable: (row, now = new Date()) => {
    if (!row || row.archived_at) return false;
    if (['accepted', 'declined'].includes(row.status)) return true;
    if (['draft', 'scheduled', 'expired', 'send_failed'].includes(row.status)) return false;
    if (row.expires_at && new Date(row.expires_at) < now) return false;
    return true;
  },
}));

const pages = [];
let explicitEstimateRow = null;
const builder = {
  where: jest.fn(() => builder),
  orWhere: jest.fn(() => builder),
  orderBy: jest.fn(() => builder),
  offset: jest.fn(() => builder),
  forNoKeyUpdate: jest.fn(() => builder),
  first: jest.fn(async () => explicitEstimateRow),
  limit: jest.fn(async () => pages.shift() || []),
};
const context = { leadId: 'l1', customerId: 'c1' };
const mockLead = { id: 'l1', customer_id: 'c1', phone: '+19415550100', estimate_id: null, property_id: null };
const mockCustomer = { id: 'c1', customer_id: 'c1', phone: '+19415550100' };
const mockLeadPointers = [];
const mockShortCodes = new Map();
const shortCodeBuilder = {
  _code: null,
  where: jest.fn((cond) => { shortCodeBuilder._code = cond?.code || null; return shortCodeBuilder; }),
  first: jest.fn(async () => mockShortCodes.get(shortCodeBuilder._code) || null),
};
const leadSubjectBuilder = {
  where: jest.fn(() => leadSubjectBuilder),
  whereNull: jest.fn(() => leadSubjectBuilder),
  whereNotNull: jest.fn(() => leadSubjectBuilder),
  select: jest.fn(async () => [...mockLeadPointers]),
  first: jest.fn(async () => ({ ...mockLead })),
};
const customerSubjectBuilder = { where: jest.fn(() => customerSubjectBuilder), whereNull: jest.fn(() => customerSubjectBuilder), first: jest.fn(async () => ({ ...mockCustomer })) };
const mockDb = jest.fn((table) => {
  if (table === 'leads') return leadSubjectBuilder;
  if (table === 'customers') return customerSubjectBuilder;
  if (table === 'short_codes') return shortCodeBuilder;
  return builder;
});
jest.mock('../models/db', () => mockDb);

const mockPricing = {
  perApplicationAverage: null,
  perApplicationError: null,
  livePricing: null,
  livePricingError: null,
  billsPerApplication: true,
  billsPerApplicationError: null,
  soldAsAnnualPrepay: false,
  priceLocked: false,
};
const mockPerApplicationAverageFor = jest.fn(async () => {
  if (mockPricing.perApplicationError) throw mockPricing.perApplicationError;
  return mockPricing.perApplicationAverage;
});
const mockEstimateBillsPerApplication = jest.fn(async () => {
  if (mockPricing.billsPerApplicationError) throw mockPricing.billsPerApplicationError;
  return mockPricing.billsPerApplication;
});
const mockEstimateSoldAsAnnualPrepay = jest.fn(async () => mockPricing.soldAsAnnualPrepay);
const mockResolveLivePricing = jest.fn(async () => {
  if (mockPricing.livePricingError) throw mockPricing.livePricingError;
  return mockPricing.livePricing;
});
jest.mock('../services/estimate-monthly-average', () => ({
  perApplicationAverageFor: mockPerApplicationAverageFor,
}));
jest.mock('../services/estimate-proposal-billing', () => ({
  estimateBillsPerApplication: mockEstimateBillsPerApplication,
  estimateSoldAsAnnualPrepay: mockEstimateSoldAsAnnualPrepay,
  estimateIsPriceLocked: jest.fn((estimate) => mockPricing.priceLocked || ['accepted', 'declined'].includes(estimate?.status) || !!estimate?.price_locked_at),
  resolveLivePricing: mockResolveLivePricing,
}));

const { executeLeadTool } = require('../services/lead-response-tools');

// Whole seconds: the tests check that a price of 49.67 never shows, and a clock time can hold it (12:00:49.677Z).
const daysFromNow = (days) => new Date(Math.floor(Date.now() / 1000) * 1000 + days * 24 * 3600 * 1000).toISOString();
const FUTURE = daysFromNow(7);
const PAST = daysFromNow(-1);
const row = (over = {}) => ({
  id: over.id || 'e1', token: 'tk-' + (over.id || 'e1'), status: 'sent', customer_id: 'c1',
  sent_at: PAST, viewed_at: null, expires_at: FUTURE, monthly_total: 149, total_amount: 149,
  service_interest: 'Pest', archived_at: null, ...over,
});

beforeEach(() => {
  pages.length = 0;
  explicitEstimateRow = null;
  builder.offset.mockClear();
  builder.limit.mockClear();
  builder.first.mockClear();
  mockGate.applies = false;
  mockGate.deliverable = true;
  mockCallSide.block = null;
  mockCallSide.throws = false;
  mockPricing.perApplicationAverage = null;
  mockPricing.perApplicationError = null;
  mockPricing.livePricing = null;
  mockPricing.livePricingError = null;
  mockPricing.billsPerApplication = true;
  mockPricing.billsPerApplicationError = null;
  mockPricing.soldAsAnnualPrepay = false;
  mockPricing.priceLocked = false;
  mockLead.estimate_id = null;
  mockLead.property_id = null;
  mockLeadPointers.length = 0;
  mockShortCodes.clear();
  mockPerApplicationAverageFor.mockClear();
  mockEstimateBillsPerApplication.mockClear();
  mockEstimateSoldAsAnnualPrepay.mockClear();
  mockResolveLivePricing.mockClear();
});

describe('check_existing_estimates viewability', () => {
  test('an expired newest row is hidden; the older open estimate still links', async () => {
    pages.push([row({ id: 'e-new', status: 'expired' }), row({ id: 'e-old' })]);
    const out = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(out.hasEstimates).toBe(true);
    expect(out.estimates.map((e) => e.id)).toEqual(['e-old']);
    expect(out.estimates[0].viewUrl).toBe('https://portal.wavespestcontrol.com/estimate/tk-e-old');
    expect(out.estimates[0].token).toBe('tk-e-old');
    expect(out.unviewableEstimates).toBe(1);
  });

  test('a past expires_at, a draft, a sending, an undelivered self-serve, and a send-failed row never surface a price, token, or URL', async () => {
    pages.push([
      row({ id: 'e-stale', expires_at: PAST }),
      row({ id: 'e-draft', status: 'draft', sent_at: null }),
      row({ id: 'e-sending', status: 'sending', sent_at: PAST }),
      row({ id: 'e-selfserve', status: 'sent', source: 'plan_start', sent_at: PAST, estimate_data: {} }),
      row({ id: 'e-failed', status: 'send_failed' }),
    ]);
    const out = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(out).toEqual({ hasEstimates: false, estimates: [], unviewableEstimates: 5 });
    expect(JSON.stringify(out)).not.toMatch(/tk-|149/);
  });

  test('a self-serve estimate with deliveryState.firstDeliveredAt is treated as delivered', async () => {
    pages.push([
      row({
        id: 'e-selfserve-delivered',
        status: 'sent',
        source: 'plan_start',
        sent_at: PAST,
        estimate_data: { deliveryState: { firstDeliveredAt: PAST } },
      }),
    ]);
    const out = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(out.hasEstimates).toBe(true);
    expect(out.estimates[0].id).toBe('e-selfserve-delivered');
    expect(out.estimates[0].viewUrl).toBe('https://portal.wavespestcontrol.com/estimate/tk-e-selfserve-delivered');
  });

  test('pages past a full page of hidden rows so they cannot mask an older open estimate', async () => {
    const hidden = Array.from({ length: 15 }, (_, i) => row({ id: `h${i}`, status: 'expired' }));
    pages.push(hidden, [row({ id: 'e-old' })]);
    const out = await executeLeadTool('check_existing_estimates', { phone: '(941) 555-0100' }, context);
    expect(out.estimates.map((e) => e.id)).toEqual(['e-old']);
    expect(builder.offset).toHaveBeenNthCalledWith(1, 0);
    expect(builder.offset).toHaveBeenNthCalledWith(2, 15);
    expect(out.unviewableEstimates).toBe(15);
  });

  test('stops at five viewable rows; valid rows beyond the cap are never counted as hidden', async () => {
    pages.push(Array.from({ length: 10 }, (_, i) => row({ id: `v${i}` })));
    const out = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(out.estimates).toHaveLength(5);
    expect(out.unviewableEstimates).toBeUndefined();
    expect(builder.limit).toHaveBeenCalledTimes(1);
  });

  test('the hidden count reports only rows evaluated as not openable', async () => {
    pages.push([row({ id: 'e-expired', status: 'expired' }), ...Array.from({ length: 14 }, (_, i) => row({ id: `v${i}` }))]);
    const out = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(out.estimates.map((e) => e.id)).toEqual(['v0', 'v1', 'v2', 'v3', 'v4']);
    expect(out.unviewableEstimates).toBe(1);
  });

  test('gate on: a viewable row the verdict refuses lists without price, token, or URL', async () => {
    mockGate.applies = true;
    mockGate.deliverable = false;
    pages.push([row({ id: 'e-fallback' })]);
    const out = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(out.estimates[0]).toMatchObject({
      id: 'e-fallback', token: null, viewUrl: null,
      totalWithheld: 'pricing-authority-not-server', viewUrlWithheld: 'pricing-authority-not-server',
    });
    expect(out.estimates[0].total).toBeUndefined();
  });

  test('a durable call-side block hides an otherwise open row (public data route parity)', async () => {
    mockCallSide.block = 'call_missing';
    pages.push([row({ id: 'e-blocked', estimate_data: JSON.stringify({ estimatorEngine: { callLogId: 'call-1' } }) })]);
    const out = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(out).toEqual({ hasEstimates: false, estimates: [], unviewableEstimates: 1 });
    expect(JSON.stringify(out)).not.toMatch(/tk-|149/);
  });

  test('an unreadable call-side verdict fails closed', async () => {
    mockCallSide.throws = true;
    pages.push([row({ id: 'e-unknown' })]);
    const out = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(out.hasEstimates).toBe(false);
    expect(out.unviewableEstimates).toBe(1);
  });

  test('no candidates at all', async () => {
    const out = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(out).toEqual({ hasEstimates: false, estimates: [] });
  });
});

describe('check_existing_estimates customer-facing pricing units', () => {
  test('quarterly recurring estimate returns per-application amount and unit, never unlabeled monthly_total', async () => {
    mockPricing.perApplicationAverage = {
      model: {
        planMonthly: 49.67,
        services: [{ label: 'General Pest Control — 4 applications/yr', perApplication: 149, visits: 4, monthly: 49.67 }],
        credit: null,
      },
      inputs: { oneTime: { amount: 99, setup: true } },
    };
    pages.push([row({ id: 'e-quarterly', monthly_total: '49.67', onetime_total: '99.00' })]);
    const out = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(out.estimates[0].total).toBeUndefined();
    expect(out.estimates[0].pricing).toEqual({
      unit: 'per_application',
      lines: [{
        label: 'General Pest Control',
        amount: 149,
        unit: 'per_application',
        applicationsPerYear: 4,
        display: '$149 per application (4 applications/yr)',
      }],
      oneTimeCharge: {
        amount: 99,
        unit: 'one_time',
        label: 'one-time setup fee',
        display: '$99 one-time setup fee',
      },
      priceSentences: [
        'Your estimate lists General Pest Control at $149 per application, 4 applications a year.',
        'Your estimate lists a one-time setup fee of $99.',
      ],
      display: 'Your estimate lists General Pest Control at $149 per application, 4 applications a year. Your estimate lists a one-time setup fee of $99.',
    });
    expect(JSON.stringify(out.estimates[0])).not.toContain('49.67');
  });

  test('one-time estimate parses "0.00" monthly_total as zero and returns verified one_time pricing', async () => {
    mockPricing.livePricing = {
      bundle: {
        defaultServiceMode: 'one_time',
        anchorOneTimePrice: 295,
        frequencies: [],
        quoteRequired: false,
      },
      snapshotHit: true,
    };
    pages.push([row({ id: 'e-onetime', monthly_total: '0.00', annual_total: '0.00', onetime_total: '295.00', total_amount: null })]);
    const out = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(out.estimates[0].total).toBeUndefined();
    expect(out.estimates[0].pricing).toEqual({
      unit: 'one_time',
      amount: 295,
      serviceLabel: 'Pest',
      priceSentences: ['Your estimate lists Pest at $295 one-time.'],
      display: 'Your estimate lists Pest at $295 one-time.',
    });
  });

  test('one-time estimate falls back to viewUrl when live pricing cannot verify it', async () => {
    mockPricing.livePricing = { unresolved: true };
    pages.push([row({ id: 'e-onetime-unverified', monthly_total: '0.00', annual_total: '0.00', onetime_total: '295.00' })]);
    const out = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(out.estimates[0].pricing).toBeUndefined();
    expect(out.estimates[0].total).toBeUndefined();
    expect(out.estimates[0].pricingUnavailable).toBe('use_estimate_link');
    expect(out.estimates[0].viewUrl).toBe('https://portal.wavespestcontrol.com/estimate/tk-e-onetime-unverified');
  });

  test('preserved monthly membership returns per_month only when verified and snapshot-matched', async () => {
    mockPricing.billsPerApplication = false;
    mockPricing.soldAsAnnualPrepay = false;
    mockPricing.livePricing = { bundle: { quoteRequired: false, firstVisitFees: [] }, snapshotHit: true };
    pages.push([row({ id: 'e-monthly', monthly_total: '59.00', onetime_total: '0.00' })]);
    const out = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(out.estimates[0].pricing).toEqual({
      unit: 'per_month',
      amount: 59,
      serviceLabel: 'Pest',
      priceSentences: ['Your estimate lists Pest at $59 per month.'],
      display: 'Your estimate lists Pest at $59 per month.',
    });
  });

  test('recurring estimate with unresolved per-application pricing withholds raw monthly_total and points to viewUrl', async () => {
    mockPricing.billsPerApplication = true;
    mockPricing.perApplicationAverage = null;
    pages.push([row({ id: 'e-recurring-unresolved', monthly_total: '49.67', onetime_total: '0.00' })]);
    const out = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(out.estimates[0].pricing).toBeUndefined();
    expect(out.estimates[0].total).toBeUndefined();
    expect(out.estimates[0].pricingUnavailable).toBe('use_estimate_link');
    expect(out.estimates[0].viewUrl).toBe('https://portal.wavespestcontrol.com/estimate/tk-e-recurring-unresolved');
    expect(JSON.stringify(out.estimates[0])).not.toContain('49.67');
  });

  test('commercial and quote-required estimates never expose raw numbers', async () => {
    pages.push([row({ id: 'e-comm', category: 'COMMERCIAL', monthly_total: '450.00', onetime_total: '0.00' })]);
    const commOut = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(commOut.estimates[0]).toMatchObject({ id: 'e-comm', pricingUnavailable: 'use_estimate_link' });
    expect(commOut.estimates[0].pricing).toBeUndefined();

    pages.push([row({ id: 'e-qr', quote_required: true, monthly_total: '0.00', onetime_total: '500.00' })]);
    const qrOut = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(qrOut.estimates[0]).toMatchObject({ id: 'e-qr', pricingUnavailable: 'quote_required' });
    expect(qrOut.estimates[0].pricing).toBeUndefined();
  });

  test('failed billing lookup or membership verification fails closed and never quotes monthly_total', async () => {
    mockPricing.billsPerApplicationError = new Error('db connection reset');
    pages.push([row({ id: 'e-db-fail', monthly_total: '49.67', onetime_total: '0.00' })]);
    const out = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(out.estimates[0].pricing).toBeUndefined();
    expect(out.estimates[0].pricingUnavailable).toBe('use_estimate_link');
    expect(mockPerApplicationAverageFor).toHaveBeenCalledWith(expect.objectContaining({ id: 'e-db-fail' }), { rethrow: true });
    expect(mockEstimateBillsPerApplication).toHaveBeenCalledWith(expect.objectContaining({ id: 'e-db-fail' }), { rethrow: true });
    expect(JSON.stringify(out.estimates[0])).not.toContain('49.67');

    mockPricing.billsPerApplicationError = null;
    mockPricing.livePricingError = new Error('membership snapshot unverified');
    pages.push([row({ id: 'e-member-fail', monthly_total: '0.00', annual_total: '0.00', onetime_total: '295.00' })]);
    const oneTimeOut = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(oneTimeOut.estimates[0].pricing).toBeUndefined();
    expect(oneTimeOut.estimates[0].pricingUnavailable).toBe('use_estimate_link');
    expect(mockResolveLivePricing).toHaveBeenCalledWith(expect.objectContaining({ id: 'e-member-fail' }), { rethrow: true });
  });

  test('area add-on preserves per_application unit and mixed-unit totals are withheld', async () => {
    mockPricing.livePricing = {
      bundle: {
        defaultServiceMode: 'one_time',
        anchorOneTimePrice: 125,
        oneTimeBreakdown: {
          total: 125,
          items: [{ kind: 'charge', service: 'area_addon', addOnKey: 'web_sweep', priceUnit: 'application', amount: 125 }],
        },
        frequencies: [],
        quoteRequired: false,
      },
      snapshotHit: true,
    };
    pages.push([row({ id: 'e-addon', monthly_total: '0.00', annual_total: '0.00', onetime_total: '125.00' })]);
    const addonOut = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(addonOut.estimates[0].pricing).toEqual({
      unit: 'per_application',
      amount: 125,
      serviceLabel: 'web_sweep',
      priceSentences: ['Your estimate lists web_sweep at $125 per application.'],
      display: 'Your estimate lists web_sweep at $125 per application.',
    });

    mockPricing.livePricing = {
      bundle: {
        defaultServiceMode: 'one_time',
        anchorOneTimePrice: 320,
        oneTimeBreakdown: {
          total: 320,
          items: [
            { kind: 'charge', service: 'area_addon', priceUnit: 'application', amount: 125 },
            { kind: 'charge', service: 'fire_ant', amount: 195 },
          ],
        },
        frequencies: [],
        quoteRequired: false,
      },
      snapshotHit: true,
    };
    pages.push([row({ id: 'e-mixed', monthly_total: '0.00', annual_total: '0.00', onetime_total: '320.00' })]);
    const mixedOut = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(mixedOut.estimates[0].pricing).toBeUndefined();
    expect(mixedOut.estimates[0].pricingUnavailable).toBe('use_estimate_link');

    // Non-setup additive charges beside a recurring plan are also withheld instead of flattened to one-time charges.
    mockPricing.perApplicationAverage = {
      model: { planMonthly: 49.67, services: [{ label: 'Pest', perApplication: 149, visits: 4, monthly: 49.67 }], credit: null },
      inputs: { oneTime: { amount: 125, setup: false } },
    };
    pages.push([row({ id: 'e-rec-addon', monthly_total: '49.67', onetime_total: '125.00' })]);
    const recAddonOut = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(recAddonOut.estimates[0].pricing).toBeUndefined();
    expect(recAddonOut.estimates[0].pricingUnavailable).toBe('use_estimate_link');
  });

  test('mixed legacy bundle without defaultServiceMode that carries canonical monthly/annual frequencies is not quoted as one-time', async () => {
    mockPricing.livePricing = {
      bundle: {
        anchorOneTimePrice: 195,
        frequencies: [{ key: 'quarterly', monthly: 49, annual: 588 }],
        quoteRequired: false,
      },
      snapshotHit: true,
    };
    pages.push([row({ id: 'e-legacy-mixed', monthly_total: '0.00', annual_total: '0.00', onetime_total: '195.00' })]);
    const out = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(out.estimates[0].pricing).toBeUndefined();
    expect(out.estimates[0].pricingUnavailable).toBe('use_estimate_link');
  });

  test('lead binding withholds BOTH pricing and viewUrl/token when ambiguous or bound to another lead', async () => {
    mockPricing.perApplicationAverage = {
      model: { planMonthly: 49.67, services: [{ label: 'Pest', perApplication: 149, visits: 4, monthly: 49.67 }], credit: null },
      inputs: { oneTime: null },
    };
    // No lead.estimate_id and 2 viewable estimates -> ambiguous, withhold pricing AND link on both.
    pages.push([
      row({ id: 'e-prop-1', monthly_total: '49.67', onetime_total: '0.00' }),
      row({ id: 'e-prop-2', monthly_total: '59.67', onetime_total: '0.00' }),
    ]);
    const ambigOut = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(ambigOut.estimates[0]).toMatchObject({
      id: 'e-prop-1', pricingUnavailable: 'ambiguous_multiple_estimates', token: null, viewUrl: null, viewUrlWithheld: 'ambiguous_multiple_estimates',
    });
    expect(ambigOut.estimates[0].pricing).toBeUndefined();
    expect(ambigOut.estimates[1]).toMatchObject({
      id: 'e-prop-2', pricingUnavailable: 'ambiguous_multiple_estimates', token: null, viewUrl: null, viewUrlWithheld: 'ambiguous_multiple_estimates',
    });
    expect(ambigOut.estimates[1].pricing).toBeUndefined();

    // Sole viewable estimate whose estimate_data.lead_id belongs to another lead -> withhold pricing AND link.
    pages.push([
      row({ id: 'e-other-lead', monthly_total: '49.67', onetime_total: '0.00', estimate_data: { lead_id: 'l-other' } }),
    ]);
    const otherLeadOut = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(otherLeadOut.estimates[0]).toMatchObject({
      id: 'e-other-lead', pricingUnavailable: 'different_lead_estimate', token: null, viewUrl: null, viewUrlWithheld: 'different_lead_estimate',
    });
    expect(otherLeadOut.estimates[0].pricing).toBeUndefined();

    // lead.estimate_id points to e-prop-1 (even if 6th newest) -> fetched first and only e-prop-1 exposes pricing AND link.
    mockLead.estimate_id = 'e-prop-1';
    explicitEstimateRow = row({ id: 'e-prop-1', monthly_total: '49.67', onetime_total: '0.00' });
    pages.push([
      row({ id: 'e-prop-1', monthly_total: '49.67', onetime_total: '0.00' }),
      row({ id: 'e-prop-2', monthly_total: '59.67', onetime_total: '0.00' }),
    ]);
    const boundOut = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(boundOut.estimates[0].pricing).toMatchObject({ unit: 'per_application' });
    expect(boundOut.estimates[0].viewUrl).toBe('https://portal.wavespestcontrol.com/estimate/tk-e-prop-1');
    expect(boundOut.estimates[1]).toMatchObject({
      id: 'e-prop-2', pricingUnavailable: 'different_lead_estimate', token: null, viewUrl: null, viewUrlWithheld: 'different_lead_estimate',
    });
    expect(boundOut.estimates[1].pricing).toBeUndefined();

    // Without lead.estimate_id, 2 customer estimates where ONLY ONE records this lead_id -> that one resolves cleanly.
    mockLead.estimate_id = null;
    explicitEstimateRow = null;
    pages.push([
      row({ id: 'e-mine', monthly_total: '49.67', onetime_total: '0.00', estimate_data: { lead_id: 'l1' } }),
      row({ id: 'e-theirs', monthly_total: '59.67', onetime_total: '0.00', estimate_data: { lead_id: 'l2' } }),
    ]);
    const recLeadOut = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(recLeadOut.estimates[0].pricing).toMatchObject({ unit: 'per_application' });
    expect(recLeadOut.estimates[0].viewUrl).toBe('https://portal.wavespestcontrol.com/estimate/tk-e-mine');
    expect(recLeadOut.estimates[1]).toMatchObject({
      id: 'e-theirs', pricingUnavailable: 'different_lead_estimate', token: null, viewUrl: null, viewUrlWithheld: 'different_lead_estimate',
    });

    // Malformed estimate_data JSON fails closed and hides the row.
    pages.push([row({ id: 'e-bad-json', estimate_data: '{bad json' })]);
    const badJsonOut = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(badJsonOut).toEqual({ hasEstimates: false, estimates: [], unviewableEstimates: 1 });
  });

  test('gate-withheld row exposes neither total nor pricing', async () => {
    mockGate.applies = true;
    mockGate.deliverable = false;
    mockPricing.perApplicationAverage = {
      model: { planMonthly: 49.67, services: [{ label: 'Pest', perApplication: 149, visits: 4, monthly: 49.67 }], credit: null },
      inputs: { oneTime: null },
    };
    pages.push([row({ id: 'e-withheld', monthly_total: '49.67' })]);
    const out = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(out.estimates[0].totalWithheld).toBe('pricing-authority-not-server');
    expect(out.estimates[0].pricing).toBeUndefined();
    expect(out.estimates[0].total).toBeUndefined();
  });
});

describe('send_lead_response dispatch-boundary price verification', () => {
  const { verifyLeadSmsQuotedPrices } = require('../services/lead-estimate-pricing');
  const { estimateDeliverableUnderGate } = require('../services/pricing-authority-gate');

  test('allows verbatim server-rendered priceSentences and rejects paraphrased, mixed, or appended unverified prices', async () => {
    mockPricing.perApplicationAverage = {
      model: { planMonthly: 49.67, services: [{ label: 'General Pest Control — 4 applications/yr', perApplication: 149, visits: 4, monthly: 49.67 }], credit: null },
      inputs: { oneTime: { amount: 99, setup: true } },
    };
    pages.push([row({ id: 'e-ok', monthly_total: '49.67', onetime_total: '99.00', service_interest: 'General Pest Control' })]);
    const res = await verifyLeadSmsQuotedPrices(
      'Hello Pat! Your estimate lists General Pest Control at $149 per application, 4 applications a year. Your estimate lists a one-time setup fee of $99. Reply if you want to schedule.',
      mockDb,
      { lead: { ...mockLead }, customer: { ...mockCustomer } },
      { estimateDeliverableUnderGate },
    );
    expect(res).toEqual({ ok: true, hasPrice: true });

    // A verified sentence followed by an unverified second price ("Setup costs 199") is rejected.
    pages.push([row({ id: 'e-extra', monthly_total: '49.67', onetime_total: '99.00', service_interest: 'General Pest Control' })]);
    const extraPrice = await verifyLeadSmsQuotedPrices(
      'Hello Pat! Your estimate lists General Pest Control at $149 per application, 4 applications a year. Setup costs 199.',
      mockDb,
      { lead: { ...mockLead }, customer: { ...mockCustomer } },
      { estimateDeliverableUnderGate },
    );
    expect(extraPrice).toEqual({ ok: false, hasPrice: true, reason: 'unverified_price_outside_verbatim_sentence' });

    // Paraphrasing General Pest Control as Bed Bug Treatment is rejected.
    pages.push([row({ id: 'e-bedbug', monthly_total: '49.67', onetime_total: '99.00', service_interest: 'General Pest Control' })]);
    const bedBug = await verifyLeadSmsQuotedPrices(
      'Hello Pat! Your estimate lists Bed Bug Treatment at $149 per application, 4 applications a year.',
      mockDb,
      { lead: { ...mockLead }, customer: { ...mockCustomer } },
      { estimateDeliverableUnderGate },
    );
    expect(bedBug).toEqual({ ok: false, hasPrice: true, reason: 'unverified_price_outside_verbatim_sentence' });
  });

  test('rejects unit mismatch ($149 per month on a per-application estimate) and forbidden per-visit wording', async () => {
    mockPricing.perApplicationAverage = {
      model: { planMonthly: 49.67, services: [{ label: 'General Pest Control — 4 applications/yr', perApplication: 149, visits: 4, monthly: 49.67 }], credit: null },
      inputs: { oneTime: null },
    };
    pages.push([row({ id: 'e-u1', monthly_total: '49.67', onetime_total: '0.00', service_interest: 'General Pest Control' })]);
    const wrongUnit = await verifyLeadSmsQuotedPrices(
      'Hello Pat! Your General Pest Control estimate is $149 per month.',
      mockDb,
      { lead: { ...mockLead }, customer: { ...mockCustomer } },
      { estimateDeliverableUnderGate },
    );
    expect(wrongUnit).toEqual({ ok: false, hasPrice: true, reason: 'unverified_price_outside_verbatim_sentence' });

    pages.push([row({ id: 'e-u2', monthly_total: '49.67', onetime_total: '0.00', service_interest: 'General Pest Control' })]);
    const perVisit = await verifyLeadSmsQuotedPrices(
      'Hello Pat! Your General Pest Control estimate is $149 per visit.',
      mockDb,
      { lead: { ...mockLead }, customer: { ...mockCustomer } },
      { estimateDeliverableUnderGate },
    );
    expect(perVisit).toEqual({ ok: false, hasPrice: true, reason: 'unverified_price_outside_verbatim_sentence' });
  });

  test('rejects service mismatch, cadence mismatch, unlabeled amounts, and setup-fee mislabeling', async () => {
    mockPricing.perApplicationAverage = {
      model: { planMonthly: 49.67, services: [{ label: 'General Pest Control — 4 applications/yr', perApplication: 149, visits: 4, monthly: 49.67 }], credit: null },
      inputs: { oneTime: { amount: 99, setup: true } },
    };
    pages.push([row({ id: 'e-s1', monthly_total: '49.67', onetime_total: '99.00', service_interest: 'General Pest Control' })]);
    const wrongService = await verifyLeadSmsQuotedPrices(
      'Hello Pat! Your Lawn Care estimate is $149 per application.',
      mockDb,
      { lead: { ...mockLead }, customer: { ...mockCustomer } },
      { estimateDeliverableUnderGate },
    );
    expect(wrongService).toEqual({ ok: false, hasPrice: true, reason: 'unverified_price_outside_verbatim_sentence' });

    pages.push([row({ id: 'e-s2', monthly_total: '49.67', onetime_total: '99.00', service_interest: 'General Pest Control' })]);
    const wrongCadence = await verifyLeadSmsQuotedPrices(
      'Hello Pat! Your Pest Control estimate is $149 per application (6 applications/yr).',
      mockDb,
      { lead: { ...mockLead }, customer: { ...mockCustomer } },
      { estimateDeliverableUnderGate },
    );
    expect(wrongCadence).toEqual({ ok: false, hasPrice: true, reason: 'unverified_price_outside_verbatim_sentence' });

    pages.push([row({ id: 'e-s3', monthly_total: '49.67', onetime_total: '99.00', service_interest: 'General Pest Control' })]);
    const unlabeled = await verifyLeadSmsQuotedPrices(
      'Hello Pat! Your Pest Control estimate is $149.',
      mockDb,
      { lead: { ...mockLead }, customer: { ...mockCustomer } },
      { estimateDeliverableUnderGate },
    );
    expect(unlabeled).toEqual({ ok: false, hasPrice: true, reason: 'unverified_price_outside_verbatim_sentence' });

    pages.push([row({ id: 'e-s4', monthly_total: '49.67', onetime_total: '99.00', service_interest: 'General Pest Control' })]);
    const setupAsTreatment = await verifyLeadSmsQuotedPrices(
      'Hello Pat! Your one-time Pest Control treatment is $99 one-time.',
      mockDb,
      { lead: { ...mockLead }, customer: { ...mockCustomer } },
      { estimateDeliverableUnderGate },
    );
    expect(setupAsTreatment).toEqual({ ok: false, hasPrice: true, reason: 'unverified_price_outside_verbatim_sentence' });

    // Contradictory named cadence ("every two months" vs 4 applications/yr) is rejected.
    pages.push([row({ id: 'e-s5', monthly_total: '49.67', onetime_total: '0.00', service_interest: 'General Pest Control' })]);
    const wrongNamedCadence = await verifyLeadSmsQuotedPrices(
      'Hello Pat! Your Pest Control is $149 per application every two months.',
      mockDb,
      { lead: { ...mockLead }, customer: { ...mockCustomer } },
      { estimateDeliverableUnderGate },
    );
    expect(wrongNamedCadence).toEqual({ ok: false, hasPrice: true, reason: 'unverified_price_outside_verbatim_sentence' });
  });

  test('rejects unrecognized currency/price wording ("USD 199", "costs 199"), closed/locked estimates, bundled one-time totals, and never-sent declined rows', async () => {
    const usdRes = await verifyLeadSmsQuotedPrices(
      'Hello Pat! Your treatment costs USD 199.',
      mockDb,
      { lead: { ...mockLead }, customer: { ...mockCustomer } },
      { estimateDeliverableUnderGate },
    );
    expect(usdRes.ok).toBe(false);
    expect(usdRes.hasPrice).toBe(true);

    const costsRes = await verifyLeadSmsQuotedPrices(
      'Hello Pat! Your treatment costs 199.',
      mockDb,
      { lead: { ...mockLead }, customer: { ...mockCustomer } },
      { estimateDeliverableUnderGate },
    );
    expect(costsRes.ok).toBe(false);
    expect(costsRes.hasPrice).toBe(true);

    // Spelled-out price ("fifty dollars") is caught via payment-status-contract's money grammar.
    const spelledOutRes = await verifyLeadSmsQuotedPrices(
      'Hello Pat! Treatment costs fifty dollars.',
      mockDb,
      { lead: { ...mockLead }, customer: { ...mockCustomer } },
      { estimateDeliverableUnderGate },
    );
    expect(spelledOutRes.ok).toBe(false);
    expect(spelledOutRes.hasPrice).toBe(true);

    // Customer's sole estimate pointed to by ANOTHER active lead's leads.estimate_id is withheld (both price & link).
    mockLeadPointers.push({ id: 'l-other', estimate_id: 'e-owned-by-other' });
    pages.push([row({ id: 'e-owned-by-other', monthly_total: '49.67', onetime_total: '0.00' })]);
    const pointerConflictOut = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(pointerConflictOut.estimates[0]).toMatchObject({
      id: 'e-owned-by-other', pricingUnavailable: 'different_lead_estimate', token: null, viewUrl: null, viewUrlWithheld: 'different_lead_estimate',
    });
    mockLeadPointers.length = 0;

    // Legacy lineItems fallback with multiple charges is treated as a multi-item bundle and withheld.
    mockPricing.livePricing = {
      bundle: { defaultServiceMode: 'one_time', anchorOneTimePrice: 395, frequencies: [], quoteRequired: false },
      snapshotHit: true,
    };
    pages.push([row({
      id: 'e-legacy-bundle',
      monthly_total: '0.00',
      annual_total: '0.00',
      onetime_total: '395.00',
      estimate_data: { lineItems: [{ label: 'Pest', amount: 195 }, { label: 'Rodent', amount: 200 }] },
    })]);
    const legacyBundleOut = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(legacyBundleOut.estimates[0].pricing).toBeUndefined();
    expect(legacyBundleOut.estimates[0].pricingUnavailable).toBe('use_estimate_link');

    // Closed/declined row never inherits current billing unit.
    mockPricing.billsPerApplication = false;
    pages.push([row({ id: 'e-declined', status: 'declined', monthly_total: '59.00', onetime_total: '0.00' })]);
    const closedOut = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(closedOut.estimates[0].pricing).toBeUndefined();
    expect(closedOut.estimates[0].pricingUnavailable).toBe('estimate_closed');

    // Never-sent declined row (no sent_at, viewed_at, or firstDeliveredAt) is hidden completely.
    pages.push([row({ id: 'e-never-sent', status: 'declined', sent_at: null, viewed_at: null, estimate_data: {} })]);
    const neverSentOut = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(neverSentOut).toEqual({ hasEstimates: false, estimates: [], unviewableEstimates: 1 });

    // Multi-item one-time bundle is withheld rather than quoted as one component.
    mockPricing.livePricing = {
      bundle: {
        defaultServiceMode: 'one_time',
        anchorOneTimePrice: 395,
        oneTimeBreakdown: {
          total: 395,
          items: [
            { kind: 'charge', label: 'Pest Cleanout', amount: 195 },
            { kind: 'charge', label: 'Rodent Exclusion', amount: 200 },
          ],
        },
        frequencies: [],
        quoteRequired: false,
      },
      snapshotHit: true,
    };
    pages.push([row({ id: 'e-bundle', monthly_total: '0.00', annual_total: '0.00', onetime_total: '395.00' })]);
    const bundleOut = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(bundleOut.estimates[0].pricing).toBeUndefined();
    expect(bundleOut.estimates[0].pricingUnavailable).toBe('use_estimate_link');

    // Stale explicit lead.estimate_id with conflicting recorded lead_id is rejected.
    mockLead.estimate_id = 'e-stale-link';
    explicitEstimateRow = row({ id: 'e-stale-link', estimate_data: { lead_id: 'l-other' } });
    pages.push([explicitEstimateRow]);
    const staleOut = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(staleOut.estimates[0]).toMatchObject({
      id: 'e-stale-link', pricingUnavailable: 'different_lead_estimate', token: null, viewUrl: null, viewUrlWithheld: 'different_lead_estimate',
    });
  });

  test('passes texts without prices immediately without reading estimates, including non-price quote reminders', async () => {
    const res = await verifyLeadSmsQuotedPrices(
      'Hello Pat! Ants are active in Bradenton right now. Reply to this text and we will send an estimate.',
      mockDb,
      { lead: { ...mockLead }, customer: { ...mockCustomer } },
      { estimateDeliverableUnderGate },
    );
    expect(res).toEqual({ ok: true, hasPrice: false });
    expect(builder.limit).not.toHaveBeenCalled();

    const expiryReminder = await verifyLeadSmsQuotedPrices(
      'Hello Pat! Your quote expires in 7 days. Reply here if you have any questions.',
      mockDb,
      { lead: { ...mockLead }, customer: { ...mockCustomer } },
      { estimateDeliverableUnderGate },
    );
    expect(expiryReminder).toEqual({ ok: true, hasPrice: false });
    expect(builder.limit).not.toHaveBeenCalled();
  });

  test('evaluates unread rows past the 5-row display cap in both lookup and dispatch (6 delivered estimates, rows 5 & 6 match property)', async () => {
    mockLead.property_id = 'prop-1';
    mockPricing.perApplicationAverage = {
      model: { planMonthly: 49.67, services: [{ label: 'General Pest Control — 4 applications/yr', perApplication: 149, visits: 4, monthly: 49.67 }], credit: null },
      inputs: { oneTime: null },
    };
    const sixRows = [
      row({ id: 'e-1', property_id: 'prop-other' }),
      row({ id: 'e-2', property_id: 'prop-other' }),
      row({ id: 'e-3', property_id: 'prop-other' }),
      row({ id: 'e-4', property_id: 'prop-other' }),
      row({ id: 'e-5', property_id: 'prop-1', monthly_total: '49.67', onetime_total: '0.00' }),
      row({ id: 'e-6', property_id: 'prop-1', monthly_total: '59.67', onetime_total: '0.00' }),
    ];
    pages.push([...sixRows]);
    const lookupOut = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(lookupOut.estimates).toHaveLength(5);
    expect(lookupOut.estimates[4]).toMatchObject({
      id: 'e-5',
      pricingUnavailable: 'ambiguous_multiple_estimates',
      token: null,
      viewUrl: null,
      viewUrlWithheld: 'ambiguous_multiple_estimates',
    });

    pages.push([...sixRows]);
    const dispatchRes = await verifyLeadSmsQuotedPrices(
      'Hello Pat! Your estimate lists General Pest Control at $149 per application, 4 applications a year.',
      mockDb,
      { lead: { ...mockLead }, customer: { ...mockCustomer } },
      { estimateDeliverableUnderGate },
    );
    expect(dispatchRes).toEqual({ ok: false, hasPrice: true, reason: 'no_verified_estimate_pricing' });
  });

  test('finds explicit lead ownership on row 6 even when rows 1-5 are unstamped', async () => {
    mockPricing.perApplicationAverage = {
      model: { planMonthly: 49.67, services: [{ label: 'General Pest Control — 4 applications/yr', perApplication: 149, visits: 4, monthly: 49.67 }], credit: null },
      inputs: { oneTime: null },
    };
    pages.push([
      row({ id: 'e-1' }),
      row({ id: 'e-2' }),
      row({ id: 'e-3' }),
      row({ id: 'e-4' }),
      row({ id: 'e-5' }),
      row({ id: 'e-6', monthly_total: '49.67', onetime_total: '0.00', estimate_data: { lead_id: 'l1' } }),
    ]);
    const out = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(out.estimates[0]).toMatchObject({
      id: 'e-6',
      viewUrl: 'https://portal.wavespestcontrol.com/estimate/tk-e-6',
    });
    expect(out.estimates[0].pricing.priceSentences).toEqual([
      'Your estimate lists General Pest Control at $149 per application, 4 applications a year.',
    ]);
  });

  test('rechecks positive property ownership after locking the estimate row and blocks scope-expanding surrounding text', async () => {
    mockLead.property_id = 'prop-1';
    mockPricing.perApplicationAverage = {
      model: { planMonthly: 49.67, services: [{ label: 'General Pest Control — 4 applications/yr', perApplication: 149, visits: 4, monthly: 49.67 }], credit: null },
      inputs: { oneTime: null },
    };
    // Unlocked read sees property_id='prop-1', but locked row has property_id cleared to null -> must fail closed.
    pages.push([row({ id: 'e-lock', property_id: 'prop-1', monthly_total: '49.67', onetime_total: '0.00' })]);
    explicitEstimateRow = row({ id: 'e-lock', property_id: null, monthly_total: '49.67', onetime_total: '0.00' });
    const lostProp = await verifyLeadSmsQuotedPrices(
      'Hello Pat! Your estimate lists General Pest Control at $149 per application, 4 applications a year.',
      mockDb,
      { lead: { ...mockLead }, customer: { ...mockCustomer } },
      { estimateDeliverableUnderGate, lockQuotedEstimate: true },
    );
    expect(lostProp).toEqual({ ok: false, hasPrice: true, reason: 'no_verified_estimate_pricing' });

    // Valid locked row + approved link + inert closer passes; appending unquoted scope claim fails closed.
    pages.push([row({ id: 'e-lock', property_id: 'prop-1', monthly_total: '49.67', onetime_total: '0.00' })]);
    explicitEstimateRow = row({ id: 'e-lock', property_id: 'prop-1', monthly_total: '49.67', onetime_total: '0.00' });
    const withLink = await verifyLeadSmsQuotedPrices(
      'Hello Pat! Your estimate lists General Pest Control at $149 per application, 4 applications a year. You can review your estimate here: https://portal.wavespestcontrol.com/estimate/tk-e-lock. Let us know if you have any questions!',
      mockDb,
      { lead: { ...mockLead }, customer: { ...mockCustomer } },
      { estimateDeliverableUnderGate, lockQuotedEstimate: true },
    );
    expect(withLink).toEqual({ ok: true, hasPrice: true });

    pages.push([row({ id: 'e-lock', property_id: 'prop-1', monthly_total: '49.67', onetime_total: '0.00' })]);
    const scopeExpand = await verifyLeadSmsQuotedPrices(
      'Hello Pat! Your estimate lists General Pest Control at $149 per application, 4 applications a year. That also covers termite treatment.',
      mockDb,
      { lead: { ...mockLead }, customer: { ...mockCustomer } },
      { estimateDeliverableUnderGate, lockQuotedEstimate: true },
    );
    expect(scopeExpand).toEqual({ ok: false, hasPrice: true, reason: 'unverified_price_outside_verbatim_sentence' });
  });

  test('searches page 2 for explicit lead ownership when page 1 has 15 unstamped rows', async () => {
    mockPricing.perApplicationAverage = {
      model: { planMonthly: 49.67, services: [{ label: 'General Pest Control — 4 applications/yr', perApplication: 149, visits: 4, monthly: 49.67 }], credit: null },
      inputs: { oneTime: null },
    };
    pages.push(
      Array.from({ length: 15 }, (_, i) => row({ id: `p1-${i}` })),
      [row({ id: 'p2-owned', monthly_total: '49.67', onetime_total: '0.00', estimate_data: { lead_id: 'l1' } })],
    );
    const out = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(out.estimates[0]).toMatchObject({
      id: 'p2-owned',
      viewUrl: 'https://portal.wavespestcontrol.com/estimate/tk-p2-owned',
    });
    expect(out.estimates[0].pricing.priceSentences).toEqual([
      'Your estimate lists General Pest Control at $149 per application, 4 applications a year.',
    ]);
  });

  test('normalizes em-dash service labels when matching verbatim sentences, verifies short links against the bound estimate, rejects crafted labels, and holds standalone discount promises', async () => {
    mockPricing.livePricing = {
      bundle: {
        defaultServiceMode: 'one_time',
        anchorOneTimePrice: 395,
        oneTimeBreakdown: { total: 395, items: [{ kind: 'charge', label: 'German Roach Cleanout Service — 3 Visit Program', amount: 395 }] },
        frequencies: [],
        quoteRequired: false,
      },
      snapshotHit: true,
    };
    pages.push([row({ id: 'e-emdash', monthly_total: '0.00', annual_total: '0.00', onetime_total: '395.00', service_interest: 'German Roach Cleanout Service — 3 Visit Program' })]);
    const emDashRes = await verifyLeadSmsQuotedPrices(
      'Hello Pat! Your estimate lists German Roach Cleanout Service — 3 Visit Program at $395 one-time.',
      mockDb,
      { lead: { ...mockLead }, customer: { ...mockCustomer } },
      { estimateDeliverableUnderGate },
    );
    expect(emDashRes).toEqual({ ok: true, hasPrice: true });

    // Verified short code belonging to this bound estimate passes; another customer's short code fails closed.
    mockShortCodes.set('mine123456', {
      code: 'mine123456',
      target_url: 'https://portal.wavespestcontrol.com/estimate/tk-e-emdash',
      entity_type: 'estimates',
      entity_id: 'e-emdash',
      customer_id: 'c1',
    });
    mockShortCodes.set('other99999', {
      code: 'other99999',
      target_url: 'https://portal.wavespestcontrol.com/estimate/tk-other',
      entity_type: 'estimates',
      entity_id: 'e-other',
      customer_id: 'c-other',
    });
    pages.push([row({ id: 'e-emdash', monthly_total: '0.00', annual_total: '0.00', onetime_total: '395.00' })]);
    const ownShort = await verifyLeadSmsQuotedPrices(
      'Hello Pat! Your estimate lists German Roach Cleanout Service - 3 Visit Program at $395 one-time. View your estimate here: https://portal.wavespestcontrol.com/l/mine123456',
      mockDb,
      { lead: { ...mockLead }, customer: { ...mockCustomer } },
      { estimateDeliverableUnderGate },
    );
    expect(ownShort).toEqual({ ok: true, hasPrice: true });

    pages.push([row({ id: 'e-emdash', monthly_total: '0.00', annual_total: '0.00', onetime_total: '395.00' })]);
    const foreignShort = await verifyLeadSmsQuotedPrices(
      'Hello Pat! Your estimate lists German Roach Cleanout Service - 3 Visit Program at $395 one-time. View your estimate here: https://portal.wavespestcontrol.com/l/other99999',
      mockDb,
      { lead: { ...mockLead }, customer: { ...mockCustomer } },
      { estimateDeliverableUnderGate },
    );
    expect(foreignShort).toEqual({ ok: false, hasPrice: true, reason: 'unverified_price_outside_verbatim_sentence' });

    // Standalone promo discount ("Book today for 20% off") is treated as a price signal and held.
    const promo = await verifyLeadSmsQuotedPrices(
      'Hello Pat! Book today for 20% off your first visit.',
      mockDb,
      { lead: { ...mockLead }, customer: { ...mockCustomer } },
      { estimateDeliverableUnderGate },
    );
    expect(promo.ok).toBe(false);
    expect(promo.hasPrice).toBe(true);

    // Crafted service label containing a period or money claim withholds pricing instead of rendering a verbatim sentence.
    mockPricing.livePricing = {
      bundle: {
        defaultServiceMode: 'one_time',
        anchorOneTimePrice: 195,
        oneTimeBreakdown: { total: 195, items: [{ kind: 'charge', label: 'Pest. Setup is free.', amount: 195 }] },
        frequencies: [],
        quoteRequired: false,
      },
      snapshotHit: true,
    };
    pages.push([row({ id: 'e-crafted', monthly_total: '0.00', annual_total: '0.00', onetime_total: '195.00' })]);
    const craftedOut = await executeLeadTool('check_existing_estimates', { customer_id: 'c1' }, context);
    expect(craftedOut.estimates[0].pricing).toBeUndefined();
    expect(craftedOut.estimates[0].pricingUnavailable).toBe('use_estimate_link');
  });
});
