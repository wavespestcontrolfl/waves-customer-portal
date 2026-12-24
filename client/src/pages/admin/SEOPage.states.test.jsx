// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import SEOPage from "./SEOPage";

vi.mock("./SEODashboardPage", () => ({
  default: () => <div>SEO dashboard fixture</div>,
}));

function reply(body = {}, status = 200) {
  return {
    ok: status < 400,
    status,
    statusText: status < 400 ? "OK" : "Service Unavailable",
    json: async () => body,
    clone() {
      return this;
    },
  };
}
const respond = (body, status) => Promise.resolve(reply(body, status));
const outage = () => respond({ error: "Synthetic outage" }, 503);

function deferred() {
  let resolve;
  const promise = new Promise((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

// handlers: [exactPath | (path, url) => boolean, (url, options) => Promise<reply>]
function route(handlers) {
  fetch.mockImplementation((input, options = {}) => {
    const url = new URL(String(input), "http://localhost");
    const path = url.pathname.replace(/^\/api/, "");
    for (const [match, handler] of handlers) {
      const hit = typeof match === "function" ? match(path, url, options) : path === match;
      if (hit) return handler(url, options);
    }
    return respond({});
  });
}

const posts = (wanted) => (path, _url, options) => path === wanted && options.method === "POST";
const requested = (fragment) =>
  fetch.mock.calls.map(([input]) => String(input)).filter((u) => u.includes(fragment));

function renderPage(search) {
  return render(
    <MemoryRouter initialEntries={[`/admin/seo${search}`]}>
      <SEOPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(
    "waves_admin_user",
    JSON.stringify({ id: "seo-test", role: "admin", name: "SEO operator" }),
  );
  vi.stubGlobal("fetch", vi.fn(() => respond({})));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("SEO read views", () => {
  it.each([
    ["Health", "?workspace=technical&view=site-audit", "/admin/seo/audit", "Site audit unavailable", /No Audit Data Yet/],
    ["Advisor", "?workspace=command&view=advisor", "/admin/seo/advisor", "SEO advisor unavailable", /No SEO reports yet/],
    ["Links", "?workspace=authority&view=backlinks", "/admin/seo/backlinks", "Backlinks unavailable", null],
  ])("%s shows a failed read as unavailable, then the normal view after Try again (SEO-05)", async (_view, search, path, failure, empty) => {
    let failing = true;
    route([[path, () => (failing ? outage() : respond({}))]]);
    renderPage(search);
    expect(await screen.findByText(`${failure}: Synthetic outage`)).toBeInTheDocument();
    if (empty) expect(screen.queryByText(empty)).not.toBeInTheDocument();

    failing = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(screen.queryByText(`${failure}: Synthetic outage`)).not.toBeInTheDocument(),
    );
    if (empty) expect(await screen.findByText(empty)).toBeInTheDocument();
  });

  it.each([
    ["resolves unsynced", () => respond({ synced: false, error: "quota exceeded" })],
    ["is rejected", () => respond({ error: "quota exceeded" }, 503)],
  ])("Advisor says when the GSC sync %s before the report (SEO-06)", async (_label, sync) => {
    route([
      ["/admin/seo/advisor", () => respond({ report: null })],
      ["/admin/seo/sync", sync],
      ["/admin/seo/advisor/generate", () => respond({
        report: { date: "2026-12-22", grade: "B", overall_assessment: "Synthetic assessment" },
      })],
    ]);
    renderPage("?workspace=command&view=advisor");
    fireEvent.click(await screen.findByRole("button", { name: "Sync GSC & Generate Report" }));
    expect(
      await screen.findByText(
        "GSC sync failed: quota exceeded. The report uses data stored before this sync.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Synthetic assessment")).toBeInTheDocument();
    expect(screen.getByText("Last run December 22, 2026.")).toBeInTheDocument();
  });

  it("Advisor keeps its button beside a saved report, with the last run date", async () => {
    route([["/admin/seo/advisor", () => respond({
      report: { date: "2026-12-21T00:00:00.000Z", report_data: { grade: "C", overall_assessment: "Saved assessment" } },
    })]]);
    renderPage("?workspace=command&view=advisor");
    expect(await screen.findByText("Last run December 21, 2026.")).toBeInTheDocument();
    expect(screen.getByText("Runs only when you press the button.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sync GSC & Generate Report" })).toBeEnabled();
    expect(screen.getByText("Saved assessment")).toBeInTheDocument();
  });
});

describe("SEO Geo-Grid", () => {
  const heat = (office, rank) => ({
    office,
    keyword: "pest control",
    gridSize: 3,
    scanDate: "2026-10-28",
    stats: { top3Pct: rank === 1 ? 100 : 0, avgRank: rank, solv: 10, found: 9, total: 9 },
    pins: Array.from({ length: 9 }, (_, i) => ({
      pin_row: Math.floor(i / 3),
      pin_col: i % 3,
      map_pack_rank: rank,
    })),
  });

  it("keeps a slow heat map for the previous office off the selected office (SEO-07)", async () => {
    const bradenton = deferred();
    route([
      ["/admin/seo/geo-grid/named-searches", () => respond({ searches: [] })],
      ["/admin/seo/geo-grid/heatmap", (url) =>
        (url.searchParams.get("office") === "bradenton"
          ? bradenton.promise
          : respond(heat("sarasota", 15)))],
      ["/admin/seo/geo-grid", () => respond({
        offices: [{ id: "bradenton", name: "Bradenton" }, { id: "sarasota", name: "Sarasota" }],
        keywords: ["pest control"],
        gridSize: 3,
        gridSizeOptions: [3],
        gated: true,
      })],
    ]);
    renderPage("?workspace=performance&view=geo-grid");
    await waitFor(() => expect(requested("office=bradenton")).toHaveLength(1));

    const [officeSelect] = screen.getAllByRole("combobox");
    fireEvent.change(officeSelect, { target: { value: "sarasota" } });
    const avgRank = () => screen.getByText("Avg rank").parentElement;
    await waitFor(() => expect(avgRank()).toHaveTextContent("15"));

    await act(async () => {
      bradenton.resolve(reply(heat("bradenton", 1)));
    });
    expect(officeSelect).toHaveValue("sarasota");
    expect(avgRank()).toHaveTextContent("15");
  });
});

describe("Monitor", () => {
  const windowOf = (from) => ({
    window: { current: { from, to: "2026-12-20" }, prior: { from: "2026-06-01", to: "2026-09-01" } },
    summary: { pages_tracked: 3, clicks: 10 },
    pages: [],
  });
  const byPeriod = (answers) => ["/admin/seo/rankings-monitor", (url) => answers[url.searchParams.get("period")]()];

  it("keeps the period buttons when a window is empty or fails, so it can be left", async () => {
    route([byPeriod({
      90: () => respond(windowOf("2026-09-21")),
      28: () => outage(),
      7: () => respond({ summary: { pages_tracked: 0 }, pages: [] }),
    })]);
    renderPage("?workspace=performance&view=rankings-monitor");
    expect(await screen.findByText(/2026-09-21 → 2026-12-20/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "7 Days" }));
    expect(await screen.findByText(/No page data in this window yet/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "28 Days" }));
    expect(await screen.findByText("Monitor unavailable: Synthetic outage")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "3 Months" }));
    expect(await screen.findByText(/2026-09-21 → 2026-12-20/)).toBeInTheDocument();
  });

  it("shows the period picked last when an earlier one answers late", async () => {
    const week = deferred();
    route([byPeriod({
      90: () => respond(windowOf("2026-09-21")),
      28: () => respond(windowOf("2026-11-22")),
      7: () => week.promise,
    })]);
    renderPage("?workspace=performance&view=rankings-monitor");
    await screen.findByText(/2026-09-21 → 2026-12-20/);

    fireEvent.click(screen.getByRole("button", { name: "7 Days" }));
    fireEvent.click(await screen.findByRole("button", { name: "28 Days" }));
    expect(await screen.findByText(/2026-11-22 → 2026-12-20/)).toBeInTheDocument();

    await act(async () => week.resolve(reply(windowOf("2026-12-13"))));
    expect(screen.getByText(/2026-11-22 → 2026-12-20/)).toBeInTheDocument();
    expect(screen.queryByText(/2026-12-13 → 2026-12-20/)).not.toBeInTheDocument();
  });
});

