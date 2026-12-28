// @vitest-environment jsdom
import React from "react";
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
import { afterEach, describe, expect, it, vi } from "vitest";

const { refresh, owner } = vi.hoisted(() => ({
  refresh: { callback: null },
  owner: { login: false },
}));

// The page hands each workspace its open view; Requests answers whose login it is.
vi.mock("./ReviewVelocityEngine", () => ({
  default: ({ view, onOwnerList }) => {
    React.useEffect(() => onOwnerList?.(owner.login), [onOwnerList]);
    return <div>Requests workspace: {view}</div>;
  },
}));
vi.mock("../../hooks/useVisiblePageRefresh", () => ({
  default: (callback) => {
    refresh.callback = callback;
  },
}));

import { BrowserRouter } from "react-router-dom";
import Page from "./ReviewsPage";

// The open tab, the reply queue and a bell's review live in the address.
const ReviewsPage = () => <BrowserRouter><Page /></BrowserRouter>;
// A second visit inside one test starts at the page's own address again.
const revisit = () => {
  cleanup();
  window.history.replaceState({}, "", "/");
};
const row = (name) => within(screen.getByRole("navigation", { name }));
const labels = (name) => row(name).getAllByRole("button").map((button) => button.textContent);

const response = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

afterEach(() => {
  cleanup();
  refresh.callback = null;
  owner.login = false;
  window.history.replaceState({}, "", "/");
  vi.unstubAllGlobals();
});

