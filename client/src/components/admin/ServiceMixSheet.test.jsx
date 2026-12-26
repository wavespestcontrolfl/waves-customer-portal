// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import React from "react";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import ServiceMixSheet from "./ServiceMixSheet";
import protocols from "../../../../server/config/protocols.json";

afterEach(cleanup);

const idOf = (name) => name.toLowerCase().replace(/\W+/g, "-");
function show(program, visit) {
  const mixRates = protocols[program].visits.find((one) => String(one.visit) === String(visit)).mixRates.map((row) => ({ ...row, productId: idOf(row.product) }));
  const products = mixRates.map(({ product }) => ({ id: idOf(product), name: product, verdict: "ok" }));
  render(<ServiceMixSheet colors={{}} card={{ serviceLine: program, products, protocol: { procedure: { mixRates }, addons: [] } }} />);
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
