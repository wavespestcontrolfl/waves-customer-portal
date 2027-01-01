'use strict';
/* global localStorage, document */
// Speed rules 1 and 3 (docs/speed-rules.md): a screen opens with at most 3 requests and never asks twice for the same data.
// Every admin screen in client/src/App.jsx is opened, so a new one is checked without being listed anywhere.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const known = require('../screen-request-limits.json');

const LIMIT = 3;
const PAGES_AT_ONCE = 4;
// A screen is open once every read is answered and it has asked for nothing new for QUIET_MS.
const QUIET_MS = 700;
const LONGEST_MS = 15000;
// What client/src/App.jsx (RouteFallback) shows until a screen's code has arrived. Nothing has been asked for yet.
const CODE_ON_ITS_WAY = () => [...document.querySelectorAll('[role="status"]')].some((box) => /^Loading .+\.\.\.$/.test(box.textContent.trim()));
// A screen that asks for nothing: what is sent here comes from the menu and header around every screen.
const SHELL_ONLY = '/admin/mic-test';
const NOT_SCREENS = new Set([SHELL_ONLY, '/admin/more' /* phones only: a desktop goes to the Dashboard */, '/admin/_design-system', '/admin/_design-system/flags']);

function adminScreens(source) {
  const inside = source.slice(source.indexOf('<Route path="/admin" '));
  return [...inside.matchAll(/<Route path="([^":*/][^":*]*)" element=\{<Suspense/g)]
    .map(([, name]) => `/admin/${name}`).filter((screen) => !NOT_SCREENS.has(screen));
}

function customerScreens(fixture) {
  return [
    ['customer home', '/'], ['customer visits', '/?tab=visits'], ['customer billing', '/?tab=billing'], ['customer plan', '/?tab=plan'],
    ['customer booking', '/book'], ['customer estimate', `/estimate/${fixture.token}`], ['customer receipt', `/receipt/${fixture.invoiceToken}`],
  ];
}

// The only reads that may fail, because of how the test app is set up. Any other failed read fails the step.
const OFF_IN_TEST_APP = new Set([
  // The feature's switch is off.
  '404 /api/photo-id', '404 /api/portal-messages/unread-count', '404 /api/admin/rate-review/batches',
  '404 /api/admin/social-videos', '404 /api/tech/walkup-estimates/mine',
  // Only the owner may read it, and the test admin is not the owner.
  '403 /api/admin/banking/cash-today', '403 /api/admin/banking/cash-forecast/inputs', '403 /api/admin/dashboard/cash-runway',
  '403 /api/admin/claude-access',
  // The outside service is blocked.
  '500 /api/admin/banking/balance', '503 /api/admin/dispatch/storm-warnings',
]);

// The requests one screen sends, less those the menu and header send on every screen.
async function requestsOf(context, address, shell = []) {
  const page = await context.newPage();
  const sent = [];
  const failed = [];
  const waiting = new Set();
  let lastAt = Date.now();
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/') && request.method() === 'GET') {
      sent.push(url.pathname + url.search);
      waiting.add(request);
    }
  });
  const answered = (request) => { if (waiting.delete(request)) lastAt = Date.now(); };
  // Not 'requestfinished': it never comes when the page leaves a refused answer unread.
  page.on('response', (response) => {
    if (waiting.has(response.request()) && response.status() >= 400) failed.push(`${response.status()} ${new URL(response.url()).pathname}`);
    answered(response.request());
  });
  page.on('requestfailed', (request) => {
    if (waiting.has(request)) failed.push(`no answer ${new URL(request.url()).pathname}`);
    answered(request);
  });
  try {
    await page.goto(address, { waitUntil: 'load' });
    const end = Date.now() + LONGEST_MS;
    lastAt = Date.now();
    let loading = true;
    while (Date.now() < end && (loading || waiting.size || Date.now() - lastAt < QUIET_MS)) {
      await page.waitForTimeout(100);
      loading = await page.evaluate(CODE_ON_ITS_WAY);
      if (loading) lastAt = Date.now();
    }
    assert.ok(!loading, `${address} was still loading after ${LONGEST_MS / 1000} seconds`);
    assert.deepEqual([...waiting].map((request) => request.url()), [], `${address} still waits for an answer`);
    // A login page or a failed read asks for little, and must never pass as a fast screen.
    assert.equal(new URL(page.url()).pathname, new URL(address).pathname, `${address} did not open`);
    assert.deepEqual(failed.filter((read) => !OFF_IN_TEST_APP.has(read)), [], `${address} had reads that failed`);
  } finally { await page.close(); }
  const left = [...shell];
  return sent.filter((request) => {
    const at = left.indexOf(request);
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
}

const countOf = (sent) => ({ requests: sent.length, repeats: sent.length - new Set(sent).size });

function problemsOf(screen, sent, allowed = {}) {
  const { requests, repeats } = countOf(sent);
  const limit = allowed.requests ?? LIMIT;
  const list = `\n    ${sent.join('\n    ')}`;
  if (requests > limit) return [`${screen}: ${requests} requests, the limit is ${limit}.${list}`];
  if (repeats > (allowed.repeats ?? 0)) return [`${screen}: ${repeats} repeated, the limit is ${allowed.repeats ?? 0}.${list}`];
  return [];
}

// Screens that now send less than their old number: lower it, or take the line out at the limit.
function canLower(results, limits) {
  return Object.entries(limits).filter(([name, { requests = LIMIT, repeats = 0 }]) => {
    const now = countOf(results[name] || []);
    return now.requests < requests || now.repeats < repeats;
  }).map(([name]) => name);
}

async function signedIn(browser, baseUrl, saved) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, timezoneId: 'America/New_York', serviceWorkers: 'block' });
  await context.route('**/*', (route) => (new URL(route.request().url()).origin === baseUrl ? route.continue() : route.abort()));
  await context.addInitScript((items) => { for (const [key, value] of Object.entries(items)) localStorage.setItem(key, value); }, saved);
  return context;
}

