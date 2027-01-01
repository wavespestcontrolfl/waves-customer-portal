// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import SEOPage from "./SEOPage";

vi.mock("./SEODashboardPage", () => ({
  default: () => <div>SEO dashboard fixture</div>,
}));

const respond = (body) =>
  Promise.resolve({ ok: true, status: 200, statusText: "OK", json: async () => body, clone() { return this; } });

// answers: { "/admin/seo/backlinks": body, ... }; every other read answers {}.
function answer(answers) {
  fetch.mockImplementation((input) => {
    const path = new URL(String(input), "http://localhost").pathname.replace(/^\/api/, "");
    return respond(answers[path] || {});
  });
}

function renderPage(search) {
  return render(
    <MemoryRouter initialEntries={[`/admin/seo${search}`]}>
      <SEOPage />
    </MemoryRouter>,
  );
}

const numbered = (count, make) => Array.from({ length: count }, (_, i) => make(i + 1));
const two = (n) => String(n).padStart(2, "0");
const type = (box, value) => fireEvent.change(box, { target: { value } });

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("waves_admin_user", JSON.stringify({ id: "seo-test", role: "admin", name: "SEO operator" }));
  vi.stubGlobal("fetch", vi.fn(() => respond({})));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Links, Citations", () => {
  const listings = numbered(45, (n) => ({
    id: n,
    directory_name: `Synthetic Directory ${two(n)}`,
    status: n === 44 ? "verified" : n === 45 ? "mismatched" : "unverified",
    listing_url: n === 43 ? "https://listings.example.org/synthetic-pest" : null,
  }));
  const open = async () => {
    answer({ "/admin/seo/backlinks": { citations: listings, citationStats: { total: 45 } } });
    renderPage("?view=backlinks&linksTab=citations");
    return screen.findByRole("searchbox", { name: "Search citations" });
  };
  const rows = () => screen.queryAllByText(/^Synthetic Directory \d\d$/).map((el) => el.textContent);

  it("opens on twenty listings and loads twenty more with each press", async () => {
    await open();
    expect(rows()).toHaveLength(20);

    fireEvent.click(screen.getByRole("button", { name: "Load" }));
    expect(rows()).toHaveLength(40);

    fireEvent.click(screen.getByRole("button", { name: "Load" }));
    expect(rows()).toHaveLength(45);
    expect(screen.queryByRole("button", { name: "Load" })).not.toBeInTheDocument();
  });

  it("finds a listing past the first twenty by its name, its state or its address", async () => {
    const box = await open();

    type(box, "directory 43");
    expect(rows()).toEqual(["Synthetic Directory 43"]);

    type(box, "mismatched");
    expect(rows()).toEqual(["Synthetic Directory 45"]);

    type(box, "listings.example");
    expect(rows()).toEqual(["Synthetic Directory 43"]);
  });

  it("finds Verified without the Unverified listings", async () => {
    const box = await open();
    type(box, "verified");
    expect(rows()).toEqual(["Synthetic Directory 44"]);
  });

  it("says when nothing matches, and starts again at twenty when the search changes", async () => {
    const box = await open();
    fireEvent.click(screen.getByRole("button", { name: "Load" }));
    expect(rows()).toHaveLength(40);

    type(box, "no such listing");
    expect(screen.getByRole("status")).toHaveTextContent("No matching citations.");
    expect(rows()).toHaveLength(0);

    type(box, "");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(rows()).toHaveLength(20);
  });
});