describe("Grid", () => {
  const config = (scanning = false) => respond({
    offices: [{ id: "bradenton", name: "Bradenton" }],
    keywords: ["pest control"],
    gridSize: 3,
    gridSizeOptions: [3],
    gated: false,
    scanning,
  });
  const heat = () => respond({
    gridSize: 3,
    scanDate: "2026-12-20",
    stats: { top3Pct: 0, avgRank: 7, solv: 10, found: 9, total: 9 },
    pins: Array.from({ length: 9 }, (_, i) => ({ pin_row: Math.floor(i / 3), pin_col: i % 3, map_pack_rank: 7 })),
  });
  const named = ["/admin/seo/geo-grid/named-searches", () => respond({ searches: [] })];

  it("says why the offices and keywords could not be read, and reads them again on Retry", async () => {
    let failing = true;
    route([named, ["/admin/seo/geo-grid/heatmap", heat], ["/admin/seo/geo-grid", () => (failing ? outage() : config())]]);
    renderPage("?workspace=performance&view=geo-grid");
    expect(await screen.findByText("Grid unavailable: Synthetic outage")).toBeInTheDocument();

    failing = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: "Run scan" })).toBeEnabled();
    expect(await screen.findByText("Avg rank")).toBeInTheDocument();
  });

  it("says a failed heat map read failed, and never that no scan exists", async () => {
    let failing = true;
    route([named, ["/admin/seo/geo-grid/heatmap", () => (failing ? outage() : heat())], ["/admin/seo/geo-grid", () => config()]]);
    renderPage("?workspace=performance&view=geo-grid");
    expect(await screen.findByText("Heat map unavailable: Synthetic outage")).toBeInTheDocument();
    expect(screen.queryByText(/No scan yet/)).not.toBeInTheDocument();

    failing = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Avg rank")).toBeInTheDocument();
  });

  it("does not say there is no scan while the heat map is still on its way", async () => {
    const slow = deferred();
    route([named, ["/admin/seo/geo-grid/heatmap", () => slow.promise], ["/admin/seo/geo-grid", () => config()]]);
    renderPage("?workspace=performance&view=geo-grid");
    await screen.findByRole("button", { name: "Run scan" });
    expect(screen.getByText("Loading.")).toBeInTheDocument();
    expect(screen.queryByText(/No scan yet/)).not.toBeInTheDocument();

    await act(async () => slow.resolve(reply({ gridSize: 3, scanDate: null, pins: [], stats: null })));
    expect(screen.getByText("No scan yet for this office and keyword.")).toBeInTheDocument();
  });

  it("says a scan is already running instead of doing nothing", async () => {
    route([
      named,
      ["/admin/seo/geo-grid/heatmap", heat],
      [posts("/admin/seo/geo-grid/run"), () => respond({ started: false, reason: "in_progress" })],
      ["/admin/seo/geo-grid", () => config()],
    ]);
    renderPage("?workspace=performance&view=geo-grid");
    fireEvent.click(await screen.findByRole("button", { name: "Run scan" }));
    expect(await screen.findByText("A scan is already running.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run scan" })).toBeEnabled();
  });

  it("waits through a failed status read, ends on a finished scan, and stops asking once the view is left", async () => {
    let status = () => outage();
    route([
      named,
      ["/admin/seo/geo-grid/heatmap", heat],
      [posts("/admin/seo/geo-grid/run"), () => respond({ started: true })],
      ["/admin/seo/geo-grid", () => status()],
    ]);
    status = () => config();
    const view = renderPage("?workspace=performance&view=geo-grid");
    const run = await screen.findByRole("button", { name: "Run scan" });
    await screen.findByText("Avg rank");

    vi.useFakeTimers();
    status = () => outage();
    fireEvent.click(run);
    await act(async () => vi.advanceTimersByTimeAsync(20000));
    expect(screen.getByRole("button", { name: "Scanning…" })).toBeDisabled();

    status = () => config(false);
    const heatReads = requested("/geo-grid/heatmap").length;
    await act(async () => vi.advanceTimersByTimeAsync(20000));
    expect(screen.getByRole("button", { name: "Run scan" })).toBeEnabled();
    expect(requested("/geo-grid/heatmap").length).toBe(heatReads + 1);

    status = () => config(true);
    fireEvent.click(screen.getByRole("button", { name: "Run scan" }));
    await act(async () => vi.advanceTimersByTimeAsync(20000));
    const asked = fetch.mock.calls.length;
    view.unmount();
    await act(async () => vi.advanceTimersByTimeAsync(60000));
    expect(fetch.mock.calls.length).toBe(asked);
  });

  it("keeps the last heat map and says so when the read after a scan fails", async () => {
    let heatAnswer = heat;
    route([
      named,
      ["/admin/seo/geo-grid/heatmap", () => heatAnswer()],
      [posts("/admin/seo/geo-grid/run"), () => respond({ started: true })],
      ["/admin/seo/geo-grid", () => config()],
    ]);
    renderPage("?workspace=performance&view=geo-grid");
    const run = await screen.findByRole("button", { name: "Run scan" });
    await screen.findByText("Avg rank");

    vi.useFakeTimers();
    heatAnswer = outage;
    fireEvent.click(run);
    await act(async () => vi.advanceTimersByTimeAsync(20000));
    expect(screen.getByText("Heat map not refreshed: Synthetic outage")).toBeInTheDocument();
    expect(screen.getByText("Avg rank")).toBeInTheDocument();
    expect(screen.queryByText(/No scan yet/)).not.toBeInTheDocument();
  });
});

