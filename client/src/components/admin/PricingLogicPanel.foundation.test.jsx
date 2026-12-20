// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PricingLogicPanel from "./PricingLogicPanel";

const pricingConfig = {
  config_key: "global_adjustments",
  name: "Global adjustments",
  category: "global",
  data: { slopes: [{ label: "Flat", multiplier: 1 }] },
};

function response(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}

beforeEach(() => {
  vi.stubGlobal("localStorage", {
    getItem: (key) => key === "waves_admin_token"
      ? "synthetic-token"
      : key === "waves_admin_user"
        ? JSON.stringify({ role: "admin" })
        : null,
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const renderPanel = (search = "") => render(<MemoryRouter initialEntries={[`/admin/pricing-logic${search}`]}><PricingLogicPanel /></MemoryRouter>);

describe("PricingLogicPanel foundation", () => {
  it("keeps seconds in Recent changes audit timestamps", async () => {
    const changedAt = "2026-09-12T19:08:09Z";
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (url === "/api/admin/pricing-config") return response({ configs: [] });
      if (url.startsWith("/api/admin/pricing-config/changelog")) return response({ entries: [] });
      if (url === "/api/admin/pricing-config/audit-log?limit=all") {
        return response({ logs: [{
          config_key: "pest_base", changed_by: "Fixture admin", changed_at: changedAt,
        }] });
      }
      throw new Error(`Unexpected request: GET ${url}`);
    }));

    renderPanel("?service=history");

    const expectedTimestamp = new Date(changedAt).toLocaleString(undefined, {
      year: "numeric", month: "short", day: "numeric", hour: "2-digit",
      minute: "2-digit", second: "2-digit",
    });
    expect(await screen.findByText(expectedTimestamp)).toBeInTheDocument();
  });

  it("says the one-time pest floor and multiple price only quotes made before 11-26 (new quotes use fixed numbers)", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (url === "/api/admin/pricing-config") {
        return response({ configs: [{ config_key: "onetime_pest", name: "One-Time Pest Pricing", category: "one_time", data: { floor: 199, multiplier: 2.2 } }] });
      }
      if (url === "/api/admin/pricing-config/audit-log?limit=all") return response({ logs: [] });
      throw new Error(`Unexpected request: GET ${url}`);
    }));

    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "One-time" }));
    expect(await screen.findAllByText("Applies to quotes made before 11-26 and to apartment/condo (bedroom-priced) quotes. New house quotes use a fixed $199 / 1.8x / 10% minimum.")).toHaveLength(2);
  });

  it("keeps an unsaved raw JSON draft open when its request fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
      if (url === "/api/admin/pricing-config") return response({ configs: [pricingConfig] });
      if (url === "/api/admin/pricing-config/audit-log?limit=all") return response({ logs: [] });
      if (url === "/api/admin/pricing-config/global_adjustments" && options.method === "PUT") {
        return response({ error: "Synthetic save failure" }, 500);
      }
      throw new Error(`Unexpected request: ${options.method || "GET"} ${url}`);
    }));

    renderPanel("?service=global");
    fireEvent.click(await screen.findByRole("button", { name: "Raw JSON" }));
    const editor = screen.getByLabelText("Configuration JSON");
    fireEvent.change(editor, { target: { value: '{"value":41,"enabled":true}' } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByText("Save failed: Global adjustments. Synthetic save failure")).toBeInTheDocument();
    expect(screen.getByLabelText("Configuration JSON")).toHaveValue('{"value":41,"enabled":true}');
  });

  it("opens a second cell only after an earlier array save finishes, so its draft is never lost", async () => {
    let finishSave;
    let { data } = pricingConfig; // what the server holds
    vi.stubGlobal("fetch", vi.fn((url, options = {}) => {
      if (url === "/api/admin/pricing-config") return Promise.resolve(response({ configs: [{ ...pricingConfig, data }] }));
      if (/(lawn-brackets|discount-rules)$/.test(url)) return Promise.resolve(response({}));
      if (url === "/api/admin/pricing-config/audit-log?limit=all") return Promise.resolve(response({ logs: [] }));
      if (url === "/api/admin/pricing-config/global_adjustments" && options.method === "PUT") {
        return new Promise((resolve) => { finishSave = () => { ({ data } = JSON.parse(options.body)); resolve(response({ success: true })); }; });
      }
      throw new Error(`Unexpected request: ${options.method || "GET"} ${url}`);
    }));

    renderPanel("?service=global");
    const cells = await screen.findAllByTitle("Click to edit");
    fireEvent.click(cells[0]);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Level" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });

    fireEvent.click(screen.getAllByTitle("Click to edit")[1]);
    expect(screen.queryByRole("spinbutton")).not.toBeInTheDocument();
    finishSave();
    await waitFor(() => expect(screen.getByText("Level")).toBeEnabled());

    fireEvent.click(screen.getAllByTitle("Click to edit")[1]);
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "2" } });
    expect(screen.getByText("Level")).toBeInTheDocument();
    expect(screen.getByRole("spinbutton")).toHaveValue(2);
  });
});
