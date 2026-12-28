// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EquipmentSection from "../schedule/EquipmentSection";
import ServiceMixSheet from "./ServiceMixSheet";
import { VisitRatesContext } from "./useVisitRate";
import { visitGallonRate } from "../../lib/visit-rates";
import { visitProductRates } from "../../lib/visit-product-rates";
import { mixTable } from "../../lib/protocol-mix-amounts";
import protocols from "../../../../server/config/protocols.json";
import { forgetProductPhotos } from "../../lib/productPhotos";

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

it("a roach tank says how long the mix keeps, and no wait of Complete EC3 (owner 2026-12-27)", () => {
  show("cockroach", 1);
  expect(screen.getByText(/Use the mix within 48 hours/)).toBeInTheDocument();
  expect(screen.queryByText(/21 days/)).toBeNull();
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
  expect(screen.getByText("1 gal treats 1,000 sq ft of sprayed area.")).toBeInTheDocument();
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

describe("a pest re-service where the customer mentioned ants", () => {
  const ROOM = { high: 0, low: 1, count: 1, eligible: true, eligibleHigh: true };
  const plan = protocols.pest.visits.find(({ visit }) => visit === 8);
  const showAnts = ({ text = "Ants in the kitchen", taurusYearly = ROOM, visitId = null } = {}) => {
    // The server cuts High from the Taurus row where the year has no room for it (pest-tank-sizing.js).
    const cut = ({ tankSteps: _steps, highNote: _note, ...row }) => ({ ...row, perGallon: { amount: 0.4, unit: "fl oz" } });
    const mixRates = plan.mixRates.map((row) => ({ ...(row.product === "Taurus SC" && !taurusYearly?.eligibleHigh ? cut(row) : row), productId: idOf(row.product) }));
    const products = [...new Set(mixRates.map(({ product }) => product))].map((name) => ({ id: idOf(name), name, verdict: "ok" }));
    render(<VisitRatesContext.Provider value={visitId}><ServiceMixSheet colors={{}} card={{ serviceLine: "pest", products, pestSizing: { taurusYearly }, notes: { customerRequest: { text } }, protocol: { procedure: { mixRates, forPest: "ants" }, addons: [] } }} /></VisitRatesContext.Provider>);
  };
  const side = (name) => within(screen.getByRole("heading", { name }).closest("section"));
  const amount = (name) => side(name).getByText(/^Add /).textContent;
  const slide = (name, at) => fireEvent.change(side(name).getByRole("slider"), { target: { value: String(at) } });
  beforeEach(() => localStorage.clear());

  it("outside is Taurus in the 4 gal at the two label rates, and Low is where it opens", () => {
    showAnts();
    expect(screen.getByText(/They mentioned ants\./)).toBeInTheDocument();
    expect(amount("Outside")).toBe("Add 1.6 fl oz");
    expect(side("Outside").getByText(/1,280 linear ft/)).toBeInTheDocument();
    slide("Outside", 1);
    expect(amount("Outside")).toBe("Add 3.2 fl oz");
    expect(side("Outside").getByRole("alert")).toBeInTheDocument();
  });

  it("inside is 10 g for house ants with no slider, and 10, 15 or 20 g for carpenter ants", () => {
    showAnts({ text: "Ants all over the house" });
    expect(amount("Inside")).toBe("Add 10 g");
    expect(side("Inside").queryByRole("slider")).toBeNull();
    fireEvent.click(side("Inside").getByRole("button", { name: /Carpenter ants/ }));
    expect([0, 1, 2].map((at) => { slide("Inside", at); return amount("Inside"); })).toEqual(["Add 10 g", "Add 15 g", "Add 20 g"]);
    expect(side("Inside").getByText(/10 g packets are for Low only/)).toBeInTheDocument();
    expect(side("Inside").getByText(/Not for Pharaoh ants/)).toBeInTheDocument();
  });

  it("opens on the ant the customer named, and going back to house ants takes the stronger rate off the finish", () => {
    showAnts({ text: "Carpenter ants in the house", visitId: "visit-a" });
    const kept = () => visitGallonRate("visit-a", "atticus-antapex-wsg")?.amount;
    slide("Inside", 2);
    expect(kept()).toBe(20);
    fireEvent.click(side("Inside").getByRole("button", { name: /House ants/ }));
    expect(kept()).toBe(10);
  });

  it("a home with no room for High is offered Low only; with no room at all, or no count, no amount", () => {
    showAnts({ taurusYearly: { high: 1, low: 1, count: 2, eligible: true, eligibleHigh: false } });
    expect(amount("Outside")).toBe("Add 1.6 fl oz");
    expect(side("Outside").queryByRole("slider")).toBeNull();
    expect(side("Outside").getByText("Low only: this home has had 2 Taurus treatments this year.")).toBeInTheDocument();
    cleanup();
    showAnts({ taurusYearly: { high: 2, low: 0, count: 2, eligible: false, eligibleHigh: false } });
    expect(side("Outside").queryByText(/^Add /)).toBeNull();
    expect(side("Outside").getByRole("alert")).toHaveTextContent("yearly label limit reached (2 this year)");
    cleanup();
    showAnts({ taurusYearly: null });
    expect(side("Outside").queryByText(/^Add /)).toBeNull();
    expect(amount("Inside")).toBe("Add 10 g");
  });

  it("fire ant mounds: 1 fl oz to a mound in either tank, in 1 gal for a small one and 2 for a big one, and the finish keeps that strength", () => {
    showAnts({ text: "Fire ants by the mailbox", visitId: "visit-f" });
    const mounds = side("Fire ant mounds");
    const tap = (name) => fireEvent.click(mounds.getByRole("button", { name }));
    const kept = () => visitGallonRate("visit-f", "lesco-crosscheck-plus")?.amount;
    expect(mounds.getByText("1 gal does 1 mound.")).toBeInTheDocument();
    expect([amount("Fire ant mounds"), kept()]).toEqual(["Add 1 fl oz", 1]);
    tap(/^4 gal/);
    expect(amount("Fire ant mounds")).toBe("Add 4 fl oz");
    tap(/Over 12 in/);
    expect(mounds.getByText("4 gal does 2 mounds, 2 gal on each.")).toBeInTheDocument();
    expect([amount("Fire ant mounds"), kept()]).toEqual(["Add 2 fl oz", 0.5]);
    tap(/^1 gal/);
    expect(mounds.getByText("Each mound takes 2 gal: fill twice.")).toBeInTheDocument();
    expect(amount("Fire ant mounds")).toMatch(/^Add 0?\.5 fl oz$|^Add 1 tbsp$|^Add 3 tsp$/);
    expect(mounds.queryByRole("slider")).toBeNull();
    expect(side("Outside").getByText("Not for fire ants")).toBeInTheDocument();
  });

  it("the mounds lead the sheet when the customer named fire ants, and come last when they did not", () => {
    const order = () => screen.getAllByRole("heading").map((heading) => heading.textContent).filter((text) => /Inside|Outside|mounds/.test(text));
    showAnts({ text: "Fire ants by the mailbox" });
    expect(order()).toEqual(["Fire ant mounds", "Inside", "Outside"]);
    cleanup();
    showAnts();
    expect(order()).toEqual(["Inside", "Outside", "Fire ant mounds"]);
  });
});

it("a roach stop lists its equipment with pictures, and a closed 'only if needed' row shows its product's picture", async () => {
  forgetProductPhotos();
  vi.spyOn(globalThis, "fetch").mockResolvedValue({ ok: true, status: 200, json: async () => ({ photos: { "tekko-pro-igr": "data:image/webp;base64,dGVra28=" } }) });
  const mixRates = protocols.cockroach.visits[0].mixRates.map((row) => ({ ...row, productId: idOf(row.product) }));
  const products = mixRates.map(({ product }) => ({ id: idOf(product), name: product, verdict: "ok" }));
  const equipment = [{ key: "bg_sprayer", name: "B&G sprayer", photo: "data:image/webp;base64,Ymc=" }, { key: "glue_boards", name: "Glue boards", photo: null, note: "Optional" }];
  render(<ServiceMixSheet colors={{}} card={{ serviceLine: "pest", products, protocol: { procedure: { mixRates }, addons: [] } }} equipment={<EquipmentSection gear={equipment} />} />);
  const section = within(screen.getByRole("list", { name: "Equipment" }));
  expect(section.getByRole("button", { name: "Enlarge picture of B&G sprayer" }).querySelector("img")).toHaveAttribute("src", "data:image/webp;base64,Ymc=");
  expect(section.getByText("Glue boards").closest("li")).toHaveTextContent("Optional");
  expect(section.getByText("B&G sprayer").closest("li")).not.toHaveTextContent("Optional");
  expect(screen.getByText("1 of 2")).toBeInTheDocument();
  await waitFor(() => expect(screen.getByText("Out of Gentrol? Use Tekko").closest("summary").querySelector("img")).toHaveAttribute("src", "data:image/webp;base64,dGVra28="));
  vi.restoreAllMocks();
  forgetProductPhotos();
});
