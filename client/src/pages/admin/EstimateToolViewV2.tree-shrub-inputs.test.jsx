// @vitest-environment jsdom
// Tree & Shrub program + access selects (estimator pricing audit INP-004):
// the builder used to hardcode the 6x program with easy access, so access
// minutes never priced. Both selects exist ONLY while Tree & Shrub is selected, default to
// the mandated standard/easy, and the program names are application counts
// (owner directive 2026-08-04 — no Standard/Enhanced/Premium names). The
// office picks 6x or 4x; 9x left the picker 2026-12-24 (owner).
import React from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EstimateToolViewV2, { sellableTreeShrubTier, TREE_SHRUB_PROGRAM_OPTIONS } from "./EstimateToolViewV2";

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

function findSelectWithOption(container, value) {
  return Array.from(container.querySelectorAll("select")).find((sel) =>
    Array.from(sel.options).some((o) => o.value === value),
  );
}

beforeEach(() => {
  localStorage.setItem("waves_admin_token", "test-token");
  vi.stubGlobal(
    "fetch",
    vi.fn((url) => {
      const path = String(url);
      if (path.includes("/admin/discounts")) return jsonResponse([]);
      return jsonResponse({});
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("tree & shrub access select", () => {
  it.each(["admin", "technician"])("shows for %s while Tree & Shrub is selected, with no Program field: the customer picks 4 or 6", async (role) => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role }));
    const { container } = render(
      <MemoryRouter>
        <EstimateToolViewV2 />
      </MemoryRouter>,
    );
    const accessSelect = () => findSelectWithOption(container, "difficult");

    let tsBox;
    await waitFor(() => {
      tsBox = findCheckboxByLabel(container, /^\s*Tree & Shrub\s*$/);
      expect(tsBox).toBeTruthy();
    });
    expect(tsBox).toHaveAttribute('aria-checked', 'false');
    expect(accessSelect()).toBeUndefined();

    fireEvent.click(tsBox);
    await waitFor(() => expect(accessSelect()).toBeTruthy());
    expect(findSelectWithOption(container, "four_x")).toBeUndefined();
    expect(Array.from(accessSelect().options).map((o) => o.value)).toEqual(["easy", "moderate", "difficult"]);
    expect(accessSelect().value).toBe("easy");
    fireEvent.change(accessSelect(), { target: { value: "moderate" } });
    expect(accessSelect().value).toBe("moderate");

    // Clear All resets it, so a moderate pick never rides into the next property's quote.
    const clearAll = Array.from(container.querySelectorAll("button")).find((b) => /^\s*Clear All\s*$/i.test(b.textContent || ""));
    fireEvent.click(clearAll);
    await waitFor(() => expect(accessSelect()?.value).toBe("easy"));

    // The commercial ornamental pricer has a fixed cadence and no access term.
    const commercial = findSelectWithOption(container, "YES");
    fireEvent.change(commercial, { target: { value: "YES" } });
    await waitFor(() => expect(accessSelect()).toBeUndefined());
    fireEvent.change(commercial, { target: { value: "NO" } });
    await waitFor(() => expect(accessSelect()).toBeTruthy());

    // Deselecting the service hides it again.
    fireEvent.click(tsBox);
    await waitFor(() => expect(accessSelect()).toBeUndefined());
  });
});

describe("sellableTreeShrubTier — what the builder submits", () => {
  it("submits the retired 4x light and 9x tiers as 6x, matching what the picker shows", () => {
    expect(sellableTreeShrubTier("light")).toBe("standard");
    expect(sellableTreeShrubTier(undefined)).toBe("standard");
    expect(sellableTreeShrubTier("")).toBe("standard");
    expect(sellableTreeShrubTier("standard")).toBe("standard");
    expect(sellableTreeShrubTier("enhanced")).toBe("standard");
    expect(sellableTreeShrubTier("four_x")).toBe("four_x");
  });

  it("lists 6x and 4x, never 9x, for a quote that went out with one program", () => {
    expect(TREE_SHRUB_PROGRAM_OPTIONS).toEqual([
      { value: "standard", label: "6x applications/yr" },
      { value: "four_x", label: "4x applications/yr" },
    ]);
  });
});

describe("tree density box", () => {
  it("shows only while a picked service reads it, and keeps its value while hidden", async () => {
    const { container } = render(
      <MemoryRouter>
        <EstimateToolViewV2 />
      </MemoryRouter>,
    );

    let tsBox;
    await waitFor(() => {
      tsBox = findCheckboxByLabel(container, /^\s*Tree & Shrub\s*$/);
      expect(tsBox).toBeTruthy();
    });
    expect(container.querySelector("#estimate-treeDensity")).toBeNull();

    fireEvent.click(tsBox);
    await waitFor(() => {
      expect(container.querySelector("#estimate-treeDensity")).toBeTruthy();
    });
    fireEvent.change(container.querySelector("#estimate-treeDensity"), {
      target: { value: "HEAVY" },
    });

    fireEvent.click(tsBox);
    await waitFor(() => {
      expect(container.querySelector("#estimate-treeDensity")).toBeNull();
    });

    // Hidden, not cleared: the value comes back with the service.
    fireEvent.click(tsBox);
    await waitFor(() => {
      expect(container.querySelector("#estimate-treeDensity")).toBeTruthy();
    });
    expect(container.querySelector("#estimate-treeDensity").value).toBe("HEAVY");
  });
});
