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
import {
  MemoryRouter,
  useLocation,
  useNavigate,
} from "react-router-dom";
import SEOPage from "./SEOPage";

vi.mock("./SEODashboardPage", () => ({
  default: () => <div>SEO dashboard fixture</div>,
}));

function jsonResponse(body = {}) {
  return Promise.resolve({
    ok: true,
    status: 200,
    json: async () => body,
    clone() {
      return this;
    },
  });
}

function deferred() {
  let resolve;
  const promise = new Promise((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function RouterState() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <output data-testid="location">
        {location.search}{location.hash}
      </output>
      <button type="button" onClick={() => navigate(-1)}>
        Browser Back
      </button>
    </>
  );
}

function renderPage(initialEntries = ["/admin/seo"]) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <SEOPage />
      <RouterState />
    </MemoryRouter>,
  );
}

describe("SEOPage workspace navigation", () => {
  afterEach(() => cleanup());

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem(
      "waves_admin_user",
      JSON.stringify({ id: "seo-test", role: "admin", name: "SEO operator" }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(() => jsonResponse({})),
    );
  });

  it("renders the complete SEO shell with comfortable shared navigation", async () => {
    const { container } = renderPage();

    expect(
      screen.getByRole("heading", { name: "SEO", level: 1 }),
    ).toBeInTheDocument();
    expect(
      container.querySelector('[data-ui-density="comfortable"]'),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("navigation", { name: "SEO section" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("navigation", { name: "Command SEO view" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Command" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByRole("button", { name: "Dashboard" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(
      await screen.findByText("SEO dashboard fixture"),
    ).toBeInTheDocument();
  });

  it("preserves each workspace's selected view while switching workspaces", async () => {
    renderPage();
    await screen.findByText("SEO dashboard fixture");

    let viewNav = screen.getByRole("navigation", { name: "Command SEO view" });
    fireEvent.click(
      within(viewNav).getByRole("button", { name: "Advisor" }),
    );
    expect(
      within(viewNav).getByRole("button", { name: "Advisor" }),
    ).toHaveAttribute("aria-current", "page");

    const workspaceNav = screen.getByRole("navigation", {
      name: "SEO section",
    });
    fireEvent.click(
      within(workspaceNav).getByRole("button", {
        name: "Rankings",
        exact: true,
      }),
    );
    expect(
      within(workspaceNav).getByRole("button", {
        name: "Rankings",
        exact: true,
      }),
    ).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "Monitor" })).toBeInTheDocument();

    fireEvent.click(
      within(workspaceNav).getByRole("button", { name: "Command" }),
    );
    viewNav = screen.getByRole("navigation", { name: "Command SEO view" });
    expect(
      within(viewNav).getByRole("button", { name: "Advisor" }),
    ).toHaveAttribute("aria-current", "page");

    await waitFor(() => expect(fetch).toHaveBeenCalled());
  });

  it("deep-links both navigation levels and restores them with browser history", async () => {
    renderPage([
      "/admin/seo?workspace=performance&view=rankings-monitor&source=audit#evidence",
    ]);

    const workspaceNav = screen.getByRole("navigation", {
      name: "SEO section",
    });
    expect(
      within(workspaceNav).getByRole("button", { name: "Rankings" }),
    ).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "Monitor" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    fireEvent.click(
      within(workspaceNav).getByRole("button", { name: "Command" }),
    );
    expect(screen.getByTestId("location")).toHaveTextContent(
      "?workspace=command&view=dashboard&source=audit#evidence",
    );

    fireEvent.click(screen.getByRole("button", { name: "Advisor" }));
    expect(screen.getByTestId("location")).toHaveTextContent(
      "?workspace=command&view=advisor&source=audit#evidence",
    );
    fireEvent.click(
      within(workspaceNav).getByRole("button", { name: "Rankings" }),
    );
    expect(screen.getByTestId("location")).toHaveTextContent(
      "?workspace=performance&view=rankings-monitor&source=audit#evidence",
    );

    fireEvent.click(screen.getByRole("button", { name: "Browser Back" }));
    expect(await screen.findByRole("button", { name: "Advisor" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it.each([
    ["performance", "rankings", "Command", "Dashboard"],
    ["authority", "ai-overview", "Command", "Dashboard"],
    ["strategy", "actions", "Command", "Dashboard"],
    ["strategy", "content-qa", "Command", "Dashboard"],
    ["technical", "url-intel", "Command", "Dashboard"],
    ["technical", "indexation", "Command", "Dashboard"],
    ["performance", "funnel", "Rankings", "Monitor"],
  ])("an old %s/%s link opens the view that replaced it", (workspace, view, group, leaf) => {
    renderPage([`/admin/seo?workspace=${workspace}&view=${view}`]);
    expect(within(screen.getByRole("navigation", { name: "SEO section" })).getByRole("button", { name: group })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: leaf })).toHaveAttribute("aria-current", "page");
  });

  it.each(["unknown", "constructor", "__proto__", "toString"])("falls back to the command dashboard for invalid URL state %s", async (workspace) => {
    renderPage([`/admin/seo?workspace=${workspace}&view=rankings`]);
    expect(screen.getByRole("button", { name: "Command" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByRole("button", { name: "Dashboard" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(await screen.findByText("SEO dashboard fixture")).toBeInTheDocument();
  });

  it("shows why a citation is unverified and saves an edit through the existing PUT", async () => {
    const citations = [
      {
        id: "c1",
        directory_name: "Sample Directory",
        status: "unverified",
        listing_url: "https://dir.example/waves",
        location_id: "",
        status_detail: { reason: "phone_unconfirmed", seen: ["(813) 555-0100"] },
      },
    ];
    const puts = [];
    fetch.mockImplementation((url, options = {}) => {
      const route = String(url);
      if (route.endsWith("/admin/seo/backlinks")) {
        return jsonResponse({
          citations,
          citationStats: { total: 1, unverified: 1 },
          citationLocations: [{ id: "venice", name: "Venice" }],
        });
      }
      if (route.endsWith("/admin/seo/citations/c1") && options.method === "PUT") {
        puts.push(JSON.parse(options.body));
        return jsonResponse({ success: true });
      }
      return jsonResponse({});
    });

    renderPage(["/admin/seo?workspace=authority&view=backlinks"]);
    fireEvent.click(await screen.findByRole("button", { name: "Citations" }));
    expect(
      await screen.findByText(/none of the phones shown is ours \(saw \(813\) 555-0100\)/),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByPlaceholderText(/Public listing URL/), {
      target: { value: "https://dir.example/new" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(puts).toEqual([
        { listing_url: "https://dir.example/new", location_id: "" },
      ]),
    );
  });

  it("keeps an unsaved citation draft when switching sub-tabs and back", async () => {
    fetch.mockImplementation((url) => {
      if (String(url).endsWith("/admin/seo/backlinks")) {
        return jsonResponse({
          citations: [{ id: "c1", directory_name: "Sample Directory", status: "unverified", listing_url: "https://dir.example/waves", location_id: "" }],
          citationStats: { total: 1, unverified: 1 },
          citationLocations: [{ id: "venice", name: "Venice" }],
        });
      }
      return jsonResponse({});
    });

    renderPage(["/admin/seo?workspace=authority&view=backlinks"]);
    fireEvent.click(await screen.findByRole("button", { name: "Citations" }));
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByPlaceholderText(/Public listing URL/), {
      target: { value: "https://dir.example/draft" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Gaps" }));
    expect(screen.queryByPlaceholderText(/Public listing URL/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Citations" }));
    expect(await screen.findByPlaceholderText(/Public listing URL/)).toHaveValue("https://dir.example/draft");
  });

  it("keeps a pending citation save and its error across a sub-tab switch", async () => {
    const put = deferred();
    let putCount = 0;
    fetch.mockImplementation((url, options = {}) => {
      const route = String(url);
      if (route.endsWith("/admin/seo/backlinks")) {
        return jsonResponse({
          citations: [{ id: "c1", directory_name: "Sample Directory", status: "unverified", listing_url: "https://dir.example/waves", location_id: "" }],
          citationStats: { total: 1, unverified: 1 },
          citationLocations: [{ id: "venice", name: "Venice" }],
        });
      }
      if (route.endsWith("/admin/seo/citations/c1") && options.method === "PUT") {
        putCount += 1;
        return put.promise;
      }
      return jsonResponse({});
    });

    renderPage(["/admin/seo?workspace=authority&view=backlinks"]);
    fireEvent.click(await screen.findByRole("button", { name: "Citations" }));
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByPlaceholderText(/Public listing URL/), {
      target: { value: "https://dir.example/new" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(putCount).toBe(1));

    fireEvent.click(screen.getByRole("button", { name: "Gaps" }));
    fireEvent.click(screen.getByRole("button", { name: "Citations" }));
    expect(await screen.findByRole("button", { name: /Sav/ })).toBeDisabled();

    put.resolve({ ok: false, status: 400, statusText: "Bad Request", headers: new Headers(), json: async () => ({ error: "Listing URL rejected" }), clone() { return this; } });
    expect(await screen.findByText(/Listing URL rejected/)).toBeInTheDocument();
    expect(putCount).toBe(1);
  });

  it("does not restore a skipped backlink from an older automatic refresh", async () => {
    const staleQueue = deferred();
    let queueReads = 0;
    fetch.mockImplementation((url, options = {}) => {
      const route = String(url);
      if (route.endsWith("/admin/seo/backlinks")) return jsonResponse({});
      if (route.includes("/admin/backlink-agent/queue?")) {
        queueReads += 1;
        if (queueReads === 1) {
          return jsonResponse({
            items: [
              {
                id: "queue-1",
                url: "https://stale.example/page",
                domain: "stale.example",
                source: "manual",
                status: "pending",
              },
            ],
          });
        }
        if (queueReads === 2) return staleQueue.promise;
        return jsonResponse({ items: [] });
      }
      if (route.endsWith("/admin/backlink-agent/stats")) {
        return jsonResponse({ total: 1, pending: 1 });
      }
      if (route.endsWith("/admin/backlink-agent/profiles")) {
        return jsonResponse({ profiles: [] });
      }
      if (route.endsWith("/admin/backlink-agent/targets")) {
        return jsonResponse({ targets: [] });
      }
      if (
        route.endsWith("/admin/backlink-agent/queue/queue-1/skip") &&
        options.method === "POST"
      ) {
        return jsonResponse({});
      }
      return jsonResponse({});
    });

    renderPage(["/admin/seo?workspace=authority&view=backlinks"]);
    fireEvent.click(await screen.findByRole("button", { name: "Agent" }));
    expect(await screen.findByText("stale.example")).toBeInTheDocument();

    fireEvent(window, new Event("online"));
    await waitFor(() => expect(queueReads).toBe(2));
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    await waitFor(() =>
      expect(screen.queryByText("stale.example")).not.toBeInTheDocument(),
    );

    await act(async () => {
      staleQueue.resolve(
      await jsonResponse({
        items: [
          {
            id: "queue-1",
            url: "https://stale.example/page",
            domain: "stale.example",
            source: "manual",
            status: "pending",
          },
        ],
      }),
      );
    });
    expect(screen.queryByText("stale.example")).not.toBeInTheDocument();
  });

  it("keeps an owner action error through failed and recovered queue refreshes", async () => {
    const ownerQueue = {
      gateOn: true,
      cards: [
        {
          domain: {
            id: "domain-1",
            domain: "owner.example",
            domain_rating: 20,
            organic_traffic: 100,
            spam_score: 1,
            score: 50,
            competitors_linked: 0,
          },
          placement: {
            id: "placement-1",
            status: "placed",
            location_key: "-",
            claimed_at: null,
            follow_up_status: null,
          },
          path: null,
          rows: [
            {
              id: "row-1",
              dimension: "communication",
              action: "outreach_followup",
              level: "owner",
              reason: "Owner follow-up",
              approvable: true,
              approved: false,
              draft: {
                to: "editor@example.com",
                subject: "Following up",
                body: "Hello",
                review: { clean: true },
                recipient_review: { kind: "clear" },
              },
            },
          ],
          decidable: false,
          d30_confidence: null,
          price_tolerance_cents: 0,
        },
      ],
    };
    let ownerQueueReads = 0;
    let readMode = "success";
    fetch.mockImplementation((url, options = {}) => {
      const route = String(url);
      if (route.endsWith("/admin/backlink-agent/owner-queue")) {
        ownerQueueReads += 1;
        if (readMode === "fail") {
          return Promise.reject(new Error("Owner queue read failed"));
        }
        return jsonResponse(ownerQueue);
      }
      if (
        route.endsWith(
          "/admin/backlink-agent/prospects/placement-1/outreach/reconcile",
        ) && options.method === "POST"
      ) {
        return Promise.reject(new Error("Skip action failed"));
      }
      if (route.endsWith("/admin/backlink-agent/stats")) {
        return jsonResponse({ total: 0, pending: 0 });
      }
      if (route.endsWith("/admin/backlink-agent/profiles")) {
        return jsonResponse({ profiles: [] });
      }
      if (route.endsWith("/admin/backlink-agent/targets")) {
        return jsonResponse({ targets: [] });
      }
      if (route.includes("/admin/backlink-agent/queue?")) {
        return jsonResponse({ items: [] });
      }
      return jsonResponse({});
    });

    renderPage(["/admin/seo?workspace=authority&view=backlinks"]);
    fireEvent.click(await screen.findByRole("button", { name: "Agent" }));
    expect(await screen.findByText("owner.example")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Skip the follow-up" }));
    expect(await screen.findByText("Skip action failed")).toBeInTheDocument();

    readMode = "fail";
    const readsBeforeFailure = ownerQueueReads;
    fireEvent(window, new Event("online"));
    await waitFor(() => expect(ownerQueueReads).toBeGreaterThan(readsBeforeFailure));
    expect(await screen.findByText("Owner queue read failed")).toBeInTheDocument();
    expect(screen.getByText("Skip action failed")).toBeInTheDocument();

    readMode = "success";
    const readsBeforeRecovery = ownerQueueReads;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(ownerQueueReads).toBeGreaterThan(readsBeforeRecovery));
    await waitFor(() =>
      expect(screen.queryByText("Owner queue read failed")).not.toBeInTheDocument(),
    );
    expect(screen.getByText("Skip action failed")).toBeInTheDocument();
  });

  it("resumes owner queue refreshes after draft values return to their server values", async () => {
    const ownerQueue = {
      gateOn: true,
      cards: [
        {
          domain: {
            id: "domain-1",
            domain: "restored.example",
            domain_rating: 20,
            organic_traffic: 100,
            spam_score: 1,
            score: 50,
            competitors_linked: 0,
          },
          placement: {
            id: "placement-1",
            status: "live",
            live_url: "https://restored.example/original",
            location_key: "-",
            claimed_at: null,
            follow_up_status: null,
          },
          submission_ambiguity: {
            id: "attempt-1",
            evidence_url: null,
          },
          path: null,
          rows: [
            {
              id: "row-1",
              dimension: "payment",
              action: "purchase",
              level: "owner",
              reason: "Owner payment",
              approvable: true,
              approved: false,
              quote_cents: 12500,
            },
          ],
          decidable: false,
          d30_confidence: null,
          price_tolerance_cents: 0,
        },
      ],
    };
    let ownerQueueReads = 0;
    fetch.mockImplementation((url) => {
      const route = String(url);
      if (route.endsWith("/admin/backlink-agent/owner-queue")) {
        ownerQueueReads += 1;
        return jsonResponse(ownerQueue);
      }
      if (route.endsWith("/admin/backlink-agent/stats")) {
        return jsonResponse({ total: 0, pending: 0 });
      }
      if (route.endsWith("/admin/backlink-agent/profiles")) {
        return jsonResponse({ profiles: [] });
      }
      if (route.endsWith("/admin/backlink-agent/targets")) {
        return jsonResponse({ targets: [] });
      }
      if (route.includes("/admin/backlink-agent/queue?")) {
        return jsonResponse({ items: [] });
      }
      return jsonResponse({});
    });

    renderPage(["/admin/seo?workspace=authority&view=backlinks"]);
    fireEvent.click(await screen.findByRole("button", { name: "Agent" }));
    expect(await screen.findByText("restored.example")).toBeInTheDocument();

    const placementUrl = screen.getByLabelText("Confirmed publisher URL");
    fireEvent.change(placementUrl, {
      target: { value: "https://restored.example/edited" },
    });
    placementUrl.blur();
    const readsBeforeUrlEdit = ownerQueueReads;
    fireEvent(window, new Event("online"));
    await act(async () => Promise.resolve());
    expect(ownerQueueReads).toBe(readsBeforeUrlEdit);

    fireEvent.change(placementUrl, {
      target: { value: "https://restored.example/original" },
    });
    placementUrl.blur();
    fireEvent(window, new Event("online"));
    await waitFor(() => expect(ownerQueueReads).toBeGreaterThan(readsBeforeUrlEdit));

    const amount = screen.getByRole("spinbutton");
    fireEvent.change(amount, { target: { value: "130.00" } });
    amount.blur();
    const readsBeforeAmountEdit = ownerQueueReads;
    fireEvent(window, new Event("online"));
    await act(async () => Promise.resolve());
    expect(ownerQueueReads).toBe(readsBeforeAmountEdit);

    fireEvent.change(amount, { target: { value: "125" } });
    amount.blur();
    fireEvent(window, new Event("online"));
    await waitFor(() =>
      expect(ownerQueueReads).toBeGreaterThan(readsBeforeAmountEdit),
    );
  });
});
