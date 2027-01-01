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
    ["Health", "?workspace=technical&view=site-audit", "/admin/seo/audit", "Site audit unavailable", "Site audit"],
    ["Advisor", "?workspace=command&view=advisor", "/admin/seo/advisor", "SEO advisor unavailable", "AI advisor"],
    ["Links", "?workspace=authority&view=backlinks", "/admin/seo/backlinks", "Backlinks unavailable", null],
    ["Mentions", "?view=backlinks&linksTab=llm", "/admin/seo/llm-mentions", "Mentions unavailable", "No recent AI answers"],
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
    fireEvent.click(await screen.findByRole("button", { name: "Get advice" }));
    expect(
      await screen.findByText(
        "GSC sync failed: quota exceeded. The report uses data stored before this sync.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Synthetic assessment")).toBeInTheDocument();
    expect(screen.getByText("Last run December 22, 2026")).toBeInTheDocument();
  });

  it("Advisor with no report shows its button and no line saying there is none", async () => {
    route([["/admin/seo/advisor", () => respond({ report: null })]]);
    renderPage("?workspace=command&view=advisor");
    expect(await screen.findByRole("button", { name: "Get advice" })).toBeEnabled();
    expect(screen.queryByText(/No SEO reports yet|Last run/)).not.toBeInTheDocument();
  });

  it("Advisor keeps its button beside a saved report, with the last run date", async () => {
    route([["/admin/seo/advisor", () => respond({
      report: { date: "2026-12-21T00:00:00.000Z", report_data: { grade: "C", overall_assessment: "Saved assessment" } },
    })]]);
    renderPage("?workspace=command&view=advisor");
    expect(await screen.findByText("Last run December 21, 2026")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Get advice" })).toBeEnabled();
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

    fireEvent.click(screen.getByRole("button", { name: "7d" }));
    expect(await screen.findByText("No page data in this window.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "28d" }));
    expect(await screen.findByText("Monitor unavailable: Synthetic outage")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "90d" }));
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

    fireEvent.click(screen.getByRole("button", { name: "7d" }));
    fireEvent.click(await screen.findByRole("button", { name: "28d" }));
    expect(await screen.findByText(/2026-11-22 → 2026-12-20/)).toBeInTheDocument();

    await act(async () => week.resolve(reply(windowOf("2026-12-13"))));
    expect(screen.getByText(/2026-11-22 → 2026-12-20/)).toBeInTheDocument();
    expect(screen.queryByText(/2026-12-13 → 2026-12-20/)).not.toBeInTheDocument();
  });
});

