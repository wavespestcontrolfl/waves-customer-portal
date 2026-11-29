// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import IntegrationHealthSection from "./IntegrationHealthSection";

describe("IntegrationHealthSection 401 handling", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("clears stored staff token and redirects to /admin/login?next=... on 401", async () => {
    const removeItem = vi.fn();
    vi.stubGlobal("localStorage", { getItem: () => "expired-int-jwt", removeItem, length: 0, key: () => null });
    const loc = { pathname: "/admin/settings", search: "?tab=integrations", hash: "", href: "" };
    vi.stubGlobal("location", loc);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 401, json: async () => ({ error: "Expired" }) })));

    render(<IntegrationHealthSection />);
    await waitFor(() => expect(removeItem).toHaveBeenCalledWith("waves_admin_token"));
    expect(loc.href).toBe(`/admin/login?next=${encodeURIComponent("/admin/settings?tab=integrations")}`);
  });
});
