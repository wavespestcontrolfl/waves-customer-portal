// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import HomePublicRecord, { publicRecordRows } from "./HomePublicRecord";

afterEach(() => cleanup());
const SectionTitle = ({ children }) => <h3>{children}</h3>;
const FULL = {
  propertyId: "p1", isPrimary: true, address: "200 Sample Trail", homeSqft: 2010, stories: 1, linearFt: 212, lotSqft: 9000, pavedSqft: 1200, units: 1,
  yearBuilt: 2004, wallType: "CBS", foundation: "SLAB", roofType: "TILE", pool: true, poolPermit: { issuedAt: "2026-12-15", status: "Closed" },
  openPoolPermit: false, waterType: "CANAL_ADJACENT", floodZone: "AE", floodRisk: true,
};

it("says each fact in plain words with its unit", () => {
  expect(publicRecordRows(FULL)).toEqual([
    ["Home", "2,010 sq ft, 1 floor"], ["Around the home", "212 ft"], ["Lot size", "9,000 sq ft"], ["Paved", "1,200 sq ft"], ["Built", 2004],
    ["Walls", "Block"], ["Foundation", "Slab"], ["Roof", "Tile"], ["Pool", "Yes"], ["Pool permit", "Dec 15, 2026, closed"],
    ["Water within 50 ft", "Canal"], ["Flood zone", "AE"],
  ]);
});

it("leaves out what is not known, what is normal and what the office has on file", () => {
  expect(publicRecordRows({ ...FULL, wallType: null, stories: null, floodRisk: false, floodZone: "X", waterType: null, poolPermit: null }, { lot: 8800, pool: true }).map(([label, value]) => `${label}: ${value}`))
    .toEqual(["Home: 2,010 sq ft", "Around the home: 212 ft", "Paved: 1,200 sq ft", "Built: 2004", "Foundation: Slab", "Roof: Tile"]);
  expect(publicRecordRows({ roofType: "CONCRETE ROLLED", openPoolPermit: true, pool: false })).toEqual([["Roof", "Concrete rolled"], ["Pool permit", "Open"]]);
});

it("shows nothing for a home with no facts, and names each home when there are two", () => {
  const { container, rerender } = render(<HomePublicRecord homes={[{ propertyId: "p1", isPrimary: true, address: "200 Sample Trail" }]} SectionTitle={SectionTitle} />);
  expect(container).toBeEmptyDOMElement();
  rerender(<HomePublicRecord homes={[FULL, { propertyId: "p2", address: "9 Example Way", lotSqft: 7000 }]} onFile={{ lot: 8800 }} SectionTitle={SectionTitle} />);
  expect(screen.getByText("200 Sample Trail")).toBeInTheDocument();
  expect(screen.getByText("9 Example Way")).toBeInTheDocument();
  // The office's lot size is the main home's, so the second home still shows its own.
  expect(screen.getAllByText("Lot size")).toHaveLength(1);
  expect(screen.getByText("7,000 sq ft")).toBeInTheDocument();
});
