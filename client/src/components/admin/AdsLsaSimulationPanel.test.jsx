// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AdsLsaSimulationPanel from "./AdsLsaSimulationPanel";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";

beforeEach(_resetAdminReadCacheForTests);

const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const band = (low, high) => ({ low, mid: low, high });
const bands = (calls, spend, missed, customers) => ({ calls: band(...calls), spend: band(...spend), missed: band(...missed), customers: band(...customers) });
const call = (date, hour, minute, answered, won = false) => ({ date, hour, minute, answered, won });

const practice = {
  today: "2026-12-22", doneDays: 0, rangeDays: 14,
  plan: { start: "2026-12-28", end: "2027-01-31", days: 14, weekBudget: 300.02, openWeekBudget: 1000, price: { pest: 60, lawn: 40 } },
  matt: { places: 44, weeks: [{ week: "2027-01-18", booked: 22, open: 22, rideAlong: true }, { week: "2027-02-01", booked: 50, open: 0, rideAlong: false }] },
  ad: {
    kind: "practice",
    days: [{ date: "2026-12-20", darkAt: null, spend: 0 }, { date: "2026-12-21", darkAt: { hour: 13, minute: 0 }, spend: 60 }, { date: "2026-12-22", darkAt: { hour: 10, minute: 0 }, spend: 60 }],
    calls: [call("2026-12-21", 13, 0, false), call("2026-12-22", 10, 0, true, true)],
    totals: { calls: 1, spend: 60, missed: 1, customers: 0, firstSales: 0 },
    open: { calls: [call("2026-12-21", 16, 0, true, true)], totals: { calls: 2, spend: 120, missed: 1, customers: 1, firstSales: 90 } },
  },
  expected: { enough: bands([6, 11], [360, 640], [2, 7], [1, 4]), open: bands([7, 19], [420, 1100], [3, 9], [1, 5]), few: bands([0, 3], [0, 180], [0, 2], [0, 0]) },
  text: {
    today: "Today, Dec 22: 10:00 AM answered, became a customer ($60); then the ad was off until morning",
    days: ["Sun Dec 20: no paid call", "Mon Dec 21: 1:00 PM missed ($60)", "Tue Dec 22: 10:00 AM answered"],
    sum: "Practice, Dec 20 to Dec 21: 1 paid call, $60, 1 missed, 0 new customers", warnings: [],
    open: "Without the $300 limit, up to $1,000 a week: 2 paid calls, $120, 1 missed, 1 new customer",
    limit: null, matt: ["Week of Jan 18 (ride-along): 22 of 44 places booked, 22 open", "Week of Feb 1: 50 of 44 places booked, 0 open"],
  },
};
const real = {
  ...practice, today: "2026-12-30", doneDays: 2, rangeDays: 2,
  ad: {
    kind: "real", costUntil: "2026-12-29", days: [{ date: "2026-12-28", spend: 60 }, { date: "2026-12-29", spend: 60 }, { date: "2026-12-30", spend: null }],
    calls: [call("2026-12-28", 9, 0, true), call("2026-12-29", 15, 0, null)], totals: { calls: 2, spend: 120, missed: 0, customers: 0, firstSales: 0 },
  },
  expected: { enough: practice.expected.enough, few: practice.expected.few },
  text: { ...practice.text, today: "Today, Dec 30: no paid call yet", sum: "Real ad, Dec 28 to Dec 29: 2 paid calls, $120, 0 missed, 0 new customers", open: null },
};
const pool = { sharedPool: true, openStops: 49, stopThreshold: 4, runThreshold: 12 };

