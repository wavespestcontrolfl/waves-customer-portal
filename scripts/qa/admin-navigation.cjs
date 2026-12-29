'use strict';
/* global window, document, localStorage, navigator, Response, Event */
// Runs the real frontend with synthetic responses. No backend or real account.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { previewServer, launchBrowser, waitForFonts, evidence } = require('./browser');
const root = path.resolve(__dirname, '../..');
const output = path.join(root, '.tmp/admin-navigation/browser');

const isFocused = (locator) => locator.evaluate((el) => el === document.activeElement);
const hrefs = (locator) => locator.evaluateAll((els) => els.map((el) => el.getAttribute('href')));

async function main() {
  fs.mkdirSync(output, { recursive: true });
  const report = { ...evidence(root), passed: false, checks: [], requests: [], unmatched: [], pageErrors: [], screenshots: [] };
  let server;
  let browser;
  const check = (name, condition) => { assert.ok(condition, name); report.checks.push(name); };

  async function openPage({ width = 1440, role = 'admin', hasTouch = false } = {}) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, hasTouch, serviceWorkers: 'block' });
    page.setDefaultNavigationTimeout(120000);
    // Keep Vite’s local development socket. Block application and external sockets.
    const vite = new URL(server.baseUrl.replace('http:', 'ws:'));
    await page.routeWebSocket(url => url.origin !== vite.origin || url.pathname !== '/', socket => socket.close());
    page.on('pageerror', (error) => report.pageErrors.push(error.message));
    // Shaped like a staff token (Field view reads its id and role); no real signature.
    const claims = Buffer.from(JSON.stringify({ type: 'access', technicianId: `fixture-${role}`, role, tokenVersion: 1, exp: 4102444800 })).toString('base64url');
    await page.addInitScript((token) => {
      localStorage.setItem('waves_admin_token', token);
      const fetchOriginal = window.fetch.bind(window);
      window.fetch = (input, options) => String(input).endsWith('/admin/usage/track')
        ? Promise.resolve(new Response('{}', { status: 200 })) : fetchOriginal(input, options);
      if (navigator.serviceWorker) navigator.serviceWorker.register = async () => ({ scope: 'synthetic-local-test' });
    }, `synthetic.${claims}.token`);
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== server.baseUrl || url.pathname.startsWith('/socket.io')) return route.abort();
      if (!url.pathname.startsWith('/api/')) return route.continue();
      const api = url.pathname.slice(4);
      report.requests.push({ path: api, method: route.request().method(), fieldView: route.request().headers()['x-waves-field-view'] || null });
      const fixtures = {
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
        '/tech/walkup-estimates/setup': { enabled: false },
      };
      if (!Object.hasOwn(fixtures, api)) {
        report.unmatched.push(api);
        return route.fulfill({ status: 404, json: { error: 'Unmatched synthetic API' } });
      }
      return route.fulfill({ json: fixtures[api] });
    });
    return page;
  }

  async function shot(page, name) {
    await waitForFonts(page);
    await page.screenshot({ path: path.join(output, `${name}.png`), animations: 'disabled' });
    report.screenshots.push(name);
  }

  try {
    server = await previewServer(root);
    browser = await launchBrowser();

    const desktop = await openPage();
    await desktop.goto(`${server.baseUrl}/admin/customers`);
    const nav = desktop.getByRole('navigation', { name: 'Admin workspaces' });
    await nav.waitFor();
    await desktop.getByRole('heading', { name: 'Customers', exact: true }).waitFor();
    await shot(desktop, 'desktop-1440');

    const daily = nav.getByRole('group', { name: 'Daily', exact: true });
    const manage = nav.getByRole('group', { name: 'Manage', exact: true });
    check('Desktop Daily lists 6 one-click links with Customers active',
      (await hrefs(daily.getByRole('link'))).join(',') === '/admin/schedule,/admin/communications,/admin/pipeline?tab=leads,/admin/customers,/admin/approvals,/admin/dashboard'
      && await daily.getByRole('link', { name: 'Customers', exact: true }).getAttribute('aria-current') === 'page');
    check('Desktop Manage lists 4 collapsed groups',
      (await manage.getByRole('button').allTextContents()).join('|') === 'Money|Field|Growth|Company'
      && await manage.locator('button[aria-expanded="false"]').count() === 4);
    check('Quotes replaces Sales in desktop navigation',
      await daily.getByRole('link', { name: 'Quotes', exact: true }).getAttribute('href') === '/admin/pipeline?tab=leads'
      && await nav.getByRole('link', { name: 'Sales', exact: true }).count() === 0
      && await nav.getByRole('button', { name: 'Sales', exact: true }).count() === 0);

    const fieldBtn = manage.getByRole('button', { name: 'Field', exact: true });
    const documentsLink = manage.getByRole('link', { name: 'Documents', exact: true });
    const inventory = manage.getByRole('link', { name: 'Inventory', exact: true });
    await fieldBtn.click();
    await documentsLink.waitFor();
    await inventory.waitFor();
    check('Field opens Documents and Inventory without navigating',
      new URL(desktop.url()).pathname === '/admin/customers'
      && await documentsLink.getAttribute('href') === '/admin/projects'
      && await inventory.getAttribute('href') === '/admin/inventory');
    await desktop.reload();
    await documentsLink.waitFor();
    await inventory.waitFor();
    check('Expansion survives reload', await fieldBtn.getAttribute('aria-expanded') === 'true');
    await fieldBtn.click();
    await inventory.waitFor({ state: 'hidden' });

    await desktop.setViewportSize({ width: 1366, height: 768 });
    // The scroll container includes trailing padding. Measure every usable row.
    await waitForFonts(desktop);
    check('All collapsed sidebar controls fit at 1366 by 768', await nav.evaluate(el => {
      const bounds = el.getBoundingClientRect();
      const rows = [...el.querySelectorAll('a, button')].filter(row => !row.closest('[hidden]'));
      return rows.length === 10 && rows.every(row => {
        const rect = row.getBoundingClientRect();
        return rect.height > 0 && rect.top >= bounds.top && rect.bottom <= bounds.bottom;
      });
    }));

    const quotesLink = daily.getByRole('link', { name: 'Quotes', exact: true });
    await quotesLink.click();
    await desktop.waitForURL((url) => url.pathname === '/admin/pipeline' && url.searchParams.get('tab') === 'leads');
    await desktop.getByRole('heading', { name: 'Quotes', exact: true }).first().waitFor();
    await daily.locator('a[aria-current="page"]', { hasText: /^Quotes$/ }).waitFor();
    check('Quotes opens the leads view and remains active', await quotesLink.getAttribute('aria-current') === 'page');

    const sections = desktop.getByRole('navigation', { name: 'Quotes section' });
    check('Quotes has one section row in workflow order',
      (await sections.getByRole('button').allTextContents()).join('|') === 'Leads|Dashboard');
    check('The leads view is selected', await sections.getByRole('button', { name: 'Leads' }).getAttribute('aria-current') === 'page');
    await desktop.goto(`${server.baseUrl}/admin/pipeline?tab=estimates`);
    await sections.locator('button[aria-current="page"]', { hasText: /^Leads$/ }).waitFor();
    check('An old Estimates link opens Leads and retains Quotes in the sidebar',
      await sections.locator('button[aria-current="page"]').count() === 1
      && await quotesLink.getAttribute('aria-current') === 'page');

    await desktop.setViewportSize({ width: 1440, height: 900 });
    const searchBtn = desktop.getByRole('button', { name: 'Search pages', exact: true });
    const finder = desktop.getByRole('dialog', { name: 'Search Waves', exact: true });
    const search = finder.getByRole('searchbox', { name: 'Search pages', exact: true });
    const scopes = finder.getByRole('group', { name: 'Search in', exact: true });
    const pagesList = finder.getByRole('list', { name: 'Pages', exact: true });
    const assistantRequests = () => report.requests.filter(({ path: api }) => api.startsWith('/admin/intelligence-bar/')).length;
    const requestsBeforeSearch = assistantRequests();

    await searchBtn.click();
    await search.waitFor();
    check('Search Waves focuses its input', await isFocused(search));
    check('Search Waves exposes People & pages, Visits, and Quotes scopes',
      (await scopes.getByRole('button').allTextContents()).join('|') === 'People & pages|Visits|Quotes'
      && await scopes.getByRole('button', { name: 'People & pages', exact: true }).getAttribute('aria-pressed') === 'true');
    await scopes.getByRole('button', { name: 'Visits', exact: true }).click();
    check('Visits is the selected scope', await scopes.getByRole('button', { name: 'Visits', exact: true }).getAttribute('aria-pressed') === 'true');
    await scopes.getByRole('button', { name: 'Quotes', exact: true }).click();
    await scopes.getByRole('button', { name: 'People & pages', exact: true }).click();
    check('No pin count before a page is pinned', await finder.getByText(/of 3 pinned/).count() === 0);
    check('Search scopes switch cleanly', await scopes.getByRole('button', { name: 'People & pages', exact: true }).getAttribute('aria-pressed') === 'true');

    for (const alias of ['Reports', 'State Forms']) {
      await search.fill(alias);
      check(`${alias} finds Documents`, await pagesList.getByRole('link', { name: /^Documents\b/ }).getAttribute('href') === '/admin/projects');
    }
    await search.fill('Recovery');
    check('Old page names retain their canonical routes', await pagesList.getByRole('link', { name: /Recovery/ }).getAttribute('href') === '/admin/billing-recovery');
    await search.fill('Accounting');
    await pagesList.getByRole('link', { name: /Taxes/ }).waitFor();
    check('Accounting results preserve Banking, Taxes order',
      (await hrefs(pagesList.getByRole('link'))).join(',') === '/admin/banking,/admin/tax');
    await search.press('ArrowDown');
    check('Down selects the first result', await isFocused(pagesList.getByRole('link', { name: /Banking/ })));
    await desktop.keyboard.press('End');
    check('End selects the last result', await isFocused(pagesList.getByRole('link', { name: /Taxes/ })));

    for (const name of ['Invoices', 'Quotes', 'Taxes']) {
      await search.fill(name);
      await finder.getByRole('button', { name: `Pin ${name}`, exact: true }).click();
    }
    await search.fill('Inventory');
    check('Three pins fill the available slots', await finder.getByRole('button', { name: 'Pin Inventory', exact: true }).isDisabled());
    await search.fill('Invoices');
    await finder.getByRole('button', { name: 'Unpin Invoices', exact: true }).click();
    await search.fill('Inventory');
    await finder.getByRole('button', { name: 'Pin Inventory', exact: true }).click();
    await search.fill('');
    await shot(desktop, 'desktop-search-pins-1440');
    check('Page search retains readable text and comfortable controls',
      await search.evaluate((el) => parseFloat(getComputedStyle(el).fontSize)) >= 16
      && (await pagesList.getByRole('link').first().boundingBox()).height >= 44);
    check('Search and pins make no assistant requests', assistantRequests() === requestsBeforeSearch);

    await desktop.keyboard.press('Escape');
    await finder.waitFor({ state: 'hidden' });
    check('Search Escape restores its trigger', await isFocused(searchBtn));
    await searchBtn.click();
    await finder.getByRole('button', { name: 'Ask Waves', exact: true }).click();
    const assistantInput = desktop.getByLabel('Ask Waves AI', { exact: true });
    await finder.waitFor({ state: 'hidden' });
    check('Ask Waves in the finder puts the cursor in the box', await isFocused(assistantInput));
    const photo = desktop.getByRole('button', { name: 'Add a photo', exact: true });
    check('The box shows its buttons while it is in use', await photo.isVisible());
    await desktop.keyboard.press('Escape');
    await photo.waitFor({ state: 'hidden' });
    check('Escape leaves the box and hides its buttons', await assistantInput.isVisible() && !await isFocused(assistantInput));

    await desktop.reload();
    const pinnedGroup = desktop.getByRole('group', { name: 'Pinned pages' });
    await pinnedGroup.waitFor();
    check('Sidebar pins survive a reload', await pinnedGroup.getByRole('link').count() === 3);
    await shot(desktop, 'desktop-pinned-sidebar-1440');

    await searchBtn.focus();
    await desktop.keyboard.press('Control+k');
    await finder.waitFor();
    await search.fill('no such page');
    await finder.getByText(/No pages match/).waitFor();
    check('No-match search offers a local empty state', await finder.getByText(/No pages match/).isVisible());
    await finder.getByRole('button', { name: 'Ask Waves', exact: true }).click();
    await assistantInput.fill('Unsent fixture question');
    await desktop.keyboard.press('Control+k');
    await finder.waitFor();
    await finder.getByRole('button', { name: 'Ask Waves', exact: true }).click();
    await assistantInput.waitFor();
    check('Ask Waves keeps its unsent question across page search', await assistantInput.inputValue() === 'Unsent fixture question');
    await assistantInput.fill('');
    await desktop.keyboard.press('Escape');

    for (const width of [820, 1024, 1440]) {
      await desktop.setViewportSize({ width, height: 900 });
      const height = (await daily.getByRole('link', { name: 'Quotes', exact: true }).boundingBox()).height;
      check(`Fine pointer target at ${width}`, height >= (width < 1024 ? 44 : 36));
    }
    await desktop.setViewportSize({ width: 700, height: 900 });
    await desktop.getByRole('navigation', { name: 'Primary' }).waitFor();
    check('Below the phone breakpoint there is no side menu and no menu button',
      await desktop.locator('#admin-sidebar').count() === 0 && await desktop.getByRole('button', { name: 'Open menu' }).count() === 0);
    await desktop.close();
    const touch = await openPage({ width: 1440, hasTouch: true });
    await touch.goto(`${server.baseUrl}/admin/customers`);
    const touchRow = touch.getByRole('link', { name: 'Quotes', exact: true });
    await touchRow.waitFor();
    check('Coarse pointer desktop keeps 44px targets', (await touchRow.boundingBox()).height >= 44);

    await touch.close();
    // On a phone the Menu tab is the one full menu.
    const mobile = await openPage({ width: 390, hasTouch: true });
    await mobile.goto(`${server.baseUrl}/admin/more`);
    await mobile.getByRole('heading', { level: 1, name: 'Menu', exact: true }).waitFor();
    const mobileTabs = mobile.getByRole('navigation', { name: 'Primary' });
    const mobileMain = mobile.locator('#admin-main');
    const workspaces = mobileMain.getByRole('region', { name: 'Workspaces', exact: true });
    const system = mobileMain.getByRole('region', { name: 'System', exact: true });
    check('Phone bottom bar shows Schedule, Messages, Quotes, Customers, Menu with Menu active',
      (await hrefs(mobileTabs.getByRole('link'))).join(',') === '/admin/dispatch?tab=schedule,/admin/communications,/admin/pipeline,/admin/customers,/admin/more'
      && await mobileTabs.getByRole('link', { name: 'Menu', exact: true }).getAttribute('aria-current') === 'page');
    check('Phone Menu renders 4 business sections and System links without repeating bottom tabs',
      (await workspaces.getByRole('button').allTextContents()).join('|') === 'Money|Field|Growth|Company'
      && (await hrefs(system.getByRole('link'))).join(',') === '/admin/approvals,/admin/agents,/admin/settings'
      && await mobileMain.getByRole('link', { name: /^(Schedule|Messages|Quotes|Customers)$/ }).count() === 0);
    await workspaces.getByRole('button', { name: 'Field', exact: true }).click();
    await workspaces.getByRole('link', { name: 'Documents', exact: true }).waitFor();
    check('Phone Menu Field section lists Documents, and not the technician time clock',
      await workspaces.getByRole('link', { name: 'Time clock and truck check', exact: true }).count() === 0
      && await workspaces.getByRole('link', { name: 'Documents', exact: true }).getAttribute('href') === '/admin/projects');
    await shot(mobile, 'mobile-directory-390');
    check('Phone has no menu button, no side menu, and no horizontal overflow',
      await mobile.getByRole('button', { name: 'Open menu' }).count() === 0
      && await mobile.locator('#admin-sidebar').count() === 0
      && await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));

    const fieldViewSwitch = mobileMain.getByRole('switch', { name: 'Field view', exact: true });
    // The switch loads the app again: a technician's landing page, tabs and menu, and the server is asked for a technician's answers.
    const sentAsTechnician = () => report.requests.filter(({ fieldView }) => fieldView === 'technician').length;
    check('An admin outside Field view sends no Field view header', sentAsTechnician() === 0);
    await fieldViewSwitch.click();
    await mobile.waitForURL(/\/admin\/dispatch/);
    const strip = mobile.getByRole('region', { name: 'Field view', exact: true });
    await strip.waitFor();
    await mobile.getByRole('tab', { name: 'Schedule', exact: true }).or(mobile.getByRole('link', { name: 'Schedule', exact: true })).first().waitFor();
    check('Field view asks the server for technician answers', sentAsTechnician() > 0);
    await shot(mobile, 'field-view-landing-390');
    await mobile.goto(`${server.baseUrl}/admin/more`);
    await fieldViewSwitch.waitFor();
    check('Field view shows the technician tabs and menu',
      (await hrefs(mobileTabs.getByRole('link'))).join(',') === '/admin/dispatch?tab=schedule,/admin/communications,/admin/customers,/admin/inventory,/admin/more'
      && await fieldViewSwitch.getAttribute('aria-checked') === 'true'
      && await mobileMain.getByRole('button', { name: /^(Money|Sales|Growth)$/ }).count() === 0
      && await mobileMain.getByRole('link', { name: 'Agents', exact: true }).count() === 0);
    const [barBox, stripBox, titleBox] = await Promise.all([mobile.locator('.admin-mobile-topbar'), strip, mobileMain.locator('h1, [data-testid="ask-waves"], input, textarea').first()].map((el) => el.boundingBox()));
    check('The Field view strip sits right under the top bar and covers nothing',
      Math.abs(stripBox.y - (barBox.y + barBox.height)) <= 1 && (!titleBox || titleBox.width <= 1 || titleBox.y >= stripBox.y + stripBox.height)
      && await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await shot(mobile, 'field-view-menu-390');
    await mobile.goto(`${server.baseUrl}/admin/invoices`);
    await mobile.waitForURL(/\/admin\/dispatch/);
    check('An office page is closed in Field view', true);
    await strip.getByRole('button', { name: 'Back', exact: true }).click();
    await mobileTabs.getByRole('link', { name: 'Quotes', exact: true }).waitFor();
    await mobile.waitForURL(/\/admin\/dispatch\?tab=schedule|\/admin\/schedule/);
    check('One tap goes back to admin, on the admin landing page', await strip.count() === 0);

    await mobile.goto(`${server.baseUrl}/admin/customers`);
    const topSearch = mobile.getByRole('button', { name: 'Search pages', exact: true });
    const mobileFinder = mobile.getByRole('dialog', { name: 'Search Waves', exact: true });
    const mobileSearch = mobileFinder.getByRole('searchbox', { name: 'Search pages', exact: true });
    await topSearch.click();
    await mobileSearch.waitFor();
    check('New browser starts without saved pins', await mobileFinder.getByRole('button', { name: /^Unpin / }).count() === 0);
    await mobileSearch.fill('Inventory');
    await mobileFinder.getByRole('button', { name: 'Pin Inventory', exact: true }).click();
    await shot(mobile, 'mobile-search-390');
    await mobileFinder.getByRole('button', { name: 'Ask Waves', exact: true }).focus();
    await mobile.keyboard.press('Tab');
    check('Page search owns focus', await isFocused(mobileFinder.getByRole('button', { name: 'Close page search' })));
    await mobile.keyboard.press('Escape');
    await mobileFinder.waitFor({ state: 'hidden' });
    check('Closing page search returns focus to the top-bar search button', await isFocused(topSearch));
    await topSearch.click();
    await mobileSearch.fill('Customers');
    await mobileSearch.press('Enter');
    await mobileFinder.waitFor({ state: 'hidden' });
    check('Same-page search dismisses page search', await mobileFinder.count() === 0);
    await topSearch.click();
    await mobileFinder.getByRole('button', { name: 'Ask Waves', exact: true }).click();
    const mobileAsk = mobile.getByLabel('Ask Waves AI', { exact: true });
    await mobileFinder.waitFor({ state: 'hidden' });
    check('Phone: Ask Waves in the finder puts the cursor in the box', await isFocused(mobileAsk));
    check('Phone box has 16px text and 44px height', await mobileAsk.evaluate((el) => parseFloat(getComputedStyle(el).fontSize)) >= 16
      && (await mobileAsk.boundingBox()).height >= 44);
    await mobile.keyboard.press('Escape');

    await mobile.goto(`${server.baseUrl}/admin/more`);
    await mobile.getByRole('group', { name: 'Pinned pages' }).waitFor();
    check('Phone Menu shares saved pinned pages', await mobile.getByRole('group', { name: 'Pinned pages' }).getByRole('link', { name: 'Inventory', exact: true }).isVisible());
    await topSearch.click();
    await mobileSearch.fill('Accounting');
    await mobile.evaluate(() => {
      Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: 440 });
      Object.defineProperty(window.visualViewport, 'offsetTop', { configurable: true, value: 60 });
      window.visualViewport.dispatchEvent(new Event('resize'));
    });
    await mobile.waitForFunction(() => {
      const dialog = document.querySelector('[role="dialog"]');
      if (!dialog) return false;
      const rect = dialog.getBoundingClientRect();
      return rect.y >= 60 && rect.y + rect.height <= 500;
    });
    check('Page search follows the visible viewport above the keyboard', true);
    await shot(mobile, 'mobile-search-keyboard-390');

    await mobile.close();
    const tech = await openPage({ width: 390, role: 'technician', hasTouch: true });
    await tech.goto(`${server.baseUrl}/admin/more`);
    await tech.getByRole('heading', { level: 1, name: 'Menu', exact: true }).waitFor();
    const techTabs = tech.getByRole('navigation', { name: 'Primary' });
    check('Technician phone tabs and Menu exclude owner-only destinations',
      (await hrefs(techTabs.getByRole('link'))).join(',') === '/admin/dispatch?tab=schedule,/admin/communications,/admin/customers,/admin/inventory,/admin/more'
      && await tech.getByRole('button', { name: /^(Money|Sales|Growth)$/ }).count() === 0
      && await tech.getByRole('link', { name: 'Agents', exact: true }).count() === 0
      && await tech.getByRole('switch', { name: 'Field view', exact: true }).count() === 0);
    check('A technician login has the Ask Waves box', await tech.getByLabel('Ask Waves AI', { exact: true }).isVisible());
    await shot(tech, 'technician-menu-390');
    await tech.getByRole('button', { name: 'Search pages', exact: true }).click();
    const techFinder = tech.getByRole('dialog', { name: 'Search Waves', exact: true });
    await techFinder.waitFor();
    check('Technician Search Waves excludes Quotes scope and restricted destinations',
      await techFinder.getByRole('group', { name: 'Search in', exact: true }).getByRole('button', { name: 'Quotes', exact: true }).count() === 0
      && await techFinder.getByRole('link', { name: /Contracts|Health|Quotes|Invoices/ }).count() === 0);

    await techFinder.getByRole('searchbox').fill('Invoices');
    await techFinder.getByText('No pages match.').waitFor();
    check('Technicians cannot pin invoices from a search', await techFinder.getByRole('button', { name: 'Pin Invoices' }).count() === 0);

    await tech.close();
    const techDesktop = await openPage({ role: 'technician' });
    await techDesktop.goto(`${server.baseUrl}/admin/customers`);
    const techNav = techDesktop.getByRole('navigation', { name: 'Admin workspaces' });
    await techNav.waitFor();
    await techDesktop.getByRole('heading', { name: 'Customers', exact: true }).waitFor();
    await shot(techDesktop, 'technician-desktop-1440');
    check('Technician desktop gets only permitted Daily links and Manage groups',
      (await hrefs(techNav.getByRole('group', { name: 'Daily', exact: true }).getByRole('link'))).join(',') === '/admin/schedule,/admin/communications,/admin/customers'
      && (await techNav.getByRole('group', { name: 'Manage', exact: true }).getByRole('button').allTextContents()).join('|') === 'Field|Company'
      && await techDesktop.getByRole('navigation', { name: 'Admin sections' }).count() === 0);

    assert.deepEqual([...new Set(report.unmatched)], [], 'Unmatched synthetic API calls');
    check('No browser render errors', report.pageErrors.length === 0);
    report.passed = true;
  } finally {
    fs.writeFileSync(path.join(output, 'verification.json'), JSON.stringify(report, null, 2));
    await browser?.close();
    await server?.close();
  }
  process.stdout.write(`${report.checks.length} browser checks passed; evidence: ${output}\n`);
}
main().catch((error) => { process.stderr.write(`${error.stack}\n`); process.exitCode = 1; });
