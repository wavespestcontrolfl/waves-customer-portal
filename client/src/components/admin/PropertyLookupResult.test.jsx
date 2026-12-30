// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import PropertyLookupResult from "./PropertyLookupResult";

afterEach(cleanup);

// Unassessed vacant parcel (new construction the county roll hasn't posted):
// no record for THIS home, but the server supplies the plat's assessed-
// neighbor median beside an EMPTY homeSqFt. Real case: a Lakewood Ranch new-build lot,
// Lakewood Ranch (2026-09-21) — 174 assessed neighbors, median 3,071 sq ft.
const VACANT_PROFILE = {
  homeSqFt: 0,
  lotSqFt: 9541,
  stories: 1,
  storiesSource: "default",
  propertyType: "Single Family",
  unassessedVacantParcel: true,
  subdivisionMedian: { medianSqft: 3071, sampleCount: 174, minSqft: 2101, maxSqft: 3242 },
  fieldEvidence: {
    lotSize: { value: 9541, sourceType: "county", sourceLabel: "county record", winningSource: "https://www.manateepao.gov/parcel/?parid=999990002" },
    propertyType: { value: "Single Family", sourceType: "listing", sourceLabel: "listing" },
  },
  propertyDataQuality: { missingCriticalFields: ["squareFootage"] },
  fieldVerifyFlags: [{ field: "vacantParcel", priority: "HIGH", reason: "County roll shows Vacant Residential Platted" }],
};

function renderPanel({ profile = VACANT_PROFILE, form = {}, verification = {}, meta = null } = {}) {
  const onVerify = vi.fn();
  render(
    <PropertyLookupResult
      profile={profile}
      form={{ address: "1010 Example Loop, Lakewood Ranch, FL 34211", isCommercial: "NO", homeSqFt: "3071", lotSqFt: "9541", stories: "1", ...form }}
      meta={meta || { matchedAddress: "1010 EXAMPLE LOOP, LAKEWOOD RANCH, FL" }}
      refreshing={false}
      onRefresh={vi.fn()}
      onEditAddress={vi.fn()}
      onVerify={onVerify}
      verification={verification}
    />,
  );
  return { onVerify };
}

describe("PropertyLookupResult — plat-median estimate for an unassessed parcel", () => {
  it("shows the neighbor median as an estimate, not a sourced record", () => {
    renderPanel();
    expect(screen.getByText("3,071 sq ft")).toBeInTheDocument();
    expect(screen.getByText("Estimated from neighbors")).toBeInTheDocument();
    expect(screen.getByText(/Median of 174 assessed homes in this plat \(2,101–3,242 sq ft\)/)).toBeInTheDocument();
    expect(screen.getByText(/not a record for this address/)).toBeInTheDocument();
    expect(screen.queryByText("Not found")).not.toBeInTheDocument();
    // The lot row is untouched.
    expect(screen.getByText("9,541 sq ft")).toBeInTheDocument();
    expect(screen.getByText("county record")).toBeInTheDocument();
  });

  it("offers no one-click verify for the untouched median, but does once the operator types a size", () => {
    renderPanel();
    expect(screen.queryByRole("button", { name: /Verify home living area/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Verify lot area: 9,541 sq ft/ })).toBeInTheDocument();
    cleanup();
    renderPanel({ form: { homeSqFt: "3000", _homeSqFtEdited: true } });
    expect(screen.getByRole("button", { name: /Verify home living area: 3,000 sq ft/ })).toBeInTheDocument();
  });

  it("names a lot-series sample when the server banded the neighbors by lot size", () => {
    renderPanel({ profile: { ...VACANT_PROFILE, subdivisionMedian: { medianSqft: 3070, sampleCount: 118, minSqft: 2373, maxSqft: 3125, lotBanded: true } }, form: { homeSqFt: "3070" } });
    expect(screen.getByText(/Median of 118 assessed homes on similar-size lots in this plat \(2,373–3,125 sq ft\)/)).toBeInTheDocument();
  });

  it("falls back to Not found when the server sends no median", () => {
    renderPanel({ profile: { ...VACANT_PROFILE, subdivisionMedian: null }, form: { homeSqFt: "" } });
    expect(screen.getByText("Not found")).toBeInTheDocument();
    expect(screen.getAllByText("No matching source returned").length).toBeGreaterThan(0);
  });

  it("a real record value hides the estimate entirely", () => {
    renderPanel({
      profile: {
        ...VACANT_PROFILE,
        homeSqFt: 2980,
        unassessedVacantParcel: undefined,
        subdivisionMedian: null,
        propertyDataQuality: { missingCriticalFields: [] },
        fieldEvidence: { ...VACANT_PROFILE.fieldEvidence, squareFootage: { value: 2980, sourceType: "county", sourceLabel: "county record" } },
      },
      form: { homeSqFt: "2980" },
    });
    expect(screen.getByText("2,980 sq ft")).toBeInTheDocument();
    expect(screen.queryByText("Estimated from neighbors")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Verify home living area: 2,980 sq ft/ })).toBeInTheDocument();
  });
});

