// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  buildMosquitoGenerateOptions,
  buildMosquitoRecommendations,
  hydratedRecurringMosquitoAddonFields,
} from "./EstimateToolViewV2";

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

  it("honors confirmed outdoor area when enrichedProfile has unobservable imagery", () => {
    // 25,000 sq ft parcel would otherwise add lot-size pressure and trigger monthly12
    // alongside complex landscape + pool + water, but confirmed outdoor area is only 6,000 sq ft.
    const recs = buildMosquitoRecommendations(
      baseSeasonalForm({
        lotSqFt: "25000",
        homeSqFt: "2000",
        treeDensity: "LIGHT",
        landscapeComplexity: "COMPLEX",
        hasPool: "YES",
        nearWater: "YES",
        measuredTurfSf: "5500",
        bedArea: "500",
      }),
      null,
      { turfObservation: "unobservable", lotSqFt: 25000, homeSqFt: 2000 },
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

describe("buildMosquitoGenerateOptions & hydratedRecurringMosquitoAddonFields", () => {
  it("defaults new quotes to zero recurring add-ons while forwarding one-time counts", () => {
    const opts = buildMosquitoGenerateOptions(baseSeasonalForm({
      svcMosquito: true,
      svcOnetimeMosquito: true,
      mosquitoStationCount: "2",
      mosquitoDunkCount: "4",
    }));
    expect(opts.mosquitoStationCount).toBe(0);
    expect(opts.mosquitoDunkCount).toBe(0);
    expect(opts.oneTimeMosquitoStationCount).toBe(2);
    expect(opts.oneTimeMosquitoDunkCount).toBe(4);
  });

  it("preserves saved recurring add-on counts only when revising an older quote that included recurring mosquito", () => {
    const hydrated = hydratedRecurringMosquitoAddonFields({
      inputs: { svcMosquito: true, mosquitoStationCount: "2", mosquitoDunkCount: "4" },
      engineRequest: {
        selectedServices: ["MOSQUITO"],
        options: { mosquitoStationCount: 2, mosquitoDunkCount: 4 },
      },
    });
    expect(hydrated).toEqual({
      mosquitoStationCount: "0",
      mosquitoDunkCount: "0",
      _legacyRecurringMosquitoStationCount: 2,
      _legacyRecurringMosquitoDunkCount: 4,
    });
    const opts = buildMosquitoGenerateOptions({
      ...baseSeasonalForm({ svcMosquito: true, svcOnetimeMosquito: false }),
      ...hydrated,
    }, true);
    expect(opts.mosquitoStationCount).toBe(2);
    expect(opts.mosquitoDunkCount).toBe(4);
    expect(opts.oneTimeMosquitoStationCount).toBe(0);
    expect(opts.oneTimeMosquitoDunkCount).toBe(0);

    // Adding one-time mosquito during revision of a legacy recurring-only quote starts one-time counts at 0.
    const withOneTimeAdded = buildMosquitoGenerateOptions({
      ...baseSeasonalForm({ svcMosquito: true, svcOnetimeMosquito: true }),
      ...hydrated,
    }, true);
    expect(withOneTimeAdded.mosquitoStationCount).toBe(2);
    expect(withOneTimeAdded.oneTimeMosquitoStationCount).toBe(0);
    expect(withOneTimeAdded.oneTimeMosquitoDunkCount).toBe(0);

    // A new quote (not revising) never forwards stale hidden legacy counts.
    const freshQuote = buildMosquitoGenerateOptions({
      ...baseSeasonalForm({ svcMosquito: true, svcOnetimeMosquito: false }),
      ...hydrated,
    }, false);
    expect(freshQuote.mosquitoStationCount).toBe(0);
    expect(freshQuote.mosquitoDunkCount).toBe(0);

    // Unchecking recurring mosquito clears the legacy counts.
    const unchecked = buildMosquitoGenerateOptions({
      ...baseSeasonalForm({ svcMosquito: false, svcOnetimeMosquito: false }),
      ...hydrated,
    }, true);
    expect(unchecked.mosquitoStationCount).toBe(0);
    expect(unchecked.mosquitoDunkCount).toBe(0);
  });

  it("does not restore recurring add-ons from an older one-time-only quote's shared options", () => {
    const hydrated = hydratedRecurringMosquitoAddonFields({
      inputs: { svcMosquito: false, svcOnetimeMosquito: true, mosquitoStationCount: "2", mosquitoDunkCount: "4" },
      engineRequest: {
        selectedServices: ["OT_MOSQUITO"],
        options: { mosquitoStationCount: 2, mosquitoDunkCount: 4 },
      },
    });
    expect(hydrated).toEqual({
      _legacyRecurringMosquitoStationCount: 0,
      _legacyRecurringMosquitoDunkCount: 0,
    });
  });

  it("does not leak one-time add-on counts into recurring when reopening a post-change dual-mosquito quote", () => {
    const hydrated = hydratedRecurringMosquitoAddonFields({
      inputs: { svcMosquito: true, svcOnetimeMosquito: true, mosquitoStationCount: "2", mosquitoDunkCount: "4" },
      engineRequest: { options: { mosquitoStationCount: 0, mosquitoDunkCount: 0, oneTimeMosquitoStationCount: 2, oneTimeMosquitoDunkCount: 4 } },
    });
    expect(hydrated).toEqual({
      _legacyRecurringMosquitoStationCount: 0,
      _legacyRecurringMosquitoDunkCount: 0,
    });
  });

  it("restores recurring add-on counts from a result-only mqMeta.addOns flat count snapshot", () => {
    const hydrated = hydratedRecurringMosquitoAddonFields({
      result: { results: { mqMeta: { addOns: { stationCount: 3, dunkCount: 6 } } } },
    });
    expect(hydrated).toEqual({
      mosquitoStationCount: "0",
      mosquitoDunkCount: "0",
      _legacyRecurringMosquitoStationCount: 3,
      _legacyRecurringMosquitoDunkCount: 6,
    });
  });
});
