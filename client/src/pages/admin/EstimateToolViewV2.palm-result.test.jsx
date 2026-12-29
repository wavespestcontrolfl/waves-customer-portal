// @vitest-environment jsdom
// Palms on the Tree & Shrub result (owner 2026-12-22): the count, what it adds,
// and rows named by visit count.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import EstimateToolViewV2 from "./EstimateToolViewV2";

vi.mock("../../components/admin/EstimateSendDialog", () => ({ useEstimateSend: () => vi.fn() }));

const RESULT = {
  hasRecurring: true,
  recurring: { tier: "Bronze", grandTotal: 47.92, annualAfterDiscount: 575, services: [{ service: "tree_shrub", name: "Tree & Shrub", mo: 47.92, annual: 575 }] },
  oneTime: { total: 0, items: [] },
  results: {
    ts: [
      { tier: "standard", name: "Standard", pa: 95.83, v: 6, ann: 575, mo: 47.92, recommended: true },
      { tier: "enhanced", name: "Enhanced", pa: 86.11, v: 9, ann: 775, mo: 64.58, dimmed: true },
    ],
    tsMeta: { eb: 1400, et: 3, palmCount: 4, palmCountSource: "service_line", palmAddPerVisit: 15.83 },
  },
  totals: { year2mo: 47.92, year1: 575 },
};
const SOURCE = {
  id: "qa-palm-estimate", status: "draft", editable: true, editVersion: "v1",
  customerName: "QA Contact", address: "300 Example Court, Venice, FL 34285",
  inputs: { svcTs: true, homeSqFt: "2000", lotSqFt: "9000", bedArea: "1400", treeCount: "3", largePalmCount: "1" },
  // Palms on the saved profile, none in the box: they are priced all the same.
  engineProfile: { homeSqFt: 2000, lotSqFt: 9000, stories: 1, palmCount: 4 },
  result: RESULT,
};

const answer = (body, status = 200) => ({ ok: status < 400, status, json: async () => body, clone() { return this; }, text: async () => JSON.stringify(body) });
let fetchMock;
let source;
beforeEach(() => {
  localStorage.setItem("waves_admin_token", "qa-token");
  source = structuredClone(SOURCE);
  fetchMock = vi.fn(async (url) => {
    const path = String(url);
    if (path.endsWith("/calculate-estimate")) return answer(structuredClone(RESULT));
    if (path.endsWith("/edit-source")) return answer(source);
    if (path.includes("/discounts")) return answer([]);
    if (path.endsWith("/pricing-config/ts_material_rates")) return answer({ data: { palm_per_palm_annual: 9, palm_large_factor: 2.5 } });
    return answer({});
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

const open = () => render(<MemoryRouter><EstimateToolViewV2 editEstimateId="qa-palm-estimate" /></MemoryRouter>);
const calculated = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/calculate-estimate")).map(([, init]) => JSON.parse(init.body));

it("shows the palms, what they add, and the chosen program by its visit count", async () => {
  open();
  expect(await screen.findByText("1,400 sq ft beds | 3 trees | 4 palms (1 large)")).toBeInTheDocument();
  expect(screen.getByText("4 palms add $15.83 a visit, before discounts")).toBeInTheDocument();
  expect(screen.queryByText("Standard")).not.toBeInTheDocument();
  expect(screen.queryByText("Enhanced")).not.toBeInTheDocument();
  const row = (v) => screen.getByText(new RegExp(`/app x ${v}$`)).parentElement;
  expect(row(6)).toHaveTextContent("6x applications/yr");
  expect(row(6).className).toContain("ring-2");
  // The saved quote's unselected 9x row is not offered again (owner 2026-12-24).
  expect(screen.queryByText(/\/app x 9$/)).not.toBeInTheDocument();
});

it("fills the palm box with the palms that will be priced, without marking the quote as edited", async () => {
  open();
  await waitFor(() => expect(screen.getByLabelText("Palms on property")).toHaveValue(4));
  expect(await screen.findByText("Canopy wider than about 15 ft. Each counts as 2.5 palms in the price.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Review and send", exact: true })).toBeEnabled();
});

it("keeps a palm box the operator cleared blank, and prices no palms", async () => {
  Object.assign(source.inputs, { palmCount: "", _palmCountAuto: false, largePalmCount: "" });
  open();
  await screen.findByText("4 palms add $15.83 a visit, before discounts");
  expect(screen.getByLabelText("Palms on property")).toHaveValue(null);
  fireEvent.click(screen.getByRole("button", { name: "Regenerate" }));
  await waitFor(() => expect(calculated()).toHaveLength(1));
  expect(calculated()[0].profile.palmCount).toBeUndefined();
});

it("does not let staff pick a retired program's row on an old quote", async () => {
  source.result.results.ts.push({ pa: 60, v: 4, ann: 240, mo: 20, name: "Light", tier: "light", selected: false });
  open();
  const row = await screen.findByText(/\/app x 4$/);
  fireEvent.click(row.parentElement);
  expect(calculated()).toHaveLength(0);
});

it("has no program field when the customer gets both programs, and staff mark 4x by tapping its price row", async () => {
  source.result.results.ts.push({ pa: 80, v: 4, ann: 320, mo: 26.67, name: "4x", tier: "four_x", selected: false });
  open();
  const row = await screen.findByText(/\/app x 4$/);
  expect(screen.getByLabelText("Access")).toBeInTheDocument();
  expect(screen.queryByLabelText(/^Program/)).not.toBeInTheDocument();
  fireEvent.click(row.parentElement);
  await waitFor(() => expect(calculated()).toHaveLength(1));
  expect(calculated()[0].options).toMatchObject({ treeShrubTier: "four_x", treeShrubOfferFourAndSix: true });
});

it("hides an old 9x price row that carries no program key, unless it was the plan quoted", async () => {
  const [six, nine] = [{ pa: 95.83, v: 6, ann: 575, mo: 47.92, name: "Standard", recommended: true }, { pa: 86.11, v: 9, ann: 775, mo: 64.58, name: "Enhanced", dimmed: true }];
  source.result.results.ts = [six, nine];
  open();
  expect(await screen.findByText(/\/app x 6$/)).toBeInTheDocument();
  expect(screen.queryByText(/\/app x 9$/)).not.toBeInTheDocument();
  cleanup();
  // The plan it was sold at stays marked, and 6x is not shown as the pick, until staff regenerate.
  for (const flag of ["selected", "isSelected"]) {
    source.result.results.ts = [{ ...six, tier: "standard" }, { ...nine, tier: "enhanced", [flag]: true }];
    open();
    expect((await screen.findByText(/\/app x 9$/)).parentElement.className).toContain("ring-2");
    expect(screen.getByText(/\/app x 6$/).parentElement.className).not.toContain("ring-2");
    cleanup();
  }
});
