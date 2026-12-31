// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";

// The header as the page fills it: its actions in order, the section row, the collections row.
vi.mock("../../components/admin/AdminCommandHeader", () => ({
  default: ({
    actions = [], sections = [], activeKey, onSectionChange, ariaLabel,
    secondarySections = [], secondaryActiveKey, onSecondaryChange, secondaryAriaLabel,
  }) => {
    const row = (label, items, active, onChange) => items.length > 0 && (
      <nav aria-label={label}>
        {items.map(({ key, label: text }) => (
          <button key={key} type="button" aria-current={active === key ? "page" : undefined} onClick={() => onChange(key)}>
            {text}
          </button>
        ))}
      </nav>
    );
    return (
      <header>
        <div role="group" aria-label="Header actions">
          {actions.map((action) => (
            <button key={action.label} type="button" onClick={action.onClick}>{action.label}</button>
          ))}
        </div>
        {row(ariaLabel, sections, activeKey, onSectionChange)}
        {row(secondaryAriaLabel, secondarySections, secondaryActiveKey, onSecondaryChange)}
      </header>
    );
  },
}));

// The tab as the page sees it: the state it is told to show, the two header moves it hands back, and its question
// before the page shows another section (once a form was typed in, the move is held until "Leave anyway").
vi.mock("./knowledge-base/company-facts/CompanyFactsTab", () => ({
  default: ({ status, onStatus, headerRef, leaveGuardRef }) => {
    const [adding, setAdding] = React.useState(false);
    const [typed, setTyped] = React.useState(false);
    const [held, setHeld] = React.useState(null);
    React.useEffect(() => {
      headerRef.current = { add: () => setAdding(true), choose: onStatus };
      leaveGuardRef.current = (move) => (typed ? setHeld(() => move) : move());
      return () => { headerRef.current = null; leaveGuardRef.current = null; };
    });
    return (
      <div>
        Company Facts Workspace
        <output data-testid="fact-state">{status}{adding ? " adding" : ""}</output>
        <button type="button" onClick={() => setTyped(true)}>Type in a fact form</button>
        {held && <button type="button" onClick={held}>Leave anyway</button>}
      </div>
    );
  },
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

const headerActions = () => within(screen.getByRole("group", { name: "Header actions" })).getAllByRole("button").map((button) => button.textContent);

describe("KnowledgeHubPage unified 3-tab workspace", () => {
  beforeEach(() => {
    _resetAdminReadCacheForTests();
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
    expect(screen.getByRole("button", { name: "Facts" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Health" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Tokens" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sources" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Queries" })).not.toBeInTheDocument();
    expect(await screen.findByText("Rodent Guarantee SOP")).toBeInTheDocument();
  });

  it("shows only Articles to technicians and blocks owner-only deep links", async () => {
    renderHub("/admin/knowledge?tab=company-facts", "technician");

    // One section needs no section row, and a technician has no collections to choose from.
    expect(screen.queryByRole("navigation")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Facts" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Health" })).not.toBeInTheDocument();
    expect(headerActions()).toEqual(["Ask a question"]);
    expect(await screen.findByText("Rodent Guarantee SOP")).toBeInTheDocument();
    expect(screen.queryByText("Company Facts Workspace")).not.toBeInTheDocument();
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
    expect(screen.getByRole("button", { name: "Health" })).toHaveAttribute("aria-current", "page");

    fireEvent.click(screen.getByRole("button", { name: "Facts" }));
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
    expect(screen.getByRole("button", { name: "Lawn" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByText("Mow high.")).toBeInTheDocument();

    // Leaving and coming back by the tabs does not reopen it.
    fireEvent.click(screen.getByRole("button", { name: "Facts" }));
    fireEvent.click(await screen.findByRole("button", { name: "Articles" }));
    await screen.findByText("Rodent Guarantee SOP");
    expect(screen.queryByRole("button", { name: "Close entry details" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Written" })).toHaveAttribute("aria-current", "page");
  });

  it("opens the Create dialog on legacy ?kbTab=create for admin only", async () => {
    renderHub("/admin/knowledge?area=base&kbTab=create", "admin");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "New article" })).toBeInTheDocument();
    cleanup();

    renderHub("/admin/knowledge?area=base&kbTab=create", "technician");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("leads the header with New article and Ask a question, and names the collections in its second row", async () => {
    renderHub("/admin/knowledge", "admin");
    await screen.findByText("Rodent Guarantee SOP");

    expect(headerActions()).toEqual(["Article", "Ask a question"]);
    const collections = within(screen.getByRole("navigation", { name: "Article collection" })).getAllByRole("button");
    expect(collections.map((button) => button.textContent)).toEqual(["Written", "Lawn", "Rules", "Research"]);
    expect(collections[0]).toHaveAttribute("aria-current", "page");
    // One way in for each: the list below repeats neither.
    expect(screen.getAllByRole("button", { name: "Article" })).toHaveLength(1);
    expect(screen.queryByRole("combobox", { name: "Article collection" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Article" }));
    expect(screen.getByRole("dialog", { name: "New article" })).toBeInTheDocument();
    cleanup();

    // New article and the collections belong to Articles: Health & Gaps shows neither, and no second row.
    renderHub("/admin/knowledge?tab=health", "admin");
    expect(headerActions()).toEqual(["Ask a question"]);
    expect(screen.getAllByRole("navigation")).toHaveLength(1);
  });

  it("leads Company facts with Add draft and names its states in the header's second row", async () => {
    renderHub("/admin/knowledge?tab=company-facts", "admin");
    const state = () => screen.getByTestId("fact-state").textContent;
    const stateButton = (name) => within(screen.getByRole("navigation", { name: "Fact state" })).getByRole("button", { name });

    expect(headerActions()).toEqual(["Draft", "Ask a question"]);
    expect(within(screen.getByRole("navigation", { name: "Fact state" })).getAllByRole("button").map((button) => button.textContent))
      .toEqual(["Drafts", "Approved", "Retired"]);
    expect(stateButton("Drafts")).toHaveAttribute("aria-current", "page");
    expect(screen.queryByRole("navigation", { name: "Article collection" })).not.toBeInTheDocument();

    // A tap on a state goes to the tab, which answers with the state to show.
    fireEvent.click(stateButton("Approved"));
    expect(state()).toBe("approved");
    expect(stateButton("Approved")).toHaveAttribute("aria-current", "page");
    fireEvent.click(screen.getByRole("button", { name: "Draft" }));
    expect(state()).toBe("approved adding");

    // Another section and back: the list starts at Drafts again.
    fireEvent.click(screen.getByRole("button", { name: "Health" }));
    fireEvent.click(screen.getByRole("button", { name: "Facts" }));
    expect(state()).toBe("draft");
  });

  it("loads the collection a tap names, and asks first when an article has unsaved typing", async () => {
    renderHub("/admin/knowledge", "admin");
    const asked = (text) => fetch.mock.calls.some(([url]) => String(url).includes(text));
    fireEvent.click(await screen.findByRole("button", { name: /Rodent Guarantee SOP/ }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Content" }), { target: { value: "SOP body, half rewritten" } });

    fireEvent.click(screen.getByRole("button", { name: "Lawn" }));
    fireEvent.click(await screen.findByRole("button", { name: "Keep editing" }));
    expect(screen.getByRole("textbox", { name: "Content" })).toHaveValue("SOP body, half rewritten");
    expect(screen.getByRole("button", { name: "Written" })).toHaveAttribute("aria-current", "page");
    expect(asked("source=lawn-archive")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Lawn" }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(asked("source=lawn-archive")).toBe(true));
    expect(screen.getByRole("button", { name: "Lawn" })).toHaveAttribute("aria-current", "page");
    // The article from the other collection is closed, not carried across.
    expect(screen.queryByRole("button", { name: "Close entry details" })).not.toBeInTheDocument();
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

    fireEvent.click(screen.getByRole("button", { name: "Facts" }));
    fireEvent.click(await screen.findByRole("button", { name: "Keep editing" }));
    expect(screen.getByRole("textbox", { name: "Content" })).toHaveValue("SOP body, half rewritten");
    expect(screen.queryByText("Company Facts Workspace")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Facts" }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard changes" }));
    expect(await screen.findByText("Company Facts Workspace")).toBeInTheDocument();
  });

  it("asks the open Company facts tab before a section tab replaces it", async () => {
    renderHub("/admin/knowledge?tab=company-facts", "admin");
    fireEvent.click(screen.getByRole("button", { name: "Type in a fact form" }));
    fireEvent.click(screen.getByRole("button", { name: "Health" }));
    expect(screen.getByText("Company Facts Workspace")).toBeInTheDocument();
    expect(screen.queryByText("Health and Gaps Workspace")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Leave anyway" }));
    expect(await screen.findByText("Health and Gaps Workspace")).toBeInTheDocument();
  });

  it("asks before Escape drops a New article someone typed in, and lets Cancel close it without a question", async () => {
    renderHub("/admin/knowledge", "admin");
    const popup = () => screen.queryByRole("dialog", { name: "New article" });
    const open = () => fireEvent.click(screen.getByRole("button", { name: "Article" }));
    const escape = () => fireEvent.keyDown(document.activeElement, { key: "Escape" });

    // Nothing typed: Escape closes it at once.
    open();
    escape();
    expect(popup()).not.toBeInTheDocument();

    open();
    fireEvent.change(screen.getByLabelText(/Title/), { target: { value: "Half an article" } });
    escape();
    fireEvent.click(await screen.findByRole("button", { name: "Keep editing" }));
    expect(screen.getByLabelText(/Title/)).toHaveValue("Half an article");
    escape();
    fireEvent.click(await screen.findByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(popup()).not.toBeInTheDocument());

    // A switch turned is a change too.
    open();
    fireEvent.click(screen.getByRole("switch", { name: "Visible to technicians" }));
    escape();
    fireEvent.click(await screen.findByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(popup()).not.toBeInTheDocument());

    // Cancel is the plain way out.
    open();
    fireEvent.change(screen.getByLabelText(/Title/), { target: { value: "Half an article" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(popup()).not.toBeInTheDocument();
    expect(screen.queryByText("Leave without saving your changes?")).not.toBeInTheDocument();
  });

  it("shows the collections as words on a phone too, with no drop-down, and none to a technician", async () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
    vi.stubGlobal("matchMedia", vi.fn(() => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));

    renderHub("/admin/knowledge", "admin");
    await screen.findByText("Rodent Guarantee SOP");
    expect(screen.queryByRole("combobox", { name: "Article collection" })).not.toBeInTheDocument();
    fireEvent.click(within(screen.getByRole("navigation", { name: "Article collection" })).getByRole("button", { name: "Lawn" }));
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).includes("source=lawn-archive"))).toBe(true));

    // An open article on a phone: a plain Back, no arrow character.
    fireEvent.click(await screen.findByRole("button", { name: /Rodent Guarantee SOP/ }));
    expect(screen.getByRole("button", { name: "Back" })).toHaveTextContent(/^Back$/);
    cleanup();

    renderHub("/admin/knowledge", "technician");
    await screen.findByText("Rodent Guarantee SOP");
    expect(screen.queryByRole("navigation", { name: "Article collection" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Article" })).not.toBeInTheDocument();
  });
});
