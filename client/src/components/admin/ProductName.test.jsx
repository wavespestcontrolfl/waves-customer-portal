// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import ProductName, { OrderProductContext } from "./ProductName";

afterEach(cleanup);
const show = (product) => render(<OrderProductContext.Provider value={(p) => <button type="button">Order {p.name}</button>}><ProductName product={{ id: "p1", name: "DiPel PRO DF", order: { quantity: 1 }, ...product }} /></OrderProductContext.Provider>);

it("offers Order on a product with plenty in stock", () => {
  show({ onHand: 40 });
  expect(screen.getByRole("button", { name: "Order DiPel PRO DF" })).toBeInTheDocument();
  expect(screen.queryByText("Low stock")).toBeNull();
});

it("says a stock problem beside Order", () => {
  show({ onHand: 1, lowStock: true });
  expect(screen.getByText("Low stock")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Order DiPel PRO DF" })).toBeInTheDocument();
});