// The home's own Manatee building permit: a stronger estimate than the plat
// median, exposed by the server beside an EMPTY homeSqFt.
const PERMIT_FACTS = {
  conditionedSqft: 2314, underRoofSqft: 3102, stories: 2, bedrooms: 4, bathrooms: 2.5,
  permitNo: "BLD2503-01234", issuedAt: "2025-03-14T00:00:00.000Z", coIssuedAt: null,
  sourceLabel: "Manatee building permit BLD2503-01234, issued Mar 2025",
};
const PERMIT_PROFILE = { ...VACANT_PROFILE, stories: 2, storiesSource: "permit", permitBuildingFacts: PERMIT_FACTS };

describe("PropertyLookupResult — building-permit estimate for an unassessed parcel", () => {
  it("shows the permit's conditioned area with its source line, and wins over the median", () => {
    renderPanel({ profile: PERMIT_PROFILE, form: { homeSqFt: "2314", stories: "2" } });
    expect(screen.getByText("2,314 sq ft")).toBeInTheDocument();
    expect(screen.getAllByText("From building permit").length).toBe(2);
    expect(screen.getByText(
      "Manatee building permit BLD2503-01234, issued Mar 2025: 2,314 sq ft conditioned, 3,102 under roof, 2 stories — not on the county roll yet; confirm with the customer",
    )).toBeInTheDocument();
    expect(screen.queryByText("Estimated from neighbors")).not.toBeInTheDocument();
    expect(screen.queryByText(/Median of 174/)).not.toBeInTheDocument();
    expect(screen.queryByText("3,071 sq ft")).not.toBeInTheDocument();
    expect(screen.queryByText("Not found")).not.toBeInTheDocument();
  });

  it("shows the permit story count with its own source line, even while the record lists stories as missing", () => {
    // The record itself has no story count (the server's quality list still
    // names it); the profile's count is the permit's explicit fallback.
    const profile = { ...PERMIT_PROFILE, propertyDataQuality: { missingCriticalFields: ["squareFootage", "stories"] } };
    renderPanel({ profile, form: { homeSqFt: "2314", stories: "2" } });
    expect(screen.getAllByText("From building permit").length).toBe(2);
    expect(screen.queryByText("Not found")).not.toBeInTheDocument();
    expect(screen.getByText("Manatee building permit BLD2503-01234, issued Mar 2025 — confirm with the customer")).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();
  });

  it("names the permit, not the web page, when the permit size replaced a web size", () => {
    renderPanel({
      profile: {
        ...PERMIT_PROFILE, homeSqFt: 2314, homeSizeChoice: { basis: "permit", webSqft: 3000 },
        propertyDataQuality: { missingCriticalFields: [] },
        fieldEvidence: { squareFootage: { value: 2314, sourceType: "permit", sourceLabel: "Building permit", winningSource: null, fieldVerify: true } },
      },
      form: { homeSqFt: "2314" },
    });
    expect(screen.getAllByText("From building permit").length).toBe(2);
    expect(screen.getByText(/BLD2503-01234, issued Mar 2025: 2,314 sq ft conditioned/)).toBeInTheDocument();
  });

  it("omits the under-roof and stories parts when the permit lacks them", () => {
    renderPanel({
      profile: { ...VACANT_PROFILE, permitBuildingFacts: { ...PERMIT_FACTS, underRoofSqft: null, stories: null } },
      form: { homeSqFt: "2314" },
    });
    expect(screen.getByText(
      "Manatee building permit BLD2503-01234, issued Mar 2025: 2,314 sq ft conditioned — not on the county roll yet; confirm with the customer",
    )).toBeInTheDocument();
    // Stories row is still the defaulted one: no permit label there.
    expect(screen.getAllByText("From building permit").length).toBe(1);
  });

  it("offers no one-click verify for the untouched permit prefill, but does once the operator types a size", () => {
    renderPanel({ profile: PERMIT_PROFILE, form: { homeSqFt: "2314", stories: "2" } });
    expect(screen.queryByRole("button", { name: /Verify home living area/ })).not.toBeInTheDocument();
    cleanup();
    renderPanel({ profile: PERMIT_PROFILE, form: { homeSqFt: "2400", stories: "2", _homeSqFtEdited: true } });
    expect(screen.getByRole("button", { name: /Verify home living area: 2,400 sq ft/ })).toBeInTheDocument();
  });

  it("falls back to the median rendering when permit facts are null or absent", () => {
    for (const permitBuildingFacts of [null, undefined]) {
      renderPanel({ profile: { ...VACANT_PROFILE, permitBuildingFacts } });
      expect(screen.getByText("3,071 sq ft")).toBeInTheDocument();
      expect(screen.getByText("Estimated from neighbors")).toBeInTheDocument();
      expect(screen.getByText(/Median of 174 assessed homes in this plat \(2,101–3,242 sq ft\)/)).toBeInTheDocument();
      expect(screen.queryByText("From building permit")).not.toBeInTheDocument();
      cleanup();
    }
  });

  it("an unconfirmed address hides the permit estimate", () => {
    renderPanel({
      profile: { ...PERMIT_PROFILE, fieldVerifyFlags: [{ field: "address", priority: "HIGH", reason: "house number mismatch" }] },
      form: { homeSqFt: "" },
    });
    expect(screen.queryByText("2,314 sq ft")).not.toBeInTheDocument();
    expect(screen.getByText("Not found")).toBeInTheDocument();
  });
});

