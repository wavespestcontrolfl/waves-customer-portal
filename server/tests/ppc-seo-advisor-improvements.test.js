jest.mock('../models/db', () => jest.fn());
jest.mock('../services/llm/call', () => ({ dispatchWithFallback: jest.fn() }));
const { dispatchWithFallback } = require('../services/llm/call');
const db = require('../models/db');
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/ads/google-ads', () => ({ isConfigured: () => false }));
jest.mock('../services/ads/budget-manager', () => ({
  getTechCountForArea: jest.fn().mockResolvedValue(2),
  getCapacityForArea: jest.fn().mockResolvedValue({ utilization: 0.5 }),
}));

const mockRecordOwnerAlert = jest.fn().mockResolvedValue({ ok: true });
jest.mock('../services/owner-alerts', () => ({
  recordOwnerAlert: (...args) => mockRecordOwnerAlert(...args),
  whyFromFreeText: (s) => s || '',
}));

const CampaignAdvisor = require('../services/ads/campaign-advisor');
const SearchConsole = require('../services/seo/search-console-v2');
const SEOAdvisor = require('../services/seo/seo-advisor');

describe('PPC paid-only focus and confirmed outcomes', () => {
  test('loadConfirmedOutcomes aggregates campaign totals without customer IDs and degrades on error', async () => {
    const fakeResults = jest.fn().mockResolvedValue({
      since: '2026-11-20',
      until: '2026-12-19',
      totals: { spend: 300, clicks: 40, leads: 6, calls: 3, booked: 2, paid_customers: 1, plan_customers: 1, one_time_customers: 0, paid90: 450, cancels: 0 },
      rows: [
        { campaign_id: 'c1', campaign: 'Pest Bradenton', platform: 'google_ads', spend: 180, clicks: 25, leads: 4, calls: 2, booked: 2, paid_customers: 1, plan_customers: 1, one_time_customers: 0, paid90: 450, cancels: 0, customers: [{ customer_id: 'cust-99' }] },
        { campaign_id: 'c1', campaign: 'Pest Bradenton', platform: 'google_ads', spend: 120, clicks: 15, leads: 2, calls: 1, booked: 0, paid_customers: 0, plan_customers: 0, one_time_customers: 0, paid90: 0, cancels: 0, customers: [] },
      ],
    });
    const out = await CampaignAdvisor.loadConfirmedOutcomes(new Date('2026-12-20T15:00:00Z'), fakeResults);
    expect(out.ok).toBe(true);
    expect(out.campaigns).toEqual([expect.objectContaining({ campaign_id: 'c1', spend: 300, leads: 6, booked: 2, paid_customers: 1, paid90: 450 })]);
    expect(JSON.stringify(out)).not.toContain('cust-99');

    const failed = await CampaignAdvisor.loadConfirmedOutcomes(new Date('2026-12-20T15:00:00Z'), jest.fn().mockRejectedValue(new Error('boom')));
    expect(failed.ok).toBe(false);
    expect(CampaignAdvisor.confirmedOutcomesSection(failed)).toMatch(/UNAVAILABLE/);
  });

  test('buildAdvisorText includes confirmed paid outcomes and excludes organic SEO/GBP sections', () => {
    const text = CampaignAdvisor.buildAdvisorText(
      new Date('2026-12-20T15:00:00Z'),
      {
        searchTerms: [],
        searchTermsAvailable: true,
        negatives: { ok: true, rows: [] },
        serviceAttribution: [],
        capacity: [],
        targets: { min_roas: 4, max_cpa: 40 },
        budgetLog: [],
        confirmedOutcomes: { ok: true, since: '2026-11-20', until: '2026-12-19', totals: { spend: 300, paid_customers: 1, paid90: 450 }, campaigns: [] },
      },
      [],
    );
    expect(text).toContain('CONFIRMED PAID OUTCOMES');
    expect(text).toContain('"paid90":450');
    expect(text).not.toContain('GOOGLE SEARCH CONSOLE');
    expect(text).not.toContain('GOOGLE BUSINESS PROFILE');
    expect(text).toContain('Analyze paid ad performance only');
  });
});

