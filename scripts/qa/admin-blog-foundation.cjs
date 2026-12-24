"use strict";
/* global document, localStorage, innerWidth, getComputedStyle, window */
// Synthetic frontend-only QA. Every API response is fulfilled in-process;
// sockets and external requests are blocked.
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
const output = path.join(root, ".tmp/admin-blog-foundation");
const html = `<!doctype html><html class="admin-app"><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/src/index.css"><link rel="stylesheet" href="/src/styles/brand-tokens.css"><link rel="stylesheet" href="/src/styles/admin-waves.css"></head><body><main id="root" class="admin-shell-v2 p-4"></main><script type="module">
import RefreshRuntime from '/@react-refresh';
RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$=()=>{}; window.$RefreshSig$=()=>type=>type; window.__vite_plugin_react_preamble_installed__=true;
const React = (await import('/node_modules/.vite/deps/react.js')).default;
const { createRoot } = (await import('/node_modules/.vite/deps/react-dom_client.js')).default;
const Page = (await import('/src/pages/admin/BlogPage.jsx')).default;
const source = await (await fetch('/src/pages/admin/BlogPage.jsx')).text();
const routerPath = source.match(/from "([^"]*react-router-dom[^"]*)"/)[1];
const { BrowserRouter } = await import(routerPath);
createRoot(document.getElementById('root')).render(React.createElement(BrowserRouter, null, React.createElement(Page)));
</script></body></html>`;

const autopilotRun = {
  id: "run-1", action_type: "refresh_existing_blog", status: "pending_review", target_keyword: "synthetic termite swarm", target_url: "https://live.invalid/termites",
  city: "Sarasota", service: "termite", skip_reason: "named_competitor_review", score: 82, updated_at: "2026-12-01T15:00:00Z",
  run: {
    id: "engine-1", outcome: "completed_pending_review", astro_pr_url: "https://preview.invalid/pr", quality_gate_result: { ok: false },
    gate_summary: { quality_score: 64, quality_min_score: 70, quality_ok: false, hard_failures: ["synthetic_check"], comparison_ok: false, comparison_findings: [{ severity: "P0", code: "SYNTHETIC", message: "Synthetic finding." }] },
    seo_completion: { available: true, p0: 0, p1: 1, p2: 2, faq_count: 3, findings: [], recommended_links: [] },
  },
  draft: { title: "Synthetic termite swarm guide", body_preview: "Synthetic draft.", meta_description: "Synthetic meta." },
  review_actions: { can_requeue: true, can_approve_named_competitor: true, can_dismiss: true },
};
const autopilotLink = {
  id: "link-1", anchor_text: "synthetic termite help", anchor_type: "partial", status: "patch_candidate", target_url: "/termite-control/", source_url: "/blog/synthetic/",
  topical_relevance_score: 0.82, updated_at: "2026-12-01T15:00:00Z", link_context_before: "Synthetic sentence.", review_actions: { can_requeue: true, can_verify_now: true, can_dismiss: true },
};
const post = {
  id: "post-17",
  title: "Synthetic termite guide for Sarasota homes",
  content:
    "Synthetic article content for the local browser proof. It stays isolated from all real records.",
  meta_description:
    "Synthetic description used to verify the complete blog editor and its existing save contract in a local mocked browser.",
  keyword: "synthetic termite evidence",
  tag: "Termites",
  city: "Sarasota",
  status: "draft",
  author_slug: "author-1",
  reviewer_slug: "",
  technically_reviewed_at: null,
  fact_checked_at: null,
  category: "termite",
  post_type: "diagnostic",
  service_areas_tag: ["Sarasota"],
  related_services: [],
  target_sites: ["wavespestcontrol.com"],
  hero_image_alt: "Synthetic termite evidence",
  featured_image_url: null,
  word_count: 14,
  seo_score: 72,
  astro_status: "draft",
  publish_date: "2026-09-10",
};

