"use strict";
/* global document, localStorage, innerWidth, getComputedStyle */
// Synthetic frontend-only QA. Every API response is fulfilled in-process;
// external HTTP requests and sockets are blocked.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { previewServer, launchBrowser, evidence, waitForFonts } = require("./browser");

const root = path.resolve(__dirname, "../..");
const output = path.join(root, ".tmp/admin-social-foundation");
const html = (dark) => `<!doctype html><html class="admin-app"${dark ? ' data-admin-theme="dark"' : ""}><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/src/index.css"><link rel="stylesheet" href="/src/styles/brand-tokens.css"></head><body><main id="root" class="admin-shell-v2 p-4" style="min-height:100vh"></main><script type="module">
import RefreshRuntime from '/@react-refresh';
RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$=()=>{}; window.$RefreshSig$=()=>type=>type; window.__vite_plugin_react_preamble_installed__=true;
const React = (await import('/node_modules/.vite/deps/react.js')).default;
const { createRoot } = (await import('/node_modules/.vite/deps/react-dom_client.js')).default;
const Page = (await import('/src/pages/admin/SocialMediaPage.jsx')).default;
const source = await (await fetch('/src/pages/admin/SocialMediaPage.jsx')).text();
const routerPath = source.match(/from "([^"]*react-router-dom[^"]*)"/)[1];
const { BrowserRouter } = await import(routerPath);
await import('/src/styles/admin-waves.css');
await import('/src/styles/admin-dark.css');
createRoot(document.getElementById('root')).render(React.createElement(BrowserRouter, null, React.createElement(Page)));
</script></body></html>`;

const site = { enabled: true, configured: true };
const post = (id, title, at, sites, more = {}) => ({ id, title, at, sites, failedSites: [], reasons: [], canFix: false, ...more });
const words = "Chimney cap missing? Roof rats walk right in. A steel cap closes the gap for good, no spray needed.";
const GET = {
  "/social-media/status": { automation: { enabled: true, paused: false, dryRun: false, scheduledPosts: true }, platforms: { facebook: site, instagram: site, gbp: site, linkedin: { ...site, connected: true } } },
  "/social-media/alerts": { active: false },
  "/social-media/posts": {
    notPosted: [post("p1", "Chimney cap missing? Roof rats walk right in", "2026-12-25T14:15:00Z", ["facebook", "instagram"], { canFix: true, reasons: ["“Closes the gap for good” promises a permanent fix"], captions: { facebook: words, instagram: words } })],
    next: [post("n1", "Why roof rats love an open chimney", "2099-12-30T17:15:00Z", ["gbp"])],
    posted: [
      post("d1", "Pantry moths in the flour? Start here", "2026-12-26T17:15:00Z", ["gbp"]),
      post("d2", "SyntheticHeadlineWithNoSpacesAnywhereThatStillHasToFitOnAPhoneScreenWithoutPushingItWider and then two more lines of ordinary words that must be cut short", "2026-12-26T14:15:00Z", ["gbp", "facebook", "instagram", "linkedin"], { failedSites: ["instagram"], reasons: ["The access token for this account has expired"] }),
    ],
    more: true,
  },
  "/social-media/analytics": { summary: { totalPosts: 8, published: 7, successRate: 88, postsPerWeek: 3, mostActivePlatform: "facebook", engagementRanked: true, engagementSyncedPosts: 2 }, byPlatform: { facebook: { success: 5, failed: 1, skipped: 0, total: 6 }, gbp: { success: 3, failed: 0, skipped: 1, scheduled: 2, draft: 1, total: 7 } }, weeklyPosts: Array.from({ length: 12 }, (_, i) => ({ week: new Date(Date.UTC(2026, 5, 21 + i * 7)).toISOString().slice(0, 10), posts: [2, 0, 3, 1, 0, 2, 12, 4, 0, 2, 1, 3][i], platforms: [{ gbp: 2 }, {}, { gbp: 1, facebook: 3 }, { linkedin: 1 }, {}, { gbp: 2, twitter: 1 }, { gbp: 12, facebook: 10, instagram: 8 }, { gbp: 4, linkedin: 2 }, {}, { twitter: 2 }, { gbp: 1 }, { gbp: 3, youtube: 1 }][i] })), topPosts: [{ id: "post-1", title: "Synthetic social post", publishedAt: "2026-09-11T14:00:00Z", engagement: { likes: 4, comments: 2, shares: 1, score: 15 } }, { id: "post-2", title: "Synthetic post with a longer title that wraps on a phone", publishedAt: "2026-09-10T14:00:00Z", engagement: { likes: 1, comments: 0, shares: null, score: 1 } }] },
};
const POST = { "/social-media/preview": { gbp: "Swarmers on the sill?", facebook: "Swarmers on the sill?", instagram: "Swarmers on the sill?", linkedin: "Swarmers on the sill?" }, "/social-media/posts/p1/fix": { success: true } };

