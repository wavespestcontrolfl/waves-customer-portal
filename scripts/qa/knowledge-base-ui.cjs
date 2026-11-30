'use strict';
// Actual-route UI proof for the unified 3-tab Knowledge workspace with fictional fixtures.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { webkit } = require('playwright');
const { previewServer, launchBrowser, evidence, waitForFonts } = require('./browser');
const root = path.resolve(__dirname, '../..');
const output = path.join(root, '.tmp/knowledge-base-ui');
const entryFixture = {
  id: 'fixture-entry',
  title: 'Fixture knowledge entry with a deliberately long operational title',
  content: 'Fictional local knowledge content.\n\nThis is not treatment guidance.',
  category: 'operations',
  tags: '["fixture","operations"]',
  confidence: 'medium',
  status: 'active',
  source: 'manual',
  visible_to_techs: false,
  verified_by: 'Fixture operator',
  last_verified_at: '2026-09-01T14:00:00Z',
  created_at: '2026-08-01T14:00:00Z',
  updated_at: '2026-09-01T14:00:00Z',
};

async function main() {
  fs.mkdirSync(output, { recursive: true });
  const report = { ...evidence(root), passed: false, sizes: [], scenarios: [], requests: [], unmatched: [], pageErrors: [], screenshots: [] };
  let server, chrome, safari;
  try {
    server = await previewServer(root); chrome = await launchBrowser(); safari = await webkit.launch();
    for (const [name, browser, touch] of [['desktop', chrome, false], ['mobile', safari, true]]) {
      const context = await browser.newContext({ viewport: { width: touch ? 390 : 1440, height: 900 }, hasTouch: touch, serviceWorkers: 'block', timezoneId: 'America/New_York' });
      const page = await context.newPage(); page.setDefaultTimeout(15000);
      const entries = [{ ...entryFixture }];
      let fixtureRole = 'admin';
      await page.addInitScript(() => {
        localStorage.setItem('waves_admin_token', 'synthetic-local-token');
        localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'fixture-user', role: 'admin', name: 'Fixture operator' }));
      });
      page.on('pageerror', (error) => report.pageErrors.push(error.message));
      await page.routeWebSocket('**/*', (socket) => socket.close());
      await page.route('**/*', async (route) => {
        const request = route.request(), url = new URL(request.url()), method = request.method();
        if (url.origin !== server.baseUrl || url.pathname.startsWith('/socket.io')) return route.abort();
        if (!url.pathname.startsWith('/api/')) return route.continue();
        let body = {}, status = 200;
        const payload = request.postData() ? request.postDataJSON() : null;
        report.requests.push({ name, method, path: url.pathname, search: url.search, body: payload });
        if (url.pathname.startsWith('/api/admin/company-facts')) {
          const state = url.searchParams.get('status');
          const facts = { draft: [{ id: '11111111-1111-4111-8111-111111111111', topic: 'Fixture company fact', fact_text: 'We service the fixture area.', status: 'draft', check_result: { blocks: [], warnings: [] }, created_at: '2026-11-25T15:00:00Z' }], approved: [], retired: [] }[state] || [];
          body = url.pathname.endsWith('/history') ? { events: [] } : url.pathname.endsWith('/preview') ? { lines: '', count: 0, version: '', ids: [] } : { facts, nextCursor: null, viewer: { ownerActions: fixtureRole === 'admin' } };
        } else if (url.pathname === '/api/admin/kb/stats') {
          body = { active: entries.length, techVisible: entries.filter((e) => e.visible_to_techs).length, flagged: 0, stale: 0, lowConfidence: 0 };
        } else if (url.pathname === '/api/admin/kb' && method === 'GET') {
          body = { entries, total: entries.length, page: 1 };
        } else if (url.pathname === '/api/admin/kb/search') {
          body = { results: entries.filter((e) => e.title.toLowerCase().includes((url.searchParams.get('q') || '').toLowerCase())), query: url.searchParams.get('q') };
        } else if (url.pathname === '/api/admin/kb/fixture-entry' && method === 'PUT') {
          Object.assign(entries[0], payload); body = entries[0];
        } else if (url.pathname === '/api/admin/knowledge/ops-rules') {
          body = { rules: [{ id: 'ops-rule:protocols/routing-rules', path: 'wiki/protocols/routing-rules.md', category: 'protocols', title: 'Routing Rules', content: 'Fixture ops rule', updatedAt: '2026-11-29T12:00:00Z', readOnly: true }], total: 1 };
        } else if (url.pathname === '/api/admin/knowledge/health') {
          body = { healthScore: 95, totalArticles: entries.length, techVisibleCount: 0, citedResearchCount: 148, issues: [], gaps: [], corpora: [{ source: 'product_catalog', docs: 236, chunks: 236, lastSyncedAt: '2026-11-29T22:00:00Z' }] };
        } else if (url.pathname === '/api/admin/auth/me') {
          body = { id: 'fixture-user', role: fixtureRole, name: 'Fixture operator' };
        } else if (url.pathname === '/api/admin/feature-flags') {
          body = { flags: {} };
        } else if (['/api/admin/notifications/unread-count', '/api/admin/communications/unread-count'].includes(url.pathname)) {
          body = { count: 0, conversations: 0 };
        } else if (url.pathname === '/api/admin/usage/track') {
          body = { ok: true };
        } else {
          report.unmatched.push(`${method} ${url.pathname}`); status = 404;
        }
        return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
      });

      for (const tab of ['articles', 'company-facts', 'health']) {
        await page.goto(`${server.baseUrl}/admin/knowledge?tab=${tab}`);
        await page.getByRole('heading', { name: 'Knowledge', exact: true }).waitFor();
        await waitForFonts(page);
        if (tab === 'articles') await page.getByText(entryFixture.title, { exact: true }).waitFor();
        if (tab === 'company-facts') await page.getByText('Fixture company fact', { exact: true }).waitFor();
        if (tab === 'health') await page.getByText('Live search index corpora', { exact: true }).waitFor();
      }

      fixtureRole = 'technician';
      await page.goto(`${server.baseUrl}/admin/knowledge?area=base&kbTab=tokens`);
      await page.getByText(entryFixture.title, { exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Company facts' }).count(), 0);
      report.scenarios.push({ name, passed: true });
      await context.close();
    }
    assert.deepEqual(report.unmatched, []);
    assert.deepEqual(report.pageErrors, []);
    report.passed = true;
  } finally {
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
    await safari?.close(); await chrome?.close(); await server?.close();
  }
  console.log('Unified Knowledge UI proof passed.');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
