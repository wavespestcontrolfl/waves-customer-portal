"use strict";
/* global localStorage, document, getComputedStyle, innerWidth */
// Synthetic frontend-only QA. Every API response is fulfilled in-process and
// external requests and sockets are blocked.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  previewServer,
  launchBrowser,
  evidence,
  waitForFonts,
} = require("./browser");

const root = path.resolve(__dirname, "../..");
const output = path.join(root, ".tmp/admin-pipeline-foundation");
const leadsOnly = process.argv.includes("--leads-only");
const now = "2026-09-11T14:00:00.000Z";
const lead = {
  id: "lead-fixture",
  first_name: "Avery",
  last_name: "Example",
  phone: "+19415550100",
  email: "avery@example.test",
  status: "estimate_viewed",
  service_interest: "General Pest",
  lead_source_name: "Website",
  lead_source: "website",
  first_contact_at: now,
  last_contact_at: now,
  created_at: now,
  updated_at: now,
  response_time_minutes: 4,
  lead_type: "form_submission",
  quote_path: "both",
  quote_path_label: "Quote request + wizard",
};
const linkedLead = { ...lead, id: "linked-fixture", first_name: "Robin", status: "duplicate" };
const estimate = {
  id: "estimate-fixture",
  token: "fixture-customer-link",
  customerId: "customer-fixture",
  customerName: "Avery Example",
  customerPhone: "+19415550100",
  customerEmail: "avery@example.test",
  address: "100 Example Way, Bradenton, FL 34205",
  status: "viewed",
  createdAt: now,
  sentAt: now,
  viewedAt: now,
  lastViewedAt: now,
  viewCount: 2,
  monthlyTotal: 89,
  // A long phone-row price ("$267 per application · 4 a year · $89/mo avg").
  perApplication: [{ label: "Pest Control", amount: 267, visitsPerYear: 4 }],
  oneTimeTotal: 149,
  serviceInterest: "General Pest",
  serviceLines: [],
  source: "lead_webhook",
  isPriority: false,
  showOneTimeOption: false,
  billByInvoice: false,
};
const customer = {
  id: "customer-fixture",
  first_name: "Avery",
  last_name: "Example",
  phone: "+19415550100",
  email: "avery@example.test",
  address_line1: "100 Example Way",
  city: "Bradenton",
  state: "FL",
  zip: "34205",
  lead_source: "website",
  active: true,
};
const source = {
  id: "source-fixture",
  name: "Website",
  source_type: "website_organic",
  channel: "organic",
  // The real /admin/leads/sources payload (lead_sources.*) and the
  // component both key off is_active, not active — the QA fixture had
  // drifted from that field name, so every "active" row in the QA run
  // was actually rendered opacity-50 as if inactive.
  is_active: true,
  monthly_cost: 200,
  cost_type: "per_month",
  twilio_phone_number: "+19415550200",
  totalLeads: 12,
};

