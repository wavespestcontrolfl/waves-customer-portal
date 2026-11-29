// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../hooks/useFeatureFlag", () => ({
  refetchFlags: vi.fn(),
}));

import DesignSystemFlagsPage from "./_DesignSystemFlagsPage";

function jsonResp(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 500 ? "Internal Server Error" : "OK",
    json: async () => body,
  };
}

describe("DesignSystemFlagsPage hardening", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", {
      getItem: (k) => (k === "waves_admin_token" ? "flag-jwt" : null),
      removeItem: vi.fn(),
      length: 0,
      key: () => null,
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("catches toggle failures, keeps the switch unchanged, and renders an inline alert", async () => {
    const fetchMock = vi.fn(async (url) => {
      if (String(url).endsWith("/admin/feature-flags/all")) {
        return jsonResp({
          users: [{ id: "u-1", name: "Operator", role: "admin" }],
          flag_keys: ["ff_invoice_send_receipt"],
          states: { "u-1": { ff_invoice_send_receipt: false } },
        });
      }
      if (String(url).endsWith("/admin/feature-flags/visual-service-notes")) {
        return jsonResp({ settings: { enabled: false, required: false } });
      }
      if (String(url).endsWith("/admin/feature-flags/toggle")) {
        return jsonResp({ error: "Database error" }, 500);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<DesignSystemFlagsPage />);
    await screen.findByText("Your flags — Operator");
    const switches = screen.getAllByRole("switch");
    // Index 2 is the first per-user flag switch (after 2 global visual-notes switches).
    const flagSwitch = switches[2];
    expect(flagSwitch).toHaveAttribute("aria-checked", "false");
    fireEvent.click(flagSwitch);
    expect(await screen.findByRole("alert")).toHaveTextContent("Error: 500 Internal Server Error");
    expect(flagSwitch).toHaveAttribute("aria-checked", "false");
  });

  it("clears token and redirects with ?next= on 401", async () => {
    const removeItem = vi.fn();
    vi.stubGlobal("localStorage", { getItem: () => "expired-flag-jwt", removeItem, length: 0, key: () => null });
    const loc = { pathname: "/admin/_design-system/flags", search: "", hash: "", href: "" };
    vi.stubGlobal("location", loc);
    vi.stubGlobal("fetch", vi.fn(async () => jsonResp({ error: "Expired" }, 401)));

    render(<DesignSystemFlagsPage />);
    await waitFor(() => expect(removeItem).toHaveBeenCalledWith("waves_admin_token"));
    expect(loc.href).toBe(`/admin/login?next=${encodeURIComponent("/admin/_design-system/flags")}`);
  });
});