describe("Links, Outreach", () => {
  const prospects = numbered(25, (n) => ({
    id: n,
    target_domain: `site-${two(n)}.example.org`,
    target_page: n === 24 ? "https://example.com/termite-guide/" : "https://example.com/pest/",
    status: n === 25 ? "lost" : "placed",
    link_type: "editorial",
    priority: "medium",
  }));
  const open = async () => {
    answer({ "/admin/backlink-agent/prospects": { items: prospects } });
    renderPage("?view=backlinks&linksTab=prospects");
    return screen.findByRole("searchbox", { name: "Search prospects" });
  };
  const sites = () => screen.queryAllByText(/^site-\d\d\.example\.org$/).map((el) => el.textContent);

  it("opens on twenty prospects and loads the rest", async () => {
    await open();
    expect(sites()).toHaveLength(20);

    fireEvent.click(screen.getByRole("button", { name: "Load" }));
    expect(sites()).toHaveLength(25);
    expect(screen.queryByRole("button", { name: "Load" })).not.toBeInTheDocument();
  });

  it("finds a prospect by its site, our page or its stage, and says when nothing matches", async () => {
    const box = await open();

    type(box, "site-25");
    expect(sites()).toEqual(["site-25.example.org"]);

    type(box, "termite");
    expect(sites()).toEqual(["site-24.example.org"]);

    type(box, "lost");
    expect(sites()).toEqual(["site-25.example.org"]);

    type(box, "no such site");
    expect(screen.getByRole("status")).toHaveTextContent("No matching prospects.");
  });

  it("shows no search box over an empty view or over the approvals", async () => {
    answer({});
    renderPage("?view=backlinks&linksTab=prospects");
    expect(await screen.findByText("No prospects here")).toBeInTheDocument();
    expect(screen.queryByRole("searchbox", { name: "Search prospects" })).not.toBeInTheDocument();
  });
});

describe("Links, Mentions", () => {
  const answers = numbered(25, (n) => ({
    query: `synthetic question ${two(n)}`,
    llm_platform: "engine-one",
    model_version: "model-one",
    check_date: "2026-12-01",
    response_raw: "Synthetic answer.",
    waves_cited_urls: [],
  }));
  const dash = {
    summary: { queriesTracked: 25, platforms: ["engine-one"] },
    benchmark: {},
    entity: {},
    grid: answers,
    competitors: numbered(25, (n) => ({ name: `Synthetic Rival ${two(n)}`, count: 30 - n })),
    citedPageRanking: {
      since: "2026-11-01",
      pages: numbered(25, (n) => ({
        key: `page-${n}`, rank: n, url: `https://directory.example.org/list-${two(n)}`,
        currentMisses: 0, tier: 2, citations: 1, category: "listing", questions: [],
      })),
    },
  };

  it("opens each long list on twenty rows, with its own Load", async () => {
    answer({ "/admin/seo/llm-mentions": dash });
    renderPage("?view=backlinks&linksTab=llm");
    await screen.findByText("Latest answers");
    const count = (pattern) => screen.queryAllByText(pattern).length;
    expect(count(/^synthetic question \d\d/)).toBe(20);
    expect(count(/^Synthetic Rival \d\d$/)).toBe(20);
    expect(count(/directory\.example\.org\/list-\d\d$/)).toBe(20);

    const rivals = screen.getByText("Competitors mentioned").closest(".ui-card");
    fireEvent.click(within(rivals).getByRole("button", { name: "Load" }));
    expect(count(/^Synthetic Rival \d\d$/)).toBe(25);
    expect(count(/^synthetic question \d\d/)).toBe(20);
    expect(screen.getAllByRole("button", { name: "Load" })).toHaveLength(2);
  });

  it("says the day of the newest answer, so numbers that have stopped do not read as today's", async () => {
    const grid = [answers[0], { ...answers[1], check_date: "2026-12-14T00:00:00.000Z" }, answers[2]];
    answer({ "/admin/seo/llm-mentions": { ...dash, grid } });
    renderPage("?view=backlinks&linksTab=llm");
    expect(await screen.findByText("25 questions, 1 engine · last measured Dec 14, 2026")).toBeInTheDocument();
  });

  it("says no day when there is no answer to date it by", async () => {
    answer({ "/admin/seo/llm-mentions": { ...dash, grid: [] } });
    renderPage("?view=backlinks&linksTab=llm");
    expect(await screen.findByText("25 questions, 1 engine")).toBeInTheDocument();
  });
});

