import { describe, expect, it } from "vitest";
import { aiSources, categoryLabel, rankingRows, rankingTotals, searchRows } from "./seoRankings";

const kw = (keyword, movement, extra = {}) => ({
  id: keyword, keyword, primary_city: "Bradenton", service_category: "pest_control", movement,
  currentPosition: null, previousPosition: null, mapPackPosition: null, delta: null, ...extra,
});

describe("rankingRows", () => {
  const rows = rankingRows([
    kw("never checked", "unchecked", { currentPosition: undefined }),
    kw("off page one", "unranked"),
    kw("map pack only", "unranked", { mapPackPosition: 2 }),
    kw("steady at five", "stable", { currentPosition: 5, previousPosition: 5, delta: 0 }),
    kw("one check at two", "single", { currentPosition: 2 }),
    kw("up three", "improving", { currentPosition: 4, previousPosition: 7, delta: 3 }),
    kw("up seven", "improving", { currentPosition: 3, previousPosition: 10, delta: 7 }),
    kw("entered at eight", "new", { currentPosition: 8 }),
    kw("down two", "declining", { currentPosition: 6, previousPosition: 4, delta: -2 }),
    kw("down six", "declining", { currentPosition: 9, previousPosition: 3, delta: -6 }),
    kw("left from nine", "lost", { previousPosition: 9 }),
    kw("left from two", "lost", { previousPosition: 2 }),
  ]);
  const byKeyword = Object.fromEntries(rows.map((row) => [row.keyword, row]));

  it("leads with what was lost, then drops, entries and gains, biggest first, then by standing", () => {
    expect(rows.map((row) => row.keyword)).toEqual([
      "left from two", "left from nine",
      "down six", "down two",
      "entered at eight",
      "up seven", "up three",
      "one check at two", "steady at five",
      "map pack only",
      "off page one",
      "never checked",
    ]);
  });

  it("says where the keyword stands and what changed, in words", () => {
    expect(byKeyword["left from nine"]).toMatchObject({ standing: "Not on page one", change: "Was #9", tone: "text-alert-fg" });
    expect(byKeyword["down six"]).toMatchObject({ standing: "#9", change: "Down 6", tone: "text-alert-fg" });
    expect(byKeyword["entered at eight"]).toMatchObject({ standing: "#8", change: "New", tone: "text-green-700" });
    expect(byKeyword["up seven"]).toMatchObject({ standing: "#3", change: "Up 7", tone: "text-green-700" });
    expect(byKeyword["never checked"]).toMatchObject({ standing: "Not checked", position: null });
    expect(byKeyword["map pack only"]).toMatchObject({ standing: "Not on page one", mapPack: 2 });
  });

  it("gives a keyword that did not move no change line", () => {
    for (const keyword of ["steady at five", "one check at two", "off page one", "never checked"]) {
      expect(byKeyword[keyword].change).toBeUndefined();
    }
  });

  it("names the town only when the keyword does not", () => {
    const [named, unnamed] = rankingRows([
      kw("pest control Bradenton", "single", { currentPosition: 1 }),
      kw("ants near me", "single", { currentPosition: 2 }),
    ]);
    expect(named.city).toBe("");
    expect(unnamed.city).toBe("Bradenton");
  });

  it("returns no rows for a missing list", () => {
    expect(rankingRows(undefined)).toEqual([]);
  });
});

