// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import TruckCardsSection from "./TruckCardsSection";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const SAMPLE_PAYLOAD = {
  asOfDate: "2026-12-19",
  counts: { activeCatalog: 253, inStock: 120, granular: 42 },
  spreaderMeta: { spreader: "LESCO 80 lb Rotary", firstUseRule: "Weigh test first use." },
  lawnCalendar: [
    { visit: 1, month: "Jan", kind: "hose", primary: "Nutra-TECH 6 fl oz/1k", secondaryLines: ["Celsius WG — weeds"] },
    { visit: 5, month: "May", kind: "spreader", primary: "LESCO 44-0-0 — 2.27 lb/1k", secondaryLines: [] },
  ],
  programMixes: {
    pest: [{ program: "Pest", product: "Taurus SC", perGal: "0.4 fl oz (2.4 tsp)", gal4: "1.6 fl oz", gal100: "40 fl oz", where: "Foundation band", limit: "Max 4/yr" }],
    mosquito: [],
    termite: [],
  },
  treeShrub: {
    palmChart: [{ widthFt: 6, lbPerPalm: 0.3 }, { widthFt: 12, lbPerPalm: 1.3 }],
    products: [{
      name: "LESCO 8-0-12 #511542",
      kind: "Plant nutrition",
      summary: "lb per palm",
      rates: [["Planting beds: 1–1½ lb / 100 sq ft", "Bag label"]],
      mixRates: [{ dose: "Beds: 1 to 1¼ lb per 100 sq ft (county cap)", note: "At least 10 gal water per 1,000 sq ft", limit: "Never more than 1¼ lb per 100 sq ft." }],
      targets: "Palms and ornamentals",
      apply: "Soil drench with minimum 1 qt water per ft height",
      limits: "Keep out of water",
    }],
  },
  granulars: [
    { id: 1, name: "LESCO 10-0-22", rateText: "4.5 lb/1k", bagWeightLb: 50, settingSummary: "#12 (4.5 lb/1k · Field tested)", calibrated: true, sourceNote: "Tested", stock: { status: "ok", label: "8 bags" } },
    { id: 2, name: "Zero Stock Granular", rateText: "3 lb/1k", bagWeightLb: 40, settingSummary: "Weigh test only", calibrated: false, sourceNote: "Weigh test", stock: { status: "out", label: "0 in stock" } },
  ],
  inventoryMixes: [
    {
      id: 3,
      name: "Quali-Pro Strobe Pro SC",
      epa: "53883-418",
      primarySiteLabel: "Lawn broadcast",
      sites: [
        { siteLabel: "Lawn broadcast (2 gal/1k)", rateLabel: "3 fl oz", basis: "per_1000", carrierGalPer1000: 2, tank: { gal1: "1.5 fl oz", gal4: "6 fl oz", gal100: "150 fl oz" } },
        { siteLabel: "Lawn handheld spot (5 gal/1k)", rateLabel: "3 fl oz", basis: "per_1000", carrierGalPer1000: 5, tank: { gal1: "0.6 fl oz", gal4: "2.4 fl oz", gal100: "60 fl oz" } },
      ],
      tank: { gal1: "1.5 fl oz", gal4: "6 fl oz", gal100: "150 fl oz" },
      mixingOrder: "liquid_flowable_sc",
      stock: { status: "ok", label: "2 qt" },
    },
  ],
  mixSafetyRules: [
    { id: 10, verdict: "caution", jarTestRequired: true, productA: "Celsius WG", productB: "Atticus Sertay", reason: "No Sertay in Feb or Jun-Sep" },
  ],
  warnings: {
    permanentQuarantines: [{ name: "AzProp Select", epa: "89442-41", reason: "QUARANTINED" }],
    officeOnly: [{ id: 9, name: "Kontos Insecticide/Miticide", epa: "101563-130", reason: "Non-residential only" }],
    siteAndBurnWarnings: [],
  },
};

