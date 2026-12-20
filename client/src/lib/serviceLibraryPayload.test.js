import { describe, expect, it } from "vitest";
import { buildMobileServicePayload } from "./serviceLibraryPayload";

const service = {
  name: "Lawn Care",
  default_duration_minutes: 30,
  pricing_type: "variable",
  base_price: "89.00",
  is_active: true,
};
const opened = { originalService: service, name: "Lawn Care", duration: "30", pricingType: "variable", basePrice: "89.00", isActive: true };

describe("buildMobileServicePayload", () => {
  it("sends only what was changed", () => {
    expect(buildMobileServicePayload(opened)).toEqual({});
    expect(buildMobileServicePayload({ ...opened, name: " Renamed " })).toEqual({ name: "Renamed" });
    expect(buildMobileServicePayload({ ...opened, duration: "40" })).toEqual({ default_duration_minutes: 40 });
    expect(buildMobileServicePayload({ ...opened, duration: "" })).toEqual({ default_duration_minutes: null });
    const noDuration = { ...service, default_duration_minutes: null };
    expect(buildMobileServicePayload({ ...opened, originalService: noDuration, duration: "" })).toEqual({});
  });

  it("leaves the price of a variable service alone, and sends an edited fixed one", () => {
    expect(buildMobileServicePayload({ ...opened, basePrice: "95", isActive: false })).toEqual({ is_active: false });
    expect(buildMobileServicePayload({ ...opened, pricingType: "fixed", basePrice: "125.50" })).toEqual({
      pricing_type: "fixed",
      base_price: 125.5,
    });
  });

  it("sends everything for a new service", () => {
    expect(
      buildMobileServicePayload({ isNew: true, name: "New", duration: "30", pricingType: "fixed", basePrice: "", isActive: true }),
    ).toEqual({
      name: "New",
      default_duration_minutes: 30,
      pricing_type: "fixed",
      is_active: true,
      category: "other",
      billing_type: "one_time",
      base_price: null,
    });
  });
});
