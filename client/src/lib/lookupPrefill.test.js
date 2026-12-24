import { describe, expect, it } from "vitest";
import { palmPrefillAllowed, pricedPalmFields, profilePalmCount, withProfilePalmCount, subdivisionMedianPrefillSqFt, permitPlanPrefillSqFt, lookupHomeSqFtPrefill, homeSqFtIsUnverifiedPlatMedian, lookupLotIsUnitParcel, scopeUnitParcelProfile, scrubReopenedEstimateForm } from "./lookupPrefill";

describe("palm-count prefill gate", () => {
  it("prefills a server-trusted count", () => {
    expect(palmPrefillAllowed({ estimatedPalmCount: 7, palmCountTrusted: true })).toBe(true);
  });

  it("suppresses an affirmatively distrusted count — the operator counts instead", () => {
    expect(palmPrefillAllowed({ estimatedPalmCount: 9, palmCountTrusted: false })).toBe(false);
  });

  it("keeps the pre-existing prefill for legacy payloads with no verdict", () => {
    expect(palmPrefillAllowed({ estimatedPalmCount: 7 })).toBe(true);
  });

  it("never prefills without a positive count", () => {
    expect(palmPrefillAllowed({ estimatedPalmCount: 0, palmCountTrusted: true })).toBe(false);
    expect(palmPrefillAllowed(null)).toBe(false);
  });
});

describe("condo record on the development parcel (unit_parcel lot flag)", () => {
  const flagged = {
    lotSqFt: 400000, estimatedTurfSf: 25000, estimatedBedAreaSf: 6000, imperviousSurfacePercent: 35,
    estimatedHedgeLinearFt: 900,
    shrubDensity: "HEAVY",
    fieldVerifyFlags: [{ field: "lotSize", scope: "unit_parcel", reason: "development parcel" }],
  };

  it("detects only the scoped lot flag", () => {
    expect(lookupLotIsUnitParcel(flagged)).toBe(true);
    // A generic lot disagreement impugns the number, not its scope.
    expect(lookupLotIsUnitParcel({ fieldVerifyFlags: [{ field: "lotSize", reason: "sources disagree" }] })).toBe(false);
    expect(lookupLotIsUnitParcel({})).toBe(false);
    expect(lookupLotIsUnitParcel(null)).toBe(false);
  });

  it("withholds the parcel-scope area reads and keeps everything else", () => {
    const scoped = scopeUnitParcelProfile(flagged);
    expect(scoped.estimatedTurfSf).toBeUndefined();
    expect(scoped.estimatedBedAreaSf).toBeUndefined();
    expect(scoped.imperviousSurfacePercent).toBeUndefined();
    expect(scoped.estimatedHedgeLinearFt).toBeUndefined();
    expect(scoped.shrubDensity).toBe("HEAVY");
    // The lot stays as display context — it is simply never prefilled.
    expect(scoped.lotSqFt).toBe(400000);
    // The caller's object is not mutated; an unflagged profile passes through.
    expect(flagged.estimatedTurfSf).toBe(25000);
    const house = { lotSqFt: 9000, estimatedTurfSf: 5000 };
    expect(scopeUnitParcelProfile(house)).toBe(house);
    expect(scopeUnitParcelProfile(null)).toBeNull();
  });
});

// Unassessed vacant parcel (new construction the roll hasn't posted): the
// server exposes the plat's assessed-neighbor median beside an EMPTY homeSqFt.
const VACANT_WITH_MEDIAN = { homeSqFt: 0, unassessedVacantParcel: true, subdivisionMedian: { medianSqft: 3071, sampleCount: 174, minSqft: 2101, maxSqft: 3242 } };