describe("Reviews workspace foundation", () => {
  it("renders location and pipeline badges on a populated review feed", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response({
      reviews: [{
        id: "review-1",
        reviewerName: "Taylor Example",
        reviewText: "Synthetic review evidence",
        starRating: 2,
        locationId: "sarasota",
        autoReply: { status: "parked", reason: "low_rating" },
      }],
      locations: [],
      stats: { totalReviews: 1, avgRating: 2, unresponded: 1, responded: 0 },
    })));
    render(<ReviewsPage />);
    expect(await screen.findByText("Synthetic review evidence")).toBeInTheDocument();
    expect(screen.getByText("Needs you (low rating)")).toBeInTheDocument();
    expect(screen.getByText("Sarasota", { selector: "span" })).toBeInTheDocument();
  });

  it("a search refresh keeps the search focused and an unsaved reply; a failed one keeps the list", async () => {
    const fetch = vi.fn(async (url) => {
      if (String(url).includes("search=Ta")) {
        return response({ error: "Synthetic refresh failure" }, 503);
      }
      return response({
        reviews: [{
          id: "review-1",
          reviewerName: "Taylor Example",
          reviewText: "Synthetic review evidence",
          starRating: 5,
          locationId: "sarasota",
        }],
        locations: [],
        stats: { totalReviews: 1, avgRating: 5, unresponded: 1, responded: 0 },
      });
    });
    vi.stubGlobal("fetch", fetch);
    render(<ReviewsPage />);
    const reply = await screen.findByPlaceholderText("Write your reply...");
    // ReviewCard re-seeds its editor in an effect that runs after the card first renders. On a loaded runner that
    // effect can still be pending when the editor appears; React then runs it inside the first change event, after
    // the typed text, and the text is wiped (main 10-31). No person types inside that window. The first event has
    // run the pending effect, so typing again holds.
    fireEvent.change(reply, { target: { value: "Thanks, Taylor!" } });
    if (reply.value !== "Thanks, Taylor!") fireEvent.change(reply, { target: { value: "Thanks, Taylor!" } });
    expect(reply).toHaveValue("Thanks, Taylor!");

    const searchBox = screen.getByRole("searchbox", { name: "Search reviews" });
    searchBox.focus();
    fireEvent.change(searchBox, { target: { value: "T" } });
    await waitFor(() =>
      expect(fetch.mock.calls.some(([u]) => String(u).includes("search=T"))).toBe(true),
    );
    await screen.findByText("1 review");
    expect(document.activeElement).toBe(searchBox);
    expect(searchBox).toHaveValue("T");
    expect(screen.getByPlaceholderText("Write your reply...")).toHaveValue("Thanks, Taylor!");

    fireEvent.change(searchBox, { target: { value: "Ta" } });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not refresh reviews: Synthetic refresh failure",
    );
    expect(screen.getByText("Synthetic review evidence")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Write your reply...")).toHaveValue("Thanks, Taylor!");
    expect(document.activeElement).toBe(searchBox);
  });

  it("opens every section from one row, its views from the second, and keeps the open one in the address", async () => {
    const fetch = vi.fn(async (url) => response(String(url).includes("/incentives?")
      ? { summary: {}, payouts: [], leaderboard: [], policy: { enabled: true, amountCents: 1500 } }
      : { reviews: [], locations: [], stats: { totalReviews: 0, avgRating: 0, unresponded: 0, responded: 0 } }));
    vi.stubGlobal("fetch", fetch);

    render(<ReviewsPage />);
    await screen.findByText("0 reviews");
    expect(labels("Reviews section")).toEqual(["Reviews", "Requests", "Incentives", "Texts"]);

    fireEvent.click(screen.getByRole("button", { name: "Requests" }));
    expect(screen.getByText("Requests workspace: dashboard")).toBeInTheDocument();
    expect(window.location.search).toBe("?tab=requests");
    expect(labels("Requests views")).toEqual(["Dashboard", "Pipeline", "Activity"]);
    fireEvent.click(screen.getByRole("button", { name: "Pipeline" }));
    expect(screen.getByText("Requests workspace: pipeline")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Pipeline", current: "page" })).toBeInTheDocument();
    expect(window.location.search).toBe("?tab=pipeline");

    fireEvent.click(screen.getByRole("button", { name: "Incentives" }));
    await waitFor(() =>
      expect(
        fetch.mock.calls.some(([url]) =>
          String(url).includes("/admin/reviews/incentives?days=30"),
        ),
      ).toBe(true),
    );
    expect((await screen.findByText("Bonus per review")).nextElementSibling).toHaveTextContent("$15");
    // Totals and rules show when the tab opens: nothing sits behind a closed section.
    for (const label of ["Pending", "Earned", "Paid", "Active since", "Cap per technician"]) expect(screen.getByText(label)).toBeVisible();
    expect(document.querySelector("details")).toBeNull();

    const period = screen.getByRole("combobox");
    expect(period).toHaveValue("30");
    for (const days of ["7", "90"]) {
      fireEvent.change(period, { target: { value: days } });
      await waitFor(() => {
        expect(fetch).toHaveBeenCalledWith(
          `/api/admin/reviews/incentives?days=${days}`,
          expect.any(Object),
        );
        expect(fetch).toHaveBeenCalledWith(
          `/api/admin/reviews/incentives/attribution-queue?days=${days}`,
          expect.any(Object),
        );
      });
    }

    expect(window.location.search).toBe("?tab=incentives");
    expect(screen.queryByRole("navigation", { name: "Incentives view" })).toBeNull();
  });

  it("reopens the tab named in the address, and Reviews for a name it does not know", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response({ reviews: [], locations: [], stats: {} })));
    window.history.pushState({}, "", "/admin/reviews?tab=activity");
    const first = render(<ReviewsPage />);
    expect(screen.getByText("Requests workspace: log")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Requests", current: "page" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Activity", current: "page" })).toBeInTheDocument();
    first.unmount();

    // "gbp", "hours" and "queue" named views of the GBP tab until it was removed: an old link opens Reviews.
    for (const name of ["outreach", "gbp", "hours", "queue"]) {
      window.history.pushState({}, "", `/admin/reviews?tab=${name}`);
      const page = render(<ReviewsPage />);
      expect(await screen.findByText("0 reviews")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Reviews", current: "page" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "GBP" })).toBeNull();
      page.unmount();
    }
  });

  it("offers the Unasked list to the owner's login only", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response({ reviews: [], locations: [], stats: {} })));
    window.history.pushState({}, "", "/admin/reviews?tab=pipeline");
    const office = render(<ReviewsPage />);
    expect(await screen.findByText("Requests workspace: pipeline")).toBeInTheDocument();
    expect(labels("Requests views")).toEqual(["Dashboard", "Pipeline", "Activity"]);
    office.unmount();

    owner.login = true;
    render(<ReviewsPage />);
    await waitFor(() => expect(labels("Requests views")).toEqual(["Dashboard", "Pipeline", "Unasked", "Activity"]));
    fireEvent.click(screen.getByRole("button", { name: "Unasked" }));
    expect(screen.getByText("Requests workspace: never-asked")).toBeInTheDocument();
    expect(window.location.search).toBe("?tab=never");
  });

  it("puts the reply queues in the second row: each reads its own reviews and a bell link opens its queue", async () => {
    const urls = [];
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      urls.push(String(url));
      return response({ reviews: [], locations: [], stats: {} });
    }));
    window.history.pushState({}, "", "/admin/reviews?responded=all&review=rev-bell");
    render(<ReviewsPage />);
    await screen.findByText("0 reviews");
    expect(labels("Reviews views")).toEqual(["Open", "Replied", "Removed", "All"]);
    expect(screen.getByRole("button", { name: "All", current: "page" })).toBeInTheDocument();
    expect(urls.at(-1)).toContain("review=rev-bell");
    expect(urls.at(-1)).not.toMatch(/responded=|missing=/);

    // Another queue leaves the bell's review behind.
    for (const [queue, query, address] of [
      ["Replied", "responded=true", "?tab=responded"],
      ["Removed", "missing=true", "?tab=removed"],
      ["Open", "responded=false", ""],
    ]) {
      fireEvent.click(screen.getByRole("button", { name: queue }));
      await waitFor(() => expect(urls.at(-1)).toContain(query));
      expect(urls.at(-1)).not.toContain("review=");
      expect(window.location.search).toBe(address);
    }
    expect(screen.queryByRole("combobox", { name: "Reply status" })).toBeNull();
  });

  it("clears a recovered incentive read error without hiding a candidate-search failure", async () => {
    let failRead = false;
    const fetch = vi.fn(async (url) => {
      const path = String(url);
      if (path.includes("/admin/reviews/incentives/attribution-candidates?")) {
        return response({ error: "Synthetic candidate failure" }, 500);
      }
      if (path.includes("/admin/reviews/incentives/attribution-queue?")) {
        return failRead
          ? response({ error: "Synthetic incentive read failure" }, 503)
          : response({
              items: [{
                id: "review-unmatched",
                reviewerName: "Fixture Reviewer",
                reason: "missing_customer",
                starRating: 5,
              }],
            });
      }
      if (path.includes("/admin/reviews/incentives?")) {
        return failRead
          ? response({ error: "Synthetic incentive read failure" }, 503)
          : response({
              summary: { confirmedGoogleReviews: 1 },
              payouts: [],
              leaderboard: [],
              policy: { enabled: true, amountCents: 500 },
            });
      }
      if (path.includes("/admin/reviews")) {
        return response({
          reviews: [],
          locations: [],
          stats: { totalReviews: 0, avgRating: 0, unresponded: 0, responded: 0 },
        });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetch);

    render(<ReviewsPage />);
    await screen.findByText("0 reviews");
    fireEvent.click(screen.getByRole("button", { name: "Incentives" }));
    fireEvent.click(await screen.findByRole("button", { name: "Match" }));
    expect(await screen.findByText("Synthetic candidate failure")).toBeInTheDocument();

    failRead = true;
    await act(async () => refresh.callback());
    expect(screen.getByText("Synthetic incentive read failure")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();

    failRead = false;
    await act(async () => refresh.callback());
    expect(screen.queryByText("Synthetic incentive read failure")).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.getByText("Synthetic candidate failure")).toBeInTheDocument();
  });

  it("shows why each match candidate fits the review or not", async () => {
    const fetch = vi.fn(async (url) => {
      const path = String(url);
      if (path.includes("/admin/reviews/incentives/attribution-candidates?")) {
        return response({
          candidates: [
            {
              id: "customer-fit",
              name: "Marlow Pemberton",
              services: [],
              evidence: {
                nameKind: "exact", role: "holder", dates: "fits", firstContactAt: "2025-10-24T04:00:00.000Z", contactAfterReview: false,
                tap: false, recent: true, saidReviewed: false, alreadyLinkedHere: false,
              },
            },
            {
              id: "customer-short",
              name: "Ottilie Pemberton",
              services: [],
              evidence: {
                nameKind: "near", role: "holder", dates: "fits", firstContactAt: "2026-05-16T14:00:00.000Z", contactAfterReview: true,
                tap: false, recent: false, saidReviewed: false, alreadyLinkedHere: false,
              },
            },
            {
              id: "customer-late",
              name: "Gwen Pemberton",
              services: [],
              evidence: {
                nameKind: "household", role: "holder", dates: "clash", firstContactAt: "2026-05-14T16:00:00.000Z", contactAfterReview: true,
                tap: true, recent: false, saidReviewed: true, alreadyLinkedHere: true,
              },
            },
            { id: "customer-plain", name: "Dana Fenwick", services: [] },
          ],
          likelyReviewers: [],
        });
      }
      if (path.includes("/admin/reviews/incentives/attribution-queue?")) {
        return response({
          items: [{ id: "review-unmatched", reviewerName: "Marlow Pemberton", reason: "missing_customer", starRating: 5 }],
        });
      }
      if (path.includes("/admin/reviews/incentives?")) {
        return response({
          summary: { confirmedGoogleReviews: 1 },
          payouts: [],
          leaderboard: [],
          policy: { enabled: true, amountCents: 500 },
        });
      }
      if (path.includes("/admin/reviews")) {
        return response({
          reviews: [],
          locations: [],
          stats: { totalReviews: 0, avgRating: 0, unresponded: 0, responded: 0 },
        });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetch);

    render(<ReviewsPage />);
    await screen.findByText("0 reviews");
    fireEvent.click(screen.getByRole("button", { name: "Incentives" }));
    fireEvent.click(await screen.findByRole("button", { name: "Match" }));
    await screen.findByText("Dana Fenwick");

    // A card without evidence (an older server) shows no evidence line.
    expect(screen.getAllByTestId("link-evidence").map((node) => node.textContent)).toEqual([
      "Same name | First contact Oct 24, 2025 | Visit or review text in the 14 days before",
      // Inside the matcher's 3-day allowance ("fits") the panel still says the contact came later.
      "Close name, not the same | First contact May 16, 2026, after this review",
      'Same surname, different first name | First contact May 14, 2026, after this review | Tapped the review link within 3 hours | Texted "I left a review" | Already linked to another review on this profile',
    ]);
  });

  it("settles a review matcher suggestion: dismiss it, or match a late contact on a second click", async () => {
    const posts = [];
    const fetch = vi.fn(async (url, options = {}) => {
      const path = String(url);
      if (options.method === "POST") {
        posts.push({ path, body: JSON.parse(options.body || "{}") });
        return response({ success: true });
      }
      if (path.includes("/admin/reviews/incentives/attribution-candidates?")) {
        return response({
          candidates: [{
            id: "customer-dana",
            name: "Dana Fenwick",
            services: [{ id: "svc-1", technicianId: "tech-1", technicianName: "Synthetic Tech", serviceDate: "2026-10-01" }],
            evidence: {
              nameKind: "near", role: "holder", dates: "fits", firstContactAt: "2026-10-22T14:00:00.000Z", contactAfterReview: true,
              tap: false, recent: false, saidReviewed: false, alreadyLinkedHere: false,
            },
          }, {
            // An old review's customer often has no visit near it: the no-visit confirm is offered.
            id: "customer-old",
            name: "Dana Fenwick Senior",
            services: [],
          }],
          likelyReviewers: [],
        });
      }
      if (path.includes("/admin/reviews/incentives/attribution-queue?")) {
        return response({
          items: [{
            id: "review-pause",
            reviewerName: "Dana Fenwikc",
            reason: "name_match_pause",
            starRating: 5,
            suggestedCustomerId: "customer-dana",
            suggestedCustomerName: "Dana Fenwick",
            nameMatchResult: "pause",
          }],
        });
      }
      if (path.includes("/admin/reviews/incentives?")) {
        return response({ summary: { confirmedGoogleReviews: 1 }, payouts: [], leaderboard: [], policy: { enabled: true, amountCents: 500 } });
      }
      if (path.includes("/admin/reviews")) {
        return response({ reviews: [], locations: [], stats: { totalReviews: 0, avgRating: 0, unresponded: 0, responded: 0 } });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetch);

    render(<ReviewsPage />);
    await screen.findByText("0 reviews");
    fireEvent.click(screen.getByRole("button", { name: "Incentives" }));
    expect(await screen.findByText("Possibly Dana Fenwick: close name")).toBeInTheDocument();

    // A first contact after the review: the first click only warns.
    fireEvent.click(screen.getByRole("button", { name: "Match" }));
    const matchButton = await screen.findByRole("button", { name: /Synthetic Tech/ });
    expect(screen.getByRole("button", { name: "Confirm match (no visit on file)" })).toBeInTheDocument();
    fireEvent.click(matchButton);
    expect(await screen.findByRole("status")).toHaveTextContent("first contact came after the review");
    expect(posts).toEqual([]);
    fireEvent.click(matchButton);
    await waitFor(() => expect(posts.map((p) => p.path)).toEqual(["/api/admin/reviews/incentives/attribute"]));

    fireEvent.click(screen.getByRole("button", { name: "Not this customer" }));
    await waitFor(() => expect(posts.at(-1)).toEqual({
      path: "/api/admin/reviews/review-pause/name-match/dismiss",
      body: { customerId: "customer-dana", result: "pause" },
    }));
  });

  it("shows the monthly review cap and labels a payout over it (owner 2026-11-20 D4)", async () => {
    const incentives = (policy, payouts) => vi.fn(async (url) => {
      const path = String(url);
      if (path.includes("/admin/reviews/incentives/attribution-queue?")) return response({ items: [] });
      if (path.includes("/admin/reviews/incentives?")) {
        return response({ summary: { confirmedGoogleReviews: 1 }, payouts, leaderboard: [], policy });
      }
      if (path.includes("/admin/reviews")) {
        return response({ reviews: [], locations: [], stats: { totalReviews: 0, avgRating: 0, unresponded: 0, responded: 0 } });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    const payout = (id, patch) => ({
      id, technicianName: "Sample Alpha", source: "google_review", amountCents: 1500, status: "earned",
      earnedAt: "2027-01-10T15:00:00Z", ...patch,
    });
    vi.stubGlobal("fetch", incentives(
      { enabled: true, amountCents: 1500, monthlyCapCount: 15 },
      [payout("p-ok"), payout("p-over", { overMonthlyCap: true })],
    ));
    render(<ReviewsPage />);
    await screen.findByText("0 reviews");
    fireEvent.click(screen.getByRole("button", { name: "Incentives" }));
    expect(await screen.findByText("15 reviews a month")).toBeInTheDocument();
    expect(screen.getByText("Over monthly cap: not paid")).toBeInTheDocument();
    // The total's label and the one payable row's status.
    expect(screen.getAllByText("Pending")).toHaveLength(2);

    revisit();
    vi.stubGlobal("fetch", incentives({ enabled: true, amountCents: 500, monthlyCapCount: null }, []));
    render(<ReviewsPage />);
    await screen.findByText("0 reviews");
    fireEvent.click(screen.getByRole("button", { name: "Incentives" }));
    expect(await screen.findByText("No monthly cap")).toBeInTheDocument();

    // A failed policy load shows its error, never "No monthly cap".
    revisit();
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const path = String(url);
      if (path.includes("/admin/reviews/incentives/attribution-queue?")) return response({ items: [] });
      if (path.includes("/admin/reviews/incentives?")) return response({ error: "Synthetic policy failure" }, 503);
      if (path.includes("/admin/reviews")) {
        return response({ reviews: [], locations: [], stats: { totalReviews: 0, avgRating: 0, unresponded: 0, responded: 0 } });
      }
      throw new Error(`Unexpected request: ${path}`);
    }));
    render(<ReviewsPage />);
    await screen.findByText("0 reviews");
    fireEvent.click(screen.getByRole("button", { name: "Incentives" }));
    expect(await screen.findByText(/Synthetic policy failure/)).toBeInTheDocument();
    expect(screen.queryByText("No monthly cap")).toBeNull();
  }, 30000);

  it("the cap card shows a dash under the red line when a refresh fails after a successful load", async () => {
    let failing = false;
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const path = String(url);
      if (path.includes("/admin/reviews/incentives/attribution-queue?")) return response({ items: [] });
      if (path.includes("/admin/reviews/incentives?")) {
        return failing
          ? response({ error: "Synthetic refresh failure" }, 503)
          : response({ summary: { confirmedGoogleReviews: 1 }, payouts: [], leaderboard: [], policy: { enabled: true, amountCents: 1500, monthlyCapCount: 15 } });
      }
      if (path.includes("/admin/reviews")) {
        return response({ reviews: [], locations: [], stats: { totalReviews: 0, avgRating: 0, unresponded: 0, responded: 0 } });
      }
      throw new Error(`Unexpected request: ${path}`);
    }));
    render(<ReviewsPage />);
    await screen.findByText("0 reviews");
    fireEvent.click(screen.getByRole("button", { name: "Incentives" }));
    expect(await screen.findByText("15 reviews a month")).toBeInTheDocument();
    failing = true;
    await act(async () => refresh.callback());
    expect(await screen.findByText(/Synthetic refresh failure/)).toBeInTheDocument();
    expect(screen.getByText("Cap per technician").parentElement).toHaveTextContent("—");
    expect(screen.queryByText("Unavailable")).toBeNull();
    expect(screen.queryByText("15 reviews a month")).toBeNull();
  }, 30000);

  it("a first read that fails shows its error and Retry alone: no totals, start date or cap as if they were known", async () => {
    let down = "queue";
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const path = String(url);
      if (path.includes("/admin/reviews/incentives/attribution-queue?")) {
        return down === "queue" ? response({ error: "Synthetic queue failure" }, 503) : response({ items: [] });
      }
      if (path.includes("/admin/reviews/incentives?")) {
        return down === "incentives"
          ? response({ error: "Synthetic incentives failure" }, 503)
          : response({ summary: { confirmedGoogleReviews: 0 }, payouts: [], leaderboard: [], policy: { enabled: true, amountCents: 1500, monthlyCapCount: 15 } });
      }
      throw new Error(`Unexpected request: ${path}`);
    }));
    const unknownShown = () => ["Pending", "Unmatched", "Bonus per review", "Not configured", "Unavailable"]
      .filter((text) => screen.queryByText(text));
    window.history.pushState({}, "", "/admin/reviews?tab=incentives");
    const first = render(<ReviewsPage />);
    expect(await screen.findByText(/Synthetic queue failure/)).toBeInTheDocument();
    expect(unknownShown()).toEqual([]);
    first.unmount();

    down = "incentives";
    render(<ReviewsPage />);
    expect(await screen.findByText(/Synthetic incentives failure/)).toBeInTheDocument();
    expect(unknownShown()).toEqual([]);

    // Retry reads again and the page fills in.
    down = null;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("15 reviews a month")).toBeInTheDocument();
    expect(screen.getByText("Pending")).toBeInTheDocument();
    expect(screen.queryByText(/Synthetic incentives failure/)).toBeNull();
  }, 30000);

  it("a successful Refresh replaces a failed or old cap on the card", async () => {
    let incentivesOk = false;
    let syncCap = 15;
    const dashboard = (cap) => ({ summary: { confirmedGoogleReviews: 1 }, payouts: [], leaderboard: [], policy: { enabled: true, amountCents: 1500, monthlyCapCount: cap } });
    vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
      const path = String(url);
      if (options.method === "POST" && path.includes("/admin/reviews/incentives/sync")) return response(dashboard(syncCap));
      if (path.includes("/admin/reviews/incentives/attribution-queue?")) return response({ items: [] });
      if (path.includes("/admin/reviews/incentives?")) {
        return incentivesOk ? response(dashboard(15)) : response({ error: "Synthetic policy failure" }, 503);
      }
      if (path.includes("/admin/reviews")) {
        return response({ reviews: [], locations: [], stats: { totalReviews: 0, avgRating: 0, unresponded: 0, responded: 0 } });
      }
      throw new Error(`Unexpected request: ${path}`);
    }));
    render(<ReviewsPage />);
    await screen.findByText("0 reviews");
    fireEvent.click(screen.getByRole("button", { name: "Incentives" }));
    expect(await screen.findByText(/Synthetic policy failure/)).toBeInTheDocument();
    // A successful sync response carries the policy: the card shows the cap.
    fireEvent.click(await screen.findByRole("button", { name: "Refresh" }));
    // A run answers for the window it started with, so the window waits for it.
    expect(screen.getByRole("combobox", { name: "Time window" })).toBeDisabled();
    expect(await screen.findByText("15 reviews a month")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Time window" })).toBeEnabled();
    // A changed cap in the next sync response replaces the old one.
    syncCap = 10;
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("10 reviews a month")).toBeInTheDocument();
    expect(screen.queryByText("15 reviews a month")).toBeNull();
    incentivesOk = true;
  }, 30000);

  it("Mark Pending Paid sends only the pending ids the button was enabled from, never over-cap rows", async () => {
    const posts = [];
    const payout = (id, patch) => ({
      id, technicianName: "Sample Alpha", source: "google_review", amountCents: 1500, status: "earned",
      earnedAt: "2027-01-10T15:00:00Z", ...patch,
    });
    vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
      const path = String(url);
      if (options.method === "POST") {
        posts.push({ path, body: JSON.parse(options.body || "{}") });
        return response({ success: true, updated: 1, skippedOverCap: 2 });
      }
      if (path.includes("/admin/reviews/incentives/attribution-queue?")) return response({ items: [] });
      if (path.includes("/admin/reviews/incentives?")) {
        return response({
          summary: { confirmedGoogleReviews: 1 },
          payouts: [payout("p-ok"), payout("p-over", { overMonthlyCap: true }), payout("p-paid", { status: "paid" })],
          leaderboard: [],
          policy: { enabled: true, amountCents: 1500, monthlyCapCount: 1 },
        });
      }
      if (path.includes("/admin/reviews")) {
        return response({ reviews: [], locations: [], stats: { totalReviews: 0, avgRating: 0, unresponded: 0, responded: 0 } });
      }
      throw new Error(`Unexpected request: ${path}`);
    }));
    render(<ReviewsPage />);
    await screen.findByText("0 reviews");
    fireEvent.click(screen.getByRole("button", { name: "Incentives" }));
    fireEvent.click(await screen.findByRole("button", { name: /Mark Pending Paid/ }));
    expect(posts).toEqual([]);
    const dialog = await screen.findByRole("dialog", { name: "Mark pending payouts as paid?" });
    expect(dialog).toHaveTextContent("1 pending payout totaling $15");
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm Mark Paid" }));
    await waitFor(() => expect(posts.map((p) => p.path)).toEqual(["/api/admin/reviews/incentives/mark-paid"]));
    expect(posts[0].body).toEqual({ ids: ["p-ok"] });
    expect(await screen.findByText("Marked 1 paid; 2 skipped (over the monthly cap)")).toBeInTheDocument();
  });

  it("Incentives reads in staff words: office name, plain reason, bonuses ranked as bars, no explaining cards", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const path = String(url);
      if (path.includes("/admin/reviews/incentives/attribution-queue?")) {
        return response({ items: [{ id: "q-1", reviewerName: "Fixture Reviewer", reason: "missing_customer", starRating: 5, locationId: "bradenton", reviewCreatedAt: "2027-01-10T15:00:00Z" }] });
      }
      if (path.includes("/admin/reviews/incentives?")) {
        return response({
          summary: { confirmedGoogleReviews: 2, pendingCents: 1500, pendingCount: 1 },
          payouts: [],
          leaderboard: [{ technicianId: "t-1", technicianName: "Sample Alpha", earnedCents: 3000, reviewCount: 2 }],
          policy: { enabled: true, amountCents: 1500, monthlyCapCount: 15 },
        });
      }
      if (path.includes("/admin/reviews")) {
        return response({ reviews: [], locations: [], stats: { totalReviews: 0, avgRating: 0, unresponded: 0, responded: 0 } });
      }
      throw new Error(`Unexpected request: ${path}`);
    }));
    window.history.pushState({}, "", "/admin/reviews?tab=incentives");
    const { container } = render(<ReviewsPage />);
    expect(await screen.findByText("No customer matched")).toBeInTheDocument();
    expect(screen.getByText(/Lakewood Ranch$/)).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/bradenton|missing.customer|Technician Review Incentives|No payout rows|No attributed|Attribution/);
    const board = within(screen.getByText("Leaderboard").closest("figure"));
    expect(board.getByText("Sample Alpha")).toBeInTheDocument();
    expect(board.getByText("$30 · 2 reviews")).toBeInTheDocument();
    expect(screen.getByText("Pending").nextElementSibling).toHaveTextContent("$15");
    expect(screen.getByText("1 unpaid")).toBeInTheDocument();
  });

  it("Post now requires confirmation with exact draft text, blocks double-click, and disables blind Post now without a draft", async () => {
    let resolvePost;
    const posts = [];
    vi.stubGlobal("fetch", vi.fn((url, options = {}) => {
      const path = String(url);
      if (options.method === "POST" && path.includes("/auto-reply/post-now")) {
        posts.push({ path, body: JSON.parse(options.body || "{}") });
        return new Promise((resolve) => {
          resolvePost = () => resolve(response({ success: true }));
        });
      }
      return Promise.resolve(response({
        reviews: [
          {
            id: "rev-drafted",
            reviewerName: "Jordan Visible",
            reviewText: "Great service",
            starRating: 5,
            locationId: "sarasota",
            draftReply: "Thank you Jordan for trusting Waves Pest Control!",
            autoReply: { status: "drafted" },
          },
          {
            id: "rev-blind",
            reviewerName: "Casey Blind",
            reviewText: "Quick visit",
            starRating: 5,
            locationId: "sarasota",
            draftReply: null,
            autoReply: { status: "queued", draft: null },
          },
        ],
        locations: [],
        stats: { totalReviews: 2, avgRating: 5, unresponded: 2, responded: 0 },
      }));
    }));

    render(<ReviewsPage />);
    await screen.findByText("Jordan Visible");

    // Blind queued review with no draft: Post now stays disabled and cannot post.
    const blindCard = document.getElementById("review-rev-blind");
    const blindPostBtn = within(blindCard).getByRole("button", { name: "Post now" });
    expect(blindPostBtn).toBeDisabled();
    fireEvent.click(blindPostBtn);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(posts).toEqual([]);

    // Drafted review: first click opens confirm dialog with exact draft text; no POST yet.
    const draftedCard = document.getElementById("review-rev-drafted");
    fireEvent.click(within(draftedCard).getByRole("button", { name: "Post now" }));
    const dialog = await screen.findByRole("dialog", { name: "Post reply to Google?" });
    expect(dialog).toHaveTextContent("Thank you Jordan for trusting Waves Pest Control!");
    expect(posts).toEqual([]);

    // Confirming fires one POST and disables double-click while in flight.
    const confirmBtn = within(dialog).getByRole("button", { name: "Post to Google" });
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({
      path: "/api/admin/reviews/rev-drafted/auto-reply/post-now",
      body: { expectedDraft: "Thank you Jordan for trusting Waves Pest Control!" },
    });
    resolvePost();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("Mark Pending Paid exposes >50 ledger rows and confirms the full pending count and dollar total", async () => {
    const payouts = Array.from({ length: 55 }, (_, i) => ({
      id: `p-${i + 1}`,
      technicianName: `Tech ${i + 1}`,
      source: "google_review",
      amountCents: 1500,
      status: "earned",
      earnedAt: "2027-01-10T15:00:00Z",
    }));
    const posts = [];
    vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
      const path = String(url);
      if (options.method === "POST" && path.includes("/mark-paid")) {
        posts.push(JSON.parse(options.body || "{}"));
        return response({ success: true, updated: 55 });
      }
      if (path.includes("/admin/reviews/incentives/attribution-queue?")) return response({ items: [] });
      if (path.includes("/admin/reviews/incentives?")) {
        return response({
          summary: { confirmedGoogleReviews: 55 },
          payouts,
          leaderboard: [],
          policy: { enabled: true, amountCents: 0, monthlyCapCount: null },
        });
      }
      return response({ reviews: [], locations: [], stats: { totalReviews: 0, avgRating: 0, unresponded: 0, responded: 0 } });
    }));

    render(<ReviewsPage />);
    await screen.findByText("0 reviews");
    fireEvent.click(screen.getByRole("button", { name: "Incentives" }));

    // $0 amountCents is preserved (not coerced to $5 or $15).
    expect((await screen.findByText("Bonus per review")).nextElementSibling).toHaveTextContent("$0");
    expect(screen.getByText(/Showing 50 of 55 payouts/)).toBeInTheDocument();
    expect(screen.queryByText("Tech 55")).toBeNull();

    // Opening confirmation before expanding still states all 55 pending payouts ($825).
    fireEvent.click(screen.getByRole("button", { name: /Mark Pending Paid/ }));
    const dialog = await screen.findByRole("dialog", { name: "Mark pending payouts as paid?" });
    expect(dialog).toHaveTextContent("55 pending payouts totaling $825");
    expect(dialog).toHaveTextContent("including rows past the first 50");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(posts).toEqual([]);

    // Load lists the rest (row 55), then the notice and its button are gone.
    fireEvent.click(screen.getByRole("button", { name: "Load" }));
    expect(await screen.findByText("Tech 55")).toBeInTheDocument();
    expect(screen.queryByText(/Showing 50 of 55 payouts/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Load" })).toBeNull();
  });

  it("offers no Skip auto or Dismiss while Google has not said whether the reply landed", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response({
      reviews: [
        { id: "rev-unsure", reviewerName: "Casey Unsure", reviewText: "Sample", starRating: 5, locationId: "sarasota",
          autoReply: { status: "parked", reason: "google_uncertain", draft: "Thank you, Casey." } },
        { id: "rev-waiting", reviewerName: "Devon Waiting", reviewText: "Sample", starRating: 5, locationId: "sarasota",
          autoReply: { status: "queued", draft: "Thank you, Devon." } },
      ],
      locations: [],
      stats: { totalReviews: 2, avgRating: 5, unresponded: 2, responded: 0 },
    })));
    render(<ReviewsPage />);
    // The server refuses both until the next sync settles the reply, so neither is offered.
    const unsure = within((await screen.findByText("Casey Unsure")).closest('[id="review-rev-unsure"]'));
    expect(unsure.getByRole("button", { name: "Post now" })).toBeInTheDocument();
    expect(unsure.queryByRole("button", { name: "Skip auto" })).toBeNull();
    expect(unsure.queryByRole("button", { name: "Dismiss" })).toBeNull();
    const waiting = within(screen.getByText("Devon Waiting").closest('[id="review-rev-waiting"]'));
    expect(waiting.getByRole("button", { name: "Skip auto" })).toBeInTheDocument();
    expect(waiting.getByRole("button", { name: "Dismiss" })).toBeInTheDocument();
  });

  it("a removed review with no reply shows its badge and no empty reply block", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response({
      reviews: [
        { id: "rev-gone", reviewerName: "Quinn Removed", reviewText: "Sample", starRating: 5, locationId: "sarasota",
          missingSince: "2026-12-01T15:00:00.000Z" },
      ],
      locations: [],
      stats: { totalReviews: 1, avgRating: 5, unresponded: 0, responded: 0 },
    })));
    window.history.pushState({}, "", "/admin/reviews?tab=removed");
    render(<ReviewsPage />);
    const card = (await screen.findByText("Quinn Removed")).closest('[id="review-rev-gone"]');
    expect(within(card).getByText("Removed from Google")).toBeInTheDocument();
    for (const name of ["Reply", "AI Reply", "Dismiss"]) expect(within(card).queryByRole("button", { name })).toBeNull();
    // Nothing is in the reply block, so its rule line and gap do not draw.
    const replyBlock = card.querySelector(".border-t");
    expect(replyBlock).toBeEmptyDOMElement();
    expect(replyBlock).toHaveClass("empty:hidden");
  });

  it("holds the page still while an AI reply is written and not posted yet", async () => {
    let write;
    vi.stubGlobal("fetch", vi.fn((url) => (String(url).endsWith("/ai-reply") ? new Promise((resolve) => { write = () => resolve(response({ reply: "Thank you, Avery." })); }) : Promise.resolve(response({
      reviews: [{ id: "rev-open", reviewerName: "Avery Waiting", reviewText: "Sample", starRating: 5, locationId: "sarasota" }],
      locations: [],
      stats: { totalReviews: 1, avgRating: 5, unresponded: 1, responded: 0 },
    })))));
    window.history.pushState({}, "", "/admin/reviews");
    const { container } = render(<ReviewsPage />);
    const button = await screen.findByRole("button", { name: "AI Reply" });
    const held = () => container.querySelector("[data-swipe-hold]") !== null;
    expect(held()).toBe(false);
    fireEvent.click(button);
    expect(held()).toBe(true);
    await waitFor(() => expect(write).toBeTruthy());
    write();
    expect(await screen.findByDisplayValue("Thank you, Avery.")).toBeVisible();
    expect(held()).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(held()).toBe(false);
  });

  it("Open leaves out a review Google removed: it is under Removed", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response({
      reviews: [
        { id: "rev-open", reviewerName: "Avery Waiting", reviewText: "Sample", starRating: 5, locationId: "sarasota" },
        { id: "rev-gone", reviewerName: "Quinn Removed", reviewText: "Sample", starRating: 5, locationId: "sarasota",
          missingSince: "2026-12-01T15:00:00.000Z" },
      ],
      locations: [],
      stats: { totalReviews: 1, avgRating: 5, unresponded: 1, responded: 0 },
    })));
    render(<ReviewsPage />);
    expect(await screen.findByText("Avery Waiting")).toBeInTheDocument();
    expect(screen.queryByText("Quinn Removed")).toBeNull();
    expect(screen.getByText("1 review")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Removed" }));
    expect(await screen.findByText("Quinn Removed")).toBeInTheDocument();
    expect(screen.queryByText("Avery Waiting")).toBeNull();
  });

  it("a dismissed review leaves the count of reviews still waiting on a reply", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => (options.method === "POST"
      ? response({ success: true })
      : response({
        reviews: [
          { id: "rev-a", reviewerName: "Riley Open", reviewText: "Sample", starRating: 2, locationId: "sarasota" },
          { id: "rev-b", reviewerName: "Sam Open", reviewText: "Sample", starRating: 5, locationId: "sarasota" },
        ],
        locations: [],
        stats: { totalReviews: 2, avgRating: 3.5, unresponded: 2, responded: 0 },
      }))));
    render(<ReviewsPage />);
    const card = within((await screen.findByText("Riley Open")).closest('[id="review-rev-a"]'));
    const waiting = () => screen.getByText("No reply").nextElementSibling;
    expect(waiting()).toHaveTextContent(/^2$/);
    // Every review total shows when the tab opens: nothing sits behind a closed section.
    expect(screen.getByText("New This Month")).toBeVisible();
    expect(screen.getByText("0 replied")).toBeVisible();
    expect(document.querySelector("details")).toBeNull();
    fireEvent.click(card.getByRole("button", { name: "Dismiss" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Dismiss this review?" })).getByRole("button", { name: "Dismiss Review" }));
    await waitFor(() => expect(screen.queryByText("Riley Open")).toBeNull());
    expect(waiting()).toHaveTextContent(/^1$/);
  });

  it("Dismiss requires confirmation and displays 409 error inline instead of rejecting", async () => {
    const posts = [];
    vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
      const path = String(url);
      if (options.method === "POST" && path.includes("/dismiss")) {
        posts.push(path);
        return response({ error: "Cannot dismiss right now" }, 409);
      }
      return response({
        reviews: [{
          id: "rev-dismiss",
          reviewerName: "Morgan Example",
          reviewText: "Sample review text",
          starRating: 4,
          locationId: "sarasota",
        }],
        locations: [],
        stats: { totalReviews: 1, avgRating: 4, unresponded: 1, responded: 0 },
      });
    }));

    render(<ReviewsPage />);
    await screen.findByText("Morgan Example");

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(posts).toEqual([]);
    const dialog = await screen.findByRole("dialog", { name: "Dismiss this review?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Dismiss Review" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Could not dismiss review: Cannot dismiss right now");
    expect(posts).toEqual(["/api/admin/reviews/rev-dismiss/dismiss"]);
  });

  it("unpins ?review deep-link on filter change, trims search, updates reply stats, handles Copy feedback, and preserves unsaved manual edits across refresh", async () => {
    window.history.pushState({}, "", "/admin/reviews?review=rev-pin");
    let draftVersion = "Initial draft v1";
    const urls = [];
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
      const path = String(url);
      if (options.method === "POST" && path.includes("/reply")) {
        return response({ success: true });
      }
      urls.push(path);
      return response({
        reviews: [{
          id: "rev-pin",
          reviewerName: "Avery Pinned",
          reviewText: "Thorough work",
          starRating: 5,
          locationId: "sarasota",
          draftReply: draftVersion,
          reviewToken: draftVersion,
        }],
        locations: [],
        stats: { totalReviews: 1, avgRating: 5, unresponded: 1, responded: 0 },
      });
    }));

    try {
      render(<ReviewsPage />);
      await screen.findByText("Avery Pinned");
      expect(urls[0]).toContain("review=rev-pin");

      // Type unsaved reply and verify Copy feedback + clipboard error handling.
      const box = screen.getByPlaceholderText("Write your reply...");
      fireEvent.change(box, { target: { value: "My manual draft" } });
      expect(box).toHaveValue("My manual draft");

      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
      expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();

      // Background/search refresh returns a different draftReply & reviewToken: manual edit stays intact!
      draftVersion = "Updated server draft v2";
      const searchInput = screen.getByRole("searchbox", { name: "Search reviews" });
      fireEvent.change(searchInput, { target: { value: "  Avery  " } });
      await waitFor(() => expect(urls.some((u) => u.includes("search=Avery"))).toBe(true));
      // Deep-link pin was cleared when search changed.
      const lastSearchUrl = urls.filter((u) => u.includes("search=Avery")).at(-1);
      expect(lastSearchUrl).not.toContain("review=rev-pin");
      // Trimmed search keeps the review visible and manual reply is preserved!
      expect(screen.getByText("Avery Pinned")).toBeInTheDocument();
      expect(screen.getByPlaceholderText("Write your reply...")).toHaveValue("My manual draft");

      // Clipboard rejection surfaces inline alert cleanly.
      fireEvent.click(screen.getByRole("button", { name: /Cop/ }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Could not copy to clipboard");

      // Submitting reply updates stats: unresponded 1 -> 0, responded 0 -> 1.
      fireEvent.click(screen.getByRole("button", { name: "Reply" }));
      await waitFor(() => expect(screen.getByText("1 replied")).toBeVisible());
    } finally {
      window.history.replaceState({}, "", "/");
    }
  });

  it("preserves seeded expectedReply, expectedDraft, and expectedReview conflict tokens across a refresh while dirty", async () => {
    window.history.pushState({}, "", "/admin/reviews?responded=all");
    let replyVersion = null;
    let draftVersion = "Draft v1";
    let reviewTokenVersion = "review-tok-v1";
    const urls = [];
    const replyBodies = [];

    vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
      const path = String(url);
      if (options.method === "POST" && path.includes("/reply")) {
        replyBodies.push(JSON.parse(options.body));
        return response({ success: true });
      }
      urls.push(path);
      return response({
        reviews: [{
          id: "rev-conflict",
          reviewerName: "Jordan Conflict",
          reviewText: "Original review text",
          starRating: 5,
          locationId: "sarasota",
          reply: replyVersion,
          draftReply: draftVersion,
          reviewToken: reviewTokenVersion,
        }],
        locations: [],
        stats: { totalReviews: 1, avgRating: 5, unresponded: 1, responded: 0 },
      });
    }));

    try {
      render(<ReviewsPage />);
      await screen.findByText("Jordan Conflict");

      const box = screen.getByPlaceholderText("Write your reply...");
      fireEvent.change(box, { target: { value: "Operator manual reply" } });

      // Simulate concurrent server-side reply + review edit arriving on refresh.
      replyVersion = "Concurrent operator reply";
      draftVersion = "Draft v2";
      reviewTokenVersion = "review-tok-v2";
      fireEvent.change(screen.getByRole("searchbox", { name: "Search reviews" }), { target: { value: "Jordan" } });
      await waitFor(() => expect(urls.some((u) => u.includes("search=Jordan"))).toBe(true));

      // Editor keeps the unsaved text AND submits the original seeded conflict tokens.
      expect(screen.getByPlaceholderText("Write your reply...")).toHaveValue("Operator manual reply");
      fireEvent.click(screen.getByRole("button", { name: "Update Reply" }));
      await waitFor(() => expect(replyBodies).toHaveLength(1));
      expect(replyBodies[0]).toMatchObject({
        replyText: "Operator manual reply",
        expectedReply: null,
        expectedDraft: "Draft v1",
        expectedReview: "review-tok-v1",
      });
    } finally {
      window.history.replaceState({}, "", "/");
    }
  });
});

