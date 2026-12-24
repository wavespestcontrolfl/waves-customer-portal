// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installPortalVersionWatch } from "../../../lib/portalVersion";
import { duration, estimateSlides, leadSlides, resultSlides, speedSlides } from "./quote-slides";

vi.mock("../../../utils/admin-fetch", () => ({ adminFetch: vi.fn() }));
import { adminFetch } from "../../../utils/admin-fetch";
import { EstimateCharts, LeadCharts } from "./QuoteCharts";

afterEach(() => { cleanup(); vi.clearAllMocks(); });
const byName = (slides) => Object.fromEntries(slides.map((slide) => [slide.name, slide]));
const speed = {
  months: [{ month: "2026-11-01", minutes: 95, leads: 40 }, { month: "2026-12-01", minutes: 14, leads: 22 }],
  reach: { cohort: 20, reachedWithin: 11, reachedLater: 6, neverReached: 3, notJudged: 2, withinMinutes: 15 }, recentDays: 30,
  booked: [{ key: "min15", leads: 50, won: 21 }, { key: "hour", leads: 10, won: 3 }, { key: "day", leads: 8, won: 1 }, { key: "later", leads: 0, won: 0 }],
};
const month = (name, a, e, d) => ({ month: name, accepted: { count: a, value: a * 600 }, expired: { count: e, value: e * 500 }, declined: { count: d, value: d * 400 } });
const results = { months: [month("2026-11-01", 20, 7, 4), month("2026-12-01", 12, 9, 3)], recentDays: 30, steps: { sent: 40, viewed: 31, accepted: 12 } };

describe("speedSlides", () => {
  it("leads with this month's typical time, by month", () => {
    const { Speed } = byName(speedSlides(speed));
    expect(Speed).toMatchObject({ say: "14 min to first contact", sub: "Typical time to first contact by month" });
    expect(Speed).toMatchObject({ unfinished: true, note: "Dots: this month so far" });
    expect(Speed.line.map((c) => [c.name, c.value, c.text])).toEqual([["November 2026", "1.6 hours", "1.6h"], ["December 2026 so far", "14 min", "14m"]]);
  });

  it("counts the leads nobody reached, which the typical time leaves out", () => {
    const { Reached } = byName(speedSlides(speed));
    expect(Reached).toMatchObject({ say: "55% reached within 15 minutes", sub: "20 leads by how soon a person reached them, last 30 days", note: "2 leads left out: the time is unclear" });
    expect(Reached.rows.map((r) => [r.label, r.value])).toEqual([["Within 15 minutes", "11"], ["Later", "6"], ["Not reached", "3"]]);
  });

  it("shows how often each speed books, and says a speed with no leads has none", () => {
    const { Booked } = byName(speedSlides(speed));
    expect(Booked).toMatchObject({ say: "42% book when contacted fast" });
    expect(Booked.whole).toBe(100);
    expect(Booked.rows.map((r) => r.value)).toEqual(["42% of 50", "30% of 10", "13% of 8", "No leads"]);
  });

  it("never draws a missing month as an instant answer", () => {
    const { Speed } = byName(speedSlides({ ...speed, months: [{ month: "2026-12-01", minutes: null, leads: 0 }] }));
    expect(Speed.say).toBe("No first contact yet this month");
    expect(Speed.line).toEqual([]);
    const { Speed: gap } = byName(speedSlides({ ...speed, months: [...speed.months, { month: "2027-01-01", minutes: null, leads: 0 }] }));
    expect(gap.line.map((c) => c.name)).toEqual(["November 2026", "December 2026"]);
    expect(gap).toMatchObject({ unfinished: false, note: false });
  });

  it("words a length of time at each size", () => {
    expect([0, 59, 60, 90, 1440, 4000].map(duration)).toEqual(["0 min", "59 min", "1 hour", "1.5 hours", "1 day", "2.8 days"]);
  });
});

