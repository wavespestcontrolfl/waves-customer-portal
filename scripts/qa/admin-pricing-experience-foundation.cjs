'use strict';
// SYNTHETIC UI QA. Every API response is fulfilled in-browser; no database or
// provider is contacted.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PHONE_TAB_PRELOADS, previewServer, launchBrowser, waitForFonts, evidence } = require('./browser');

const root = path.resolve(__dirname, '../..');
const output = path.join(root, '.tmp/admin-pricing-experience-foundation');
const realMargins = require('../../client/src/pages/admin/real-margins.fixture.json');
const now = new Date().toISOString();

const configs = [
  { config_key: 'global_labor_rate', name: 'Loaded labor rate', category: 'global', data: { value: 35, enabled: true } },
  { config_key: 'lawn_adjustments', name: 'Lawn adjustments', category: 'lawn', data: { slopes: [{ label: 'Flat', multiplier: 1 }] } },
  { config_key: 'waveguard_tiers', name: 'WaveGuard tiers', category: 'waveguard', data: { gold: { threshold: 3, discount: 0.15 } } },
];

function fixture(api, method, body) {
  if (api === '/health') return { status: 'ok', gates: {} };
  if (api === '/admin/auth/me') return { id: 'fixture-admin', name: 'Fixture operator', role: 'admin' };
  if (api === '/admin/feature-flags') return { flags: {} };
  if (api === '/admin/notifications/unread-count') return { count: 0 };
  if (api === '/admin/communications/unread-count') return { conversations: 0, messages: 0 };
  if (api === '/admin/usage/track') return { ok: true };
  if (api === '/tech/dictation/availability') return { available: false };
  if (api === '/admin/pricing-config') return { configs };
  if (api === '/admin/pricing-config/audit-log') return { logs: [
    { config_key: 'global_labor_rate', changed_by: 'Fixture operator', changed_at: '2026-09-12T12:14:59Z', reason: 'Synthetic later change' },
    { config_key: 'global_labor_rate', changed_by: 'Fixture operator', changed_at: '2026-09-12T12:14:07Z', reason: 'Synthetic earlier change' },
  ] };
  if (api === '/admin/pricing-config/margin-check') return { waveguardTier: 'gold', services: [{ service: 'pest', annual: 1200, estimatedCost: 300, materialCostSource: 'inventory_cost_per_unit', materialPerVisit: 2.5, afterDiscount: 1020, margin: 0.7 }] };
  if (api === '/admin/job-costs/margins') return realMargins;
  if (api === '/admin/job-costs/margins/trend') return { lines: [] };
  if (api === '/admin/job-costs/margins/findings') return { findings: [] };
  if (api === '/admin/inventory/photos') return { photos: {} };
  if (api === '/admin/rate-review/batches') return { enabled: false };
  if (api === '/admin/pricing-config/lawn-brackets') return { tracks: { st_augustine: [
    { sqft_bracket: 5000, tier: 'standard', monthly_price: 70 }, { sqft_bracket: 5000, tier: 'enhanced', monthly_price: 95 }, { sqft_bracket: 5000, tier: 'premium', monthly_price: 120 },
  ], bermuda: [], zoysia: [], bahia: [] } };
  if (api === '/admin/pricing-config/discount-rules') return { rules: [{ service_key: 'pest', tier_qualifier: true, max_discount_pct: 15, exclude_from_pct_discount: false, flat_credit: 25, flat_credit_min_tier: 'gold', notes: 'Synthetic rule' }] };
  if (api === '/admin/pricing-config/changelog') return { entries: [{ id: 'change-1', changed_at: now, version_from: 1, version_to: 2, category: 'rule', summary: 'Synthetic pricing rule update', changed_by: 'Fixture operator', rationale: 'Synthetic rationale', affected_services: ['pest'], before_value: 35, after_value: 40 }] };
  if (/^\/admin\/pricing-config\/[^/]+$/.test(api) && method === 'PUT') return { success: true, received: body };
  if (/^\/admin\/pricing-config\/lawn-brackets\//.test(api) && method === 'PUT') return { success: true };
  if (/^\/admin\/pricing-config\/discount-rules\//.test(api) && method === 'PUT') return { success: true };
  return PHONE_TAB_PRELOADS[api] || null;
}

async function main() {
  fs.mkdirSync(output, { recursive: true });
  const report = { ...evidence(root), scenarios: [], requests: [], unmatched: [], blockedExternal: [], consoleErrors: [], pageErrors: [], screenshots: [] };
  let server;
  let browser;
  let stage = 'startup';

  async function openPage(width) {
    const page = await browser.newPage({ viewport: { width, height: 1000 }, locale: 'en-US', timezoneId: 'America/New_York', serviceWorkers: 'block' });
    page.setDefaultTimeout(15000);
    await page.addInitScript(() => {
      localStorage.setItem('waves_admin_token', 'synthetic-local-token');
      localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'fixture-admin', name: 'Fixture operator', role: 'admin' }));
      window.confirm = () => true;
      if (navigator.serviceWorker) navigator.serviceWorker.register = async () => ({ scope: 'synthetic-local-test' });
    });
    page.on('pageerror', (error) => report.pageErrors.push({ stage, message: error.message }));
    page.on('console', (message) => { if (message.type() === 'error') report.consoleErrors.push({ stage, message: message.text() }); });
    await page.route('**/*', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== server.baseUrl) { report.blockedExternal.push({ stage, origin: url.origin }); return route.abort(); }
      if (!url.pathname.startsWith('/api/')) return route.continue();
      const api = url.pathname.slice(4);
      const method = request.method();
      let requestBody = null;
      try { requestBody = request.postData() ? JSON.parse(request.postData()) : null; } catch { requestBody = request.postData(); }
      report.requests.push({ stage, method, path: api, search: url.search, body: requestBody });
      const body = fixture(api, method, requestBody);
      if (body === null) {
        report.unmatched.push({ stage, method, path: api, search: url.search });
        return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'Unmatched synthetic fixture' }) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    });
    return page;
  }

  async function assertFoundation(page) {
    // .first(): the hub's outer surface, which holds the whole page.
    const surface = page.locator('[data-ui-density="comfortable"]').first();
    await surface.waitFor();
    // The shared search box draws the Waves icon as a mask and a chart places its bars and points, which need their own style.
    const inlineStyles = await surface.locator('[style]:not(.ui-select):not(span[style*="mask"]):not(figure *)').evaluateAll((elements) => elements.filter((element) => element.getAttribute('style')?.trim()).map((element) => ({ tag: element.tagName, style: element.getAttribute('style') })).slice(0, 8));
    assert.deepEqual(inlineStyles, [], `page-local inline styles must be absent: ${JSON.stringify(inlineStyles)}`);
    const undersizedText = await surface.evaluate((rootElement) => Array.from(rootElement.querySelectorAll('*'))
      .filter((element) => element.children.length === 0 && element.textContent.trim() && getComputedStyle(element).display !== 'none')
      .map((element) => ({ text: element.textContent.trim().slice(0, 80), size: parseFloat(getComputedStyle(element).fontSize) }))
      .filter((item) => item.size < 14));
    assert.deepEqual(undersizedText, [], `readable text below 14px: ${JSON.stringify(undersizedText)}`);
    const undersizedControls = await surface.evaluate((rootElement) => Array.from(rootElement.querySelectorAll('button, a[href], input, select, textarea, summary'))
      .filter((element) => getComputedStyle(element).display !== 'none' && !element.classList.contains('u-touch-hit'))
      .map((element) => ({ name: element.getAttribute('aria-label') || element.textContent.trim(), height: element.getBoundingClientRect().height }))
      .filter((item) => item.height < 44));
    assert.deepEqual(undersizedControls, [], `controls below 44px: ${JSON.stringify(undersizedControls)}`);
  }

  async function shot(page, name, focus) {
    await waitForFonts(page);
    if (focus) await focus.scrollIntoViewIfNeeded();
    else {
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.locator('#admin-main').evaluate((element) => element.scrollTo({ top: 0, left: 0, behavior: 'instant' }));
    }
    await page.waitForTimeout(100);
    const file = path.join(output, `${name}.png`);
    await page.screenshot({ path: file, fullPage: false });
    report.screenshots.push({ name, file: path.relative(root, file), width: page.viewportSize().width, overflow: await page.evaluate(() => document.documentElement.scrollWidth > innerWidth) });
  }

  async function scenario(name, work) {
    stage = name;
    console.log(`Checking: ${name}`);
    await work();
    report.scenarios.push({ name, passed: true });
  }

  async function assertAuditSeconds(page) {
    await page.getByText('Recent changes', { exact: true }).waitFor();
    // Same operator, setting and minute: seconds are the displayed distinction.
    await page.getByText(/8:14:59 AM/, { exact: false }).last().waitFor();
    await page.getByText(/8:14:07 AM/, { exact: false }).last().waitFor();
  }

  try {
    server = await previewServer(root);
    browser = await launchBrowser();
    const desktop = await openPage(1440);

    const openService = async (page, name) => {
      const back = page.getByRole('button', { name: 'All prices', exact: true });
      if (await back.count()) await back.click();
      await page.getByRole('button', { name, exact: true }).click();
      await page.getByRole('heading', { name, level: 2 }).waitFor();
    };

    await scenario('prices: service list, reads and config mutation parity', async () => {
      await desktop.goto(`${server.baseUrl}/admin/pricing-logic?section=logic`);
      await desktop.getByRole('heading', { name: 'Pricing', level: 1 }).waitFor();
      await assertFoundation(desktop);
      await shot(desktop, 'pricing-list-desktop-1440');
      await openService(desktop, 'Labor & fees');
      await desktop.getByText('Labor', { exact: true }).waitFor();
      await assertFoundation(desktop);
      await desktop.getByTitle('Click to edit').first().click();
      const editor = desktop.locator('input[type="number"]').last();
      await editor.fill('42');
      await Promise.all([
        desktop.waitForRequest((request) => request.url().endsWith('/api/admin/pricing-config/global_labor_rate') && request.method() === 'PUT' && request.postDataJSON().data.value === 42),
        editor.press('Enter'),
      ]);
      await openService(desktop, 'Lawn');
      await desktop.getByRole('table', { name: 'Monthly lawn prices' }).waitFor();
      await openService(desktop, 'WaveGuard');
      await desktop.getByRole('heading', { name: 'Discounts by service' }).waitFor();
      await shot(desktop, 'pricing-waveguard-desktop-1440');
      await desktop.getByRole('searchbox', { name: 'Search' }).fill('labor rate');
      await desktop.getByText('Labor', { exact: true }).waitFor();
      assert.equal(await desktop.getByRole('table').count(), 0);
    });
    await scenario('price history distinguishes writes within one minute', async () => {
      await desktop.goto(`${server.baseUrl}/admin/pricing-logic?service=history`);
      await assertAuditSeconds(desktop);
      await desktop.getByText('Synthetic pricing rule update', { exact: true }).click();
      await desktop.getByText('Synthetic rationale', { exact: true }).waitFor();
      await assertFoundation(desktop);
      await shot(desktop, 'pricing-history-desktop-1440');
    });

    const mobile = await openPage(390);
    for (const [name, url, ready] of [
      ['list', '/admin/pricing-logic', (page) => page.getByRole('button', { name: 'Price history', exact: true })],
      ['service', '/admin/pricing-logic?service=global', (page) => page.getByText('Labor', { exact: true })],
      ['history', '/admin/pricing-logic?service=history', (page) => page.getByText('Recent changes', { exact: true })],
      ['margins', '/admin/pricing-logic?section=margins', async (page) => {
        await page.getByRole('group', { name: 'Service margins' }).waitFor();
        const lawn = page.getByRole('button', { name: /^12-visit lawn/ });
        await lawn.click();
        await page.getByText('October should keep the least, 37%').waitFor();
        return lawn;
      }],
    ]) {
      await scenario(`mobile ${name} is readable without page overflow`, async () => {
        await mobile.goto(`${server.baseUrl}${url}`);
        await (await ready(mobile)).waitFor();
        await assertFoundation(mobile);
        assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
        await shot(mobile, `pricing-${name}-mobile-390`);
      });
    }

    assert.deepEqual(report.unmatched, []);
    assert.deepEqual(report.consoleErrors, []);
    assert.deepEqual(report.pageErrors, []);
    assert.deepEqual(report.blockedExternal, []);
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(output, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
    console.log(`Evidence: ${path.relative(root, path.join(output, 'report.json'))}`);
  } finally {
    if (browser) await browser.close();
    if (server) await server.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
