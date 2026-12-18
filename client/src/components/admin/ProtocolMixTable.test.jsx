// @vitest-environment jsdom
import React from "react";
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import ProtocolMixTable from "./ProtocolMixTable";
import { formatGenericTag, splitProtocolStepProduct } from "../../lib/approved-product-generics";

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

    expect(screen.getByText("Taurus SC")).toBeTruthy();
    expect(screen.getByText(/\(or Navigator SC\)/)).toBeTruthy();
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
    expect(formatGenericTag("Navigator SC")).toBe(" (or Navigator SC)");
    expect(formatGenericTag("formerly Alpine WSG")).toBe(" (formerly Alpine WSG)");
    expect(splitProtocolStepProduct("Acelepryn Insecticide — caterpillars, recheck in 7 days")).toEqual({
      product: "Acelepryn Insecticide",
      genericTag: " (or Atticus Asenra SC)",
      rest: " — caterpillars, recheck in 7 days",
    });
    expect(splitProtocolStepProduct("Walk the lawn and scout for insects")).toBeNull();
    // Apr/Oct Headway backpack Take-All steps render approved generic "(or Quali-Pro Strobe Pro SC)" (EPA 53883-418)
    // and never "(or AzProp Select)" (EPA 89442-41 handheld cap).
    expect(splitProtocolStepProduct("Headway Fungicide — mapped take-all areas, second spring application, 3 fl oz per 1,000 sq ft in 5 gal of water, 30 days after the first application (UF FAWN / GreenCast 2-inch soil temp 80 to 86 F)")).toEqual({
      product: "Headway Fungicide",
      genericTag: " (or Quali-Pro Strobe Pro SC)",
      rest: " — mapped take-all areas, second spring application, 3 fl oz per 1,000 sq ft in 5 gal of water, 30 days after the first application (UF FAWN / GreenCast 2-inch soil temp 80 to 86 F)",
    });
    expect(splitProtocolStepProduct("Headway Fungicide — mapped take-all areas, second fall application, 3 fl oz per 1,000 sq ft in 5 gal of water, 30 days after the first application (UF FAWN / GreenCast 2-inch soil temp 80 to 86 F)")).toEqual({
      product: "Headway Fungicide",
      genericTag: " (or Quali-Pro Strobe Pro SC)",
      rest: " — mapped take-all areas, second fall application, 3 fl oz per 1,000 sq ft in 5 gal of water, 30 days after the first application (UF FAWN / GreenCast 2-inch soil temp 80 to 86 F)",
    });
  });
});
