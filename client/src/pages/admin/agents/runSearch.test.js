import { describe, expect, it } from "vitest";
import { readRunSearch, runMatches } from "./runSearch";

const STATUSES = ["running", "awaiting_review", "blocked", "failed", "completed", "skipped"];

describe("readRunSearch", () => {
  it.each([
    ["", 24, "Last 24 hours", [], []],
    ["failed 7 days", 168, "Last 7 days", ["failed", "blocked"], []],
    ["last 3 days", 72, "Last 3 days", [], []],
    ["last 24 hours", 24, "Last 24 hours", [], []],
    ["90 days", 336, "Last 14 days", [], []],
    ["past month", 336, "Last 14 days", [], []],
    ["999 hours", 336, "Last 336 hours", [], []],
    ["blog today", 25, "Today", [], ["blog"]],
    ["blocked yesterday", 49, "Yesterday", ["blocked"], []],
    ["waiting for me", 24, "Last 24 hours", ["awaiting_review"], []],
    ["needs attention", 24, "Last 24 hours", ["failed", "blocked", "awaiting_review"], []],
    ["google reviews", 24, "Last 24 hours", [], ["google", "reviews"]],
  ])("reads %j", (text, hours, label, statuses, words) => {
    expect(readRunSearch(text)).toMatchObject({ hours, label, statuses, words });
  });

  // The Status buttons this search replaced: each one's label finds exactly the runs it did.
  it.each([
    ["Running", ["running"]], ["Awaiting review", ["awaiting_review"]], ["Blocked", ["blocked"]],
    ["Failed", ["failed", "blocked"]], ["Completed", ["completed"]], ["Skipped", ["skipped"]],
  ])("typing %s finds that status", (label, found) => {
    const ask = readRunSearch(label);
    expect(STATUSES.filter((status) => runMatches({ title: "x", status }, ask)).sort()).toEqual([...found].sort());
  });

  it("keeps the period while the word days is being typed", () => {
    for (const text of ["7 d", "7 da", "7 day", "7 days"]) expect(readRunSearch(text).hours).toBe(168);
  });
});

describe("runMatches by day", () => {
  const now = new Date("2026-12-24T15:00:00Z"); // 10 AM ET
  const at = (startedAt, eventAt) => ({ title: "x", status: "completed", startedAt, eventAt });

  it("today and yesterday are ET days, not 24 hours", () => {
    const late = at("2026-12-24T03:00:00Z"); // 10 PM ET on the 23rd
    expect(runMatches(late, readRunSearch("today"), now)).toBe(false);
    expect(runMatches(late, readRunSearch("yesterday"), now)).toBe(true);
    expect(runMatches(at("2026-12-24T06:00:00Z"), readRunSearch("today"), now)).toBe(true);
    expect(runMatches(at("2026-12-22T15:00:00Z", "2026-12-24T14:00:00Z"), readRunSearch("today"), now)).toBe(true);
  });

  it("yesterday holds on the night the clocks change", () => {
    expect(runMatches(at("2026-11-01T17:00:00Z"), readRunSearch("yesterday"), new Date("2026-11-02T04:30:00Z"))).toBe(false); // still the 1st ET
    expect(runMatches(at("2026-11-01T17:00:00Z"), readRunSearch("yesterday"), new Date("2026-11-02T05:30:00Z"))).toBe(true);
  });

  it("reads far enough back for the whole of a 25 hour day", () => {
    const start = new Date("2026-11-01T04:10:00Z"); // 12:10 AM ET on the day the clocks go back
    for (const [text, now] of [["today", "2026-11-02T04:55:00Z"], ["yesterday", "2026-11-03T04:55:00Z"]]) {
      const ask = readRunSearch(text);
      expect(runMatches(at(start.toISOString()), ask, new Date(now))).toBe(true);
      expect(new Date(now) - ask.hours * 3_600_000).toBeLessThanOrEqual(start.getTime());
    }
  });
});
