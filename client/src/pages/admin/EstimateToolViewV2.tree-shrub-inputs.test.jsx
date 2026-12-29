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
import EstimateToolViewV2, { sellableTreeShrubTier, treeShrubProgramOptions } from "./EstimateToolViewV2";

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
  return label ? label.querySelector('input[type="checkbox"]') : null;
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

describe("tree & shrub program and access selects", () => {
  it("render only while Tree & Shrub is selected, default standard/easy, and offer 6x and 4x, never 9x", async () => {
    // A technician quotes one program, so the Program select shows.
    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "technician" }));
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
    expect(tsBox.checked).toBe(false);
    expect(findSelectWithOption(container, "four_x")).toBeUndefined();
    expect(findSelectWithOption(container, "difficult")).toBeUndefined();

    fireEvent.click(tsBox);

    let program;
    let access;
    await waitFor(() => {
      program = findSelectWithOption(container, "four_x");
      access = findSelectWithOption(container, "difficult");
      expect(program).toBeTruthy();
      expect(access).toBeTruthy();
    });

    expect(Array.from(program.options).map((o) => o.value)).toEqual([
      "standard",
      "four_x",
    ]);
    expect(Array.from(program.options).map((o) => o.textContent)).toEqual([
      "6x applications/yr",
      "4x applications/yr",
    ]);
    expect(program.value).toBe("standard");
    expect(Array.from(access.options).map((o) => o.value)).toEqual([
      "easy",
      "moderate",
      "difficult",
    ]);
    expect(access.value).toBe("easy");

    fireEvent.change(program, { target: { value: "four_x" } });
    fireEvent.change(access, { target: { value: "moderate" } });
    expect(program.value).toBe("four_x");
    expect(access.value).toBe("moderate");

    // Clear All resets both billable choices to the mandated defaults so a
    // 4x / moderate pick never rides into the next property's quote.
    const clearAll = Array.from(container.querySelectorAll("button")).find((b) =>
      /^\s*Clear All\s*$/i.test(b.textContent || ""),
    );
    expect(clearAll).toBeTruthy();
    fireEvent.click(clearAll);
    await waitFor(() => {
      const p = findSelectWithOption(container, "four_x");
      const a = findSelectWithOption(container, "difficult");
      expect(p).toBeTruthy();
      expect(a).toBeTruthy();
      expect(p.value).toBe("standard");
      expect(a.value).toBe("easy");
    });
    program = findSelectWithOption(container, "four_x");
    access = findSelectWithOption(container, "difficult");
    fireEvent.change(program, { target: { value: "four_x" } });
    fireEvent.change(access, { target: { value: "moderate" } });

    // Commercial estimates price through the commercial ornamental pricer
    // (fixed cadence, no access term) — the controls must not render there.
    const commercial = findSelectWithOption(container, "YES");
    expect(commercial).toBeTruthy();
    fireEvent.change(commercial, { target: { value: "YES" } });
    await waitFor(() => {
      expect(findSelectWithOption(container, "four_x")).toBeUndefined();
    });
    fireEvent.change(commercial, { target: { value: "NO" } });
    await waitFor(() => {
      expect(findSelectWithOption(container, "four_x")).toBeTruthy();
    });

    // Deselecting the service hides the controls again.
    fireEvent.click(tsBox);
    await waitFor(() => {
      expect(findSelectWithOption(container, "four_x")).toBeUndefined();
    });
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

  it("offers 4x to the office and not to a technician", () => {
    expect(treeShrubProgramOptions({ walkup: false }).map((o) => o.value)).toEqual(["standard", "four_x"]);
    expect(treeShrubProgramOptions({ walkup: true }).map((o) => o.value)).toEqual(["standard"]);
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
