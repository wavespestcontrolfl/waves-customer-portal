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
    expect(mix.fills).toEqual([{ gallons: 110, ounces: 88 }, { gallons: 110, ounces: 88 }, { gallons: 52, ounces: 41.6 }]);
    expect(mix.ounces).toBeCloseTo(217.6);
  });

  it("uses the backpack for 10 gallons or less, and the tank for more", () => {
    const small = pretreatMix(TERMIDOR, "Slab", { area: "100" });
    expect(small.sprayer.name).toBe("FlowZone #2 or #3");
    expect(small.fills.map(({ gallons, ounces }) => [gallons, +ounces.toFixed(1)])).toEqual([[4, 3.2], [4, 3.2], [2, 1.6]]);
    expect(pretreatMix(TERMIDOR, "Slab", { area: "81" }).fills.map(({ gallons }) => +gallons.toFixed(2))).toEqual([4, 2.05, 2.05]);
    expect(pretreatMix(TERMIDOR, "Slab", { area: "101" }).sprayer.name).toBe("Tank #2");
  });

  it("shares a small last fill with the one before it", () => {
    const { fills } = pretreatMix(TERMIDOR, "Slab", { area: "1101" });
    expect(fills.map(({ gallons, ounces }) => [+gallons.toFixed(2), ounces])).toEqual([[55.05, 44.1], [55.05, 44.1]]);
  });

  it("is never weaker than the label, never much stronger, and adds up to the job", () => {
    for (let area = 10; area < 3500; area += 1) {
      for (const [product, rate] of [[TERMIDOR, 0.8], [CROSSCHECK, 1]]) {
        const { gallons, fills } = pretreatMix(product, "Slab", { area: String(area) });
        const strengths = fills.map((fill) => fill.ounces / fill.gallons / rate);
        expect(Math.min(...strengths)).toBeGreaterThanOrEqual(1 - 1e-6);
        expect(Math.max(...strengths)).toBeLessThan(1.08);
        expect(fills.reduce((sum, fill) => sum + fill.gallons, 0)).toBeCloseTo(gallons, 1);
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

  it("covers a slab's thick edge, and only on a slab", () => {
    show();
    tab("Mix");
    expect(card("Add to the total").getByText("Sides of a thick edge trench")).toBeInTheDocument();
    tab("Spray");
    expect(card("Amounts").getByText("Thick edge trench").closest("li")).toHaveTextContent("1 gal per 10 sq ft");
    expect(card("Where").getByText("Thick edge: bottom and sides of the edge trench")).toBeInTheDocument();
    expect(card("Where").getByText("Never below the thick edge")).toBeInTheDocument();
    for (const job of ["Footers", "Outside"]) {
      tab(job);
      expect(screen.queryByText(/thick edge/i)).toBeNull();
    }
  });

  it("opens how to run the pump, or the backpack on a small job", () => {
    const steps = (line) => [{ title: "Start", lines: [line], ordered: true }];
    show({ slabSqFt: 2000, steps: { pump: steps("Check the pump oil."), backpack: steps("Put in a charged battery.") } });
    expect(screen.queryByRole("button", { name: "Tank #2" })).toBeNull();
    fireEvent.click(card("Spray").getByRole("button", { name: "Udor KAPPA-18/12-HP pump" }));
    const page = screen.getByRole("dialog", { name: "Udor KAPPA-18/12-HP pump" });
    expect(page).toHaveTextContent("Check the pump oil.");
    fireEvent.click(within(page).getByRole("button", { name: "Close" }));
    tab("Mix"); type("Slab sq ft", "100"); tab("Bring");
    fireEvent.click(card("Spray").getByRole("button", { name: /^FlowZone #2 or #3/ }));
    expect(screen.getByRole("dialog", { name: "FlowZone #2 or #3" })).toHaveTextContent("Put in a charged battery.");
  });

  it("gives no amounts for a product that is not cleared", () => {
    show({ products: [], notReady: "LESCO Crosscheck Plus" });
    expect(screen.getByRole("alert")).toHaveTextContent("Call the office before you mix");
    expect(screen.queryByRole("tab")).toBeNull();
  });
});