describe("TruckCardsSection", () => {
  it("leaves the colours on the screen to the theme, so the rates stay readable in dark mode", () => {
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "truck-cards.css"), "utf8");
    const [screenRules] = css.split("@media print");
    expect(screenRules).toContain(".truck-card-table");
    expect(screenRules).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|:\s*(?:white|black)\b/i);
  });

  it("stacks the rows on a phone screen only, so wide screens and the paper keep their tables", () => {
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "truck-cards.css"), "utf8");
    // "not" negates a whole media query: "not print and (max-width: ...)" also matches paper and wide screens.
    expect(css).toContain("@media screen and (max-width: 767px)");
    expect(css).not.toMatch(/@media not print and/);
  });

  it("renders all live sheets, mounts print portal, filters in-stock items, and triggers print", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => SAMPLE_PAYLOAD,
    });
    const printSpy = vi.spyOn(window, "print").mockImplementation(() => {});

    render(<TruckCardsSection />);
    await waitFor(() => expect(screen.getAllByText(/LESCO 10-0-22/i).length).toBeGreaterThan(0));
    expect(document.querySelector(".truck-cards-print-sheet")).toBeTruthy();
    expect(screen.getAllByText(/AzProp Select/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Kontos Insecticide\/Miticide/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Never more than 1¼ lb per 100 sq ft/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/2\.4 fl oz/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/6 fl oz/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/50,000 sq ft/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Soil drench with minimum 1 qt water/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/At least 10 gal water/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/JAR TEST FIRST/i).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByLabelText(/In stock only/i));
    expect(screen.queryByText(/Zero Stock Granular/i)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Print \/ Save PDF/i }));
    expect(printSpy).toHaveBeenCalledTimes(1);
  });

  it("shows and prints only the chosen sheet", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue({ ok: true, json: async () => SAMPLE_PAYLOAD });
    render(<TruckCardsSection />);
    fireEvent.click(await screen.findByRole("tab", { name: "Spreader" }));
    expect(screen.getByRole("tab", { name: "Spreader" })).toHaveAttribute("aria-selected", "true");
    const paper = document.querySelector(".truck-cards-print-sheet");
    expect(screen.getAllByTestId(/^truck-card-/).map((sheet) => sheet.dataset.testid)).toEqual(["truck-card-spreader", "truck-card-spreader"]);
    expect(within(paper).getAllByTestId(/^truck-card-/)).toHaveLength(1);
  });

  it("names every amount, so a stacked row on a phone still says which tank it is for", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue({ ok: true, json: async () => SAMPLE_PAYLOAD });
    render(<TruckCardsSection />);
    const [sheet] = await screen.findAllByTestId("truck-card-inventory");
    const amounts = [...sheet.querySelectorAll("tbody tr:first-child td[data-label]")].map((cell) => [cell.dataset.label, cell.textContent]);
    expect(amounts).toEqual([["1 gal", "1.5 fl oz"], ["4 gal", "6 fl oz"], ["100 gal", "150 fl oz"], ["Mix order", "liquid flowable sc"], ["Stock", "2 qt"]]);
  });

  it("keeps the sheets while it refreshes, and never shows old rates after a failed refresh", async () => {
    let answer;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({ ok: true, json: async () => SAMPLE_PAYLOAD });
    render(<TruckCardsSection />);
    const refresh = await screen.findByRole("button", { name: "Refresh" });
    fetchSpy.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    fireEvent.click(refresh);
    expect(refresh).toBeDisabled();
    expect(screen.getAllByText(/LESCO 10-0-22/).length).toBeGreaterThan(0);

    await act(async () => answer({ ok: false, json: async () => ({ error: "Catalog is down" }) }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Catalog is down");
    expect(screen.queryByText(/LESCO 10-0-22/)).not.toBeInTheDocument();

    fetchSpy.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.getByRole("status")).toHaveTextContent("Loading…");
    expect(screen.queryByText(/LESCO 10-0-22/)).not.toBeInTheDocument();
    await act(async () => answer({ ok: true, json: async () => SAMPLE_PAYLOAD }));
    expect(screen.getAllByText(/LESCO 10-0-22/).length).toBeGreaterThan(0);
  });
});
