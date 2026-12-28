"use strict";
/* global window, Event, window, navigator, localStorage, innerWidth */
// Actual admin route; every API request is synthetic. No vendor email or scan runs.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  PHONE_TAB_PRELOADS,
  previewServer,
  launchBrowser,
  evidence,
  waitForFonts,
} = require("./browser");
const root = path.resolve(__dirname, "../..");
const paid = (price, on) => ({ price, on });
// PRICE_MATCH_WEEK=<file> shows another week than this made-up one.
const weekFixture = () => (process.env.PRICE_MATCH_WEEK ? JSON.parse(fs.readFileSync(process.env.PRICE_MATCH_WEEK, "utf8")) : {
  from: "2026-11-24", spent: 1000, overpaid: 30, overpaidPct: 0.03, savedFromList: 12, savedFrom: "2026-12-24", rest: [], points: { available: 2000, readOn: "2026-12-01" },
  week: [{
    key: "p1", name: "Fixture Termiticide SC 78 fl oz. Bottle", latest: paid(100, "2026-12-20"), lowest: paid(90, "2026-06-01"), overpaidPerUnit: 12, risePerUnit: 10, yearlySaving: 200,
    best: { price: 88, vendor: "Fixture vendor", generic: "Fixture Generic SC", action: "ask_match", url: "https://example.invalid/generic", shipping: null },
  }],
  watch: { endingSoon: [], wentUp: [{ itemNumber: "ZX-1", name: "Fixture regulator, 1 pint", price: 64, up: { quote: 4 }, quote: { price: 60, expiresOn: "2026-12-02", ended: true } }] },
  generics: {
    pairs: [
      { brandId: "b1", brand: "Fixture Termiticide SC", generic: "Fixture Generic SC", on: true, bought: true, verdict: "cheaper", lessPct: 0.12, brandPrice: { delivered: 100, pack: "78 fl oz", store: "Fixture vendor", rate: 1.282, per: "oz" }, genericPrice: { delivered: 88, pack: "78 fl oz", store: "Fixture vendor", rate: 1.128, per: "oz" } },
      { brandId: "b2", brand: "Fixture Dust", generic: "Fixture Copy Dust", on: false, bought: false, verdict: "not_cheaper", lessPct: -0.12, brandPrice: { delivered: 84.95, pack: "5 lb", store: "Fixture vendor", rate: 1.062, per: "oz" }, genericPrice: { delivered: 18.99, pack: "1 lb", store: "Fixture vendor", rate: 1.187, per: "oz" } },
      { brandId: "b3", brand: "Fixture Gel", generic: "Fixture Copy Gel", on: false, bought: false, verdict: "no_price", lessPct: null, brandPrice: null, genericPrice: null },
    ],
    possible: [{ product: "Fixture Fungicide", possible: "Fixture Copy Fungicide", lessPct: 0.4, price: { delivered: 50, pack: "1 pt", store: "Fixture vendor", rate: 3.125, per: "oz" }, possiblePrice: { delivered: 30, pack: "1 pt", store: "Fixture vendor", rate: 1.875, per: "oz" } }],
  },
  myList: [{ key: "p2", name: "Fixture bait", status: "asked", wantedPrice: 20, priceNow: 22, readOn: "2026-12-27" }],
});
const output = path.join(root, ".tmp/admin-price-match-foundation");

