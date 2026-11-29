'use strict';
const assert = require('node:assert/strict');
const { auditPageAccessibility } = require('../a11y');

// Audits core public customer-facing screens against WCAG 2.0/2.1 A/AA in a
// clean unauthenticated context on the private 127.0.0.1 fake-database QA server
// (zero live records, zero external requests, zero impact on logged-in journeys).
module.exports = {
  name: 'accessibility-wcag-audit',
  async run(ctx) {
    const { browser, fixture, baseUrl, waitForFonts } = ctx;
    const routes = [
      '/login',
      '/book',
      `/estimate/${fixture.token}`,
    ];
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      timezoneId: 'America/New_York',
      serviceWorkers: 'block',
    });
    try {
      await context.route('**/*', (route) => {
        const url = new URL(route.request().url());
        if (url.origin === baseUrl) return route.continue();
        return route.abort();
      });
      const a11yPage = await context.newPage();
      const audits = [];
      for (const route of routes) {
        await a11yPage.goto(`${baseUrl}${route}`, { waitUntil: 'networkidle' });
        await waitForFonts(a11yPage);
        const summary = await auditPageAccessibility(a11yPage, route);
        audits.push(summary);
      }
      const blocking = audits.flatMap((a) => a.blocking.map((v) => `${a.route}: [${v.impact}] ${v.id} (${v.nodes} nodes) — ${v.help}`));
      assert.equal(blocking.length, 0, `Critical WCAG violations detected:\n${blocking.join('\n')}`);
      return {
        routesAudited: audits.length,
        audits: audits.map((a) => ({
          route: a.route,
          passes: a.passes,
          blockingCount: a.blockingCount,
          advisoryCount: a.advisory.length,
          advisoryIds: a.advisory.map((v) => v.id),
        })),
      };
    } finally {
      await context.close();
    }
  },
};
