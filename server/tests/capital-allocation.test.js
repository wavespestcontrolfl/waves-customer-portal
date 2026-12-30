const { rankCapitalAllocation, MIN_CONFIDENT_CUSTOMERS } = require('../services/capital-allocation');
const { formatSourceName } = require('../services/source-names');

// One fetchChannelAttribution source row; all-in spend = ad spend + fixed cost.
const src = (sourceKey, { adSpend = 0, fixedCost = 0, lifetimeValue = 0, customers = 0, planCustomers = 0, planLifetimeValue = 0, planGrossProfit = 0 } = {}) => ({
  sourceKey,
  source: formatSourceName(sourceKey),
  adSpend,
  fixedCost,
  allInSpend: adSpend + fixedCost,
  lifetimeValue,
  customers,
  planCustomers,
  planLifetimeValue,
  planGrossProfit,
});

// Lead sources ranked for the Growth tab (dashboard plan step 3, owner 2026-12-20).
describe('rankCapitalAllocation', () => {
  test('ranks by first-year profit after cost, with cost per new plan customer and close rate', () => {
    const out = rankCapitalAllocation({
      sources: [
        src('google_ads', { adSpend: 400, lifetimeValue: 600, customers: 6, planCustomers: 4 }),
        src('google_business', { fixedCost: 300, lifetimeValue: 2300, customers: 10, planCustomers: 5 }),
        src('van_wrap', { fixedCost: 200 }),
      ],
    }, { leadsBySource: { google_ads: 20, google_business: 25 } });

    expect(out.channels.map((c) => c.sourceKey)).toEqual(['google_business', 'google_ads', 'van_wrap']);
    const [business, ads, wrap] = out.channels;
    expect(business).toMatchObject({ profitAfterCost: 2000, costPerPlanCustomer: 60, closeRate: 20, leads: 25, confidence: 'ok' });
    expect(ads).toMatchObject({ profitAfterCost: 200, costPerPlanCustomer: 100, closeRate: 20, leads: 20 });
    expect(wrap).toMatchObject({ profitAfterCost: -200, costPerPlanCustomer: null, closeRate: null, leads: 0, confidence: 'low' });
  });

  test('spend that won no plan customer has no cost per plan customer, never $0', () => {
    const [lsa] = rankCapitalAllocation({
      sources: [src('google_lsa', { adSpend: 300, lifetimeValue: 260, customers: 1, planCustomers: 0 })],
    }, { leadsBySource: { google_lsa: 2 } }).channels;
    expect(lsa).toMatchObject({ costPerPlanCustomer: null, closeRate: 0, profitAfterCost: -40 });
  });

  test('a source with leads but no customer and no cost still ranks, under its display name', () => {
    const out = rankCapitalAllocation({ sources: [src('organic', { lifetimeValue: 500, customers: 2, planCustomers: 1 })] },
      { leadsBySource: { organic: 4, facebook_organic: 3, nextdoor: 0 } });
    expect(out.channels.map((c) => c.sourceKey)).toEqual(['organic', 'facebook_organic']);
    expect(out.channels[1]).toMatchObject({
      source: formatSourceName('facebook_organic'), leads: 3, closeRate: 0, profitAfterCost: 0, costPerPlanCustomer: null,
    });
  });

  test('only platform ad spend makes the cost complete; a referral\'s reward is its whole cost', () => {
    const out = rankCapitalAllocation({
      sources: [
        src('google_ads', { adSpend: 100, lifetimeValue: 300, customers: 1, planCustomers: 1 }),
        src('waves_website', { fixedCost: 80, lifetimeValue: 900, customers: 3, planCustomers: 1 }),
        src('referral', { fixedCost: 50, lifetimeValue: 400, customers: 1, planCustomers: 1 }),
        src('ai_assistant', { lifetimeValue: 450, customers: 1, planCustomers: 1 }),
      ],
    });
    const partial = Object.fromEntries(out.channels.map((c) => [c.sourceKey, c.partialCost]));
    expect(partial).toEqual({ google_ads: false, waves_website: true, referral: false, ai_assistant: true });
    // No cost recorded: no cost per plan customer, and its profit is its whole first-year profit.
    expect(out.channels.find((c) => c.sourceKey === 'ai_assistant')).toMatchObject({ costPerPlanCustomer: null, profitAfterCost: 450 });
  });

  test('headline: paid marketing over the plan customers it won; one-time customers and free sources never lower it', () => {
    const { headline } = rankCapitalAllocation({
      sources: [
        src('google_ads', { adSpend: 300, lifetimeValue: 900, customers: 5, planCustomers: 2, planLifetimeValue: 800, planGrossProfit: 90 }),
        src('google_business', { fixedCost: 100, lifetimeValue: 700, customers: 4, planCustomers: 2, planLifetimeValue: 600, planGrossProfit: 45 }),
        src('ai_assistant', { lifetimeValue: 5000, customers: 10, planCustomers: 10, planLifetimeValue: 5000, planGrossProfit: 999 }),
      ],
    });
    // (300 + 100) / (2 + 2) = $100; plan first-year profit (800 + 600) / 4 = $350; 1400 / 400 = 3.5:1.
    expect(headline).toEqual({ blendedLtvCac: 3.5, blendedPlanCustomers: 4, blendedCac: 100, blendedLtv: 350, paidSpend: 400, backSoFar: 0.34, adSpend: 300, adPlanCustomers: 2 });
  });

  test(`small-N guard: under ${MIN_CONFIDENT_CUSTOMERS} customers is low confidence`, () => {
    const out = rankCapitalAllocation({
      sources: [
        src('google_ads', { adSpend: 10, customers: MIN_CONFIDENT_CUSTOMERS - 1 }),
        src('google_lsa', { adSpend: 10, customers: MIN_CONFIDENT_CUSTOMERS }),
      ],
    });
    const conf = Object.fromEntries(out.channels.map((c) => [c.sourceKey, c.confidence]));
    expect(conf).toEqual({ google_ads: 'low', google_lsa: 'ok' });
  });

  test('empty attribution → no channels, null headline figures', () => {
    const out = rankCapitalAllocation({ sources: [] });
    expect(out.channels).toEqual([]);
    expect(out.headline).toEqual({ blendedLtvCac: null, blendedPlanCustomers: 0, blendedCac: null, blendedLtv: null, paidSpend: 0, backSoFar: null, adSpend: 0, adPlanCustomers: 0 });
  });
});
