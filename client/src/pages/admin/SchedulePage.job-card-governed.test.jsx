// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JobCardGoverned, JobCardTab } from "./SchedulePage";

afterEach(cleanup);

const D = { text: "#000", muted: "#666", heading: "#000" };
const base = { area: "Treated square feet.", limit: "Repeat no sooner than 8 weeks.", safety: "The applicator must carry the 2(ee) sheet." };

// What the technician reads on an area add-on's product card (Codex r6): what was sold, the
// grass the estimate priced, the label rate (or why it is withheld), the area basis, the
// yearly limit and the safety line.
describe("area add-on label text on the job card", () => {
  it("shows what was sold, the grass on the estimate and the rate", () => {
    render(<JobCardGoverned D={D} governed={{ ...base, sold: "Sold: up to 2,000 sq ft of treated lawn", grass: "Grass on the estimate: St. Augustine", rate: "0.147 oz per 1,000 sq ft", rateNote: null }} />);
    expect(screen.getByText("Sold: up to 2,000 sq ft of treated lawn")).toBeInTheDocument();
    expect(screen.getByText("Grass on the estimate: St. Augustine")).toBeInTheDocument();
    expect(screen.getByText("Rate: 0.147 oz per 1,000 sq ft")).toBeInTheDocument();
    expect(screen.getByText("Area: Treated square feet.")).toBeInTheDocument();
    expect(screen.getByText("Limit: Repeat no sooner than 8 weeks.")).toBeInTheDocument();
    expect(screen.getByText("Safety: The applicator must carry the 2(ee) sheet.")).toBeInTheDocument();
  });

  // Owner 2026-11-26: "EVERYTHING SHOULD ONLY BE WARNED, NEVER BLOCKED FROM USING": the rate shows with the reason beside it.
  it("with no grass evidence the rate still shows, with the reason as a warning; area, limit and safety stay", () => {
    render(<JobCardGoverned D={D} governed={{ ...base, sold: "Sold: up to 1,000 sq ft of treated lawn", grass: null, rate: "0.147 oz per 1,000 sq ft", rateNote: "Grass on the estimate is not on this visit (the rate is St. Augustine only)" }} />);
    expect(screen.getByText(/Warning: Grass on the estimate is not on this visit/)).toBeInTheDocument();
    expect(screen.getByText("Rate: 0.147 oz per 1,000 sq ft")).toBeInTheDocument();
    expect(screen.queryByText(/Grass on the estimate: /)).toBeNull();
    expect(screen.getByText("Area: Treated square feet.")).toBeInTheDocument();
    expect(screen.getByText(/Safety:/)).toBeInTheDocument();
  });

  it("renders nothing for an ordinary product", () => {
    const { container } = render(<JobCardGoverned D={D} governed={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });
});

// Codex round 12 on #6135: a host's Snapshot and the Bed Pre-Emergent add-on's Snapshot are two applications, so two cards
// of one product. They need distinct React keys, DOM ids and titles, and each keeps its own open or closed state.
// Owner 2026-11-27: a lawn granular card names its LESCO spreader number (server: spreader-settings.js), or why it has none.
describe("the spreader number on a granular card", () => {
  const theme = { ...D, card: "#fff", border: "#ddd", input: "#fff", inputBorder: "#ccc", white: "#fff" };
  const bag = (spreader) => ({ id: "bag", rowId: "bag", name: "Synthetic 10-0-22", role: "base", conditional: false, verdict: "ok", verdictReason: null, planned: { amount: 45, unit: "lb" }, short: false, onHand: null, lowStock: false, line: "Synthetic 10-0-22 — 4.5 lb per 1,000 sq ft, spreader", spreader });
  const cardOf = (product) => ({ serviceId: "visit-1", strip: { name: "Synthetic Customer", program: "Lawn" }, tank: { calibrated: true, rigs: [] }, sprayCheck: { window: "today", forecast: null }, products: [product], addons: [] });

  it("shows the number, and the weigh-test line when no row fits; the amount stays", () => {
    for (const text of ["Spreader: LESCO #12 (field tested)", "No spreader number for this rate: weigh test."]) {
      const { unmount } = render(<JobCardTab card={cardOf(bag({ setting: text.includes("#") ? 12 : null, text }))} D={theme} />);
      fireEvent.click(document.getElementById("job-card-product-bag"));
      expect(screen.getByText(text)).toBeInTheDocument();
      expect(screen.getAllByText(/45 lb/).length).toBeGreaterThan(0);
      unmount();
    }
  });

  it("hides the number while a Use tick is read again, like the amounts", () => {
    const card = cardOf({ ...bag({ setting: 12, text: "Spreader: LESCO #12 (field tested)" }), planOption: true, selectionId: "bag", conditional: true });
    render(<JobCardTab card={card} D={theme} lawn={{ pending: true, selectedIds: ["bag"], onSet: () => {} }} />);
    fireEvent.click(document.getElementById("job-card-product-bag"));
    expect(screen.getByText("Checking the amounts…")).toBeInTheDocument();
    expect(screen.queryByText("Spreader: LESCO #12 (field tested)")).toBeNull();
  });
});

describe("the equipment of a stop", () => {
  it("is on every program's card and opens how to run it over the visit", () => {
    const steps = [{ title: "Start", lines: ["Turn the fuel on."], ordered: true }];
    const card = { serviceId: "visit-1", serviceLine: "lawn", strip: { name: "Synthetic Customer", program: "Lawn" }, tank: { calibrated: true, rigs: [] }, sprayCheck: { window: "today", forecast: null }, products: [], addons: [], equipment: [{ key: "lawn_rig", name: "Honda and Udor pump", photo: null, steps }] };
    render(<JobCardTab card={card} D={{ ...D, card: "#fff", border: "#ddd" }} />);
    fireEvent.click(screen.getByRole("button", { name: "Honda and Udor pump" }));
    expect(screen.getByRole("dialog", { name: "Honda and Udor pump" })).toHaveTextContent("Turn the fuel on.");
  });
});

describe("two cards of one product (a host and a sold add-on)", () => {
  const theme = { ...D, card: "#fff", border: "#ddd", input: "#fff", inputBorder: "#ccc", white: "#fff" };
  const strip = { name: "Synthetic Customer", program: "Tree & Shrub" };
  const common = { id: "prod-snap", name: "Snapshot 2.5TG", role: "base", conditional: false, verdict: "ok", verdictReason: null, planned: null, short: false, onHand: null, lowStock: false };
  const host = { ...common, rowId: "prod-snap", source: null, addOnKey: null, line: "Snapshot 2.5TG: beds, only when due", governed: undefined };
  const addOn = { ...common, rowId: "prod-snap::area_addon_bed_pre_emergent", source: "Bed Pre-Emergent Treatment", addOnKey: "area_addon_bed_pre_emergent", line: "Bed Pre-Emergent Treatment: granular on the beds", governed: { sold: "Sold: up to 2,000 sq ft of bed", rate: "3.45 lb per 1,000 sq ft", rateNote: null, area: "Bed square feet treated.", limit: "Once.", use: "Application 1 of 4 in 12 months." } };
  const card = { serviceId: "visit-1", strip, tank: { calibrated: true, rigs: [] }, sprayCheck: { window: "today", forecast: null }, products: [host, addOn], addons: [{ name: "Bed Pre-Emergent Treatment", visit: null }] };

  it("render as two cards with distinct DOM ids and titles, without a duplicate-key warning", () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const { container } = render(<JobCardTab card={card} D={theme} />);
    const ids = [...container.querySelectorAll("[id^='job-card-product-']")].map((el) => el.id);
    expect(ids).toEqual(["job-card-product-prod-snap", "job-card-product-prod-snap::area_addon_bed_pre_emergent"]);
    // The add-on's card opens with its governed text; the host's stays closed and carries none.
    expect(screen.getByText("Sold: up to 2,000 sq ft of bed")).toBeInTheDocument();
    expect(screen.getByText("Application 1 of 4 in 12 months.")).toBeInTheDocument();
    expect(screen.getAllByText("Snapshot 2.5TG · Bed Pre-Emergent Treatment")).toHaveLength(1); // no spray check row: both are ok
    expect(screen.getAllByText("Snapshot 2.5TG").length).toBeGreaterThanOrEqual(1);
    expect(warn.mock.calls.flat().join(" ")).not.toMatch(/same key|unique "key"/);
    warn.mockRestore();
  });

  it("each card keeps its own open state", () => {
    render(<JobCardTab card={card} D={theme} />);
    const hostToggle = document.getElementById("job-card-product-prod-snap");
    const addOnToggle = document.getElementById("job-card-product-prod-snap::area_addon_bed_pre_emergent");
    expect(hostToggle).toHaveAttribute("aria-expanded", "false");
    expect(addOnToggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(hostToggle);
    expect(hostToggle).toHaveAttribute("aria-expanded", "true");
    expect(addOnToggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(addOnToggle);
    expect(hostToggle).toHaveAttribute("aria-expanded", "true");
    expect(addOnToggle).toHaveAttribute("aria-expanded", "false");
  });
});

// Owner 2026-10-29 ("i just want to warn techs", step 2): rain very likely is a Warning that keeps the
// dose and says what to do. Red words, no tag (No clutter, owner 2026-12-26).
describe("a weather warning on the job card", () => {
  const theme = { ...D, card: "#fff", border: "#ddd", input: "#fff", inputBorder: "#ccc", white: "#fff" };
  const product = {
    id: "cel", rowId: "cel", name: "Celsius WG", role: "base", conditional: false, verdict: "caution", verdictLevel: "warning",
    verdictReason: "85% chance of rain at 3 PM. Needs 3 hours to dry.", verdictAction: "Skip it today and note why, or plan a re-treat.",
    planned: { amount: 0.5, unit: "oz" }, short: false, onHand: null, lowStock: false, line: "Celsius WG + NIS broadleaf", governed: undefined,
  };
  const card = {
    serviceId: "visit-1", strip: { name: "Synthetic Customer", program: "Lawn" }, tank: { calibrated: true, rigs: [] },
    sprayCheck: { window: "today", windowHours: 4, hold: false, forecast: { tempF: [80, 84], windMph: 6, rainPct: 85, shortForecast: "Showers" } },
    products: [product], addons: [],
  };

  it("says the reason and what to do once, in the box, with no tag, and not again on the product", () => {
    render(<JobCardTab card={card} D={theme} />);
    for (const tag of ["Warning", "Caution", "Hold"]) expect(screen.queryByText(tag)).toBeNull();
    expect(screen.queryByText(/^Next 4 h/)).toBeNull();
    expect(screen.getAllByText("85% chance of rain at 3 PM. Needs 3 hours to dry.")).toHaveLength(1);
    fireEvent.click(document.getElementById("job-card-product-cel"));
    expect(screen.getAllByText("85% chance of rain at 3 PM. Needs 3 hours to dry.")).toHaveLength(1);
    expect(screen.getByText("Skip it today and note why, or plan a re-treat.")).toBeInTheDocument();
  });
});

// Owner 2026-12-22: "spray check only needs to show if there's an issue".
describe("the spray check box", () => {
  const theme = { ...D, card: "#fff", border: "#ddd", input: "#fff", inputBorder: "#ccc", white: "#fff" };
  const product = (name, change) => ({ id: name, rowId: name, name, verdict: "ok", verdictReason: null, planned: null, onHand: null, ...change });
  const show = (window, ...products) => render(<JobCardTab card={{ serviceId: "visit-1", strip: { name: "Synthetic Customer" }, tank: { calibrated: true, rigs: [] }, sprayCheck: { window, windowHours: 4, forecast: null }, products, addons: [] }} D={theme} />);
  const gap = { verdict: "unknown", verdictReason: "No forecast", forecastGap: true };

  it("is absent, with no OK tags, when every product is fine or its forecast is not due yet", () => {
    show("not_today", product("Celsius WG"), product("Dismiss NXT", gap));
    expect(screen.queryByText("Spray check")).toBeNull();
    expect(screen.queryByText("OK")).toBeNull();
    expect(screen.queryByText("Unknown")).toBeNull();
  });

  it("lists only the product with an issue", () => {
    show("today", product("Celsius WG"), product("Dismiss NXT", { verdict: "caution", verdictReason: "wind 14 mph" }));
    expect(screen.getByRole("button", { name: /Spray check/ })).toBeInTheDocument();
    expect(screen.getAllByText("Celsius WG")).toHaveLength(1);
    expect(screen.getAllByText("Dismiss NXT")).toHaveLength(2);
    expect(screen.getByText("wind 14 mph")).toBeInTheDocument();
  });

  it("says one problem once, after every product it is about", () => {
    const windy = { verdict: "caution", verdictReason: "12 mph wind at 2 PM. No spraying above 10 mph." };
    show("today", product("Celsius WG", windy), product("Certainty", windy));
    expect(screen.getByText("Celsius, Certainty")).toBeInTheDocument();
    expect(screen.getAllByText("12 mph wind at 2 PM. No spraying above 10 mph.")).toHaveLength(1);
  });

  it("says a missing forecast once for the whole visit", () => {
    show("today", product("Celsius WG", gap), product("Dismiss NXT", gap));
    expect(screen.getAllByText(/forecast/i)).toHaveLength(1);
  });

  it("shows on the visit day when the check could not be made, and before it for a label that could not be read", () => {
    show("today", product("Dismiss NXT", gap));
    expect(screen.getByText("No forecast right now.")).toBeInTheDocument();
    cleanup();
    show("not_today", product("Dismiss NXT", { verdict: "unknown", verdictReason: "Label limits not verified" }));
    expect(screen.getByText("Label limits not verified")).toBeInTheDocument();
  });
});

// Owner 2026-10-31: a heat index line for the tech, beside the weather line. It is not a verdict, a chip or a hold.
describe("the heat safety line on the job card", () => {
  const theme = { ...D, card: "#fff", border: "#ddd", input: "#fff", inputBorder: "#ccc", white: "#fff" };
  const base = { window: "today", windowHours: 4, hold: false, forecast: { tempF: [95, 98], windMph: 6, rainPct: 10, shortForecast: "Sunny" } };
  const cardWith = (heatSafety) => ({
    serviceId: "visit-1", strip: { name: "Synthetic Customer", program: "Pest" }, tank: { calibrated: true, rigs: [] },
    sprayCheck: { ...base, ...(heatSafety ? { heatSafety } : {}) }, products: [], addons: [],
  });

  it("shows the server's text as its own line and adds no chip", () => {
    const text = "Heat index 106°F at 2 PM. Drink water every 15 minutes. Rest in the shade.";
    render(<JobCardTab card={cardWith({ heatIndexF: 106, at: "2 pm", level: "high", text })} D={theme} />);
    expect(screen.getByTestId("job-card-heat-safety")).toHaveTextContent(text);
    expect(screen.queryByText("Spray check")).toBeNull();
    expect(screen.queryByText("Hold")).toBeNull();
    expect(screen.queryByText("Warning")).toBeNull();
  });

  it("shows no line when the server sends none", () => {
    render(<JobCardTab card={cardWith(null)} D={theme} />);
    expect(screen.queryByTestId("job-card-heat-safety")).toBeNull();
  });
});

// Owner 2026-11-26: the warning rides beside the amount wherever the amount shows.
describe("a card's warning beside its planned amount", () => {
  const theme = { ...D, card: "#fff", border: "#ddd", input: "#fff", inputBorder: "#ccc", white: "#fff" };
  const product = { id: "p1", rowId: "p1", name: "Celsius WG", role: "base", conditional: false, verdict: "ok", verdictReason: null, planned: { amount: 6, unit: "fl oz" }, amountNote: "Label rate not yet verified", short: false, onHand: null, lowStock: false, line: "Celsius WG 1 oz" };
  const card = { serviceId: "visit-1", strip: { name: "Synthetic Customer", program: "Lawn" }, tank: { calibrated: true, rigs: [] }, sprayCheck: { window: "today", forecast: null }, products: [product], addons: [] };

  it("shows the warning in the collapsed header next to the amount", () => {
    render(<JobCardTab card={card} D={theme} />);
    const toggle = document.getElementById("job-card-product-p1");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveTextContent("Warning: Label rate not yet verified");
  });
});

it("a rodent visit that pictures its materials does not say it has none; one without them still says why", () => {
  const card = { serviceId: "v1", serviceLine: "rodent", hideTank: true, hideSprayCheck: true, products: [], lineNote: "Steps only", equipment: [{ key: "copper_mesh", name: "Copper mesh", photo: null }] };
  const { rerender } = render(<JobCardTab card={card} D={D} />);
  expect(screen.getByText("Copper mesh")).toBeInTheDocument();
  expect(screen.queryByText("Steps only")).toBeNull();
  rerender(<JobCardTab card={{ ...card, equipment: [] }} D={D} />);
  expect(screen.getByText("Steps only")).toBeInTheDocument();
});
