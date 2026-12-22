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
  HealthCheck: ({ onOpenArticle }) => (
    <div>
      Health and Gaps Workspace
      <button type="button" onClick={() => onOpenArticle({ id: "kb-7", collection: "lawn-archive", title: "Lawn note" })}>
        Open the flagged lawn note
      </button>
    </div>
  ),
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
        if (u.includes("/admin/kb/kb-7")) {
          return { entry: { id: "kb-7", title: "Lawn note", status: "flagged", source: "lawn-archive", content: "Mow high.", tags: [] }, audits: [] };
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

  it("opens the article behind a Health issue on the Articles tab, in its own collection", async () => {
    renderHub("/admin/knowledge?tab=health", "admin");
    fireEvent.click(screen.getByRole("button", { name: "Open the flagged lawn note" }));

    expect(await screen.findByRole("button", { name: "Close entry details" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Articles" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByTestId("location")).toHaveTextContent(/\/admin\/knowledge$/);
    expect(screen.getByRole("button", { name: "Archived Lawn Notes" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("Mow high.")).toBeInTheDocument();

    // Leaving and coming back by the tabs does not reopen it.
    fireEvent.click(screen.getByRole("button", { name: "Company facts" }));
    fireEvent.click(await screen.findByRole("button", { name: "Articles" }));
    await screen.findByText("Rodent Guarantee SOP");
    expect(screen.queryByRole("button", { name: "Close entry details" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Written SOPs" })).toHaveAttribute("aria-pressed", "true");
  });

  it("opens the Create dialog on legacy ?kbTab=create for admin only", async () => {
    renderHub("/admin/knowledge?area=base&kbTab=create", "admin");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText("New knowledge article")).toBeInTheDocument();
    cleanup();

    renderHub("/admin/knowledge?area=base&kbTab=create", "technician");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("places search ahead of the collection controls with a primary New article action", async () => {
    renderHub("/admin/knowledge", "admin");

    const search = await screen.findByRole("searchbox", { name: "Search knowledge base" });
    const collectionGroup = screen.getByRole("group", { name: "Article collection" });
    const newArticle = screen.getByRole("button", { name: "New article" });

    expect(search.compareDocumentPosition(collectionGroup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(newArticle.className).toContain("ui-btn-primary");
  });

  it("shows no count row and never asks for company-wide totals, for an admin or a technician", async () => {
    for (const role of ["admin", "technician"]) {
      renderHub("/admin/knowledge", role);
      await screen.findByText("Rodent Guarantee SOP");
      expect(screen.queryByRole("region", { name: "Knowledge base totals" })).not.toBeInTheDocument();
      expect(screen.queryByText("Tech-Visible")).not.toBeInTheDocument();
      expect(fetch.mock.calls.some(([url]) => String(url).includes("/admin/kb/stats"))).toBe(false);
      cleanup();
    }
  });

  it("asks before a section tab replaces an article with unsaved typing", async () => {
    renderHub("/admin/knowledge", "admin");
    fireEvent.click(await screen.findByRole("button", { name: /Rodent Guarantee SOP/ }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Content" }), { target: { value: "SOP body, half rewritten" } });

    fireEvent.click(screen.getByRole("button", { name: "Company facts" }));
    fireEvent.click(await screen.findByRole("button", { name: "Keep editing" }));
    expect(screen.getByRole("textbox", { name: "Content" })).toHaveValue("SOP body, half rewritten");
    expect(screen.queryByText("Company Facts Workspace")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Company facts" }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard changes" }));
    expect(await screen.findByText("Company Facts Workspace")).toBeInTheDocument();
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
