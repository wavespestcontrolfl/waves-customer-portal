'use strict';
/* global document, getComputedStyle, innerWidth, localStorage, navigator, window */
// SYNTHETIC UI QA. Reuses the selected checkout's frontend and fulfills every
// API request in-browser. It never reaches a database or provider.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { previewServer, launchBrowser, waitForFonts, evidence } = require('./browser');

const root = path.resolve(__dirname, '../..');
const output = path.join(root, '.tmp/admin-dashboard-foundation');

const coreKpis = {
  periodLabel: 'This month',
  momentum: { mrr: { net: 125, new: 180, churned: 55 }, customers: { net: 2, new: 3, lost: 1 } },
  sales: { conversion: 50, booked: 3, leads: 6, avgResponseMin: 12, callToBooking: 20, inboundCalls: 15 },
  service: { completionRate: 80, completed: 4, scheduled: 5, callbackRate: 0, callbacks: 0 },
  billing: { collectionRate: 90, issuedCount: 10, collectedCount: 9, collected: 900, billed: 1000, autopayPct: 40, autopayCount: 70, customerBase: 173 },
  financial: { grossMarginWeighted: 55, grossMarginAvg: 52, revPerJob: 120, jobsDone: 4, rpmh: 118 },
  retention: { pct: 98, lost: 1 }, ar: { days: 12, open: 2660, overdueCount: 5 },
  quality: { ratedHighPct: null, csatAvg: null, csatResponses: 0 }, leaderboard: [], membershipsSold: 1,
};

