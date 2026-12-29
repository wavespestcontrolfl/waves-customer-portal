// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SettingsPage from "./SettingsPage";
import { trackAdminPageView } from "../../lib/adminUsage";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";

afterEach(_resetAdminReadCacheForTests);

vi.mock("../../hooks/useIsMobile", () => ({ default: () => true }));
vi.mock("../../lib/adminUsage", () => ({ trackAdminPageView: vi.fn() }));

function response(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}

function mountMobile(initialEntry = "/admin/settings") {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route path="/admin/settings" element={<SettingsPage />} />
        <Route path="/admin/more" element={<div>Redirected to More Menu</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

let userRole;

beforeEach(() => {
  userRole = "admin";
  trackAdminPageView.mockClear();
  vi.stubGlobal("localStorage", { getItem: () => "synthetic-token" });
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const path = String(url).replace(/^\/api/, "");
    if (path === "/health") return response({ status: "ok", environment: "synthetic", gates: {} });
    if (path === "/admin/auth/me") {
      return response({ id: "synthetic-user", name: "Synthetic operator", email: "operator@example.invalid", role: userRole });
    }
    if (path === "/admin/integrations/health") {
      return response({
        integrations: [{
          id: "synthetic-provider",
          name: "Synthetic provider",
          category: "Messaging",
          description: "Synthetic integration.",
          health: { status: "connected", label: "Connected", reason: "Ready" },
          gates: [],
          env: [],
        }],
      });
    }
    if (path === "/admin/claude-access") return response({ on: true, changes: true, key: null, areas: [] });
    if (path === "/admin/glasses/passes") return response({ phones: [] });
    if (path === "/admin/gbp/locations") return response({ locations: [] });
    if (path === "/admin/settings/linkedin/status") return response({ configured: false });
    if (path === "/admin/schedule/blackout-dates") return response({ blackouts: [], weeklyDaysOff: [0], holidays: [] });
    return response({});
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("SettingsPage on mobile without ?tab=", () => {
  it("opens directly on General with full settings tabs instead of redirecting back to /admin/more", async () => {
    mountMobile("/admin/settings");

    expect(await screen.findByText("Signed in as", { exact: true })).toBeInTheDocument();
    expect(screen.queryByText("Redirected to More Menu")).not.toBeInTheDocument();
    expect(trackAdminPageView).toHaveBeenCalledWith({
      pathname: "/admin/settings",
      search: "?tab=general",
      authoritative: true,
    });

    fireEvent.click(screen.getByRole("button", { name: "Integrations" }));
    expect(await screen.findByText("Synthetic provider", { exact: true })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Scheduling" }));
    expect(await screen.findByText("Blackout days", { exact: true })).toBeInTheDocument();
  });

  it("keeps owner-only settings tabs hidden for technicians on mobile /admin/settings", async () => {
    userRole = "technician";
    mountMobile("/admin/settings");

    expect(await screen.findByText("Signed in as", { exact: true })).toBeInTheDocument();
    expect(screen.queryByText("Redirected to More Menu")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Integrations" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Scheduling" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Advanced" })).toBeInTheDocument();
  });
});

it("shows staff settings even if the separate system status read never returns", async () => {
  const respond = fetch.getMockImplementation();
  fetch.mockImplementation((url, ...args) => url === "/api/health" ? new Promise(() => {}) : respond(url, ...args));
  mountMobile("/admin/settings");
  expect(await screen.findByText("Signed in as")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Integrations" })).toBeInTheDocument();
});

it.each([["admin", 6], ["technician", 2]])("shows only the %s's settings tabs and reaches Usage without a picker", async (role, count) => {
  userRole = role;
  mountMobile("/admin/settings");
  await screen.findByText("Signed in as");
  expect(screen.queryByRole("combobox", { name: "Go to setting" })).not.toBeInTheDocument();
  const groups = within(screen.getByRole("navigation", { name: "Settings section" }));
  expect(groups.getAllByRole("button")).toHaveLength(count);
  fireEvent.click(groups.getByRole("button", { name: "Advanced" }));
  if (role === "admin") {
    const pages = within(screen.getByRole("navigation", { name: "Settings page" }));
    fireEvent.click(pages.getByRole("button", { name: "Usage" }));
  } else {
    expect(screen.queryByRole("navigation", { name: "Settings page" })).not.toBeInTheDocument();
  }
  expect(await screen.findByRole("heading", { name: "Portal usage" })).toBeInTheDocument();
});
