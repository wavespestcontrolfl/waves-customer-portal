// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import ServiceMixSheet from "./ServiceMixSheet";
import { VisitRatesContext } from "./useVisitRate";
import { keepVisitRates, visitGallonRate } from "../../lib/visit-rates";

beforeEach(() => localStorage.clear());
afterEach(cleanup);

const row = (productId, product, perGallon, epa) => ({ productId, product, perGallon, epa, sprayers: ["bg_1_gal"], sprayVolume: "1 gal per 1,000 sq ft" });
const card = {
  serviceId: "v1", serviceLine: "pest", products: [{ id: "a", name: "Atticus Antapex WSG" }, { id: "g", name: "Gentrol Complete EC3" }],
  protocol: { procedure: { mixRates: [row("a", "Atticus Antapex WSG", { amount: 10, amountMax: 30, unit: "g" }), row("g", "Gentrol Complete EC3", { amount: 2.6, unit: "fl oz" }, "89459-119")].map((one, i) => (i ? { ...one, where: "Same tank as the Antapex" } : one)) } },
};
const open = () => render(<VisitRatesContext.Provider value="v1"><ServiceMixSheet card={card} colors={{}} /></VisitRatesContext.Provider>);

it("keeps what the sheet opened at, then what the technician slid to, for every product of the mix", () => {
  open();
  expect(visitGallonRate("v1", "a")).toEqual({ amount: 20, unit: "g" });
  expect(visitGallonRate("v1", "g")).toEqual({ amount: 2.6, unit: "fl_oz" });
  fireEvent.change(screen.getByRole("slider"), { target: { value: "2" } });
  expect(visitGallonRate("v1", "a")).toEqual({ amount: 30, unit: "g" });
  expect(visitGallonRate("v1", "g")).toEqual({ amount: 5.2, unit: "fl_oz" });
  cleanup();
  open();
  expect(screen.getByRole("slider").value).toBe("2");
});

it("the same mix open twice moves together, so the visit shows what the finish records", () => {
  render(<VisitRatesContext.Provider value="v1"><ServiceMixSheet card={card} colors={{}} /><ServiceMixSheet card={card} colors={{}} /></VisitRatesContext.Provider>);
  const [onVisit, over] = screen.getAllByRole("slider");
  fireEvent.change(over, { target: { value: "2" } });
  expect(onVisit.value).toBe("2");
  expect(screen.getAllByText("Add 30 g")).toHaveLength(2);
  fireEvent.change(onVisit, { target: { value: "0" } });
  expect(over.value).toBe("0");
  expect(visitGallonRate("v1", "a")).toEqual({ amount: 10, unit: "g" });
});

it("another visit's change moves nothing here", () => {
  open();
  keepVisitRates("v2", { a: { label: "High", amount: 30, unit: "g", per: "gallon" } }, true);
  expect(screen.getByRole("slider").value).toBe("1");
});