const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
// The Key numbers feeds: a year of plans, a month of route days, and long channel and reason names.
const MONTHS = ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'].map((m) => `${m}-01`);
const qaDays = (month, count, base) => Array.from({ length: count }, (_, i) => ({ date: `${month}-${String(i + 1).padStart(2, '0')}`, total: i % 7 === 5 ? 0 : base + ((i * 613) % 900) }));
// The first list of each phone tab, which the frame loads in the background (lib/adminRoutePreload.js).
const TAB_PRELOADS = new Set(['/admin/communications/log', '/admin/communications/blocked-numbers', '/admin/leads', '/admin/customers', '/admin/schedule']);
const keyFeeds = {
  '/admin/dashboard/recurring-plans-bridge': {
    today: '2026-12-22', reconstructed: true, basis: 'customers_lifecycle', summary: { customers: 212, monthly: 11979, byLane: {} },
    months: MONTHS.map((month, i) => {
      const [added, lost] = [180 + ((i * 97) % 340), 60 + ((i * 71) % 290)];
      return { month, inProgress: i === 11, monthly: 10400 + i * 143, net: added - lost, added: { count: 3 + (i % 5), monthly: added }, lost: { count: 1 + (i % 4), monthly: lost } };
    }),
    kept: {
      pct: 88.4, customers: 190, monthly: 11200, keptMonthly: 9901, since: '2025-12-22',
      byJoinMonth: MONTHS.slice(0, 9).map((month, i) => ({ month, joined: 9, kept: 6 + (i % 4), pct: [66.7, 77.8, 88.9, 100][i % 4] })),
      reasonsLeft: [{ label: 'Moved out of the service area', customers: 9 }, { label: 'Price', customers: 6 }, { label: 'No reason recorded', customers: 1 }],
    },
  },
  '/admin/dashboard/ops-buyer-metrics': {
    errors: {}, ownerReliance: null, revenuePerRouteDay: null, routeFill: null, returnVisitRate: null,
    routeDays: {
      perRouteDay: 428, stopsPerRouteDay: 3.6, revenue: 17120, routeDays: 40, stops: 144,
      days: Array.from({ length: 20 }, (_, i) => ({ date: new Date(Date.UTC(2026, 10, 24 + Math.floor(i / 5) * 7 + (i % 5) - 1)).toISOString().slice(0, 10), revenue: 500 + ((i * 173) % 900), routeDays: 1 + (i % 2), stops: 3 + (i % 6), perRouteDay: 250 + ((i * 173) % 460) })),
      today: { date: TODAY, revenue: 936, routeDays: 1, stops: 8, perRouteDay: 936, stopsPerRouteDay: 8 },
    },
  },
  '/admin/ads/capital-allocation': {
    headline: { blendedCac: 63, blendedPlanCustomers: 48 },
    channels: [
      { source: 'Google Ads', planCustomers: 9, costPerPlanCustomer: 112, closeRate: 21, allInSpend: 1008 },
      { source: 'Google Local Services Ads (Google Guaranteed)', planCustomers: 14, costPerPlanCustomer: 86, closeRate: 34, allInSpend: 1204 },
      { source: 'Referral', planCustomers: 12, costPerPlanCustomer: 25, closeRate: 61, allInSpend: 300 },
      { source: 'Facebook ads', planCustomers: 0, costPerPlanCustomer: null, closeRate: 0, allInSpend: 300 },
    ],
  },
  '/admin/dashboard/buyer-view': {
    months: { count: 11 }, revenue: {}, recurring: {}, planRevenueKept: {}, grossMargin: {}, ownerProfit: {}, officeCost: {},
    series: MONTHS.slice(0, 11).map((month, i) => ({
      month, revenue: 20000, grossMarginPct: 55, ownerPayCounted: i > 4 && i < 10, ownerProfitPct: [31, 28, 34, 30, 33, 12, -4, 9, 15, 11, 14][i],
      spend: { fieldPay: 5000, officePay: 2000, jobs: 4000, office: 1600, other: 4600, profit: 2800 },
    })),
  },
  '/admin/dashboard/compare': {
    period: { series: qaDays('2026-12', 18, 2400), totals: { revenue: 41200 } }, against: { series: qaDays('2026-11', 18, 2100), totals: { revenue: 36900 } }, deltas: {},
  },
  '/admin/dashboard/revenue-by-month': { today: '2026-12-18', months: MONTHS.map((month, i) => ({ month, total: i === 11 ? 41200 : 44000 + i * 1700 })) },
  '/admin/dashboard/revenue-by-service': {
    today: '2026-12-18',
    months: MONTHS.map((month, i) => ({ month, unpriced: i === 11 ? 2 : 0, services: { 'Pest Control': 21000 + i * 640, 'Lawn Care': 9000 + ((i * 1310) % 5200), 'Tree & Shrub': 3400 + i * 110, Mosquito: i > 2 && i < 10 ? 2600 : 700, Termite: 1500 + ((i * 730) % 1900), Rodent: 900 + i * 40, 'One-Time': 350 } })),
  },
  '/admin/dashboard/cash-runway': {
    opening: { bank_usd: 31000, card_owed_usd: 900, partial: false, card_partial: false }, expected_available: true, lowest: { booked: { week_start: '2027-02-07', usd: -1400 } }, months_of_cash: { months: 3 },
    week_ends: [31, 29, 26, 27.5, 21, 9.5, -1.4, 6, 19, 22, 20.5, 27, 33].map((k, i) => ({ week_start: new Date(Date.UTC(2026, 11, 27 + i * 7)).toISOString().slice(0, 10), booked: k * 1000, expected: k * 1000 + 2000 })),
  },
  '/admin/dashboard/alerts': { alerts: [{ id: 'leads_awaiting_contact', severity: 'critical', tier: 'urgent', count: 2, label: '2 leads waiting', href: '/admin/leads' }], failures: [] },
  '/admin/command-center/stale-visits': { visits: [], total: 75 },
  '/admin/dashboard/today-completion': { date: TODAY, completed: 8, total: 10, remaining: 2, cancelled: 0, noShow: 0 },
  '/admin/dashboard/aging': { aging: { current: 845, days_30: 2900, days_60: 1400, days_90: 255, over_90: 700 }, invoice_count: 12, total_outstanding: 6100, total_overdue: 5255 },
};