function bodyFor(url, method) {
  if (url.pathname === "/api/admin/content/blog/analytics")
    return { byStatus: { published: 4, draft: 1, queued: 2, idea: 3 } };
  if (url.pathname === "/api/admin/content/blog")
    return { posts: [post], counts: {} };
  if (url.pathname === "/api/admin/content/authors")
    return {
      authors: [
        { slug: "author-1", name: "Synthetic author", fdacs_license: null },
        {
          slug: "reviewer-1",
          name: "Synthetic reviewer",
          fdacs_license: "TEST-1",
        },
      ],
    };
  if (url.pathname === "/api/public/service-areas")
    return {
      serviceAreas: [
        { slug: "sarasota", city: "Sarasota" },
        { slug: "bradenton", city: "Bradenton" },
      ],
    };
  if (url.pathname === "/api/admin/content/blog/audit")
    return {
      audit: {
        total: 10,
        published: 4,
        drafts: 1,
        queued: 2,
        ideas: 3,
        recommendations: [
          {
            priority: "critical",
            title: "Synthetic content gap",
            action: "Review the synthetic fixture before publishing.",
          },
        ],
        topicDistribution: {
          counts: { Termites: 4, Mosquitoes: 6 },
          gaps: ["Synthetic rodent guide"],
        },
        cityDistribution: {
          counts: { Sarasota: 6, Bradenton: 4 },
          overrepresented: [{ city: "Sarasota" }],
        },
        duplicates: [{ post1: { title: "Synthetic first guide", status: "published" }, post2: { title: "Synthetic second guide", status: "draft" }, matchType: "keyword" }],
        topPerformers: [{ score: 91, title: "Synthetic top performer" }],
      },
    };
  if (url.pathname === "/api/admin/content/blog/post-17" && method === "PUT")
    return { post };
  if (url.pathname === "/api/admin/content/blog/post-17" && method === "GET")
    return { post };
  if (url.pathname === "/api/admin/content/blog/missing") return {};
  if (url.pathname === "/api/admin/content/autonomous/review")
    return { items: [autopilotRun, { ...autopilotRun, id: "run-2", target_keyword: "synthetic ant trails", run: {} }], counts: { pending: 2, pending_review: 1, done: 8, skipped: 3 }, total: 2 };
  if (url.pathname.startsWith("/api/admin/content/autonomous/review/")) return { item: autopilotRun };
  if (url.pathname === "/api/admin/content/internal-links") return { items: [autopilotLink], counts: { patch_candidate: 1, pr_open: 2, merged: 3, verified: 4 } };
  if (url.pathname.startsWith("/api/admin/content/internal-links/")) return { item: autopilotLink };
  if (url.pathname === "/api/admin/content/autonomous/impact")
    return {
      items: [{
        id: "impact-1", title: "Synthetic ant guide", page_url: "https://live.invalid/ants", verdict: "improved", bucket: "synthetic", deployed_at: "2026-11-02T15:00:00Z",
        target_queries: [{ query: "synthetic ants", before_position: 14, after_position: 6, position_delta: 8, clicks: 21, impressions: 400 }],
        baseline: { position: 15 }, latest_window: { position: 7, clicks: 30, impressions: 500, days: 21 }, estimated_lift_position: 4, estimated_lift_clicks_pct: 12,
      }],
      totals: { tracked: 1, verdicts: { improved: 1, regressed: 0 }, window_clicks: 30 },
    };
  if (url.pathname === "/api/admin/usage/track") return { ok: true };
  return null;
}