let answer;
beforeEach(() => {
  answer = () => json(practice);
  vi.stubGlobal("localStorage", { getItem: () => "fixture-token" });
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    if (url !== "/api/admin/ads/lsa-simulation") throw new Error(`Unexpected request: ${url}`);
    return answer();
  }));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("AdsLsaSimulationPanel", () => {
  it("opens again on its last numbers with their time, and stays gone once the server ended it", async () => {
    render(<AdsLsaSimulationPanel pool={pool} />);
    const readAt = (await screen.findByText(/^Read at /)).textContent;
    cleanup();
    let send;
    answer = () => new Promise((resolve) => { send = () => resolve(json(null)); });
    render(<AdsLsaSimulationPanel pool={pool} />);
    expect(screen.getByText(/^Read at /)).toHaveTextContent(readAt);
    await act(async () => send());
    expect(screen.queryByTestId("lsa-simulation")).not.toBeInTheDocument();
    cleanup();
    render(<AdsLsaSimulationPanel pool={pool} />);
    expect(screen.queryByText("Loading the LSA simulation...")).not.toBeInTheDocument();
  });

  it("shows the practice ad: today, each day with its calls, the totals and what 14 days may give", async () => {
    render(<AdsLsaSimulationPanel pool={pool} />);
    const panel = await screen.findByTestId("lsa-simulation");
    expect(within(panel).getByText("Practice money")).toBeInTheDocument();
    expect(within(panel).getByText(/^Today, Dec 22: 10:00 AM answered, became a customer/)).toBeInTheDocument();
    expect(within(panel).getByText(`${practice.text.sum}.`)).toBeInTheDocument();
    const monday = within(panel).getByRole("img", { name: "Mon Dec 21: 1:00 PM missed ($60)" });
    expect(monday.querySelector(".waves-progress-fill").style.width).toBe("50%"); // off at 1 PM, half of 7 AM to 7 PM
    expect(within(panel).getByText("ad on, 7 AM to 7 PM")).toBeInTheDocument();
    expect(within(panel).getByText(/^Read at .*\. A new call shows a few minutes after it ends\.$/)).toBeInTheDocument();
    expect(monday.querySelector("[data-mark]").dataset.mark).toBe("missed");
    expect(within(panel).getByRole("img", { name: "Tue Dec 22: 10:00 AM answered" }).querySelector("[data-mark]").dataset.mark).toBe("customer");
    expect(within(panel).getByRole("row", { name: "After 14 days $300 a week $1,000 a week $60 is too low" })).toBeInTheDocument();
    expect(within(panel).getByRole("row", { name: "Paid calls 6 to 11 7 to 19 0 to 3" })).toBeInTheDocument();
    expect(within(panel).getByRole("row", { name: "Customers 1 to 4 1 to 5 0" })).toBeInTheDocument();
  });

  it("shows what the $300 limit lost: the call that came while the ad was off, and the totals without it", async () => {
    render(<AdsLsaSimulationPanel pool={pool} />);
    const panel = await screen.findByTestId("lsa-simulation");
    const monday = within(panel).getByRole("img", { name: "Mon Dec 21: 1:00 PM missed ($60)" });
    expect([...monday.querySelectorAll("[data-mark]")].map((m) => [m.dataset.mark, m.style.left])).toEqual([["missed", "50%"], ["lost", "75%"]]);
    expect(within(panel).getByText("came while the ad was off")).toBeInTheDocument();
    expect(within(panel).getByText(`${practice.text.open}.`)).toBeInTheDocument();
  });

  it("shows Matt's open places by week, and a week with more stops than places as full", async () => {
    render(<AdsLsaSimulationPanel pool={pool} />);
    const panel = await screen.findByTestId("lsa-simulation");
    const weeks = practice.text.matt.map((name) => within(panel).getByRole("img", { name }));
    expect(weeks.map((w) => [w.querySelector(".waves-progress-fill").style.width, w.lastElementChild.textContent])).toEqual([["50%", "22 open"], ["100%", "0 open"]]);
    expect(within(panel).getByText(/Jan 18 to 29 is the ride-along: two people, one truck\./)).toBeInTheDocument();
  });

  it("from Jan 18 it names the limit that Google has; after the run the comparison and the ride-along are gone", async () => {
    answer = () => json({ ...real, expected: null, matt: { places: 44, weeks: practice.matt.weeks.slice(1) }, text: { ...real.text, limit: "The LSA limit is now $1,000 a week", matt: practice.text.matt.slice(1) } });
    render(<AdsLsaSimulationPanel pool={pool} />);
    expect(await screen.findByText("The LSA limit is now $1,000 a week.")).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.queryByText(/ride-along/)).not.toBeInTheDocument();
  });

  it("from Dec 28 it shows the real ad, never guesses when that ad was off, and marks a call without a phone match", async () => {
    answer = () => json(real);
    render(<AdsLsaSimulationPanel pool={pool} />);
    const panel = await screen.findByTestId("lsa-simulation");
    expect(within(panel).getByText("By now")).toBeInTheDocument();
    expect(within(panel).getByRole("row", { name: "By now $60 is enough $60 is too low Real ad" })).toBeInTheDocument();
    expect(within(panel).getByRole("row", { name: "Ad spend $360 to $640 $0 to $180 $120" })).toBeInTheDocument();
    expect(within(panel).getByRole("img", { name: "Mon Dec 21: 1:00 PM missed ($60)" }).querySelector(".waves-progress-fill")).toBeNull();
    expect(within(panel).queryByText("came while the ad was off")).not.toBeInTheDocument();
    expect(within(panel).queryByText("ad on, 7 AM to 7 PM")).not.toBeInTheDocument();
    expect(within(panel).getByText("not matched yet")).toBeInTheDocument();
    expect(within(panel).getByText(/^Read at .*\. Google's calls come in once an hour\.$/)).toBeInTheDocument();
  });

  it("a cost that Google has not sent yet is not shown as $0", async () => {
    answer = () => json({ ...real, ad: { ...real.ad, costUntil: null, totals: { ...real.ad.totals, spend: 0 } } });
    render(<AdsLsaSimulationPanel pool={pool} />);
    expect(await screen.findByRole("row", { name: "Ad spend $360 to $640 $0 to $180 not in yet" })).toBeInTheDocument();
  });

  it.each([[4, "turn the ad off"], [8, "change nothing"], [12, "keep the ad on"]])("with %i open stops Route Fill would %s", async (openStops, act_) => {
    render(<AdsLsaSimulationPanel pool={{ ...pool, openStops }} />);
    expect(await screen.findByText(`Route: ${openStops} open stops in the next 14 days. If Route Fill ran LSA, it would ${act_}.`)).toBeInTheDocument();
  });

  it("shows a warning when the ad no longer runs as planned", async () => {
    answer = () => json({ ...practice, text: { ...practice.text, warnings: ["Google's budget is now $500 a week"] } });
    render(<AdsLsaSimulationPanel pool={pool} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Google's budget is now $500 a week.");
  });

  it("is gone when the server sends null", async () => {
    answer = () => json(null);
    const { container } = render(<AdsLsaSimulationPanel pool={pool} />);
    await vi.waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it("says when it did not load, and tries again", async () => {
    answer = () => json({ error: "down" }, 500);
    render(<AdsLsaSimulationPanel pool={pool} />);
    expect(await screen.findByText(/The LSA simulation did not load: down/)).toBeInTheDocument();
    answer = () => json(practice);
    fireEvent.click(screen.getByRole("button"));
    expect(await screen.findByTestId("lsa-simulation")).toBeInTheDocument();
  });

  it("reads again every 5 minutes, and a failed refresh keeps the last good numbers", async () => {
    vi.useFakeTimers();
    render(<AdsLsaSimulationPanel pool={pool} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    answer = () => json({ error: "down" }, 500);
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60 * 1000); });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Practice money")).toBeInTheDocument();
    answer = () => json(real);
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60 * 1000); });
    expect(screen.getByText("Real ad", { selector: ".ui-tag" })).toBeInTheDocument();
  });
});
