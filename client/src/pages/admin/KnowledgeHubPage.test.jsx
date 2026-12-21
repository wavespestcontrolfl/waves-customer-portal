// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../components/admin/AdminCommandHeader", () => ({
  default: ({ sections = [], activeKey, onSectionChange, ariaLabel, action }) => (
    <nav aria-label={ariaLabel}>
      {sections.map(({ key, label }) => (
        <button
          key={key}
          type="button"
          aria-current={activeKey === key ? "page" : undefined}
          onClick={() => onSectionChange(key)}
        >
          {label}
        </button>
      ))}
      {action && (
        <button type="button" onClick={action.onClick}>
          {action.label}
        </button>
      )}
    </nav>
  ),
}));

vi.mock("./knowledge-base/company-facts/CompanyFactsTab", () => ({
  default: () => <div>Company Facts Workspace</div>,
}));

vi.mock("./knowledge/KnowledgeReader", () => ({
  HealthCheck: () => <div>Health and Gaps Workspace</div>,
}));

import KnowledgeHubPage from "./KnowledgeHubPage";

function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="location">
      {location.pathname}
      {location.search}
    </output>
  );
}

function AdminShellStub({ role = "admin" }) {
  return <Outlet context={{ user: { role } }} />;
}

function renderHub(entry = "/admin/knowledge", role = "admin") {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route element={<AdminShellStub role={role} />}>
          <Route
            path="/admin/knowledge"
            element={(
              <>
                <KnowledgeHubPage />
                <LocationProbe />
              </>
            )}
          />
          <Route path="/admin/settings" element={<LocationProbe />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe("KnowledgeHubPage unified 3-tab workspace", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal("fetch", vi.fn(async (url) => ({
      ok: true,
      json: async () => {
        const u = String(url);
        if (u.includes("/admin/kb/stats")) {
          return { active: 18, techVisible: 0, flagged: 2, stale: 1, lowConfidence: 1 };
        }
        if (u.includes("/admin/kb?")) {
          return {
            entries: [{
              id: "kb-1",
              title: "Rodent Guarantee SOP",
              category: "operations",
              confidence: "high",
              status: "active",
              source: "manual",
              visible_to_techs: false,
              content: "SOP body",
              tags: [],
              updated_at: "2026-11-29T12:00:00Z",
            }],
            total: 1,
          };
        }
        return {};
      },
    })));
    vi.stubGlobal("matchMedia", vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("renders exactly 3 tabs for admin and defaults to Articles", async () => {
    renderHub("/admin/knowledge", "admin");

    expect(screen.getByRole("button", { name: "Articles" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "Company facts" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Health & Gaps" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Tokens" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sources" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Queries" })).not.toBeInTheDocument();
    expect(await screen.findByText("Rodent Guarantee SOP")).toBeInTheDocument();
  });

  it("shows only Articles to technicians and blocks owner-only deep links", async () => {
    renderHub("/admin/knowledge?tab=company-facts", "technician");

    expect(screen.getByRole("button", { name: "Articles" })).toHaveAttribute("aria-current", "page");
    expect(screen.queryByRole("button", { name: "Company facts" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Health & Gaps" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New article" })).not.toBeInTheDocument();
    expect(await screen.findByText("Rodent Guarantee SOP")).toBeInTheDocument();
  });

  it("redirects legacy tokens deep links to Settings -> Integrations for admin only", async () => {
    renderHub("/admin/knowledge?area=base&kbTab=tokens", "admin");
    expect(screen.getByTestId("location")).toHaveTextContent("/admin/settings?tab=integrations");
    cleanup();

    renderHub("/admin/knowledge?area=base&kbTab=tokens", "technician");
    expect(screen.getByTestId("location")).toHaveTextContent("/admin/knowledge?area=base&kbTab=tokens");
    expect(await screen.findByText("Rodent Guarantee SOP")).toBeInTheDocument();
    expect(fetch.mock.calls.some(([url]) => String(url).includes("/tokens/"))).toBe(false);
  });

  it("maps legacy audit/health/company-facts deep links and cleans query params when switching tabs", async () => {
    renderHub("/admin/knowledge?source=alert&area=base&kbTab=audit", "admin");
    expect(screen.getByText("Health and Gaps Workspace")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Health & Gaps" })).toHaveAttribute("aria-current", "page");

    fireEvent.click(screen.getByRole("button", { name: "Company facts" }));
    expect(screen.getByText("Company Facts Workspace")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByTestId("location")).toHaveTextContent("/admin/knowledge?source=alert&tab=company-facts");
    });

    fireEvent.click(screen.getByRole("button", { name: "Articles" }));
    await waitFor(() => {
      expect(screen.getByTestId("location")).toHaveTextContent("/admin/knowledge?source=alert");
    });
  });

  it("opens the Create dialog on legacy ?kbTab=create for admin only", async () => {
    renderHub("/admin/knowledge?area=base&kbTab=create", "admin");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText("New knowledge article")).toBeInTheDocument();
    cleanup();

    renderHub("/admin/knowledge?area=base&kbTab=create", "technician");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("places search and filters ahead of inline totals and collection controls with a primary New article action", async () => {
    renderHub("/admin/knowledge", "admin");

    const search = await screen.findByRole("searchbox", { name: "Search knowledge base" });
    const totals = screen.getByRole("region", { name: "Knowledge base totals" });
    const collectionGroup = screen.getByRole("group", { name: "Article collection" });
    const newArticle = screen.getByRole("button", { name: "New article" });

    expect(search.compareDocumentPosition(totals) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(totals.compareDocumentPosition(collectionGroup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    for (const label of ["Written", "Tech-Visible", "Flagged", "Stale (120d+)", "Needs Review"]) {
      expect(totals).toHaveTextContent(label);
    }
    expect(newArticle.className).toContain("ui-btn-primary");
  });

  it("shows unknown dashes and retry recovery when knowledge base totals fail", async () => {
    let failStats = true;
    const defaultImpl = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, opts) => {
      if (String(url).includes("/admin/kb/stats") && failStats) {
        failStats = false;
        return { ok: false, status: 503, json: async () => ({}) };
      }
      return defaultImpl(url, opts);
    });
    renderHub("/admin/knowledge", "admin");

    expect(await screen.findByText("Knowledge base totals could not be loaded.")).toBeInTheDocument();
    const totals = screen.getByRole("region", { name: "Knowledge base totals" });
    expect(totals.textContent).toContain("—");

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(totals).toHaveTextContent("18"));
  });

  it("uses a single collection select on phone for admins and hides it for technicians", async () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
    vi.stubGlobal("matchMedia", vi.fn(() => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));

    renderHub("/admin/knowledge", "admin");
    const select = await screen.findByRole("combobox", { name: "Article collection" });
    expect(screen.queryByRole("group", { name: "Article collection" })).not.toBeInTheDocument();
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual([
      "Written SOPs",
      "Archived Lawn Notes",
      "Ops Rules (Read-Only)",
      "Cited Research (Read-Only)",
    ]);
    fireEvent.change(select, { target: { value: "lawn-archive" } });
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).includes("source=lawn-archive"))).toBe(true));
    cleanup();

    renderHub("/admin/knowledge", "technician");
    await screen.findByText("Rodent Guarantee SOP");
    expect(screen.queryByRole("combobox", { name: "Article collection" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New article" })).not.toBeInTheDocument();
  });
});
