// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ToolHealthPage from "./ToolHealthPage";

const runtime = {
  overallStatus: "critical",
  generatedAt: new Date().toISOString(),
  summary: {
    total: 32,
    failed: 3,
    errorRate: 0.09375,
    circuitOpenCount: 1,
    avgDurationMs: 184,
  },
  pdfRenderer: {
    successRate: 0.98,
    succeeded: 49,
    terminalFailed: 1,
    p95LatencyMs: 930,
  },
  agents: [
    { source: "primary", label: "Primary agent", status: "critical", total: 20, failed: 3, avgDurationMs: 220, lastCallAt: new Date().toISOString() },
    { source: "fast", label: "Fast agent", status: "ok", total: 12, failed: 0, avgDurationMs: 85, lastCallAt: new Date().toISOString() },
  ],
  contexts: [
    {
      context: "customer-support",
      toolsUsed: 2,
      total: 12,
      failed: 3,
      errorRate: 0.25,
      tools: [
        { toolName: "lookup_customer", source: "primary", total: 10, failed: 1, errorRate: 0.1, avgDurationMs: 140 },
        { toolName: "create_followup", source: "primary", total: 2, failed: 2, errorRate: 1, avgDurationMs: 410 },
      ],
    },
    {
      context: "scheduling",
      toolsUsed: 1,
      total: 8,
      failed: 0,
      errorRate: 0,
      tools: [
        { toolName: "find_slots", source: "fast", total: 8, failed: 0, errorRate: 0, avgDurationMs: 72 },
      ],
    },
  ],
  recentErrors: [
    {
      id: "error-1",
      at: new Date().toISOString(),
      toolName: "create_followup",
      context: "customer-support",
      circuitOpen: true,
      errorMessage: "Synthetic long tool failure. ".repeat(8),
    },
  ],
  alerts: [
    { severity: "critical", title: "Circuit breaker open", detail: "Primary calls require attention." },
    { severity: "warning", title: "Latency elevated", detail: "Fast calls remain available." },
  ],
};

let profileRole;