describe("Links", () => {
  it.each([
    [409, {}, "A link scan is already running."],
    [502, { scanComplete: false }, "The scan came back incomplete, so lost links were not checked."],
    [503, { error: "Synthetic outage" }, "Synthetic outage"],
  ])("says why a link scan answered %i", async (status, body, words) => {
    route([[posts("/admin/seo/backlinks/scan"), () => respond(body, status)]]);
    renderPage("?view=backlinks");
    fireEvent.click(await screen.findByRole("button", { name: "Scan" }));
    expect(await screen.findByText(words)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Scan" })).toBeEnabled();
  });

  it("says nothing was scanned when the AI scan is switched off", async () => {
    route([
      ["/admin/seo/llm-mentions", () => respond({
        summary: { queriesTracked: 3, platforms: ["one"] }, benchmark: {}, entity: {},
      })],
      [posts("/admin/seo/llm-mentions/scan"), () => respond({ success: true, result: { skipped: true } })],
    ]);
    renderPage("?view=backlinks&linksTab=llm");
    fireEvent.click(await screen.findByRole("button", { name: "Scan" }));
    expect(await screen.findByText("Nothing was scanned: AI scans are switched off.")).toBeInTheDocument();
  });

  it("keeps a second listing's unsaved edit when the first listing's save finishes", async () => {
    const save = deferred();
    route([
      ["/admin/seo/backlinks", () => respond({
        citations: [
          { id: 1, directory_name: "Synthetic Directory One", status: "unverified" },
          { id: 2, directory_name: "Synthetic Directory Two", status: "unverified" },
        ],
      })],
      [(path) => path === "/admin/seo/citations/1", () => save.promise],
    ]);
    renderPage("?view=backlinks&linksTab=citations");
    const [editFirst, editSecond] = await screen.findAllByRole("button", { name: "Edit" });
    fireEvent.click(editFirst);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    fireEvent.click(editSecond);
    const url = screen.getByLabelText("Listing URL");
    fireEvent.change(url, { target: { value: "https://example.org/listing-two" } });
    await act(async () => save.resolve(reply({})));
    await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeEnabled());

    expect(screen.getByLabelText("Listing URL")).toHaveValue("https://example.org/listing-two");
    expect(screen.getByRole("button", { name: "Missing" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Unverified" })).toBeDisabled();
  });

  it("treats an answer with nothing in it as a failed read, with a Retry", async () => {
    route([["/admin/seo/backlinks", () => respond(null)]]);
    renderPage("?view=backlinks");
    expect(await screen.findByText("Backlinks unavailable: nothing came back.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("Mentions shows its history tables open, twenty rows at a time, and leaves out an empty list", async () => {
    const day = (n) => ({ key: `2026-12-${String(n).padStart(2, "0")} · one · model-a`, citationRate: 0.5, mentionRate: 0.5, measured: 2, total: 2 });
    route([
      ["/admin/seo/llm-mentions", () => respond({
        summary: { queriesTracked: 3, platforms: ["one"] }, benchmark: {}, entity: {},
        byPlatform: [{ key: "one · model-a", citationRate: 0.5, mentionRate: 0.5, measured: 2, total: 2 }],
        trend: Array.from({ length: 23 }, (_, i) => day(i + 1)),
      })],
    ]);
    renderPage("?view=backlinks&linksTab=llm");
    const history = await screen.findByRole("table", { name: "Daily benchmark by engine and model" });
    expect(history).toBeVisible();
    expect(screen.getByRole("table", { name: "All questions by engine" })).toBeVisible();
    expect(within(history).getAllByRole("row")).toHaveLength(21);
    fireEvent.click(screen.getByRole("button", { name: "Load" }));
    expect(within(history).getAllByRole("row")).toHaveLength(24);
    // An empty list shows nothing at all.
    expect(screen.queryByText("Competitors mentioned")).not.toBeInTheDocument();
    expect(screen.queryByText(/yet\.$|^None detected/)).not.toBeInTheDocument();
  });
});

describe("Links outreach board", () => {
  const board = (rows) => ["/admin/backlink-agent/prospects", (url) => rows(url.searchParams.get("status"))];
  const row = (id, domain) => ({ id, target_domain: domain, status: "placed", link_type: "editorial", priority: "medium" });

  it("says a failed load failed, not that the view has no prospects", async () => {
    let failing = true;
    route([board(() => (failing ? outage() : respond({ items: [row(1, "one.example.org")] })))]);
    renderPage("?view=backlinks&linksTab=prospects");
    expect(await screen.findByText("Link prospects unavailable: Synthetic outage")).toBeInTheDocument();
    expect(screen.queryByText("No prospects here")).not.toBeInTheDocument();

    failing = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("one.example.org")).toBeInTheDocument();
  });

  it("names every box of the add form", async () => {
    route([board(() => respond({ items: [row(1, "one.example.org")] }))]);
    renderPage("?view=backlinks&linksTab=prospects");
    await screen.findByText("one.example.org");
    fireEvent.click(screen.getAllByRole("button", { name: /Add prospect/ })[0]);
    for (const name of ["Prospect URL", "Live URL", "Target page", "Planned anchor"]) {
      expect(screen.getByRole("textbox", { name })).toBeInTheDocument();
    }
    expect(screen.getByRole("combobox", { name: "Link type" })).toHaveValue("editorial");
    expect(screen.getByRole("combobox", { name: "Priority" })).toHaveValue("medium");
  });

  it("keeps the view buttons when one view fails to load, so the other views can still be opened", async () => {
    route([
      board((status) => (status === "lost" ? outage() : respond({ items: [row(1, "one.example.org")] }))),
      ["/admin/backlink-agent/prospects/outreach/pending", () => respond({ gateOn: true, items: [] })],
    ]);
    renderPage("?view=backlinks&linksTab=prospects");
    await screen.findByText("one.example.org");

    fireEvent.click(screen.getByRole("button", { name: "Lost" }));
    expect(await screen.findByText("Link prospects unavailable: Synthetic outage")).toBeInTheDocument();
    expect(screen.queryByText("one.example.org")).not.toBeInTheDocument();

    // Approvals read their own address, so the failed view does not hold them back.
    fireEvent.click(screen.getByRole("button", { name: "Approval" }));
    expect(await screen.findByText("Drafts awaiting approval (0)")).toBeInTheDocument();
    expect(screen.queryByText(/No drafts to approve/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Link prospects unavailable/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "All" }));
    expect(await screen.findByText("one.example.org")).toBeInTheDocument();
  });

  it("shows the view picked last when an earlier view answers late", async () => {
    const all = deferred();
    let asked = 0;
    route([board((status) => {
      if (status === "placed") return respond({ items: [row(2, "placed.example.org")] });
      asked += 1;
      return asked === 1 ? respond({ items: [row(1, "first.example.org")] }) : all.promise;
    })]);
    renderPage("?view=backlinks&linksTab=prospects");
    await screen.findByText("first.example.org");

    fireEvent.click(screen.getByRole("button", { name: "Lost" }));
    fireEvent.click(screen.getByRole("button", { name: "Progress" }));
    expect(await screen.findByText("placed.example.org")).toBeInTheDocument();
    await act(async () => all.resolve(reply({ items: [row(3, "late.example.org")] })));
    expect(screen.getByText("placed.example.org")).toBeInTheDocument();
    expect(screen.queryByText("late.example.org")).not.toBeInTheDocument();
  });

  it("says why Verify failed and frees the button", async () => {
    route([
      board(() => respond({ items: [row(1, "one.example.org")] })),
      [posts("/admin/backlink-agent/prospects/verify"), outage],
    ]);
    renderPage("?view=backlinks&linksTab=prospects");
    fireEvent.click(await screen.findByRole("button", { name: "Verify" }));
    expect(await screen.findByText("Synthetic outage")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Verify" })).toBeEnabled();
  });

  it("keeps the rows and says so when the read after Recheck fails", async () => {
    let failing = false;
    const placed = { ...row(1, "one.example.org"), live_url: "https://one.example.org/links" };
    route([
      [posts("/admin/backlink-agent/prospects/1/recheck"), () => respond({ ok: true })],
      board(() => (failing ? outage() : respond({ items: [placed] }))),
    ]);
    renderPage("?view=backlinks&linksTab=prospects");
    const recheck = await screen.findByRole("button", { name: "Recheck" });
    failing = true;
    fireEvent.click(recheck);
    expect(await screen.findByText("Link prospects not refreshed: Synthetic outage")).toBeInTheDocument();
    expect(screen.getByText("one.example.org")).toBeInTheDocument();

    failing = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByText(/not refreshed/)).not.toBeInTheDocument());
    expect(screen.getByText("one.example.org")).toBeInTheDocument();
  });

  it("keeps the drafts and says so when the read after a press fails", async () => {
    let failing = false;
    const draft = {
      id: 5, target_domain: "publisher.example", link_type: "editorial", outreach_to_email: "editor@publisher.example",
      outreach_subject: "Synthetic subject", outreach_body: "Synthetic body",
    };
    route([
      board(() => respond({ items: [] })),
      [posts("/admin/backlink-agent/prospects/5/outreach/send"), () => respond({ ok: true })],
      ["/admin/backlink-agent/prospects/outreach/pending", () => (failing ? outage() : respond({ gateOn: true, items: [draft] }))],
    ]);
    renderPage("?view=backlinks&linksTab=prospects");
    fireEvent.click(await screen.findByRole("button", { name: "Approval" }));
    const send = await screen.findByRole("button", { name: "Approve & send" });
    failing = true;
    fireEvent.click(send);
    expect(await screen.findByText("Approvals not refreshed: Synthetic outage")).toBeInTheDocument();
    expect(screen.getByText("Synthetic subject")).toBeInTheDocument();
    expect(screen.queryByText(/Approvals unavailable/)).not.toBeInTheDocument();
  });

  // A dropped connection gives no answer at all: fetch rejects. The card and the pop-up have to say so and let go.
  const dropped = () => Promise.reject(new TypeError("Failed to fetch"));
  const NO_ANSWER = "No answer from the server. Check your connection, then try again.";
  const waitingDraft = {
    id: 5, target_domain: "publisher.example", link_type: "editorial", outreach_to_email: "editor@publisher.example",
    outreach_subject: "Synthetic subject", outreach_body: "Synthetic body",
  };
  const approvals = (press) => {
    route([
      board(() => respond({ items: [] })),
      [posts(`/admin/backlink-agent/prospects/5/outreach/${press}`), dropped],
      ["/admin/backlink-agent/prospects/outreach/pending", () => respond({ gateOn: true, items: [waitingDraft] })],
    ]);
    renderPage("?view=backlinks&linksTab=prospects");
  };

  it("says so and frees the card when the connection drops on a send", async () => {
    approvals("send");
    fireEvent.click(await screen.findByRole("button", { name: "Approval" }));
    fireEvent.click(await screen.findByRole("button", { name: "Approve & send" }));
    expect(await screen.findByText(NO_ANSWER)).toBeInTheDocument();
    expect(screen.getByText(NO_ANSWER).getAttribute("style")).toContain("--waves-ring-alert");
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve & send" })).toBeEnabled());
  });

  it("keeps the draft pop-up open with its words when the connection drops on Save", async () => {
    approvals("draft");
    fireEvent.click(await screen.findByRole("button", { name: "Approval" }));
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByDisplayValue("Synthetic subject"), { target: { value: "A new subject" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(dialog).findByText(NO_ANSWER)).toBeInTheDocument();
    expect(within(dialog).getByDisplayValue("A new subject")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("shows a failed approvals read as unavailable, never as the lane being off", async () => {
    route([
      board(() => respond({ items: [] })),
      ["/admin/backlink-agent/prospects/outreach/pending", outage],
    ]);
    renderPage("?view=backlinks&linksTab=prospects");
    fireEvent.click(await screen.findByRole("button", { name: "Approval" }));
    expect(await screen.findByText("Approvals unavailable: Synthetic outage")).toBeInTheDocument();
    expect(screen.queryByText(/Outreach is off/)).not.toBeInTheDocument();
  });
});

describe("Links agent", () => {
  it("says why a press failed, on the line the load uses, and reads the lists again", async () => {
    route([[posts("/admin/backlink-agent/verify-emails"), outage]]);
    renderPage("?view=backlinks&linksTab=agent");
    const press = await screen.findByRole("button", { name: "Verify emails" });
    const reads = requested("/admin/backlink-agent/queue").length;

    fireEvent.click(press);
    expect(await screen.findByText("Synthetic outage")).toBeInTheDocument();
    expect(requested("/admin/backlink-agent/queue").length).toBe(reads + 1);
  });

  it("writes a finished profile's state in sentence case", async () => {
    route([["/admin/backlink-agent/profiles", () => respond({ profiles: [
      { id: 1, domain: "profile-one.example.org", queue_status: "verified" },
      { id: 2, domain: "profile-two.example.org", queue_status: "signup_complete" },
    ] })]]);
    renderPage("?view=backlinks&linksTab=agent");
    const card = (await screen.findByText("Completed profiles (2)")).closest(".ui-card");
    expect(within(card).getByText("Verified")).toBeInTheDocument();
    expect(within(card).getByText("Unverified")).toBeInTheDocument();
  });

  it("empties the box and reads the lists again when a target is added", async () => {
    route([[posts("/admin/backlink-agent/targets"), () => respond({ ok: true })]]);
    renderPage("?view=backlinks&linksTab=agent");
    const box = await screen.findByRole("textbox", { name: "X username" });
    const reads = requested("/admin/backlink-agent/targets").length;

    fireEvent.change(box, { target: { value: "synthetic_handle" } });
    fireEvent.click(screen.getByRole("button", { name: "Add target" }));
    await waitFor(() => expect(box).toHaveValue(""));
    await waitFor(() => expect(requested("/admin/backlink-agent/targets").length).toBe(reads + 2));
  });

  it("asks before it removes an X target", async () => {
    route([["/admin/backlink-agent/targets", () => respond({ targets: [{ id: "t1", x_username: "synthetic_handle", is_active: true }] })]]);
    renderPage("?view=backlinks&linksTab=agent");
    const deletes = () => fetch.mock.calls.filter(([url, options]) => String(url).endsWith("/targets/t1") && options?.method === "DELETE");
    const ask = async (answer) => {
      fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
      const dialog = await screen.findByRole("dialog", { name: "Confirmation" });
      expect(dialog).toHaveTextContent("Remove @synthetic_handle? Waves stops checking its posts for links.");
      fireEvent.click(within(dialog).getByRole("button", { name: answer }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    };
    await ask("Cancel");
    expect(deletes()).toHaveLength(0);
    await ask("Remove");
    await waitFor(() => expect(deletes()).toHaveLength(1));
  });

  it("keeps its three actions on one row that swipes, each label on one line", async () => {
    renderPage("?view=backlinks&linksTab=agent");
    const row = (await screen.findByRole("button", { name: "Verify emails" })).parentElement;
    expect(within(row).getAllByRole("button").map((b) => b.textContent)).toEqual(["Process queue (0)", "Check X targets", "Verify emails"]);
    expect(screen.getByText("Investigate first")).toBeInTheDocument();
    expect(row).toHaveClass("u-scroll-strip", "[&>*]:whitespace-nowrap");
  });

  it("names its boxes and puts the registry search before its state filter", async () => {
    renderPage("?view=backlinks&linksTab=agent");
    expect(await screen.findByRole("textbox", { name: "X username" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Opportunities" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "URLs" })).toBeInTheDocument();
    const search = screen.getByRole("searchbox", { name: "Search domain" });
    const state = screen.getByRole("combobox", { name: "State" });
    expect(search.compareDocumentPosition(state) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows an opened registry row's Paths title alone when it has none", async () => {
    route([
      ["/admin/backlink-agent/registry", () => respond({ items: [{ id: 7, domain: "registry.example.org", agent_state: "discovered", source: "gap" }] })],
      ["/admin/backlink-agent/registry/7", () => respond({ paths: [], touches: [{ source: "gap" }] })],
    ]);
    renderPage("?view=backlinks&linksTab=agent");
    fireEvent.click(await screen.findByText("registry.example.org"));

    expect(await screen.findByText("Paths")).toBeInTheDocument();
    expect(screen.getByText("Seen by: gap")).toBeInTheDocument();
    expect(screen.queryByText(/None yet/)).not.toBeInTheDocument();
  });
});

describe("Refresh", () => {
  const audit = () => respond({
    summary: { totalPublished: 1, highPriority: 0, stale: 0, withDecay: 1, unscored: 1 },
    candidates: [{ blogPostId: "post-1", title: "Synthetic page", url: "/synthetic-page", reasons: ["old"] }],
  });

  it("shows a failed load with its reason and a Retry", async () => {
    let failing = true;
    route([["/admin/seo/refresh-audit", () => (failing ? outage() : audit())]]);
    renderPage("?view=refresh-audit");
    expect(await screen.findByText("Refresh audit unavailable: Synthetic outage")).toBeInTheDocument();

    failing = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: "Queue" })).toBeInTheDocument();
    expect(screen.getByText("Falling traffic")).toBeInTheDocument();
    expect(screen.getByText("Not scored")).toBeInTheDocument();
    // A count with nothing in it is left out.
    expect(screen.queryByText("High priority")).not.toBeInTheDocument();
    expect(screen.queryByText("180 days or older")).not.toBeInTheDocument();
  });

  it("writes why a page was not queued under its button", async () => {
    route([
      ["/admin/seo/refresh-audit", audit],
      [posts("/admin/seo/refresh-audit/enqueue"), () => respond({ error: "This page has no Search Console signal yet." }, 422)],
    ]);
    renderPage("?view=refresh-audit");
    fireEvent.click(await screen.findByRole("button", { name: "Queue" }));
    expect(await screen.findByRole("button", { name: "No Google data" })).toBeDisabled();
    expect(screen.getByText("This page has no Search Console signal yet.")).toBeInTheDocument();
  });

  it("keeps the ranking and says so when the read after a QA batch fails", async () => {
    let failing = false;
    route([
      ["/admin/seo/refresh-audit", () => (failing ? outage() : audit())],
      [posts("/admin/seo/qa/batch"), () => respond({ scored: 1 })],
    ]);
    renderPage("?view=refresh-audit");
    const batch = await screen.findByRole("button", { name: "Score" });
    failing = true;
    fireEvent.click(batch);
    expect(await screen.findByText("Refresh audit not refreshed: Synthetic outage")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Queue" })).toBeInTheDocument();
  });

  it("says why the QA batch failed", async () => {
    route([
      ["/admin/seo/refresh-audit", audit],
      [posts("/admin/seo/qa/batch"), outage],
    ]);
    renderPage("?view=refresh-audit");
    fireEvent.click(await screen.findByRole("button", { name: "Score" }));
    expect(await screen.findByText("Synthetic outage")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Score" })).toBeEnabled();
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

  it("keeps its three actions in one row that scrolls and never wraps", async () => {
    route([named, ["/admin/seo/geo-grid/heatmap", heat], ["/admin/seo/geo-grid", () => config()]]);
    renderPage("?workspace=performance&view=geo-grid");
    const row = (await screen.findByRole("button", { name: "Scan" })).parentElement;
    expect(within(row).getByRole("button", { name: "Keywords" })).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "Export" })).toBeInTheDocument();
    expect(row).toHaveClass("u-scroll-strip");
    expect(row).not.toHaveClass("flex-wrap");
  });

  it("names its office and keyword pickers", async () => {
    route([named, ["/admin/seo/geo-grid/heatmap", heat], ["/admin/seo/geo-grid", () => config()]]);
    renderPage("?workspace=performance&view=geo-grid");
    expect(await screen.findByRole("combobox", { name: "Office" })).toHaveValue("bradenton");
    expect(screen.getByRole("combobox", { name: "Keyword" })).toHaveValue("pest control");
  });

  it("names the keyword box and shows no list of examples in it", async () => {
    route([named, ["/admin/seo/geo-grid/heatmap", heat], ["/admin/seo/geo-grid", () => config()]]);
    renderPage("?workspace=performance&view=geo-grid");
    fireEvent.click(await screen.findByRole("button", { name: "Keywords" }));
    expect(screen.getByRole("textbox", { name: "Tracked keywords" })).not.toHaveAttribute("placeholder");
  });

  it("says why the offices and keywords could not be read, and reads them again on Retry", async () => {
    let failing = true;
    route([named, ["/admin/seo/geo-grid/heatmap", heat], ["/admin/seo/geo-grid", () => (failing ? outage() : config())]]);
    renderPage("?workspace=performance&view=geo-grid");
    expect(await screen.findByText("Grid unavailable: Synthetic outage")).toBeInTheDocument();

    failing = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: "Scan" })).toBeEnabled();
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
    await screen.findByRole("button", { name: "Scan" });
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
    fireEvent.click(await screen.findByRole("button", { name: "Scan" }));
    expect(await screen.findByText("A scan is already running.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Scan" })).toBeEnabled();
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
    const run = await screen.findByRole("button", { name: "Scan" });
    await screen.findByText("Avg rank");

    vi.useFakeTimers();
    status = () => outage();
    fireEvent.click(run);
    await act(async () => vi.advanceTimersByTimeAsync(20000));
    expect(screen.getByRole("button", { name: "Scanning…" })).toBeDisabled();

    status = () => config(false);
    const heatReads = requested("/geo-grid/heatmap").length;
    await act(async () => vi.advanceTimersByTimeAsync(20000));
    expect(screen.getByRole("button", { name: "Scan" })).toBeEnabled();
    expect(requested("/geo-grid/heatmap").length).toBe(heatReads + 1);

    status = () => config(true);
    fireEvent.click(screen.getByRole("button", { name: "Scan" }));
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
    const run = await screen.findByRole("button", { name: "Scan" });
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
    expect(screen.getByText(/Last audit:/)).toHaveTextContent("Last audit: Dec 20, 5:00 AM");

    fireEvent.click(screen.getByText("/synthetic-page"));
    expect(screen.getByText("Add a meta description")).toBeInTheDocument();
  });

  it("keeps the last audit on screen and says why a new run failed", async () => {
    route([["/admin/seo/audit", audit], [posts("/admin/seo/audit/run"), outage]]);
    renderPage("?workspace=technical&view=site-audit");
    fireEvent.click(await screen.findByRole("button", { name: "Audit" }));
    expect(await screen.findByText("Synthetic outage")).toBeInTheDocument();
    expect(screen.getByText("Add an H1 heading")).toBeInTheDocument();
    expect(within(screen.getByText(/Last audit:/).parentElement).getByRole("button", { name: "Audit" })).toBeEnabled();
  });

  it("keeps the last audit on screen when the read after a new run fails, and reads again on Retry", async () => {
    let reads = 0;
    route([["/admin/seo/audit", () => (++reads === 2 ? outage() : audit())], [posts("/admin/seo/audit/run"), () => respond({ ok: true })]]);
    renderPage("?workspace=technical&view=site-audit");
    fireEvent.click(await screen.findByRole("button", { name: "Audit" }));
    expect(await screen.findByText("Site audit not refreshed: Synthetic outage")).toBeInTheDocument();
    expect(screen.getByText("Add an H1 heading")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByText(/not refreshed/)).not.toBeInTheDocument());
    expect(reads).toBe(3);
    expect(screen.getByText("Add an H1 heading")).toBeInTheDocument();
  });
});
