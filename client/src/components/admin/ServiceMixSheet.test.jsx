// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import ServiceMixSheet from "./ServiceMixSheet";
import { VisitRatesContext } from "./useVisitRate";
import { visitGallonRate } from "../../lib/visit-rates";
import { visitProductRates } from "../../lib/visit-product-rates";
import { mixTable } from "../../lib/protocol-mix-amounts";
import protocols from "../../../../server/config/protocols.json";

afterEach(cleanup);

const idOf = (name) => name.toLowerCase().replace(/\W+/g, "-");
function show(program, visit, visitId = null) {
  const { forPest, ...plan } = protocols[program].visits.find((one) => String(one.visit) === String(visit));
  const mixRates = plan.mixRates.map((row) => ({ ...row, productId: idOf(row.product) }));
  const products = mixRates.map(({ product }) => ({ id: idOf(product), name: product, verdict: "ok" }));
  render(<VisitRatesContext.Provider value={visitId}><ServiceMixSheet colors={{}} card={{ serviceLine: program, products, protocol: { procedure: { mixRates, forPest }, addons: [] } }} /></VisitRatesContext.Provider>);
}
const mixes = () => screen.getAllByRole("heading", { name: /^Mix/ }).map((title) => within(title.closest("section")).getAllByText(/^Add /).map((amount) => amount.textContent));

it("bed bug: the mattress spray and the one that never goes on a mattress are two mixes", () => {
  show("bed_bug", 2);
  expect(mixes()).toEqual([["Add 13 fl oz"], ["Add 20 g"]]);
  cleanup();
  show("bed_bug", 3);
  expect(mixes()).toHaveLength(2);
});

it("products the program puts in one tank stay one mix", () => {
  for (const [program, visit] of [["cockroach", 1], ["flea", 1], ["mosquito", 1], ["pest", 4]]) {
    show(program, visit);
    expect(mixes(), `${program} ${visit}`).toEqual([[expect.any(String), expect.any(String)]]);
    cleanup();
  }
});

it("a wasp nest, its residual and carpenter bee wood are never one tank, nor are a roach job's inside and outside sprays", () => {
  show("bee_wasp", 1);
  expect(mixes().every((mix) => mix.length === 1)).toBe(true);
  cleanup();
  show("cockroach", 2);
  expect(mixes().every((mix) => mix.length === 1)).toBe(true);
});

it("a termite stop keeps its product cards: the work order names one product", () => {
  render(<ServiceMixSheet colors={{}} card={{ serviceLine: "termite", products: [], protocol: {} }}>cards</ServiceMixSheet>);
  expect(screen.getByText("cards")).toBeInTheDocument();
});

it("every mix says the gallons its amounts are for, and how a product is let down when the program says so", () => {
  show("mosquito", 1);
  expect(screen.getByText("Amounts for 3.7 gal.")).toBeInTheDocument();
  expect(screen.getByText(/^1 gal per 1,500 sq ft/)).toBeInTheDocument();
  cleanup();
  show("bed_bug", 2);
  expect(screen.getByText("Amounts for 1 gal.")).toBeInTheDocument();
  expect(screen.getByText("1 gal covers 1,000 sq ft.")).toBeInTheDocument();
  expect(screen.getByText("13 fl oz plus 115 fl oz of water makes 1 gal")).toBeInTheDocument();
});

describe("a pest re-service where the customer mentioned spiders", () => {
  const section = (name) => within(screen.getByRole("heading", { name }).closest("section"));
  const amounts = (name) => section(name).getAllByText(/^Add /).map((one) => one.textContent);
  const slideTo = (name, at) => fireEvent.change(section(name).getByRole("slider"), { target: { value: String(at) } });
  const tank = (name, size) => fireEvent.click(section(name).getByRole("button", { name: `${size} gal` }));
  const NAMES = ["Onslaught FastCap", "Demand CS", /Crosscheck/i];
  beforeEach(() => localStorage.clear());

  it("each product is its own section, and only Crosscheck brings the surfactant", () => {
    show("pest", 7);
    expect(screen.getByText("They mentioned spiders. Use one of these. Never mix them.")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /^Mix/ })).toBeNull();
    expect(NAMES.map((name) => amounts(name).length)).toEqual([1, 1, 2]);
    expect(section(/Crosscheck/i).getByText(/Surfactant/i)).toBeInTheDocument();
  });

  it.each([
    [NAMES[0], ["0.5", "1"], ["1.34", "2", "2.66"], "0.5"],
    [NAMES[1], ["0.2", "0.4", "0.8"], ["0.53", "1.07", "2.13"], "0.4"],
    [NAMES[2], ["0.33", "0.5", "1"], ["0.88", "1.33", "2.66"], "0.5"],
  ])("%s has the owner's amounts in both tanks", (name, one, four, start) => {
    show("pest", 7);
    expect(amounts(name)[0]).toBe(`Add ${start} fl oz`);
    for (const [size, list] of [[1, one], [4, four]]) {
      tank(name, size);
      list.forEach((amount, at) => { slideTo(name, at); expect(amounts(name)[0]).toBe(`Add ${amount} fl oz`); });
      expect(section(name).getByRole("alert")).toBeInTheDocument();
    }
  });

  it("changing the tank keeps that tank's strength for the finish, leaves the others alone, and opens there again", () => {
    show("pest", 7, "visit-1");
    const kept = (product) => visitGallonRate("visit-1", idOf(product))?.amount;
    expect(kept("Demand CS")).toBe(0.4);
    tank("Demand CS", 4);
    expect(kept("Demand CS")).toBe(0.2675);
    expect(kept("LESCO Crosscheck Plus")).toBe(0.5);
    cleanup();
    show("pest", 7, "visit-1");
    expect(amounts("Demand CS")).toEqual(["Add 1.07 fl oz"]);
  });

  it("the product details, the Ask context and the protocol table give the tank's own amounts too", () => {
    const [onslaught] = protocols.pest.visits.find(({ visit }) => visit === 7).mixRates;
    const [{ amounts }] = visitProductRates({ procedure: { mixRates: [{ ...onslaught, productId: "o" }] } }, { id: "o", name: onslaught.product });
    expect(amounts).toEqual(["0.5 – 1 fl oz in 1 gal", "1.34 – 2.66 fl oz in 4 gal"]);
    expect(mixTable([onslaught]).rows[0].amounts).toEqual({ bg_1_gal: "0.5 to 1 fl oz", flowzone_4_gal: "1.34 to 2.66 fl oz" });
  });
});
