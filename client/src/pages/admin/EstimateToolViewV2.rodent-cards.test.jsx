// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EstimateToolViewV2 from "./EstimateToolViewV2";

vi.mock("../../components/admin/EstimateSendDialog", () => ({ useEstimateSend: () => vi.fn() }));

function jsonResponse(body, status = 200) {
  return {
    ok: status < 400,
    status,
    json: async () => body,
    clone() { return this; },
    text: async () => JSON.stringify(body),
  };
}

describe("EstimateToolViewV2 rodent cards", () => {
  beforeEach(() => {
    localStorage.setItem("waves_admin_token", "qa-token");
    vi.stubGlobal("fetch", vi.fn((url) => {
      const path = String(url);
      if (path.includes("/admin/pricing-config/rodent_dead_animal_removal")) {
        return Promise.resolve(jsonResponse({ featureAvailable: true }));
      }
      if (path.includes("/admin/pricing-config/lawn_pricing_v2")) {
        return Promise.resolve(jsonResponse({
          areaAddOns: { enabled: false, visitContexts: [], items: [] },
        }));
      }
      if (path.includes("/discounts")) return Promise.resolve(jsonResponse([]));
      return Promise.resolve(jsonResponse({}));
    }));
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("places Dead Rodent Removal & Odor Treatment inside Trapping & Removal and keeps Rodent Guarantee inside Exclusion & Guarantee", async () => {
    render(
      <MemoryRouter>
        <EstimateToolViewV2 initialAddress="500 Example Court, Venice, FL 34285" />
      </MemoryRouter>,
    );

    const trappingTitle = await screen.findByText("Trapping & Removal");
    const trappingCard = trappingTitle.closest("div.rounded-xs");
    const exclusionTitle = screen.getByText("Exclusion & Guarantee");
    const exclusionCard = exclusionTitle.closest("div.rounded-xs");

    expect(trappingCard).not.toBeNull();
    expect(exclusionCard).not.toBeNull();

    const deadAnimalCheckbox = await within(trappingCard).findByRole("checkbox", {
      name: "Dead Rodent Removal & Odor Treatment",
    });
    expect(deadAnimalCheckbox).toBeInTheDocument();
    expect(within(exclusionCard).queryByRole("checkbox", {
      name: "Dead Rodent Removal & Odor Treatment",
    })).not.toBeInTheDocument();

    expect(within(exclusionCard).getByRole("checkbox", {
      name: "Rodent Guarantee Service",
    })).toBeInTheDocument();

    fireEvent.click(deadAnimalCheckbox);
    expect(within(trappingCard).getByTestId("dead-animal-note")).toBeInTheDocument();
  });
});