describe("PropertyLookupResult — address status line", () => {
  const meta = (addressStatus) => ({ matchedAddress: "1010 EXAMPLE LOOP, LAKEWOOD RANCH, FL", addressStatus });
  const flagged = { ...VACANT_PROFILE, fieldVerifyFlags: [{ field: "address", priority: "HIGH", reason: "House number not on the roll" }] };

  it("shows nothing new when the lookup carried no status", () => {
    renderPanel();
    expect(screen.queryByText(/Address confirmed|Validation unavailable|needs confirmation/)).not.toBeInTheDocument();
  });

  it("states the address, Google's classification and the county roll's answer on one line", () => {
    renderPanel({ meta: meta({ state: "confirmed", use: { business: true, residential: false }, countyRoll: "not_found" }) });
    expect(screen.getByText("Address confirmed · Google: business address · Not on the county roll")).toBeInTheDocument();
  });

  it("labels each state, and says when Google corrected the entry", () => {
    renderPanel({ meta: meta({ state: "confirmed", corrected: true, use: { business: null, residential: true }, countyRoll: "found" }) });
    expect(screen.getByText("Address confirmed (corrected by Google) · Google: residential address")).toBeInTheDocument();
    cleanup();
    renderPanel({ meta: meta({ state: "unit_missing", use: {}, countyRoll: "found" }) });
    expect(screen.getByText("Building confirmed, unit missing")).toBeInTheDocument();
    cleanup();
    renderPanel({ meta: meta({ state: "unavailable", use: {}, countyRoll: "found" }) });
    expect(screen.getByText("Validation unavailable")).toBeInTheDocument();
    cleanup();
    renderPanel({ meta: meta({ state: "outside_service_area", use: {}, countyRoll: "not_found" }) });
    expect(screen.getByText("Outside the service area · Not on the county roll")).toBeInTheDocument();
  });

  it("keeps 'could not confirm' for an address that needs confirmation, and names the county roll when the address itself is confirmed", () => {
    renderPanel({ profile: flagged, form: { address: "1010 Example Loop" }, meta: meta({ state: "needs_confirmation", use: {}, countyRoll: "not_found" }) });
    expect(screen.getByText(/We could not confirm this address/)).toBeInTheDocument();
    cleanup();
    renderPanel({ profile: flagged, form: { address: "1010 Example Loop" }, meta: meta({ state: "confirmed", use: {}, countyRoll: "not_found" }) });
    expect(screen.queryByText(/We could not confirm this address/)).not.toBeInTheDocument();
    expect(screen.getByText(/The county roll has no record for this house number/)).toBeInTheDocument();
    cleanup();
    renderPanel({ profile: flagged, form: { address: "1010 Example Loop" }, meta: meta({ state: "unavailable", use: {}, countyRoll: "not_found" }) });
    expect(screen.getByText(/The county roll has no record for this house number/)).toBeInTheDocument();
    cleanup();
    renderPanel({ profile: flagged, form: { address: "1010 Example Loop" }, meta: meta({ state: "unit_missing", use: {}, countyRoll: "not_found" }) });
    expect(screen.getByText(/The building is confirmed, but no unit was given/)).toBeInTheDocument();
    cleanup();
    // A record WAS found but the flag is up (a snapped match): never "no record".
    renderPanel({ profile: flagged, form: { address: "1010 Example Loop" }, meta: meta({ state: "confirmed", use: {}, countyRoll: "found" }) });
    expect(screen.queryByText(/The county roll has no record/)).not.toBeInTheDocument();
    expect(screen.getByText(/The property record found may be for a different house number/)).toBeInTheDocument();
    cleanup();
    // The roll never answered: neither "no record" nor a mismatch, and no "Not on the county roll".
    renderPanel({ profile: flagged, form: { address: "1010 Example Loop" }, meta: meta({ state: "confirmed", use: {}, countyRoll: "unknown" }) });
    expect(screen.getByText(/The county roll did not answer for this address/)).toBeInTheDocument();
    expect(screen.queryByText(/Not on the county roll/)).not.toBeInTheDocument();
    cleanup();
    // No status at all (gate off): the copy is exactly what it was.
    renderPanel({ profile: flagged, form: { address: "1010 Example Loop" } });
    expect(screen.getByText(/We could not confirm this address/)).toBeInTheDocument();
  });
});

