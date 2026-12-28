// @vitest-environment jsdom
import React from "react";
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import ProtocolMixTable from "./ProtocolMixTable";
import { genericFirst } from "@generic-first";
import { splitProtocolStepProduct } from "../../lib/approved-product-generics";

describe("ProtocolMixTable approved generic display", () => {
  it("renders approved generic name beside the brand name without altering product label", () => {
    render(
      <ProtocolMixTable
        mixRates={[
          {
            product: "Taurus SC",
            generic: "Navigator SC",
            where: "Outside: foundation band",
            perGallon: { amount: 0.4, unit: "fl oz" },
            sprayers: ["bg_1_gal", "flowzone_4_gal"],
            sprayVolume: "2 qt per 160 linear ft",
            epa: "53883-279",
          },
          {
            product: "Atticus Antapex WSG",
            generic: "formerly Alpine WSG",
            where: "Inside: cracks and crevices",
            perGallon: { amount: 10, unit: "g" },
            sprayers: ["bg_1_gal", "flowzone_4_gal"],
            sprayVolume: "1 gal per 1,000 sq ft",
            epa: "91234-401",
          },
          {
            product: "LESCO Crosscheck Plus",
            where: "Outside: perimeter band",
            perGallon: { amount: 0.625, unit: "fl oz" },
            sprayers: ["bg_1_gal", "flowzone_4_gal"],
            sprayVolume: "about 1.5 gal per 1,000 sq ft",
            epa: "10404-120",
          },
        ]}
      />,
    );

    expect(screen.getByText("Navigator SC")).toBeTruthy();
    expect(screen.getByText(/\(or Taurus SC\)/)).toBeTruthy();
    expect(screen.getByText("Atticus Antapex WSG")).toBeTruthy();
    expect(screen.getByText(/\(formerly Alpine WSG\)/)).toBeTruthy();
    expect(screen.queryByText(/or formerly/i)).toBeNull();
    expect(screen.getByText("LESCO Crosscheck Plus")).toBeTruthy();
    expect(screen.queryByText(/\(or \)/)).toBeNull();
  });

  it("renders spreader dial text on granular mix rows", () => {
    render(
      <ProtocolMixTable
        mixRates={[
          {
            product: "Topchoice Granular Insecticide",
            where: "Full lawn",
            dose: "2 lb per 1,000 sq ft",
            spreader: { text: "Spreader: LESCO #8, start number. Weigh test at first use." },
          },
        ]}
      />,
    );

    expect(screen.getByText("Spreader: LESCO #8, start number. Weigh test at first use.")).toBeTruthy();
  });

  it("splits lawn protocol steps cleanly for generic display", () => {
    expect(genericFirst("Taurus SC", "Navigator SC")).toEqual({ name: "Navigator SC", tag: " (or Taurus SC)", swapped: true });
    expect(genericFirst("Atticus Antapex WSG", "formerly Alpine WSG")).toEqual({ name: "Atticus Antapex WSG", tag: " (formerly Alpine WSG)", swapped: false });
    expect(genericFirst("Velista", null)).toEqual({ name: "Velista", tag: "", swapped: false });
    expect(splitProtocolStepProduct("Artavia 2 SC (Azoxy) — active large patch, mapped areas")).toEqual({
      name: "Azoxy 2SC Select", tag: " (or Artavia 2 SC)", swapped: true, rest: " — active large patch, mapped areas",
    });
    // Same strength, rates and sites on both labels (EPA 91234-365, 100-1489): Asenra first, special order or not.
    expect(splitProtocolStepProduct("Acelepryn Insecticide — caterpillars, recheck in 7 days")).toEqual({
      name: "Atticus Asenra SC",
      swapped: true,
      tag: " (or Acelepryn Insecticide)",
      rest: " — caterpillars, recheck in 7 days",
    });
    expect(splitProtocolStepProduct("Walk the lawn and scout for insects")).toBeNull();
    // Headway stays first: the line prints Headway's rate, and Strobe Pro's is not the same.
    // Apr/Oct Headway backpack Take-All steps render approved generic "(or Quali-Pro Strobe Pro SC)" (EPA 53883-418)
    // and never "(or AzProp Select)" (EPA 89442-41 handheld cap).
    expect(splitProtocolStepProduct("Headway Fungicide — mapped take-all areas, second spring application, 3 fl oz per 1,000 sq ft in 5 gal of water, 30 days after the first application (UF FAWN / GreenCast 2-inch soil temp 80 to 86 F)")).toEqual({
      name: "Headway Fungicide",
      swapped: false,
      tag: " (or Quali-Pro Strobe Pro SC)",
      rest: " — mapped take-all areas, second spring application, 3 fl oz per 1,000 sq ft in 5 gal of water, 30 days after the first application (UF FAWN / GreenCast 2-inch soil temp 80 to 86 F)",
    });
    expect(splitProtocolStepProduct("Headway Fungicide — mapped take-all areas, second fall application, 3 fl oz per 1,000 sq ft in 5 gal of water, 30 days after the first application (UF FAWN / GreenCast 2-inch soil temp 80 to 86 F)")).toEqual({
      name: "Headway Fungicide",
      swapped: false,
      tag: " (or Quali-Pro Strobe Pro SC)",
      rest: " — mapped take-all areas, second fall application, 3 fl oz per 1,000 sq ft in 5 gal of water, 30 days after the first application (UF FAWN / GreenCast 2-inch soil temp 80 to 86 F)",
    });
  });
});
