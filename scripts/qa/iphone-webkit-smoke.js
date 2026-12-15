#!/usr/bin/env node
'use strict';
/* global document, window */
/**
 * Real iPhone WebKit smoke check for customer revenue funnels (/book and /estimate/:token)
 * (Phase 1 Step 5, owner 2026-12-15).
 *
 * Uses Playwright's WebKit engine with the iPhone 14 touch profile (390x844,
 * hasTouch, mobile UA) against the local Vite preview server with synthetic
 * API fixtures from `scripts/qa/glass-audit/scenarios/40-diagnostics-booking.cjs`.
 *
 * Asserts on every step:
 *   - 0 uncaught pageerror exceptions
 *   - 0 HTTP 5xx responses
 *   - 0 /api/client-errors reports
 *   - horizontal overflow <= 2px
 *   - primary CTA buttons visible, unobstructed (elementFromPoint), and fully
 *     inside iPhone 14 Safari's chrome-adjusted 390x664 content viewport
 */

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { devices } = require('playwright');
const { previewServer, launchWebKit, evidence, waitForFonts } = require('./browser');
const scenarios = require('./glass-audit/scenarios/40-diagnostics-booking.cjs');

const root = path.resolve(__dirname, '../..');
const artifactDir = path.resolve(process.env.QA_WEBKIT_ARTIFACT_DIR || path.join(root, '.tmp/qa/iphone-webkit'));

function findScenario(id) {
  const match = scenarios.find((s) => s.id === id);
  if (!match) throw new Error(`Missing QA scenario fixture: ${id}`);
  return match;
}

async function assertNoHorizontalOverflow(page, label) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 2, `${label}: horizontal overflow ${overflow}px (> 2px)`);
  return overflow;
}

async function assertCtaTappableAndClear(page, locator, label) {
  await locator.waitFor({ state: 'visible', timeout: 15000 });
  await locator.scrollIntoViewIfNeeded();
  // devices['iPhone 14'] uses Safari's chrome-adjusted 390x664 content viewport;
  // assert the CTA fits cleanly inside that visible area with an unobstructed tap target.
  const check = await locator.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const topEl = document.elementFromPoint(cx, cy);
    const unobstructed = Boolean(topEl && (topEl === el || el.contains(topEl) || topEl.contains(el)));
    const inViewport = rect.top >= 0 && rect.left >= 0
      && rect.right <= window.innerWidth + 1
      && rect.bottom <= window.innerHeight + 1;
    return {
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      top: Math.round(rect.top),
      bottom: Math.round(rect.bottom),
      innerHeight: window.innerHeight,
      unobstructed,
      inViewport,
      hitTag: topEl ? `${topEl.tagName.toLowerCase()}.${topEl.className || ''}` : null,
    };
  });

  assert.ok(check.width > 0 && check.height >= 36, `${label}: CTA box too small (${check.width}x${check.height})`);
  assert.ok(check.unobstructed, `${label}: CTA center obstructed by ${check.hitTag}`);
  assert.ok(
    check.inViewport,
    `${label}: CTA clipped outside iPhone Safari viewport (top=${check.top}, bottom=${check.bottom}, innerHeight=${check.innerHeight})`,
  );
  return check;
}

function attachRouteMocks(page, baseUrl, handler, tracker) {
  return page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== baseUrl) return route.abort();
    if (url.pathname === '/api/client-errors') {
      tracker.clientErrors.push(req.postData() || 'client-error');
      return route.fulfill({ status: 204, body: '' });
    }
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const query = Object.fromEntries(url.searchParams.entries());
    let body = null;
    if (req.method() !== 'GET') {
      try { body = req.postDataJSON(); } catch { body = null; }
    }
    const mocked = handler({ method: req.method(), path: url.pathname, query, body });
    if (!mocked) {
      tracker.unmatchedApis.push(`${req.method()} ${url.pathname}`);
      return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'Unmatched QA mock' }) });
    }
    return route.fulfill({
      status: mocked.status || 200,
      contentType: 'application/json',
      body: JSON.stringify(mocked.body),
    });
  });
}

async function openIphoneContext(browser) {
  const iphone = devices['iPhone 14'];
  const context = await browser.newContext({
    ...iphone,
    timezoneId: 'America/New_York',
    serviceWorkers: 'block',
  });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  page.setDefaultNavigationTimeout(45000);
  const tracker = { pageErrors: [], http5xx: [], clientErrors: [], unmatchedApis: [] };
  page.on('pageerror', (err) => tracker.pageErrors.push(err.message));
  page.on('response', (res) => {
    if (res.status() >= 500) tracker.http5xx.push(`${res.status()} ${res.url()}`);
  });
  return { context, page, tracker };
}