describe("plat-median home sq ft prefill", () => {
  it("prefills the plat median when the record has no home sq ft", () => {
    expect(subdivisionMedianPrefillSqFt(VACANT_WITH_MEDIAN)).toBe(3071);
    expect(lookupHomeSqFtPrefill(VACANT_WITH_MEDIAN)).toBe("3071");
  });

  it("a real record value always wins over the median", () => {
    const built = { ...VACANT_WITH_MEDIAN, homeSqFt: 2980 };
    expect(subdivisionMedianPrefillSqFt(built)).toBeNull();
    expect(lookupHomeSqFtPrefill(built)).toBe("2980");
  });

  it("leaves the field empty without a usable median — the flat default applies as before", () => {
    expect(lookupHomeSqFtPrefill({ homeSqFt: 0, subdivisionMedian: null })).toBe("");
    expect(lookupHomeSqFtPrefill({ homeSqFt: 0, subdivisionMedian: { medianSqft: 0, sampleCount: 174 } })).toBe("");
    expect(lookupHomeSqFtPrefill(null)).toBe("");
    expect(subdivisionMedianPrefillSqFt(undefined)).toBeNull();
  });

  it("never prefills for an unconfirmed address — the parcel itself may be wrong", () => {
    const flagged = { ...VACANT_WITH_MEDIAN, fieldVerifyFlags: [{ field: "address", priority: "HIGH", reason: "house number mismatch" }] };
    expect(subdivisionMedianPrefillSqFt(flagged)).toBeNull();
    expect(lookupHomeSqFtPrefill(flagged)).toBe("");
    expect(homeSqFtIsUnverifiedPlatMedian({ homeSqFt: "3071" }, flagged)).toBe(false);
    // Other flags (the vacant-parcel situation flag itself) do not block it.
    const vacantFlagged = { ...VACANT_WITH_MEDIAN, fieldVerifyFlags: [{ field: "vacantParcel", priority: "HIGH", reason: "x" }] };
    expect(subdivisionMedianPrefillSqFt(vacantFlagged)).toBe(3071);
  });

  it("rounds a fractional median to a whole sq ft", () => {
    expect(subdivisionMedianPrefillSqFt({ homeSqFt: 0, subdivisionMedian: { medianSqft: 3070.5 } })).toBe(3071);
  });
});

describe("plat-median prefill across save and reopen", () => {
  // A saved estimate stores the form's homeSqFt (the median) on the profile
  // it restores on reopen, still carrying subdivisionMedian.
  const REOPENED = { ...VACANT_WITH_MEDIAN, homeSqFt: 3071 };

  it("still reads the restored median as the estimate, so the verify guard stays on", () => {
    expect(subdivisionMedianPrefillSqFt(REOPENED)).toBe(3071);
    expect(homeSqFtIsUnverifiedPlatMedian({ homeSqFt: "3071" }, REOPENED)).toBe(true);
  });

  it("a size the operator typed before saving stays verifiable after reopen (edited flag lost)", () => {
    expect(homeSqFtIsUnverifiedPlatMedian({ homeSqFt: "3000" }, { ...VACANT_WITH_MEDIAN, homeSqFt: 3000 })).toBe(false);
    expect(subdivisionMedianPrefillSqFt({ ...VACANT_WITH_MEDIAN, homeSqFt: 3000 })).toBeNull();
  });
});

describe("plat-median prefill never saves as tech-verified", () => {
  it("blocks the verify save while the prefill is untouched", () => {
    expect(homeSqFtIsUnverifiedPlatMedian({ homeSqFt: "3071", _homeSqFtEdited: false }, VACANT_WITH_MEDIAN)).toBe(true);
  });

  it("clears once the operator has typed a size, or when the record has its own value", () => {
    expect(homeSqFtIsUnverifiedPlatMedian({ homeSqFt: "3000", _homeSqFtEdited: true }, VACANT_WITH_MEDIAN)).toBe(false);
    expect(homeSqFtIsUnverifiedPlatMedian({ homeSqFt: "2980", _homeSqFtEdited: false }, { ...VACANT_WITH_MEDIAN, homeSqFt: 2980 })).toBe(false);
    expect(homeSqFtIsUnverifiedPlatMedian({ homeSqFt: "2980" }, { homeSqFt: 2980 })).toBe(false);
    expect(homeSqFtIsUnverifiedPlatMedian(null, VACANT_WITH_MEDIAN)).toBe(false);
  });
});

// New-construction lot with the home's own Manatee building permit: the
// server exposes the permit facts beside an EMPTY homeSqFt (same as the median).
const PERMIT_FACTS = {
  conditionedSqft: 2314, underRoofSqft: 3102, stories: 2, bedrooms: 4, bathrooms: 2.5,
  permitNo: "BLD2503-01234", issuedAt: "2025-03-14T00:00:00.000Z", coIssuedAt: null,
  sourceLabel: "Manatee building permit BLD2503-01234, issued Mar 2025",
};
const VACANT_WITH_PERMIT = { ...VACANT_WITH_MEDIAN, permitBuildingFacts: PERMIT_FACTS };

