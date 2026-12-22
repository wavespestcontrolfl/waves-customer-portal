// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UiSurface } from "../../../components/ui";
import { adminFetch } from "../../../utils/admin-fetch";
import { HealthCheck } from "../knowledge/KnowledgeReader";
import BrowseTab from "./BrowseTab";
import CreateTab from "./CreateTab";
import TokensTab from "./TokensTab";

vi.mock("../../../utils/admin-fetch", () => ({
  adminFetch: vi.fn(),
  isForbiddenError: (err) => err?.status === 403,
}));

const ENTRY = {
  id: "kb-1",
  title: "Rodent exclusion protocol",
  category: "protocols",
  confidence: "medium",
  status: "active",
  source: "manual",
  visible_to_techs: false,
  content: "Entry content",
  tags: ["rodent"],
  updated_at: "2026-09-01T12:00:00Z",
};

function surface(child) {
  return render(<UiSurface density="comfortable">{child}</UiSurface>);
}

describe("Unified Knowledge interactions", () => {
  beforeEach(() => {
    adminFetch.mockReset();
  });

  afterEach(cleanup);

  it("shows a failed browse read and recovers through the safe retry", async () => {
    adminFetch.mockRejectedValueOnce(new Error("offline"));
    surface(<BrowseTab showFeedback={vi.fn()} onRefresh={vi.fn()} isMobile={false} />);

    expect(await screen.findByText("Knowledge base entries could not be loaded."))
      .toBeInTheDocument();

    adminFetch.mockResolvedValueOnce({ entries: [ENTRY], total: 1 });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findByRole("button", { name: /Rodent exclusion protocol/ }))
      .toBeInTheDocument();
  });

  it("toggles visible_to_techs explicitly for admins and hides edit controls for technicians", async () => {
    adminFetch.mockImplementation(async (path, options = {}) => {
      if (path.startsWith("/admin/kb?")) return { entries: [ENTRY], total: 1 };
      if (path === `/admin/kb/${ENTRY.id}` && options.method === "PUT") {
        return { ...ENTRY, visible_to_techs: true };
      }
      return {};
    });
    const showFeedback = vi.fn();
    surface(<BrowseTab showFeedback={showFeedback} onRefresh={vi.fn()} isMobile={false} canEdit />);

    fireEvent.click(await screen.findByRole("button", { name: /Rodent exclusion protocol/ }));
    const toggle = screen.getByRole("button", { name: "Visible to techs" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(toggle);

    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith(
      `/admin/kb/${ENTRY.id}`,
      { method: "PUT", body: JSON.stringify({ visible_to_techs: true }) },
    ));
    expect(showFeedback).toHaveBeenCalledWith("Visible to technicians");
    cleanup();

    adminFetch.mockResolvedValue({ entries: [{ ...ENTRY, visible_to_techs: true }], total: 1 });
    surface(<BrowseTab showFeedback={vi.fn()} onRefresh={vi.fn()} isMobile={false} canEdit={false} />);
    fireEvent.click(await screen.findByRole("button", { name: /Rodent exclusion protocol/ }));
    expect(screen.getByText("Entry content")).toBeInTheDocument();
    for (const name of ["Edit", "Verify", "Flag", "Delete", "Visible to techs", "Hide from techs"]) {
      expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
    }
  });

  it("shows code-owned Ops Rules and Cited Research as read-only without edit actions", async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path === "/admin/knowledge/ops-rules") {
        return {
          rules: [{
            id: "ops-rule:protocols/routing-rules",
            slug: "protocols/routing-rules",
            path: "wiki/protocols/routing-rules.md",
            category: "protocols",
            title: "Routing Rules",
            content: "# Routing Rules\nKeep routes tight.",
            updatedAt: "2026-11-29T12:00:00Z",
            readOnly: true,
          }],
          total: 1,
        };
      }
      return { entries: [ENTRY], total: 1 };
    });

    surface(<BrowseTab showFeedback={vi.fn()} onRefresh={vi.fn()} isMobile={false} canEdit />);
    await screen.findByRole("button", { name: /Rodent exclusion protocol/ });

    fireEvent.click(screen.getByRole("button", { name: "Ops Rules (Read-Only)" }));
    fireEvent.click(await screen.findByRole("button", { name: /Routing Rules/ }));

    expect(screen.getByText(/Tested in code/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
  });

  it("requires explicit deletion confirmation and keeps cancellation side-effect free", async () => {
    adminFetch.mockImplementation(async (path, options = {}) => {
      if (path.startsWith("/admin/kb?")) return { entries: [ENTRY], total: 1 };
      if (path === `/admin/kb/${ENTRY.id}` && options.method === "DELETE") {
        return { deleted: true };
      }
      return {};
    });
    surface(<BrowseTab showFeedback={vi.fn()} onRefresh={vi.fn()} isMobile={false} />);

    fireEvent.click(await screen.findByRole("button", { name: /Rodent exclusion protocol/ }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    const deletion = screen.getByRole("dialog", { name: "Delete this knowledge base entry?" });
    expect(deletion).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(adminFetch.mock.calls.some(([, options]) => options?.method === "DELETE")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Delete this knowledge base entry?" }))
      .getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith(
      `/admin/kb/${ENTRY.id}`,
      { method: "DELETE" },
    ));
  });

  it("guards create against two synchronous submissions and defaults visible_to_techs to false", async () => {
    let finishRequest;
    const request = new Promise((resolve) => { finishRequest = resolve; });
    adminFetch.mockReturnValue(request);
    const onCreated = vi.fn();
    surface(<CreateTab showFeedback={vi.fn()} onCreated={onCreated} isMobile={false} />);

    fireEvent.change(screen.getByRole("textbox", { name: "Title" }), {
      target: { value: "New procedure" },
    });
    const create = screen.getByRole("button", { name: "Create entry" });
    fireEvent.click(create);
    fireEvent.click(create);

    expect(adminFetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(adminFetch.mock.calls[0][1].body).visible_to_techs).toBe(false);
    finishRequest({ id: "kb-2" });
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
  });

  it("renders Health & Gaps with deterministic issues, unanswered gaps, and live corpora", async () => {
    adminFetch.mockResolvedValue({
      healthScore: 85,
      totalArticles: 18,
      techVisibleCount: 4,
      citedResearchCount: 148,
      issues: [{ title: "Stale SOP", detail: "Last verified 150 days ago (>120d)", severity: "medium" }],
      gaps: [{ question: "Commercial termite warranty?", count: 3, coverage: "none", lastAskedAt: "2026-11-28T12:00:00Z" }],
      corpora: [{ source: "product_catalog", docs: 236, chunks: 236, lastSyncedAt: "2026-11-29T22:00:00Z" }],
    });
    surface(<HealthCheck />);

    expect(await screen.findByText("Stale SOP")).toBeInTheDocument();
    expect(screen.getByText("Commercial termite warranty?")).toBeInTheDocument();
    expect(screen.getByText("product_catalog")).toBeInTheDocument();
    expect(screen.getByText(/236 docs · 236 chunks/)).toBeInTheDocument();
  });

  it("paginates collections larger than 50 entries so rows 51+ stay browsable", async () => {
    const pageTwoEntry = { ...ENTRY, id: "kb-51", title: "Page two cited fact" };
    adminFetch.mockImplementation(async (path) => {
      if (path.includes("page=2")) return { entries: [pageTwoEntry], total: 120 };
      if (path.startsWith("/admin/kb?")) return { entries: [ENTRY], total: 120 };
      return {};
    });

    surface(<BrowseTab showFeedback={vi.fn()} onRefresh={vi.fn()} isMobile={false} canEdit />);
    expect(await screen.findByText("Page 1 of 3")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Previous" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Page two cited fact")).toBeInTheDocument();
    expect(screen.getByText("Page 2 of 3")).toBeInTheDocument();
    expect(adminFetch).toHaveBeenCalledWith(expect.stringContaining("page=2"));

    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    expect(await screen.findByText("Rodent exclusion protocol")).toBeInTheDocument();
  });

  it("renders TokensTab self-contained inside Settings -> Integrations without a parent showFeedback prop", async () => {
    adminFetch.mockImplementation(async (path, options = {}) => {
      if (path === "/admin/kb/tokens/status") {
        return { tokens: [{ id: "t1", platform: "GBP", env_var_name: "GBP_TOKEN", status: "healthy" }] };
      }
      if (path === "/admin/kb/tokens/check" && options.method === "POST") {
        return { checked: 1, healthy: 1, failures: 0 };
      }
      return {};
    });
    surface(<TokensTab />);
    expect(await screen.findByText("GBP")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Run health check" }));
    expect(await screen.findByText("Checked 1 tokens: 1 healthy, 0 failed")).toBeInTheDocument();
  });

  it("uses MobileListFilters beside search on phones and preserves create and typed search on clear", async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path === "/admin/knowledge/ops-rules") return { rules: [], total: 0 };
      if (path.startsWith("/admin/kb/search?")) return { results: [ENTRY], total: 1 };
      return { entries: [ENTRY], total: 1 };
    });
    const onOpenCreate = vi.fn();
    surface(<BrowseTab showFeedback={vi.fn()} onRefresh={vi.fn()} isMobile canEdit onOpenCreate={onOpenCreate} />);

    const search = await screen.findByRole("searchbox", { name: "Search knowledge base" });
    const toggle = screen.getByRole("button", { name: "Filters" });
    expect(search.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(screen.getByRole("button", { name: "New article" }));
    expect(onOpenCreate).toHaveBeenCalledTimes(1);

    fireEvent.change(search, { target: { value: "rodent" } });
    fireEvent.click(toggle);
    // Search reaches the category, so Status is the one filter left.
    expect(screen.queryByRole("combobox", { name: "Category" })).toBeNull();
    fireEvent.change(screen.getByRole("combobox", { name: "Status" }), { target: { value: "flagged" } });
    expect(screen.getByRole("button", { name: /^Filters/ })).toHaveTextContent("1");

    await waitFor(() => {
      const last = adminFetch.mock.calls.map(([p]) => String(p)).at(-1);
      expect(last).toContain("/admin/kb/search?q=rodent");
      expect(last).not.toContain("category=");
      expect(last).toContain("status=flagged");
    });

    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(search).toHaveValue("rodent");
    expect(screen.getByRole("combobox", { name: "Status" })).toHaveValue("");
    await waitFor(() => {
      const last = adminFetch.mock.calls.map(([p]) => String(p)).at(-1);
      expect(last).toContain("/admin/kb/search?q=rodent");
      expect(last).not.toContain("status=");
    });

    // Ops rules have no status: nothing is left to filter, so the Filters button goes too.
    fireEvent.change(screen.getByRole("combobox", { name: "Article collection" }), { target: { value: "ops-rules" } });
    expect(screen.queryByRole("combobox", { name: "Status" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Filters/ })).toBeNull();
    expect(screen.getByRole("searchbox", { name: "Search knowledge base" })).toHaveValue("rodent");
  });

  it("gives a technician search alone: the Status filter never changed a technician's list", async () => {
    adminFetch.mockResolvedValue({ entries: [ENTRY], total: 1 });
    const phone = surface(<BrowseTab showFeedback={vi.fn()} isMobile canEdit={false} />);
    await screen.findByRole("searchbox", { name: "Search knowledge base" });
    expect(screen.queryByRole("button", { name: /^Filters/ })).toBeNull();
    phone.unmount();

    surface(<BrowseTab showFeedback={vi.fn()} isMobile={false} canEdit={false} />);
    await screen.findByRole("searchbox", { name: "Search knowledge base" });
    expect(screen.queryByRole("combobox", { name: "Status" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Category" })).toBeNull();
  });

  it("searches when typing pauses: one request for the word, not one per letter", async () => {
    adminFetch.mockImplementation(async (path) => (path.startsWith("/admin/kb/search?")
      ? { results: [ENTRY], total: 1 }
      : { entries: [ENTRY], total: 1 }));
    surface(<BrowseTab showFeedback={vi.fn()} isMobile={false} canEdit />);
    const search = await screen.findByRole("searchbox", { name: "Search knowledge base" });

    for (const typed of ["r", "ro", "rod", "rode", "roden", "rodent"]) fireEvent.change(search, { target: { value: typed } });
    expect(search).toHaveValue("rodent");

    const searches = () => adminFetch.mock.calls.map(([p]) => String(p)).filter((p) => p.startsWith("/admin/kb/search?"));
    await waitFor(() => expect(searches()).toHaveLength(1));
    expect(searches()[0]).toContain("q=rodent&");
  });

  it("pages a search like the plain list, so a match past the first 50 stays reachable", async () => {
    const pageTwoMatch = { ...ENTRY, id: "kb-51", title: "Fifty-first turf match" };
    adminFetch.mockImplementation(async (path) => {
      if (!path.startsWith("/admin/kb/search?")) return { entries: [ENTRY], total: 1 };
      return path.includes("page=2") ? { results: [pageTwoMatch], total: 51 } : { results: [ENTRY], total: 51 };
    });
    surface(<BrowseTab showFeedback={vi.fn()} isMobile={false} canEdit />);
    fireEvent.change(await screen.findByRole("searchbox", { name: "Search knowledge base" }), { target: { value: "turf" } });

    expect(await screen.findByText("Page 1 of 2")).toBeInTheDocument();
    expect(screen.getByText("51 entries")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));

    expect(await screen.findByText("Fifty-first turf match")).toBeInTheDocument();
    const last = adminFetch.mock.calls.map(([p]) => String(p)).at(-1);
    expect(last).toContain("/admin/kb/search?q=turf&");
    expect(last).toContain("page=2");
  });

  it("finds an ops rule by its category, each typed word anywhere in the rule", async () => {
    const rule = (slug, category, title) => ({
      id: `ops-rule:${slug}`, slug, path: `wiki/${slug}.md`, category, title, content: "Synthetic rule text.", readOnly: true,
    });
    adminFetch.mockImplementation(async (path) => (path === "/admin/knowledge/ops-rules"
      ? { rules: [rule("a/routing", "protocols", "Routing Rules"), rule("b/mixing", "chemicals", "Mixing Rules")] }
      : { entries: [ENTRY], total: 1 }));
    surface(<BrowseTab showFeedback={vi.fn()} isMobile={false} canEdit />);
    await screen.findByRole("button", { name: /Rodent exclusion protocol/ });
    fireEvent.click(screen.getByRole("button", { name: "Ops Rules (Read-Only)" }));
    await screen.findByRole("button", { name: /Mixing Rules/ });

    fireEvent.change(screen.getByRole("searchbox", { name: "Search knowledge base" }), { target: { value: "rules protocols" } });
    await waitFor(() => expect(screen.queryByRole("button", { name: /Mixing Rules/ })).toBeNull());
    expect(screen.getByRole("button", { name: /Routing Rules/ })).toBeInTheDocument();
  });

  it("formats selected article Markdown without trapping content inside a 400px scroll box", async () => {
    const markdownEntry = {
      ...ENTRY,
      content: [
        "## Overview",
        "Check **`ITEM-1`** and *verify logs*.",
        "- Primary step",
        "  - Nested detail",
        "",
        "| Phase | Step |",
        "|---|---|",
        "| Day 1 | Inspect<br>Document |",
      ].join("\n"),
    };
    adminFetch.mockResolvedValue({ entries: [markdownEntry], total: 1 });
    const { container } = surface(<BrowseTab showFeedback={vi.fn()} onRefresh={vi.fn()} isMobile={false} canEdit />);
    fireEvent.click(await screen.findByRole("button", { name: /Rodent exclusion protocol/ }));

    expect(screen.getByRole("heading", { name: "Overview" })).toBeInTheDocument();
    expect(container.querySelector("strong code")).toHaveTextContent("ITEM-1");
    expect(container.querySelector("em")).toHaveTextContent("verify logs");
    expect(container.querySelector("li > ul > li")).toHaveTextContent("Nested detail");
    expect(container.querySelector("table tbody td:nth-child(2) br")).toBeInTheDocument();
    expect(container.querySelector(".max-h-\\[400px\\]")).toBeNull();
  });
});