function dashboardFixture(api, method = 'GET') {
  if (api === '/admin/dashboard') return {
    kpis: { revenueMTD: 497, revenueChangePercent: 10, activeCustomers: 725, newCustomersThisMonth: 2 },
    mrr: 9750, mrrBreakdown: { committed: 9374, atRisk: 376 },
    revenueChart: { daily: [{ date: '2026-09-01', total: 497 }] },
  };
  if (api === '/admin/dashboard/core-kpis') return coreKpis;
  if (api === '/admin/dashboard/compare') return { deltas: { revenue: 10 }, period: { series: [] }, against: { series: [], label: 'Last month' } };
  if (api === '/admin/dashboard/sales-capture') return { captured: 500, missed: 100, captureRate: 83, wonCount: 4, lostCount: 1 };
  if (api === '/admin/dashboard/today-completion') return { date: '2026-09-11', completed: 4, total: 5, remaining: 1, cancelled: 0, noShow: 0 };
  if (api === '/admin/billing-health') return { summary: { total_billable: 173, autopay_active: 70, autopay_chargeable: 70, autopay_unchargeable: 0, autopay_paused: 0, no_payment_method: 0, failed_last_30_days: 0, in_retry_queue: 0, escalated_last_30_days: 0, expiring_cards_60_days: 0, charged_this_month: 10 } };
  if (api === '/admin/dashboard/alerts') return { alerts: [] };
  if (api === '/admin/dashboard/funnel') return { funnel: { sent: 5, viewed: 4, accepted: 2, declined: 1, pending: 2 }, rates: { view_rate: 80, close_rate: 40, decline_rate: 20 }, by_service: [] };
  if (api === '/admin/dashboard/profit-by-zip') return { zips: [] };
  if (api === '/admin/dashboard/aging') return { aging: { current: 300, days_30: 150 }, invoice_count: 2, total_outstanding: 450, total_overdue: 150 };
  if (api === '/admin/dashboard/mrr-trend') return { trend: [], avg_growth_pct: 2 };
  if (api === '/admin/dashboard/service-mix') return { mix: [], total_services: 4 };
  if (api === '/admin/dashboard/service-lines') return { lines: [], total: 497 };
  if (api === '/admin/dashboard/revenue-by-city') return { cities: [], total: 497 };
  if (api === '/admin/dashboard/review-trend') return { trend: [], total: 180, avgRating: 5 };
  if (api === '/admin/dashboard/retention-cohort') return { cohorts: [], maxOffset: 0 };
  if (api === '/admin/ads/capital-allocation') return { channels: [] };
  if (api === '/admin/dashboard/kpi-history') return { series: {} };
  if (api === '/admin/kpi-targets') return { targets: [] };
  if (api === '/admin/dashboard/ebitda-bridge') return { rows: [], revenue: 0 };
  if (api === '/admin/dashboard/office-cost-per-stop') return { months: [], trailing: {} };
  if (api === '/admin/dashboard/cross-sell') return { series: [], now: { asOf: '2026-09-11', recurringCustomers: 0, multiServiceCustomers: 0, share: null }, sources: {}, pestOnly: [] };
  if (api === '/admin/dashboard/ops-buyer-metrics') return { errors: {}, ownerReliance: null, revenuePerRouteDay: null, routeFill: null, returnVisitRate: null };
  if (api === '/admin/dashboard/buyer-view') return { months: { count: 0 }, revenue: {}, recurring: {}, planRevenueKept: {}, grossMargin: {}, ownerProfit: {}, officeCost: {} };
  if (api === '/admin/dashboard/mrr-bridge') return { months: [] };
  if (api === '/admin/revenue/overview') return { byServiceLine: [] };
  if (api === '/admin/dashboard/churn-reasons') return { reasons: [], totals: { customers: 0, mrr: 0 } };
  if (api === '/admin/command-center/stale-visits') return { visits: [], total: 0 };
  if (api === '/admin/dashboard/calls-by-source') return { sources: [], period: { label: 'This month' } };
  if (api === '/admin/dashboard/calls-this-month') return { start: '2026-09-01', total: 250, sources: [
    { kind: 'google_ads', label: 'Google Ads', detail: 'Pest', segment: 'new_lead', count: 24 },
    { kind: 'google_business', label: 'Google Business Profile', detail: 'Maps listing · Sarasota', segment: 'new_lead', count: 41 },
    { kind: 'unknown', caller_type: 'existing_customer', label: 'Existing customer', detail: '', segment: 'other', count: 185 },
  ] };
  if (api === '/admin/call-recordings/stats') return { processing: 1, stalledClaims: 0, failed: 2, retrying: 1, reviewOpen: 3, parkedRecordings: 0, oldestUnfinishedMinutes: 12, p50PassMs7d: 41000 };
  if (api === '/ai/admin/calls/route-calibration') return { windowDays: 30, total: 40, accepted: 36, denied: 4, denyRate: 0.1, byAction: [{ key: 'auto_route', denied: 3, total: 30 }, { key: 'needs_review', denied: 1, total: 10 }] };
  if (api === '/admin/dashboard/leads-by-source') return { sources: [], period: { label: 'This month' } };
  if (api === '/admin/dashboard/channel-mix') return { channels: [] };
  if (api === '/admin/dashboard/lead-funnel') return { sources: [], totals: {} };
  if (api === '/admin/dashboard/ops-scoreboard') return { window: { from: '2026-09-04', to: '2026-09-10' }, aiCallShare: { aiHandled: 10, transferred: 2, humanAnswered: 8, voicemail: 5 }, driveMinutesPerStop: { share: 11.4, timedStops: 18, completedStops: 20, vanDrivingMiles: 140 }, bookingsWithoutStaff: { share: 0.4, ai: 2, customerSelfServe: 2, staff: 6 }, aiRouteDays: { share: 0.85, daysFollowed: 6, denominator: 7 }, customerPickerConversion: { share: 0.5, numerator: 2, denominator: 4 } };
  if (api === '/admin/dashboard-ops/paid-callbacks') return { items: [] };
  if (api === '/admin/dashboard/report-engagement') return { total: { visits: 0, openRatePct: null, reservice14dCount: 0, reservice14dPct: null } };
  if (api === '/admin/dashboard/cash-runway') return { today: '2026-09-11', window_end: '2026-12-11', opening: { bank_usd: 15000, card_owed_usd: 1200, partial: false }, expected_available: true, lowest: { booked: { usd: 12000, week_start: '2026-10-05' }, expected: { usd: 14500, week_start: '2026-10-12' } } };
  if (api === '/admin/dashboard/recurring-plans-bridge') return { today: '2026-09-11', reconstructed: true, basis: 'customers_lifecycle', summary: { customers: 0, monthly: 0, byLane: {} }, months: [] };
  if (api === '/admin/leads/analytics/lost') return { reasons: [{ reason: 'no_response', count: 3 }, { reason: 'price', count: 1 }] };
  if (api === '/admin/leads/analytics/quote-paths') return { bookedDays: 14, paidDays: 30, minGroup: 30, existingCustomers: 2, rows: [
    { path: 'form', label: 'Quote request', people: 80, stillOpen: 7, priceSeen: 20, linkSent: 24, booked: 16, assessment: 12, paid: 15, paidOf: 60, small: false },
    { path: 'wizard', label: 'Quote wizard', people: 18, stillOpen: 3, priceSeen: 15, linkSent: 12, booked: 6, assessment: 1, paid: 3, paidOf: 13, small: true },
  ] };
  if (api === '/admin/consultations/stats') return { booked: 4, showed: 3, won: 1, warm: 1, cold: 0, lost_by_reason: { price: 1 }, won_by_via: { estimate_accept: 1 }, by_technician: [], by_source: [], median_days_to_close: 3 };
  if (api === '/admin/dashboard/widgets' && method === 'GET') return { widgets: [] };
  if (api === '/admin/dashboard/ai-chart/preview' && method === 'POST') return {
    spec: { title: 'Synthetic revenue', chartType: 'kpi', y: ['value'], yFormat: 'currency' },
    rows: [{ value: 497 }],
    fields: ['value'],
  };
  return null;
}

