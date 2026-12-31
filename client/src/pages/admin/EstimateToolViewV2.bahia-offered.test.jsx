// @vitest-environment jsdom
// A bahia lawn is quoted like any other (owner 2026-12-30): the grass picker always lists it, whatever the server's settings answer says.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EstimateToolViewV2 from "./EstimateToolViewV2";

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

function grassOptions(container) {
  const select = Array.from(container.querySelectorAll("select")).find((sel) =>
    Array.from(sel.options).some((o) => o.value === "st_augustine"),
  );
  return select ? Array.from(select.options).map((o) => o.value) : null;
}

function stubFetch(pricingConfig) {
  vi.stubGlobal(
    "fetch",
    vi.fn((url) => {
      const path = String(url);
      if (path.includes("/admin/discounts")) return jsonResponse([]);
      if (path.includes("/admin/pricing-config/lawn_pricing_v2")) return jsonResponse(pricingConfig);
      return jsonResponse({});
    }),
  );
}

async function lawnGrassOptions(pricingConfig, expectBahia) {
  stubFetch(pricingConfig);
  const { container } = render(
    <MemoryRouter>
      <EstimateToolViewV2 />
    </MemoryRouter>,
  );
  fireEvent.click(findCheckboxByLabel(container, /^\s*Lawn Care\s*$/));
  await waitFor(() => {
    const options = grassOptions(container);
    expect(options).toBeTruthy();
    expect(options.includes("bahia")).toBe(expectBahia);
  });
  return grassOptions(container);
}

beforeEach(() => {
  localStorage.setItem("waves_admin_token", "test-token");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("Bahia as a new lawn plan", () => {
  it.each([[{}], [{ subFeaturesAvailable: {} }], [{ subFeaturesAvailable: { bahiaOffered: false } }]])("is always offered (%j)", async (config) => {
    expect(await lawnGrassOptions(config, true)).toEqual(["st_augustine", "bermuda", "zoysia", "bahia"]);
  });
});