beforeEach(() => {
  profileRole = "admin";
  vi.stubGlobal("localStorage", { getItem: () => "synthetic-token" });
  vi.stubGlobal("fetch", vi.fn(async (url) => ({
    ok: true,
    status: 200,
    json: async () => url.endsWith("/admin/auth/me")
      ? { id: "operator-1", role: profileRole }
      : runtime,
  })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mount() {
  return render(
    <MemoryRouter initialEntries={["/admin/tool-health"]}>
      <ToolHealthPage />
    </MemoryRouter>,
  );
}

describe("ToolHealthPage foundation migration", () => {
  it("renders the complete runtime in the comfortable workspace foundation", async () => {
    const { container } = mount();

    expect(await screen.findByRole("heading", { level: 1, name: "Tool health" })).toBeInTheDocument();
    expect(container.querySelector('[data-ui-density="comfortable"]')).toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "Tool health section" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "24 hours" })).toHaveAttribute("aria-current", "page");
    expect(screen.getAllByRole("button", { name: /^(1 hour|24 hours|7 days)$/ })).toHaveLength(3);
    expect(screen.getByText("PDFs, last hour")).toBeInTheDocument();
    expect(screen.getByText("Circuit breaker open")).toBeInTheDocument();
    // The agent's card, and the two tool rows whose source is that agent.
    expect(screen.getAllByText("Primary agent")).toHaveLength(3);
    expect(container.querySelector("[style]")).not.toBeInTheDocument();

    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith(
        "/api/admin/tool-health?hours=24",
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: "Bearer synthetic-token" }),
        }),
      );
    });
  });

  it("keeps automatic context expansion and both expandable row interactions", async () => {
    mount();
    await screen.findByRole("heading", { name: "Recent errors" });
    const failedContext = document.querySelector('[aria-controls="tool-context-0"]');
    const healthyContext = document.querySelector('[aria-controls="tool-context-1"]');

    expect(failedContext).toHaveAttribute("aria-expanded", "true");
    expect(healthyContext).toHaveAttribute("aria-expanded", "false");
    const table = screen.getByRole("table", { name: "customer-support tool health" });
    const rows = within(table).getAllByRole("row");
    expect(within(rows[1]).getByText("create_followup")).toBeInTheDocument();

    fireEvent.click(failedContext);
    expect(screen.queryByRole("table", { name: "customer-support tool health" })).not.toBeInTheDocument();
    fireEvent.click(healthyContext);
    expect(screen.getByRole("table", { name: "scheduling tool health" })).toBeInTheDocument();

    const errorRow = screen.getByRole("button", { name: /Synthetic long tool failure/ });
    expect(errorRow).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(errorRow);
    expect(errorRow).toHaveAttribute("aria-expanded", "true");
  });

  it("a failed refresh keeps the last snapshot, marked as not current, and says so once", async () => {
    mount();
    expect(await screen.findByText(/^Updated \S+ ago$/)).toBeInTheDocument();
    fetch.mockImplementation(async () => ({ ok: false, status: 503, json: async () => ({}) }));
    // useVisiblePageRefresh refreshes on window focus.
    fireEvent(window, new Event("focus"));
    expect(await screen.findByText(/^Refresh failed: The server had a problem\. Try again\. Showing 24 hours from \S+ ago\.$/)).toBeInTheDocument();
    expect(fetch.mock.calls.filter(([url]) => url === "/api/admin/tool-health?hours=24")).toHaveLength(2);
    expect(screen.getByText("Last known: Critical")).toBeInTheDocument();
    // The red line carries it. No second line at the foot repeats it or explains the refresh.
    expect(screen.queryByText(/^Updated /)).not.toBeInTheDocument();
    expect(screen.queryByText(/Not current|retrying|auto-refresh|every 30s/)).not.toBeInTheDocument();
  });

  it("a figure with nothing to say is left out: no dash, no zero, no filler line", async () => {
    const idle = {
      ...runtime,
      overallStatus: "idle",
      summary: { total: 0, failed: 0, errorRate: 0, circuitOpenCount: 0, avgDurationMs: null },
      pdfRenderer: { status: "idle", successRate: null, succeeded: 0, terminalFailed: 0, p95LatencyMs: null },
      agents: [
        { source: "primary", label: "Primary agent", status: "idle", total: 0, failed: 0, avgDurationMs: null, lastCallAt: null },
        { source: "fast", label: "Fast agent", status: "ok", total: 12, failed: 0, avgDurationMs: 85, lastCallAt: new Date().toISOString() },
      ],
      contexts: [], recentErrors: [], alerts: [],
    };
    fetch.mockImplementation(async () => ({ ok: true, json: async () => idle }));
    const { container } = mount();
    const cardOf = (title) => screen.getByText(title).parentElement.parentElement;

    // Nothing ran: each card is its title and its status alone.
    expect(await screen.findByText("Overall status")).toBeInTheDocument();
    expect(cardOf("Overall status")).toHaveTextContent(/^Overall statusIdle$/);
    expect(cardOf("PDFs, last hour")).toHaveTextContent(/^PDFs, last hourIdle$/);
    expect(cardOf("Primary agent")).toHaveTextContent(/^Primary agentIdle$/);
    // An agent that ran shows what it did, and not the errors it did not have.
    expect(cardOf("Fast agent")).toHaveTextContent(/^Fast agentHealthyCalls12Avg \(ms\)85Last call \S+ ago$/);
    // Empty sections keep their title and say nothing else.
    expect(screen.getByRole("heading", { name: "Tools by context" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Recent errors" })).toBeInTheDocument();
    expect(container).not.toHaveTextContent(/No \w+ (activity )?in the selected window/);
    expect(container).not.toHaveTextContent("—");
  });

  it("units sit in the label, and a clean context does not list failures it does not have", async () => {
    const { container } = mount();
    expect((await screen.findByText("Avg duration (ms)")).nextElementSibling).toHaveTextContent(/^184$/);
    expect(screen.getByText("Slowest PDFs (ms)").nextElementSibling).toHaveTextContent(/^930$/);
    expect(within(screen.getByText("PDFs, last hour").parentElement.parentElement).getByText("Failed").nextElementSibling).toHaveTextContent(/^1$/);
    expect(screen.getByRole("columnheader", { name: "Avg (ms)" })).toBeInTheDocument();
    expect(container).not.toHaveTextContent(/\dms\b/);
    expect(document.querySelector('[aria-controls="tool-context-0"]')).toHaveTextContent(/2 tools · 12 calls · 3 failedCritical$/);
    expect(document.querySelector('[aria-controls="tool-context-1"]')).toHaveTextContent(/1 tool · 8 calls(?! ·)/);
    // A call refused because its tool was shut off says so in the page's own word.
    expect(screen.getByText("Shut off")).toBeInTheDocument();
  });

  it("what is wrong comes right after the status, and a failure has one name on every card", async () => {
    fetch.mockImplementation(async () => ({ ok: true, json: async () => ({ ...runtime, liveCircuitBreakers: { anyOpen: true } }) }));
    const { container } = mount();
    await screen.findByText("Overall status");
    expect(Array.from(container.querySelectorAll("h3"), (title) => title.textContent).slice(0, 3))
      .toEqual(["Overall status", "Active alerts", "PDFs, last hour"]);
    // Overall, PDFs and the failing agent's card all say "Failed"; the tool table's header says it too.
    expect(screen.getAllByText("Failed")).toHaveLength(4);
    expect(screen.queryByText("Failures")).toBeNull();
    expect(screen.queryByText("Errors")).toBeNull();
    // A tool that is off right now is the alert's news: the count's label does not say it again.
    expect(screen.getByText("Shut-offs").nextElementSibling).toHaveTextContent(/^1$/);
    expect(container).not.toHaveTextContent("one is off now");
  });

  it("a tool row names its source the way the agent card does, and leaves out failures it does not have", async () => {
    mount();
    const rowsOf = (name) => within(screen.getByRole("table", { name })).getAllByRole("row");
    await screen.findByRole("heading", { name: "Recent errors" });
    expect(rowsOf("customer-support tool health")[1]).toHaveTextContent(/^create_followupPrimary agent22100%410$/);
    fireEvent.click(document.querySelector('[aria-controls="tool-context-1"]'));
    // No failures: the Failed and Error rate cells are empty, not "0" and "0%".
    expect(rowsOf("scheduling tool health")[1]).toHaveTextContent(/^find_slotsFast agent872$/);
  });

  it("does not present the last window's totals while waiting for a different one", async () => {
    mount();
    await screen.findByText("32");
    let finish;
    fetch.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: "1 hour" }));
    expect(screen.getByRole("button", { name: "1 hour" })).toHaveAttribute("aria-current", "page");
    expect(screen.queryByText("32")).not.toBeInTheDocument();
    expect(screen.getByText(/Loading tool health/)).toBeInTheDocument();
    finish({ ok: true, json: async () => ({ ...runtime, summary: { ...runtime.summary, total: 12 } }) });
    await waitFor(() => expect(screen.getByText("Total calls").nextElementSibling).toHaveTextContent("12"));
  });

  it("a window whose first load fails names the window the snapshot covers", async () => {
    mount();
    await screen.findByText(/^Updated /);
    fetch.mockImplementation(async () => ({ ok: false, status: 503, json: async () => ({}) }));
    fireEvent.click(screen.getByRole("button", { name: "1 hour" }));
    expect(await screen.findByText(/^Refresh failed: The server had a problem\. Try again\. Showing 24 hours from \S+ ago\.$/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "1 hour" })).toHaveAttribute("aria-current", "page");
  });

  it("says the error list is the latest of a larger count", async () => {
    // The fixture lists 1 recent error out of summary.failed = 3.
    mount();
    expect(await screen.findByText("Latest 1 of 3")).toBeInTheDocument();
  });

  it("renders the PDF renderer status badge and clears session with ?next= on 401", async () => {
    mount();
    const pdfHeading = await screen.findByText("PDFs, last hour");
    const pdfCard = pdfHeading.closest("div")?.parentElement?.parentElement;
    expect(within(pdfCard).getByText("Degraded")).toBeInTheDocument();

    cleanup();
    const removeItem = vi.fn();
    vi.stubGlobal("localStorage", { getItem: () => "expired-th", removeItem, length: 0, key: () => null });
    const loc = { pathname: "/admin/tool-health", search: "?hours=24", hash: "", href: "" };
    vi.stubGlobal("location", loc);
    fetch.mockImplementation(async () => ({ ok: false, status: 401, json: async () => ({ error: "Expired" }) }));
    mount();
    await waitFor(() => expect(removeItem).toHaveBeenCalledWith("waves_admin_token"));
    expect(loc.href).toBe(`/admin/login?next=${encodeURIComponent("/admin/tool-health?hours=24")}`);
  });
});
