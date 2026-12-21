// @vitest-environment jsdom
// Usage-beacon contract for the Agents hub (Codex #2961 r15): an invalid
// ?tab= deep link renders the Overview fallback WITHOUT rewriting the URL,
// so the page must authoritatively report the tab it actually rendered —
// never the raw query value.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./AutoDispatchPage", () => ({ default: () => <div>Auto-Dispatch workspace</div> }));

vi.mock("./AgentShadowDraftsPage", () => ({
  default: () => <div>Shadow workspace</div>,
}));
vi.mock("./PendingDraftsTab", () => ({
  default: () => <div>Drafts workspace</div>,
}));
vi.mock("./agents/AgentControlCenterTab", () => ({
  default: () => <div>Control center workspace</div>,
}));
vi.mock("./AgentModelsTab", () => ({
  default: () => <div>Models workspace</div>,
}));
vi.mock("./AgentActivityTab", () => ({
  default: () => <div>Activity workspace</div>,
}));
vi.mock("../../lib/adminUsage", () => ({
  trackAdminPageView: vi.fn(),
}));
vi.mock("../../utils/admin-fetch", () => ({ adminFetch: vi.fn() }));

import AgentsHubPage from "./AgentsHubPage";
import { trackAdminPageView } from "../../lib/adminUsage";
import { adminFetch } from "../../utils/admin-fetch";
import { useLocation } from "react-router-dom";

const HUB = { features: { queue: false }, areas: [{ key: "sms", label: "SMS & messaging" }, { key: "calls", label: "Calls" }] };

afterEach(() => { cleanup(); localStorage.clear(); });
beforeEach(() => {
  localStorage.setItem("waves_admin_user", JSON.stringify({ role: "admin" }));
  trackAdminPageView.mockClear();
  adminFetch.mockReset();
  adminFetch.mockImplementation(async (path) => {
    if (path === "/admin/agents/control/hub") return HUB;
    throw new Error(`unexpected fetch ${path}`);
  });
});

function LocationSpy() {
  return <output data-testid="search">{useLocation().search}</output>;
}

function renderHub(entry = "/admin/agents") {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/admin/agents" element={<><AgentsHubPage /><LocationSpy /></>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("AgentsHubPage area strip", () => {
  it("shows the product-area strip on the Models tab only and writes ?area= without touching ?tab=", async () => {
    renderHub("/admin/agents?tab=models");
    expect(screen.getByText("Models workspace")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "SMS" }));
    expect(screen.getByTestId("search")).toHaveTextContent("?tab=models&area=sms");
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    expect(screen.getByTestId("search")).toHaveTextContent("?tab=models");
    // The beacon reports the tab alone, never the area (the lib dedupes re-asserts).
    expect(trackAdminPageView).toHaveBeenCalledWith(expect.objectContaining({ search: "?tab=models" }));
    expect(trackAdminPageView).not.toHaveBeenCalledWith(expect.objectContaining({ search: expect.stringContaining("area") }));
  });

  it("renders the Control center as Overview with the area strip, and labels the activity tab Runs", async () => {
    renderHub("/admin/agents?tab=overview");
    expect(await screen.findByText("Control center workspace")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Runs" })).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Calls" }));
    expect(screen.getByTestId("search")).toHaveTextContent("?tab=overview&area=calls");
  });

  it("holds Overview on Loading until the hub probe answers, whatever feature flags it sends", async () => {
    let answer;
    adminFetch.mockImplementation((path) => {
      if (path === "/admin/agents/control/hub") return new Promise((resolve) => { answer = resolve; });
      throw new Error(`unexpected fetch ${path}`);
    });
    renderHub();
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(screen.queryByText("Control center workspace")).toBeNull();
    answer({ features: {}, areas: HUB.areas });
    expect(await screen.findByText("Control center workspace")).toBeInTheDocument();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("offers Retry when the hub probe fails, then opens the Control center", async () => {
    adminFetch.mockRejectedValueOnce(new Error("offline"));
    renderHub();
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Control center workspace")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(adminFetch).toHaveBeenCalledTimes(2);
  });
});