describe('SEO complete 28d window, dedupe, and Activity link', () => {
  test('resolveCompleteGscWindow aligns 28d vs 28d to last complete synced day', () => {
    const { resolveCompleteGscWindow } = SearchConsole._internals;
    const win = resolveCompleteGscWindow('2026-12-17', 28, new Date('2026-12-20T15:00:00Z'));
    expect(win).toMatchObject({
      days: 28,
      since: '2026-11-20',
      until: '2026-12-17',
      prevSince: '2026-10-23',
      prevUntil: '2026-11-19',
      completeWindow: true,
      hasSyncedData: true,
    });
    // Today's partial day is excluded and falls back to yesterday
    const fallback = resolveCompleteGscWindow('2026-12-20', 28, new Date('2026-12-20T15:00:00Z'));
    expect(fallback.until).toBe('2026-12-19');
    expect(fallback.hasSyncedData).toBe(false);
  });

  test('dedupeSeoRecommendations removes repeats from prior reports and duplicates in current run', () => {
    const prior = [
      { category: 'local', page_or_query: 'https://www.wavespestcontrol.com/pest-control-bradenton-fl/', action: 'Add FAQ block' },
    ];
    const current = [
      { category: 'local', page_or_query: '/pest-control-bradenton-fl/', action: 'Refresh Bradenton FAQ' },
      { category: 'technical', page_or_query: '/termite-sarasota-fl/', action: 'Fix canonical tag' },
      { category: 'technical', page_or_query: '/termite-sarasota-fl/', action: 'Another canonical tweak' },
    ];
    const deduped = SEOAdvisor.dedupeSeoRecommendations(current, prior);
    expect(deduped).toHaveLength(1);
    expect(deduped[0].page_or_query).toBe('/termite-sarasota-fl/');
  });

  test('a synced domain cannot cover another missing a day or a whole comparison window', () => {
    const { domainCoverage } = SearchConsole._internals;
    const main = { date: '2026-12-17', domain: 'wavespestcontrol.com' };
    const spoke = { ...main, domain: 'parrishpestcontrol.com' };
    const previous = [main, spoke].map(row => ({ ...row, date: '2026-12-16' }));
    expect(domainCoverage([spoke, spoke], previous)).toEqual({ syncedDays: 0, previousSyncedDays: 1 });
    expect(domainCoverage([main, spoke], [previous[0]])).toEqual({ syncedDays: 1, previousSyncedDays: 0 });
    expect(domainCoverage([main, spoke], previous)).toEqual({ syncedDays: 1, previousSyncedDays: 1 });
  });

  test('similar actions on two different network homepages are independent', () => {
    const recommendation = { category: 'local', page_or_query: 'https://bradentonflpestcontrol.com/', action: 'Add local FAQ' };
    const other = { ...recommendation, page_or_query: 'https://www.parrishpestcontrol.com/' };
    expect(SEOAdvisor.dedupeSeoRecommendations([other], [recommendation])).toEqual([other]);
    expect(SEOAdvisor.dedupeSeoRecommendations([other, recommendation])).toEqual([other, recommendation]);
  });

  test('repeat self-booking counts as booked but only a new customer or real lead adds a lead', async () => {
    const row = { lead_source: 'organic', funnel_stage: 'booked', self_booked_appointment_id: 'a',
      lead_id: null, lead_date: '2026-12-17', customer_since: '2026-12-17T02:00:00Z' };
    const chain = { select: jest.fn().mockResolvedValue([
      row, { ...row, lead_id: 'linked' }, { ...row, customer_since: '2026-12-17T10:00:00Z' },
    ]) };
    for (const key of ['leftJoin', 'where', 'whereNull', 'whereIn', 'whereRaw']) chain[key] = jest.fn().mockReturnThis();
    const outcomes = await SEOAdvisor.loadOrganicOutcomes('2026-11-20', '2026-12-17', () => chain);
    expect(outcomes.organic).toMatchObject({ leads: 2, booked: 3 });
  });

  test('sendSummary links to SEO Advisor instead of /admin/ads', async () => {
    mockRecordOwnerAlert.mockClear();
    await SEOAdvisor.sendSummary({
      date: '2026-12-20',
      grade: 'B',
      overall_assessment: 'Local SWFL buyer clicks rose.',
      recommendations: [{ priority: 'high', action: 'Improve Venice termite CTA' }],
      page2_opportunities: [],
    });
    expect(mockRecordOwnerAlert).toHaveBeenCalledTimes(1);
    const [, payload] = mockRecordOwnerAlert.mock.calls[0];
    expect(payload.link).toBe('/admin/seo?workspace=command&view=advisor');
    expect(payload.text).toContain('/admin/seo?workspace=command&view=advisor');
    expect(payload.text).not.toContain('/admin/ads');
  });
});