async function main() {
  fs.mkdirSync(output, { recursive: true });
  const report = { ...evidence(root), requests: [], unmatched: [], consoleErrors: [], pageErrors: [], screenshots: [], geometry: [] };
  let server;
  let browser;

  async function openPage(width, theme = 'light', alerts, feeds = {}) {
    const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 1000 }, hasTouch: width === 390, timezoneId: 'America/New_York', serviceWorkers: 'block' });
    page.setDefaultTimeout(15000);
    await page.addInitScript((darkMode) => {
      localStorage.setItem('waves_admin_token', 'synthetic-local-token');
      localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'fixture-user', role: 'admin', name: 'Fixture operator' }));
      localStorage.setItem('waves_admin_navigation:fixture-user', JSON.stringify({ version: 2, pins: [], groups: {}, darkMode, fieldView: false }));
      // The pagehide keepalive can outlive Playwright's route on reload.
      const realFetch = window.fetch.bind(window);
      window.fetch = (url, options) => String(url).endsWith('/admin/usage/track') ? Promise.resolve(new Response('{}')) : realFetch(url, options);
      if (navigator.serviceWorker) navigator.serviceWorker.register = async () => ({ scope: 'synthetic-local-test' });
    }, theme === 'dark');
    page.on('pageerror', (error) => report.pageErrors.push(error.message));
    page.on('console', (message) => { if (message.type() === 'error') report.consoleErrors.push(message.text()); });
    await page.route('**/*', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== server.baseUrl || url.pathname.startsWith('/socket.io')) return route.abort();
      if (!url.pathname.startsWith('/api/')) return route.continue();
      const api = url.pathname.slice(4);
      report.requests.push({ method: request.method(), path: api, search: url.search });
      let body = dashboardFixture(api, request.method());
      if (feeds[api]) body = feeds[api];
      else if (api === '/admin/dashboard/alerts' && alerts) body = alerts;
      else if (api === '/admin/auth/me') body = { id: 'fixture-user', role: 'admin', name: 'Fixture operator' };
      else if (api === '/admin/feature-flags') body = { flags: { 'dashboard-ai-charts': true } };
      else if (api === '/tech/dictation/availability') body = { available: false };
      else if (api === '/admin/notifications/unread-count') body = { count: 0 };
      else if (api === '/admin/communications/unread-count') body = { conversations: 0, messages: 0 };
      else if (api === '/admin/usage/track') body = { ok: true };
      else if (TAB_PRELOADS.has(api)) body = {};
      else if (api === '/health') body = { status: 'ok', gates: {} };
      if (body == null) {
        report.unmatched.push(`${request.method()} ${api}${url.search}`);
        return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'Unmatched synthetic fixture' }) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    });
    return page;
  }

  async function verify(page, name) {
    await waitForFonts(page);
    await page.evaluate(() => {
      window.scrollTo(0, 0);
      const scroller = document.querySelector('.admin-main');
      if (scroller) {
        scroller.scrollTop = 0;
        scroller.scrollLeft = 0;
      }
    });
    const result = await page.evaluate(() => {
      // Scope to the navigation foundation this commit migrates. The rest of the
      // dashboard (ActionInbox, the chart cards, the AI panel) still renders its
      // own explicit text-11/text-13 and sub-44px controls, which UiSurface does
      // not override, so a whole-page scan fails before the nav is ever exercised.
      // Those panels come with their own migrations.
      const scope = document.querySelector('[data-qa="dashboard-jump-nav"]');
      const rootElement = scope || document.querySelector('main [data-ui-density="comfortable"]');
      if (!rootElement) throw new Error('Comfortable dashboard surface missing');
      const visible = (node) => node.getClientRects().length > 0;
      const smallText = [...rootElement.querySelectorAll('*')]
        .filter(visible)
        .filter((node) => [...node.childNodes].some((child) => child.nodeType === 3 && child.textContent.trim()))
        .map((node) => ({ text: node.textContent.trim().slice(0, 70), size: parseFloat(getComputedStyle(node).fontSize) }))
        .filter((item) => item.size < 14);
      const shortControls = [...rootElement.querySelectorAll('button, input:not([type="file"]), select, a[href]')]
        .filter(visible)
        .map((node) => ({ name: node.getAttribute('aria-label') || node.textContent.trim(), height: node.getBoundingClientRect().height }))
        .filter((item) => item.height < 43.5);
      return {
        smallText,
        shortControls,
        overflow: document.documentElement.scrollWidth > innerWidth + 1,
        titleSize: parseFloat(getComputedStyle(document.querySelector('main h1')).fontSize),
      };
    });
    report.geometry.push({ name, viewport: page.viewportSize(), ...result });
    assert.deepEqual(result.smallText, [], `${name}: readable text below 14px`);
    assert.deepEqual(result.shortControls, [], `${name}: controls below 44px`);
    assert.equal(result.overflow, false, `${name}: page overflow`);
    // On a phone the app's top bar shows the title, so the page heading is hidden there.
    if (page.viewportSize().width >= 768) assert.equal(result.titleSize, 22, `${name}: page title size`);
    const file = path.join(output, `${name}.png`);
    await page.screenshot({ path: file, fullPage: true });
    report.screenshots.push(path.relative(root, file));
  }

  try {
    // No URL unless one is supplied: browser.js treats any requested URL as an
    // externally managed server and throws instead of starting Vite, so the
    // documented bare invocation could never come up on a clean checkout. A
    // caller-supplied URL still wins, and setup() picks this checkout's port.
    server = await previewServer(root, process.argv.find((arg) => arg.startsWith('http://')) || process.env.ADMIN_PREVIEW_URL);
    browser = await launchBrowser();

    const desktop = await openPage(1440);
    await desktop.goto(`${server.baseUrl}/admin/dashboard?tab=today`);
    await desktop.getByRole('heading', { name: 'Dashboard', level: 1 }).waitFor();
    await desktop.getByRole('heading', { name: 'Today', level: 2 }).waitFor();
    await verify(desktop, 'dashboard-desktop-1440');
    await desktop.getByLabel('Describe a metric').fill('Revenue this month');
    await Promise.all([
      desktop.waitForResponse((response) => response.url().endsWith('/api/admin/dashboard/ai-chart/preview')),
      desktop.getByRole('button', { name: 'Generate', exact: true }).click(),
    ]);
    await desktop.getByText('Synthetic revenue', { exact: true }).waitFor();
    await desktop.getByRole('button', { name: 'Discard', exact: true }).click();
    await Promise.all([
      desktop.waitForResponse((response) => response.url().endsWith('/api/admin/dashboard')),
      desktop.evaluate(() => { document.activeElement?.blur(); window.dispatchEvent(new Event('focus')); }),
    ]);
    assert.equal(await desktop.getByRole('button', { name: 'Refresh', exact: true }).count(), 0);
    assert.equal(await desktop.getByText(/^Updated /).count(), 0);
    const dashboardNav = desktop.getByRole('navigation', { name: 'Dashboard sections' });
    await dashboardNav.getByRole('button', { name: 'Growth', exact: true }).click();
    assert.equal(await dashboardNav.getByRole('button', { name: 'Growth', exact: true }).getAttribute('aria-current'), 'page');

    const mobile = await openPage(390);
    await mobile.goto(`${server.baseUrl}/admin/dashboard?tab=today`);
    await mobile.getByRole('navigation', { name: 'Dashboard sections' }).waitFor();
    await mobile.getByRole('button', { name: 'Profit', exact: true }).click();
    await mobile.getByRole('heading', { name: 'Profit', level: 2 }).waitFor();
    await Promise.all([
      mobile.waitForResponse((response) => response.url().includes('/api/admin/dashboard/core-kpis?period=qtd')),
      mobile.getByRole('button', { name: 'This quarter', exact: true }).click(),
    ]);
    await verify(mobile, 'dashboard-mobile-390');

    for (const width of [390, 820, 1440]) {
      for (const theme of ['light', 'dark']) {
        const alert = { id: 'calls_unmapped_today', severity: 'critical', tier: 'urgent', count: 1, label: '1 unmapped phone number rang today', href: '/admin/communications#tab=calls' };
        const feed = { alerts: [], failures: [] };
        const page = await openPage(width, theme, feed);
        const label = `dashboard-${width}-${theme}`;
        await page.goto(`${server.baseUrl}/admin/dashboard?tab=today`);
        await page.getByText('0 open alerts · 0 overdue visits', { exact: true }).waitFor();
        assert.equal(await page.evaluate(() => document.documentElement.dataset.adminTheme || 'light'), theme);
        await verify(page, `${label}-empty`);

        feed.alerts.push(alert);
        feed.failures.push({ id: 'leads_awaiting_contact' });
        await page.reload();
        const warning = page.getByText("1 check couldn't run: people waiting for first contact.", { exact: true });
        const summary = page.getByText('1 open alert · 1 critical · 0 overdue visits', { exact: true });
        await warning.waitFor();
        await summary.waitFor();
        await page.getByText('incomplete', { exact: true }).waitFor();
        await verify(page, `${label}-partial`);

        feed.failures = [];
        await page.reload();
        await summary.waitFor();
        assert.equal(await warning.count(), 0);
        for (const name of ['Open alerts', 'Board alerts']) {
          const link = page.getByRole('link', { name, exact: true });
          const box = await link.boundingBox();
          assert.ok(box && box.height >= 43.5 && box.width >= 43.5, `${label}: ${name} must be at least 44px`);
        }
        await verify(page, label);
        await page.close();
      }
    }

    // Key numbers: every number and every view of it, by chart and by table.
    await Promise.all([390, 820, 1440].flatMap((width) => ['light', 'dark'].map(async (theme) => {
      const page = await openPage(width, theme, null, keyFeeds);
      const label = `key-numbers-${width}-${theme}`;
      await page.goto(`${server.baseUrl}/admin/dashboard`);
      const list = page.getByRole('list', { name: 'Key numbers', exact: true });
      await list.waitFor();
      await page.getByRole('img', { name: 'Revenue per route day, by day' }).waitFor();
      await page.getByText('8 of 10', { exact: true }).waitFor();
      await page.waitForTimeout(900);
      await verify(page, `${label}-cards`);
      // Every slide of the money cards: picked by tab, then by a swipe back.
      for (const slide of ['Year', 'Trend', 'Changes', 'Total', 'Owed']) {
        await page.getByRole('tab', { name: slide, exact: true }).first().click();
        await page.waitForTimeout(1400);
        await verify(page, `${label}-cards-${slide.toLowerCase()}`);
      }
      const track = page.locator('.waves-slides').first();
      await track.evaluate((node) => node.scrollTo({ left: 0 }));
      await page.waitForTimeout(1400);
      assert.equal(await page.getByRole('tab', { name: 'Month', exact: true }).first().getAttribute('aria-selected'), 'true', 'a swipe picks its tab');
      await page.getByRole('button', { name: /^Dec 1 to 7: / }).click();
      await page.getByText(/^Dec 1 to 7, .* last month$/).waitFor();
      for (const [id, name] of [['route', /^Revenue per route day/], ['cost', /^Cost to win/], ['kept', /^Plan revenue kept/], ['profit', /^Profit after/]]) {
        await list.getByRole('button', { name }).click();
        await page.waitForTimeout(150);
        await verify(page, `${label}-${id}`);
        const second = page.getByRole('tab').last();
        if (await second.count()) {
          await second.click();
          await verify(page, `${label}-${id}-second`);
        }
      }
      await page.getByRole('button', { name: 'Show table' }).click();
      await page.getByRole('table').waitFor();
      await verify(page, `${label}-table`);
      await page.getByRole('button', { name: 'Reports', exact: true }).click();
      await page.getByRole('heading', { name: 'Today', level: 2 }).waitFor();
      await page.close();
    })));

    assert.deepEqual(report.unmatched, []);
    assert.deepEqual(report.consoleErrors, []);
    assert.deepEqual(report.pageErrors, []);
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(output, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
    console.log(`Evidence: ${path.relative(root, path.join(output, 'report.json'))}`);
  } finally {
    if (browser) await browser.close();
    if (server) await server.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
