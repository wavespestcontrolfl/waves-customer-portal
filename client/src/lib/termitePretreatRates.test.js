import { describe, expect, it } from "vitest";
import { computePretreatChemistry, NEEDS_DEPTH_NOTE, lookupPretreatProduct } from "./termitePretreatRates";

describe("lookupPretreatProduct", () => {
  it("matches case-insensitively with extra whitespace", () => {
    expect(lookupPretreatProduct("  TERMIDOR   sc ")?.label).toBe("Termidor SC");
  });

  it("matches catalog names carrying a formulation suffix", () => {
    expect(lookupPretreatProduct("Termidor SC 20 oz")?.label).toBe("Termidor SC");
    expect(lookupPretreatProduct("Talstar P Professional")?.label).toBe("Talstar P");
  });

  it("matches LESCO Crosscheck Plus, the house bifenthrin (label pages 29-32: 0.06%)", () => {
    expect(lookupPretreatProduct("LESCO Crosscheck Plus")).toMatchObject({
      label: "LESCO Crosscheck Plus",
      kind: "soil_liquid",
      concentrationPct: "0.060",
      concentrateOzPerGal: 1.0,
    });
    expect(computePretreatChemistry({ productName: "lesco crosscheck plus", squareFootage: "1,800", linearFeet: "220", foundationType: "Slab-on-grade", trenchDepthFt: "0.5" }))
      .toMatchObject({
        status: "ok",
        concentrationPct: "0.060",
        gallons: 224,
        concentrateOz: 224,
        concentrateNote: "~224 fl oz concentrate at 1 fl oz/gal",
      });
  });

  it("matches Taurus SC at standard 0.06% pre-construction soil dilution", () => {
    expect(lookupPretreatProduct("Taurus SC")).toMatchObject({
      label: "Taurus SC",
      kind: "soil_liquid",
      concentrationPct: "0.060",
      concentrateOzPerGal: 0.8,
    });
    expect(computePretreatChemistry({ productName: "Taurus SC", squareFootage: "2400" })).toMatchObject({
      status: "ok",
      concentrationPct: "0.060",
      gallons: 240,
      concentrateOz: 192,
      concentrateNote: "~192 fl oz concentrate at 0.8 fl oz/gal",
    });
  });

  it("works out Navigator SC exactly as Taurus SC (the same fipronil and label volumes)", () => {
    const work = (productName) => computePretreatChemistry({ productName, squareFootage: "2400" });
    expect(lookupPretreatProduct("Navigator SC")).toMatchObject({ label: "Navigator SC", concentrationPct: "0.060", concentrateOzPerGal: 0.8 });
    expect(work("Navigator SC")).toEqual(work("Taurus SC"));
  });

  it("does not match unrelated products or prefixes without a word break", () => {
    expect(lookupPretreatProduct("Termidor HE")).toBeNull();
    expect(lookupPretreatProduct("")).toBeNull();
    expect(lookupPretreatProduct(null)).toBeNull();
  });
});

