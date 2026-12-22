// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ProtocolGlancePanel from "./ProtocolGlancePanel";
import DispatchPageV2 from "../../pages/admin/DispatchPageV2";
import { adminFetch } from "../../utils/admin-fetch";

vi.mock("../../utils/admin-fetch", () => ({ adminFetch: vi.fn(), isRateLimitError: () => false }));
vi.mock("../../components/schedule/TimeGridDay", () => ({ default: () => <div>Schedule visits</div> }));
vi.mock("../../components/schedule/MobileDispatchList", () => ({ default: () => null }));
vi.mock("../../hooks/useFeatureFlag", () => ({
  useFeatureFlag: () => false,
  useFeatureFlagReady: () => ({ enabled: false, ready: true, known: true }),
}));

const CATALOG = {
  lawn: { tracks: [{ key: "st_augustine", name: "St. Augustine Lawn Care Protocol", visits: 12 }] },
  programs: [
    { key: "tree_shrub", name: "Tree & Shrub Protocol", visits: 12 },
    { key: "pest", name: "Pest Control Protocol", visits: 2 },
    { key: "cockroach", name: "Cockroach Control Protocol", visits: 2 },
  ],
};

const PEST_PROGRAM = {
  name: "Pest Control Protocol",
  safety_rules: [
    "Keep sprays off blooming plants while bees are active.",
    "Keep people and pets off treated surfaces until dry.",
  ],
  notes: ["General pest program note without prices ($19.99)."],
  visits: [
    {
      visit: 1,
      month: "Any",
      visit_type: "General pest visit",
      main_goal: "Establish exterior perimeter barrier.",
      primary: "Knock down webs and nests.\nApply perimeter band ($4.50).\nTreat interior entry points.",
      secondary: "Place insect glue boards in garage if needed ($1.25).",
      material_cost: 12.5,
      labor_cost: 25.0,
      notes: "Quarterly and bimonthly visits. Tell the customer: keep people and pets off until fully dry.",
      mixRates: [
        {
          product: "Synthetic Perimeter Concentrate",
          generic: "Approved Generic Perm",
          where: "Outside: perimeter band",
          perGallon: { amount: 0.625, unit: "fl oz" },
          sprayers: ["bg_1_gal", "flowzone_4_gal"],
          sprayVolume: "about 1.5 gal per 1,000 sq ft",
          limit: "1 fl oz per 1,000 sq ft at most",
          epa: "10404-120",
          labelUrl: "https://example.test/label-perm.pdf",
          sdsUrl: "https://example.test/sds-perm.pdf",
        },
        {
          product: "Synthetic Foundation SC",
          where: "Outside: foundation band",
          perGallon: { amount: 0.4, unit: "fl oz" },
          sprayers: ["bg_1_gal", "flowzone_4_gal"],
          limit: "4 applications per year",
          epa: "53883-279",
        },
      ],
    },
    {
      visit: 3,
      month: "Any",
      visit_type: "Ant service",
      primary: "Identify trail source.\nPlace ant gel along active trails.",
      secondary: "Avoid repellent spray over trails.",
      notes: "Tell the customer: do not wipe ant bait.",
      mixRates: [
        {
          product: "Synthetic Non-Repellent WSG",
          where: "Ant trails inside or outside",
          perGallon: { amount: 10, unit: "g" },
          sprayers: ["bg_1_gal", "flowzone_4_gal"],
          epa: "91234-401",
        },
        {
          product: "Synthetic Ant Gel",
          where: "Along active trails",
          dose: "0.1 to 1 g per spot",
          epa: "100-1498",
        },
      ],
    },
  ],
};

