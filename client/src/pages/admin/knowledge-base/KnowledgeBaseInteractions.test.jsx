// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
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

// The article list guards unsaved typing against leaving the page, which needs the router.
function surface(child) {
  return render(<MemoryRouter><UiSurface density="comfortable">{child}</UiSurface></MemoryRouter>);
}

describe("Unified Knowledge interactions", () => {
  beforeEach(() => {
    adminFetch.mockReset();
  });

  afterEach(cleanup);

  it("shows a failed browse read and recovers through the safe retry", async () => {
    adminFetch.mockRejectedValueOnce(new Error("offline"));
    surface(<BrowseTab showFeedback={vi.fn()} isMobile={false} />);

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
    surface(<BrowseTab showFeedback={showFeedback} isMobile={false} canEdit />);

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
    surface(<BrowseTab showFeedback={vi.fn()} isMobile={false} canEdit={false} />);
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

    surface(<BrowseTab showFeedback={vi.fn()} isMobile={false} canEdit />);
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
    surface(<BrowseTab showFeedback={vi.fn()} isMobile={false} />);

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

  it("lists every health issue, and a tap on one hands its article to the page to open", async () => {
    const issues = Array.from({ length: 20 }, (_, n) => ({
      type: "stale", id: `kb-${n}`, collection: n === 19 ? "lawn-archive" : "written", title: `Stale article ${n}`, detail: "Never verified", severity: "medium",
    }));
    adminFetch.mockResolvedValue({ healthScore: 0, totalArticles: 20, issues: [...issues, { title: "No article behind this one", detail: "Old server answer", severity: "low" }], gaps: [], corpora: [] });
    const onOpenArticle = vi.fn();
    surface(<HealthCheck onOpenArticle={onOpenArticle} />);

    // The list used to stop at 15 with "… and N more" and no way to see the rest.
    expect(await screen.findAllByRole("button", { name: /Stale article \d+/ })).toHaveLength(20);
    expect(screen.queryByText(/more$/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Stale article 19/ }));
    expect(onOpenArticle).toHaveBeenCalledWith(expect.objectContaining({ id: "kb-19", collection: "lawn-archive" }));
    // An issue with no article id stays plain text.
    expect(screen.getByText("No article behind this one").closest("button")).toBeNull();
  });

  it("opens the article a Health issue names by id, even when the list's page does not hold it", async () => {
    const named = { ...ENTRY, id: "kb-9", title: "Article from a health issue", status: "flagged" };
    const showFeedback = vi.fn();
    adminFetch.mockImplementation(async (path) => {
      if (path === "/admin/kb/kb-9") return { entry: named, audits: [] };
      if (path === "/admin/kb/gone") throw new Error("Not found");
      return { entries: [ENTRY], total: 1 };
    });
    const { unmount } = surface(<BrowseTab showFeedback={showFeedback} isMobile={false} canEdit initialView="lawn-archive" openId="kb-9" />);

    expect(await screen.findByRole("button", { name: "Close entry details" })).toBeInTheDocument();
    expect(screen.getByText("Article from a health issue")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Archived Lawn Notes" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Verify" })).toBeEnabled();
    unmount();

    // Deleted since the check ran: say so, open nothing.
    surface(<BrowseTab showFeedback={showFeedback} isMobile={false} canEdit openId="gone" />);
    await waitFor(() => expect(showFeedback).toHaveBeenCalledWith("That article could not be opened.", true));
    expect(screen.queryByRole("button", { name: "Close entry details" })).toBeNull();
  });

  it("opens nothing when a Health issue's article answers after the person moved to another collection or row", async () => {
    const named = { ...ENTRY, id: "kb-9", title: "Article from a health issue" };
    let answer;
    adminFetch.mockImplementation((path) => {
      if (path === "/admin/kb/kb-9") return new Promise((resolve) => { answer = () => resolve({ entry: named, audits: [] }); });
      return Promise.resolve({ entries: [ENTRY], total: 1 });
    });
    const { unmount } = surface(<BrowseTab showFeedback={vi.fn()} isMobile={false} canEdit initialView="lawn-archive" openId="kb-9" />);
    await screen.findByRole("button", { name: /Rodent exclusion protocol/ });

    // Another collection before the answer: the late article does not open under it.
    fireEvent.click(screen.getByRole("button", { name: "Ops Rules (Read-Only)" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Ops Rules (Read-Only)" })).toHaveAttribute("aria-pressed", "true"));
    await act(async () => { answer(); });
    expect(screen.queryByText("Article from a health issue")).toBeNull();
    expect(screen.queryByRole("button", { name: "Close entry details" })).toBeNull();
    unmount();

    // A row opened and closed before the answer: the list stays the list.
    surface(<BrowseTab showFeedback={vi.fn()} isMobile={false} canEdit initialView="lawn-archive" openId="kb-9" />);
    fireEvent.click(await screen.findByRole("button", { name: /Rodent exclusion protocol/ }));
    fireEvent.click(screen.getByRole("button", { name: "Close entry details" }));
    await act(async () => { answer(); });
    expect(screen.queryByText("Article from a health issue")).toBeNull();
    expect(screen.queryByRole("button", { name: "Close entry details" })).toBeNull();
  });

  it("paginates collections larger than 50 entries so rows 51+ stay browsable", async () => {
    const pageTwoEntry = { ...ENTRY, id: "kb-51", title: "Page two cited fact" };
    adminFetch.mockImplementation(async (path) => {
      if (path.includes("page=2")) return { entries: [pageTwoEntry], total: 120 };
      if (path.startsWith("/admin/kb?")) return { entries: [ENTRY], total: 120 };
      return {};
    });

    surface(<BrowseTab showFeedback={vi.fn()} isMobile={false} canEdit />);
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
    surface(<BrowseTab showFeedback={vi.fn()} isMobile canEdit onOpenCreate={onOpenCreate} />);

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

  it("shows a verified or flagged article as the server saved it, at once", async () => {
    const flagged = { ...ENTRY, status: "flagged", confidence: "medium" };
    const verified = { ...ENTRY, status: "active", confidence: "high", last_verified_at: "2026-12-22T15:00:00Z", verified_by: "waves" };
    adminFetch.mockImplementation(async (path, options = {}) => {
      if (path === `/admin/kb/${ENTRY.id}/verify` && options.method === "POST") return verified;
      if (path === `/admin/kb/${ENTRY.id}/flag` && options.method === "POST") return flagged;
      return { entries: [flagged], total: 1 };
    });
    surface(<BrowseTab showFeedback={vi.fn()} isMobile={false} canEdit />);
    fireEvent.click(await screen.findByRole("button", { name: /Rodent exclusion protocol/ }));
    // The open article's own heading: title, category, confidence, status, audience.
    const detail = () => within(screen.getByRole("button", { name: "Close entry details" }).parentElement);

    // A flagged article offers no Flag: Verify is what clears it.
    expect(screen.queryByRole("button", { name: "Flag" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    expect(await screen.findByText(/12\/22\/2026 by waves/)).toBeInTheDocument();
    expect(detail().getByText("high")).toBeInTheDocument();
    expect(detail().queryByText("flagged")).toBeNull();

    fireEvent.click(await screen.findByRole("button", { name: "Flag" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Flag" })).toBeNull());
    expect(detail().getByText("flagged")).toBeInTheDocument();
  });

  it("runs one write per article at a time: the other buttons wait for the answer", async () => {
    let answerVerify;
    adminFetch.mockImplementation((path, options = {}) => {
      if (path === `/admin/kb/${ENTRY.id}/verify`) return new Promise((resolve) => { answerVerify = resolve; });
      if (options.method) return Promise.resolve(ENTRY);
      return Promise.resolve({ entries: [ENTRY], total: 1 });
    });
    surface(<BrowseTab showFeedback={vi.fn()} isMobile={false} canEdit />);
    fireEvent.click(await screen.findByRole("button", { name: /Rodent exclusion protocol/ }));

    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    for (const name of ["Edit", "Visible to techs", "Flag", "Delete"]) expect(screen.getByRole("button", { name })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Flag" }));
    expect(adminFetch.mock.calls.filter(([, options]) => options?.method)).toHaveLength(1);

    answerVerify({ ...ENTRY, confidence: "high" });
    await waitFor(() => expect(screen.getByRole("button", { name: "Flag" })).toBeEnabled());
  });

  it("asks before unsaved typing is dropped: Back to list, another row, another collection", async () => {
    const other = { ...ENTRY, id: "kb-2", title: "Second article" };
    adminFetch.mockResolvedValue({ entries: [ENTRY, other], total: 2 });
    surface(<BrowseTab showFeedback={vi.fn()} isMobile={false} canEdit />);
    fireEvent.click(await screen.findByRole("button", { name: /Rodent exclusion protocol/ }));
    const content = () => screen.getByRole("textbox", { name: "Content" });
    const startTyping = () => {
      fireEvent.click(screen.getByRole("button", { name: "Edit" }));
      fireEvent.change(content(), { target: { value: "Half-written change" } });
    };

    startTyping();
    for (const leave of [
      () => fireEvent.click(screen.getByRole("button", { name: /Second article/ })),
      () => fireEvent.click(screen.getByRole("button", { name: "Close entry details" })),
      () => fireEvent.click(screen.getByRole("button", { name: "Archived Lawn Notes" })),
    ]) {
      leave();
      expect(await screen.findByText("Leave without saving your changes?")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
      await waitFor(() => expect(screen.queryByText("Leave without saving your changes?")).toBeNull());
      expect(content()).toHaveValue("Half-written change");
    }

    fireEvent.click(screen.getByRole("button", { name: /Second article/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Content" })).toBeNull());
    expect(screen.getByRole("button", { name: /Second article/ })).toHaveAttribute("aria-pressed", "true");

    // Nothing typed: no question. Edit waits while the editor is open; the other actions do not.
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByRole("button", { name: "Edit" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Verify" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: /Rodent exclusion protocol/ }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Rodent exclusion protocol/ })).toHaveAttribute("aria-pressed", "true"));
    expect(screen.queryByText("Leave without saving your changes?")).toBeNull();
  });

  it("keeps another article's editor open when an earlier save answers late", async () => {
    const other = { ...ENTRY, id: "kb-2", title: "Second article", content: "Second text" };
    let answerSave;
    adminFetch.mockImplementation((path, options = {}) => {
      if (path === `/admin/kb/${ENTRY.id}` && options.method === "PUT") return new Promise((resolve) => { answerSave = resolve; });
      return Promise.resolve({ entries: [ENTRY, other], total: 2 });
    });
    surface(<BrowseTab showFeedback={vi.fn()} isMobile={false} canEdit />);
    fireEvent.click(await screen.findByRole("button", { name: /Rodent exclusion protocol/ }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Content" }), { target: { value: "First, saved" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    // The save took the text as it was: the box is locked until it answers.
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Content" })).toHaveAttribute("readonly"));

    // The save is on its way: move to the second article and start typing there.
    fireEvent.click(screen.getByRole("button", { name: /Second article/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard changes" }));
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Content" }), { target: { value: "Second, still typing" } });

    answerSave({ ...ENTRY, content: "First, saved" });
    await waitFor(() => expect(adminFetch.mock.calls.filter(([p]) => String(p).startsWith("/admin/kb?")).length).toBeGreaterThan(1));
    expect(screen.getByRole("textbox", { name: "Content" })).toHaveValue("Second, still typing");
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
    const { container } = surface(<BrowseTab showFeedback={vi.fn()} isMobile={false} canEdit />);
    fireEvent.click(await screen.findByRole("button", { name: /Rodent exclusion protocol/ }));

    expect(screen.getByRole("heading", { name: "Overview" })).toBeInTheDocument();
    expect(container.querySelector("strong code")).toHaveTextContent("ITEM-1");
    expect(container.querySelector("em")).toHaveTextContent("verify logs");
    expect(container.querySelector("li > ul > li")).toHaveTextContent("Nested detail");
    expect(container.querySelector("table tbody td:nth-child(2) br")).toBeInTheDocument();
    expect(container.querySelector(".max-h-\\[400px\\]")).toBeNull();
  });
});
