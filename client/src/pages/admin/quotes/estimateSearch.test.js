import { describe, expect, it } from "vitest";
import { estimateListWords, estimateSearchFinds, isTypedAmount, readEstimateSearch, leadInPeriod, leadSearchWords } from "./estimateSearch";

const LISTS = ["call_today", "follow_up_overdue", "going_cold", "pricing_warning", "pricing_risk", "missing_cogs",
  "low_margin", "pick_reason", "awaiting_approval", "drafts", "won", "lost", "archived", "sent_group"];
// 11 PM on December 31 in Florida, already January 1 in UTC.
const NOW = Date.parse("2027-01-01T04:00:00Z");
const row = (createdAt, extra = {}) => ({ name: "Avery Example", createdAt, list: "won", ...extra });
const finds = (e, text) => estimateSearchFinds(e, text, readEstimateSearch(text, NOW), {
  inList: (item, list) => list === "all" || item.list === list,
  matchesText: (item, words) => item.name.toLowerCase().includes(words.toLowerCase()),
});

describe("readEstimateSearch", () => {
  it.each(LISTS)("the words a link or tile types for %s name that list and nothing else", (list) => {
    expect(readEstimateSearch(estimateListWords(list))).toEqual({ list, period: null, sort: null, asks: true, words: "" });
  });

  it("All types nothing", () => {
    expect(estimateListWords("all")).toBe("");
    expect(readEstimateSearch("")).toMatchObject({ list: "all", asks: false, words: "" });
  });

  it.each([
    ["Call today.", "call_today", ""],
    ["today's calls ann", "call_today", "ann"],
    ["draft smith", "drafts", "smith"],
    ["archive", "archived", ""],
    ["no reason", "pick_reason", ""],
    ["awaiting approval", "awaiting_approval", ""],
    ["Follow up overdue", "follow_up_overdue", ""],
    ["Wonder", "all", "wonder"],
  ])("%s", (text, list, words) => expect(readEstimateSearch(text)).toMatchObject({ list, words }));

  it.each([["oldest", "oldest"], ["won highest first", "amount-desc"], ["lowest", "amount-asc"], ["newest", "newest"]])(
    "%s sets the order", (text, sort) => expect(readEstimateSearch(text)).toMatchObject({ sort, words: "" }));
});

it("takes Call today and a period together", () => {
  expect(readEstimateSearch("call today last month ann", new Date("2026-12-31T18:00:00Z"))).toMatchObject({
    list: "call_today", period: { from: "2026-11-01", to: "2026-11-30" }, words: "ann",
  });
  expect(readEstimateSearch("call today").period).toBeNull();
});

it.each([
  ["840", true], ["$840", true], ["1,284", true], ["1284.50", true], ["1284.25", false], ["84", false],
  ["840 Main", false], ["$", false], ["0", false],
])("the amount %s: %s", (text, found) => expect(isTypedAmount([840, 1284.5, null, 0], text)).toBe(found));

describe("estimateSearchFinds", () => {
  it.each([
    ["today", "2026-12-31T06:00:00Z", true], ["today", "2026-12-31T04:00:00Z", false],
    ["yesterday", "2026-12-31T04:00:00Z", true], ["yesterday", "2026-12-31T06:00:00Z", false],
    ["this week", "2026-12-28T06:00:00Z", true], ["week", "2026-12-28T06:00:00Z", true], ["this week", "2026-12-20T04:00:00Z", false],
    ["last week", "2026-12-27T04:00:00Z", true], ["last week", "2026-12-20T04:00:00Z", false],
    ["this month", "2026-12-02T12:00:00Z", true], ["this month", "2026-11-30T12:00:00Z", false],
    ["last month", "2026-11-30T12:00:00Z", true], ["last month", "2026-12-02T12:00:00Z", false],
    ["last 30 days", "2026-12-05T12:00:00Z", true], ["30 days", "2026-11-20T12:00:00Z", false],
    ["dec 5", "2026-12-05T12:00:00Z", true], ["since 12/5", "2026-12-04T12:00:00Z", false], ["in november", "2026-11-30T12:00:00Z", true],
    ["today", null, false],
  ])("%s with a quote from %s: %s, by the Florida day", (text, createdAt, found) => expect(finds(row(createdAt), text)).toBe(found));

  it("takes a list, a period and a name together", () => {
    const e = row("2026-12-20T12:00:00Z");
    expect(finds(e, "won this month avery")).toBe(true);
    expect(finds(e, "won this month jordan")).toBe(false);
    expect(finds(e, "lost this month avery")).toBe(false);
    expect(finds(e, "won last month avery")).toBe(false);
  });

  it("still finds a name or street that holds a list's word", () => {
    expect(finds(row("2026-12-20T12:00:00Z", { name: "9 Lost Creek Drive" }), "lost creek")).toBe(true);
    expect(finds(row("2026-12-20T12:00:00Z", { name: "9 Lost Creek Drive" }), "lost cove")).toBe(false);
  });

  it("an archived quote shows only in the lists that hold it", () => {
    const e = row("2026-12-20T12:00:00Z", { archivedAt: "2026-12-21T12:00:00Z", list: "archived" });
    expect(finds(e, "avery")).toBe(false);
    expect(finds(e, "avery this month")).toBe(false);
    expect(finds(e, "archived avery")).toBe(true);
  });

  it("leaves the leads' search its names only", () => {
    expect(["Oldest", "Ann this month", "last week ANN newest first", "call today", "9415550123"].map(leadSearchWords)).toEqual(["", "Ann", "ANN", "call today", "9415550123"]);
  });

  it("finds a lead by when it came in, and always by its own name", () => {
    const now = Date.parse("2026-12-20T17:00:00Z");
    const week = { first_name: "Ann", last_name: "Week", first_contact_at: "2026-11-01T17:00:00Z" };
    const finds = (lead, text) => leadInPeriod(lead, readEstimateSearch(text, now), text);
    expect([finds(week, "ann week"), finds(week, "bea week"), finds({ first_contact_at: "2026-12-19T17:00:00Z" }, "yesterday"), finds(week, "ann")]).toEqual([true, false, true, true]);
  });
});