const COCKROACH_PROGRAM = {
  name: "Cockroach Control Protocol",
  safety_rules: ["Use non-repellent and bait rotation only."],
  notes: [],
  visits: [
    {
      visit: 1,
      month: "Any",
      visit_type: "German roach cleanout",
      primary: "Inspect kitchen hinges.\nApply banded spray and gel.",
      secondary: "Schedule 14-day follow-up.",
      notes: "Tell the customer: keep cabinets clear.",
      mixRates: [
        {
          product: "Synthetic Roach WSG",
          where: "Cracks and crevices",
          perGallon: { amount: 10, amountMax: 30, unit: "g" },
          sprayers: ["bg_1_gal", "flowzone_4_gal"],
          limit: "30 g per gal maximum",
          epa: "91234-401",
        },
        {
          product: "Synthetic Gel Bait",
          where: "Cabinet hinges",
          dose: "0.5 g per spot",
          epa: "100-1498",
        },
      ],
    },
    {
      visit: 2,
      month: "Any",
      visit_type: "Exterior roach perimeter",
      primary: "Treat exterior band and interior voids.",
      mixRates: [
        {
          product: "Synthetic Exterior Only",
          where: "Exterior perimeter",
          perGallon: { amount: 1, unit: "fl oz" },
          sprayers: ["flowzone_4_gal"],
          epa: "10404-120",
        },
        {
          product: "Synthetic Interior Only",
          where: "Interior cracks",
          perGallon: { amount: 10, unit: "g" },
          sprayers: ["bg_1_gal"],
          epa: "91234-401",
        },
      ],
    },
  ],
};

const LAWN_TRACK = {
  name: "St. Augustine Lawn Care Protocol",
  safety_rules: ["Keep off storm drains."],
  notes: ["Annual lawn note."],
  visits: Array.from({ length: 12 }, (_, idx) => ({
    visit: idx + 1,
    month: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][idx],
    primary: "Apply seasonal lawn mix.",
    secondary: "Spot treat active weeds if needed.",
    notes: "Water in per label.",
  })),
};

const LAWN_MIX_PLAN = {
  month: "Apr",
  visit: { objective: "Spring lawn feed." },
  equipment: { systemName: "Synthetic Rig #1", carrierGalPer1000: 2, tankCoverageSqft: 55000 },
  warnings: [],
  blocks: [],
  items: [
    {
      selected: true,
      raw: "Synthetic Turf Product",
      scope: "full_lawn",
      product: {
        id: "prod-lawn-1",
        name: "Synthetic Turf Product",
        activeIngredient: "Sample AI",
        epaRegNumber: "100-1000",
        labelUrl: "https://example.test/lawn-label.pdf",
        sdsUrl: "https://example.test/lawn-sds.pdf",
      },
      tankAmounts: { fullTank: { amount: 22, unit: "fl oz" } },
    },
    {
      selected: false,
      conditional: true,
      raw: "Optional Spot Herbicide ($6.50)",
      scope: "spot",
      product: { id: "prod-cond-1", name: "Synthetic Spot Herbicide" },
      tankAmounts: { fullTank: { amount: 4, unit: "fl oz" } },
    },
  ],
};

const TREE_SHRUB_PROGRAM = {
  name: "Tree & Shrub Protocol",
  fieldGuideEnabled: true,
  safety_rules: ["Do not spray open blooms."],
  notes: ["Ornamental note."],
  visits: [
    {
      visit: 4,
      month: "Apr",
      primary: "Inspect ornamentals.",
      fieldGuide: {
        month: "Apr",
        title: "Spring Ornamental Care",
        decision: "Check for scale and aphids.",
        equipment: {
          bg: { name: "B&G 1 gal" },
          flowzone: { name: "FlowZone 4 gal" },
          rig: { name: "Rig 110 gal" },
        },
        products: {
          oil: {
            name: "Synthetic Horticultural Oil",
            mix: [1.28, 1.28],
            summary: "1.28 fl oz/gal",
            equipment: ["bg", "flowzone", "rig"],
            targetTitle: "Targets",
            targets: "Scale and mites",
            apply: "Coat leaf undersides.",
            rates: [["1.28 fl oz/gal", "1% oil"]],
            limits: ["Below 85F only."],
            source: "Manufacturer label",
          },
        },
        mixRates: [],
        routine: [{ key: "oil", where: "Shrub foliage" }],
        conditional: [],
        dont: ["Do not apply above 85F."],
        palmChart: [],
      },
    },
  ],
};