describe("building-permit plan home sq ft prefill", () => {
  it("prefills the permit's conditioned area and beats the plat median", () => {
    expect(permitPlanPrefillSqFt(VACANT_WITH_PERMIT)).toBe(2314);
    expect(lookupHomeSqFtPrefill(VACANT_WITH_PERMIT)).toBe("2314");
    // The median helper itself is untouched.
    expect(subdivisionMedianPrefillSqFt(VACANT_WITH_PERMIT)).toBe(3071);
  });

  it("works without a median, and rounds a fractional area", () => {
    expect(lookupHomeSqFtPrefill({ homeSqFt: 0, permitBuildingFacts: PERMIT_FACTS })).toBe("2314");
    expect(permitPlanPrefillSqFt({ homeSqFt: 0, permitBuildingFacts: { ...PERMIT_FACTS, conditionedSqft: 2313.6 } })).toBe(2314);
  });

  it("a real record value always wins over the permit plan", () => {
    const built = { ...VACANT_WITH_PERMIT, homeSqFt: 2980 };
    expect(permitPlanPrefillSqFt(built)).toBeNull();
    expect(lookupHomeSqFtPrefill(built)).toBe("2980");
  });

  it("falls back to the median for an absent, withheld or unusable permit", () => {
    expect(lookupHomeSqFtPrefill(VACANT_WITH_MEDIAN)).toBe("3071");
    expect(lookupHomeSqFtPrefill({ ...VACANT_WITH_MEDIAN, permitBuildingFacts: null })).toBe("3071");
    expect(lookupHomeSqFtPrefill({ ...VACANT_WITH_MEDIAN, permitBuildingFacts: { ...PERMIT_FACTS, conditionedSqft: null } })).toBe("3071");
    expect(lookupHomeSqFtPrefill({ ...VACANT_WITH_MEDIAN, permitBuildingFacts: { ...PERMIT_FACTS, conditionedSqft: 0 } })).toBe("3071");
    expect(permitPlanPrefillSqFt({ homeSqFt: 0, permitBuildingFacts: null })).toBeNull();
    expect(permitPlanPrefillSqFt({ homeSqFt: 0 })).toBeNull();
    expect(permitPlanPrefillSqFt(undefined)).toBeNull();
    expect(lookupHomeSqFtPrefill({ homeSqFt: 0, permitBuildingFacts: null })).toBe("");
  });

  it("never prefills for an unconfirmed address", () => {
    const flagged = { ...VACANT_WITH_PERMIT, fieldVerifyFlags: [{ field: "address", priority: "HIGH", reason: "house number mismatch" }] };
    expect(permitPlanPrefillSqFt(flagged)).toBeNull();
    expect(lookupHomeSqFtPrefill(flagged)).toBe("");
    expect(homeSqFtIsUnverifiedPlatMedian({ homeSqFt: "2314" }, flagged)).toBe(false);
  });

  it("a reopened saved estimate (homeSqFt = the prefill) still reads as the permit estimate", () => {
    const reopened = { ...VACANT_WITH_PERMIT, homeSqFt: 2314 };
    expect(permitPlanPrefillSqFt(reopened)).toBe(2314);
    expect(homeSqFtIsUnverifiedPlatMedian({ homeSqFt: "2314" }, reopened)).toBe(true);
    // A different size typed before saving stays verifiable.
    expect(homeSqFtIsUnverifiedPlatMedian({ homeSqFt: "2400" }, { ...VACANT_WITH_PERMIT, homeSqFt: 2400 })).toBe(false);
    expect(permitPlanPrefillSqFt({ ...VACANT_WITH_PERMIT, homeSqFt: 2400 })).toBeNull();
  });
});