describe("Health", () => {
  const audit = () => respond({
    hasData: true,
    latestRun: { run_date: "2026-12-20T10:00:00.000Z", avg_health_score: 80, pages_healthy: 0, pages_warning: 1, pages_critical: 0 },
    pages: [{
      url: "https://example.org/synthetic-page",
      technical_health_score: 70,
      issue_count_critical: 0,
      issue_count_warning: 1,
      issues: [{ category: "meta", type: "missing_description", severity: "warning", recommendation: "Add a meta description" }],
    }],
    issues: [{ issue_type: "missing_h1", severity: "critical", affected_count: 2, recommendation: "Add an H1 heading" }],
    history: [{ date: "2026-12-20T10:00:00.000Z", score: 80 }],
  });

  it("shows the advice the audit wrote for each issue, and the run time in Eastern time", async () => {
    route([["/admin/seo/audit", audit]]);
    renderPage("?workspace=technical&view=site-audit");
    expect(await screen.findByText("Add an H1 heading")).toBeInTheDocument();
    expect(screen.getByText(/Last audit:/)).toHaveTextContent("5:00:00 AM");

    fireEvent.click(screen.getByText("/synthetic-page"));
    expect(screen.getByText("Add a meta description")).toBeInTheDocument();
  });

  it("keeps the last audit on screen and says why a new run failed", async () => {
    route([["/admin/seo/audit", audit], [posts("/admin/seo/audit/run"), outage]]);
    renderPage("?workspace=technical&view=site-audit");
    fireEvent.click(await screen.findByRole("button", { name: "Re-run Audit" }));
    expect(await screen.findByText("Synthetic outage")).toBeInTheDocument();
    expect(screen.getByText("Add an H1 heading")).toBeInTheDocument();
    expect(within(screen.getByText(/Last audit:/).parentElement).getByRole("button", { name: "Re-run Audit" })).toBeEnabled();
  });

  it("keeps the last audit on screen when the read after a new run fails, and reads again on Retry", async () => {
    let reads = 0;
    route([["/admin/seo/audit", () => (++reads === 2 ? outage() : audit())], [posts("/admin/seo/audit/run"), () => respond({ ok: true })]]);
    renderPage("?workspace=technical&view=site-audit");
    fireEvent.click(await screen.findByRole("button", { name: "Re-run Audit" }));
    expect(await screen.findByText("Site audit not refreshed: Synthetic outage")).toBeInTheDocument();
    expect(screen.getByText("Add an H1 heading")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByText(/not refreshed/)).not.toBeInTheDocument());
    expect(reads).toBe(3);
    expect(screen.getByText("Add an H1 heading")).toBeInTheDocument();
  });
});