function stubProtocolFetch(viewerRole = "technician") {
  return vi.fn(async (url) => {
    const target = String(url);
    if (target.endsWith("/api/admin/protocols/programs")) {
      return { ok: true, json: async () => ({ ...CATALOG, viewerRole }) };
    }
    if (target.includes("/api/admin/protocols/programs?program=pest")) {
      return { ok: true, json: async () => ({ program: PEST_PROGRAM, viewerRole }) };
    }
    if (target.includes("/api/admin/protocols/programs?program=cockroach")) {
      return { ok: true, json: async () => ({ program: COCKROACH_PROGRAM, viewerRole }) };
    }
    if (target.includes("/api/admin/protocols/programs?program=tree_shrub")) {
      return { ok: true, json: async () => ({ program: TREE_SHRUB_PROGRAM, viewerRole }) };
    }
    if (target.includes("/api/admin/protocols/programs?track=st_augustine")) {
      return { ok: true, json: async () => ({ track: LAWN_TRACK, viewerRole }) };
    }
    if (target.includes("/api/admin/equipment-systems/calibrations")) {
      return { ok: true, json: async () => ({ calibrations: [{ id: "cal-1", equipment_system_id: "rig-1", system_name: "Synthetic Rig #1", carrier_gal_per_1000: 2 }] }) };
    }
    if (target.includes("/api/admin/protocols/lawn-mix?")) {
      return { ok: true, json: async () => LAWN_MIX_PLAN };
    }
    if (target.includes("/api/admin/product-mix-rules")) {
      return { ok: true, json: async () => ({ rules: [], products: [], groups: [] }) };
    }
    return { ok: true, json: async () => ({ alerts: [] }) };
  });
}

