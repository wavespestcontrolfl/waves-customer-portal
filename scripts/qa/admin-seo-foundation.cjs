'use strict';
/* global document, getComputedStyle, innerWidth, localStorage, navigator, window */
// SYNTHETIC UI QA. Every API request is fulfilled in-browser; no database or
// external SEO provider is contacted.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { previewServer, launchBrowser, waitForFonts, evidence } = require('./browser');

const root = path.resolve(__dirname, '../..');
const output = path.join(root, '.tmp/admin-seo-foundation');

const prospect = {
  id: 17,
  target_domain: 'publisher.example',
  target_url: 'https://publisher.example/resources',
  target_page: 'https://www.wavespestcontrol.com/pest-control',
  anchor_planned: 'pest control guide',
  link_type: 'editorial',
  priority: 'medium',
  status: 'prospect',
  indexing_status: 'not_checked',
  domain_rating: 42,
  outreach_status: 'drafted',
  outreach_to_email: 'editor@publisher.example',
  outreach_subject: 'Waves resource suggestion',
  outreach_body: 'A concise, synthetic outreach draft.',
};
const geoPins = Array.from({ length: 25 }, (_, index) => ({
  pin_row: Math.floor(index / 5),
  pin_col: index % 5,
  latitude: 27.49 + Math.floor(index / 5) * 0.002,
  longitude: -82.57 + (index % 5) * 0.002,
  map_pack_rank: (index % 20) + 1,
  address_label: `Synthetic grid point ${index + 1}`,
  top_competitors: [],
}));

function seoFixture(api, method) {
  if (api === '/admin/seo/ai-overview') return {
    total: 2, checked: 2, withAIO: 2, withSources: 1, wavesCited: 0,
    results: [], citationCounts: { 'publisher.example': 1 },
    quickWins: [{ keyword: 'termite control venice', city: 'Venice', sources: [{ domain: 'publisher.example' }] }],
  };
  if (api === '/admin/seo/weekly-clicks') return {
    weeks: [['2026-11-30', '2026-12-06', 212], ['2026-12-07', '2026-12-13', 250], ['2026-12-14', '2026-12-20', 304]].map(([start, end, clicks]) => ({ start, end, clicks })),
  };
  if (api === '/admin/seo/rankings?days=7') return {
    summary: { total: 3, checked: 2, onPageOne: 1, inMapPack: 1, improving: 1, declining: 0, stable: 0 },
    rankings: [
      { id: 'kw-1', keyword: 'pest control bradenton', currentPosition: 3, previousPosition: 4, delta: 1, movement: 'improving', mapPackPosition: 2, checkedOn: '2026-12-20', service_category: 'pest_control', primary_city: 'Bradenton', history: [] },
      { id: 'kw-2', keyword: 'termite control venice', currentPosition: null, previousPosition: null, delta: null, movement: 'unranked', mapPackPosition: null, checkedOn: '2026-12-20', service_category: 'termite', primary_city: 'Venice', history: [] },
      { id: 'kw-3', keyword: 'lawn care sarasota', delta: null, movement: 'unchecked', checkedOn: null, service_category: 'lawn_care', primary_city: 'Sarasota', history: [] },
    ],
  };
  if (api === '/admin/seo/backlinks') return {
    total: 1, critical: 0, warning: 0, clean: 1, citationStats: { total: 1, active: 1 },
    velocity: { new_7d: 1, lost_7d: 0, net_7d: 1, trend: 'growing' },
    anchorDistribution: { branded: 1 }, recentToxic: [], snapshots: [], recentlyLost: [],
    citationGaps: [], llmStats: { measured: 1, total: 1, citationRate: 100, mentionRate: 100 },
  };
  if (api === '/admin/seo/advisor') return { recommendations: [], generatedAt: '2026-09-11T12:00:00Z' };
  if (api === '/admin/seo/sync-health') return { providers: [], warnings: [], lastSync: null };
  if (api === '/admin/seo/refresh-audit?limit=200') return { items: [], pages: [] };
  if (api.startsWith('/admin/seo/rankings-monitor?period=')) return { rows: [], annotations: [], summary: {} };
  if (api === '/admin/seo/geo-grid') return { offices: [{ id: 'bradenton', name: 'Bradenton' }], keywords: ['pest control'], gridSize: 5, scanning: false };
  if (api === '/admin/seo/geo-grid/named-searches') return { searches: [], weeklyScanBlockedBy: ['GATE_GEO_GRID'] };
  if (api.startsWith('/admin/seo/geo-grid/heatmap?')) return { pins: geoPins, center: { lat: 27.49, lng: -82.57 }, gridSize: 5 };
  if (api === '/admin/seo/llm-mentions') return {
    summary: { queriesTracked: 0, platforms: [] }, benchmark: null, entity: null,
    byPlatform: [], trend: [], citedPages: [], competitors: [], grid: [],
  };
  if (api.startsWith('/admin/seo/site-rollup?')) return { sites: [], totals: {} };
  if (api.startsWith('/admin/analytics/')) return { data: [], totals: {}, profiles: [], warnings: [], blended: {}, conversions: {} };
  if (api === '/admin/seo/audit') return { hasData: false };
  if (api.startsWith('/admin/backlink-agent/prospects/stats')) return { total: 1, byStatus: { prospect: 1 }, indexingRate: 0 };
  if (api.startsWith('/admin/backlink-agent/prospects?') || api === '/admin/backlink-agent/prospects') return { items: [prospect] };
  if (api === '/admin/backlink-agent/prospects/verify') return { ok: true };
  if (api.includes('/outreach/draft') && method === 'POST') return { ok: true };
  if (api.startsWith('/admin/backlink-agent/')) return { items: [], rows: [], domains: [], stats: {}, policy: {}, queue: [] };
  return undefined;
}