function bodyFor(url, method) {
  const p = url.pathname;
  if (p === "/api/admin/auth/me")
    return { id: "qa-admin", name: "Fixture operator", role: "admin" };
  if (p === "/api/admin/feature-flags") return { flags: {} };
  if (p === "/api/tech/dictation/availability") return { available: false };
  if (p.endsWith("/unread-count")) return { count: 0, conversations: 0 };
  if (p === "/api/admin/usage/track") return { ok: true };
  if (p === "/api/admin/consultations/stats") return { booked: 0 };
  if (p === "/api/admin/leads") return { leads: [url.searchParams.get("id") === linkedLead.id ? linkedLead : lead], total: 1 };
  if (p === "/api/admin/leads/followup-queue") return {};
  if (p === "/api/admin/leads/sources") return { sources: [source] };
  if (p === "/api/admin/customers") return { customers: [customer], total: 1 };
  if (p === "/api/admin/dispatch/technicians") return { technicians: [] };
  if (p === "/api/admin/services") return { services: [] };
  if (p === "/api/admin/leads/analytics/overview")
    return {
      total: 12,
      won: 5,
      lost: 2,
      active: 5,
      conversionRate: 41.7,
      medianResponseTime: 4,
      recentMedianResponseTime: 3,
      cpa: 40,
      // A backlog left since summer, as on the live page in December.
      avgSpeedToLead: 51019,
      openUnansweredCount: 1,
      speedToLeadSince: now,
      roi: 800,
    };
  if (p === "/api/admin/leads/analytics/quote-paths")
    return {
      windowDays: 90, bookedDays: 14, paidDays: 30, minGroup: 30, existingCustomers: 2,
      rows: [
        { path: "form", label: "Quote request", people: 80, stillOpen: 7, priceSeen: 20, linkSent: 24, booked: 16, assessment: 12, paid: 15, paidOf: 60, small: false },
        { path: "wizard", label: "Quote wizard", people: 18, stillOpen: 3, priceSeen: 15, linkSent: 12, booked: 6, assessment: 1, paid: 3, paidOf: 13, small: true },
        { path: "both", label: "Quote request + wizard", people: 4, stillOpen: 0, priceSeen: 4, linkSent: 2, booked: 2, assessment: 1, paid: 1, paidOf: 3, small: true },
      ],
    };
  if (p === "/api/admin/leads/analytics/funnel")
    return {
      funnel: [
        { stage: "new", label: "New", count: 3 },
        { stage: "estimate_viewed", label: "Estimate viewed", count: 2 },
      ],
    };
  if (p === "/api/admin/leads/analytics/by-source")
    return {
      sources: [
        {
          source,
          totalLeads: 12,
          conversions: 5,
          totalCost: 200,
          totalRevenue: 1800,
          roi: 800,
        },
      ],
    };
  if (p === "/api/admin/leads/analytics/by-channel")
    return {
      channels: [
        {
          channel: "Organic",
          totalLeads: 12,
          conversions: 5,
          totalCost: 200,
          totalRevenue: 1800,
          roi: 800,
        },
      ],
    };
  if (p === "/api/admin/leads/analytics/response")
    return {
      buckets: [
        {
          label: "Under 5 min",
          total: 8,
          won: 4,
          conversions: 4,
          conversionRate: 50,
        },
      ],
    };
  if (p === "/api/admin/leads/analytics/lost")
    // The stored code, as the staleness sweep writes it.
    return { reasons: [{ reason: "no_response", count: 2 }] };
  if (p === "/api/admin/estimates/win-loss-slices")
    return {
      resolved: 0,
      byFlagField: [],
      recurringBandsByFlag: [],
      byDisposition: [],
      byServiceLine: [],
      byLeadSource: [],
      byWaveguardTier: [],
      sentCohorts: { cohorts: [] },
    };
  if (p === "/api/admin/estimates/source-performance")
    return { drafted: 0, resolved: 0, sources: [] };
  if (method === "GET" && p === `/api/admin/estimates/${estimate.id}/follow-up-draft`)
    return { message: null };
  if (p === "/api/admin/estimates")
    return { estimates: [estimate], truncated: false };
  if (p === "/api/admin/customers/customer-fixture/estimates-summary")
    return {
      customer,
      estimates: [
        {
          id: estimate.id,
          token: estimate.token,
          status: estimate.status,
          monthly_total: estimate.monthlyTotal,
          created_at: now,
          service_interest: estimate.serviceInterest,
        },
      ],
      stats: {
        total: 1,
        accepted: 0,
        declined: 0,
        conversionRate: null,
        acceptedLifetimeMonthly: 0,
      },
      lastContact: null,
    };
  if (p === "/api/admin/customers/customer-fixture/comms") return { comms: [] };
  if (p === "/api/admin/leads/contact-matches")
    return { matches: [], total: 0 };
  if (p === "/api/admin/call-recordings/commitments/open")
    return { commitments: [], enabled: false };
  if (p === "/api/admin/leads/lead-fixture")
    return {
      lead,
      activities: [
        {
          id: "activity-contact-fixture",
          activity_type: "status_change",
          description: "Status: new → contacted",
          performed_by: "AI Call Processor",
          created_at: now,
          metadata: JSON.stringify({
            evidenceType: "live_conversation",
            evidenceId: "call-evidence-fixture-1234",
          }),
        },
      ],
      calls: [],
      ...(url.searchParams.get("leadReview") === "1"
        ? {
            linkedHistory: {
              original: null,
              canonical: null,
              linked: [linkedLead],
              unresolved: false,
              hasMore: false,
            },
          }
        : {}),
    };
  if (p === "/api/admin/leads/linked-fixture")
    return { lead: linkedLead, activities: [], calls: [], linkedHistory: { original: lead, canonical: lead, linked: [], unresolved: false, hasMore: false } };
  if (method !== "GET") return { ok: true };
  return null;
}