describe('weekly SEO evidence', () => {
  const query = {
    where: jest.fn().mockReturnThis(), orderBy: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(), select: jest.fn().mockResolvedValue([]),
    then: (resolve) => resolve([]),
  };
  const summary = (syncedDays) => ({
    period: { days: 28, since: '2026-11-20', until: '2026-12-17', syncedDays, previousSyncedDays: 28 },
    current: { clicks: 140, impressions: 1000, ctr: 0.14, nonbrandClicks: 120 },
    change: { clicks: -17, impressions: 5 },
    topQueries: [], topPages: [], opportunities: [], devices: [], cwv: [], indexIssues: [], declining: [],
  });
  const oldKey = process.env.OPENAI_API_KEY;
  beforeEach(() => {
    process.env.OPENAI_API_KEY = 'mocked-dispatch-only';
    dispatchWithFallback.mockReset();
    db.mockReturnValue(query);
    jest.spyOn(SEOAdvisor, 'storeReport').mockResolvedValue();
    jest.spyOn(SEOAdvisor, 'sendSummary').mockResolvedValue();
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (oldKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = oldKey;
  });

  test('missing one day suppresses the comparison and skips the provider', async () => {
    jest.spyOn(SearchConsole, 'getPerformanceSummary').mockResolvedValue(summary(27));
    const report = await SEOAdvisor.generateWeeklyReport();
    expect(SearchConsole.getPerformanceSummary).toHaveBeenCalledWith(28, null, { completeWindow: true });
    expect(report).toMatchObject({ grade: 'N/A', partial: true, data_window: { syncedDays: 27 } });
    expect(report.facts.sitewide.changes).toBeNull();
    expect(dispatchWithFallback).not.toHaveBeenCalled();
    expect(SEOAdvisor.storeReport).toHaveBeenCalledWith(report);
    expect(SEOAdvisor.sendSummary).not.toHaveBeenCalled();
  });

  test('saved dates, clicks and comparison come from the measured window', async () => {
    jest.spyOn(SearchConsole, 'getPerformanceSummary').mockResolvedValue(summary(28));
    dispatchWithFallback.mockResolvedValue({ ok: true, json: {
      grade: 'B', overall_assessment: 'Check local demand.', period: 'wrong',
      key_metrics: { totalClicks: 0, clicksChange: '-59%' },
    } });
    const report = await SEOAdvisor.generateWeeklyReport();
    expect(report.period).toBe('2026-11-20 to 2026-12-17');
    expect(report.key_metrics).toMatchObject({ totalClicks: 140, clicksChange: '-17%', impressionsChange: '5%' });
    expect(SEOAdvisor.storeReport).toHaveBeenCalledWith(report);
  });
});
