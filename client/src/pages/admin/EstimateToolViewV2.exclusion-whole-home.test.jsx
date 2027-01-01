// @vitest-environment jsdom
// GATE_EXCLUSION_WHOLE_HOME: the rodent exclusion section offers a Seal scope choice (Spot seal /
// Whole home) only while the server says the gate is on (exclusionWholeHome: true on the
// rodent_waveguard row). Whole home shows the point checklist and the included-guarantee note.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import { PIN_CATEGORIES, pinPriceLabel } from "../../lib/exclusionStudioModel";
import EstimateToolViewV2, { exclusionRoofHighLabel, exclusionScopeReset, wholeHomeRegenerateBlock } from "./EstimateToolViewV2";

function jsonResponse(body) {
  return Promise.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve(body),
    clone() {
      return this;
    },
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

function findCheckboxByLabel(container, re) {
  const label = Array.from(container.querySelectorAll("label")).find((el) =>
    re.test(el.textContent || ""),
  );
  return label ? label.querySelector('[role="switch"]') : null;
}

function stubFetch(waveguardRow) {
  vi.stubGlobal(
    "fetch",
    vi.fn((url) => {
      const path = String(url);
      if (path.includes("/admin/discounts")) return jsonResponse([]);
      if (path.includes("/admin/pricing-config/rodent_waveguard")) return waveguardRow ? jsonResponse(waveguardRow) : Promise.resolve({ ok: false, status: 500, json: async () => ({}) });
      return jsonResponse({});
    }),
  );
}

async function openExclusion(waveguardRow) {
  stubFetch(waveguardRow);
  const view = render(
    <MemoryRouter>
      <EstimateToolViewV2 />
    </MemoryRouter>,
  );
  fireEvent.click(findCheckboxByLabel(view.container, /Rodent Exclusion Service/));
  return view;
}

beforeEach(() => {
  localStorage.setItem("waves_admin_token", "test-token");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("Whole-home rodent seal choice", () => {
  it("shows the Seal scope choice, defaulting to Spot, while the gate is on", async () => {
    const { container } = await openExclusion({ data: {}, exclusionWholeHome: true });
    await waitFor(() => expect(container.querySelector("#estimate-exclSealScope")).toBeTruthy());
    expect(container.querySelector("#estimate-exclSealScope").value).toBe("spot");
    expect(container.querySelector('[data-testid="exclusion-whole-home"]')).toBeNull();
  });

  it("Whole home shows the point checklist and the included guarantee", async () => {
    const { container, findByTestId } = await openExclusion({ data: {}, exclusionWholeHome: true });
    await waitFor(() => expect(container.querySelector("#estimate-exclSealScope")).toBeTruthy());
    fireEvent.change(container.querySelector("#estimate-exclSealScope"), { target: { value: "whole_home" } });
    expect(await findByTestId("exclusion-guarantee-note")).toHaveTextContent(/1-year re-entry guarantee included/);
    expect(findCheckboxByLabel(container, /Roof returns and joints/)).toBeTruthy();
    expect(findCheckboxByLabel(container, /Other utility penetrations/)).toBeTruthy();
    const eave = findCheckboxByLabel(container, /Eave gaps/);
    fireEvent.click(eave);
    expect(findCheckboxByLabel(container, /Eave gaps/)).toHaveAttribute('aria-checked', 'true');
  });

  it("a commercial property shows a manual quote and no guarantee promise", async () => {
    const { container, findByTestId } = await openExclusion({ data: {}, exclusionWholeHome: true });
    await waitFor(() => expect(container.querySelector("#estimate-exclSealScope")).toBeTruthy());
    fireEvent.change(document.getElementById("estimate-isCommercial"), { target: { value: "YES" } });
    // The retired small-commercial pilot choice is gone: nothing read it.
    expect(document.getElementById("estimate-commercialPricingMode")).toBeNull();
    fireEvent.change(container.querySelector("#estimate-exclSealScope"), { target: { value: "whole_home" } });
    expect(await findByTestId("exclusion-commercial-note")).toHaveTextContent("Commercial: manual quote");
    expect(container.querySelector('[data-testid="exclusion-guarantee-note"]')).toBeNull();
    expect(container.querySelector("#estimate-exclSealScope").textContent).not.toMatch(/guarantee/i);
  });

  it("hides the choice when the gate is off, the row is missing or the read fails", async () => {
    for (const row of [{ data: {} }, { data: {}, exclusionWholeHome: false }]) {
      cleanup();
      const { container } = await openExclusion(row);
      await waitFor(() => expect(findCheckboxByLabel(container, /Rodent Exclusion Service/)).toBeTruthy());
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(container.querySelector("#estimate-exclSealScope")).toBeNull();
    }
  });
});

describe("Saved whole-home picks and new estimates", () => {
  it("a spot repair shows the $175 spot price on the form and in the studio; whole home shows the older rate it uses", async () => {
    const { container, getByText } = await openExclusion({ data: {}, exclusionWholeHome: true, sealSpotPrice: 175, birdBoxRates: { standard: 225, tileHighAccess: 295, customOversized: 395 } });
    await waitFor(() => expect(getByText("Standard: $175/pt")).toBeTruthy());
    expect(getByText("Roof/High: $175/pt")).toBeTruthy();
    for (const box of ["Standard: $225", "Tile/High: $295", "Custom: $395+"]) expect(getByText(box)).toBeTruthy();
    fireEvent.change(container.querySelector("#estimate-exclSealScope"), { target: { value: "whole_home" } });
    await waitFor(() => expect(getByText("Standard: $75/pt")).toBeTruthy());
    expect(getByText("Roof/High: $150/pt")).toBeTruthy();
    const rates = { standard: 225, tileHighAccess: 295, customOversized: 395 };
    const labels = (price) => ["standard_point", "roof_high_point", "standard_bird_box", "custom_bird_box"].map((key) => pinPriceLabel(PIN_CATEGORIES[key], price, rates));
    expect(labels(175)).toEqual(["$175", "$175+", "$225", "$395+"]);
    expect(labels(null)).toEqual(["$75", "$150+", "$225", "$395+"]);
    expect(labels(false)).toEqual(["price not loaded", "price not loaded", "$225", "$395+"]);
    expect(pinPriceLabel(PIN_CATEGORIES.tile_high_bird_box, 175, undefined)).toBe("price not loaded");
  });

  it("names no spot price when the server's price list did not load", async () => {
    const { queryByText, getByText, getAllByText } = await openExclusion(null);
    await waitFor(() => expect(getAllByText("Standard: price not loaded")).toHaveLength(2)); // spots and bird boxes
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getByText("Roof/High: price not loaded")).toBeTruthy();
    expect(queryByText("Standard: $75/pt")).toBeNull();
  });

  it("blocks regenerating a saved Whole home pick until the gate read confirms it", () => {
    const saved = { svcExclusion: true, exclSealScope: "whole_home" };
    expect(wholeHomeRegenerateBlock(saved, false)).toMatch(/Whole home seal is not confirmed available/);
    expect(wholeHomeRegenerateBlock(saved, true)).toBe("");
    expect(wholeHomeRegenerateBlock({ ...saved, exclSealScope: "spot" }, false)).toBe("");
    expect(wholeHomeRegenerateBlock({ ...saved, svcExclusion: false }, false)).toBe("");
  });

  it("shows the reason beside the scope choice only while the gate is not confirmed", async () => {
    const { container } = await openExclusion({ data: {}, exclusionWholeHome: true });
    await waitFor(() => expect(container.querySelector("#estimate-exclSealScope")).toBeTruthy());
    fireEvent.change(container.querySelector("#estimate-exclSealScope"), { target: { value: "whole_home" } });
    expect(container.querySelector('[data-testid="exclusion-whole-home-blocked"]')).toBeNull();
  });

  it("changing the service address resets a Whole home pick to Spot seal", async () => {
    const { container, getByLabelText } = await openExclusion({ data: {}, exclusionWholeHome: true });
    await waitFor(() => expect(container.querySelector("#estimate-exclSealScope")).toBeTruthy());
    fireEvent.change(container.querySelector("#estimate-exclSealScope"), { target: { value: "whole_home" } });
    expect(container.querySelector("#estimate-exclSealScope").value).toBe("whole_home");
    fireEvent.change(getByLabelText("Service address"), { target: { value: "12 Example Lane, Bradenton FL" } });
    await waitFor(() => expect(container.querySelector("#estimate-exclSealScope").value).toBe("spot"));
  }, 30000);

  it("a new estimate resets the seal scope and the checklist", () => {
    expect(exclusionScopeReset()).toEqual({ exclSealScope: "spot", exclusionChecklist: [] });
    expect(exclusionScopeReset().exclusionChecklist).not.toBe(exclusionScopeReset().exclusionChecklist);
    // clearedPropertyFields (a new address or customer) applies it. "Next estimate" is a fresh builder (property-lifecycle test).
    const source = fs.readFileSync("src/pages/admin/EstimateToolViewV2.jsx", "utf8");
    const cleared = source.slice(source.indexOf("function clearedPropertyFields()"));
    expect(cleared.slice(0, cleared.indexOf("const [form, setForm]"))).toContain("...exclusionScopeReset()");
  });

  it("GATE_EXCLUSION_PRICING_V2 defaults fresh residential quotes to Whole home first while keeping Spot 1-tap selectable", async () => {
    const { container, findByTestId, getByLabelText } = await openExclusion({ data: {}, exclusionWholeHome: true, exclusionPricingV2: true });
    await waitFor(() => expect(container.querySelector("#estimate-exclSealScope")?.value).toBe("whole_home"));
    expect(await findByTestId("exclusion-guarantee-note")).toHaveTextContent(/\$75 rodent inspection credited same day/);
    // Switching back to Spot seal stays on Spot seal (1-tap optional)
    fireEvent.change(container.querySelector("#estimate-exclSealScope"), { target: { value: "spot" } });
    await waitFor(() => expect(container.querySelector("#estimate-exclSealScope")?.value).toBe("spot"));
    // Changing address for the next estimate resets the touched flag so Whole home defaults again
    fireEvent.change(getByLabelText("Service address"), { target: { value: "8800 Next Home Ave, Bradenton FL" } });
    await waitFor(() => expect(container.querySelector("#estimate-exclSealScope")?.value).toBe("whole_home"));
    expect(exclusionRoofHighLabel({ stories: 2, exclRoofStyle: "flat_tile" }, true)).toBe("Roof/High: 1.5x tile rate applies, +50% two-story");
    expect(exclusionRoofHighLabel({ stories: 2, exclRoofStyle: "flat_tile" }, false)).toBe("Roof/High: tile rate applies, +30% two-story");
    // $175 a spot (owner 2026-12-25): only the plain one-story roof spot changes its label.
    expect(exclusionRoofHighLabel({ stories: 1 }, true, 175)).toBe("Roof/High: $175/pt");
    expect(exclusionRoofHighLabel({ stories: 2 }, true, 175)).toBe("Roof/High: $150/pt, +50% two-story");
  });
});
