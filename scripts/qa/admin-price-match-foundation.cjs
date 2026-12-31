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
// A made-up product picture: the screen reads every picture by product id.
const PICTURE = "data:image/svg+xml;utf8,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20viewBox='0%200%2044%2044'%3E%3Crect%20x='12'%20y='8'%20width='20'%20height='30'%20rx='4'%20fill='teal'/%3E%3C/svg%3E";
// PRICE_MATCH_WEEK=<file> shows another week than this made-up one.
const weekFixture = () => (process.env.PRICE_MATCH_WEEK ? JSON.parse(fs.readFileSync(process.env.PRICE_MATCH_WEEK, "utf8")) : {
  from: "2026-11-24", spent: 1000, overpaid: 30, overpaidPct: 0.03, savedFromList: 12, savedFrom: "2026-12-24", rest: [], stores: [{ store: "Fixture vendor", prices: 14, reason: null, on: "2026-12-30" }, { store: "Fixture shop", prices: 0, reason: "blocked", on: "2026-12-30" }], points: { available: 2000, readOn: "2026-12-01" },
  week: [{
    key: "p1", productId: "p1", name: "Fixture Termiticide SC 78 fl oz. Bottle", latest: paid(100, "2026-12-20"), lowest: paid(90, "2026-06-01"), overpaidPerUnit: 12, risePerUnit: 10, yearlySaving: 200,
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
  myList: [{ key: "p2", productId: null, name: "Fixture bait", status: "asked", wantedPrice: 20, priceNow: 22, readOn: "2026-12-27" }],
});
const output = path.join(root, ".tmp/admin-price-match-foundation");
// A draft that is over is an earlier email: it leaves the waiting list for the list below it.
const isOver = (draft) => ["sent", "dismissed", "superseded"].includes(draft.status);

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
    for (const width of [390, 700, 820, 1024, 1440]) {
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
        else if (key === "GET /api/admin/inventory/photos") body = { photos: { p1: PICTURE } };
        else if (key === "GET /api/admin/price-match/drafts") {
          const earlier = url.searchParams.get("status") === "history";
          const drafts = [draft].filter((d) => !empty && isOver(d) === earlier);
          body = earlier ? { drafts, more: false } : { drafts };
          if (failList && !earlier) {
            status = 503;
            body = { error: "Synthetic list failure" };
          }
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
            status = 409;
            body = {
              error: "Synthetic send configuration failure",
              code: "not_configured",
            };
          } else {
            const now = new Date().toISOString();
            const done = {
              send: { status: "sent", sent_at: now, sent_by: "Fixture operator" },
              dismiss: { status: "dismissed", dismissed_at: now, sent_by: "Fixture operator" },
              reset: { status: "pending" },
            };
            draft = { ...draft, ...done[action] };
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
      // The waiting draft opens by itself. Send and Dismiss each ask first, in a pop-up.
      const question = page.getByRole("dialog");
      const poll = () => page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await page
        .getByRole("button", { name: "Send", exact: true })
        .waitFor();
      await waitForFonts(page);
      // The one catalog product with a picture shows it beside its name, a full tap wide; the list row without one keeps the place.
      const picture = page.getByRole("button", { name: "Enlarge picture of Fixture Termiticide SC 78 fl oz. Bottle" });
      await picture.waitFor();
      // The picture is read lazily, so its box is there before it is. Wait for the picture itself, then measure it.
      await page.waitForFunction((img) => img.complete && img.naturalWidth > 0, await picture.locator("img").elementHandle());
      assert.equal(await picture.locator("img").evaluate((img) => img.offsetWidth), 44);
      assert.equal(await page.locator("main img[src^='data:image/svg+xml']").count(), 1);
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
          .getByLabel("Draft review")
          .getByRole("link", { name: "See it" })
          .getAttribute("href"),
        "https://example.invalid/proof",
      );
      await page.screenshot({
        path: path.join(output, `review-${width}.png`),
        fullPage: true,
      });
      await page
        .getByRole("button", { name: "Send", exact: true })
        .click();
      await question
        .getByText("Email this price-match request to rep@example.invalid?")
        .waitFor();
      assert.equal(writes.length, 0);
      await question.getByRole("button", { name: "Cancel", exact: true }).click();
      await question.waitFor({ state: "detached" });
      assert.equal(writes.length, 0);
      failSend = true;
      await page
        .getByRole("button", { name: "Send", exact: true })
        .click();
      await question.getByRole("button", { name: "Send", exact: true }).click();
      await page
        .getByRole("alert")
        .filter({ hasText: "Synthetic send configuration failure" })
        .waitFor();
      failSend = false;
      await page
        .getByRole("button", { name: "Send", exact: true })
        .click();
      await question.getByRole("button", { name: "Send", exact: true }).click();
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
      // The sent email is an earlier one now: it opens to read, with nothing to press but the X.
      assert.equal(await page.getByLabel("Draft review").count(), 0); // nothing waits: no empty box, no sentence
      await page.getByRole("heading", { name: "Earlier emails" }).waitFor();
      await page
        .getByRole("button", { name: /QA price match request/ })
        .click();
      await question.getByText("To rep@example.invalid").waitFor();
      assert.equal(
        await question
          .locator('iframe[title="Price-match email preview"]')
          .getAttribute("sandbox"),
        "",
      );
      assert.deepEqual(
        await question.getByRole("button").evaluateAll((buttons) =>
          buttons.map((button) => button.getAttribute("aria-label")),
        ),
        ["Close"],
      );
      const popup = await question.locator("[data-modal-panel]").evaluate((el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right };
      });
      assert.ok(popup.left >= 0 && popup.right <= width + 1, JSON.stringify(popup));
      await page.screenshot({ path: path.join(output, `earlier-${width}.png`) });
      await question.getByRole("button", { name: "Close", exact: true }).click();
      await page.getByText("1 of 2 gave a price", { exact: true }).click();
      await page.getByText("Fixture shop: Turned our check away, Dec 30").scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(output, `stores-${width}.png`) });
      await question.waitFor({ state: "detached" });
      draft = {
        ...draft,
        status: "sending",
        claimed_at: new Date().toISOString(),
        send_attempted_at: new Date().toISOString(),
      };
      await poll();
      // It waits again: the first line with its name is the waiting one, above the earlier emails.
      await page.getByText(/^Sending, created/).waitFor();
      await page
        .getByRole("button", { name: /QA price match request/ })
        .first()
        .click();
      await page.getByText(/A send was attempted/).waitFor();
      assert.equal(
        await page
          .getByRole("button", { name: "Dismiss", exact: true })
          .count(),
        0,
      );
      assert.equal(
        await page.getByRole("button", { name: "Back to review", exact: true }).count(),
        0,
      );
      draft = {
        ...draft,
        claimed_at: new Date(Date.now() - 11 * 60000).toISOString(),
        send_attempted_at: null,
      };
      await poll();
      await page.getByRole("button", { name: "Back to review", exact: true }).click();
      await page
        .getByRole("status")
        .filter({ hasText: "Draft is back to review." })
        .waitFor();
      await page.getByRole("button", { name: "Dismiss", exact: true }).click();
      await question.getByText(/stay off new drafts for 90 days/).waitFor();
      assert.equal(writes.at(-1).key.split("/").at(-1), "reset"); // asked, not yet done
      await question.getByRole("button", { name: "Dismiss", exact: true }).click();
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
      await poll();
      await page
        .getByRole("alert")
        .filter({ hasText: "Synthetic list failure" })
        .waitFor();
      failList = false;
      empty = true;
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      await page.getByRole("alert").filter({ hasText: "Synthetic list failure" }).waitFor({ state: "detached" });
      // Everything that takes a tap is a full tap tall: buttons, links and the lines that open a closed list.
      const small = await page
        .locator("main .ui-surface .ui-surface")
        .evaluate((root) =>
          [...root.querySelectorAll("button, a, summary")]
            .filter(
              (e) =>
                e.getClientRects().length &&
                e.getBoundingClientRect().height < 43,
            )
            .map((e) => e.textContent),
        );
      assert.deepEqual(small, []);
      assert.equal(await page.locator("main .ui-surface .ui-surface").evaluate((root) => root.scrollWidth > root.clientWidth), false);
      await page.screenshot({
        path: path.join(output, `empty-${width}.png`),
        fullPage: true,
      });
      report.scenarios.push({
        width,
        geometry,
        sendConfirmation: true,
        earlierEmail: true,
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