describe("PropertyLookupResult — campus parcel context", () => {
  const flagged = { ...VACANT_PROFILE, fieldVerifyFlags: [{ field: "address", priority: "HIGH", reason: "No record of its own" }] };
  const campusParcel = {
    parcelId: "1000000000",
    county: "Manatee",
    situsAddress: "900 EXAMPLE PARK BLVD",
    landUseDescription: "Mixed Use Commercial (1555)",
    buildings: {
      total: 8,
      groups: [
        { classification: "OFFICE BUILDING", stories: 1, sqft: 5070, count: 6 },
        { classification: "HOTEL/MOTEL", stories: 4, sqft: 63576, count: 1 },
      ],
      moreGroups: 1,
    },
  };
  const meta = (extra) => ({ addressStatus: { state: "confirmed", use: { business: true }, countyRoll: "not_found" }, ...extra });

  it("says the address is one building of a larger parcel instead of asking to fix the house number", () => {
    renderPanel({ profile: flagged, form: { address: "950 Example Park Blvd, Suite 101" }, meta: meta({ campusParcel }) });
    expect(screen.getByText(/no county record of its own.*900 EXAMPLE PARK BLVD/)).toBeInTheDocument();
    expect(screen.queryByText(/Check the house number, street suffix/)).not.toBeInTheDocument();
  });

  it("lists the parcel's buildings by type and size, marked as not priced", () => {
    renderPanel({ profile: flagged, form: { address: "950 Example Park Blvd, Suite 101" }, meta: meta({ campusParcel }) });
    expect(screen.getByText(/Buildings on the county parcel at 900 EXAMPLE PARK BLVD \(county roll, not priced\)/)).toBeInTheDocument();
    expect(screen.getByText(/6 × Office Building · 5,070 sq ft · 1 story/)).toBeInTheDocument();
    expect(screen.getByText(/Hotel\/Motel · 63,576 sq ft · 4 stories/)).toBeInTheDocument();
    expect(screen.getByText("1 more building type")).toBeInTheDocument();
  });

  it("without a campus parcel the copy and the panel are unchanged", () => {
    renderPanel({ profile: flagged, form: { address: "950 Example Park Blvd" }, meta: meta({}) });
    expect(screen.getByText(/The county roll has no record for this house number/)).toBeInTheDocument();
    expect(screen.queryByText(/Buildings on the county parcel/)).not.toBeInTheDocument();
  });
});