function assertCleanTracker(tracker, name) {
  assert.deepEqual(tracker.pageErrors, [], `${name}: uncaught pageerror(s)`);
  assert.deepEqual(tracker.http5xx, [], `${name}: HTTP 5xx response(s)`);
  assert.deepEqual(tracker.clientErrors, [], `${name}: /api/client-errors reported`);
}

async function runBookingFunnel(browser, baseUrl) {
  const scenario = findScenario('booking');
  const { context, page, tracker } = await openIphoneContext(browser);
  const steps = [];
  try {
    await attachRouteMocks(page, baseUrl, scenario.handle, tracker);
    const res = await page.goto(`${baseUrl}${scenario.url}`, { waitUntil: 'domcontentloaded' });
    assert.equal(res.status(), 200);
    await page.getByText(scenario.ready).first().waitFor({ timeout: 25000 });
    await waitForFonts(page);

    const step1Overflow = await assertNoHorizontalOverflow(page, 'book-step-1');
    const step1Cta = await assertCtaTappableAndClear(page, page.getByRole('button', { name: /Find my best times/ }), 'book-step-1');
    await page.screenshot({ path: path.join(artifactDir, 'book-step-1.png') });
    steps.push({ step: 'step-1', overflow: step1Overflow, cta: step1Cta });

    for (const interaction of scenario.interactions || []) {
      await interaction.run(page);
      const overflow = await assertNoHorizontalOverflow(page, `book-${interaction.name}`);
      await page.screenshot({ path: path.join(artifactDir, `book-${interaction.name}.png`) });
      steps.push({ step: interaction.name, overflow });
    }
    assertCleanTracker(tracker, 'booking');
    return { name: 'booking', url: scenario.url, passed: true, steps, tracker };
  } finally {
    await context.close();
  }
}

async function runEstimateFunnel(browser, baseUrl) {
  const scenario = findScenario('estimate-spa-route');
  const { context, page, tracker } = await openIphoneContext(browser);
  const steps = [];
  try {
    await attachRouteMocks(page, baseUrl, scenario.handle, tracker);
    const res = await page.goto(`${baseUrl}${scenario.url}`, { waitUntil: 'domcontentloaded' });
    assert.equal(res.status(), 200);
    await page.getByText(scenario.ready).first().waitFor({ timeout: 25000 });
    await page.getByText('Quarterly').first().waitFor({ timeout: 15000 });
    await waitForFonts(page);

    const overflow = await assertNoHorizontalOverflow(page, 'estimate-initial');
    await page.screenshot({ path: path.join(artifactDir, 'estimate-top.png') });

    // Locate the primary customer booking/approval action button, confirm it
    // is unobstructed and tappable on iPhone Safari, and exercise a real tap.
    const primaryCta = page.getByRole('button', { name: /Approve|Book|Select|Schedule|Choose/i }).first();
    const ctaCheck = await assertCtaTappableAndClear(page, primaryCta, 'estimate-primary-cta');
    await page.screenshot({ path: path.join(artifactDir, 'estimate-cta.png') });
    await primaryCta.click();
    await page.getByText(/9:00 AM|Choose|Pick a time|arrival window/i).first().waitFor({ timeout: 15000 });
    const postTapOverflow = await assertNoHorizontalOverflow(page, 'estimate-after-cta-tap');
    await page.screenshot({ path: path.join(artifactDir, 'estimate-slots.png') });
    steps.push({ step: 'initial', overflow, cta: ctaCheck });
    steps.push({ step: 'after-cta-tap', overflow: postTapOverflow });

    assertCleanTracker(tracker, 'estimate');
    return { name: 'estimate', url: scenario.url, passed: true, steps, tracker };
  } finally {
    await context.close();
  }
}

async function main() {
  fs.rmSync(artifactDir, { recursive: true, force: true });
  fs.mkdirSync(artifactDir, { recursive: true });
  const report = { ...evidence(root), engine: 'webkit', device: 'iPhone 14', passed: false, journeys: [] };
  let server;
  let browser;
  try {
    server = await previewServer(root, process.argv.find((arg) => arg.startsWith('http://')));
    browser = await launchWebKit();
    report.journeys.push(await runBookingFunnel(browser, server.baseUrl));
    report.journeys.push(await runEstimateFunnel(browser, server.baseUrl));
    report.passed = true;
    console.log(`iPhone WebKit smoke passed (${report.journeys.length} journeys, 0 errors).`);
  } finally {
    if (browser) await browser.close();
    if (server) await server.close();
    fs.writeFileSync(path.join(artifactDir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