describe("ProtocolGlancePanel", () => {
  beforeEach(() => {
    localStorage.setItem("waves_admin_token", "synthetic-tech-token");
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal("fetch", stubProtocolFetch("technician"));
    vi.mocked(adminFetch).mockImplementation(async (path) => (String(path).startsWith("/admin/schedule?")
      ? { services: [], technicians: [], weather: {} }
      : { products: [], types: [] }));
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("renders safety rules in full above mix amounts, scales by sprayer and part tank with mL under 1 fl oz, and shows no prices", async () => {
    render(<ProtocolGlancePanel />);

    expect(await screen.findByRole("heading", { name: "General pest visit" })).toBeInTheDocument();
    const safetyRule1 = screen.getByText("Keep sprays off blooming plants while bees are active.");
    const safetyRule2 = screen.getByText("Keep people and pets off treated surfaces until dry.");
    expect(safetyRule1).toBeVisible();
    expect(safetyRule2).toBeVisible();

    // Starts on card's first sprayer (B&G 1 gal) and shows mL under 1 fl oz.
    const amounts = screen.getAllByTestId("glance-mix-amount");
    expect(amounts[0]).toHaveTextContent("0.625 fl oz (18.5 mL)");
    expect(amounts[1]).toHaveTextContent("0.4 fl oz (11.8 mL)");
    expect(screen.getAllByText("in 1 gallon of water")).toHaveLength(2);

    // Safety block sits above the mix amounts in DOM order.
    expect(safetyRule1.compareDocumentPosition(amounts[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Limit is clearly labeled.
    expect(screen.getByText(/1 fl oz per 1,000 sq ft at most/)).toBeInTheDocument();
    expect(screen.getAllByText("Most you may apply").length).toBeGreaterThan(0);

    // Switch to FlowZone 4 gal -> full 4-gal amounts, then pick 2 gal part tank.
    fireEvent.click(screen.getByRole("button", { name: "FlowZone 4 gal" }));
    expect(screen.getAllByTestId("glance-mix-amount")[0]).toHaveTextContent("2.5 fl oz");
    expect(screen.getAllByTestId("glance-mix-amount")[1]).toHaveTextContent("1.6 fl oz");
    expect(screen.getAllByText("in 4 gallons of water")).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: "2 gal" }));
    expect(screen.getAllByTestId("glance-mix-amount")[0]).toHaveTextContent("1.25 fl oz");
    expect(screen.getAllByTestId("glance-mix-amount")[1]).toHaveTextContent("0.8 fl oz (23.7 mL)");
    expect(screen.getAllByText("in 2 gallons of water")).toHaveLength(2);

    // No price or cost text anywhere on the panel.
    expect(document.body.textContent).not.toMatch(/\$\s*\d/);
    expect(document.body.textContent).not.toMatch(/material cost|labor cost/i);
  });

  it("shows both ends of a rate band, shows no tank amount for direct-placement rows, and never persists sprayer across cards", async () => {
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    render(<ProtocolGlancePanel />);
    await screen.findByRole("heading", { name: "General pest visit" });

    // Switch to FlowZone 4 gal + 2 gal part tank on Visit 1.
    fireEvent.click(screen.getByRole("button", { name: "FlowZone 4 gal" }));
    fireEvent.click(screen.getByRole("button", { name: "2 gal" }));
    expect(screen.getByRole("button", { name: "FlowZone 4 gal" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "2 gal" })).toHaveAttribute("aria-pressed", "true");

    // Switch to Ant service (Visit 3) without touching tank controls -> sprayer resets to B&G 1 gal.
    fireEvent.click(screen.getByRole("button", { name: "Ant service" }));
    expect(await screen.findByRole("heading", { name: "Ant service" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "B&G 1 gal" })).toHaveAttribute("aria-pressed", "true");

    // Return to Visit 1 -> previous FlowZone + 2 gal selection must NOT reappear.
    fireEvent.click(screen.getByRole("button", { name: "General pest visit" }));
    expect(await screen.findByRole("heading", { name: "General pest visit" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "B&G 1 gal" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getAllByTestId("glance-mix-amount")[0]).toHaveTextContent("0.625 fl oz (18.5 mL)");

    // Switch back to Ant service to check direct placement row.
    fireEvent.click(screen.getByRole("button", { name: "Ant service" }));
    expect(await screen.findByRole("heading", { name: "Ant service" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "B&G 1 gal" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("glance-direct-dose")).toHaveTextContent("0.1 to 1 g per spot");
    expect(screen.getByText("Direct placement, no tank mix")).toBeInTheDocument();
    expect(screen.getAllByText("in 1 gallon of water")).toHaveLength(1);

    // Switch to Cockroach -> rate band shows both ends at 1 gal and 4 gal.
    fireEvent.click(screen.getByRole("button", { name: "Cockroach" }));
    expect(await screen.findByRole("heading", { name: "German roach cleanout" })).toBeInTheDocument();
    expect(screen.getByTestId("glance-mix-amount")).toHaveTextContent("10 to 30 g");
    fireEvent.click(screen.getByRole("button", { name: "FlowZone 4 gal" }));
    expect(screen.getByTestId("glance-mix-amount")).toHaveTextContent("40 to 120 g");
    expect(screen.getByTestId("glance-direct-dose")).toHaveTextContent("0.5 g per spot");

    // Mixed-sprayer visit: exterior FlowZone only + interior B&G only starts on card's first sprayer (FlowZone).
    fireEvent.click(screen.getByRole("button", { name: "Exterior roach perimeter" }));
    expect(screen.getByRole("button", { name: "FlowZone 4 gal" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("glance-mix-amount")).toHaveTextContent("4 fl oz");
    expect(screen.getByText(/Not mixed in FlowZone 4 gal/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Switch to B&G 1 gal" }));
    expect(screen.getByTestId("glance-mix-amount")).toHaveTextContent("10 g");

    // No sprayer persisted to localStorage.
    expect(setItemSpy).not.toHaveBeenCalled();
    setItemSpy.mockRestore();
  });

  it("opens Full SOP sheet with all steps, Tell the customer note, EPA numbers, Label/SDS links, and tank mix-safety checker", async () => {
    render(<ProtocolGlancePanel />);
    await screen.findByRole("heading", { name: "General pest visit" });

    fireEvent.click(screen.getByRole("button", { name: "Full SOP" }));
    const dialog = await screen.findByRole("dialog", { name: "General pest visit Full SOP" });
    expect(within(dialog).getByText("Place insect glue boards in garage if needed.")).toBeInTheDocument();
    expect(within(dialog).getByText("Tell the customer")).toBeInTheDocument();
    expect(within(dialog).getByText("keep people and pets off until fully dry.")).toBeInTheDocument();
    expect(within(dialog).getByText("EPA Reg. No. 10404-120")).toBeInTheDocument();
    expect(within(dialog).getByRole("link", { name: "Label" })).toHaveAttribute("href", "https://example.test/label-perm.pdf");
    expect(within(dialog).getByRole("link", { name: "SDS" })).toHaveAttribute("href", "https://example.test/sds-perm.pdf");
    expect(within(dialog).getByRole("link", { name: "EPA label (PPLS)" })).toHaveAttribute(
      "href",
      "https://ordspub.epa.gov/ords/pesticides/f?p=PPLS:102::::::P102_REG_NUM:53883-279",
    );
    expect(within(dialog).getByText("Tank mix-safety check")).toBeInTheDocument();
    expect(within(dialog).getByText(/General pest program note without prices\./)).toBeInTheDocument();
    expect(dialog.textContent).not.toMatch(/\$\s*\d/);
  });

  it("renders Lawn tank sheet and Tree & Shrub field guide inside the same frame and supports search", async () => {
    render(<ProtocolGlancePanel initialProgram="st_augustine" initialMonth="Apr" />);
    expect(await screen.findByLabelText("Equipment")).toBeInTheDocument();
    expect(screen.getByLabelText("Treatment area")).toBeInTheDocument();
    expect((await screen.findAllByText("Synthetic Turf Product")).length).toBeGreaterThan(0);

    // Conditional lawn treatment selector is price-free and sends selectedConditionalProductIds to lawn-mix.
    const condBox = await screen.findByRole("checkbox", { name: "Select Synthetic Spot Herbicide" });
    expect(document.body.textContent).not.toMatch(/\$\s*\d/);
    fireEvent.click(condBox);
    await vi.waitFor(() => {
      expect(fetch).toHaveBeenCalledWith(
        expect.stringContaining("selectedConditionalProductIds=prod-cond-1"),
        expect.any(Object),
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "Tree & Shrub" }));
    fireEvent.click(await screen.findByRole("button", { name: "Apr" }));
    expect(await screen.findByTestId("tree-shrub-field-guide")).toBeInTheDocument();

    // Search jumps across services to the matching card.
    fireEvent.change(screen.getByRole("searchbox", { name: "Search protocols" }), {
      target: { value: "Ant Gel" },
    });
    const hit = await screen.findByRole("button", { name: /Ant service/i });
    fireEvent.click(hit);
    expect(await screen.findByRole("heading", { name: "Ant service" })).toBeInTheDocument();
  });

  it("mounts inside Schedule > Protocols tab and opens a deep-linked program and visit", async () => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "technician" }));
    render(
      <MemoryRouter initialEntries={["/admin/dispatch?tab=protocols&program=cockroach&card=1"]}>
        <DispatchPageV2 activeTab="protocols" />
      </MemoryRouter>,
    );
    expect(await screen.findByRole("heading", { name: "German roach cleanout" })).toBeInTheDocument();
    expect(screen.getByTestId("glance-mix-amount")).toHaveTextContent("10 to 30 g");
  });

  it("clears loading state when switching back to a cached service while another fetch is still in flight", async () => {
    let resolveCockroach;
    const baseFetch = stubProtocolFetch("technician");
    vi.stubGlobal("fetch", vi.fn((url, opts) => {
      if (String(url).includes("program=cockroach")) {
        return new Promise((resolve) => { resolveCockroach = resolve; });
      }
      return baseFetch(url, opts);
    }));

    render(<ProtocolGlancePanel />);
    expect(await screen.findByRole("heading", { name: "General pest visit" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Cockroach" }));
    expect(await screen.findByText("Loading")).toBeInTheDocument();

    // Switch back to already-cached Pest before Cockroach resolves.
    fireEvent.click(screen.getByRole("button", { name: "Pest" }));
    expect(await screen.findByRole("heading", { name: "General pest visit" })).toBeInTheDocument();
    expect(screen.queryByText("Loading")).not.toBeInTheDocument();

    // Late Cockroach response must not overwrite Pest.
    resolveCockroach({ ok: true, json: async () => ({ program: COCKROACH_PROGRAM, viewerRole: "technician" }) });
    await new Promise((r) => setTimeout(r, 15));
    expect(screen.getByRole("heading", { name: "General pest visit" })).toBeInTheDocument();
  });

  it("uses semantic Waves/dark-safe classes on ProtocolGlancePanel, ProtocolSopSheet portal, and protocol-glance.css", async () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const panelSrc = fs.readFileSync(path.join(dir, "ProtocolGlancePanel.jsx"), "utf8");
    const barSrc = fs.readFileSync(path.join(dir, "ProtocolIntelligenceBar.jsx"), "utf8");
    const sopSrc = fs.readFileSync(path.join(dir, "ProtocolSopSheet.jsx"), "utf8");
    const cssSrc = fs.readFileSync(path.join(dir, "protocol-glance.css"), "utf8");

    for (const src of [panelSrc, barSrc, sopSrc]) {
      expect(src).not.toMatch(/\b(?:bg|text|border|accent)-\[#[0-9a-fA-F]{3,8}\]/);
      expect(src).not.toMatch(/color:\s*["']#[0-9a-fA-F]{3,8}["']/);
      expect(src).not.toMatch(/\bdark:/);
      expect(src).not.toMatch(/\brounded-\[4px\]/);
    }
    expect(cssSrc).toContain('@media not print');
    expect(cssSrc).toContain('html.admin-app[data-admin-theme="dark"] .protocol-glance-root');
    expect(cssSrc).toContain('html.admin-app[data-admin-theme="dark"] .protocol-sop-sheet');
    expect(cssSrc).toContain('.tech-field .protocol-glance-root');
    expect(cssSrc).toContain('.protocol-sop-sheet .tf-primary');
    expect(cssSrc).toContain('--tfx-on-accent: #111315;');

    // Body-portaled Full SOP sheet carries explicit theme root and field-portal class inside .tech-field.
    const { unmount } = render(
      <div className="tech-field">
        <ProtocolGlancePanel />
      </div>,
    );
    await screen.findByRole("heading", { name: "General pest visit" });
    fireEvent.click(screen.getByRole("button", { name: "Full SOP" }));
    const dialog = await screen.findByRole("dialog", { name: "General pest visit Full SOP" });
    expect(dialog.querySelector(".protocol-sop-sheet.tech-field-portal")).not.toBeNull();
    unmount();
  });

  it("drops old coverage, optional products and SOP labels while the next mix loads", async () => {
    const base = stubProtocolFetch();
    vi.stubGlobal("fetch", vi.fn((url, opts) => String(url).includes("lawnSqft=5000")
      ? new Promise(() => {}) : base(url, opts)));
    render(<ProtocolGlancePanel initialProgram="st_augustine" initialMonth="Apr" />);
    await screen.findByRole("checkbox", { name: "Select Synthetic Spot Herbicide" });
    fireEvent.change(screen.getByLabelText("Treatment area"), { target: { value: "5000" } });
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(document.body.textContent).not.toContain("55,000");
    expect(screen.getByText("Keep off storm drains.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Full SOP" }));
    expect(await screen.findByRole("dialog")).not.toHaveTextContent("Synthetic Turf Product");
  });

  it("says no match only once every protocol has loaded, and finds words in any order", async () => {
    const base = stubProtocolFetch();
    let finish;
    vi.stubGlobal("fetch", vi.fn((url, opts) => (String(url).includes("program=cockroach")
      ? new Promise((resolve) => { finish = () => resolve(base(url, opts)); })
      : base(url, opts))));
    render(<ProtocolGlancePanel />);
    await screen.findByRole("heading", { name: "General pest visit" });
    const box = screen.getByRole("searchbox", { name: "Search protocols" });
    fireEvent.change(box, { target: { value: "cleanout german" } });
    expect(await screen.findByText("Searching…")).toBeInTheDocument();
    expect(screen.queryByText("No matching protocol cards.")).toBeNull();
    await act(async () => { finish(); });
    expect(await screen.findByRole("button", { name: /German roach cleanout/ })).toBeInTheDocument();
    fireEvent.change(box, { target: { value: "zzzz" } });
    expect(screen.getByText("No matching protocol cards.")).toBeInTheDocument();
  });

  it("says when a protocol did not load, and tries again", async () => {
    const base = stubProtocolFetch();
    let down = true;
    vi.stubGlobal("fetch", vi.fn((url, opts) => (down && String(url).includes("program=cockroach")
      ? Promise.reject(new Error("offline"))
      : base(url, opts))));
    render(<ProtocolGlancePanel />);
    await screen.findByRole("heading", { name: "General pest visit" });
    fireEvent.change(screen.getByRole("searchbox", { name: "Search protocols" }), { target: { value: "cleanout" } });
    expect(await screen.findByText(/Some protocols did not load/)).toBeInTheDocument();
    expect(screen.queryByText("No matching protocol cards.")).toBeNull();
    down = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: /German roach cleanout/ })).toBeInTheDocument();
    expect(screen.queryByText(/Some protocols did not load/)).toBeNull();
  });

  it("keeps the directly selected program when an older search finishes last", async () => {
    const base = stubProtocolFetch();
    let finishSearch;
    vi.stubGlobal("fetch", vi.fn((url, opts) => {
      if (String(url).includes("program=cockroach") && !finishSearch) {
        return new Promise((resolve) => { finishSearch = resolve; });
      }
      return base(url, opts);
    }));
    render(<ProtocolGlancePanel />);
    await screen.findByRole("heading", { name: "General pest visit" });
    fireEvent.change(screen.getByLabelText("Search protocols"), { target: { value: "roach" } });
    expect(finishSearch).toBeTypeOf("function");
    fireEvent.click(screen.getByRole("button", { name: "Cockroach" }));
    await screen.findByRole("heading", { name: "German roach cleanout" });
    await act(async () => {
      finishSearch({ ok: true, json: async () => ({ program: { ...COCKROACH_PROGRAM, visits: [] } }) });
    });
    expect(screen.getByRole("heading", { name: "German roach cleanout" })).toBeInTheDocument();
  });

  const library = [
    { id: "one", name: "Monthly Mosquito", serviceKey: "mosquito_monthly", category: "mosquito", available: true, programKey: "mosquito" },
    { id: "two", name: "One-time Mosquito", serviceKey: "mosquito_one_time", category: "mosquito", available: true, programKey: "mosquito" },
    { id: "seasonal", name: "Seasonal Mosquito", serviceKey: "mosquito_seasonal", category: "mosquito", available: true },
    { id: "lawn", name: "Monthly Lawn Care", serviceKey: "lawn_care_monthly", category: "lawn_care", available: true },
    { id: "other", name: "Unpublished", category: "specialty", available: false },
  ];
  const details = {
    available: true, primaryLines: ["Example monthly step"], safetyRules: ["Example warning"],
    products: [
      { product: "Training A", labelUrl: "https://example.test/a.pdf", sdsUrl: "https://example.test/a-sds.pdf",
        directions: [{ page: 3, quote: "Approved example passage", url: "https://example.test/a.pdf#page=3", useSite: "Training site" }] },
      { product: "Training B", epa: "123-456", directions: [] },
    ],
  };
  function mountLibrary(second = details) {
    fetch.mockImplementation(async url => {
      const q = new URL(url, "http://localhost").searchParams;
      if (q.has("services")) return { ok: true, json: async () => ({ services: library }) };
      if (q.has("pdf")) return { ok: true, headers: new Headers({ "Content-Disposition": 'attachment; filename="one-time.pdf"', "Content-Type": "application/pdf" }), blob: async () => new Blob(["%PDF-"]) };
      return { ok: true, json: async () => ["two", "lawn"].includes(q.get("serviceId")) ? second : details };
    });
    render(<ProtocolGlancePanel searchParams={new URLSearchParams("serviceKey=mosquito_monthly&month=Apr")} />);
  }

  it("answers from the selected publication, with label pages, explicit gaps and no AI requests", async () => {
    mountLibrary();
    fireEvent.click(await screen.findByRole("button", { name: "Mix rate" }));
    const use = await screen.findByRole("button", { name: "Training site" });
    expect(screen.queryByText("Approved example passage")).toBeNull();
    fireEvent.click(use);
    expect(screen.getByText("Approved example passage")).toBeVisible();
    expect(screen.getByText(/Rate not verified/)).toBeVisible();
    expect(screen.getByRole("link", { name: /Page 3/ })).toHaveAttribute("href", "https://example.test/a.pdf#page=3");
    expect(screen.getByRole("link", { name: "Safety sheet" })).toHaveAttribute("href", "https://example.test/a-sds.pdf");
    fireEvent.click(screen.getByRole("button", { name: "This month" }));
    expect(screen.getByText("Example monthly step")).toBeVisible();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "safety" } });
    fireEvent.submit(screen.getByRole("form", { name: "Protocol search" }));
    expect(screen.getByText("Example warning")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Label" }));
    expect(screen.getByRole("link", { name: "EPA label (PPLS)" })).toHaveAttribute("href", expect.stringContaining("123-456"));
    fireEvent.click(screen.getByRole("button", { name: "Unpublished" }));
    expect(screen.queryByText("Training A")).toBeNull();
    expect(screen.queryByRole("button", { name: /Download Unpublished/ })).toBeNull();
    expect(fetch.mock.calls.every(([url]) => url.startsWith("/api/admin/protocols/programs?"))).toBe(true);
  });

  it("preserves lawn grades and product names while withholding unverified amounts", async () => {
    mountLibrary({ ...details, service: { isLawn: true }, products: [{ product: "Example 4" }],
      primaryLines: ["Example 4 — 999 units", "Example 0-0-28", "Example 0-0-28 at 888 units"] });
    fireEvent.click(await screen.findByRole("button", { name: "Monthly Lawn Care" }));
    fireEvent.click(screen.getByRole("button", { name: "This month" }));
    expect(await screen.findByText("Example 4")).toBeVisible();
    expect(screen.getByText("Example 0-0-28")).toBeVisible();
    expect(screen.queryByText(/999|888/)).toBeNull();
  });

  it("selects a named seasonal service before interpreting a seasonal question", async () => {
    mountLibrary();
    const field = await screen.findByRole("searchbox");
    await screen.findByRole("heading", { name: "Monthly Mosquito" });
    fireEvent.change(field, { target: { value: "Seasonal Mosquito" } });
    fireEvent.submit(screen.getByRole("form", { name: "Protocol search" }));
    expect(screen.getByRole("heading", { name: "Seasonal Mosquito" })).toBeVisible();
    expect(screen.queryByText("Example monthly step")).toBeNull();
  });

  it("clears answers when switching services even if a previous response arrives late", async () => {
    let finish;
    mountLibrary(new Promise(resolve => { finish = resolve; }));
    fireEvent.click(await screen.findByRole("button", { name: "One-time Mosquito" }));
    fireEvent.click(screen.getByRole("button", { name: "Safety" }));
    expect(screen.queryByText("Example warning")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Monthly Mosquito" }));
    finish({ ...details, safetyRules: ["Stale warning"] });
    fireEvent.click(screen.getByRole("button", { name: "Safety" }));
    expect(await screen.findByText("Example warning")).toBeVisible();
    expect(screen.queryByText("Stale warning")).toBeNull();
  });

  it("downloads a sibling service by exact identity without changing the answer context", async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    vi.stubGlobal("URL", class extends URL { static createObjectURL() { return "blob:example"; } static revokeObjectURL() {} });
    try {
      mountLibrary();
      fireEvent.click(await screen.findByRole("button", { name: "Download One-time Mosquito SOP" }));
      await waitFor(() => expect(click).toHaveBeenCalled());
      expect(fetch.mock.calls.find(([url]) => url.includes("pdf=1"))[0]).toContain("serviceId=two");
      expect(screen.getByRole("heading", { name: "Monthly Mosquito" })).toBeVisible();
    } finally { click.mockRestore(); }
  });
});