// A business in one space of a shared building, after staff answered "Just
// their space": the server puts the suite's own size on the profile
// (suiteSize + homeSqFt). The record's evidence and missing-field list still
// describe the county record: none here, or the whole building's.
describe("PropertyLookupResult — a sized commercial suite", () => {
  const suiteProfile = (suiteSize, extra = {}) => ({
    homeSqFt: suiteSize.value,
    lotSqFt: 0,
    stories: 1,
    storiesSource: "default",
    propertyType: "Commercial",
    suiteSize,
    fieldEvidence: {},
    propertyDataQuality: { missingCriticalFields: ["squareFootage", "lotSize", "stories"] },
    fieldVerifyFlags: [{ field: "address", priority: "HIGH", reason: "No county record for this house number" }],
    ...extra,
  });
  const form = { address: "120 Example Plaza Dr, Examplecity, FL 00000", isCommercial: "YES", homeSqFt: "2500", lotSqFt: "", stories: "1" };
  const sizeRow = () => within(screen.getByText("Suite area").closest("div"));

  it("shows the suite's size and where it came from, not \"Not found\"", () => {
    renderPanel({ profile: suiteProfile({ value: 2500, source: "suite_type_default" }), form });
    expect(screen.queryByText("Building area")).not.toBeInTheDocument();
    expect(sizeRow().getByText("2,500 sq ft")).toBeInTheDocument();
    expect(sizeRow().getByText("Estimate, not measured")).toBeInTheDocument();
    expect(sizeRow().getByText("Typical size for this business type")).toBeInTheDocument();
    expect(sizeRow().queryByText("Not found")).not.toBeInTheDocument();
    expect(sizeRow().queryByText("No matching source returned")).not.toBeInTheDocument();
    // The lot row still reports the record: a suite has no lot of its own.
    expect(within(screen.getByText("Lot area").closest("div")).getByText("Not found")).toBeInTheDocument();
  });

  it("never credits the suite's size to the building's county record", () => {
    renderPanel({
      profile: suiteProfile({ value: 1500, source: "suite_type_default" }, {
        fieldEvidence: {
          squareFootage: { value: 58940, sourceType: "county", sourceLabel: "county record", winningSource: "https://county.example/parcel/1" },
        },
        propertyDataQuality: { missingCriticalFields: [] },
        fieldVerifyFlags: [],
      }),
      form: { ...form, homeSqFt: "1500" },
    });
    expect(sizeRow().getByText("1,500 sq ft")).toBeInTheDocument();
    expect(sizeRow().getByText("Estimate, not measured")).toBeInTheDocument();
    expect(sizeRow().queryByText("county record")).not.toBeInTheDocument();
    expect(sizeRow().queryByText("Sourced")).not.toBeInTheDocument();
    expect(sizeRow().queryByRole("link", { name: "View source" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Verify suite area: 1,500 sq ft" })).toBeInTheDocument();
  });

  it("links a listing size to its listing and keeps it to confirm", () => {
    renderPanel({
      profile: suiteProfile({ value: 1840, source: "listing_verified_text", url: "https://listing.example/suite-4" }),
      form: { ...form, homeSqFt: "1840" },
    });
    expect(sizeRow().getByText("1,840 sq ft")).toBeInTheDocument();
    expect(sizeRow().getByText("From a listing, needs confirmation")).toBeInTheDocument();
    expect(sizeRow().getByRole("link", { name: "View source" })).toHaveAttribute("href", "https://listing.example/suite-4");
  });

  it("names the seat count behind a license-based size", () => {
    renderPanel({ profile: suiteProfile({ value: 2100, source: "license_seats", seats: 84 }), form: { ...form, homeSqFt: "2100" } });
    expect(sizeRow().getByText("Estimated from licensed seats")).toBeInTheDocument();
    expect(sizeRow().getByText("State restaurant license (84 seats)")).toBeInTheDocument();
  });

  it("a size staff verified in this session still wins, with no link to the building's record", () => {
    renderPanel({
      profile: suiteProfile({ value: 2500, source: "suite_type_default" }, {
        fieldEvidence: {
          squareFootage: { value: 58940, sourceType: "county", sourceLabel: "county record", winningSource: "https://county.example/parcel/1" },
        },
        propertyDataQuality: { missingCriticalFields: [] },
        fieldVerifyFlags: [],
      }),
      form: { ...form, homeSqFt: "2210" },
      verification: { squareFootage: "saved" },
    });
    expect(sizeRow().getByText("2,210 sq ft")).toBeInTheDocument();
    expect(sizeRow().getByText("Verified by you")).toBeInTheDocument();
    expect(sizeRow().getByText("Field verification saved")).toBeInTheDocument();
    expect(sizeRow().queryByText("Estimate, not measured")).not.toBeInTheDocument();
    expect(sizeRow().queryByRole("link", { name: "View source" })).not.toBeInTheDocument();
  });

  it("an open scope question (no suite size yet) leaves the row as it was", () => {
    renderPanel({ profile: suiteProfile({ value: 0, source: null }, { homeSqFt: 0, suiteSize: null }), form: { ...form, homeSqFt: "" } });
    expect(screen.queryByText("Suite area")).not.toBeInTheDocument();
    expect(within(screen.getByText("Building area").closest("div")).getByText("Not found")).toBeInTheDocument();
  });
});
