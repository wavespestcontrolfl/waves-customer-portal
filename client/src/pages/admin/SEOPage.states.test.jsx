// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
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
      const hit = typeof match === "function" ? match(path, url) : path === match;
      if (hit) return handler(url, options);
    }
    return respond({});
  });
}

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
