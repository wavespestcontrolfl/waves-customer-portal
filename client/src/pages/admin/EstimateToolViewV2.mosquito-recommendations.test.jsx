// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { buildMosquitoRecommendations } from "./EstimateToolViewV2";

function baseSeasonalForm(overrides = {}) {
  return {
    svcMosquito: true,
    svcOnetimeMosquito: false,
    mosquitoProgram: "seasonal9",
    homeSqFt: "2000",
    lotSqFt: "10000",
    stories: "1",
    propertyType: "Single Family",
    treeDensity: "LIGHT",
    shrubDensity: "LIGHT",
    landscapeComplexity: "SIMPLE",
    hasPool: "NO",
    hasPoolCage: "NO",
    nearWater: "NO",
    mosquitoStationCount: "0",
    mosquitoDunkCount: "0",
    ...overrides,
  };
}

describe("buildMosquitoRecommendations — driven by pricer recommendedProgram", () => {
  it("does not offer monthly upgrade for nearWater alone when the pricer recommends seasonal", () => {
    const recs = buildMosquitoRecommendations(baseSeasonalForm({ nearWater: "YES" }));
    expect(recs.find((r) => r.key === "monthly12")).toBeUndefined();
  });

  it("offers monthly upgrade when heavy tree cover makes the pricer recommend monthly12", () => {
    const recs = buildMosquitoRecommendations(baseSeasonalForm({ treeDensity: "HEAVY" }));
    const monthly = recs.find((r) => r.key === "monthly12");
    expect(monthly).toBeDefined();
    expect(monthly.apply).toEqual({ mosquitoProgram: "monthly12" });
    expect(monthly.detail).toContain("heavy tree cover");
  });

  it("offers monthly upgrade when combined pressure reaches 1.30x", () => {
    const recs = buildMosquitoRecommendations(baseSeasonalForm({
      treeDensity: "MODERATE",
      landscapeComplexity: "COMPLEX",
      hasPool: "YES",
      nearWater: "YES",
    }));
    const monthly = recs.find((r) => r.key === "monthly12");
    expect(monthly).toBeDefined();
    expect(monthly.detail).toContain("1.3x+");
  });

  it("respects distant water from enrichedProfile so non-touching water does not push pressure to 1.30x", () => {
    const recs = buildMosquitoRecommendations(
      baseSeasonalForm({
        treeDensity: "MODERATE",
        landscapeComplexity: "COMPLEX",
        hasPool: "YES",
        nearWater: "YES",
      }),
      null,
      { waterDistance: "WITHIN_200FT" },
    );
    expect(recs.find((r) => r.key === "monthly12")).toBeUndefined();
  });

  it("defers to the server estimate's mqMeta.recommendedProgram when present", () => {
    const serverSeasonal = {
      results: { mqMeta: { recommendedProgram: "seasonal9", recommendationReasons: ["seasonal_default_low_pressure"] } },
    };
    expect(
      buildMosquitoRecommendations(baseSeasonalForm({ treeDensity: "HEAVY" }), serverSeasonal)
        .find((r) => r.key === "monthly12"),
    ).toBeUndefined();

    const serverMonthly = {
      results: { mqMeta: { recommendedProgram: "monthly12", recommendationReasons: ["pressure_at_or_above_1_30"] } },
    };
    const monthly = buildMosquitoRecommendations(baseSeasonalForm(), serverMonthly)
      .find((r) => r.key === "monthly12");
    expect(monthly).toBeDefined();
    expect(monthly.apply).toEqual({ mosquitoProgram: "monthly12" });
  });

  it("keeps station and dunk add-on recommendations limited to one-time mosquito", () => {
    const recurringOnly = buildMosquitoRecommendations(baseSeasonalForm({ nearWater: "YES", hasPool: "YES" }));
    expect(recurringOnly.find((r) => r.key === "stations")).toBeUndefined();
    expect(recurringOnly.find((r) => r.key === "dunks")).toBeUndefined();

    const oneTime = buildMosquitoRecommendations(baseSeasonalForm({
      svcMosquito: false,
      svcOnetimeMosquito: true,
      nearWater: "YES",
      hasPool: "YES",
    }));
    expect(oneTime.map((r) => r.key)).toEqual(["stations", "dunks"]);
  });
});