describe("building-permit prefill never saves as tech-verified", () => {
  it("blocks the verify save while the prefill is untouched", () => {
    expect(homeSqFtIsUnverifiedPlatMedian({ homeSqFt: "2314", _homeSqFtEdited: false }, VACANT_WITH_PERMIT)).toBe(true);
    // The median is still blocked too when the permit is absent.
    expect(homeSqFtIsUnverifiedPlatMedian({ homeSqFt: "3071" }, VACANT_WITH_MEDIAN)).toBe(true);
  });

  it("clears once the operator has typed a size", () => {
    expect(homeSqFtIsUnverifiedPlatMedian({ homeSqFt: "2314", _homeSqFtEdited: true }, VACANT_WITH_PERMIT)).toBe(false);
    expect(homeSqFtIsUnverifiedPlatMedian({ homeSqFt: "2500", _homeSqFtEdited: false }, VACANT_WITH_PERMIT)).toBe(false);
  });
});

describe("reopened estimate scrub (legacy-reopen follow-up to #4862 / #4871)", () => {
  const UNIT = { residentialUnitLookup: { wholePropertyCategory: "RESIDENTIAL" } };
  const UNIT_PARCEL = { lotSqFt: 400000, fieldVerifyFlags: [{ field: "lotSize", scope: "unit_parcel" }] };

  it("seeds the unit flag and clears only auto-derived termite values", () => {
    const { form, cleared } = scrubReopenedEstimateForm({
      termiteFootprintSqFt: "725", _termiteFootprintAuto: true,
      trenchingPerimeterLF: "140", _trenchingPerimeterAuto: false,
      propertyType: "Condo",
    }, UNIT);
    expect(form._unitLookup).toBe(true);
    expect(form.termiteFootprintSqFt).toBe("");
    expect(form._termiteFootprintAuto).toBe(false);
    expect(form.trenchingPerimeterLF).toBe("140");
    expect(cleared).toEqual(["termite measurements"]);
  });

  it("clears the development's lot, bed area and copied flea area — never typed ones", () => {
    const auto = scrubReopenedEstimateForm({
      lotSqFt: "400000", bedArea: "6000", fleaExteriorAreaSqFt: "25000", fleaExteriorAreaSource: "AI_ESTIMATE",
    }, UNIT_PARCEL);
    expect(auto.form).toMatchObject({ lotSqFt: "", bedArea: "", fleaExteriorAreaSqFt: "0", fleaExteriorAreaSource: "UNKNOWN" });
    expect(auto.cleared).toEqual(["lot size", "bed area", "flea exterior area"]);

    const typed = scrubReopenedEstimateForm({
      lotSqFt: "1500", _lotSqFtEdited: true, bedArea: "200", _manualFields: ["lotSqFt", "bedArea"],
      fleaExteriorAreaSqFt: "300", fleaExteriorAreaSource: "MANUAL_OVERRIDE",
    }, UNIT_PARCEL);
    // A typed flea area keeps the AI_ESTIMATE source; _manualFields marks it (codex r4 P2).
    const typedFlea = scrubReopenedEstimateForm({
      fleaExteriorAreaSqFt: "900", fleaExteriorAreaSource: "AI_ESTIMATE", _manualFields: ["fleaExteriorAreaSqFt"],
    }, UNIT_PARCEL);
    expect(typedFlea.form.fleaExteriorAreaSqFt).toBe("900");
    expect(typedFlea.cleared).toEqual([]);
    expect(typed.form).toMatchObject({ lotSqFt: "1500", bedArea: "200", fleaExteriorAreaSqFt: "300" });
    expect(typed.cleared).toEqual([]);
  });

  it("refuses a unit quote that estimated trenching from footprint (codex r1 P1)", () => {
    const { form, cleared } = scrubReopenedEstimateForm(
      { propertyType: "Condo", svcTrenching: true, trenchingEstimateFromFootprint: true }, UNIT);
    expect(form.trenchingEstimateFromFootprint).toBe(false);
    expect(cleared).toEqual(["trenching perimeter estimated from footprint"]);
  });

  it("leaves a unit staff retyped as a whole structure alone (codex r1 P2)", () => {
    const input = { propertyType: "Single Family", termiteFootprintSqFt: "1200", _termiteFootprintAuto: true,
      svcTrenching: true, trenchingEstimateFromFootprint: true };
    const { form, cleared } = scrubReopenedEstimateForm(input, UNIT);
    expect(form).toEqual({ ...input, _unitLookup: true });
    expect(cleared).toEqual([]);
  });

  it("refuses a typed-lot price whose profile still carries the parcel's turf (codex r1 P1)", () => {
    const { form, cleared } = scrubReopenedEstimateForm(
      { lotSqFt: "1500", _lotSqFtEdited: true, _manualFields: ["lotSqFt"] },
      { ...UNIT_PARCEL, estimatedTurfSf: 25000 });
    expect(form.lotSqFt).toBe("1500");
    expect(cleared).toEqual(["lawn and bed areas from the development's parcel"]);
  });

  it("keeps a price whose bed area the operator typed (pre-push P1)", () => {
    // What buildTurfRequestProfile persists for a typed bed area on a scoped profile.
    const { cleared } = scrubReopenedEstimateForm(
      { bedArea: "200", _manualFields: ["bedArea"] },
      { ...UNIT_PARCEL, estimatedBedAreaSf: 200, bedAreaSource: "manual" });
    expect(cleared).toEqual([]);
    expect(scrubReopenedEstimateForm({}, { ...UNIT_PARCEL, estimatedBedAreaSf: 6000, bedAreaSource: "estimated" }).cleared)
      .toEqual(["lawn and bed areas from the development's parcel"]);
    // The parcel's hardscape / bed percentages size the lot-fallback turf (codex r2 P1).
    expect(scrubReopenedEstimateForm({ lotSqFt: "1500", _lotSqFtEdited: true },
      { ...UNIT_PARCEL, imperviousSurfacePercent: 35 }).cleared)
      .toEqual(["lawn and bed areas from the development's parcel"]);
    // A stored 0% still priced the lot (codex r3 P1).
    expect(scrubReopenedEstimateForm({ lotSqFt: "1500", _lotSqFtEdited: true },
      { ...UNIT_PARCEL, imperviousSurfacePercent: 0 }).cleared)
      .toEqual(["lawn and bed areas from the development's parcel"]);
  });

  it("leaves a whole-home estimate alone", () => {
    const input = { lotSqFt: "9000", termiteFootprintSqFt: "1200", _termiteFootprintAuto: true };
    const { form, cleared } = scrubReopenedEstimateForm(input, { lotSqFt: 9000 });
    expect(form).toEqual(input);
    expect(cleared).toEqual([]);
    expect(scrubReopenedEstimateForm(input, null).cleared).toEqual([]);
  });
});