function visibleTypography(rootNode) {
  const visible = (node) =>
    node.getClientRects().length > 0 && !node.closest("[hidden], [inert]");
  return [...rootNode.querySelectorAll("*")]
    .filter(visible)
    .filter((node) =>
      [...node.childNodes].some(
        (child) => child.nodeType === 3 && child.textContent.trim(),
      ),
    )
    .filter((node) => parseFloat(getComputedStyle(node).fontSize) < 14)
    .map((node) => ({
      text: node.textContent.trim().slice(0, 60),
      font: getComputedStyle(node).fontSize,
    }));
}

async function main() {
  fs.mkdirSync(output, { recursive: true });
  const report = {
    ...evidence(root),
    passed: false,
    scenarios: [],
    screenshots: [],
    requests: [],
    unmatched: [],
    pageErrors: [],
  };
  let server;
  let browser;
  try {
    server = await previewServer(root);
    browser = await launchBrowser();
    for (const width of [390, 768, 1024, 1440]) {
      const context = await browser.newContext({
        viewport: { width, height: width === 390 ? 844 : 1000 },
        hasTouch: width <= 768,
        timezoneId: "America/New_York",
        serviceWorkers: "block",
      });
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      await page.addInitScript(() => {
        const realFetch = window.fetch.bind(window);
        window.fetch = (input, options) => {
          const url = new URL(String(input), window.location.href);
          if (url.pathname === "/api/admin/usage/track")
            return Promise.resolve(
              new Response("{}", {
                status: 200,
                headers: { "Content-Type": "application/json" },
              }),
            );
          return realFetch(input, options);
        };
        localStorage.setItem("waves_admin_token", "synthetic-local-token");
        localStorage.setItem(
          "waves_admin_user",
          JSON.stringify({
            id: "qa-admin",
            name: "Fixture operator",
            role: "admin",
          }),
        );
      });
      await page.routeWebSocket("**/*", (socket) => socket.close());
      page.on("pageerror", (error) =>
        report.pageErrors.push(`${width}: ${error.message}`),
      );
      await page.route("**/*", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (
          url.origin !== server.baseUrl ||
          url.pathname.startsWith("/socket.io")
        )
          return route.abort();
        if (!url.pathname.startsWith("/api/")) return route.continue();
        const key = `${request.method()} ${url.pathname}`;
        report.requests.push({ width, key, search: url.search });
        const body = bodyFor(url, request.method());
        if (body == null) {
          report.unmatched.push(key);
          return route.fulfill({
            status: 404,
            contentType: "application/json",
            body: JSON.stringify({ error: "Unmatched synthetic fixture" }),
          });
        }
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(body),
        });
      });

      await page.goto(
        `${server.baseUrl}/admin/leads?leadId=lead-fixture&leadReview=1`,
        {
          timeout: 60000,
        },
      );
      await page
        .getByRole("button", { name: "Avery Example", exact: true })
        .waitFor();
      await page.waitForURL((current) => {
        const url = new URL(current);
        return (
          url.searchParams.get("lead") === "lead-fixture" &&
          url.searchParams.get("leadReview") === "1" &&
          !url.searchParams.has("leadId")
        );
      });
      const exactLeadRequest = report.requests.find(
        (request) =>
          request.width === width &&
          request.key === "GET /api/admin/leads" &&
          new URLSearchParams(request.search).get("id") === "lead-fixture",
      );
      assert.ok(
        exactLeadRequest,
        `legacy lead link did not fetch by id at ${width}`,
      );
      assert.equal(
        new URLSearchParams(exactLeadRequest.search).has("status"),
        false,
        `legacy lead link retained the open-only filter at ${width}`,
      );
      const activityExplanation = page.getByText(
        /^Contacted after a live conversation/,
      );
      await activityExplanation.waitFor();
      await page.getByText(/Evidence reference call-evi.*1234/).waitFor();
      await waitForFonts(page);
      const history = page.getByRole("region", { name: "Linked lead history" });
      await history.getByText(/Linked record: Robin Example/).waitFor();
      await history.getByRole("button", { name: "Review record" }).click();
      await page.getByRole("button", { name: "Robin Example", exact: true }).waitFor();
      assert.equal(new URL(page.url()).searchParams.get("lead"), "linked-fixture");
      assert.equal(new URL(page.url()).searchParams.get("leadReview"), "1");
      await page.goBack();
      await history.getByText(/Linked record: Robin Example/).waitFor();
      await page.goto(`${server.baseUrl}/admin/pipeline?tab=leads&leadReview=1`);
      await page.getByText("Quote request + wizard", { exact: true }).first().waitFor();
      const labelShot = path.join(output, `lead-row-${width}.png`);
      await page.screenshot({ path: labelShot });
      report.screenshots.push(labelShot);
      await page.getByRole("button", { name: "Avery Example", exact: true }).click();
      await history.getByRole("button", { name: "Review record" }).click();
      await page.getByRole("button", { name: "Robin Example", exact: true }).waitFor();
      await page.goBack();
      await history.getByText(/Linked record: Robin Example/).waitFor();
      assert.equal(new URL(page.url()).searchParams.get("lead"), "lead-fixture");
      assert.equal(
        await page
          .locator("main .ui-surface")
          .first()
          .getAttribute("data-ui-density"),
        "comfortable",
      );
      await activityExplanation.evaluate((node) =>
        node.scrollIntoView({ block: "center" }),
      );
      const activityShot = path.join(output, `lead-activity-${width}.png`);
      await page.screenshot({ path: activityShot });
      report.screenshots.push(activityShot);
      const listShot = path.join(output, `lead-list-${width}.png`);
      await page.screenshot({ path: listShot, fullPage: true });
      report.screenshots.push(listShot);
      await history.getByRole("button", { name: "Review record" }).scrollIntoViewIfNeeded();
      const historyShot = path.join(output, `lead-history-${width}.png`);
      await page.screenshot({ path: historyShot, fullPage: true });
      report.screenshots.push(historyShot);
      await page
        .getByRole("combobox", { name: "Stage for Avery Example" })
        .selectOption("lost");
      const lostDialog = page.getByRole("dialog", { name: "Mark lead lost" });
      await lostDialog.waitFor();
      const lostShot = path.join(output, `lead-lost-${width}.png`);
      await page.screenshot({ path: lostShot, fullPage: true });
      report.screenshots.push(lostShot);
      await lostDialog.getByLabel(/^Reason/).selectOption("no_response");
      const lostRequestPromise = page.waitForRequest(
        (request) =>
          request.method() === "POST" &&
          new URL(request.url()).pathname ===
            "/api/admin/leads/lead-fixture/lost",
      );
      await lostDialog.getByRole("button", { name: "Mark Lost" }).click();
      const lostRequest = await lostRequestPromise;
      assert.equal(lostRequest.postDataJSON().reason, "no_response");
      await lostDialog.waitFor({ state: "hidden" });
      await page.getByRole("button", { name: "New lead", exact: true }).click();
      const newLead = page.getByRole("dialog", { name: "New lead" });
      await newLead.waitFor();
      await newLead.getByLabel("Phone").fill("+19415550999");
      assert.deepEqual(
        await newLead.evaluate(visibleTypography),
        [],
        `New lead dialog text below 14px at ${width}`,
      );
      await newLead.getByRole("button", { name: "Close" }).click();
      // The drag board is for a mouse. A phone always shows the list.
      if (width >= 768) {
        await page.getByRole("button", { name: "Board", exact: true }).click();
        await page.getByRole("region", { name: "Lead board" }).waitFor();
      }
      const tabs = page.getByRole("navigation", { name: "Quotes section" });
      await tabs.getByRole("button", { name: "Sources", exact: true }).click();
      await page.getByText("Lead sources (1)").waitFor();
      // is_active: true on the fixture source — assert the active-row
      // presentation (no opacity-50), not just that the row exists, so a
      // regression back to the inactive treatment for active sources would
      // be caught here.
      assert.doesNotMatch(
        (await page.getByRole("row", { name: /Website/ }).getAttribute(
          "class",
        )) || "",
        /opacity-50/,
        `active source row rendered opacity-50 at ${width}`,
      );
      const analytics = tabs.getByRole("button", { name: "Analytics", exact: true });
      await analytics.click();
      await page.getByText("Channel comparison").waitFor();
      await page.getByText("Organic", { exact: true }).waitFor();
      // A long wait reads as days, and a lost reason in words, never as a stored code.
      await page.getByText("35 d 10 h", { exact: true }).waitFor();
      await page.getByText("No response", { exact: true }).first().waitFor();
      assert.equal(await page.getByText("no_response", { exact: true }).count(), 0, `raw lost-reason code at ${width}`);
      async function assertCurrentTab(button, label) {
        assert.equal(await button.getAttribute("aria-current"), "page");
        await page.mouse.move(0, 0);
        await button.evaluate((node) => Promise.all(node.getAnimations().map((animation) => animation.finished)));
        // Phones underline the selected section; wider screens fill it.
        assert.deepEqual(
          await button.evaluate((node) => {
            const style = getComputedStyle(node);
            return [style.backgroundColor, style.color, style.boxShadow.includes("inset")];
          }),
          width < 768
            ? ["rgba(0, 0, 0, 0)", "rgb(6, 90, 140)", true]
            : ["rgb(227, 245, 253)", "rgb(6, 90, 140)", false],
          `Selected ${label} tab at ${width}`,
        );
      }
      await assertCurrentTab(analytics, "Analytics");
      const analyticsShot = path.join(output, `leads-analytics-${width}.png`);
      await page.screenshot({ path: analyticsShot, fullPage: true });
      report.screenshots.push(analyticsShot);
      const pathPanel = page.getByRole("heading", { name: /^Quote request vs quote wizard/ }).locator("xpath=../..");
      await pathPanel.getByText("Fewer than 30 people: too few to compare").first().waitFor();
      const pathShot = path.join(output, `leads-quote-paths-${width}.png`);
      await pathPanel.screenshot({ path: pathShot });
      report.screenshots.push(pathShot);
      assert.deepEqual(
        await page.locator("main .ui-surface").first().evaluate(visibleTypography),
        [],
        `Leads surface text below 14px at ${width}`,
      );
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth + 1,
        ),
        `Leads overflow at ${width}`,
      );
      const followUp = tabs.getByRole("button", { name: "Follow-Up", exact: true });
      await followUp.click();
      await page.getByText("No unanswered hot clicks right now.", { exact: true }).waitFor();
      await assertCurrentTab(followUp, "Follow-Up");
      assert.deepEqual(await page.getByTestId("lead-followup-panel").evaluate(visibleTypography), []);
      if (leadsOnly) {
        report.scenarios.push({
          width,
          leadsList: true,
          legacyLeadLink: true,
          lostDisposition: true,
          leadDialog: true,
          board: true,
          sources: true,
          analytics: true,
        });
        await context.close();
        continue;
      }

      await page
        .getByRole("button", { name: "Estimates", exact: true })
        .click();
      await page.getByText("Avery Example", { exact: true }).first().waitFor();
      if (width < 768) {
        const row = page.locator('[data-estimate-id="estimate-fixture"]');
        const clipped = await row.evaluate((node) => {
          const bounds = node.getBoundingClientRect();
          return [...node.querySelectorAll('button, span')].filter((child) => {
            const box = child.getBoundingClientRect();
            return box.height > 0 && (box.top < bounds.top - 1 || box.bottom > bounds.bottom + 1);
          }).map((child) => child.textContent.trim());
        });
        assert.deepEqual(clipped, [], 'Mobile estimate content stays inside its row');
        // The fixture's long per-application price must not push the status
        // label past the end of its line (the line clips what overflows).
        const statusInside = await row
          .getByText("Viewed", { exact: true })
          .evaluate((node) => {
            const line = node.parentElement.getBoundingClientRect();
            const box = node.getBoundingClientRect();
            return box.width > 0 && box.left >= line.left - 1 && box.right <= line.right + 1;
          });
        assert.ok(statusInside, `Mobile estimate status stays visible beside a long price at ${width}`);
        const rowShot = path.join(output, `estimate-row-${width}.png`);
        await row.screenshot({ path: rowShot });
        report.screenshots.push(rowShot);
      }
      const action = page.getByRole("button", {
        name: "Actions for Avery Example",
      });
      await action.click();
      const actionsDialog = page.getByRole("dialog", { name: "Actions" });
      await actionsDialog.waitFor();
      assert.equal(
        await actionsDialog.evaluate((node) => node.style.zIndex),
        "120",
      );
      assert.deepEqual(
        await actionsDialog.evaluate(visibleTypography),
        [],
        `Actions dialog text below 14px at ${width}`,
      );
      // Archive asks in the shared confirm, not the browser's own pop-up, and Cancel archives nothing.
      await actionsDialog.getByRole("button", { name: "Archive", exact: true }).click();
      const archiveConfirm = page.getByRole("dialog", { name: "Confirmation" });
      await archiveConfirm.getByRole("button", { name: "Archive", exact: true }).waitFor();
      assert.deepEqual(
        await archiveConfirm.evaluate(visibleTypography),
        [],
        `Archive confirm text below 14px at ${width}`,
      );
      const confirmShot = path.join(output, `archive-confirm-${width}.png`);
      await page.screenshot({ path: confirmShot });
      report.screenshots.push(confirmShot);
      await archiveConfirm.getByRole("button", { name: "Cancel", exact: true }).click();
      await archiveConfirm.waitFor({ state: "detached" });
      assert.ok(
        !report.requests.some((request) => request.key.endsWith("/archive")),
        `Cancel sent an archive request at ${width}`,
      );
      if (width >= 768) {
        await page.getByRole("button", { name: "Follow Up", exact: true }).click();
        const followUpDialog = page.getByRole("dialog", {
          name: `Follow Up — ${estimate.customerName}`,
        });
        await followUpDialog.getByLabel("SMS Message").waitFor();
        assert.deepEqual(
          await followUpDialog.evaluate(visibleTypography),
          [],
          `Follow-up dialog text below 14px at ${width}`,
        );
        const followUpShot = path.join(output, `follow-up-${width}.png`);
        await page.screenshot({ path: followUpShot, fullPage: true });
        report.screenshots.push(followUpShot);
        await followUpDialog.getByRole("button", { name: "Cancel" }).click();
      }
      const customerButton =
        width < 768
          ? page.getByRole("button", {
              name: "Open Avery Example customer estimate history",
              exact: true,
            })
          : page
              .getByRole("button", { name: "Avery Example", exact: true })
              .first();
      await customerButton.click();
      const customerSheet = page.getByRole("dialog", {
        name: "Customer + estimate history",
      });
      await customerSheet.getByText("Estimate history (1)").waitFor();
      assert.deepEqual(
        await customerSheet.evaluate(visibleTypography),
        [],
        `Customer sheet text below 14px at ${width}`,
      );
      const estimatesShot = path.join(output, `estimates-${width}.png`);
      await page.screenshot({ path: estimatesShot, fullPage: true });
      report.screenshots.push(estimatesShot);
      await customerSheet
        .getByRole("button", { name: "Back to estimates" })
        .click();
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth + 1,
        ),
        `Estimates overflow at ${width}`,
      );
      report.scenarios.push({
        width,
        leadsList: true,
        leadDialog: true,
        board: true,
        sources: true,
        analytics: true,
        estimates: true,
        actionsDialog: true,
        followUpDialog: width >= 768,
        customerSheet: true,
      });
      await context.close();
    }
    assert.deepEqual([...new Set(report.unmatched)], []);
    assert.deepEqual(report.pageErrors, []);
    report.passed = true;
  } finally {
    fs.writeFileSync(
      path.join(output, "report.json"),
      JSON.stringify(report, null, 2),
    );
    await browser?.close();
    await server?.close();
  }
  console.log(
    JSON.stringify({
      passed: report.passed,
      scenarios: report.scenarios.length,
      screenshots: report.screenshots.length,
      output,
    }),
  );
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