function visibleTypography() {
  const visible = (node) => node.getClientRects().length > 0 && !node.closest("[hidden], [inert]");
  return [...document.querySelectorAll("*")]
    .filter(visible)
    .filter((node) => [...node.childNodes].some((child) => child.nodeType === 3 && child.textContent.trim()))
    .filter((node) => parseFloat(getComputedStyle(node).fontSize) < 14)
    .map((node) => ({ text: node.textContent.trim().slice(0, 60), font: getComputedStyle(node).fontSize }));
}

async function main() {
  fs.mkdirSync(output, { recursive: true });
  const report = { ...evidence(root), passed: false, screenshots: [], unmatched: [], pageErrors: [] };
  const server = await previewServer(root, process.env.ADMIN_UI_PREVIEW_URL);
  let browser = null;
  const check = async (width, dark) => {
    const name = (screen) => `${screen}-${width}${dark ? "-dark" : ""}`;
    const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 1000 }, deviceScaleFactor: 2, hasTouch: width === 390, serviceWorkers: "block", timezoneId: "America/New_York" });
    const page = await context.newPage();
    const writes = [];
    await page.addInitScript(() => localStorage.setItem("waves_admin_token", "synthetic-token"));
    await page.routeWebSocket("**/*", (socket) => socket.close());
    page.on("pageerror", (error) => report.pageErrors.push(`${width}: ${error.message}`));
    await page.route("**/*", (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== server.baseUrl) return route.abort();
      if (url.pathname === "/qa-social") return route.fulfill({ contentType: "text/html", body: html(dark) });
      if (!url.pathname.startsWith("/api/")) return route.continue();
      if (url.pathname === "/api/tech/dictation/availability") return route.fulfill({ contentType: "application/json", body: JSON.stringify({ available: true }) });
      const call = url.pathname.replace("/api/admin", "");
      // The technicians' videos are off here: their list answers 404 and nothing shows.
      if (call === "/social-videos") return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
      const write = request.method() !== "GET";
      if (write) writes.push([call, request.postDataJSON()]);
      const body = (write ? POST : GET)[call];
      if (!body) report.unmatched.push(`${request.method()} ${call}`);
      return route.fulfill({ status: body ? 200 : 404, contentType: "application/json", body: JSON.stringify(body || {}) });
    });
    const capture = async (screen, fullPage = true) => {
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `horizontal overflow in ${name(screen)}`);
      assert.deepEqual(await page.evaluate(visibleTypography), [], `small text in ${name(screen)}`);
      await page.screenshot({ path: path.join(output, `${name(screen)}.png`), fullPage, animations: "disabled" });
      report.screenshots.push(name(screen));
    };
    await page.goto(`${server.baseUrl}/qa-social`, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.getByText("Pantry moths", { exact: false }).waitFor();
    await waitForFonts(page);
    await capture("posts");

    await page.getByRole("button", { name: "Fix", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await capture("fix", false);
    await dialog.getByRole("textbox", { name: "Caption" }).fill("A steel cap keeps them out.");
    await dialog.getByRole("button", { name: "Post", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
    assert.deepEqual(writes.at(-1), ["/social-media/posts/p1/fix", { captions: { facebook: "A steel cap keeps them out.", instagram: "A steel cap keeps them out." } }]);

    await page.getByRole("button", { name: "Post", exact: true }).click();
    await dialog.getByRole("textbox", { name: "About" }).fill("Termite swarm season in Sarasota");
    await capture("new", false);
    await dialog.getByRole("button", { name: "Write", exact: true }).click();
    await dialog.getByRole("button", { name: "Schedule", exact: true }).waitFor();
    await capture("written", false);
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await page.getByRole("button", { name: "Leave", exact: true }).click();

    await page.getByRole("button", { name: "Dashboard", exact: true }).click();
    await page.locator("[data-chart-draw]").first().waitFor();
    for (const card of await page.locator("[data-chart-draw]").all()) await card.scrollIntoViewIfNeeded();
    await page.waitForFunction(() => !document.querySelector('[data-chart-draw="wait"]'));
    await page.evaluate(() => scrollTo(0, 0));
    await capture("dashboard");
    await context.close();
  };
  try {
    browser = await launchBrowser();
    await Promise.all([[390, false], [390, true], [1440, false], [1440, true]].map(([width, dark]) => check(width, dark)));
    assert.deepEqual(report.unmatched, []);
    assert.deepEqual(report.pageErrors, []);
    report.passed = true;
  } finally {
    fs.writeFileSync(path.join(output, "report.json"), JSON.stringify(report, null, 2));
    try { if (browser) await browser.close(); }
    finally { await server.close(); }
  }
  console.log(`Admin social proof passed: ${report.screenshots.length} screens. Evidence: ${output}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
