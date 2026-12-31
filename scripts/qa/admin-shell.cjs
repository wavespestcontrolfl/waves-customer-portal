'use strict';
/* global window, document, localStorage, navigator, Response, getComputedStyle */
// Opens the real admin app as a made-up staff login with made-up answers. No backend, no real account.

// Same key as adminNavigationPreferenceKey in client/src/lib/fieldViewRole.js.
const DARK_KEY = (id) => `waves_admin_navigation:${id}`;

// What the admin frame itself asks for on every page. A page's own data comes from the caller.
const frameAnswers = (role) => ({
    '/health': { status: 'ok', gates: {} },
    '/admin/auth/me': { id: `fixture-${role}`, name: 'Fixture operator', role, ownerLogin: role === 'admin' },
    '/admin/feature-flags': { flags: {} },
    '/admin/notifications/unread-count': { count: 0 },
    '/admin/communications/unread-count': { conversations: role === 'admin' ? 5 : 0 },
    '/admin/usage/track': { ok: true },
    '/tech/dictation/availability': { available: false },
    '/tech/rewards-scoreboard/availability': { available: false },
    '/admin/customers': { customers: [], total: 0, totalPages: 1 },
    '/admin/leads': { leads: [], total: 0, stats: {} },
    '/admin/leads/sources': { sources: [] },
    '/admin/dispatch/technicians': { technicians: [] },
    '/admin/services': { services: [] },
    '/admin/estimates': { estimates: [], total: 0, stats: {} },
    '/admin/estimates/source-performance': { sources: [] },
    '/admin/intelligence-bar/threads/latest': { thread: null },
    '/admin/schedule': { services: [], technicians: [] },
    '/admin/dispatch/board': { technicians: [], services: [] },
    '/admin/schedule/reminders': { reminders: [] },
    '/admin/schedule/recurring-alerts': {},
    '/admin/schedule/held-visits': {},
    '/tech/office-chat': { messages: [] },
    '/tech/notifications': { notifications: [] },
    '/tech/timetracking/pending-signoff': { pending: null },
    '/tech/truck-check': { due: false },
    '/tech/line': { enabled: false },
    '/tech/staff-documents/availability': { available: false },
    '/admin/intelligence-bar/tasks': { tasks: [] },
    '/admin/intelligence-bar/waiting': { waiting: [] },
    '/admin/communications/log': { messages: [], total: 0 },
    '/admin/communications/blocked-numbers': { numbers: [] },
    '/admin/command-center/stale-visits': { visits: [], total: 0 },
    '/admin/dispatch/alerts': { alerts: [], total: 0 },
    '/admin/schedule/forgotten-money': { stuckOnSite: [], droppedBookings: [], forgottenQuotes: [] },
    '/admin/schedule/on-hold': { visits: [] },
    '/admin/schedule/unassigned': { visits: [] },
    '/admin/inventory/order-cart': { lines: [], groups: [] },
    '/admin/inventory/tech-cart': { lines: [], groups: [] },
    '/tech/timetracking/status': { clockedIn: false },
    '/tech/follow-ups': { visits: [], alerts: [] },
    '/tech/truck-day/ready': { count: 0 },
    '/tech/walkup-estimates/setup': { enabled: false },
});

async function openAdminPage(browser, baseUrl, options = {}) {
  const { viewport = { width: 1440, height: 900 }, role = 'admin', hasTouch = false, dark = false, deviceScaleFactor = 1, answers = {} } = options;
  const { onPageError = () => {}, onRequest = () => {}, onUnmatched = () => {} } = options;
  const page = await browser.newPage({ viewport, hasTouch, deviceScaleFactor, serviceWorkers: 'block' });
  page.setDefaultNavigationTimeout(120000);
  // Keep Vite’s local development socket. Block application and external sockets.
  const vite = new URL(baseUrl.replace('http:', 'ws:'));
  await page.routeWebSocket(url => url.origin !== vite.origin || url.pathname !== '/', socket => socket.close());
  page.on('pageerror', (error) => onPageError(error.message));
  // Shaped like a staff token (Field view reads its id and role); no real signature.
  const id = `fixture-${role}`;
  const claims = Buffer.from(JSON.stringify({ type: 'access', technicianId: id, role, tokenVersion: 1, exp: 4102444800 })).toString('base64url');
  await page.addInitScript(({ token, darkKey }) => {
    localStorage.setItem('waves_admin_token', token);
    if (darkKey) localStorage.setItem(darkKey, JSON.stringify({ darkMode: true }));
    const fetchOriginal = window.fetch.bind(window);
    window.fetch = (input, init) => String(input).endsWith('/admin/usage/track')
      ? Promise.resolve(new Response('{}', { status: 200 })) : fetchOriginal(input, init);
    if (navigator.serviceWorker) navigator.serviceWorker.register = async () => ({ scope: 'synthetic-local-test' });
  }, { token: `synthetic.${claims}.token`, darkKey: dark ? DARK_KEY(id) : '' });
  const known = { ...frameAnswers(role), ...answers };
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== baseUrl || url.pathname.startsWith('/socket.io')) return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const api = url.pathname.slice(4);
    onRequest({ path: api, method: route.request().method(), fieldView: route.request().headers()['x-waves-field-view'] || null });
    // An answer for the exact query wins over one for the path.
    const key = [api + url.search, api].find((name) => Object.hasOwn(known, name));
    if (key) return route.fulfill({ json: known[key] });
    onUnmatched(api);
    return route.fulfill({ status: 404, json: { error: 'Unmatched synthetic API' } });
  });
  return page;
}

// Why the page on screen is not the current admin look, in plain words. Empty when it is.
function adminLookProblems(page, { dark = false } = {}) {
  return page.evaluate((wantDark) => {
    const root = document.documentElement;
    const shell = document.querySelector('.admin-shell-v2');
    if (!shell) return ['the admin frame is missing (.admin-shell-v2)'];
    const problems = [];
    if (!root.classList.contains('admin-app')) problems.push('the page is not marked as admin (html.admin-app)');
    const look = getComputedStyle(shell);
    if (!look.getPropertyValue('--waves-navy').trim()) problems.push('the admin colors did not load (admin-waves.css)');
    if (!/^"?Roboto/.test(look.fontFamily)) problems.push(`the font is ${look.fontFamily}, not Roboto`);
    if ((root.dataset.adminTheme === 'dark') !== wantDark) problems.push(`the theme is not ${wantDark ? 'dark' : 'light'}`);
    return problems;
  }, dark);
}

module.exports = { openAdminPage, adminLookProblems };