async function main() {
  fs.mkdirSync(output, { recursive: true });
  const report = { ...evidence(root), requests: [], fallbackFixtures: [], blockedExternal: [], consoleErrors: [], pageErrors: [], screenshots: [], geometry: [] };
  let server;
  let browser;

  async function openPage(width) {
    const page = await browser.newPage({ viewport: { width, height: 1000 }, timezoneId: 'America/New_York', serviceWorkers: 'block' });
    page.setDefaultTimeout(20000);
    await page.addInitScript(() => {
      localStorage.setItem('waves_admin_token', 'synthetic-local-token');
      localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'fixture-user', role: 'admin', name: 'Fixture operator' }));
      if (navigator.serviceWorker) navigator.serviceWorker.register = async () => ({ scope: 'synthetic-local-test' });
    });
    page.on('pageerror', (error) => report.pageErrors.push(error.message));
    page.on('console', (message) => { if (message.type() === 'error') report.consoleErrors.push(`${message.text()} @ ${message.location().url}`); });
    await page.route('**/*', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== server.baseUrl) {
        report.blockedExternal.push(url.origin);
        return route.abort();
      }
      if (url.pathname.startsWith('/socket.io')) return route.abort();
      if (!url.pathname.startsWith('/api/')) return route.continue();
      const api = url.pathname.slice(4);
      report.requests.push({ method: request.method(), path: api, search: url.search });
      let body = seoFixture(`${api}${url.search}`, request.method());
      if (api === '/admin/auth/me') body = { id: 'fixture-user', role: 'admin', name: 'Fixture operator' };
      else if (api === '/admin/feature-flags') body = { flags: {} };
      else if (api === '/admin/notifications/unread-count') body = { count: 0 };
      else if (api === '/admin/communications/unread-count') body = { conversations: 0, messages: 0 };
      else if (api === '/tech/dictation/availability') body = { available: false };
      else if (api === '/admin/usage/track') body = { ok: true };
      // A phone warms the first list of each bottom tab: answered with nothing.
      else if (api === '/admin/communications/log') body = { messages: [], page: 1, hasMore: false };
      else if (api === '/admin/communications/blocked-numbers') body = { numbers: [] };
      else if (api === '/admin/leads') body = { leads: [], total: 0 };
      else if (api === '/admin/customers') body = { customers: [], total: 0, totalPages: 1 };
      else if (api === '/admin/schedule') body = { date: url.searchParams.get('date'), services: [], technicians: [] };
      else if (api === '/health') body = { status: 'ok', gates: {} };
      if (body === undefined) {
        report.fallbackFixtures.push(`${request.method()} ${api}${url.search}`);
        body = {};
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    });
    return page;
  }

  async function verify(page, name) {
    await waitForFonts(page);
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      window.scrollTo(0, 0);
      for (const scroller of document.querySelectorAll('*')) {
        if (scroller.scrollTop) scroller.scrollTop = 0;
        if (scroller.scrollLeft) scroller.scrollLeft = 0;
      }
    });
    await page.locator('#admin-main').evaluate((element) => element.scrollTo({ top: 0, left: 0, behavior: 'instant' }));
    await page.waitForTimeout(250);
    assert.equal(await page.locator('#admin-main').evaluate((element) => element.scrollTop), 0, `${name}: main scroll reset`);
    const result = await page.evaluate(() => {
      const rootElement = document.querySelector('main .seo-page[data-ui-density="comfortable"]');
      if (!rootElement) throw new Error('Comfortable SEO surface missing');
      const visible = (node) => node.getClientRects().length > 0;
      const smallText = [...rootElement.querySelectorAll('*')]
        .filter(visible)
        .filter((node) => [...node.childNodes].some((child) => child.nodeType === 3 && child.textContent.trim()))
        .map((node) => ({ text: node.textContent.trim().slice(0, 70), size: parseFloat(getComputedStyle(node).fontSize) }))
        .filter((item) => item.size < 14);
      const shortControls = [...rootElement.querySelectorAll('button, input:not([type="file"]), select, textarea, a[href]')]
        .filter(visible)
        .filter((node) => !node.classList.contains('u-touch-hit'))
        .map((node) => ({ name: node.getAttribute('aria-label') || node.textContent.trim().slice(0, 60), height: node.getBoundingClientRect().height }))
        .filter((item) => item.height < 43.5);
      const unsharedControls = [...rootElement.querySelectorAll('button, input, select, textarea')]
        .filter(visible)
        .filter((node) => !node.closest('nav[aria-label="SEO section"], nav[aria-label="Links section"]'))
        // A point on a chart's line is a tap area over the drawing, not a form control.
        .filter((node) => !node.closest('figure ol'))
        .filter((node) => !node.classList.contains('ui-control') && !node.classList.contains('u-touch-hit'))
        .map((node) => ({ tag: node.tagName, type: node.getAttribute('type'), name: node.getAttribute('aria-label') || node.textContent.trim().slice(0, 60) }));
      const nonSquareGridCells = [...rootElement.querySelectorAll('[data-geo-grid-cell]')]
        .filter(visible)
        .map((node) => ({ width: node.getBoundingClientRect().width, height: node.getBoundingClientRect().height }))
        .filter((box) => Math.abs(box.width - box.height) > 1);
      const h1 = rootElement.querySelector('h1');
      return { smallText, shortControls, unsharedControls, nonSquareGridCells, overflow: document.documentElement.scrollWidth > innerWidth + 1, titleSize: parseFloat(getComputedStyle(h1).fontSize) };
    });
    report.geometry.push({ name, viewport: page.viewportSize(), ...result });
    assert.deepEqual(result.smallText, [], `${name}: readable text below 14px`);
    assert.deepEqual(result.shortControls, [], `${name}: controls below 44px`);
    assert.deepEqual(result.unsharedControls, [], `${name}: controls must use shared UI primitives`);
    assert.deepEqual(result.nonSquareGridCells, [], `${name}: geo-grid cells must remain square`);
    assert.equal(result.overflow, false, `${name}: page overflow`);
    // Contract typography: page title 22px, 18px under 768px.
    assert.equal(result.titleSize, page.viewportSize().width < 768 ? 18 : 22, `${name}: page title size`);
    const file = path.join(output, `${name}.png`);
    await page.screenshot({ path: file, fullPage: true });
    report.screenshots.push(path.relative(root, file));
  }

  try {
    server = await previewServer(root, process.env.ADMIN_UI_PREVIEW_URL);
    browser = await launchBrowser();

    const desktop = await openPage(1440);
    await desktop.goto(`${server.baseUrl}/admin/seo`);
    await desktop.getByRole('heading', { name: 'SEO', level: 1 }).waitFor();
    // The Dashboard: the report charts, every keyword under one search box, and who an AI answer names instead of Waves.
    await desktop.getByText('1 of 2 searches are on page one', { exact: true }).waitFor();
    await desktop.getByText('Google clicks are up 43%', { exact: true }).waitFor();
    await desktop.getByText('1 of 1 AI answers leave us out', { exact: true }).waitFor();
    await desktop.getByRole('heading', { name: 'Leaves us out', level: 2 }).waitFor();
    const keywords = desktop.getByRole('list', { name: 'Keywords' }).getByRole('listitem');
    assert.equal(await keywords.count(), 3, 'every tracked keyword is listed');
    await desktop.getByRole('searchbox', { name: 'Search keywords' }).fill('venice');
    assert.equal(await keywords.count(), 1, 'the keyword search narrows the list');
    await desktop.getByRole('searchbox', { name: 'Search keywords' }).fill('');
    const primaryNav = desktop.getByRole('navigation', { name: 'SEO section' });
    const views = ['Dashboard', 'Links', 'Monitor', 'Grid', 'Health', 'Analytics', 'Sites', 'Refresh', 'Advisor'];
    // The parts of Links are the header's second row.
    const linksParts = ['Overview', 'Citations', 'Gaps', 'Mentions', 'Outreach', 'Agent'];
    const slugOf = (...words) => words.join('-').toLowerCase().replaceAll(' ', '-').replaceAll('&', 'and');
    const select = async (navName, label) => {
      await desktop.getByRole('navigation', { name: navName }).getByRole('button', { name: label, exact: true }).evaluate((element) => element.click());
      await desktop.waitForFunction(({ navName, label }) => {
        const nav = document.querySelector(`nav[aria-label="${navName}"]`);
        return nav && [...nav.querySelectorAll('button')].some((button) => button.textContent.trim() === label && button.getAttribute('aria-current') === 'page');
      }, { navName, label });
      await desktop.waitForTimeout(300);
    };
    assert.deepEqual(await primaryNav.getByRole('button').allTextContents(), views, 'SEO sections, in order');
    for (const view of views) {
      console.log(`Checking view: ${view}`);
      await select('SEO section', view);
      await verify(desktop, `seo-${slugOf(view)}-1440`);
      assert.equal(await desktop.getByRole('navigation', { name: 'Links section' }).count(), view === 'Links' ? 1 : 0, `${view}: second row only on Links`);
      for (const part of view === 'Links' ? linksParts : []) {
        console.log(`Checking Links part: ${part}`);
        await select('Links section', part);
        await verify(desktop, `seo-${slugOf(view, part)}-1440`);
      }
    }

    const mobile = await openPage(390);
    await mobile.goto(`${server.baseUrl}/admin/seo`);
    // The phone shell bar already shows the title, so the page's own heading is there for screen readers only.
    await mobile.getByRole('heading', { name: 'SEO', level: 1 }).waitFor({ state: 'attached' });
    await mobile.getByRole('navigation', { name: 'SEO section' }).getByRole('button', { name: 'Links', exact: true }).click();
    await mobile.getByRole('navigation', { name: 'Links section' }).getByRole('button', { name: 'Outreach', exact: true }).click();
    await mobile.getByText('publisher.example', { exact: true }).waitFor();
    await mobile.getByRole('button', { name: 'Edit', exact: true }).click();
    const dialog = mobile.getByRole('dialog', { name: /Outreach draft/ });
    await dialog.waitFor();
    assert.equal(await dialog.getByRole('textbox', { name: 'Recipient email' }).inputValue(), 'editor@publisher.example');
    await mobile.getByRole('button', { name: 'Cancel', exact: true }).click();
    await verify(mobile, 'seo-mobile-390');

    assert.deepEqual(report.consoleErrors, []);
    assert.deepEqual(report.pageErrors, []);
    assert.deepEqual(report.blockedExternal, []);
    assert.deepEqual(report.fallbackFixtures, []);
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(output, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
    console.log(`Evidence: ${path.relative(root, path.join(output, 'report.json'))}`);
  } finally {
    if (browser) await browser.close();
    if (server) await server.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