async function main() {
  fs.mkdirSync(output, { recursive: true });
  const report = {
    ...evidence(root),
    passed: false,
    scenarios: [],
    unmatched: [],
    errors: [],
  };
  const server = await previewServer(root);
  const browser = await launchBrowser();
  try {
    for (const width of [390, 820, 1440]) {
      const writes = [];
      let failList = false,
        failSend = false,
        empty = false;
      let draft = {
        id: "qa-draft",
        status: "pending",
        subject: "QA price match request",
        recipient: "rep@example.invalid",
        included_count: 1,
        created_at: new Date().toISOString(),
        html: "<p>Synthetic email preview</p>",
        matches: [
          {
            product: "Fixture product",
            competitor: {
              vendor: "Fixture vendor",
              source_url: "https://example.invalid/proof",
            },
          },
        ],
      };
      const context = await browser.newContext({
        viewport: { width, height: 1000 },
        hasTouch: width < 1440,
        timezoneId: "America/New_York",
      });
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      page.setDefaultNavigationTimeout(60000);
      await page.routeWebSocket("**/*", (socket) => socket.close());
      page.on("pageerror", (e) => report.errors.push(e.message));
      await page.addInitScript(() => {
        if (window !== window.top) return;
        // Block registration at the page boundary; Playwright's global blocker
        // probes navigator.serviceWorker inside the deliberately opaque preview.
        navigator.serviceWorker.register = async () => undefined;
        localStorage.setItem("waves_admin_token", "synthetic-token");
        localStorage.setItem(
          "waves_admin_user",
          JSON.stringify({
            id: "qa-admin",
            name: "Fixture operator",
            role: "admin",
          }),
        );
      });
      await page.route("**/*", async (route) => {
        const req = route.request(),
          url = new URL(req.url()),
          key = `${req.method()} ${url.pathname}`;
        if (
          url.origin !== server.baseUrl ||
          url.pathname.startsWith("/socket.io")
        )
          return route.abort();
        if (!url.pathname.startsWith("/api/")) return route.continue();
        let body,
          status = 200;
        // The lists the admin shell reads ahead for its phone tabs.
        const preload = req.method() === "GET" && PHONE_TAB_PRELOADS[url.pathname.slice(4)];
        if (preload) body = preload;
        else if (key === "GET /api/admin/auth/me")
          body = { id: "qa-admin", name: "Fixture operator", role: "admin" };
        else if (key === "GET /api/admin/feature-flags") body = { flags: {} };
        else if (url.pathname.endsWith("/unread-count"))
          body = { count: 0, conversations: 0 };
        else if (key === "POST /api/admin/usage/track") body = { ok: true };
        else if (key === "GET /api/admin/price-match/week") body = weekFixture();
        else if (key === "GET /api/tech/dictation/availability") body = { available: false };
        else if (key === "GET /api/admin/inventory/stats") body = { restockRequests: { open: 0 }, approvals: { pending: 0 } };
        else if (key === "GET /api/admin/price-match/drafts") {
          body = failList
            ? { error: "Synthetic list failure" }
            : {
                drafts: empty ? [] : [draft],
                recipient: "rep@example.invalid",
              };
          status = failList ? 503 : 200;
        } else if (key === "GET /api/admin/price-match/drafts/qa-draft")
          body = { draft };
        else if (key === "POST /api/admin/price-match/scan") {
          writes.push({ key, body: req.postDataJSON() });
          body = {
            evaluated: 1,
            products: ["Fixture product"],
            vendors: ["Fixture vendor"],
          };
        } else if (
          req.method() === "POST" &&
          url.pathname.startsWith("/api/admin/price-match/drafts/qa-draft/")
        ) {
          writes.push({ key, body: req.postData() });
          const action = url.pathname.split("/").at(-1);
          if (action === "send" && failSend) {
            status = 400;
            body = {
              error: "Synthetic send configuration failure",
              code: "not_configured",
            };
          } else {
            draft = {
              ...draft,
              status:
                action === "send"
                  ? "sent"
                  : action === "dismiss"
                    ? "dismissed"
                    : "pending",
            };
            body = { ok: true };
          }
        } else {
          report.unmatched.push(key);
          status = 404;
          body = { error: "Unmatched synthetic fixture" };
        }
        await route.fulfill({
          status,
          contentType: "application/json",
          body: JSON.stringify(body),
        });
      });
      await page.goto(`${server.baseUrl}/admin/price-match`, {
        waitUntil: "domcontentloaded",
      });
      await page
        .getByRole("button", { name: /QA price match request/ })
        .click();
      await page
        .getByRole("button", { name: "Send to rep…", exact: true })
        .waitFor();
      await waitForFonts(page);
      const geometry = await page.getByLabel("Draft review").evaluate((el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, width: innerWidth };
      });
      assert.ok(
        geometry.left >= 0 && geometry.right <= width + 1,
        JSON.stringify(geometry),
      );
      assert.equal(
        await page
          .locator('iframe[title="Price-match email preview"]')
          .getAttribute("sandbox"),
        "",
      );
      assert.equal(
        await page
          .getByRole("link", { name: "View listing" })
          .getAttribute("href"),
        "https://example.invalid/proof",
      );
      await page.screenshot({
        path: path.join(output, `review-${width}.png`),
        fullPage: true,
      });
      await page
        .getByRole("button", { name: "Send to rep…", exact: true })
        .click();
      assert.equal(writes.length, 0);
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      assert.equal(writes.length, 0);
      failSend = true;
      await page
        .getByRole("button", { name: "Send to rep…", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Confirm send", exact: true })
        .click();
      await page
        .getByRole("alert")
        .filter({ hasText: "Synthetic send configuration failure" })
        .waitFor();
      failSend = false;
      await page
        .getByRole("button", { name: "Send to rep…", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Confirm send", exact: true })
        .click();
      await page
        .getByRole("status")
        .filter({ hasText: "Price-match request sent" })
        .waitFor();
      assert.deepEqual(
        writes.map((w) => w.key),
        [
          "POST /api/admin/price-match/drafts/qa-draft/send",
          "POST /api/admin/price-match/drafts/qa-draft/send",
        ],
      );
      assert.ok(writes.every((w) => w.body === null));
      await page.getByRole("button", { name: "Dismiss notice" }).click();
      draft = {
        ...draft,
        status: "sending",
        claimed_at: new Date().toISOString(),
        send_attempted_at: new Date().toISOString(),
      };
      await page.getByRole("button", { name: "All", exact: true }).click();
      await page
        .getByRole("button", { name: /QA price match request/ })
        .click();
      await page.getByText(/A send was attempted/).waitFor();
      assert.equal(
        await page
          .getByRole("button", { name: "Dismiss", exact: true })
          .count(),
        0,
      );
      assert.equal(
        await page.getByRole("button", { name: "Reset", exact: true }).count(),
        0,
      );
      draft = {
        ...draft,
        claimed_at: new Date(Date.now() - 11 * 60000).toISOString(),
        send_attempted_at: null,
      };
      await page.getByRole("button", { name: "Active", exact: true }).click();
      await page
        .getByRole("button", { name: /QA price match request/ })
        .click();
      await page.getByRole("button", { name: "Reset", exact: true }).click();
      await page
        .getByRole("status")
        .filter({ hasText: "Draft reset to pending" })
        .waitFor();
      await page.getByRole("button", { name: "Dismiss", exact: true }).click();
      await page
        .getByRole("status")
        .filter({ hasText: "Draft dismissed." })
        .waitFor();
      await page
        .getByRole("button", { name: "Preview scan", exact: true })
        .click();
      await page
        .getByRole("status")
        .filter({ hasText: "Selection preview: 1 product" })
        .waitFor();
      assert.deepEqual(writes.at(-1), {
        key: "POST /api/admin/price-match/scan",
        body: { mode: "select" },
      });
      failList = true;
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await page
        .getByRole("alert")
        .filter({ hasText: "Synthetic list failure" })
        .waitFor();
      // A read that failed is never shown as an empty list.
      assert.equal(await page.getByText("No drafts in this view.").count(), 0);
      failList = false;
      empty = true;
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      await page.getByText("No drafts in this view.").waitFor();
      const small = await page
        .locator("main .ui-surface .ui-surface")
        .evaluate((root) =>
          [...root.querySelectorAll("button")]
            .filter(
              (e) =>
                e.getClientRects().length &&
                e.getBoundingClientRect().height < 43,
            )
            .map((e) => e.textContent),
        );
      assert.deepEqual(small, []);
      await page.screenshot({
        path: path.join(output, `empty-${width}.png`),
        fullPage: true,
      });
      report.scenarios.push({
        width,
        geometry,
        sendConfirmation: true,
        failedSendRecovery: true,
        staleClaimGuard: true,
        resetDismiss: true,
        scanPayload: true,
        readRecovery: true,
      });
      await context.setOffline(true);
      await context.close();
    }
    assert.deepEqual(report.unmatched, []);
    assert.deepEqual(report.errors, []);
    report.passed = true;
  } finally {
    fs.writeFileSync(
      path.join(output, "report.json"),
      JSON.stringify(report, null, 2),
    );
    try {
      await browser.close();
    } finally {
      await server.close();
    }
  }
  console.log(
    JSON.stringify({
      passed: report.passed,
      scenarios: report.scenarios.length,
      output,
    }),
  );
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
