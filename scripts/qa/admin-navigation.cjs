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
    await page.addInitScript(() => {
      localStorage.setItem('waves_admin_token', 'synthetic-local-token');
      const fetchOriginal = window.fetch.bind(window);
      window.fetch = (input, options) => String(input).endsWith('/admin/usage/track')
        ? Promise.resolve(new Response('{}', { status: 200 })) : fetchOriginal(input, options);
      if (navigator.serviceWorker) navigator.serviceWorker.register = async () => ({ scope: 'synthetic-local-test' });
    });
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== server.baseUrl || url.pathname.startsWith('/socket.io')) return route.abort();
      if (!url.pathname.startsWith('/api/')) return route.continue();
      const api = url.pathname.slice(4);
      report.requests.push({ path: api, method: route.request().method() });
      const fixtures = {
        '/health': { status: 'ok', gates: {} },
        '/admin/auth/me': { id: `fixture-${role}`, name: 'Fixture operator', role },
        '/admin/feature-flags': { flags: {} },
        '/admin/notifications/unread-count': { count: 0 },
        '/admin/communications/unread-count': { conversations: role === 'admin' ? 5 : 0 },
        '/admin/usage/track': { ok: true },
        '/tech/dictation/availability': { available: false },
        '/tech/rewards-scoreboard/availability': { available: false },
        '/admin/customers': { customers: [], total: 0, totalPages: 1 },
        '/admin/customers/intelligence': { totalCustomers: 0, distribution: {}, atRiskCustomers: [], pendingOutreach: [], upsells: [] },
        '/admin/leads': { leads: [], total: 0, stats: {} },
        '/admin/leads/sources': { sources: [] },
        '/admin/dispatch/technicians': { technicians: [] },
        '/admin/services': { services: [] },
        '/admin/estimates': { estimates: [], total: 0, stats: {} },
        '/admin/estimates/win-loss-slices': { slices: [] },
        '/admin/estimates/source-performance': { sources: [] },
        '/admin/intelligence-bar/quick-actions': { actions: [] },
        '/admin/intelligence-bar/threads/latest': { thread: null },
        '/admin/claude-ideas/status': { enabled: false },
        '/admin/intelligence-bar/tasks': { tasks: [] },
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
    check('Desktop Daily lists 7 one-click links with Customers active',
      (await hrefs(daily.getByRole('link'))).join(',') === '/admin/alerts,/admin/today,/admin/schedule,/admin/communications,/admin/pipeline?tab=leads,/admin/customers,/admin/dashboard'
      && await daily.getByRole('link', { name: 'Customers', exact: true }).getAttribute('aria-current') === 'page');
    check('Desktop Manage lists 4 collapsed groups',
      (await manage.getByRole('button').allTextContents()).join('|') === 'Money|Field|Growth|Team & System'
      && await manage.locator('button[aria-expanded="false"]').count() === 4);
    check('Quotes replaces Sales in desktop navigation',
      await daily.getByRole('link', { name: 'Quotes', exact: true }).getAttribute('href') === '/admin/pipeline?tab=leads'
      && await nav.getByRole('link', { name: 'Sales', exact: true }).count() === 0
      && await nav.getByRole('button', { name: 'Sales', exact: true }).count() === 0);

    const fieldBtn = manage.getByRole('button', { name: 'Field', exact: true });
    const formsLink = manage.getByRole('link', { name: 'Forms', exact: true });
    const inventory = manage.getByRole('link', { name: 'Inventory', exact: true });
    await fieldBtn.click();
    await formsLink.waitFor();
    await inventory.waitFor();
    check('Field opens Forms and Inventory without navigating',
      new URL(desktop.url()).pathname === '/admin/customers'
      && await formsLink.getAttribute('href') === '/admin/projects'
      && await inventory.getAttribute('href') === '/admin/inventory');
    await desktop.reload();
    await formsLink.waitFor();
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
      return rows.length === 11 && rows.every(row => {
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
      (await sections.getByRole('button').allTextContents()).join('|') === 'Leads|Follow-Up|Estimates|Sources|Analytics');
    check('The leads view is selected', await sections.getByRole('button', { name: 'Leads' }).getAttribute('aria-current') === 'page');
    await desktop.goto(`${server.baseUrl}/admin/pipeline?tab=estimates`);
    await sections.getByRole('button', { name: 'Estimates', exact: true }).waitFor();
    check('A direct Estimates link selects Estimates and retains Quotes in the sidebar',
      await sections.getByRole('button', { name: 'Estimates', exact: true }).getAttribute('aria-current') === 'page'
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
    await finder.getByText('Today and later', { exact: true }).waitFor();
    await scopes.getByRole('button', { name: 'Quotes', exact: true }).click();
    await finder.getByText('Excludes archived quotes', { exact: true }).waitFor();
    await scopes.getByRole('button', { name: 'People & pages', exact: true }).click();
    await finder.getByText('0 of 3 pinned', { exact: true }).waitFor();
    check('Search scopes switch cleanly', await scopes.getByRole('button', { name: 'People & pages', exact: true }).getAttribute('aria-pressed') === 'true');

    for (const alias of ['Reports', 'State Forms']) {
      await search.fill(alias);
      check(`${alias} finds Forms`, await pagesList.getByRole('link', { name: /^Forms\b/ }).getAttribute('href') === '/admin/projects');
    }
    await search.fill('Recovery');
    check('Old page names retain their canonical routes', await pagesList.getByRole('link', { name: /Recovery/ }).getAttribute('href') === '/admin/billing-recovery');
    await search.fill('Accounting');
    await pagesList.getByRole('link', { name: /General Ledger/ }).waitFor();
    check('Accounting results preserve Banking, Taxes, General Ledger order',
      (await hrefs(pagesList.getByRole('link'))).join(',') === '/admin/banking,/admin/tax,/admin/accounting');
    await search.press('ArrowDown');
    check('Down selects the first result', await isFocused(pagesList.getByRole('link', { name: /Banking/ })));
    await desktop.keyboard.press('End');
    check('End selects the last result', await isFocused(pagesList.getByRole('link', { name: /General Ledger/ })));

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
    const assistantInput = desktop.getByPlaceholder(/Ask anything/);
    await assistantInput.waitFor();
    await desktop.keyboard.press('Escape');
    await assistantInput.waitFor({ state: 'hidden' });
    check('Desktop finder-to-assistant handoff restores the original search trigger', await isFocused(searchBtn));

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
    await assistantInput.waitFor();
    await assistantInput.fill('Unsent fixture question');
    await desktop.keyboard.press('Control+k');
    await finder.waitFor();
    await finder.getByRole('button', { name: 'Ask Waves', exact: true }).click();
    await assistantInput.waitFor();
    check('Ask Waves keeps its unsent question across page search', await assistantInput.inputValue() === 'Unsent fixture question');
    await desktop.keyboard.press('Escape');
    await assistantInput.waitFor({ state: 'hidden' });
    check('Repeated mode switches retain the original keyboard focus target', await isFocused(searchBtn));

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
    check('Phone Menu renders 5 business sections and System links without repeating bottom tabs',
      (await workspaces.getByRole('button').allTextContents()).join('|') === 'Money|Field|Sales|Growth|Team'
      && (await hrefs(system.getByRole('link'))).join(',') === '/admin/agents,/admin/settings'
      && await mobileMain.getByRole('link', { name: /^(Schedule|Messages|Quotes|Customers)$/ }).count() === 0);
    await workspaces.getByRole('button', { name: 'Field', exact: true }).click();
    await workspaces.getByRole('link', { name: 'Today', exact: true }).waitFor();
    check('Phone Menu Field section lists Today and Forms',
      await workspaces.getByRole('link', { name: 'Today', exact: true }).getAttribute('href') === '/admin/today'
      && await workspaces.getByRole('link', { name: 'Forms', exact: true }).getAttribute('href') === '/admin/projects');
    await shot(mobile, 'mobile-directory-390');
    check('Phone has no menu button, no side menu, and no horizontal overflow',
      await mobile.getByRole('button', { name: 'Open menu' }).count() === 0
      && await mobile.locator('#admin-sidebar').count() === 0
      && await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));

    const fieldViewSwitch = mobileMain.getByRole('switch', { name: 'Field view', exact: true });
    await fieldViewSwitch.click();
    await mobileTabs.getByRole('link', { name: 'Today', exact: true }).waitFor();
    check('Field view replaces Quotes with Today on the phone tab bar',
      await fieldViewSwitch.getAttribute('aria-checked') === 'true'
      && await mobileTabs.getByRole('link', { name: 'Quotes', exact: true }).count() === 0);
    await workspaces.getByRole('button', { name: 'Sales', exact: true }).click();
    check('Field view moves Quotes into Sales and removes Today from the directory',
      await workspaces.getByRole('link', { name: 'Quotes', exact: true }).isVisible()
      && await workspaces.getByRole('link', { name: 'Today', exact: true }).count() === 0);
    await fieldViewSwitch.click();
    await mobileTabs.getByRole('link', { name: 'Quotes', exact: true }).waitFor();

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
    await mobile.getByPlaceholder(/Ask anything/).waitFor();
    await mobile.keyboard.press('Escape');
    await mobile.getByPlaceholder(/Ask anything/).waitFor({ state: 'hidden' });
    check('Closing Ask Waves from page search returns focus to the top-bar search button', await isFocused(topSearch));
    const topAsk = mobile.getByRole('button', { name: 'Ask Waves', exact: true });
    await topAsk.click();
    await mobile.getByPlaceholder(/Ask anything/).waitFor();
    await mobile.keyboard.press('Escape');
    await mobile.getByPlaceholder(/Ask anything/).waitFor({ state: 'hidden' });
    check('Closing Ask Waves returns focus to the top-bar Ask button', await isFocused(topAsk));

    await mobile.goto(`${server.baseUrl}/admin/more`);
    await mobile.getByRole('group', { name: 'Pinned pages' }).waitFor();
    check('Phone Menu shares saved pinned pages', await mobile.getByRole('group', { name: 'Pinned pages' }).getByRole('link', { name: 'Inventory', exact: true }).isVisible());
    await topSearch.click();
    await mobileFinder.getByRole('button', { name: 'Ask Waves', exact: true }).click();
    await mobile.getByPlaceholder(/Ask anything/).waitFor();
    await mobile.keyboard.press('Escape');
    await mobile.getByPlaceholder(/Ask anything/).waitFor({ state: 'hidden' });
    check('Mobile finder-to-assistant handoff restores the persistent search trigger', await isFocused(topSearch));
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
      (await hrefs(techTabs.getByRole('link'))).join(',') === '/admin/today,/admin/schedule,/admin/communications,/admin/customers,/admin/more'
      && await tech.getByRole('button', { name: /^(Money|Sales|Growth)$/ }).count() === 0
      && await tech.getByRole('link', { name: 'Agents', exact: true }).count() === 0
      && await tech.getByRole('switch', { name: 'Field view', exact: true }).count() === 0);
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
      (await hrefs(techNav.getByRole('group', { name: 'Daily', exact: true }).getByRole('link'))).join(',') === '/admin/today,/admin/schedule,/admin/communications,/admin/customers'
      && (await techNav.getByRole('group', { name: 'Manage', exact: true }).getByRole('button').allTextContents()).join('|') === 'Field|Team & System'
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
