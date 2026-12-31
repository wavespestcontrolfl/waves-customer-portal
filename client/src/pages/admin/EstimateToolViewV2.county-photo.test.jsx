import { describe, expect, it } from "vitest";
import { buildTurfRequestProfile } from "./EstimateToolViewV2";

describe("buildTurfRequestProfile and the county photo reading", () => {
  const lookup = { homeSqFt: 1827, lotSqFt: 6275, stories: 1, turfObservation: "unobservable", countyPhotoLawn: { turfSf: 3200 } };
  it.each([
    ["is saved while the lot and home sizes hold", {}, { turfSf: 3200 }],
    ["is dropped when the lot size is corrected", { lotSqFt: "7000" }, undefined],
    ["is dropped when the home size is corrected", { homeSqFt: "2100" }, undefined],
  ])("%s", (_name, edits, reading) => {
    const profile = buildTurfRequestProfile(lookup, { homeSqFt: "1827", lotSqFt: "6275", stories: "1", ...edits });
    expect(profile.countyPhotoLawn).toEqual(reading);
  });
});