describe("resultSlides", () => {
  it("draws accepted against expired and declined together, by count and by dollars", () => {
    const { Count, Value } = byName(resultSlides(results));
    expect(Count).toMatchObject({ say: "12 accepted, 12 lost this month" });
    expect(Count.line.map((p) => [p.amount, p.bad])).toEqual([[20, 11], [12, 12]]);
    expect(Count.unfinished).toBe(true);
    expect(Count.line[0]).toMatchObject({ text: "20", value: "20 accepted", sub: "7 expired, 4 declined" });
    expect(Value).toMatchObject({ say: "$7,200 accepted this month", sub: "Estimate value by month, counting a year of each plan" });
  });

  it("follows the last 30 days' estimates from sent to accepted", () => {
    const { Steps } = byName(resultSlides(results));
    expect(Steps).toMatchObject({ say: "30% accepted so far", sub: "40 estimates sent in the last 30 days" });
    expect(Steps.rows.map((r) => r.value)).toEqual(["40", "31 (78%)", "12 (30%)"]);
    expect(byName(resultSlides({ ...results, steps: { sent: 0, viewed: 0, accepted: 0 } })).Steps.say).toBe("No estimates sent yet");
  });
});

const lost = { reasons: [{ reason: "no_response", count: "6" }, { reason: "price", count: "3" }, { reason: null, count: "1" }] };
const paths = { windowDays: 90, bookedDays: 14, rows: [
  { path: "form", label: "Quote request", people: 80, booked: 20 }, { path: "wizard", label: "Quote wizard", people: 50, booked: 20 }, { path: "both", label: "Quote request + wizard", people: 4, booked: 3, small: true },
] };
const slices = { days: 90,
  byDisposition: [{ code: "expired_viewed", label: "Expired — opened, no decision", group: "lost", count: 5 }, { code: "expired_unsent", label: "Never sent", group: "dead", count: 9 }, { code: "price", label: "Price", group: "lost", count: 3 }],
  byServiceLine: [{ key: "pest", label: "Pest control", total: 40, winRatePct: 62.5 }, { key: "rodent", label: "Rodent", total: 2, winRatePct: 100 }] };
const consultations = { booked: 10, showed: 8, won: 4, warm: 1, cold: 2, no_show: 1 };

describe("leadSlides", () => {
  const slides = byName(leadSlides({ speed: { value: speed }, lost: { value: lost }, paths: { value: paths } }));
  it("ranks why leads were lost, and names a lead with no reason as such", () => {
    expect(slides.Lost).toMatchObject({ say: "Top reason: No response", sub: "10 lost leads by reason, this year" });
    expect(slides.Lost.rows.map((r) => [r.label, r.value])).toEqual([["No response", "6 (60%)"], ["Price too high", "3 (30%)"], ["No reason given", "1 (10%)"]]);
    expect(byName(leadSlides({ lost: { value: { reasons: [{ reason: null, count: 4 }] } } })).Lost.say).toBe("Most have no reason given");
    expect(byName(leadSlides({ lost: { value: { reasons: [{ reason: "moved_away", count: 1 }] } } })).Lost.rows[0].label).toBe("moved away");
  });

  it("sets the wizard beside the request form, and never lets a few people win", () => {
    expect(slides.Website.say).toBe("Quote wizard: 40% book");
    expect(slides.Website.rows.map((r) => r.value)).toEqual(["25% of 80", "40% of 50", "3 of 4"]);
  });

  it("says requests too new to judge are new, not that there were none", () => {
    const website = (stillOpen) => byName(leadSlides({ paths: { value: { ...paths, rows: [{ path: "form", label: "Quote request", people: 0, booked: 0, stillOpen }] } } })).Website;
    expect(website(1)).toMatchObject({ say: "Too soon to tell", note: "1 newer request not counted yet" });
    expect(website(0).say).toBe("No website requests yet");
  });

  it("blanks only the slide whose feed failed", () => {
    const part = byName(leadSlides({ speed: { value: speed }, lost: { error: new Error("down") }, paths: { value: paths } }));
    expect(part.Lost).toMatchObject({ state: "unavailable" });
    expect(part.Speed.line).toHaveLength(2);
  });
});