describe("computePretreatChemistry", () => {
  it("returns unknown_product for blank or unrecognized products", () => {
    expect(computePretreatChemistry({ productName: "" }).status).toBe("unknown_product");
    expect(computePretreatChemistry({ productName: "Unknown Chem" }).status).toBe("unknown_product");
    expect(computePretreatChemistry().status).toBe("unknown_product");
  });

  it("flags Trelona bait and Bora-Care (wood treatment) as not applicable", () => {
    // The catalog seeds "Trelona ATBS" (+ suffixed variants); ATBB is the
    // free-text alias. All must resolve — an unrecognized bait name would
    // skip the not-applicable force-clear and leave stale liquid chemistry.
    for (const name of ["Trelona ATBS", "Trelona ATBS Bait Station", "Trelona ATBS RFID", "Trelona ATBB"]) {
      const bait = computePretreatChemistry({ productName: name, squareFootage: "2000" });
      expect(bait.status).toBe("not_applicable");
      expect(bait.kind).toBe("bait");
      expect(bait.note).toMatch(/bait system/i);
    }

    const wood = computePretreatChemistry({ productName: "Bora-Care" });
    expect(wood.status).toBe("not_applicable");
    expect(wood.kind).toBe("wood_treatment");
  });

  it("computes horizontal-only gallons at 1 gal per 10 sq ft", () => {
    const result = computePretreatChemistry({ productName: "Termidor SC", squareFootage: "2400" });
    expect(result.status).toBe("ok");
    expect(result.concentrationPct).toBe("0.060");
    expect(result.gallons).toBe(240);
    expect(result.gallonsText).toBe("240");
    expect(result.verticalGallons).toBe(0);
  });

  it("computes vertical gallons at 4 gal per 10 LF per ft of depth", () => {
    const result = computePretreatChemistry({
      productName: "Talstar P",
      linearFeet: "150",
      foundationType: "Slab-on-grade",
      trenchDepthFt: "1.5",
    });
    expect(result.status).toBe("ok");
    expect(result.concentrationPct).toBe("0.060");
    expect(result.gallons).toBe(90); // 150/10 * 4 * 1.5
  });

  it("converts inch trench-depth notation to feet instead of reading it as feet", () => {
    for (const notation of ["6 in", '6"', "6-inch", "6in."]) {
      const result = computePretreatChemistry({
        productName: "Termidor SC",
        linearFeet: "100",
        foundationType: "Slab-on-grade",
        trenchDepthFt: notation,
      });
      expect(result.verticalGallons).toBe(20); // 100/10 * 4 * 0.5, NOT 6 ft
    }
    const feet = computePretreatChemistry({
      productName: "Termidor SC",
      linearFeet: "100",
      foundationType: "Slab-on-grade",
      trenchDepthFt: "1.5 ft",
    });
    expect(feet.verticalGallons).toBe(60); // explicit ft stays feet
    const leadingDot = computePretreatChemistry({
      productName: "Termidor SC",
      linearFeet: "100",
      foundationType: "Slab-on-grade",
      trenchDepthFt: ".5",
    });
    expect(leadingDot.verticalGallons).toBe(20); // half a foot, NOT 5 ft
  });

  it("puts LESCO Crosscheck Plus at 0.12% on the label chart's half volume, horizontal and vertical", () => {
    // Label page 31, Volume Adjustment Chart: 0.06% = 1 gal / 10 sq ft and 4 gal / 10 LF; 0.12% = 0.5 gal and 2 gal.
    // Every value the certificate prints as 0.12 (new-construction-warranty.js withoutUnit + the amount check).
    for (const typed of ["0.12", "0.120", "0.12%", " 0.12 % ", ".12", "0.12% dilution"]) {
      const result = computePretreatChemistry({
        productName: "LESCO Crosscheck Plus",
        squareFootage: "1,800",
        linearFeet: "220",
        foundationType: "Slab-on-grade",
        trenchDepthFt: "0.5",
        concentrationPct: typed,
      });
      expect(result).toMatchObject({
        status: "ok",
        concentrationPct: "0.060", // the auto-fill value stays the label standard
        volumeAdjusted: true,
        horizontalGallons: 90,
        verticalGallons: 22,
        gallons: 112,
        gallonsText: "112",
        concentrateOz: 224,
        concentrateNote: "~224 fl oz concentrate at 2 fl oz/gal",
      });
      expect(result.note).toBe(
        "90 gal horizontal (0.5 gal / 10 sq ft, the label's 0.12% volume adjustment)"
          + " + 22 gal vertical (2 gal / 10 LF per ft of depth, the label's 0.12% volume adjustment)",
      );
    }
  });

  it("keeps the labeled volume at any other dilution, and for products whose chart was not read", () => {
    // Another dilution, or text the certificate cannot print as one number (another unit, a range), keeps the labeled volume.
    for (const typed of [undefined, "", "0.060", "0.06", "0.1", "0.125", "1.2", "12", "0.12 fl oz/gal", "0.12-0.125", "0.12%-0.125%"]) {
      expect(computePretreatChemistry({
        productName: "LESCO Crosscheck Plus",
        linearFeet: "200",
        foundationType: "Slab-on-grade",
        trenchDepthFt: "1",
        concentrationPct: typed,
      })).toMatchObject({ volumeAdjusted: false, verticalGallons: 80, gallons: 80 });
    }
    for (const productName of ["Talstar P", "Termidor SC", "Taurus SC", "Premise 2"]) {
      expect(computePretreatChemistry({
        productName,
        linearFeet: "200",
        foundationType: "Slab-on-grade",
        trenchDepthFt: "1",
        concentrationPct: "0.12",
      })).toMatchObject({ volumeAdjusted: false, gallons: 80, concentrateOz: null, concentrateNote: null });
    }
    expect(computePretreatChemistry({
      productName: "LESCO Crosscheck Plus",
      squareFootage: "2400",
      concentrationPct: "0.1",
    })).toMatchObject({ volumeAdjusted: false, gallons: 240, concentrateOz: null, concentrateNote: null });
  });

  it("gives no gallons for a run of soil until its foundation and depth are confirmed", () => {
    const run = { productName: "Premise 2", squareFootage: "1,500 sq ft", linearFeet: "220 LF" };
    for (const missing of [{}, { trenchDepthFt: "1" }, { foundationType: "Slab-on-grade" }]) {
      expect(computePretreatChemistry({ ...run, ...missing })).toMatchObject({
        status: "ok", concentrationPct: "0.050", needsDepth: true, gallons: null, gallonsText: "", note: NEEDS_DEPTH_NOTE,
      });
    }
    expect(computePretreatChemistry({ ...run, foundationType: "Slab-on-grade", trenchDepthFt: "1" }))
      .toMatchObject({ needsDepth: false, horizontalGallons: 150, verticalGallons: 88, gallons: 238 });
  });

  it("returns concentration with null gallons when no dimensions are entered", () => {
    const result = computePretreatChemistry({ productName: "Termidor SC" });
    expect(result.status).toBe("ok");
    expect(result.concentrationPct).toBe("0.060");
    expect(result.gallons).toBeNull();
    expect(result.gallonsText).toBe("");
  });

  it("ignores zero and non-numeric dimensions", () => {
    const result = computePretreatChemistry({
      productName: "Termidor SC",
      squareFootage: "0",
      linearFeet: "TBD",
    });
    expect(result.gallons).toBeNull();
  });

  it("rounds fractional gallons to one decimal", () => {
    const result = computePretreatChemistry({ productName: "Termidor SC", squareFootage: "1234" });
    expect(result.gallons).toBe(123.4);
    expect(result.gallonsText).toBe("123.4");
  });
});