describe("Sites", () => {
  const rollup = {
    totals: { calls: 40, missedCalls: 3, leads: 12, won: 4, siteCalls: 25, siteLeads: 9 },
    sites: [
      { domain: "hub.example.com", kind: "hub", lane: "pest", calls: 20, missedCalls: 1, formLeads: 3, callLeads: 4, leads: 7, won: 2 },
      { domain: "spoke.example.com", kind: "spoke", lane: "lawn", calls: 5, missedCalls: 0, formLeads: 1, callLeads: 1, leads: 2, won: 0 },
    ],
    nonSiteLines: [{ label: "Example office line", calls: 15, missedCalls: 2 }],
    otherSources: [{ name: "Example referral", leads: 3, won: 1 }],
  };

  it("labels its cards in sentence case, with no caption under a number", async () => {
    answer({ "/admin/seo/site-rollup": rollup });
    renderPage("?view=by-site");
    expect(await screen.findByText("Calls from sites")).toBeInTheDocument();
    expect(screen.getByText("Leads from sites")).toBeInTheDocument();
    expect(screen.getByText("Other lines")).toBeInTheDocument();
    expect(screen.getByText("Other lead sources")).toBeInTheDocument();
    expect(screen.getByText("hub.example.com (hub)")).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Service" })).toBeInTheDocument();
    expect(screen.queryByText(/fleet domain/)).not.toBeInTheDocument();
  });

  it("leaves out a site with nothing in the period, and writes a zero as a blank", async () => {
    const quiet = { domain: "quiet.example.com", kind: "spoke", lane: "pest", calls: 0, missedCalls: 0, formLeads: 0, callLeads: 0, leads: 0, won: 0 };
    answer({ "/admin/seo/site-rollup": { ...rollup, sites: [...rollup.sites, quiet] } });
    renderPage("?view=by-site");
    const row = (await screen.findByText("spoke.example.com")).closest("tr");
    expect(screen.queryByText("quiet.example.com")).not.toBeInTheDocument();
    expect([...row.cells].map((cell) => cell.textContent)).toEqual(["spoke.example.com", "Lawn", "5", "", "1", "1", "2", ""]);

    cleanup();
    answer({ "/admin/seo/site-rollup": { ...rollup, sites: [quiet] } });
    renderPage("?view=by-site");
    expect(await screen.findByText("Other lines")).toBeInTheDocument();
    expect(screen.queryByText("Calls and leads by site")).not.toBeInTheDocument();
  });

  it("says a period with no calls and no leads is empty, with no tiles of zero", async () => {
    answer({ "/admin/seo/site-rollup": { totals: { calls: 0, missedCalls: 0, leads: 0, won: 0, siteCalls: 0, siteLeads: 0 }, sites: [] } });
    renderPage("?view=by-site");
    expect(await screen.findByText("No calls or leads in this period")).toBeInTheDocument();
    expect(screen.queryByText("Calls from sites")).not.toBeInTheDocument();
    expect(screen.queryByText("0")).not.toBeInTheDocument();
  });
});

