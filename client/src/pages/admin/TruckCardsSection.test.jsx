// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
});
