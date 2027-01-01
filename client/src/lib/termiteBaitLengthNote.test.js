import { describe, expect, it } from "vitest";
import { drawnFirstFloor, termiteBaitLengthNote } from "./termiteBaitLengthNote";

const form = { homeSqFt: "1677", termiteFootprintSqFt: "1677", landscapeComplexity: "SIMPLE" };
const walls = { wallsFt: 214, aroundCageFt: null, livingSqFt: 1677 };
const note = (over = {}, rest = {}) => termiteBaitLengthNote({ form: { ...form, ...over }, ...rest });

describe("the length line under the termite bait override box", () => {
  it("shows the pricer's footprint formula, and follows the layout", () => {
    expect(note()).toBe("Using about 205 ft, estimated from footprint");
    expect(note({ termiteBaitComplexity: "complex" })).toBe("Using about 221 ft, estimated from footprint");
  });

  it("shows the county wall length when the lookup measured the home, around a joined cage", () => {
    expect(note({}, { walls })).toBe("Using 214 ft, from county wall drawing");
    expect(note({}, { walls: { ...walls, aroundCageFt: 260 } })).toBe("Using 260 ft, from county wall drawing");
  });

  it("ignores county walls for a home of another size", () => {
    expect(note({ homeSqFt: "2400" }, { walls })).toMatch(/estimated from footprint/);
  });

  it.each(["Townhome", "Duplex", "Condo"])("ignores county walls, kept ones too, once staff say the home is a %s", (propertyType) => {
    expect(note({ propertyType: "Single Family" }, { walls })).toMatch(/county wall drawing/);
    expect(note({ propertyType }, { walls })).toMatch(/estimated from footprint/);
    expect(note({ propertyType }, { walls: { kept: { feet: 208 } }, revising: true })).toMatch(/estimated from footprint/);
  });

  it("uses a typed Perimeter LF box before the footprint, and follows the footprint past a lookup's own fill", () => {
    expect(note({ trenchingPerimeterLF: "190" })).toBe("Using 190 ft, from the Perimeter LF box");
    expect(note({ trenchingPerimeterLF: "190", _trenchingPerimeterAuto: true })).toBe("Using about 205 ft, estimated from footprint");
    expect(note({ trenchingPerimeterLF: "205", _trenchingPerimeterAuto: true, termiteFootprintSqFt: "2600" })).toBe("Using about 255 ft, estimated from footprint");
  });

  it("shows the server's answer once priced", () => {
    const priced = { measurements: { perimeterLF: { value: 231, source: "county_walls" } } };
    expect(note({}, { priced, revising: true })).toBe("Using 231 ft, from county wall drawing");
  });

  it("does not promise a new measurement on a saved quote, but shows the one it kept", () => {
    expect(note({}, { walls, revising: true })).toBeNull();
    expect(note({}, { walls: { kept: { feet: 208 } }, revising: true })).toBe("Using 208 ft, from county wall drawing");
  });

  it("says nothing beside a typed length, or with no size to go on", () => {
    expect(note({ termitePerimeterLF: "220" })).toBeNull();
    expect(note({ termiteFootprintSqFt: "" })).toBeFalsy();
  });
});

describe("the first floor the county drew", () => {
  const floor = { sqFt: 2800, livingSqFt: 4200, stories: 2 };
  const drawn = { firstFloor: floor };
  const home = { homeSqFt: "4200", stories: "2", propertyType: "Single Family" };

  it("stands for the home the lookup sized, and for no other", () => {
    expect(drawnFirstFloor(home, drawn)).toBe(2800);
    expect(drawnFirstFloor(home, undefined)).toBeNull();
    for (const changed of [{ homeSqFt: "4150" }, { stories: "1" }, { stories: "" }, { propertyType: "Townhome" }, { isCommercial: "YES" }]) {
      expect(drawnFirstFloor({ ...home, ...changed }, drawn)).toBeNull();
    }
    expect(drawnFirstFloor(home, { firstFloor: { ...floor, sqFt: 4300 } })).toBeNull();
  });
});