describe("searchRows", () => {
  // The city and service buttons this search replaces filtered on these two stored fields.
  const rankings = [
    kw("ants near me", "unranked", { primary_city: "Bradenton", service_category: "pest_control" }),
    kw("St Augustine fertilizer", "unranked", { primary_city: "Sarasota", service_category: "lawn_care" }),
    kw("shrub care", "unranked", { primary_city: "Lakewood Ranch", service_category: "tree_and_shrub_care" }),
    kw("grub treatment", "unranked", { primary_city: "Sarasota", service_category: "lawn_care" }),
    kw("no city or service", "unranked", { primary_city: null, service_category: null }),
  ];
  const rows = rankingRows(rankings);
  const found = (query) => searchRows(rows, query).map((row) => row.keyword).sort();

  it("finds every keyword the city buttons found", () => {
    for (const city of ["Bradenton", "Sarasota", "Lakewood Ranch"]) {
      const before = rankings.filter((r) => r.primary_city === city).map((r) => r.keyword).sort();
      expect(found(city)).toEqual(before);
    }
  });

  it("finds every keyword the service buttons found, by the name on the button", () => {
    for (const category of ["pest_control", "lawn_care", "tree_and_shrub_care"]) {
      const before = rankings.filter((r) => r.service_category === category).map((r) => r.keyword).sort();
      expect(found(categoryLabel(category))).toEqual(before);
    }
  });

  it("narrows by city and service together, in any order and any case", () => {
    expect(found("lawn sarasota")).toEqual(["St Augustine fertilizer", "grub treatment"]);
    expect(found("SARASOTA  grub")).toEqual(["grub treatment"]);
  });

  it("matches the keyword text, returns everything for a blank box and nothing for no match", () => {
    expect(found("fertil")).toEqual(["St Augustine fertilizer"]);
    expect(found("   ")).toHaveLength(5);
    expect(found("termite")).toEqual([]);
  });
});

describe("rankingTotals", () => {
  it("splits the tracked keywords and reads the latest check date", () => {
    const rankings = [
      kw("a", "stable", { currentPosition: 2, checkedOn: "2026-12-13", serpFeatures: { ai_overview: true } }),
      kw("b", "single", { currentPosition: 11, checkedOn: "2026-12-20", serpFeatures: { ai_overview: true } }),
      kw("c", "unranked", { checkedOn: "2026-12-20", serpFeatures: { ai_overview: false } }),
      kw("d", "unchecked", { checkedOn: null }),
    ];
    const summary = { total: 4, checked: 3, onPageOne: 2, inMapPack: 1, improving: 1, declining: 2, stable: 1 };
    expect(rankingTotals(rankings, summary)).toEqual({
      total: 4, onPageOne: 2, notOnPageOne: 1, notChecked: 1, topThree: 1, mapPack: 1, aiOverview: 2, up: 1, down: 2,
      checkedOn: "2026-12-20",
    });
  });

  it("reads zeros, not blanks, when the answer has no summary", () => {
    expect(rankingTotals([], undefined)).toEqual({
      total: 0, onPageOne: 0, notOnPageOne: 0, notChecked: 0, topThree: 0, mapPack: 0, aiOverview: 0, up: 0, down: 0, checkedOn: "",
    });
  });
});

describe("aiSources", () => {
  it("ranks the other sites cited and names who is cited where Waves is not", () => {
    const sources = aiSources({
      withSources: 3,
      wavesCited: 1,
      citationCounts: { "orkin.com": 2, "www.wavespestcontrol.com": 1, "terminix.com": 3, "angi.com": 2 },
      quickWins: [
        { keyword: "termite control", city: "Venice", sources: [{ domain: "reference.example", cited: false }, { domain: "terminix.com" }] },
        { keyword: "rodent control venice", city: "Venice", sources: [] },
      ],
    });
    expect(sources).toMatchObject({ read: 3, wavesCited: 1, othersOnly: 2 });
    expect(sources.sites).toEqual([
      { label: "terminix.com", amount: 3, value: 3 },
      { label: "angi.com", amount: 2, value: 2 },
      { label: "orkin.com", amount: 2, value: 2 },
    ]);
    expect(sources.missing).toEqual([
      { key: "termite control|Venice", keyword: "termite control", city: "Venice", cited: "terminix.com" },
      { key: "rodent control venice|Venice", keyword: "rodent control venice", city: "", cited: "" },
    ]);
  });

  it("is empty when no sources were read", () => {
    expect(aiSources(undefined)).toEqual({ read: 0, wavesCited: 0, othersOnly: 0, sites: [], missing: [] });
  });
});
