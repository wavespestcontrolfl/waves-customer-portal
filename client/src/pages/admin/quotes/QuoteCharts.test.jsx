// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { duration, resultSlides, speedSlides } from "./quote-slides";

vi.mock("../../../utils/admin-fetch", () => ({ adminFetch: vi.fn() }));
import { adminFetch } from "../../../utils/admin-fetch";
import { EstimateResultsChart, LeadSpeedChart } from "./QuoteCharts";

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
    expect(Speed).toMatchObject({ value: "14 min", sub: "typical time to first contact this month" });
    expect(Speed.columns.map((c) => [c.name, c.value, c.text])).toEqual([["November 2026", "1.6 hours", "1.6h"], ["December 2026 so far", "14 min", "14m"]]);
  });

  it("counts the leads nobody reached, which the typical time leaves out", () => {
    const { Reached } = byName(speedSlides(speed));
    expect(Reached).toMatchObject({ value: "55%", sub: "of 20 leads heard from a person within 15 minutes, last 30 days", note: "2 leads left out: the time is unclear" });
    expect(Reached.rows.map((r) => [r.label, r.value])).toEqual([["Within 15 minutes", "11"], ["Later", "6"], ["Not reached", "3"]]);
  });

  it("shows how often each speed books, and says a speed with no leads has none", () => {
    const { Booked } = byName(speedSlides(speed));
    expect(Booked).toMatchObject({ value: "42%", sub: "of leads contacted within 15 minutes booked, last 12 months" });
    expect(Booked.whole).toBe(100);
    expect(Booked.rows.map((r) => r.value)).toEqual(["42% of 50", "30% of 10", "13% of 8", "No leads"]);
  });

  it("never draws a missing month as an instant answer", () => {
    const { Speed } = byName(speedSlides({ ...speed, months: [{ month: "2026-12-01", minutes: null, leads: 0 }] }));
    expect(Speed).toMatchObject({ value: "—", sub: "no first contact recorded this month" });
    expect(Speed.columns[0]).toMatchObject({ value: "—", text: "—" });
  });

  it("words a length of time at each size", () => {
    expect([0, 59, 60, 90, 1440, 4000].map(duration)).toEqual(["0 min", "59 min", "1 hour", "1.5 hours", "1 day", "2.8 days"]);
  });
});

describe("resultSlides", () => {
  it("sets accepted beside expired and declined, by count and by dollars", () => {
    const { Count, Value } = byName(resultSlides(results));
    expect(Count).toMatchObject({ value: "12", sub: "accepted this month, 9 expired, 3 declined" });
    expect(Count.columns[1].bars.map((b) => [b.lane, b.from, b.to])).toEqual([[0, 0, 12], [1, 0, 9], [1, 9, 12]]);
    expect(Count.columns[0]).toMatchObject({ text: "20 / 11", value: "20 accepted", sub: "7 expired, 4 declined" });
    expect(Value).toMatchObject({ value: "$7,200", sub: "accepted this month, counting a year of each plan. $5,700 expired or declined" });
  });

  it("follows the last 30 days' estimates from sent to accepted", () => {
    const { Steps } = byName(resultSlides(results));
    expect(Steps).toMatchObject({ value: "30%", sub: "of the 40 estimates sent in the last 30 days are accepted so far" });
    expect(Steps.rows.map((r) => r.value)).toEqual(["40", "31 (78%)", "12 (30%)"]);
    expect(byName(resultSlides({ ...results, steps: { sent: 0, viewed: 0, accepted: 0 } })).Steps.value).toBe("—");
  });
});

describe("the cards in Quotes", () => {
  it("is one row with its number until opened", async () => {
    adminFetch.mockResolvedValue(speed);
    render(<LeadSpeedChart />);
    const row = await screen.findByRole("button", { name: /Speed to lead.*14 min/ });
    expect(adminFetch).toHaveBeenCalledWith("/admin/leads/analytics/speed");
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    fireEvent.click(row);
    expect(row).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Speed", "Reached", "Booked"]);
  });

  it("says it could not load, and tries again", async () => {
    adminFetch.mockResolvedValueOnce({}).mockResolvedValue(results);
    render(<EstimateResultsChart />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Results could not be loaded.");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: /Results.*12/ })).toBeInTheDocument();
  });
});