async function measure(screens, results) {
  const waiting = [...screens];
  await Promise.all(Array.from({ length: PAGES_AT_ONCE }, async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const { name, context, address, shell } = next;
      let sent = await requestsOf(context, address, shell);
      // A slow moment can make a screen read again. Only a screen that is over twice fails.
      if (problemsOf(name, sent, known[name]).length) {
        const again = await requestsOf(context, address, shell);
        if (!problemsOf(name, again, known[name]).length) sent = again;
      }
      results[name] = sent;
    }
  }));
}

module.exports = {
  name: 'screens-open-with-few-requests',
  adminScreens, problemsOf, canLower,
  async run(ctx) {
    const { browser, fixture, baseUrl, adminToken, customerToken, customerRefreshToken } = ctx;
    const admin = await signedIn(browser, baseUrl, {
      waves_admin_token: adminToken, waves_admin_user: JSON.stringify({ id: fixture.adminId, name: 'QA Admin', role: 'admin' }),
    });
    const customer = await signedIn(browser, baseUrl, { waves_token: customerToken, waves_refresh_token: customerRefreshToken });
    try {
      const shell = await requestsOf(admin, baseUrl + SHELL_ONLY);
      const source = fs.readFileSync(path.resolve(__dirname, '../../../client/src/App.jsx'), 'utf8');
      const results = {};
      await measure([
        ...adminScreens(source).map((name) => ({ name, context: admin, address: baseUrl + name, shell })),
        ...customerScreens(fixture).map(([name, address]) => ({ name, context: customer, address: baseUrl + address })),
      ], results);
      // For lists-do-not-look-up-row-by-row, which sends them again.
      ctx.adminReads = [...new Set([shell, ...Object.entries(results).filter(([name]) => name.startsWith('/admin/')).map(([, sent]) => sent)].flat())]
        .filter((address) => address.startsWith('/api/admin/'));
      const problems = Object.entries(results).flatMap(([name, sent]) => problemsOf(name, sent, known[name]));
      assert.equal(problems.length, 0, `Speed rules (docs/speed-rules.md):\n${problems.join('\n')}`);
      return { menuRequests: shell.length, canLower: canLower(results, known), screens: Object.fromEntries(Object.entries(results).map(([name, sent]) => [name, countOf(sent)])) };
    } finally { await admin.close(); await customer.close(); }
  },
};
