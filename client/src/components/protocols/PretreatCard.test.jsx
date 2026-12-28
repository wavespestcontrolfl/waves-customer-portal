// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import PretreatCard, { pretreatMix } from "./PretreatCard";

afterEach(cleanup);
const TERMIDOR = { name: "Termidor SC", epa: "7969-210", psi: "25 PSI or less", pipes: "1 gal per sq ft", openTrench: false, cover: "Contractor covers the soil", avoid: [["Where it can run into a drain or water"]] };
const CROSSCHECK = { name: "LESCO Crosscheck Plus", epa: "10404-120", psi: "Under 50 PSI", pipes: "4 gal per 10 ft, per ft deep", openTrench: true, cover: "Tell the contractor in writing", avoid: [["Near a storm drain", "Within 10 ft"]] };
const show = (over) => render(<PretreatCard card={{ slabSqFt: null, products: [TERMIDOR], pictures: {}, ...over }} />);
const tab = (name) => fireEvent.click(screen.getByRole("tab", { name }));
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const card = (title) => within(screen.getByRole("region", { name: title }));

describe("the mix", () => {
  it("counts the slab and the footers, and fills Tank #2 as often as it takes", () => {
    const mix = pretreatMix(TERMIDOR, "Slab", { area: "2,000", feet: "180", depth: "1" });
    expect(mix.gallons).toBe(272);
    expect(mix.sprayer.name).toBe("Tank #2");
    expect(mix.fills).toEqual([{ gallons: 110, ounces: 88 }, { gallons: 110, ounces: 88 }, { gallons: 52, ounces: 42 }]);
    expect(mix.ounces).toBe(218);
  });

  it("uses the backpack for 10 gallons or less, and the tank for more", () => {
    const small = pretreatMix(TERMIDOR, "Slab", { area: "100" });
    expect(small.sprayer.name).toBe("FlowZone #2 or #3");
    expect(small.fills.map(({ gallons, ounces }) => [gallons, +ounces.toFixed(1)])).toEqual([[4, 3.2], [4, 3.2], [2, 1.6]]);
    expect(pretreatMix(TERMIDOR, "Slab", { area: "101" }).sprayer.name).toBe("Tank #2");
  });

  it("is never weaker than the label", () => {
    for (let area = 5; area < 3000; area += 7) {
      for (const [product, rate] of [[TERMIDOR, 0.8], [CROSSCHECK, 1]]) {
        for (const { gallons, ounces } of pretreatMix(product, "Slab", { area: String(area) }).fills) expect(ounces).toBeGreaterThanOrEqual(gallons * rate - 1e-6);
      }
    }
  });

  it("gives no amount for a footer until its depth is in", () => {
    expect(pretreatMix(TERMIDOR, "Footers", { feet: "180" })).toMatchObject({ gallons: null, fills: [] });
  });

  it("counts an open trench only for a product whose label lists it", () => {
    expect(pretreatMix(CROSSCHECK, "Footers", { area: "200" }).gallons).toBe(20);
    expect(pretreatMix(TERMIDOR, "Footers", { area: "200" }).gallons).toBeNull();
  });
});

describe("the card", () => {
  it("starts on what to bring, with the slab size the estimate sold", () => {
    show({ slabSqFt: 2000 });
    expect(card("Spray").getByText("160 fl oz")).toBeInTheDocument();
    tab("Mix");
    expect(screen.getByLabelText("Slab sq ft")).toHaveValue("2000");
  });

  it("walks through the steps with one button, and has none on the last", () => {
    show();
    for (const step of ["Check", "Mix", "Spray", "Finish"]) {
      fireEvent.click(screen.getByRole("button", { name: step }));
      expect(screen.getByRole("tab", { name: step })).toHaveAttribute("aria-selected", "true");
    }
    expect(screen.queryByRole("button", { name: "Finish" })).toBeNull();
  });

  it("asks for a poured footer first, and only for a footer's own sizes", () => {
    show();
    tab("Footers"); tab("Check");
    expect(card("Job").getAllByRole("listitem")[0]).toHaveTextContent("Footer is poured");
    tab("Mix");
    expect(screen.queryByLabelText("Slab sq ft")).toBeNull();
    expect(screen.queryByLabelText("Trench sq ft")).toBeNull();
  });

  it("keeps each job's sizes apart", () => {
    show();
    tab("Footers"); tab("Mix"); type("Footer ft", "180"); type("Depth ft", "1");
    expect(card("Mix").getByText("72 gal")).toBeInTheDocument();
    tab("Outside");
    expect(screen.getByLabelText("Wall ft")).toHaveValue("");
    tab("Footers");
    expect(screen.getByLabelText("Footer ft")).toHaveValue("180");
  });

  it("takes its limits from the product picked", () => {
    show({ products: [TERMIDOR, CROSSCHECK] });
    fireEvent.change(screen.getByLabelText("Product"), { target: { value: CROSSCHECK.name } });
    tab("Check");
    expect(screen.getByText("Near a storm drain")).toBeInTheDocument();
    tab("Spray");
    expect(card("Settings").getByText("Under 50 PSI")).toBeInTheDocument();
    tab("Outside");
    expect(card("Settings").getByText("25 PSI or less")).toBeInTheDocument();
  });

  it("gives no amounts for a product that is not cleared", () => {
    show({ products: [], notReady: "LESCO Crosscheck Plus" });
    expect(screen.getByRole("alert")).toHaveTextContent("Call the office before you mix");
    expect(screen.queryByRole("tab")).toBeNull();
  });
});