describe("Analytics", () => {
  const sources = numbered(25, (n) => ({ source: `source-${two(n)}`, medium: "referral", sessions: 100 - n }));
  const open = async () => {
    answer({
      "/admin/analytics/sources": { data: sources },
      "/admin/analytics/landing-pages": { data: [{ landingPage: "/example-page", sessions: 1234, bounceRate: 0.45, conversions: 3 }] },
    });
    renderPage("?view=analytics");
    await screen.findByText("Traffic sources");
  };

  it("says a conversion upload needs setup in plain words", async () => {
    const unset = { configured: false, missing: ["EXAMPLE_SETTING"], candidates: {} };
    answer({
      "/admin/analytics/local-performance": { profiles: [{ id: "office-one", name: "Example Office", gbp: {}, ga4: {}, crm: {} }], warnings: [], blended: {} },
      "/admin/analytics/data-manager/readiness": { liveUploadsAllowed: false, warnings: [], conversions: { qualified_lead: unset, completed_job_revenue: unset } },
    });
    renderPage("?view=analytics");
    expect((await screen.findAllByText(/Needs setup/)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Needs config/)).not.toBeInTheDocument();
  });

  it("opens the traffic sources on twenty rows and loads the rest", async () => {
    await open();
    const rows = () => screen.queryAllByText(/^source-\d\d \/ referral$/);
    expect(rows()).toHaveLength(20);

    fireEvent.click(screen.getByRole("button", { name: "Load" }));
    expect(rows()).toHaveLength(25);
    expect(screen.queryByRole("button", { name: "Load" })).not.toBeInTheDocument();
  });

  it("names each number of a landing page and has no column that is never filled", async () => {
    await open();
    const card = screen.getByText("Top landing pages").closest(".ui-card");
    expect(within(card).queryByText("Avg Time")).not.toBeInTheDocument();

    const row = within(card).getByText("/example-page").parentElement;
    expect(row).toHaveTextContent("1,234 visits");
    expect(row).toHaveTextContent("45.0% bounce");
    expect(row).not.toHaveTextContent("—");
  });

  const profile = { id: "office-one", name: "Example Office", trackingUrl: "https://example.com/office?utm_source=google", gbp: { websiteClicks: 31 }, ga4: { sessions: 22 }, crm: { leads: 5, bookedJobs: 2, acceptedEstimateRevenue: 1200, dataManagerEligible: 4 } };
  const blended = {
    gbp: { interactions: 90, calls: 12, directionRequests: 1, websiteClicks: 31 }, ga4Website: { sessions: 22, conversions: 3 },
    crm: { leads: 5, bookedJobs: 2, acceptedEstimateRevenue: 1200 }, dataManagerReadiness: { leads: 5, eligible: 4 },
  };
  const local = { profiles: [profile, { id: "office-two", name: "Quiet Office", gbp: { websiteClicks: 0 }, ga4: { sessions: 0 }, crm: {} }], warnings: [], blended };

  it("names the profile numbers in plain words, and links the office instead of printing its address", async () => {
    answer({ "/admin/analytics/local-performance": local });
    renderPage("?view=analytics");
    expect(await screen.findByText("Visits from profiles")).toBeInTheDocument();
    expect(screen.getByText("12 calls · 1 direction")).toBeInTheDocument();
    expect(screen.getByText("4 of 5 leads ready for Google Ads")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Example Office" })).toHaveAttribute("href", profile.trackingUrl);
    expect(screen.queryByText("Quiet Office")).not.toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/GBP|GA4|UTM|CRM|utm_source|—/);
  });

  it("never shows a part that failed as zero: one line names it, and its numbers are left out", async () => {
    answer({ "/admin/analytics/local-performance": {
      ...local,
      warnings: [{ source: "gbp_performance_daily", message: "Synthetic outage" }, { source: "ga4_utm", message: "Synthetic outage" }],
    } });
    renderPage("?view=analytics");
    const line = await screen.findByRole("alert");
    expect(line).toHaveTextContent("Google profile numbers, Visits from Google profiles could not be loaded: Synthetic outage");
    expect(within(line).getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.getByText("Revenue from profiles")).toBeInTheDocument();
    for (const gone of ["Google profile actions", "Google profile clicks", "Visits from profiles"]) expect(screen.queryByText(gone)).not.toBeInTheDocument();
    expect(screen.getAllByRole("columnheader").map((th) => th.textContent)).toEqual(["Profile", "Leads", "Booked", "Revenue", "Ready for Ads"]);
  });

  it("leaves out a visitor number Google did not send, and says when Google Analytics is not connected", async () => {
    answer({ "/admin/analytics/overview": { configured: true, totals: { sessions: 40, users: 30, newUsers: 20, bounceRate: null, avgSessionDuration: 125, pageviews: 80 } } });
    renderPage("?view=analytics");
    expect(await screen.findByText("2 min 5 s")).toBeInTheDocument();
    expect(screen.getByText("2.0")).toBeInTheDocument();
    expect(screen.queryByText("Bounce rate")).not.toBeInTheDocument();

    cleanup();
    answer({ "/admin/analytics/overview": { configured: false, data: [] } });
    renderPage("?view=analytics");
    expect(await screen.findByText("Google Analytics is not connected.")).toBeInTheDocument();
    expect(screen.queryByText("Visitors")).not.toBeInTheDocument();
  });

  it("tests an upload without sending it, and says how many events passed", async () => {
    const ready = { configured: true, candidates: { eligible: 3, alreadySent: 0, missingMatchKeys: 1 } };
    answer({
      "/admin/analytics/local-performance": local,
      "/admin/analytics/data-manager/readiness": { liveUploadsAllowed: false, conversions: { qualified_lead: ready } },
      "/admin/analytics/data-manager/upload": { synced: true, conversionType: "qualified_lead", sent: 3 },
    });
    renderPage("?view=analytics");
    expect(await screen.findByText("3 ready · 1 can't be matched")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Test qualified leads" }));
    expect(await screen.findByText("Qualified leads: 3 events passed the test")).toBeInTheDocument();
    const [, options] = fetch.mock.calls.find(([url]) => String(url).includes("/data-manager/upload"));
    expect(JSON.parse(options.body)).toEqual({ conversionType: "qualified_lead", period: 30, limit: 100, validateOnly: true });
  });
});

describe("Links, empty and failed", () => {
  it("counts only the citation states that have listings", async () => {
    answer({ "/admin/seo/backlinks": {
      citations: [{ id: 1, directory_name: "Synthetic Directory", status: "fetch-blocked", status_detail: { reason: "challenge" } }],
      citationStats: { total: 1, verified: 0, mismatched: 0, "fetch-blocked": 1, unverified: 0, missing: 0 },
    } });
    renderPage("?view=backlinks&linksTab=citations");
    expect(await screen.findByText("Unreadable 1")).toBeInTheDocument();
    expect(screen.getByText("Bot challenge or captcha")).toBeInTheDocument();
    expect(screen.queryByText(/^(Verified|Mismatched|Unverified|Missing) /)).not.toBeInTheDocument();
  });

  it("shows a gap without a rating it does not have, and says when there are none", async () => {
    answer({ "/admin/seo/backlinks": { competitorGaps: [
      { id: 1, source_domain: "one.example.org", competitor_domain: "rival.example.com", source_domain_rating: 41, anchor_text: "pest help" },
      { id: 2, source_domain: "two.example.org", competitor_domain: "rival.example.com", source_domain_rating: null, anchor_text: null },
    ] } });
    renderPage("?view=backlinks&linksTab=gaps");
    expect(await screen.findByText("Competitor gaps (2)")).toBeInTheDocument();
    expect(screen.getAllByText(/^DR/)).toHaveLength(1);
    expect(screen.getByText("Links to rival.example.com")).toBeInTheDocument();

    cleanup();
    answer({ "/admin/seo/backlinks": { competitorGaps: [] } });
    renderPage("?view=backlinks&linksTab=gaps");
    expect(await screen.findByText("No competitor gaps")).toBeInTheDocument();
    expect(screen.queryByText(/\(0\)/)).not.toBeInTheDocument();
  });

  it("says Mentions has nothing once, with no card titles", async () => {
    answer({ "/admin/seo/llm-mentions": {
      summary: { queriesTracked: 0, platforms: [] }, benchmark: { observedQuestions: 0, questions: 40 }, entity: { observedQuestions: 0, byQuestion: [{ key: "q", observed: 0 }] },
      citedUrlHealth: { candidates: 0, checked: 0, bad: 0, badUrls: [] }, citedPageRanking: { since: "2026-12-01", pages: [], placements: [] }, grid: [],
    } });
    renderPage("?view=backlinks&linksTab=llm");
    expect(await screen.findByText("No recent AI answers")).toBeInTheDocument();
    expect(screen.queryAllByRole("heading", { level: 3 })).toHaveLength(0);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("says a part of Mentions the server could not read failed, never that it is empty", async () => {
    answer({ "/admin/seo/llm-mentions": { grid: [], citedPageRanking: null, citedUrlHealth: null } });
    renderPage("?view=backlinks&linksTab=llm");
    expect(await screen.findByRole("alert")).toHaveTextContent("Some cited pages could not be loaded.");
    expect(within(screen.getByRole("alert")).getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });
});

describe("Links, Overview", () => {
  it("keeps the link scan and the link totals off the other Links tabs", async () => {
    answer({ "/admin/seo/backlinks": { total: 7, citations: [], citationStats: { total: 0 } } });
    renderPage("?view=backlinks");
    expect(await screen.findByRole("button", { name: "Scan" })).toBeInTheDocument();
    expect(screen.getByText("Critical")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Citations" }));
    expect(await screen.findByText("No citations yet")).toBeInTheDocument();
    expect(screen.queryByRole("searchbox", { name: "Search citations" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Scan" })).not.toBeInTheDocument();
    expect(screen.queryByText("Critical")).not.toBeInTheDocument();
  });
});

describe("Monitor", () => {
  const moved = (n, movement, extra = {}) => ({
    domain: "example.com", page_url: `https://example.com/${movement}-page-${two(n)}/`, movement,
    pos_before: 9, pos_now: 6, change: movement === "win" ? -3 : 3, clicks_before: 1, clicks_now: 2,
    impressions_before: 10, impressions_now: 20, ctr_before: 1, ctr_now: 2, annotations: [], ...extra,
  });
  const window90 = {
    window: { current: { from: "2026-09-22", to: "2026-12-20" }, prior: { from: "2026-06-24", to: "2026-09-21" } },
    summary: { pages_tracked: 70 },
    pages: [
      ...numbered(45, (n) => moved(n, "win", n === 44 ? { annotations: [{ type: "META", date: "2026-11-02" }] } : {})),
      ...numbered(25, (n) => moved(n, "loss")),
    ],
  };
  const open = async () => {
    answer({ "/admin/seo/rankings-monitor": window90 });
    renderPage("?view=rankings-monitor");
    return screen.findByRole("searchbox", { name: "Search pages" });
  };
  const shown = (movement) => screen.queryAllByText(new RegExp(`^/${movement}-page-\\d\\d/$`)).length;

  it("opens each table on twenty pages, with its own Load", async () => {
    await open();
    expect(screen.getByText("Position wins (45)")).toBeInTheDocument();
    expect(shown("win")).toBe(20);
    expect(shown("loss")).toBe(20);

    // Each table's Load follows its card: wins first, then losses.
    const [loadWins, loadLosses] = screen.getAllByRole("button", { name: "Load" });
    fireEvent.click(loadWins);
    expect(shown("win")).toBe(40);
    expect(shown("loss")).toBe(20);

    fireEvent.click(loadLosses);
    expect(shown("loss")).toBe(25);
    expect(screen.getAllByRole("button", { name: "Load" })).toHaveLength(1);
  });

  it("writes a page that left Google and a new page in sentence case", async () => {
    const pages = [moved(1, "lost", { pos_now: null }), moved(2, "new", { pos_before: null, change: null })];
    answer({ "/admin/seo/rankings-monitor": { ...window90, pages } });
    renderPage("?view=rankings-monitor");
    await screen.findByRole("searchbox", { name: "Search pages" });
    expect(screen.getByText("Gone")).toBeInTheDocument();
    expect(screen.getByText("New")).toBeInTheDocument();
  });

  it("finds a page past the first twenty by its address or by what shipped to it", async () => {
    const box = await open();
    type(box, "win-page-44");
    expect(screen.getByText("Position wins (1)")).toBeInTheDocument();
    expect(screen.queryByText(/^Position losses/)).not.toBeInTheDocument();

    type(box, "title");
    expect(screen.getByText("/win-page-44/")).toBeInTheDocument();
    expect(screen.getByText("Title · Nov 2")).toBeInTheDocument();
    expect(shown("win")).toBe(1);
  });

  it("says nothing matches, and never that the window has no movement", async () => {
    const box = await open();
    type(box, "no such page");
    expect(screen.getByRole("status")).toHaveTextContent("No matching pages.");
    expect(screen.queryByText(/No position movement/)).not.toBeInTheDocument();
  });
});

describe("Health", () => {
  const audited = (n) => ({
    url: `https://example.com/audited-page-${two(n)}/`, technical_health_score: 40 + n,
    issue_count_critical: n === 54 ? 2 : 0, issue_count_warning: n > 50 ? 1 : 0, issues: [],
    meta_title: "Example page", meta_title_length: 12,
  });
  const audit = {
    hasData: true, domain: "example.com",
    latestRun: { id: "run-1", run_date: "2026-12-20T10:00:00.000Z", avg_health_score: "78", pages_crawled: 55, pages_healthy: 50, pages_warning: 4, pages_critical: 1 },
    pages: numbered(55, audited), issues: [], history: [],
  };
  const open = async () => {
    answer({ "/admin/seo/audit": audit });
    renderPage("?view=site-audit");
    return screen.findByRole("searchbox", { name: "Search pages" });
  };
  const pages = () => screen.queryAllByText(/^\/audited-page-\d\d\/$/).map((el) => el.textContent);

  it("reaches every audited page: the first fifty listed, any other by its address", async () => {
    const box = await open();
    expect(screen.getByText("Pages (55)")).toBeInTheDocument();
    expect(pages()).toHaveLength(50);
    expect(screen.getByText("The first 50 of 55. Search finds the rest.")).toBeInTheDocument();

    type(box, "audited-page-53");
    expect(pages()).toEqual(["/audited-page-53/"]);
    expect(screen.queryByText(/^The first 50 of/)).not.toBeInTheDocument();
  });

  it("lists the pages a count counts when its word is typed", async () => {
    const box = await open();
    type(box, "critical");
    expect(pages()).toEqual(["/audited-page-54/"]);

    type(box, "warning");
    expect(pages()).toEqual(["/audited-page-51/", "/audited-page-52/", "/audited-page-53/", "/audited-page-55/"]);
    expect(screen.getByText("Pages (4)")).toBeInTheDocument();
  });

  it("opens a page from the keyboard, and gives each number its unit", async () => {
    const one = { ...audited(3), status_code: 200, response_time_ms: 450, word_count: 820 };
    const gone = { ...audited(4), status_code: 404, response_time_ms: 90 };
    answer({ "/admin/seo/audit": { ...audit, latestRun: { ...audit.latestRun, pages_critical: 0 }, pages: [one, gone] } });
    renderPage("?view=site-audit");
    const row = await screen.findByRole("button", { name: /audited-page-03/ });
    expect(row).toHaveAttribute("aria-expanded", "false");
    expect(row).toHaveTextContent("Answered in 450 ms · 820 words");
    expect(screen.getByRole("button", { name: /audited-page-04/ })).toHaveTextContent("HTTP 404 · Answered in 90 ms");
    fireEvent.click(row);
    expect(row).toHaveAttribute("aria-expanded", "true");

    // A count is red only when there is something to act on.
    expect(screen.getByText("Critical").nextSibling).toHaveTextContent("0");
    expect(screen.getByText("Critical").nextSibling).not.toHaveClass("text-alert-fg");
    expect(screen.getByText("Warning").nextSibling).toHaveClass("text-warn-fg");
  });

  it("keeps the opened page open when a search moves it up the list", async () => {
    const box = await open();
    fireEvent.click(screen.getByText("/audited-page-03/"));
    expect(screen.getByText("Title (12 characters)")).toBeInTheDocument();
    // The row's "healthy" pill says it: an opened page with no issues adds no line.
    expect(screen.queryByText(/No issues found/)).not.toBeInTheDocument();

    type(box, "audited-page-0");
    expect(screen.getByText("Title (12 characters)")).toBeInTheDocument();

    type(box, "audited-page-04");
    expect(screen.queryByText("Title (12 characters)")).not.toBeInTheDocument();
  });
});

describe("Refresh", () => {
  const candidates = numbered(25, (n) => ({
    blogPostId: `post-${n}`, title: `Synthetic guide ${two(n)}`, url: `https://example.com/blog/guide-${two(n)}/`,
    priority: 90 - n, ageDays: 200, qaGrade: "C", qaScore: 70, decayPct: null,
    reasons: n === 23 ? ["Clicks down 38%"] : ["Not updated in 200 days"],
  }));
  const open = async () => {
    answer({ "/admin/seo/refresh-audit": { summary: { totalPublished: 25 }, candidates } });
    renderPage("?view=refresh-audit");
    return screen.findByRole("searchbox", { name: "Search pages" });
  };
  const guides = () => screen.queryAllByText(/^Synthetic guide \d\d$/).map((el) => el.textContent);

  it("opens on twenty candidates, loads the rest, and finds one by its title or its reason", async () => {
    const box = await open();
    expect(guides()).toHaveLength(20);

    fireEvent.click(screen.getByRole("button", { name: "Load" }));
    expect(guides()).toHaveLength(25);

    type(box, "guide 24");
    expect(guides()).toEqual(["Synthetic guide 24"]);

    type(box, "clicks down");
    expect(guides()).toEqual(["Synthetic guide 23"]);

    type(box, "no such page");
    expect(screen.getByRole("status")).toHaveTextContent("No matching pages.");
  });

  it("says age, quality, traffic and why in plain words", async () => {
    answer({ "/admin/seo/refresh-audit": { summary: { totalPublished: 1 }, candidates: [{
      ...candidates[0], qaGrade: "D", qaScore: 30, decayPct: -38, decayType: "impression_drop",
      reasons: ["200d since update", "QA D (30/50)", "not yet QA-scored", "impressions -38%"],
    }] } });
    renderPage("?view=refresh-audit");
    const row = (await screen.findByText("Synthetic guide 01")).closest("tr");
    expect([...row.cells].map((cell) => cell.textContent)).toEqual([
      "Synthetic guide 01", "89", "200 days", "D (30/50)", "Views down 38%",
      "not updated in 200 days · quality D (30/50) · not scored yet · views down 38%", "Queue",
    ]);
  });
});

describe("Links, switch names", () => {
  it("says a switched-off lane in staff words, never by its switch name", async () => {
    answer({
      "/admin/backlink-agent/owner-queue": { gateOn: false, cards: [] },
      "/admin/backlink-agent/policy": { gateOn: false, policy: {}, rows: [] },
    });
    renderPage("?view=backlinks&linksTab=agent");
    expect((await screen.findAllByText("Automatic link work is off")).length).toBeGreaterThan(0);
    expect(screen.getByText("Link approval rules")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/GATE_/);
  });

  it("says the outreach lane is off without the switch name", async () => {
    answer({
      "/admin/backlink-agent/prospects/outreach/pending": { gateOn: false, drafts: [], reconciles: [] },
    });
    renderPage("?view=backlinks&linksTab=prospects");
    fireEvent.click(await screen.findByRole("button", { name: "Approval" }));
    expect(await screen.findByText("Outreach is off: nothing sends")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/GATE_/);
  });
});