describe("palms priced from the profile when the box is blank", () => {
  it("reads the saved count, then the inventory, then a trusted estimate", () => {
    expect(profilePalmCount({ palmCount: 4, estimatedPalmCount: 9 })).toBe(4);
    expect(profilePalmCount({ palmInventory: { palmCount: 5 } })).toBe(5);
    expect(profilePalmCount({ estimatedPalmCount: 7 })).toBe(7);
    expect(profilePalmCount({ estimatedPalmCount: 7, palmCountTrusted: false })).toBeUndefined();
    expect(profilePalmCount({ palmCount: 0 })).toBeUndefined();
    expect(profilePalmCount(null)).toBeUndefined();
  });

  it("sends the typed count over the profile's, and nothing when there is neither", () => {
    expect(pricedPalmFields({ palmCount: 4, palmInventory: { source: "tech", palmCount: 4 } }, 6))
      .toEqual({ palmCount: 6, estimatedPalmCount: 6, palmInventory: { source: "tech", palmCount: 6 } });
    expect(pricedPalmFields({ estimatedPalmCount: 7 })).toEqual({ palmCount: 7, estimatedPalmCount: 7, palmInventory: { palmCount: 7 } });
    expect(pricedPalmFields({ estimatedPalmCount: 7, palmCountTrusted: false })).toEqual({});
  });

  it("fills only a blank box the operator did not clear", () => {
    expect(withProfilePalmCount({ palmCount: "" }, { palmCount: 4 })).toEqual({ palmCount: "4", _palmCountAuto: true });
    expect(withProfilePalmCount({ palmCount: "2" }, { palmCount: 4 })).toEqual({ palmCount: "2" });
    expect(withProfilePalmCount({ palmCount: "", _palmCountAuto: false }, { palmCount: 4 }).palmCount).toBe("");
    expect(withProfilePalmCount({ palmCount: "" }, null)).toEqual({ palmCount: "" });
  });
});
