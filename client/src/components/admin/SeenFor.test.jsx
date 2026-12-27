// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Instructions } from "./MixParts";
import { SeenFor } from "./SeenProducts";
import ServiceMixSheet from "./ServiceMixSheet";
import { VisitRatesContext } from "./useVisitRate";
import { visitGallonRate } from "../../lib/visit-rates";
import protocols from "../../../../server/config/protocols.json";

beforeEach(() => localStorage.clear());

afterEach(cleanup);
const rate = (condition) => [{ where: "Inside", detail: "", tank: false, rules: [], condition, amount: "1 oz" }];
const card = (program, products) => ({ strip: { program }, protocol: { enabled: true }, products: products.map(([name, condition]) => ({ id: name, name, visitRates: rate(condition), line: condition ? `If ${condition}` : "" })) });
const shown = (program, products, names) => { const { container } = render(<div>{SeenFor({ card: card(program, products), names })}</div>); return products.map(([name]) => name).filter((name) => container.textContent.includes(name)); };

it("offers the visit's standing products when it is booked for the pest in the photo", () => {
  expect(shown("German Roach Cleanout", [["Antapex", null], ["Gentrol", null]], ["German cockroach"])).toEqual(["Antapex", "Gentrol"]);
  expect(shown("Bed Bug Treatment", [["Crossfire", null]], ["Bed bug"])).toEqual(["Crossfire"]);
});

it("offers nothing for a pest the visit is not booked for", () => {
  expect(shown("Quarterly Pest Control Service", [["Crosscheck", null]], ["Drywood termite"])).toEqual([]);
  expect(shown("German Roach Cleanout", [["Antapex", null]], ["Stink bug"])).toEqual([]);
});

it("keeps every instruction in view", () => {
  render(<Instructions tech={["Stay 25 ft from water.", "Apply it alone."]} customer={["Keep pets off until dry."]} />);
  for (const text of ["Stay 25 ft from water.", "Apply it alone.", "Tell the customer", "Keep pets off until dry."]) expect(screen.getByText(text)).toBeVisible();
  expect(document.querySelector("details")).toBeNull();
});

it("a spider re-service: a photo of a spider gives the visit's own choices, in the tank picked there, and both sheets keep one strength", () => {
  const { mixRates, forPest } = protocols.pest.visits.find(({ visit }) => visit === 7);
  const rows = mixRates.map((row) => ({ ...row, productId: row.product }));
  const visit = { serviceId: "v7", serviceLine: "pest", strip: { program: "Pest Re-service" }, protocol: { enabled: true, procedure: { mixRates: rows, forPest }, addons: [] }, products: rows.map(({ product }) => ({ id: product, name: product, verdict: "ok" })) };
  const page = (photo) => <VisitRatesContext.Provider value="v7"><ServiceMixSheet card={visit} colors={{}} />{photo && <div data-testid="photo"><SeenFor card={visit} names={["Wolf spider"]} /></div>}</VisitRatesContext.Provider>;
  const { rerender } = render(page(false));
  const own = within(screen.getByRole("heading", { name: "Demand CS" }).closest("section"));
  fireEvent.click(own.getByRole("button", { name: "4 gal" }));
  rerender(page(true));
  const photo = within(screen.getByTestId("photo"));
  expect(photo.getByText("Use one of these. Never mix them.")).toBeVisible();
  expect(photo.getByText("Add 1.07 fl oz in 4 gal")).toBeVisible();
  fireEvent.change(photo.getByRole("slider", { name: /Demand CS/ }), { target: { value: "2" } });
  expect(own.getByText("Add 2.13 fl oz")).toBeVisible();
  expect(visitGallonRate("v7", "Demand CS").amount).toBeCloseTo(0.5325, 3);
});

const antVisit = (taurusYearly) => {
  const { mixRates, forPest } = protocols.pest.visits.find(({ visit }) => visit === 8);
  return { serviceId: "v8", serviceLine: "pest", strip: { program: "Pest Re-service" }, notes: { customerRequest: { text: "Ants in the kitchen" } }, pestSizing: { taurusYearly }, protocol: { enabled: true, procedure: { mixRates: mixRates.map((row) => ({ ...row, productId: row.product })), forPest }, addons: [] }, products: [...new Set(mixRates.map(({ product }) => product))].map((name) => ({ id: name, name, verdict: "ok" })) };
};
const antPage = (visit) => render(<VisitRatesContext.Provider value="v8"><ServiceMixSheet card={visit} colors={{}} /><div data-testid="photo"><SeenFor card={visit} names={["Florida Carpenter Ant"]} /></div></VisitRatesContext.Provider>);

it("an ant re-service: a carpenter ant rate picked in Diagnose turns the visit's sheet to carpenter ants at that rate", () => {
  antPage(antVisit({ count: 0, eligible: true, eligibleHigh: true }));
  const inside = within(screen.getByRole("heading", { name: "Inside" }).closest("section"));
  expect(inside.getByText("Add 10 g")).toBeVisible();
  fireEvent.change(within(screen.getByTestId("photo")).getByRole("slider", { name: /Antapex/ }), { target: { value: "2" } });
  expect(inside.getByRole("button", { name: /Carpenter ants/ })).toHaveAttribute("aria-pressed", "true");
  expect(inside.getByText("Add 20 g")).toBeVisible();
  expect(visitGallonRate("v8", "Atticus Antapex WSG").amount).toBe(20);
  fireEvent.click(inside.getByRole("button", { name: /House ants/ }));
  expect(inside.getByText("Add 10 g")).toBeVisible();
  expect(visitGallonRate("v8", "Atticus Antapex WSG").amount).toBe(10);
});

it("an ant re-service with no Taurus left this year: Diagnose gives the reason and no amount", () => {
  antPage(antVisit({ count: 4, eligible: false, eligibleHigh: false }));
  const photo = within(screen.getByTestId("photo"));
  expect(photo.getByText("Skip Taurus: yearly label limit reached (4 this year).")).toBeVisible();
  expect(photo.queryByText(/1\.6|3\.2/)).toBeNull();
});
