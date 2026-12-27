import { expect, it } from "vitest";
import { categoryLabel, cleanName, stillUsedBy } from "./catalogLabels";

it("leaves WaveGuard to the badge and names an unknown category by its key", () => {
  expect(cleanName({ name: "Quarterly Pest Control WaveGuard" })).toBe("Quarterly Pest Control");
  expect(categoryLabel("tree_shrub")).toBe("Tree & Shrub");
  expect(categoryLabel("legacy_bundle")).toBe("legacy_bundle");
});

// The counts come from getServiceReferences; past visits and the total never hold a service.
it("names every count that holds a service the server would not archive", () => {
  expect(stillUsedBy({ scheduled_services: 1, historical_service_records: 9, blocking_total: 1 })).toBe(
    "still used by 1 open visit",
  );
  expect(
    stillUsedBy({
      scheduled_services: 2,
      scheduled_services_by_type: 1,
      scheduled_service_addons: 3,
      scheduled_service_addons_by_name: 1,
      service_addons_as_parent: 2,
      service_addons_as_addon: 1,
      service_package_items: 1,
      service_discount_rules: 2,
      discounts_by_service_key: 1,
      historical_service_records: 40,
      blocking_total: 14,
    }),
  ).toBe(
    "still used by 2 open visits, 1 open visit that names it, 3 add-ons on open visits, " +
      "1 add-on on an open visit that names it, 2 add-ons offered with it, " +
      "1 service that offers it as an add-on, 1 package, 2 discount rules and 1 discount",
  );
});

it("says nothing when no count holds it, so the refusal keeps the server's own words", () => {
  expect(stillUsedBy(undefined)).toBe("");
  expect(stillUsedBy({ scheduled_services: 0, historical_service_records: 5, blocking_total: 0 })).toBe("");
});