it("keeps the phone search and the open reply queue while clearing the review filters", async () => {
  vi.stubGlobal("innerWidth", 390);
  vi.stubGlobal("fetch", vi.fn(async () => response({ reviews: [], locations: [], stats: { totalReviews: 0 } })));
  render(<ReviewsPage />);
  const search = await screen.findByRole("searchbox", { name: "Search reviews" });
  const toggle = screen.getByRole("button", { name: /^Filters/ });
  // The open queue is a tab, not a filter: nothing to clear yet.
  expect(toggle).toHaveTextContent(/^Filters$/);
  fireEvent.change(search, { target: { value: "Taylor" } });
  fireEvent.click(toggle);
  fireEvent.change(screen.getByRole("combobox", { name: "Rating" }), { target: { value: "5" } });
  expect(toggle).toHaveTextContent("1");
  fireEvent.click(screen.getByRole("button", { name: "Clear" }));
  expect(search).toHaveValue("Taylor");
  expect(screen.getByRole("combobox", { name: "Rating" })).toHaveValue("all");
  expect(screen.getByRole("button", { name: "Open", current: "page" })).toBeInTheDocument();
});

it("Copy on an office shows the link when the browser refuses the copy, and confirms a copy that works", async () => {
  const writeText = vi.fn().mockRejectedValueOnce(new Error("denied")).mockResolvedValueOnce(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  const opened = vi.spyOn(window, "open").mockImplementation(() => null);
  vi.stubGlobal("fetch", vi.fn(async () => response({
    reviews: [],
    locations: [{ id: "venice", name: "Venice", reviewUrl: "https://example.test/venice-review" }],
    stats: {},
  })));
  render(<ReviewsPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Copy" }));
  expect(await screen.findByText("Could not copy. The link for Venice: https://example.test/venice-review")).toBeInTheDocument();
  expect(writeText).toHaveBeenCalledWith("https://example.test/venice-review");
  // It used to open the link in a new tab without a word.
  expect(opened).not.toHaveBeenCalled();
  // A copy that works still says so.
  fireEvent.click(screen.getByRole("button", { name: "OK" }));
  fireEvent.click(screen.getByRole("button", { name: "Copy" }));
  expect(await screen.findByText("Review link for Venice copied to clipboard!")).toBeInTheDocument();
  opened.mockRestore();
});
