import { describe, expect, it } from "vitest";
import { changedFields, keepEdits } from "./formChanges";

describe("changedFields", () => {
  it("returns only what was edited", () => {
    const saved = { name: "Pest", base_price: "45.00", notes: null, active: true };
    expect(changedFields(saved, { name: "Pest", base_price: 45, notes: "", active: true })).toEqual({});
    expect(changedFields(saved, { ...saved, active: false })).toEqual({ active: false });
  });

  it("keeps zero, a blank and a cleared value apart", () => {
    expect(changedFields({ photos: "" }, { photos: 0 })).toEqual({ photos: 0 });
    expect(changedFields({ price: "45.00" }, { price: "" })).toEqual({ price: "" });
    expect(changedFields({ follow_up: null }, { follow_up: false })).toEqual({ follow_up: false });
  });

  it("does not read text codes as numbers", () => {
    expect(changedFields({ code: "0100" }, { code: "100" })).toEqual({ code: "100" });
  });
});

describe("keepEdits", () => {
  it("takes the latest record but keeps unsaved edits", () => {
    const saved = { name: "Pest", taxable: false };
    expect(keepEdits({ name: "Pest plus", taxable: false }, saved, { name: "Pest", taxable: true }))
      .toEqual({ name: "Pest plus", taxable: true });
  });
});