describe("estimateSlides", () => {
  const ago = (hours) => new Date(Date.now() - hours * 3600000).toISOString();
  const estimates = [
    { id: 1, status: "viewed", monthlyTotal: 60, viewedAt: ago(72), lastViewedAt: ago(72) },
    { id: 2, status: "sent", monthlyTotal: 40, sentAt: ago(100), pricingRisk: { hasRisk: true } },
    { id: 3, status: "sent", monthlyTotal: 500, sentAt: ago(100), undeliveredSelfServe: true },
    { id: 4, status: "accepted", monthlyTotal: 90 },
    { id: 5, status: "sent", monthlyTotal: 70, sentAt: ago(900), archivedAt: ago(10) },
  ];
  const onList = vi.fn();
  const slides = byName(estimateSlides({ results: { value: results }, slices: { value: slices }, consultations: { value: consultations } }, { estimates, onList }));

  it("counts what is open and what needs someone, and a row opens its list", () => {
    expect(slides.Open.say).toBe("2 open, $100 a month");
    expect(slides.Open.rows.map((r) => [r.label, r.value])).toEqual([["Call today", "0"], ["Follow-up overdue", "1"], ["Going cold", "1"], ["Pricing risk", "1"], ["Needs reason", "0"]]);
    slides.Open.rows[2].onPick();
    expect(onList).toHaveBeenCalledWith("going_cold");
  });

  it("leaves estimates that were never winnable out of why they were lost", () => {
    expect(slides.Lost).toMatchObject({ say: "Top reason: Opened, no decision", sub: "8 lost estimates by reason, last 90 days" });
  });

  it("names the best service only when enough were decided", () => {
    expect(slides.Services.say).toBe("Pest control wins 63%");
    expect(slides.Services.rows.map((r) => r.value)).toEqual(["63% of 40", "100% of 2"]);
  });

  it("follows assessment visits to a win", () => {
    expect(slides.Visits.say).toBe("50% of assessment visits win");
    expect(slides.Visits.rows.map((r) => r.value)).toEqual(["10", "8", "4", "3", "1"]);
  });

  it("never shows a list that could not be read as zero", () => {
    const { Open } = byName(estimateSlides({}, { estimates: [], error: new Error("down") }));
    expect(Open).toMatchObject({ state: "unavailable" });
    expect(Open.rows).toBeUndefined();
    expect(byName(estimateSlides({}, { estimates: [], loading: true })).Open).toMatchObject({ state: "loading" });
  });
});

const answer = (feeds) => adminFetch.mockImplementation(async (path) => feeds[path.split("?")[0]]);
const ESTIMATE_FEEDS = { "/admin/estimates/results": results, "/admin/estimates/win-loss-slices": slices, "/admin/consultations/stats": consultations };

describe("the cards in Quotes", () => {
  it("shows its charts without a click", async () => {
    answer({ "/admin/leads/analytics/speed": speed, "/admin/leads/analytics/lost": lost, "/admin/leads/analytics/quote-paths": paths });
    render(<LeadCharts />);
    expect(await screen.findByText("14 min to first contact")).toBeInTheDocument();
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Speed", "Reached", "Booked", "Lost", "Website"]);
  });

  it("says it could not load, and tries again", async () => {
    answer({ ...ESTIMATE_FEEDS, "/admin/estimates/results": {} });
    render(<EstimateCharts estimates={[]} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Results could not be loaded.");
    answer(ESTIMATE_FEEDS);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("12 accepted, 12 lost this month")).toBeInTheDocument();
  });

  it("reads the reports again once a save is through, and keeps the last answer of one that fails", async () => {
    let finishSave;
    const page = { fetch: () => new Promise((resolve) => { finishSave = resolve; }) };
    const uninstall = installPortalVersionWatch({ target: page });
    answer(ESTIMATE_FEEDS);
    render(<EstimateCharts estimates={[]} />);
    await screen.findByText("12 accepted, 12 lost this month");
    answer({ ...ESTIMATE_FEEDS, "/admin/estimates/results": {}, "/admin/consultations/stats": { ...consultations, won: 5 } });
    const save = page.fetch("/api/admin/leads/lead-1/lost", { method: "POST" });
    await new Promise((resolve) => { setTimeout(resolve, 700); });
    expect(adminFetch).toHaveBeenCalledTimes(3); // the save is still on its way
    finishSave({});
    await save;
    await waitFor(() => expect(adminFetch).toHaveBeenCalledTimes(6), { timeout: 2000 });
    expect(await screen.findByText("63% of assessment visits win")).toBeInTheDocument();
    expect(screen.getByText("12 accepted, 12 lost this month")).toBeInTheDocument();
    uninstall();
  });

  it("opens the list a row counts", async () => {
    answer(ESTIMATE_FEEDS);
    const onList = vi.fn();
    render(<EstimateCharts estimates={[]} onList={onList} />);
    fireEvent.click((await screen.findByText("Pricing risk")).closest("button"));
    expect(onList).toHaveBeenCalledWith("pricing_risk");
  });
});