describe("AgentsHubPage retired AI review tabs (Typed, Hygiene, Queue)", () => {
  it.each(["typed", "hygiene", "queue"])("falls back to Overview for retired ?tab=%s even when hub probe flags are on", async (retiredTab) => {
    adminFetch.mockImplementation(async (path) => {
      if (path === "/admin/agents/control/hub") {
        return { ...HUB, features: { queue: true, typed: true, hygiene: true } };
      }
      throw new Error(`unexpected fetch ${path}`);
    });
    renderHub(`/admin/agents?tab=${retiredTab}`);
    expect(await screen.findByText("Control center workspace")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Typed" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Hygiene" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Queue" })).toBeNull();
    expect(trackAdminPageView).toHaveBeenCalledWith({
      pathname: "/admin/agents",
      search: "?tab=overview",
      authoritative: true,
    });
    expect(trackAdminPageView).not.toHaveBeenCalledWith(
      expect.objectContaining({ search: `?tab=${retiredTab}` }),
    );
  });

  it("keeps Shadow and Drafts hidden from the header strip while direct alert links stay reachable", async () => {
    renderHub("/admin/agents?tab=shadow");
    expect(await screen.findByText("Shadow workspace")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Shadow" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Drafts" })).toBeNull();
    expect(screen.getByRole("button", { name: "Models" })).toBeInTheDocument();
    expect(trackAdminPageView).toHaveBeenCalledWith({
      pathname: "/admin/agents",
      search: "?tab=shadow",
      authoritative: true,
    });
    cleanup();
    renderHub("/admin/agents?tab=drafts");
    expect(await screen.findByText("Drafts workspace")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Drafts" })).toBeNull();
  });

  it.each([
    [{}],
    [{ hygiene: true }],
    [{ hygiene: true, typed: true }],
    [{ hygiene: true, typed: true, queue: true }],
    [{ typed: true }],
  ])("keeps the visible 3-tab header grid valid for probe %j", async (features) => {
    adminFetch.mockImplementation(async (path) => {
      if (path === "/admin/agents/control/hub") return { ...HUB, features };
      throw new Error(`unexpected fetch ${path}`);
    });
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/agents"]}>
        <Routes><Route path="/admin/agents" element={<AgentsHubPage />} /></Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(container.querySelector('[class~="xl:grid-cols-3"]')).not.toBeNull());
    expect(screen.getByRole("button", { name: "Overview" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Runs" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Drafts" })).toBeNull();
  });
});

describe("AgentsHubPage usage reporting", () => {
  it("reports the rendered fallback for an invalid ?tab= or retired ?tab=decisions, never the raw value", async () => {
    renderHub("/admin/agents?tab=decisions");

    expect(await screen.findByText("Control center workspace")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Decisions" })).toBeNull();
    expect(trackAdminPageView).toHaveBeenCalledWith({
      pathname: "/admin/agents",
      search: "?tab=overview",
      authoritative: true,
    });
    expect(trackAdminPageView).not.toHaveBeenCalledWith(
      expect.objectContaining({ search: "?tab=decisions" }),
    );
  });

  it("reports ?tab=activity when opened directly (legacy data-hygiene redirect target)", async () => {
    renderHub("/admin/agents?tab=activity");

    expect(await screen.findByText("Activity workspace")).toBeInTheDocument();
    expect(trackAdminPageView).toHaveBeenCalledWith({
      pathname: "/admin/agents",
      search: "?tab=activity",
      authoritative: true,
    });
  });

  it("records a header switch once and ignores active re-clicks", () => {
    renderHub();
    expect(trackAdminPageView).toHaveBeenCalledWith(
      expect.objectContaining({ search: "?tab=overview" }),
    );
    trackAdminPageView.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "Runs" }));
    expect(screen.getByText("Activity workspace")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Runs" }));

    expect(trackAdminPageView).toHaveBeenCalledTimes(1);
    expect(trackAdminPageView).toHaveBeenCalledWith({
      pathname: "/admin/agents",
      search: "?tab=activity",
      authoritative: true,
    });
  });
});


describe("Dispatch oversight", () => {
  it("omits autonomous dispatch from navigation but preserves diagnostic run links", () => {
    renderHub("/admin/agents?tab=dispatch&run=run-123");
    expect(screen.getByText("Auto-Dispatch workspace")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Dispatch" })).not.toBeInTheDocument();
    expect(screen.getByTestId("search")).toHaveTextContent("run=run-123");
  });
  it("hides Dispatch oversight from technician accounts", () => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "tech" }));
    renderHub("/admin/agents?tab=dispatch");
    expect(screen.queryByRole("button", { name: "Dispatch" })).not.toBeInTheDocument();
    expect(screen.queryByText("Auto-Dispatch workspace")).not.toBeInTheDocument();
  });
});