function visibleTypography() {
  const visible = (node) =>
    node.getClientRects().length > 0 && !node.closest("[hidden], [inert]");
  return [...document.querySelectorAll("*")]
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

function tokenViolations() {
  const visible = (node) =>
    node.getClientRects().length > 0 && !node.closest("[hidden], [inert]");
  const scope = document.querySelector("#root");
  const variables = getComputedStyle(scope);
  const probe = document.createElement("span");
  scope.append(probe);
  // Desktop section navigation uses #eaf2f8 in admin-waves.css; the shared warn tag uses #854d0e.
  const palette = new Set(["rgba(0, 0, 0, 0)", "rgb(234, 242, 248)", "rgb(133, 77, 14)"]);
  for (const name of Array.from(variables)) {
    if (!/^--(waves-|surface-|text-|border-)/.test(name)) continue;
    const value = variables.getPropertyValue(name).trim();
    if (!CSS.supports("color", value)) continue;
    probe.style.color = value;
    palette.add(getComputedStyle(probe).color);
  }
  probe.remove();
  const allowed = (value) => {
    const rgb = value.match(/^rgb\((\d+), (\d+), (\d+)\)$/)?.slice(1).map(Number);
    return palette.has(value) || (rgb && Math.max(...rgb) - Math.min(...rgb) <= 12);
  };
  const failures = [];
  for (const node of scope.querySelectorAll("*")) {
    if (!visible(node)) continue;
    const style = getComputedStyle(node);
    for (const property of [
      "color",
      "backgroundColor",
      "borderTopColor",
      "borderRightColor",
      "borderBottomColor",
      "borderLeftColor",
    ]) {
      if (!allowed(style[property])) {
        failures.push({
          text: node.textContent.trim().slice(0, 50),
          property,
          value: style[property],
        });
      }
    }
    if (node.tagName === "BUTTON") {
      if (
        style.textTransform !== "none"
      ) {
        failures.push({
          text: node.textContent.trim().slice(0, 50),
          property: "button-label",
          value: `${style.textTransform}/${style.letterSpacing}`,
        });
      }
    }
  }
  return failures;
}

function buttonContrastViolations() {
  const parseColor = (value) => {
    const match = value.match(
      /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/,
    );
    return match
      ? [
          Number(match[1]),
          Number(match[2]),
          Number(match[3]),
          Number(match[4] ?? 1),
        ]
      : [0, 0, 0, 0];
  };
  const composite = (foreground, background, alpha = foreground[3]) => [
    foreground[0] * alpha + background[0] * (1 - alpha),
    foreground[1] * alpha + background[1] * (1 - alpha),
    foreground[2] * alpha + background[2] * (1 - alpha),
    1,
  ];
  const backgroundFor = (node) => {
    if (!node) return [255, 255, 255, 1];
    const beneath = backgroundFor(node.parentElement);
    const own = parseColor(getComputedStyle(node).backgroundColor);
    return composite(own, beneath);
  };
  const luminance = (color) => {
    const channels = color.slice(0, 3).map((channel) => {
      const normalized = channel / 255;
      return normalized <= 0.04045
        ? normalized / 12.92
        : ((normalized + 0.055) / 1.055) ** 2.4;
    });
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  };
  const contrast = (first, second) => {
    const light = Math.max(luminance(first), luminance(second));
    const dark = Math.min(luminance(first), luminance(second));
    return (light + 0.05) / (dark + 0.05);
  };

  return [...document.querySelectorAll("#root button")]
    .filter((node) => node.getClientRects().length > 0)
    .map((node) => {
      const style = getComputedStyle(node);
      const beneath = backgroundFor(node.parentElement);
      const background = composite(parseColor(style.backgroundColor), beneath);
      const text = composite(parseColor(style.color), background);
      const opacity = Number(style.opacity);
      const renderedBackground = composite(background, beneath, opacity);
      const renderedText = composite(text, beneath, opacity);
      return {
        text: node.textContent.trim().slice(0, 50),
        disabled: node.disabled,
        ratio: Number(contrast(renderedText, renderedBackground).toFixed(2)),
        color: style.color,
        background: style.backgroundColor,
        beneath: beneath.slice(0, 3).map((channel) => Math.round(channel)),
      };
    })
    .filter((result) => result.ratio < 4.5);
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
    server = await previewServer(root, process.env.ADMIN_UI_PREVIEW_URL);
    browser = await launchBrowser();
    for (const width of [390, 1440]) {
      const context = await browser.newContext({
        viewport: { width, height: width === 390 ? 900 : 1000 },
        hasTouch: width === 390,
        serviceWorkers: "block",
        timezoneId: "America/New_York",
      });
      const page = await context.newPage();
      page.setDefaultTimeout(20000);
      await page.addInitScript(() => {
        localStorage.setItem("waves_admin_token", "synthetic-token");
        const browserFetch = window.fetch.bind(window);
        window.fetch = (input, init) =>
          String(input).includes("/api/admin/usage/track")
            ? Promise.resolve(
                new Response(JSON.stringify({ ok: true }), {
                  status: 200,
                  headers: { "Content-Type": "application/json" },
                }),
              )
            : browserFetch(input, init);
        Object.defineProperty(navigator, "sendBeacon", {
          configurable: true,
          value: () => true,
        });
      });
      await page.routeWebSocket("**/*", (socket) => socket.close());
      page.on("pageerror", (error) =>
        report.pageErrors.push(`${width}: ${error.message}`),
      );
      await page.route("**/*", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin !== server.baseUrl) return route.abort();
        if (url.pathname === "/qa-blog")
          return route.fulfill({ contentType: "text/html", body: html });
        if (!url.pathname.startsWith("/api/")) return route.continue();
        const entry = {
          width,
          method: request.method(),
          path: url.pathname,
          search: url.search,
          body: request.postData() ? request.postDataJSON() : undefined,
        };
        report.requests.push(entry);
        const body = bodyFor(url, request.method());
        if (body === null) {
          report.unmatched.push(
            `${request.method()} ${url.pathname}${url.search}`,
          );
          return route.fulfill({
            status: 404,
            contentType: "application/json",
            body: JSON.stringify({ error: "Unmatched synthetic request" }),
          });
        }
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(body),
        });
      });

      const capture = async (name) => {
        await page.evaluate(() => window.scrollTo(0, 0));
        await waitForFonts(page);
        await page.evaluate(() =>
          Promise.allSettled(
            // A scroll-linked fade (the phone tab strip) never finishes.
            document
              .getAnimations()
              .filter((animation) => animation.timeline === document.timeline)
              .map((animation) => animation.finished),
          ),
        );
        assert.ok(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth + 1,
          ),
          `horizontal overflow in ${name} at ${width}`,
        );
        assert.deepEqual(
          await page.evaluate(visibleTypography),
          [],
          `small text in ${name} at ${width}`,
        );
        assert.deepEqual(
          await page.evaluate(tokenViolations),
          [],
          `non-token color or button label in ${name} at ${width}`,
        );
        assert.deepEqual(
          await page.evaluate(buttonContrastViolations),
          [],
          `button contrast below 4.5:1 in ${name} at ${width}`,
        );
        const controls = await page
          .locator("button,input,select,textarea")
          .evaluateAll((nodes) =>
            nodes
              .filter((node) => node.getClientRects().length)
              .map((node) => ({
                text: node.textContent.trim().slice(0, 40),
                height: node.getBoundingClientRect().height,
                font: parseFloat(getComputedStyle(node).fontSize),
              })),
          );
        assert.ok(
          controls.every(
            (control) =>
              control.font >= 14 && control.height >= (width === 390 ? 44 : 24),
          ),
          `undersized control in ${name} at ${width}: ${JSON.stringify(controls)}`,
        );
        const shot = `${name}-${width}.png`;
        await page.screenshot({
          path: path.join(output, shot),
          fullPage: false,
          animations: "disabled",
        });
        report.screenshots.push(shot);
        report.scenarios.push({ width, name });
      };

      await page.goto(`${server.baseUrl}/qa-blog?tab=posts&status=draft`, {
        waitUntil: "domcontentloaded",
        timeout: 60000,
      });
      const postRow = page.getByText(post.title, { exact: false }).first();
      await postRow.waitFor();
      await capture("posts");

      await postRow.click();
      const titleInput = page.locator("input").first();
      await titleInput.waitFor();
      assert.equal(
        new URL(page.url()).searchParams.get("post"),
        "post-17",
        `editor bookmark at ${width}`,
      );
      assert.equal(
        await page.locator('[data-qa="blog-status"]').innerText(),
        "Draft",
        `status in editor at ${width}`,
      );
      for (const label of [
        "Title", "Keyword", "City", "Tag", "Meta description", "Post content",
        "Author", "Technical reviewer", "Technical review date", "Fact-check date",
        "Category", "Post type", "Hero image alt text",
      ])
        assert.equal(await page.getByLabel(label, { exact: true }).count(), 1, `${label} at ${width}`);
      assert.deepEqual(
        await page.locator(".ui-card").evaluateAll((cards) =>
          cards.flatMap((card) =>
            [...card.querySelectorAll("input,select,textarea,button")]
              .filter((node) => node.getBoundingClientRect().right > card.getBoundingClientRect().right)
              .map((node) => node.outerHTML.slice(0, 80)),
          ),
        ),
        [],
        `field past its card in editor at ${width}`,
      );
      await capture("editor");
      await titleInput.fill("Edited synthetic guide");
      await Promise.all([
        page.waitForResponse((response) =>
          response.url().endsWith("/api/admin/content/blog/post-17"),
        ),
        page.getByRole("button", { name: "Save", exact: true }).click(),
      ]);
      await page.waitForURL((url) => !url.searchParams.has("post"));

      const blogNav = page.getByRole("navigation", { name: "Blog section" });
      // Manual create is retired (owner 2026-10-30): no Generate tab.
      assert.equal(
        await blogNav.getByRole("button", { name: "Generate" }).count(),
        0,
        `Generate tab still shown at ${width}`,
      );

      const draft = { ...post };
      const site = { astro_pr_number: 42, astro_branch_name: "content/blog-synthetic-termite-guide", astro_preview_url: "https://preview.invalid/p", astro_live_url: "https://live.invalid/p", optimization_suggestions: {
        suggested_title: "Synthetic better title", suggested_meta: "Synthetic better description of a termite guide.", suggested_keyword: "synthetic termite signs",
        seo_improvements: ["Add a synthetic comparison table", "Answer one more synthetic question"],
        missing_internal_links: [{ anchor_text: "synthetic termite help", url: "wavespestcontrol.com/termite-control-venice-fl/" }], estimated_new_score: 88,
      } };
      for (const [status, button] of [["pr_open", "Approve & Go Live"], ["live", "Unpublish"], ["publish_failed", "Retry"]]) {
        Object.assign(post, site, { astro_status: status, astro_publish_error: status === "publish_failed" ? "Synthetic build error" : null });
        await page.goto(`${server.baseUrl}/qa-blog?post=post-17`, { waitUntil: "domcontentloaded" });
        await page.getByRole("button", { name: button, exact: true }).waitFor();
        await capture(`publish-${status}`);
      }
      for (const key of Object.keys(post)) delete post[key];
      Object.assign(post, draft);
      await page.goto(`${server.baseUrl}/qa-blog?post=missing`, { waitUntil: "domcontentloaded" });
      await page.getByRole("alert").waitFor();
      await capture("load-error");
      await page.goto(`${server.baseUrl}/qa-blog?tab=posts`, { waitUntil: "domcontentloaded" });

      // On a phone the detail opens over the list; both share a desktop screen.
      await page.goto(`${server.baseUrl}/qa-blog?tab=autopilot`, { waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: /synthetic ant trails/ }).waitFor();
      await capture("autopilot-content");
      const views = page.getByRole("navigation", { name: "Autopilot view" });
      for (const [view, row] of [["Review", /synthetic termite swarm/], ["Links", /synthetic termite help/]]) {
        await views.getByRole("button", { name: view, exact: true }).click();
        await page.getByRole("button", { name: row }).first().click();
        await page.getByRole("button", { name: "Requeue" }).waitFor();
        const dismiss = await page.getByRole("button", { name: "Dismiss" }).boundingBox();
        assert.ok(dismiss.x + dismiss.width <= width, `Dismiss is off screen in ${view} at ${width}`);
        await capture(`autopilot-${view.toLowerCase()}`);
      }
      await views.getByRole("button", { name: "Impact", exact: true }).click();
      await page.getByText("Synthetic ant guide").waitFor();
      await capture("autopilot-impact");
      await page.goto(`${server.baseUrl}/qa-blog?tab=posts`, { waitUntil: "domcontentloaded" });

      // Audit remains available by deep link only.
      assert.equal(await blogNav.getByRole("button", { name: "Audit" }).count(), 0);
      await page.goto(`${server.baseUrl}/qa-blog?tab=audit`);
      await page.getByText("Synthetic content gap", { exact: true }).waitFor();
      await capture("audit");
      await context.close();
    }

    for (const width of [390, 1440]) {
      const save = report.requests.find(
        (request) =>
          request.width === width &&
          request.method === "PUT" &&
          request.path === "/api/admin/content/blog/post-17",
      );
      assert.ok(save, `missing save request at ${width}`);
      assert.equal(save.body.title, "Edited synthetic guide");
      assert.deepEqual(save.body.target_sites, ["wavespestcontrol.com"]);
    }
    assert.deepEqual(report.unmatched, []);
    assert.deepEqual(report.pageErrors, []);
    report.passed = true;
  } finally {
    if (browser) await browser.close();
    if (server) await server.close();
    fs.writeFileSync(
      path.join(output, "report.json"),
      `${JSON.stringify(report, null, 2)}\n`,
    );
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
